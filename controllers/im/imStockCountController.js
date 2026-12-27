// controllers/im/imStockCountController.js — im_stock_count (ใบตรวจนับสต็อก, ต่อคลังสินค้าเดียว)
// Workflow แยกจาก im_transaction (AJS): Draft (ตรวจสอบผังก่อนบันทึก) -> Posted (บันทึกใบตรวจนับ — ล็อครายการ
// เริ่มนับ) -> Submitted (ตรวจผลแล้วส่งขออนุมัติ — ล็อกยอดนับและยอดระบบ, คิวผู้อนุมัติของเมนู utils/docApproval.js
// doc_kind 'IM_COUNT'; ไม่อนุมัติ = กลับเป็น Posted แก้ยอดนับได้) -> Approved -> Closed (บันทึกปรับยอด — สร้าง+โพสต์
// im_transaction AJS) — ถอยทีละขั้นได้ (ดู reverseCount) ยกเลิกได้เมื่อบันทึกแล้ว ร่างให้ลบ (Deleted)
//
// redesign 2026-12-03 (IM ส่วนที่ 2 — project_im_redesign_parts, ผู้ใช้อนุมัติทุกข้อ):
//  1. ปิดใบ = ปรับเฉพาะผลต่าง (ยอดนับ - ยอดระบบ) บวก/ลบจากยอดปัจจุบัน ลงวันที่ตรวจนับ (เดิมตั้งยอด = ยอดนับ ทับเอกสารหลังนับ)
//  2. ยอดระบบ = ยอด ณ สิ้นวันที่ตรวจนับจากประวัติเคลื่อนไหว (utils/imReportFilter IM_STOCK_MOVES) คำนวณใหม่จนถึงส่งขออนุมัติ
//  3. ต้นทุนต่อหน่วยตั้งต้นจากระบบ (cost_from_system — แก้ไม่ได้) / บันทึกยอดนับไม่ลบต้นทุนและหมายเหตุที่ไม่ได้ส่งมา
//  4. สินค้า SPECIFIC แยกบรรทัดละ 1 Serial นับได้ 0/1  5. ชื่อสินค้า + Excel สองภาษา
//  6. ขอบเขตการนับ (ตำแหน่ง/กลุ่มสินค้า/ช่วงรหัส/ยอด 0/ติดลบ)  7. ห้ามใบทับซ้อน (สินค้า+ตำแหน่งเดียวกันในใบที่ยังไม่ปิด)
//  8. เอกสารหลังวันตรวจนับ = เตือนเท่านั้น  10. ประวัติการพิมพ์ + เหตุผลพิมพ์ซ้ำ  12. สินค้าที่พบเพิ่ม (is_added)
//  15. ส่งนับซ้ำ (first_counted_qty)  16. เกณฑ์ผลต่างสูง (im_accounting_setting)  17. สรุปก่อนส่ง + ตัวอย่างรายการบัญชี
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const ExcelJS = require('exceljs');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage() });

const { ensureImWarehouseTable } = require('./imWarehouseController');
const { ensureImLocationTable } = require('./imLocationController');
const { ensureImItemTable } = require('./imItemController');
const { ensureImUomTable } = require('./imUomController');
const { ensureImStockBalanceTable } = require('./imStockBalanceController');
const {
    ensureImTransactionTable,
    insertAndPostAdjustment, resolveInventoryAccount,
    computeImBlocks, voidImDocument, removeSystemImDocument, reasonOf, userIdOf,
    STOCK_BALANCE_KEY,
} = require('./imTransactionController');
const { fetchSetupByDocCode } = require('./imGlAccountSetupController');
const { fetchCountThresholds } = require('./imAccountingSettingController');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const DA = require('../../utils/docApproval');
const { resolveFactor, toBaseQty, uomError } = require('../../utils/uom');
const { ymd } = require('../../utils/dateUtil');
const { imItemFilters, imWarehouseFilters, IM_STOCK_MOVES, ensureOpeningTables, ints, strs } = require('../../utils/imReportFilter');
const KIND = 'IM_COUNT';
const {
    ensureImStockCountRunningTable,
    generateNextCode,
} = require('./imStockCountRunningController');

const OPEN_STATUSES = ['Posted', 'Submitted', 'Approved'];
const httpErr = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

const ensureImStockCountTable = async (client) => {
    await ensureImWarehouseTable(client);
    await ensureImLocationTable(client);
    await ensureImItemTable(client);
    await ensureImUomTable(client);
    await ensureImStockBalanceTable(client);
    await ensureImTransactionTable(client); // im_stock_count.im_transaction_id references it
    await ensureImStockCountRunningTable(client);

    await client.query(`
        CREATE TABLE IF NOT EXISTS im_stock_count (
            id                SERIAL PRIMARY KEY,
            warehouse_id      INTEGER NOT NULL REFERENCES im_warehouse(id),
            count_date        DATE NOT NULL,
            description       TEXT,
            status            VARCHAR(20) NOT NULL DEFAULT 'Draft',
            im_transaction_id INTEGER REFERENCES im_transaction(id),
            created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            created_by        VARCHAR(100),
            updated_by        VARCHAR(100),
            approved_at       TIMESTAMPTZ,
            approved_by       VARCHAR(100)
        )
    `);
    const addCol = (t, c) => client.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ${c}`).catch(() => {});
    // count_no เก็บตอนสร้าง, print_count, closed_at/by
    await addCol('im_stock_count', 'count_no    VARCHAR(30)');
    await addCol('im_stock_count', 'print_count INTEGER NOT NULL DEFAULT 0');
    await addCol('im_stock_count', 'closed_at   TIMESTAMPTZ');
    await addCol('im_stock_count', 'closed_by   VARCHAR(100)');
    // ถอย / ยกเลิก: เลขที่ใบปรับยอดและรายการบัญชีที่เก็บไว้ใช้ซ้ำ + ข้อมูลการยกเลิก (sql/im_stock_count_reverse_to_draft.sql)
    await addCol('im_stock_count', 'adj_doc_no    VARCHAR(30)');
    await addCol('im_stock_count', 'adj_gl_doc_no VARCHAR(30)');
    await addCol('im_stock_count', 'void_reason   TEXT');
    await addCol('im_stock_count', 'voided_by     VARCHAR(100)');
    await addCol('im_stock_count', 'voided_at     TIMESTAMPTZ');
    // คิวผู้อนุมัติ (utils/docApproval.js)
    await addCol('im_stock_count', `approval_mode VARCHAR(10) DEFAULT 'ALL'`);
    await addCol('im_stock_count', 'submitted_at  TIMESTAMPTZ');
    await addCol('im_stock_count', 'submitted_by  VARCHAR(100)');
    // ส่วนที่ 2: วันที่บันทึกใบ + ขอบเขตการนับ (ไม่ระบุ = ทั้งคลัง)
    await addCol('im_stock_count', 'posted_at     TIMESTAMPTZ');
    await addCol('im_stock_count', 'posted_by     VARCHAR(100)');
    await addCol('im_stock_count', 'scope_location_id      INTEGER REFERENCES im_location(id)');
    await addCol('im_stock_count', 'scope_category_ids     TEXT');
    await addCol('im_stock_count', 'scope_item_code_from   VARCHAR(30)');
    await addCol('im_stock_count', 'scope_item_code_to     VARCHAR(30)');
    await addCol('im_stock_count', 'scope_include_zero     BOOLEAN NOT NULL DEFAULT false');
    await addCol('im_stock_count', 'scope_include_negative BOOLEAN NOT NULL DEFAULT true');
    // backfill legacy rows
    await client.query(`UPDATE im_stock_count SET count_no = 'CNT-' || LPAD(id::text, 6, '0') WHERE count_no IS NULL`).catch(() => {});
    await client.query(`UPDATE im_stock_count SET status = 'Posted' WHERE status = 'Counting'`).catch(() => {});
    await client.query(`UPDATE im_stock_count SET status = 'Void' WHERE status = 'Cancelled'`).catch(() => {});
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_stock_count_warehouse ON im_stock_count(warehouse_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_stock_count_status    ON im_stock_count(status)`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS im_stock_count_detail (
            id           SERIAL PRIMARY KEY,
            header_id    INTEGER NOT NULL REFERENCES im_stock_count(id) ON DELETE CASCADE,
            line_no      INTEGER NOT NULL,
            item_id      INTEGER NOT NULL REFERENCES im_item(id),
            item_code    VARCHAR(30),
            item_name    VARCHAR(200),
            location_id  INTEGER REFERENCES im_location(id),
            lot_no       VARCHAR(50),
            serial_no    VARCHAR(50),
            uom_id       INTEGER REFERENCES im_uom(id),
            system_qty   NUMERIC(20,6),
            counted_qty  NUMERIC(20,6),
            unit_cost    NUMERIC(18,4),
            counted_by   VARCHAR(100),
            counted_at   TIMESTAMPTZ,
            remark       TEXT
        )
    `);
    // ส่วนที่ 2: ชื่ออังกฤษ, ต้นทุนจากระบบ (แก้ไม่ได้), สินค้าที่พบเพิ่ม, นับซ้ำ (ยอดนับครั้งแรก)
    await addCol('im_stock_count_detail', 'item_name_en      VARCHAR(200)');
    await addCol('im_stock_count_detail', 'cost_from_system  BOOLEAN NOT NULL DEFAULT false');
    await addCol('im_stock_count_detail', 'is_added          BOOLEAN NOT NULL DEFAULT false');
    await addCol('im_stock_count_detail', 'first_counted_qty NUMERIC(20,6)');
    await addCol('im_stock_count_detail', 'recount_at        TIMESTAMPTZ');
    await addCol('im_stock_count_detail', 'recount_by        VARCHAR(100)');
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_stock_count_detail_header   ON im_stock_count_detail(header_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_stock_count_detail_location ON im_stock_count_detail(location_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_stock_count_detail_item     ON im_stock_count_detail(item_id)`);
    // นับหลายหน่วยต่อบรรทัด (เช่น 2 ลัง + 5 ชิ้น) — counted_qty ของบรรทัด = ผลรวมจำนวนหน่วยหลัก (qty × อัตราแปลง)
    await client.query(`
        CREATE TABLE IF NOT EXISTS im_stock_count_detail_uom (
            id                SERIAL PRIMARY KEY,
            detail_id         INTEGER NOT NULL REFERENCES im_stock_count_detail(id) ON DELETE CASCADE,
            uom_id            INTEGER NOT NULL REFERENCES im_uom(id),
            qty               NUMERIC(20,6) NOT NULL,
            conversion_factor NUMERIC(18,6) NOT NULL DEFAULT 1
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_stock_count_detail_uom_detail ON im_stock_count_detail_uom(detail_id)`);
    // ประวัติการพิมพ์ (ข้อ 10) — พิมพ์ซ้ำต้องมีเหตุผล
    await client.query(`
        CREATE TABLE IF NOT EXISTS im_stock_count_print_log (
            id            SERIAL PRIMARY KEY,
            header_id     INTEGER NOT NULL REFERENCES im_stock_count(id) ON DELETE CASCADE,
            print_no      INTEGER NOT NULL,
            location_id   INTEGER REFERENCES im_location(id),
            location_code VARCHAR(50),
            options       TEXT,
            reason        TEXT,
            printed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            printed_by    VARCHAR(100)
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_stock_count_print_log_header ON im_stock_count_print_log(header_id)`);
};

// ยอดนับแยกหน่วยของบรรทัด (alias d) — หน่วยใหญ่ก่อน
const UOM_COUNTS_SQL = `COALESCE((
    SELECT json_agg(json_build_object('uom_id', x.uom_id, 'uom_code', xu.uom_code, 'uom_name_th', xu.uom_name_th,
                                      'uom_name_en', xu.uom_name_en, 'qty', x.qty, 'conversion_factor', x.conversion_factor)
                    ORDER BY x.conversion_factor DESC, x.id)
    FROM im_stock_count_detail_uom x JOIN im_uom xu ON xu.id = x.uom_id WHERE x.detail_id = d.id
), '[]'::json) AS uom_counts`;

// หน่วยอื่นของสินค้าที่ใช้ตรวจนับได้ (ไม่รวมหน่วยหลักของบรรทัด) หน่วยใหญ่ก่อน — ช่องนับแยกหน่วยบนใบพิมพ์/หน้าบันทึก
const COUNT_UNITS_SQL = `COALESCE((
    SELECT json_agg(json_build_object('uom_id', cu.uom_id, 'uom_code', uu.uom_code, 'uom_name_th', uu.uom_name_th,
                                      'uom_name_en', uu.uom_name_en, 'qty', 0, 'conversion_factor', cu.conversion_factor)
                    ORDER BY cu.conversion_factor DESC, uu.uom_code)
    FROM im_uom_conversion cu JOIN im_uom uu ON uu.id = cu.uom_id
    WHERE cu.item_id = d.item_id AND cu.is_active IS NOT FALSE AND cu.uom_id IS DISTINCT FROM d.uom_id
), '[]'::json) AS count_units`;

// คอลัมน์ของบรรทัดตรวจนับ (alias d) + สินค้า/กลุ่ม/หน่วย/ตำแหน่ง — ชื่อสินค้าสองภาษาจาก im_item (ข้อ 5)
const LINE_SELECT = `d.*,
    COALESCE(i.item_name_th, d.item_name) AS item_name_th, COALESCE(i.item_name_en, d.item_name_en) AS item_name_en,
    i.costing_method, i.category_id, cat.category_code, cat.category_name_th, cat.category_name_en,
    array_remove(ARRAY[i.barcode] || ARRAY(SELECT bc.barcode FROM im_uom_conversion bc WHERE bc.item_id = d.item_id AND bc.barcode IS NOT NULL), NULL) AS barcodes,
    u.uom_code, u.uom_name_th, u.uom_name_en,
    l.location_code, l.location_name, l.location_name_en, l.sort_order AS location_sort_order`;
const LINE_JOINS = `
    LEFT JOIN im_item i            ON i.id = d.item_id
    LEFT JOIN im_item_category cat ON cat.id = i.category_id
    LEFT JOIN im_uom u             ON u.id = d.uom_id
    LEFT JOIN im_location l        ON l.id = d.location_id`;

// ยอดนับหลายหน่วย → จำนวนหน่วยหลัก: หน่วยต้องเป็นหน่วยของสินค้าที่ยังเปิดใช้งาน (งานตรวจนับ) จำนวนตรงทศนิยมของหน่วย
// ผลรวมปัดตามทศนิยมของหน่วยหลัก — คืน { counted, rows } (rows = แถวที่จะเก็บ ไม่รวมจำนวน 0)
const resolveUomCounts = async (client, itemId, uomCounts) => {
    let total = 0, baseDp = 6;
    const rows = [];
    const seen = new Set();
    for (const u of uomCounts) {
        const q = Number(u.qty);
        if (u.qty === null || u.qty === undefined || u.qty === '') continue;
        if (!Number.isFinite(q) || q < 0) throw uomError(`จำนวนนับต้องเป็นตัวเลขไม่ติดลบ (${u.qty})`);
        const r = await resolveFactor(client, itemId, u.uom_id, { purpose: 'COUNT' });
        if (seen.has(r.uomId)) throw uomError(`หน่วย ${r.uomCode} ซ้ำในบรรทัดเดียวกัน`);
        seen.add(r.uomId);
        baseDp = r.baseDecimals;
        if (q === 0) continue;
        const b = toBaseQty(q, r);
        total += b.baseQty;
        rows.push({ uom_id: r.uomId, qty: b.qty, factor: b.factor });
    }
    const p = 10 ** Math.min(baseDp, 6);
    return { counted: Math.round((total + Number.EPSILON) * p) / p, rows };
};

// subtree ของผังตำแหน่ง (รวมตำแหน่งที่เลือกเอง) — $LOC_PARAM แทนด้วยเลขพารามิเตอร์
const LOCATION_SUBTREE_CTE = `
    WITH RECURSIVE loc_tree AS (
        SELECT id FROM im_location WHERE id = $LOC_PARAM
        UNION ALL
        SELECT l.id FROM im_location l JOIN loc_tree t ON l.parent_id = t.id
    )
`;
const locSubtreeSql = (param) => `(WITH RECURSIVE lt AS (
        SELECT id FROM im_location WHERE id = ${param}
        UNION ALL SELECT x.id FROM im_location x JOIN lt ON x.parent_id = lt.id
    ) SELECT id FROM lt)`;

// ── ยอดระบบ ณ สิ้นวันที่ตรวจนับ (ข้อ 2) ───────────────────────────────────────────────
// รายการที่จะนับตามขอบเขต (ข้อ 6): ยอด ณ วันที่ตรวจนับต่อ สินค้า+ตำแหน่ง+ล็อต (SPECIFIC แยก Serial ข้อ 4)
const seedLines = async (client, h) => {
    await ensureOpeningTables(client);
    const params = [h.warehouse_id, ymd(h.count_date)];
    const where = imItemFilters({
        category_ids: h.scope_category_ids, item_code_from: h.scope_item_code_from, item_code_to: h.scope_item_code_to,
    }, params, 'it');
    if (h.scope_location_id) { params.push(h.scope_location_id); where.push(`b.location_id IN ${locSubtreeSql(`$${params.length}`)}`); }
    const qty = ['b.qty > 0'];
    if (h.scope_include_negative !== false) qty.push('b.qty < 0');
    // ยอด 0 แต่เคยมีเคลื่อนไหวในตำแหน่งนี้ (ไม่รวม Serial ที่ออกไปแล้ว)
    if (h.scope_include_zero) qty.push('(b.qty = 0 AND b.serial_no IS NULL)');
    where.push(`(${qty.join(' OR ')})`);
    const r = await client.query(`
        WITH bal AS (
            SELECT m.item_id, m.location_id, NULLIF(m.lot_no, '') AS lot_no,
                   CASE WHEN mi.costing_method = 'SPECIFIC' THEN NULLIF(m.serial_no, '') END AS serial_no,
                   SUM(m.qty) AS qty
              FROM ${IM_STOCK_MOVES('$2')} m JOIN im_item mi ON mi.id = m.item_id
             WHERE m.warehouse_id = $1
             GROUP BY 1, 2, 3, 4
        )
        SELECT b.item_id, it.item_code, it.item_name_th AS item_name, it.item_name_en, b.location_id, b.lot_no, b.serial_no,
               it.base_uom_id AS uom_id
          FROM bal b
          JOIN im_item it          ON it.id = b.item_id
          LEFT JOIN im_location loc ON loc.id = b.location_id
         WHERE ${where.join(' AND ')}
         ORDER BY loc.sort_order NULLS FIRST, loc.location_code NULLS FIRST, it.item_code, b.lot_no NULLS FIRST, b.serial_no NULLS FIRST`, params);
    return r.rows;
};

const insertLines = async (client, headerId, lines, startNo = 1) => {
    let lineNo = startNo;
    for (const l of lines) {
        await client.query(`
            INSERT INTO im_stock_count_detail
            (header_id, line_no, item_id, item_code, item_name, item_name_en, location_id, lot_no, serial_no, uom_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        `, [headerId, lineNo++, l.item_id, l.item_code || null, l.item_name || null, l.item_name_en || null,
            l.location_id || null, l.lot_no || null, l.serial_no || null, l.uom_id || null]);
    }
};

// คำนวณยอดระบบของทุกบรรทัดใหม่ ณ สิ้นวันที่ตรวจนับ (เรียกตอนบันทึกใบ ระหว่างนับ และตอนส่งขออนุมัติ — หลังจากนั้นคงที่)
const recomputeSystemQty = async (db, id) => {
    await ensureOpeningTables(db);
    const h = (await db.query(`SELECT warehouse_id, count_date FROM im_stock_count WHERE id = $1`, [id])).rows[0];
    if (!h) return;
    await db.query(`
        WITH m AS (
            SELECT m.item_id, COALESCE(m.location_id, 0) AS loc, COALESCE(m.lot_no, '') AS lot, m.serial_no, SUM(m.qty) AS q
              FROM ${IM_STOCK_MOVES('$2')} m
             WHERE m.warehouse_id = $3 AND m.item_id IN (SELECT item_id FROM im_stock_count_detail WHERE header_id = $1)
             GROUP BY 1, 2, 3, 4
        ), s AS (
            SELECT d.id, COALESCE((SELECT SUM(m.q) FROM m
                                    WHERE m.item_id = d.item_id AND m.loc = COALESCE(d.location_id, 0)
                                      AND m.lot = COALESCE(d.lot_no, '')
                                      AND (d.serial_no IS NULL OR m.serial_no = d.serial_no)), 0) AS q
              FROM im_stock_count_detail d WHERE d.header_id = $1
        )
        UPDATE im_stock_count_detail d SET system_qty = s.q
          FROM s WHERE s.id = d.id AND d.system_qty IS DISTINCT FROM s.q`, [id, ymd(h.count_date), h.warehouse_id]);
};

// ── ต้นทุนต่อหน่วยตั้งต้น (ข้อ 3) ──────────────────────────────────────────────────────
// STANDARD = ต้นทุนมาตรฐาน, SPECIFIC = ต้นทุนของ Serial, AVG = ต้นทุนเฉลี่ยของยอดคงเหลือ (ตำแหน่ง > คลัง > ที่ใดก็ได้),
// FIFO = ชั้นต้นทุนล่าสุด; ไม่มีเลย = ต้นทุนมาตรฐาน > ราคาซื้อล่าสุด; ไม่พบ = null (ผู้นับกรอกเอง)
const defaultUnitCost = async (db, item, { warehouseId, locationId, lotNo, serialNo }) => {
    const num = (r) => (r && r.c != null && Number(r.c) > 0 ? Number(r.c) : null);
    if (item.costing_method === 'STANDARD') return Number(item.standard_cost) || 0;
    let c = null;
    if (item.costing_method === 'SPECIFIC' && serialNo) {
        c = num((await db.query(`SELECT unit_cost AS c FROM im_stock_layer WHERE item_id=$1 AND serial_no=$2
                                  ORDER BY (remaining_qty > 0) DESC, id DESC LIMIT 1`, [item.id, serialNo])).rows[0]);
    } else if (item.costing_method === 'AVG') {
        c = num((await db.query(`
            SELECT avg_unit_cost AS c FROM im_stock_balance
             WHERE item_id = $1 AND avg_unit_cost > 0
             ORDER BY (warehouse_id = $2 AND COALESCE(location_id,0) = COALESCE($3::int,0) AND COALESCE(lot_no,'') = COALESCE($4,'')) DESC,
                      (warehouse_id = $2) DESC, (qty_on_hand > 0) DESC, updated_at DESC
             LIMIT 1`, [item.id, warehouseId, locationId || null, lotNo || null])).rows[0]);
    }
    if (c == null && ['FIFO', 'SPECIFIC', 'AVG'].includes(item.costing_method)) {
        c = num((await db.query(`
            SELECT unit_cost AS c FROM im_stock_layer WHERE item_id = $1 AND unit_cost > 0
             ORDER BY (warehouse_id = $2) DESC, layer_date DESC, id DESC LIMIT 1`, [item.id, warehouseId])).rows[0]);
    }
    if (c == null && Number(item.standard_cost) > 0) c = Number(item.standard_cost);
    if (c == null) {
        c = num((await db.query(`
            SELECT dt.unit_cost AS c FROM im_transaction_detail dt
              JOIN im_transaction t ON t.id = dt.header_id
              JOIN sa_module_document sd ON sd.id = t.doc_id
             WHERE dt.item_id = $1 AND dt.unit_cost > 0 AND t.status IN ('Posted','Received')
               AND sd.sys_doc_type IN ('10','11','12','14')
             ORDER BY t.doc_date DESC, t.id DESC LIMIT 1`, [item.id])).rows[0]);
    }
    return c;
};

// ใส่ต้นทุนตั้งต้นให้บรรทัดที่ยังไม่มีต้นทุน (ไม่รวมสินค้าที่พบเพิ่ม — ผู้นับกรอกเองได้)
const applyDefaultCosts = async (db, id, warehouseId) => {
    const rows = (await db.query(`
        SELECT d.id, d.location_id, d.lot_no, d.serial_no, i.id AS item_id, i.costing_method, i.standard_cost
          FROM im_stock_count_detail d JOIN im_item i ON i.id = d.item_id
         WHERE d.header_id = $1 AND d.unit_cost IS NULL AND NOT d.is_added`, [id])).rows;
    for (const r of rows) {
        const c = await defaultUnitCost(db, { id: r.item_id, costing_method: r.costing_method, standard_cost: r.standard_cost },
            { warehouseId, locationId: r.location_id, lotNo: r.lot_no, serialNo: r.serial_no });
        if (c != null) await db.query(`UPDATE im_stock_count_detail SET unit_cost = $1, cost_from_system = true WHERE id = $2`, [c, r.id]);
    }
};

// ── ใบทับซ้อน (ข้อ 7) / เอกสารหลังวันตรวจนับ (ข้อ 8) ─────────────────────────────────
// ใบอื่นของคลังเดียวกันที่ยังไม่ปิด (บันทึกแล้ว ถึง อนุมัติแล้ว) และมีสินค้า+ตำแหน่งเดียวกัน
const findOverlaps = async (db, id) => (await db.query(`
    SELECT c.id, c.count_no, c.status, to_char(c.count_date, 'YYYY-MM-DD') AS count_date, COUNT(*)::int AS lines
      FROM im_stock_count me
      JOIN im_stock_count c        ON c.warehouse_id = me.warehouse_id AND c.id <> me.id AND c.status = ANY($2::text[])
      JOIN im_stock_count_detail d ON d.header_id = c.id
     WHERE me.id = $1
       AND EXISTS (SELECT 1 FROM im_stock_count_detail x
                    WHERE x.header_id = me.id AND x.item_id = d.item_id AND COALESCE(x.location_id,0) = COALESCE(d.location_id,0))
     GROUP BY c.id, c.count_no, c.status, c.count_date
     ORDER BY c.count_date, c.count_no`, [id, OPEN_STATUSES])).rows;

// เอกสาร IM ที่โพสต์แล้วของคลังนี้ ลงวันที่หลังวันที่ตรวจนับ (ไม่รวมใบปรับยอดของใบนี้เอง) — เตือนเท่านั้น
const LATER_DOC_LIMIT = 200;
const findLaterDocs = async (db, h) => {
    const r = await db.query(`
        SELECT t.id, t.doc_no, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, t.status,
               sd.doc_code, sd.doc_name_thai, sd.doc_name_eng, sd.sys_doc_type,
               (t.to_warehouse_id = $1 AND t.warehouse_id <> $1) AS is_transfer_in,
               COUNT(*) OVER () AS total
          FROM im_transaction t JOIN sa_module_document sd ON sd.id = t.doc_id
         WHERE (t.warehouse_id = $1 OR t.to_warehouse_id = $1) AND t.doc_date > $2::date
           AND t.status IN ('Posted','Received','Delivered') AND t.id IS DISTINCT FROM $3
         ORDER BY t.doc_date, t.doc_no LIMIT ${LATER_DOC_LIMIT}`, [h.warehouse_id, ymd(h.count_date), h.im_transaction_id || null]);
    return { total: r.rows.length ? Number(r.rows[0].total) : 0, rows: r.rows.map(({ total, ...x }) => x) };
};

// ── Fetch ────────────────────────────────────────────────────────────────────────
const HEADER_SELECT = `
    SELECT c.*, to_char(c.count_date, 'YYYY-MM-DD') AS count_date,
           w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, w.branch_id,
           sl.location_code AS scope_location_code, sl.location_name AS scope_location_name, sl.location_name_en AS scope_location_name_en,
           t.doc_no AS im_transaction_doc_no
      FROM im_stock_count c
      LEFT JOIN im_warehouse w    ON w.id = c.warehouse_id
      LEFT JOIN im_location sl    ON sl.id = c.scope_location_id
      LEFT JOIN im_transaction t  ON t.id = c.im_transaction_id`;

// ระหว่างนับ (Posted) ยอดระบบคำนวณใหม่ทุกครั้งที่โหลด — เอกสารที่ลงวันที่ก่อนวันนับแต่บันทึกทีหลังจึงถูกนับรวม
const fetchRowById = async (pool, id) => {
    const st = (await pool.query(`SELECT status, warehouse_id FROM im_stock_count WHERE id = $1`, [id])).rows[0];
    if (!st) return null;
    if (st.status === 'Posted') await recomputeSystemQty(pool, id);
    const header = (await pool.query(`${HEADER_SELECT} WHERE c.id = $1`, [id])).rows[0];
    const details = (await pool.query(`
        SELECT ${LINE_SELECT}, ${UOM_COUNTS_SQL}, ${COUNT_UNITS_SQL}
          FROM im_stock_count_detail d ${LINE_JOINS}
         WHERE d.header_id = $1 ORDER BY d.line_no`, [id])).rows;
    const locations = (await pool.query(`
        SELECT id, parent_id, location_code, location_name, location_name_en, location_type, sort_order, is_active
          FROM im_location WHERE warehouse_id = $1 ORDER BY sort_order NULLS LAST, location_code`, [st.warehouse_id])).rows;
    const printLogs = (await pool.query(`
        SELECT id, print_no, location_id, location_code, options, reason, printed_at, printed_by
          FROM im_stock_count_print_log WHERE header_id = $1 ORDER BY print_no`, [id])).rows;
    const open = !['Closed', 'Void', 'Deleted'].includes(header.status);
    await DA.ensureDocApprovalSchema(pool);
    return {
        ...header, details, locations, print_logs: printLogs,
        overlaps: open ? await findOverlaps(pool, id) : [],
        later_docs: open ? await findLaterDocs(pool, header) : { total: 0, rows: [] },
        approvals: await DA.loadApprovals(pool, KIND, Number(id)),
        ...(await computeCountBlocks(pool, id)),
        reverse_history: await getReverseHistory(pool, 'im_stock_count', Number(id)),
    };
};

// GET /im_stock_count?statuses=&warehouse_id=&date_from=&date_to=&q=  — รายการพร้อมความคืบหน้าการนับ
const fetchRows = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImStockCountTable(client);
        const { warehouse_id, status, statuses, date_from, date_to, exclude_closed_void, q } = req.query;
        const where = [];
        const params = [];
        if (warehouse_id) { params.push(warehouse_id); where.push(`c.warehouse_id = $${params.length}`); }
        const sts = strs(statuses ?? status);
        if (sts.length) { params.push(sts); where.push(`c.status = ANY($${params.length}::text[])`); }
        else where.push(`c.status <> 'Deleted'`);
        if (date_from) { params.push(date_from); where.push(`c.count_date >= $${params.length}`); }
        if (date_to) { params.push(date_to); where.push(`c.count_date <= $${params.length}`); }
        if (exclude_closed_void === 'true') where.push(`c.status NOT IN ('Closed','Void','Deleted')`);
        if (q && String(q).trim()) {
            params.push(`%${String(q).trim()}%`);
            where.push(`(c.count_no ILIKE $${params.length} OR c.description ILIKE $${params.length}
                         OR w.warehouse_code ILIKE $${params.length} OR w.warehouse_name_th ILIKE $${params.length}
                         OR w.warehouse_name_en ILIKE $${params.length})`);
        }
        const result = await client.query(`
            SELECT c.*, to_char(c.count_date, 'YYYY-MM-DD') AS count_date,
                   w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                   sl.location_code AS scope_location_code,
                   s.line_count, s.counted_count, s.variance_count, s.variance_value
              FROM im_stock_count c
              LEFT JOIN im_warehouse w ON w.id = c.warehouse_id
              LEFT JOIN im_location sl ON sl.id = c.scope_location_id
              LEFT JOIN LATERAL (
                  SELECT COUNT(*)::int AS line_count,
                         COUNT(*) FILTER (WHERE d.counted_qty IS NOT NULL)::int AS counted_count,
                         COUNT(*) FILTER (WHERE d.counted_qty IS NOT NULL AND d.counted_qty <> COALESCE(d.system_qty,0))::int AS variance_count,
                         COALESCE(SUM((d.counted_qty - COALESCE(d.system_qty,0)) * COALESCE(d.unit_cost,0))
                                  FILTER (WHERE d.counted_qty IS NOT NULL), 0) AS variance_value
                    FROM im_stock_count_detail d WHERE d.header_id = c.id
              ) s ON true
             WHERE ${where.join(' AND ')}
             ORDER BY c.count_date DESC, c.id DESC`, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching im_stock_count list:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

const fetchRow = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImStockCountTable(client);
        const data = await fetchRowById(client, req.params.id);
        if (!data) return res.status(404).json({ message: 'Not found.' });
        res.status(200).json(data);
    } catch (error) {
        console.error('Error fetching im_stock_count row:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

const sendErr = (res, label, error) => {
    if (!error.status) console.error(`Error ${label} im_stock_count:`, error);
    res.status(httpStatus(error)).json({ message: error.message || 'Internal server error', ...(error.extra || {}) });
};

// ขอบเขตการนับจาก body (ไม่ส่ง = ทั้งคลัง)
const scopeOf = (b = {}) => ({
    scope_location_id: Number(b.scope_location_id) || null,
    scope_category_ids: ints(b.scope_category_ids).join(',') || null,
    scope_item_code_from: String(b.scope_item_code_from || '').trim() || null,
    scope_item_code_to: String(b.scope_item_code_to || '').trim() || null,
    scope_include_zero: b.scope_include_zero === true || b.scope_include_zero === 'true',
    scope_include_negative: !(b.scope_include_negative === false || b.scope_include_negative === 'false'),
});
const SCOPE_KEYS = ['scope_location_id', 'scope_category_ids', 'scope_item_code_from', 'scope_item_code_to', 'scope_include_zero', 'scope_include_negative'];
const sameScope = (a, b) => SCOPE_KEYS.every(k => String(a[k] ?? '') === String(b[k] ?? ''));

const reseed = async (client, id) => {
    const h = (await client.query(`SELECT * FROM im_stock_count WHERE id = $1`, [id])).rows[0];
    await client.query(`DELETE FROM im_stock_count_detail WHERE header_id = $1`, [id]);
    await insertLines(client, id, await seedLines(client, h));
};

// POST /im_stock_count — ร่าง พร้อมรายการตามขอบเขตการนับ (ยอด ณ วันที่ตรวจนับ)
const addRow = async (req, res) => {
    const { warehouse_id, count_date, description } = req.body;
    const scope = scopeOf(req.body);
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImStockCountTable(client);
        if (!warehouse_id) throw httpErr(400, 'กรุณาระบุคลังสินค้า');
        if (!count_date) throw httpErr(400, 'กรุณาระบุวันที่ตรวจนับ');

        let countNo = await generateNextCode(client, count_date);
        const hRes = await client.query(`
            INSERT INTO im_stock_count (warehouse_id, count_date, description, status, count_no, created_by, updated_by,
                scope_location_id, scope_category_ids, scope_item_code_from, scope_item_code_to, scope_include_zero, scope_include_negative)
            VALUES ($1,$2,$3,'Draft',$4,$5,$5,$6,$7,$8,$9,$10,$11) RETURNING id
        `, [warehouse_id, count_date, description || null, countNo, userName,
            scope.scope_location_id, scope.scope_category_ids, scope.scope_item_code_from, scope.scope_item_code_to,
            scope.scope_include_zero, scope.scope_include_negative]);
        const headerId = hRes.rows[0].id;
        if (!countNo) {
            countNo = `CNT-${headerId.toString().padStart(6, '0')}`;
            await client.query(`UPDATE im_stock_count SET count_no=$1 WHERE id=$2`, [countNo, headerId]);
        }
        await reseed(client, headerId);
        await client.query('COMMIT');
        res.status(201).json(await fetchRowById(req.dbPool, headerId));
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'adding', error);
    } finally { client.release(); }
};

// PUT /im_stock_count/:id — แก้หัวเอกสาร + ขอบเขต (ร่างเท่านั้น) เปลี่ยนคลัง/ขอบเขต/วันที่ = สร้างรายการใหม่
const updateHeader = async (req, res) => {
    const { id } = req.params;
    const { warehouse_id, count_date, description } = req.body;
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const cur = (await client.query(`SELECT * FROM im_stock_count WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!cur) throw httpErr(404, 'Not found');
        if (cur.status !== 'Draft') throw httpErr(400, 'แก้ไขข้อมูลเอกสารได้เฉพาะสถานะร่างเท่านั้น');
        const scope = req.body.scope_location_id !== undefined || req.body.scope_category_ids !== undefined
            || req.body.scope_item_code_from !== undefined || req.body.scope_include_zero !== undefined
            ? scopeOf(req.body) : Object.fromEntries(SCOPE_KEYS.map(k => [k, cur[k]]));
        const changed = Number(warehouse_id) !== Number(cur.warehouse_id) || String(count_date) !== ymd(cur.count_date)
            || !sameScope(scope, cur);
        await client.query(`
            UPDATE im_stock_count SET warehouse_id=$1, count_date=$2, description=$3, updated_by=$4, updated_at=NOW(),
                   scope_location_id=$6, scope_category_ids=$7, scope_item_code_from=$8, scope_item_code_to=$9,
                   scope_include_zero=$10, scope_include_negative=$11
             WHERE id=$5
        `, [warehouse_id, count_date, description || null, userName, id,
            scope.scope_location_id, scope.scope_category_ids, scope.scope_item_code_from, scope.scope_item_code_to,
            scope.scope_include_zero, scope.scope_include_negative]);
        if (changed) await reseed(client, id);
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'updating', error);
    } finally { client.release(); }
};

// PUT /:id/resync — "โหลดผังใหม่" (ร่างเท่านั้น) ดึงรายการตามขอบเขต ณ วันที่ตรวจนับใหม่ทั้งหมด
const resyncLines = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const h = (await client.query(`SELECT status FROM im_stock_count WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!h) throw httpErr(404, 'Not found');
        if (h.status !== 'Draft') throw httpErr(400, 'โหลดผังใหม่ได้เฉพาะสถานะร่างเท่านั้น');
        await reseed(client, id);
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'resyncing', error);
    } finally { client.release(); }
};

// PUT /:id/post — "บันทึกใบตรวจนับ": ร่าง -> Posted ห้ามมีใบทับซ้อน (ข้อ 7) คำนวณยอดระบบ + ต้นทุนตั้งต้น
const postCount = async (req, res) => {
    const { id } = req.params;
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const header = (await client.query(`SELECT * FROM im_stock_count WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!header) throw httpErr(404, 'Not found');
        if (header.status !== 'Draft') {
            if (header.status === 'Posted') { await client.query('COMMIT'); return res.status(200).json(await fetchRowById(req.dbPool, id)); }
            throw httpErr(400, 'สถานะเอกสารไม่ถูกต้อง');
        }
        // ล็อกใบอื่นของคลังเดียวกันกันบันทึกพร้อมกัน แล้วตรวจทับซ้อน
        await client.query(`SELECT id FROM im_stock_count WHERE warehouse_id=$1 AND status = ANY($2::text[]) FOR UPDATE`,
            [header.warehouse_id, OPEN_STATUSES]);
        const n = (await client.query(`SELECT COUNT(*)::int AS n FROM im_stock_count_detail WHERE header_id=$1`, [id])).rows[0].n;
        if (n === 0) throw httpErr(400, 'ยังไม่มีรายการให้ตรวจนับ');
        const overlaps = await findOverlaps(client, id);
        if (overlaps.length) {
            throw httpErr(400, `มีใบตรวจนับที่ยังไม่ปิดซึ่งมีสินค้าและตำแหน่งเดียวกัน: ${overlaps.map(o => o.count_no).join(', ')}`,
                { extra: { code: 'OVERLAP', overlaps } });
        }
        await recomputeSystemQty(client, id);
        await applyDefaultCosts(client, id, header.warehouse_id);
        await client.query(`UPDATE im_stock_count SET status='Posted', posted_at=NOW(), posted_by=$1, updated_by=$1, updated_at=NOW() WHERE id=$2`,
            [userName, id]);
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'posting', error);
    } finally { client.release(); }
};

// PUT /:id/print_count { reason, location_id, location_code, options } — ก่อนพิมพ์ใบตรวจนับ (ข้อ 10)
// ครั้งแรกไม่ต้องมีเหตุผล พิมพ์ซ้ำต้องมีเหตุผล — เก็บประวัติทุกครั้ง
const incrementPrintCount = async (req, res) => {
    const { id } = req.params;
    const { reason, location_id, location_code, options } = req.body || {};
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImStockCountTable(client);
        const h = (await client.query(`SELECT status, print_count FROM im_stock_count WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!h) throw httpErr(404, 'Not found');
        if (['Void', 'Deleted'].includes(h.status)) throw httpErr(400, 'ใบตรวจนับนี้ถูกยกเลิกหรือลบแล้ว');
        if (Number(h.print_count) > 0 && !String(reason || '').trim()) throw httpErr(400, 'พิมพ์ซ้ำต้องระบุเหตุผล');
        const printNo = Number(h.print_count) + 1;
        await client.query(`UPDATE im_stock_count SET print_count=$1 WHERE id=$2`, [printNo, id]);
        await client.query(`
            INSERT INTO im_stock_count_print_log (header_id, print_no, location_id, location_code, options, reason, printed_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [id, printNo, Number(location_id) || null, location_code || null, options ? String(options) : null,
             String(reason || '').trim() || null, userName]);
        await client.query('COMMIT');
        res.status(200).json({ print_count: printNo });
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'printing', error);
    } finally { client.release(); }
};

// GET /:id/lines?location_id= — บรรทัดภายใต้ตำแหน่ง (ไม่ส่ง = ทั้งใบ)
const fetchLinesForRecording = async (req, res) => {
    const { id } = req.params;
    const { location_id } = req.query;
    const client = await req.dbPool.connect();
    try {
        await ensureImStockCountTable(client);
        const h = (await client.query(`SELECT status, warehouse_id FROM im_stock_count WHERE id=$1`, [id])).rows[0];
        if (!h) return res.status(404).json({ message: 'Not found' });
        const params = [id];
        let locWhere = '';
        if (location_id) { params.push(location_id); locWhere = ` AND d.location_id IN ${locSubtreeSql('$2')}`; }
        const result = await client.query(`
            SELECT ${LINE_SELECT}, ${UOM_COUNTS_SQL}, ${COUNT_UNITS_SQL}
              FROM im_stock_count_detail d ${LINE_JOINS}
             WHERE d.header_id = $1${locWhere}
             ORDER BY l.sort_order NULLS FIRST, l.location_code NULLS FIRST, d.line_no`, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching im_stock_count lines:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

const assertPosted = async (client, id, label = 'บันทึกยอดตรวจนับ') => {
    const h = (await client.query(`SELECT * FROM im_stock_count WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!h) throw httpErr(404, 'Not found');
    if (h.status !== 'Posted') throw httpErr(400, `${label}ได้เฉพาะใบตรวจนับที่บันทึกแล้วและยังไม่ส่งขออนุมัติ`);
    return h;
};

// Serial นับได้ 0 หรือ 1 เท่านั้น (ข้อ 4)
const assertSerialQty = (det, counted) => {
    if (det.serial_no && counted != null && ![0, 1].includes(Number(counted))) {
        throw httpErr(400, `${det.item_code} Serial ${det.serial_no}: ยอดนับต้องเป็น 0 หรือ 1`);
    }
};
const numOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

// PUT /:id/counts { lines: [{ id, counted_qty?, uom_counts?, unit_cost?, remark? }] }
//   แก้เฉพาะช่องที่ส่งมา (เดิมเขียนต้นทุน/หมายเหตุเป็นค่าว่างเมื่อไม่ส่ง) — ต้นทุนจากระบบแก้ไม่ได้ (ข้อ 3)
const updateCounts = async (req, res) => {
    const { id } = req.params;
    const { lines } = req.body;
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImStockCountTable(client);
        await assertPosted(client, id);
        for (const l of (lines || [])) {
            const det = (await client.query(`SELECT * FROM im_stock_count_detail WHERE id=$1 AND header_id=$2`, [l.id, id])).rows[0];
            if (!det) continue;
            const sets = [];
            const vals = [];
            const set = (col, v) => { vals.push(v); sets.push(`${col}=$${vals.length}`); };
            if ('counted_qty' in l || 'uom_counts' in l) {
                // uom_counts = นับหลายหน่วย (counted_qty คำนวณเอง) ไม่ส่ง/ว่าง = กรอกยอดหน่วยหลักตรง ๆ
                let counted = numOrNull(l.counted_qty);
                if (counted != null && (!Number.isFinite(counted) || counted < 0)) throw httpErr(400, `${det.item_code}: ยอดนับต้องเป็นตัวเลขไม่ติดลบ`);
                let uomRows = [];
                if (Array.isArray(l.uom_counts) && l.uom_counts.length) {
                    try {
                        const r = await resolveUomCounts(client, det.item_id, l.uom_counts);
                        counted = r.counted; uomRows = r.rows;
                    } catch (e) {
                        if (e.code === 'UOM') { e.message = `${det.item_code}: ${e.message}`; e.status = 400; }
                        throw e;
                    }
                }
                assertSerialQty(det, counted);
                await client.query(`DELETE FROM im_stock_count_detail_uom WHERE detail_id=$1`, [det.id]);
                for (const u of uomRows) {
                    await client.query(`INSERT INTO im_stock_count_detail_uom (detail_id, uom_id, qty, conversion_factor) VALUES ($1,$2,$3,$4)`,
                        [det.id, u.uom_id, u.qty, u.factor]);
                }
                const changed = String(numOrNull(det.counted_qty)) !== String(counted);
                set('counted_qty', counted);
                if (changed) { set('counted_by', counted == null ? null : userName); sets.push(counted == null ? 'counted_at=NULL' : 'counted_at=NOW()'); }
            }
            if ('unit_cost' in l && !det.cost_from_system) {
                const c = numOrNull(l.unit_cost);
                if (c != null && (!Number.isFinite(c) || c < 0)) throw httpErr(400, `${det.item_code}: ต้นทุนต่อหน่วยต้องเป็นตัวเลขไม่ติดลบ`);
                set('unit_cost', c);
            }
            if ('remark' in l) set('remark', String(l.remark ?? '').trim() || null);
            if (!sets.length) continue;
            vals.push(det.id);
            await client.query(`UPDATE im_stock_count_detail SET ${sets.join(', ')} WHERE id=$${vals.length}`, vals);
        }
        await client.query(`UPDATE im_stock_count SET updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, id]);
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'updating counts', error);
    } finally { client.release(); }
};

// POST /:id/lines { item_id, location_id, lot_no, serial_no, counted_qty, unit_cost, remark } — สินค้าที่พบเพิ่ม (ข้อ 12)
//   ยอดระบบ = ยอด ณ วันที่ตรวจนับของสินค้านั้นในตำแหน่งนั้น (ปกติ 0) ห้ามซ้ำกับบรรทัดเดิม
const addLine = async (req, res) => {
    const { id } = req.params;
    const b = req.body || {};
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImStockCountTable(client);
        const h = await assertPosted(client, id, 'เพิ่มสินค้าที่พบเพิ่ม');
        const item = (await client.query(`SELECT * FROM im_item WHERE id=$1`, [b.item_id])).rows[0];
        if (!item) throw httpErr(400, 'ไม่พบสินค้า');
        if (item.item_type && item.item_type !== 'STOCK') throw httpErr(400, `${item.item_code} ไม่ใช่สินค้าที่เก็บสต็อก`);
        const locationId = Number(b.location_id) || null;
        if (locationId) {
            const loc = (await client.query(`SELECT warehouse_id FROM im_location WHERE id=$1`, [locationId])).rows[0];
            if (!loc || Number(loc.warehouse_id) !== Number(h.warehouse_id)) throw httpErr(400, 'ตำแหน่งไม่อยู่ในคลังของใบตรวจนับนี้');
        }
        const lotNo = String(b.lot_no || '').trim() || null;
        const serialNo = item.costing_method === 'SPECIFIC' ? (String(b.serial_no || '').trim() || null) : null;
        if (item.costing_method === 'SPECIFIC' && !serialNo) throw httpErr(400, `${item.item_code} เป็นสินค้าระบุตัว กรุณาระบุ Serial No.`);
        const dup = (await client.query(`
            SELECT line_no FROM im_stock_count_detail
             WHERE header_id=$1 AND item_id=$2 AND COALESCE(location_id,0)=COALESCE($3::int,0) AND COALESCE(lot_no,'')=COALESCE($4,'')
               AND COALESCE(serial_no,'')=COALESCE($5,'') LIMIT 1`, [id, item.id, locationId, lotNo, serialNo])).rows[0];
        if (dup) throw httpErr(400, `${item.item_code} มีอยู่ในใบนี้แล้ว (บรรทัดที่ ${dup.line_no})`);
        if (serialNo) {
            const other = (await client.query(`SELECT line_no FROM im_stock_count_detail WHERE header_id=$1 AND item_id=$2 AND serial_no=$3 LIMIT 1`,
                [id, item.id, serialNo])).rows[0];
            if (other) throw httpErr(400, `Serial ${serialNo} มีอยู่ในใบนี้แล้ว (บรรทัดที่ ${other.line_no})`);
        }
        const counted = numOrNull(b.counted_qty);
        if (counted != null && (!Number.isFinite(counted) || counted < 0)) throw httpErr(400, 'ยอดนับต้องเป็นตัวเลขไม่ติดลบ');
        if (serialNo && counted != null && ![0, 1].includes(counted)) throw httpErr(400, 'ยอดนับของสินค้า Serial ต้องเป็น 0 หรือ 1');
        let cost = numOrNull(b.unit_cost);
        if (cost == null) cost = await defaultUnitCost(client, item, { warehouseId: h.warehouse_id, locationId, lotNo, serialNo });
        const lineNo = Number((await client.query(`SELECT COALESCE(MAX(line_no),0)+1 AS n FROM im_stock_count_detail WHERE header_id=$1`, [id])).rows[0].n);
        const ins = (await client.query(`
            INSERT INTO im_stock_count_detail
                (header_id, line_no, item_id, item_code, item_name, item_name_en, location_id, lot_no, serial_no, uom_id,
                 counted_qty, unit_cost, remark, counted_by, counted_at, is_added)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,CASE WHEN $11::numeric IS NULL THEN NULL ELSE NOW() END,true)
            RETURNING id`,
            [id, lineNo, item.id, item.item_code, item.item_name_th, item.item_name_en, locationId, lotNo, serialNo, item.base_uom_id,
             counted, cost, String(b.remark || '').trim() || null, counted == null ? null : userName])).rows[0];
        await client.query(`UPDATE im_stock_count SET updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, id]);
        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, id);
        res.status(201).json({ ...full, added_line_id: ins.id });
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'adding line', error);
    } finally { client.release(); }
};

// DELETE /:id/lines/:lineId — ลบบรรทัดที่เพิ่มเอง (ก่อนส่งขออนุมัติ)
const deleteLine = async (req, res) => {
    const { id, lineId } = req.params;
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await assertPosted(client, id, 'ลบบรรทัด');
        const det = (await client.query(`SELECT is_added FROM im_stock_count_detail WHERE id=$1 AND header_id=$2`, [lineId, id])).rows[0];
        if (!det) throw httpErr(404, 'ไม่พบบรรทัด');
        if (!det.is_added) throw httpErr(400, 'ลบได้เฉพาะบรรทัดสินค้าที่พบเพิ่ม');
        await client.query(`DELETE FROM im_stock_count_detail WHERE id=$1`, [lineId]);
        await client.query(`UPDATE im_stock_count SET updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, id]);
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'deleting line', error);
    } finally { client.release(); }
};

// PUT /:id/recount { line_ids, reason } — ส่งนับซ้ำ (ข้อ 15): เก็บยอดนับครั้งแรก ล้างยอดนับให้นับใหม่
const recountLines = async (req, res) => {
    const { id } = req.params;
    const ids = ints((req.body?.line_ids || []).join(','));
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImStockCountTable(client);
        await assertPosted(client, id, 'ส่งนับซ้ำ');
        if (!ids.length) throw httpErr(400, 'กรุณาเลือกรายการที่จะส่งนับซ้ำ');
        await client.query(`DELETE FROM im_stock_count_detail_uom WHERE detail_id IN
                              (SELECT id FROM im_stock_count_detail WHERE header_id=$1 AND id = ANY($2::int[]))`, [id, ids]);
        const r = await client.query(`
            UPDATE im_stock_count_detail
               SET first_counted_qty = COALESCE(first_counted_qty, counted_qty), counted_qty = NULL, counted_by = NULL, counted_at = NULL,
                   recount_at = NOW(), recount_by = $3
             WHERE header_id = $1 AND id = ANY($2::int[]) AND counted_qty IS NOT NULL`, [id, ids, userName]);
        await client.query(`UPDATE im_stock_count SET updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, id]);
        await client.query('COMMIT');
        res.status(200).json({ ...(await fetchRowById(req.dbPool, id)), recount_lines: r.rowCount });
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'recounting', error);
    } finally { client.release(); }
};

// ── สรุปผลก่อนส่งขออนุมัติ (ข้อ 16-17) ─────────────────────────────────────────────────
const SUMMARY_LINES_SQL = `
    SELECT d.id, d.line_no, d.item_id, d.item_code, d.location_id, d.lot_no, d.serial_no, d.system_qty, d.counted_qty,
           d.first_counted_qty, d.unit_cost, d.cost_from_system, d.is_added, d.remark,
           COALESCE(i.item_name_th, d.item_name) AS item_name_th, i.item_name_en, i.costing_method,
           cat.id AS category_id, cat.category_code, cat.category_name_th, cat.category_name_en,
           l.location_code, u.uom_code, u.uom_name_th, u.uom_name_en
      FROM im_stock_count_detail d ${LINE_JOINS}
     WHERE d.header_id = $1 ORDER BY d.line_no`;

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const computeSummary = async (db, id) => {
    const h = (await db.query(`SELECT * FROM im_stock_count WHERE id=$1`, [id])).rows[0];
    if (!h) return null;
    if (h.status === 'Posted') {
        await recomputeSystemQty(db, id);
        await applyDefaultCosts(db, id, h.warehouse_id);
    }
    const thr = await fetchCountThresholds(db);
    const lines = (await db.query(SUMMARY_LINES_SQL, [id])).rows;
    const t = { lines: lines.length, counted: 0, matched: 0, over_count: 0, over_value: 0, short_count: 0, short_value: 0,
        counted_value: 0, added: 0, recount: 0 };
    const missingCost = [], high = [], byCat = new Map(), varLines = [];
    for (const d of lines) {
        if (d.is_added) t.added++;
        if (d.first_counted_qty != null) t.recount++;
        if (d.counted_qty == null) continue;
        t.counted++;
        const sys = Number(d.system_qty) || 0, cnt = Number(d.counted_qty);
        const cost = d.unit_cost == null ? null : Number(d.unit_cost);
        const v = cnt - sys;
        t.counted_value += cnt * (cost || 0);
        if (Math.abs(v) < 0.0000005) { t.matched++; continue; }
        const val = v * (cost || 0);
        if (v > 0) { t.over_count++; t.over_value += val; } else { t.short_count++; t.short_value += val; }
        if (v > 0 && cost == null && d.costing_method !== 'STANDARD') missingCost.push(d.id);
        const pct = sys !== 0 ? Math.abs(v / sys) * 100 : null;
        if (Math.abs(val) >= thr.value || (pct != null && pct >= thr.pct)) high.push(d.id);
        const k = d.category_id || 0;
        const c = byCat.get(k) || { category_id: d.category_id, category_code: d.category_code, category_name_th: d.category_name_th,
            category_name_en: d.category_name_en, lines: 0, over_value: 0, short_value: 0 };
        c.lines++;
        if (v > 0) c.over_value += val; else c.short_value += val;
        byCat.set(k, c);
        varLines.push({ ...d, variance: v, value: val });
    }
    t.net_value = t.over_value + t.short_value;

    // ตัวอย่างรายการบัญชี (ประมาณการด้วยต้นทุน/หน่วยของใบ — ตอนปรับยอดจริงรายการลดใช้ต้นทุนจริงของสต็อก)
    let journal = { lines: [], error: null, doc_code: null };
    try {
        const doc = (await db.query(`
            SELECT doc_code FROM sa_module_document
             WHERE sys_module='31' AND sys_doc_type='80' AND is_doc_type=true AND is_active=true ORDER BY sort_order LIMIT 1`)).rows[0];
        if (!doc) throw new Error('ไม่พบประเภทเอกสารปรับยอดสินค้า (AJS)');
        journal.doc_code = doc.doc_code;
        const setup = (await fetchSetupByDocCode(db, doc.doc_code)) || {};
        if (!setup.variance_account_id && varLines.length) throw new Error(`ยังไม่ได้ตั้งบัญชีผลต่างจากการตรวจนับของ ${doc.doc_code}`);
        const acc = new Map();
        const add = (accountId, dr, cr) => {
            const a = acc.get(accountId) || { account_id: accountId, debit: 0, credit: 0 };
            a.debit += dr; a.credit += cr; acc.set(accountId, a);
        };
        const itemAcc = new Map();
        for (const d of varLines) {
            if (!itemAcc.has(d.item_id)) {
                itemAcc.set(d.item_id, await resolveInventoryAccount(db, d.item_id, h.warehouse_id, setup.inventory_account_id));
            }
            const inv = itemAcc.get(d.item_id);
            if (d.value > 0) { add(inv, d.value, 0); add(Number(setup.variance_account_id), 0, d.value); }
            else if (d.value < 0) { add(inv, 0, -d.value); add(Number(setup.variance_account_id), -d.value, 0); }
        }
        const ids = [...acc.keys()];
        const names = new Map((await db.query(`SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`,
            [ids])).rows.map(r => [Number(r.id), r]));
        journal.lines = [...acc.values()].map(a => ({ ...a, debit: r2(a.debit), credit: r2(a.credit), ...(names.get(Number(a.account_id)) || {}),
            is_variance: Number(a.account_id) === Number(setup.variance_account_id) }))
            .sort((a, b) => (a.is_variance - b.is_variance) || String(a.account_code).localeCompare(String(b.account_code)));
    } catch (e) {
        journal.error = e.message;
    }

    const period = (await db.query(`
        SELECT period_name, gl_status, im_status FROM gl_posting_period
         WHERE $1::date BETWEEN period_start_date AND period_end_date ORDER BY period_start_date LIMIT 1`, [ymd(h.count_date)])).rows[0] || null;
    const emptyParams = [id, h.warehouse_id];
    let scopeLoc = '';
    if (h.scope_location_id) { emptyParams.push(h.scope_location_id); scopeLoc = ` AND l.id IN ${locSubtreeSql('$3')}`; }
    const emptyBins = (await db.query(`
        SELECT l.id, l.location_code, l.location_name, l.location_name_en FROM im_location l
         WHERE l.warehouse_id = $2 AND l.location_type = 'BIN' AND l.is_active${scopeLoc}
           AND NOT EXISTS (SELECT 1 FROM im_stock_count_detail d WHERE d.header_id = $1 AND d.location_id = l.id)
         ORDER BY l.location_code`, emptyParams)).rows;
    for (const k of ['over_value', 'short_value', 'net_value', 'counted_value']) t[k] = r2(t[k]);
    return {
        status: h.status, totals: t, thresholds: thr,
        missing_cost_ids: missingCost, high_ids: high,
        by_category: [...byCat.values()].map(c => ({ ...c, over_value: r2(c.over_value), short_value: r2(c.short_value),
            net_value: r2(c.over_value + c.short_value) })).sort((a, b) => String(a.category_code ?? '~').localeCompare(String(b.category_code ?? '~'))),
        journal, period, empty_bins: emptyBins,
        later_docs: await findLaterDocs(db, h), overlaps: await findOverlaps(db, id),
        lines: varLines.map(({ value, variance, ...d }) => ({ ...d, variance, variance_value: r2(value) })),
    };
};

// GET /:id/summary
const fetchSummary = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImStockCountTable(client);
        const s = await computeSummary(client, req.params.id);
        if (!s) return res.status(404).json({ message: 'Not found' });
        res.status(200).json(s);
    } catch (error) {
        console.error('Error fetching im_stock_count summary:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// ── ส่งขออนุมัติ / อนุมัติ / ไม่อนุมัติ (คิวผู้อนุมัติของเมนู — utils/docApproval.js) ──────────
const approvalAction = (label, work) => async (req, res) => {
    const { id } = req.params;
    const ctx = {
        userId: Number(req.headers.userid) || null, userName: req.headers.username || null,
        menuId: req.body?.menu_id, remarks: req.body?.remarks,
    };
    await DA.ensureDocApprovalSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImStockCountTable(client);
        const header = (await client.query(`SELECT * FROM im_stock_count WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!header) throw DA.httpErr(404, 'Not found');
        await work(client, header, ctx);
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error(`Error ${label} im_stock_count:`, error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

const markApproved = (client, id, userName) => client.query(`
    UPDATE im_stock_count SET status='Approved', approved_at=NOW(), approved_by=$1, updated_by=$1, updated_at=NOW()
     WHERE id=$2`, [userName, id]);

// PUT /:id/submit { menu_id } — Posted -> Submitted: คำนวณยอดระบบครั้งสุดท้าย (หลังจากนี้คงที่)
//   ต้องนับครบ, บรรทัดที่นับเกินต้องมีต้นทุน (ยกเว้น STANDARD), งวดของวันที่ตรวจนับต้องเปิด
const submitCount = approvalAction('submitting', async (client, header, { menuId, userName }) => {
    if (header.status !== 'Posted') throw DA.httpErr(400, 'ส่งขออนุมัติได้เฉพาะใบตรวจนับที่บันทึกแล้วเท่านั้น');
    const s = await computeSummary(client, header.id);
    const uncounted = s.totals.lines - s.totals.counted;
    if (uncounted > 0) throw DA.httpErr(400, `มี ${uncounted} รายการยังไม่ได้บันทึกยอดตรวจนับ`);
    if (s.missing_cost_ids.length) throw DA.httpErr(400, `มี ${s.missing_cost_ids.length} รายการนับได้มากกว่าระบบแต่ยังไม่มีต้นทุนต่อหน่วย`);
    if (!s.period || s.period.gl_status !== 'OPEN' || s.period.im_status !== 'OPEN') {
        throw DA.httpErr(400, `งวดบัญชี/งวด IM ของวันที่ตรวจนับ ${ymd(header.count_date)} ยังไม่เปิด`);
    }
    const q = await DA.buildQueue(client, { kind: KIND, recordId: header.id, menuId });
    await client.query(`
        UPDATE im_stock_count SET status='Submitted', approval_mode=$1, submitted_at=NOW(), submitted_by=$2,
               updated_by=$2, updated_at=NOW() WHERE id=$3`, [q.mode, userName, header.id]);
    if (q.count === 0) await markApproved(client, header.id, userName);
});

// PUT /:id/approve { remarks } — Submitted -> Approved เมื่ออนุมัติครบ (หรือคนใดคนหนึ่งถ้า ANY)
const approveCount = approvalAction('approving', async (client, header, { userId, userName, remarks }) => {
    if (header.status !== 'Submitted') throw DA.httpErr(400, 'อนุมัติได้เฉพาะเอกสารที่ส่งขออนุมัติแล้วเท่านั้น');
    const done = await DA.approveStep(client, { kind: KIND, recordId: header.id, userId, mode: header.approval_mode, remarks });
    if (done) await markApproved(client, header.id, userName);
});

// PUT /:id/reject { remarks } — Submitted -> Posted (ไม่อนุมัติ — แก้ยอดนับแล้วส่งใหม่ได้)
const rejectCount = approvalAction('rejecting', async (client, header, { userId, userName, remarks }) => {
    if (header.status !== 'Submitted') throw DA.httpErr(400, 'ไม่อนุมัติได้เฉพาะเอกสารที่ส่งขออนุมัติแล้วเท่านั้น');
    await DA.rejectStep(client, { kind: KIND, recordId: header.id, userId, remarks });
    await client.query(`UPDATE im_stock_count SET status='Posted', updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, header.id]);
});

// GET /im_stock_count/my_pending — ใบตรวจนับที่ถึงคิวผู้ใช้นี้อนุมัติ (กระดิ่งหน้า Home)
const fetchMyPending = async (req, res) => {
    const userId = Number(req.headers.userid);
    if (!userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    try {
        await DA.ensureDocApprovalSchema(req.dbPool);
        const client = await req.dbPool.connect();
        try { await ensureImStockCountTable(client); } finally { client.release(); }
        const r = await req.dbPool.query(`
            SELECT c.id, c.count_no AS doc_no, c.count_date AS doc_date, w.warehouse_name_th, w.warehouse_name_en, c.submitted_by
              FROM im_stock_count c LEFT JOIN im_warehouse w ON w.id = c.warehouse_id
             WHERE c.status = 'Submitted' AND ${DA.myTurnSql('c', '$1', '$2')}
             ORDER BY c.count_date DESC, c.id DESC`, [KIND, userId]);
        res.status(200).json(r.rows);
    } catch (error) {
        console.error('Error fetching im_stock_count my_pending:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// PUT /:id/close — บันทึกปรับยอด: Approved -> Closed สร้าง+โพสต์ AJS ลงวันที่ตรวจนับ (ข้อ 1)
//   ผลต่าง = ยอดนับ - ยอดระบบ ณ วันที่ตรวจนับ แล้วบวก/ลบจากยอดปัจจุบัน — เอกสารที่เกิดหลังวันนับจึงไม่หาย
//   (AJS '80' ตีความ counted_qty เป็นยอดเป้าหมาย จึงส่ง ยอดปัจจุบัน + ผลต่าง) Serial: นับได้ 1 = ต้องมี, 0 = ต้องไม่มี
const closeCount = async (req, res) => {
    const { id } = req.params;
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const header = (await client.query(`SELECT * FROM im_stock_count WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!header) throw httpErr(404, 'Not found');
        if (header.status !== 'Approved') throw httpErr(400, 'บันทึกปรับยอดได้เฉพาะเอกสารที่อนุมัติแล้วเท่านั้น');

        const dRes = await client.query(`
            SELECT d.*, i.costing_method FROM im_stock_count_detail d JOIN im_item i ON i.id = d.item_id
             WHERE d.header_id=$1 ORDER BY d.line_no`, [id]);
        const lines = [];
        for (const d of dRes.rows) {
            const delta = Number(d.counted_qty ?? 0) - Number(d.system_qty ?? 0);
            if (Math.abs(delta) < 0.0000005) continue;
            const base = {
                item_id: d.item_id, item_code: d.item_code, item_name: d.item_name,
                location_id: d.location_id, lot_no: d.lot_no, serial_no: d.serial_no, uom_id: d.uom_id, unit_cost: d.unit_cost,
            };
            if (d.costing_method === 'SPECIFIC') {
                if (!d.serial_no) throw httpErr(400, `${d.item_code} บรรทัดที่ ${d.line_no}: สินค้าระบุตัวต้องมี Serial No.`);
                const has = (await client.query(
                    `SELECT 1 FROM im_stock_layer WHERE item_id=$1 AND serial_no=$2 AND remaining_qty > 0 AND warehouse_id=$3`,
                    [d.item_id, d.serial_no, header.warehouse_id])).rows.length > 0 ? 1 : 0;
                const target = delta > 0 ? 1 : 0;
                if (target === has) continue; // สถานะปัจจุบันตรงกับผลนับแล้ว (เช่น ขาย Serial ที่หายไปแล้ว)
                lines.push({ ...base, system_qty: has, counted_qty: target });
                continue;
            }
            const cur = (await client.query(`SELECT qty_on_hand FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY} FOR UPDATE`,
                [d.item_id, header.warehouse_id, d.location_id || null, d.lot_no || null])).rows[0];
            const curQty = cur ? Number(cur.qty_on_hand) : 0;
            const target = Math.round((curQty + delta) * 1e6) / 1e6;
            if (target < 0) {
                throw httpErr(400, `${d.item_code}: ปรับลด ${Math.abs(delta)} แต่ยอดคงเหลือปัจจุบันมี ${curQty} (มีการจ่ายออกหลังวันตรวจนับ)`);
            }
            lines.push({ ...base, system_qty: curQty, counted_qty: target });
        }

        let imTransactionId = null;
        if (lines.length > 0) {
            // sys_doc_type='80' — ให้ insertAndPostAdjustment เลือก doc_code เริ่มต้นของมาตรฐานนี้เอง
            imTransactionId = await insertAndPostAdjustment(client, {
                sysDocType: '80', docDate: ymd(header.count_date), warehouseId: header.warehouse_id,
                description: header.description || `ปรับยอดจากใบตรวจนับ ${header.count_no}`,
                refDocNo: header.count_no, lines, createdBy: userName, action: 'Post',
                docNo: header.adj_doc_no || undefined, glDocNo: header.adj_gl_doc_no || undefined,
            });
        }
        await client.query(`
            UPDATE im_stock_count
            SET status='Closed', im_transaction_id=$1, closed_at=NOW(), closed_by=$2, updated_by=$2, updated_at=NOW()
            WHERE id=$3
        `, [imTransactionId, userName, id]);
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'closing', error);
    } finally { client.release(); }
};

// ===== ถอย / ยกเลิก / ลบ =====
// - ถอยทีละขั้น: Closed / Approved / Submitted → Posted (ยกเลิกการอนุมัติ/ถอนคำขอ), Posted → Draft (ปลดล็อกรายการ)
//   Closed ที่มีใบปรับยอด: ลบใบปรับยอดออกทั้งใบ (ย้อนสต็อก + ลบรายการบัญชี) เก็บเลขที่ใบปรับยอดและรายการบัญชีไว้
//   ใช้ซ้ำตอนบันทึกปรับยอดใหม่ — ทำได้เมื่องวดของใบปรับยอดยังเปิดและสินค้าที่ปรับเข้ายังไม่ถูกใช้
// - ยกเลิก: Posted / Approved (ไม่มีผลต่อสต็อก) หรือ Closed — ใบปรับยอดถูกยกเลิกด้วยรายการกลับวันนี้
// - ลบ: เฉพาะร่าง เก็บไว้ด้วยสถานะ Deleted
// ทุกการกระทำต้องมีเหตุผล และบันทึกที่ sa_document_reverse_log
const COUNT_BLOCK_MESSAGES = {
    NOT_REVERSIBLE: 'ถอยได้เฉพาะใบตรวจนับที่บันทึก อนุมัติ หรือปิดแล้ว',
    NOT_POSTED:     'ยกเลิกได้เฉพาะใบตรวจนับที่บันทึกแล้ว (ใบร่างให้ลบแทน)',
    NOT_DRAFT:      'ใบตรวจนับที่บันทึกแล้วลบไม่ได้ กรุณาถอยเป็นร่างก่อน',
    VOIDED:         'ใบตรวจนับนี้ถูกยกเลิกหรือลบแล้ว',
};

// เหตุที่ถอย / ยกเลิก / ลบไม่ได้ (null = ทำได้) + สถานะปลายทางของการถอย
const computeCountBlocks = async (db, id) => {
    const h = (await db.query(`
        SELECT c.status, c.im_transaction_id, t.doc_no AS adj_doc_no, t.status AS adj_status
          FROM im_stock_count c LEFT JOIN im_transaction t ON t.id = c.im_transaction_id
         WHERE c.id = $1`, [id])).rows[0];
    if (!h) return {};
    const pack = (code) => ({ code, ref: null, message: COUNT_BLOCK_MESSAGES[code] });
    if (h.status === 'Void' || h.status === 'Deleted') {
        return { reverse_block: pack('VOIDED'), reverse_to: null, void_block: pack('VOIDED'), delete_block: pack('VOIDED') };
    }
    let reverseTo = null, reverse = null, voidB = null;
    if (h.status === 'Draft') { reverse = pack('NOT_REVERSIBLE'); voidB = pack('NOT_POSTED'); }
    else if (h.status === 'Posted') reverseTo = 'Draft';
    else reverseTo = 'Posted'; // Submitted / Approved / Closed
    if (h.status === 'Closed' && h.im_transaction_id && h.adj_status === 'Posted') {
        const b = await computeImBlocks(db, h.im_transaction_id, { ignoreStockCount: true });
        const adj = (x) => x ? { code: x.code, ref: h.adj_doc_no, message: `ใบปรับยอด ${h.adj_doc_no}: ${x.message}` } : null;
        reverse = adj(b.reverse_block);
        voidB = adj(b.void_block);
    }
    return {
        reverse_block: reverse, reverse_to: reverseTo,
        void_block: voidB,
        delete_block: h.status === 'Draft' ? null : pack('NOT_DRAFT'),
    };
};

const sendBlock = async (client, res, b) => {
    await client.query('ROLLBACK');
    return res.status(400).json({ message: b.message, code: b.code, ref: b.ref });
};

// PUT /:id/reverse — ถอยหนึ่งขั้น
const reverseCount = async (req, res) => {
    const { id } = req.params;
    const reason = reasonOf(req);
    const userName = req.headers.username || null;
    if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการถอยเอกสาร' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const header = (await client.query(`SELECT * FROM im_stock_count WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!header) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        const blocks = await computeCountBlocks(client, id);
        if (blocks.reverse_block) return sendBlock(client, res, blocks.reverse_block);

        let adjDocNo = header.adj_doc_no, adjGlDocNo = header.adj_gl_doc_no;
        if (header.status === 'Closed' && header.im_transaction_id) {
            await client.query(`UPDATE im_stock_count SET im_transaction_id=NULL WHERE id=$1`, [id]);
            const r = await removeSystemImDocument(client, header.im_transaction_id);
            adjDocNo = r.docNo || adjDocNo;
            adjGlDocNo = r.glDocNo || adjGlDocNo;
        }
        // ผู้อนุมัติที่ยังไม่ตัดสินถูกข้าม — ส่งขออนุมัติใหม่ได้
        await DA.ensureDocApprovalSchema(client);
        await DA.skipPending(client, KIND, Number(id));
        await client.query(`
            UPDATE im_stock_count SET
                status=$1, adj_doc_no=$2, adj_gl_doc_no=$3,
                approved_at=NULL, approved_by=NULL, im_transaction_id=NULL, closed_at=NULL, closed_by=NULL,
                submitted_at=NULL, submitted_by=NULL,
                updated_by=$4, updated_at=NOW()
            WHERE id=$5
        `, [blocks.reverse_to, adjDocNo, adjGlDocNo, userName, id]);
        await logReverse(client, {
            sysModule: '31', tableName: 'im_stock_count', recordId: Number(id), docNo: header.count_no,
            fromStatus: header.status, toStatus: blocks.reverse_to, reason, userId: userIdOf(req),
        });
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error reversing im_stock_count:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// PUT /:id/void — ยกเลิก (Closed: ยกเลิกใบปรับยอดด้วยรายการกลับวันนี้)
const voidCount = async (req, res) => {
    const { id } = req.params;
    const reason = reasonOf(req);
    const userId = userIdOf(req);
    const userName = req.headers.username || null;
    if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการยกเลิก' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const header = (await client.query(`SELECT * FROM im_stock_count WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!header) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        const blocks = await computeCountBlocks(client, id);
        if (blocks.void_block) return sendBlock(client, res, blocks.void_block);

        if (header.status === 'Closed' && header.im_transaction_id) {
            const r = await voidImDocument(client, header.im_transaction_id, {
                reason: `${reason} (ใบตรวจนับ ${header.count_no})`, userId, userName, ignoreStockCount: true,
            });
            if (r.message) return sendBlock(client, res, r);
        }
        await DA.ensureDocApprovalSchema(client);
        await DA.skipPending(client, KIND, Number(id));
        await client.query(`
            UPDATE im_stock_count SET status='Void', void_reason=$1, voided_by=$2, voided_at=NOW(),
                   updated_by=$2, updated_at=NOW()
             WHERE id=$3`, [reason, userName, id]);
        await logReverse(client, {
            sysModule: '31', tableName: 'im_stock_count', recordId: Number(id), docNo: header.count_no,
            fromStatus: header.status, toStatus: 'Void', reason, userId,
        });
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error voiding im_stock_count:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// DELETE /:id — เฉพาะร่าง เก็บไว้ด้วยสถานะ Deleted
const deleteCount = async (req, res) => {
    const { id } = req.params;
    const reason = reasonOf(req);
    const userName = req.headers.username || null;
    if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการลบเอกสาร' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const header = (await client.query(`SELECT id, count_no, status FROM im_stock_count WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!header) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        const blocks = await computeCountBlocks(client, id);
        if (blocks.delete_block) return sendBlock(client, res, blocks.delete_block);
        await client.query(`UPDATE im_stock_count SET status='Deleted', updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, id]);
        await logReverse(client, {
            sysModule: '31', tableName: 'im_stock_count', recordId: Number(id), docNo: header.count_no,
            fromStatus: 'Draft', toStatus: 'Deleted', reason, userId: userIdOf(req),
        });
        await client.query('COMMIT');
        res.status(200).json({ message: 'Deleted' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error deleting im_stock_count:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};


// ── รายงานผลต่างการตรวจนับ (ข้อ 14) ───────────────────────────────────────────────────
// GET /im_stock_count/variance_report?count_ids=&date_from=&date_to=&statuses=&location_id=&variance=all|diff|short|over
//      &min_value=&min_pct= + ตัวกรองสินค้า/คลัง/สาขามาตรฐาน IM (utils/imReportFilter.js)
//   บรรทัดที่ยังไม่นับไม่มีผลต่าง (variance_qty = null) และไม่ผ่านตัวกรองมีผลต่าง/ขาด/เกิน
const fetchVarianceReport = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImStockCountTable(client);
        const q = req.query;
        const params = [];
        const where = [`c.status NOT IN ('Deleted')`];
        const countIds = ints(q.count_ids ?? q.count_id);
        if (countIds.length) { params.push(countIds); where.push(`c.id = ANY($${params.length}::int[])`); }
        if (q.date_from) { params.push(q.date_from); where.push(`c.count_date >= $${params.length}::date`); }
        if (q.date_to) { params.push(q.date_to); where.push(`c.count_date <= $${params.length}::date`); }
        const sts = strs(q.statuses);
        if (sts.length) { params.push(sts); where.push(`c.status = ANY($${params.length}::text[])`); }
        else where.push(`c.status <> 'Void'`);
        where.push(...imItemFilters(q, params, 'i'));
        where.push(...imWarehouseFilters(q, params, 'c.warehouse_id'));
        if (q.location_id) { params.push(q.location_id); where.push(`d.location_id IN ${locSubtreeSql(`$${params.length}`)}`); }
        const V = `(d.counted_qty - COALESCE(d.system_qty,0))`;
        const mode = q.variance || (q.variance_only === 'true' ? 'diff' : 'all');
        if (mode === 'diff') where.push(`d.counted_qty IS NOT NULL AND ${V} <> 0`);
        if (mode === 'short') where.push(`d.counted_qty IS NOT NULL AND ${V} < 0`);
        if (mode === 'over') where.push(`d.counted_qty IS NOT NULL AND ${V} > 0`);
        const minValue = Number(q.min_value) || 0, minPct = Number(q.min_pct) || 0;
        if (minValue > 0 || minPct > 0) {
            const conds = [];
            if (minValue > 0) { params.push(minValue); conds.push(`ABS(${V} * COALESCE(d.unit_cost,0)) >= $${params.length}`); }
            if (minPct > 0) { params.push(minPct); conds.push(`(COALESCE(d.system_qty,0) <> 0 AND ABS(${V} / d.system_qty) * 100 >= $${params.length})`); }
            where.push(`d.counted_qty IS NOT NULL AND (${conds.join(' AND ')})`);
        }
        const result = await client.query(`
            SELECT c.id AS count_id, c.count_no, to_char(c.count_date, 'YYYY-MM-DD') AS count_date, c.status, c.warehouse_id,
                   w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, w.branch_id,
                   d.id AS detail_id, d.line_no, d.item_id, d.item_code,
                   COALESCE(i.item_name_th, d.item_name) AS item_name_th, i.item_name_en, i.costing_method,
                   cat.id AS category_id, cat.category_code, cat.category_name_th, cat.category_name_en,
                   d.location_id, l.location_code, l.location_name, l.location_name_en,
                   d.lot_no, d.serial_no, d.system_qty, d.counted_qty, d.first_counted_qty, d.is_added, d.remark,
                   u.uom_code, u.uom_name_th, u.uom_name_en, ${UOM_COUNTS_SQL},
                   CASE WHEN d.counted_qty IS NULL THEN NULL ELSE ${V} END AS variance_qty,
                   d.unit_cost,
                   CASE WHEN d.counted_qty IS NULL THEN NULL ELSE ${V} * COALESCE(d.unit_cost,0) END AS variance_value
              FROM im_stock_count_detail d
              JOIN im_stock_count c    ON c.id = d.header_id
              LEFT JOIN im_warehouse w ON w.id = c.warehouse_id
              ${LINE_JOINS}
             WHERE ${where.join(' AND ')}
             ORDER BY c.count_date DESC, c.count_no DESC, l.sort_order NULLS FIRST, l.location_code NULLS FIRST, d.item_code, d.line_no
        `, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching im_stock_count variance report:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// ── Excel สองภาษา (ข้อ 5) ──────────────────────────────────────────────────────────
const XL_COLS = [
    { key: 'line_no', th: 'ลำดับ', en: 'No.', width: 8 },
    { key: 'item_code', th: 'รหัสสินค้า', en: 'Item code', width: 16 },
    { key: 'item_name', th: 'ชื่อสินค้า', en: 'Item name', width: 34 },
    { key: 'location', th: 'ตำแหน่งจัดเก็บ', en: 'Location', width: 14 },
    { key: 'lot_no', th: 'ล็อต', en: 'Lot', width: 12 },
    { key: 'serial_no', th: 'Serial No.', en: 'Serial No.', width: 14 },
    { key: 'uom', th: 'หน่วยนับ', en: 'Unit', width: 10 },
    { key: 'counted_qty', th: 'ยอดตรวจนับ', en: 'Counted qty', width: 14 },
    { key: 'unit_cost', th: 'ต้นทุน/หน่วย', en: 'Unit cost', width: 14 },
    { key: 'remark', th: 'หมายเหตุ', en: 'Remark', width: 24 },
    { key: 'detail_id', th: 'id', en: 'id', width: 8 },
];

// GET /:id/export?location_id=&lang=en — นับแบบไม่เห็นยอดระบบ ล็อกทุกคอลัมน์ยกเว้นยอดตรวจนับ / หมายเหตุ
//   และต้นทุน (เฉพาะบรรทัดที่ต้นทุนไม่ได้มาจากระบบ) — คอลัมน์ id ซ่อนไว้ใช้จับคู่ตอนนำเข้า
const exportExcel = async (req, res) => {
    const { id } = req.params;
    const { location_id } = req.query;
    const en = req.query.lang === 'en';
    const client = await req.dbPool.connect();
    try {
        const h = (await client.query(`SELECT count_no FROM im_stock_count WHERE id=$1`, [id])).rows[0];
        if (!h) return res.status(404).json({ message: 'Not found' });
        const params = [id];
        let locWhere = '';
        if (location_id) { params.push(location_id); locWhere = ` AND d.location_id IN ${locSubtreeSql('$2')}`; }
        const rows = (await client.query(`
            SELECT ${LINE_SELECT} FROM im_stock_count_detail d ${LINE_JOINS}
             WHERE d.header_id = $1${locWhere}
             ORDER BY l.sort_order NULLS FIRST, l.location_code NULLS FIRST, d.line_no`, params)).rows;

        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet(en ? 'Stock count' : 'ใบตรวจนับ');
        sheet.columns = XL_COLS.map(c => ({ header: en ? c.en : c.th, key: c.key, width: c.width }));
        sheet.getRow(1).font = { bold: true };
        for (const d of rows) {
            const row = sheet.addRow({
                line_no: d.line_no, item_code: d.item_code,
                item_name: en && d.item_name_en ? d.item_name_en : d.item_name_th,
                location: d.location_code || '', lot_no: d.lot_no || '', serial_no: d.serial_no || '',
                uom: (en ? d.uom_name_en : d.uom_name_th) || d.uom_code || '',
                counted_qty: d.counted_qty == null ? null : Number(d.counted_qty),
                unit_cost: d.unit_cost == null ? null : Number(d.unit_cost),
                remark: d.remark || '', detail_id: d.id,
            });
            row.getCell('counted_qty').protection = { locked: false };
            row.getCell('remark').protection = { locked: false };
            if (!d.cost_from_system) row.getCell('unit_cost').protection = { locked: false };
        }
        sheet.getColumn('detail_id').hidden = true;
        sheet.views = [{ state: 'frozen', ySplit: 1 }];
        await sheet.protect('', { selectLockedCells: true, selectUnlockedCells: true });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="stock_count_${encodeURIComponent(h.count_no)}.xlsx"`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        console.error('Error exporting im_stock_count:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// หัวคอลัมน์ไทยหรืออังกฤษก็ได้
const colOf = (index, key) => {
    const c = XL_COLS.find(x => x.key === key);
    return index[c.th] || index[c.en] || index[c.en.toLowerCase()];
};

// POST /:id/import/validate (multipart) — ตรวจไฟล์ ยังไม่บันทึก
const importValidate = [
    upload.single('file'),
    async (req, res) => {
        const { id } = req.params;
        if (!req.file) return res.status(400).json({ message: 'ไม่พบไฟล์' });
        const client = await req.dbPool.connect();
        try {
            const h = (await client.query(`SELECT status FROM im_stock_count WHERE id=$1`, [id])).rows[0];
            if (!h) return res.status(404).json({ message: 'Not found' });
            if (h.status !== 'Posted') return res.status(400).json({ message: 'นำเข้าได้เฉพาะใบตรวจนับที่บันทึกแล้วและยังไม่ส่งขออนุมัติ' });

            const dRes = await client.query(`SELECT * FROM im_stock_count_detail WHERE header_id=$1`, [id]);
            const detailMap = new Map(dRes.rows.map((d) => [String(d.id), d]));

            const workbook = new ExcelJS.Workbook();
            await workbook.xlsx.load(req.file.buffer);
            const sheet = workbook.worksheets[0];
            if (!sheet) return res.status(400).json({ message: 'ไม่พบข้อมูลในไฟล์' });

            const index = {};
            sheet.getRow(1).values.forEach((v, i) => { if (v) index[String(v).trim()] = i; });
            const idCol = colOf(index, 'detail_id');
            const countedCol = colOf(index, 'counted_qty');
            const costCol = colOf(index, 'unit_cost');
            const remarkCol = colOf(index, 'remark');
            const itemCodeCol = colOf(index, 'item_code');
            if (!idCol || !countedCol) {
                return res.status(400).json({
                    message: 'รูปแบบไฟล์ไม่ถูกต้อง (ไม่พบคอลัมน์ id หรือ ยอดตรวจนับ / Counted qty) — กรุณาใช้ไฟล์ที่ส่งออกจากระบบ',
                });
            }
            const cellNum = (v) => {
                if (v && typeof v === 'object' && 'result' in v) v = v.result;
                return v === null || v === undefined || v === '' ? null : Number(v);
            };
            const errors = [];
            const validRows = [];
            let rowCount = 0;
            sheet.eachRow((row, rowNumber) => {
                if (rowNumber === 1) return;
                const detailId = row.getCell(idCol).value;
                if (detailId === null || detailId === undefined || detailId === '') return;
                rowCount++;
                const detail = detailMap.get(String(detailId));
                if (!detail) { errors.push({ row: rowNumber, message: `ไม่พบรายการ id=${detailId} ในใบนี้ (id ถูกแก้ไข หรือไฟล์มาจากใบอื่น)` }); return; }
                if (itemCodeCol) {
                    const code = String(row.getCell(itemCodeCol).value ?? '').trim();
                    if (code && code !== (detail.item_code || '')) {
                        errors.push({ row: rowNumber, message: `${code}: รหัสสินค้าไม่ตรงกับรายการในใบ — ไม่รับข้อมูลแถวนี้` }); return;
                    }
                }
                const counted = cellNum(row.getCell(countedCol).value);
                if (counted !== null && (Number.isNaN(counted) || counted < 0)) {
                    errors.push({ row: rowNumber, message: `${detail.item_code}: ยอดตรวจนับต้องเป็นตัวเลขไม่ติดลบ` }); return;
                }
                if (detail.serial_no && counted !== null && ![0, 1].includes(counted)) {
                    errors.push({ row: rowNumber, message: `${detail.item_code} Serial ${detail.serial_no}: ยอดนับต้องเป็น 0 หรือ 1` }); return;
                }
                const out = { id: detail.id, counted_qty: counted };
                if (costCol && !detail.cost_from_system) {
                    const cost = cellNum(row.getCell(costCol).value);
                    if (cost !== null && (Number.isNaN(cost) || cost < 0)) {
                        errors.push({ row: rowNumber, message: `${detail.item_code}: ต้นทุนต่อหน่วยต้องเป็นตัวเลขไม่ติดลบ` }); return;
                    }
                    out.unit_cost = cost;
                }
                if (remarkCol) out.remark = String(row.getCell(remarkCol).value ?? '').trim() || null;
                validRows.push(out);
            });
            res.status(200).json({ totalRows: rowCount, validRows: validRows.length, errorRows: errors.length, errors, rows: validRows });
        } catch (error) {
            console.error('Error validating im_stock_count import:', error);
            res.status(500).json({ message: 'ไม่สามารถอ่านไฟล์ได้: ' + error.message });
        } finally { client.release(); }
    },
];

// POST /:id/import/confirm { rows } — บันทึกแถวที่ตรวจแล้ว (ยอดจาก Excel เป็นหน่วยหลัก แทนยอดนับแยกหน่วยเดิม)
const importConfirm = async (req, res) => {
    const { id } = req.params;
    const { rows } = req.body;
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImStockCountTable(client);
        await assertPosted(client, id, 'นำเข้า');
        for (const r of (rows || [])) {
            const det = (await client.query(`SELECT * FROM im_stock_count_detail WHERE id=$1 AND header_id=$2`, [r.id, id])).rows[0];
            if (!det) continue;
            const counted = numOrNull(r.counted_qty);
            assertSerialQty(det, counted);
            await client.query(`DELETE FROM im_stock_count_detail_uom WHERE detail_id=$1`, [det.id]);
            const changed = String(numOrNull(det.counted_qty)) !== String(counted);
            await client.query(`
                UPDATE im_stock_count_detail
                   SET counted_qty=$1,
                       unit_cost = CASE WHEN cost_from_system OR NOT $6 THEN unit_cost ELSE $2 END,
                       remark = CASE WHEN $7 THEN $3 ELSE remark END,
                       counted_by = CASE WHEN $8 THEN $4 ELSE counted_by END,
                       counted_at = CASE WHEN $8 THEN (CASE WHEN $1::numeric IS NULL THEN NULL ELSE NOW() END) ELSE counted_at END
                 WHERE id=$5`,
                [counted, numOrNull(r.unit_cost), r.remark || null, counted == null ? null : userName, det.id,
                 'unit_cost' in r, 'remark' in r, changed]);
        }
        await client.query(`UPDATE im_stock_count SET updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, id]);
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        sendErr(res, 'confirming import', error);
    } finally { client.release(); }
};

module.exports = {
    ensureImStockCountTable,
    fetchRows, fetchRow, addRow, updateHeader, resyncLines,
    postCount, voidCount, deleteCount, incrementPrintCount,
    fetchLinesForRecording, updateCounts, addLine, deleteLine, recountLines,
    fetchSummary, submitCount, approveCount, rejectCount, fetchMyPending, closeCount, reverseCount,
    fetchVarianceReport,
    exportExcel, importValidate, importConfirm,
    fetchRowById, computeCountBlocks,
};
