// controllers/im/imOpeningBalanceImportController.js
// ตั้งยอดคงเหลือ+มูลค่าสินค้าเริ่มต้น (ตอน go-live) — เขียนตรงลง im_stock_balance/im_stock_layer
// เหมือน ar_customer_balance_import / ap_vendor_balance_import: ไม่ผ่าน GL, ไม่ผ่าน im_transaction/AJS
//
// redesign 2026-12-03 (IM ส่วนที่ 3 — project_im_redesign_parts, ผู้ใช้อนุมัติทุกข้อ + ข้อ 9 เพิ่ม "ทับยอดเดิม"):
//  - ระบุสินค้าด้วย item_code หรือ old_item_code; ตำแหน่งว่าง = ตำแหน่งหลักของคลัง
//  - Serial ต้องจำนวน 1 / แถวซ้ำในไฟล์ (สินค้า+คลัง+ตำแหน่ง+ล็อต[+Serial]) = ข้อผิดพลาด / ตั้งยอดทั้งชุด (ผิดแถวเดียว = ไม่ตั้งเลย)
//  - งวด IM ของวันที่ตั้งยอดต้องเปิด + เตือนเอกสาร IM ของสินค้า+คลังเดียวกันที่ลงวันที่ไม่เกินวันตั้งยอด
//  - มียอดอยู่แล้ว (ยอดคงเหลือหรือยอดยกมาชุดก่อน) = คำเตือน, ตอนตั้งยอดเลือก add (บวกเพิ่ม) / replace (ทับยอดเดิม) / skip (ข้าม)
//    ทับยอดเดิมได้เฉพาะเมื่อยอดเดิมมาจากยอดยกมาเท่านั้น (ไม่มีเอกสาร IM เคลื่อนไหวของ สินค้า+คลัง+ตำแหน่ง+ล็อต นั้นเลย)
//    แถวยอดยกมาเดิมถูกถอนออก (replaced_by_batch_id — ไม่นับในรายงาน) แล้วตั้งยอดใหม่ — ถอยชุดใหม่ = คืนแถวเดิมกลับ
//  - กระทบยอดกับ GL ต่อบัญชีสินค้าคงเหลือ ณ วันที่ตั้งยอด (คำเตือน)
//  - ถอยชุดต้องมีเหตุผล บันทึก sa_document_reverse_log, ดูรายการในชุดได้ (GET /batch/:id)
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const XLSX = require('xlsx');
const { withEnSheets, isEnglishReq, labelRow, colWidths } = require('../../utils/importLabels');
const multer = require('multer');
const AVGWH = require('../../utils/imAvgWarehouse'); // C1 ต้นทุนเฉลี่ยระดับสินค้า × คลัง
const upload = multer({ storage: multer.memoryStorage() });

const { ensureImStockBalanceTable } = require('./imStockBalanceController');
const { ensureImStockLayerTable } = require('./imStockLayerController');
const { checkDecimals } = require('../../utils/uom');
const { ymd, excelDate } = require('../../utils/dateUtil');
const SERIAL = require('../../utils/imSerial'); // ทะเบียนซีเรียล — ยอดยกมาใช้ header_id = -เลขชุด (user 2027-01-02)
const LOT = require('../../utils/imLot'); // ลงทะเบียนล็อต + วันผลิต/วันหมดอายุ (lot/serial ขั้นที่ 1, 2026-12-05)
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');

const BASE_UOM_SQL = `SELECT i.id, COALESCE(u.uom_code, '') AS base_uom_code, COALESCE(u.decimal_places, 0) AS base_decimals
                        FROM im_item i LEFT JOIN im_uom u ON u.id = i.base_uom_id`;
const tx = () => require('./imTransactionController'); // lazy — กัน circular require (imReportFilter เรียกไฟล์นี้)

const batchNo = (id) => `OB-${String(id).padStart(6, '0')}`;

const ensureImOpeningBalanceBatchTable = async (client) => {
    await client.query(`
        CREATE TABLE IF NOT EXISTS im_opening_balance_batch (
            id          SERIAL PRIMARY KEY,
            import_date DATE NOT NULL,
            description TEXT,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            created_by  VARCHAR(100)
        )
    `);
    await client.query(`ALTER TABLE im_opening_balance_batch ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE im_opening_balance_batch ADD COLUMN IF NOT EXISTS reversed_by VARCHAR(100)`).catch(() => {});
    await client.query(`ALTER TABLE im_opening_balance_batch ADD COLUMN IF NOT EXISTS reverse_reason TEXT`).catch(() => {});
    await client.query(`ALTER TABLE im_opening_balance_batch ADD COLUMN IF NOT EXISTS import_mode VARCHAR(10)`).catch(() => {});

    // Snapshot ต่อแถว — ใช้ถอย AVG/STANDARD (รวมเข้า im_stock_balance ตรง ๆ) ส่วน FIFO/SPECIFIC มี stock_layer_id
    await client.query(`
        CREATE TABLE IF NOT EXISTS im_opening_balance_batch_detail (
            id            SERIAL PRIMARY KEY,
            batch_id      INTEGER NOT NULL REFERENCES im_opening_balance_batch(id) ON DELETE CASCADE,
            item_id       INTEGER NOT NULL,
            item_code     VARCHAR(50),
            warehouse_id  INTEGER NOT NULL,
            location_id   INTEGER,
            lot_no        VARCHAR(50),
            serial_no     VARCHAR(50),
            costing_method VARCHAR(20) NOT NULL,
            qty           NUMERIC(20,6) NOT NULL,
            unit_cost     NUMERIC(18,4) NOT NULL,
            stock_layer_id INTEGER,
            balance_qty_before      NUMERIC(20,6),
            balance_avg_cost_before NUMERIC(18,4),
            balance_qty_after       NUMERIC(20,6),
            balance_avg_cost_after  NUMERIC(18,4),
            created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
    await client.query(`ALTER TABLE im_opening_balance_batch_detail ADD COLUMN IF NOT EXISTS replaced_by_batch_id INTEGER`).catch(() => {});
    // ซีเรียลของแถว (สินค้าคุม Serial ที่ไม่ใช่ SPECIFIC — หลายซีเรียลต่อแถว) + ยอดรวมของคลังหลังลงแถว (AVG — ตรวจก่อนถอยระดับคลัง) — 2027-01-02
    await client.query(`ALTER TABLE im_opening_balance_batch_detail ADD COLUMN IF NOT EXISTS serials JSONB,
        ADD COLUMN IF NOT EXISTS wh_qty_after NUMERIC(20,6), ADD COLUMN IF NOT EXISTS wh_value_after NUMERIC(20,4)`).catch(() => {});
    await client.query(`DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'im_opening_balance_batch_detail' AND column_name = 'serial_no'
                    AND character_maximum_length < 100) THEN
            ALTER TABLE im_opening_balance_batch_detail ALTER COLUMN serial_no TYPE VARCHAR(100);
        END IF; END $$`).catch(() => {});
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_opening_balance_batch_detail_batch ON im_opening_balance_batch_detail(batch_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_opening_balance_batch_detail_item ON im_opening_balance_batch_detail(item_id, warehouse_id)`);
};

// ---------------------------------------------------------------------------
// Template — 1 sheet (item_code ใหม่ 2026-12-03 — เทมเพลตเดิมที่มีแค่ old_item_code ยังใช้ได้)
// ---------------------------------------------------------------------------
const TEMPLATE_SHEETS = [
    {
        key: 'opening_balance',
        name: 'ยอดคงเหลือเริ่มต้น',
        columns: [
            { key: 'item_code',      label: 'รหัสสินค้า (ระบุรหัสสินค้า หรือรหัสสินค้าเก่า อย่างใดอย่างหนึ่ง)', required: false, example: 'I001', allowMissing: true },
            { key: 'old_item_code',  label: 'รหัสสินค้าเก่า (รหัสจากระบบเดิม — ใช้เมื่อไม่ระบุรหัสสินค้า)', required: false, example: 'OLD-ITEM001', allowMissing: true },
            { key: 'warehouse_code', label: 'รหัสคลังสินค้า',                                       required: true,  example: 'WH01' },
            { key: 'location_code',  label: 'รหัสตำแหน่งจัดเก็บ (ว่าง = ตำแหน่งหลักของคลัง)',        required: false, example: 'A-01-01' },
            { key: 'lot_no',         label: 'เลขที่ล็อต (บังคับถ้าสินค้าติดตามล็อต / สินค้าที่ไม่ติดตามล็อตต้องว่าง)', required: false, example: 'LOT202601' },
            { key: 'serial_no',      label: 'Serial No. (บังคับถ้าสินค้าคุม Serial — 1 แถวต่อ 1 Serial)', required: false, example: 'SN00001' },
            { key: 'lot_mfg_date',   label: 'วันผลิตของล็อต (YYYY-MM-DD หรือ DD/MM/YYYY)',          required: false, example: '2026-01-15', allowMissing: true },
            { key: 'lot_expiry_date', label: 'วันหมดอายุของล็อต (บังคับถ้าสินค้าควบคุมวันหมดอายุ และไม่ได้ใส่วันผลิตหรือสินค้าไม่มีอายุสินค้า)', required: false, example: '2027-01-15', allowMissing: true },
            { key: 'qty',            label: 'จำนวน (หน่วยนับหลักของสินค้า, ทศนิยมไม่เกินที่หน่วยกำหนด, สินค้า Serial = 1)', required: true, example: '100' },
            { key: 'unit_cost',      label: 'ต้นทุนต่อหน่วย (บังคับ ยกเว้น costing=STANDARD)',       required: false, example: '25.50' },
        ],
    },
];

// GET /im_opening_balance/import/template
// + คลังพร้อมตำแหน่งหลัก (ตำแหน่งว่างในไฟล์ = ตำแหน่งหลัก)
const getTemplate = async (req, res) => {
    const whs = req.dbPool ? (await req.dbPool.query(`
        SELECT w.warehouse_code AS code, w.warehouse_name_th AS name_th, w.warehouse_name_en AS name_en,
               (SELECT l.location_code FROM im_location l WHERE l.warehouse_id = w.id AND l.is_default AND l.location_type = 'BIN' AND l.is_active LIMIT 1) AS default_location
          FROM im_warehouse w WHERE w.is_active = true ORDER BY 1`).catch(() => ({ rows: [] }))).rows : [];
    res.json({ sheets: withEnSheets('im_opening_balance', TEMPLATE_SHEETS), refs: { warehouses: whs } });
};

// GET /im_opening_balance/import/template/download
const downloadTemplate = (req, res) => {
    const wb = XLSX.utils.book_new();
    const en = isEnglishReq(req);
    for (const sheet of withEnSheets('im_opening_balance', TEMPLATE_SHEETS)) {
        const headers = sheet.columns.map(c => c.key);
        const labels = labelRow(sheet.columns, en);
        const ws = XLSX.utils.aoa_to_sheet([headers, labels]);
        ws['!cols'] = colWidths(sheet.columns, en);
        XLSX.utils.book_append_sheet(wb, ws, sheet.name);
    }
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', 'attachment; filename="im_opening_balance_template.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
};

class ImportTemplateError extends Error {}

const readSheet = (workbook, sheetDef) => {
    const sheet = workbook.Sheets[sheetDef.name] || workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) return { present: false, colIdx: {}, rows: [] };
    const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    if (aoa.length === 0) return { present: false, colIdx: {}, rows: [] };
    const headers = aoa[0].map(h => String(h || '').trim());
    const missing = sheetDef.columns.filter(c => !c.allowMissing && !headers.includes(c.key)).map(c => c.key);
    if (missing.length > 0) throw new ImportTemplateError(`Sheet "${sheetDef.name}" ไม่ตรงตามเทมเพลต ขาดคอลัมน์: ${missing.join(', ')}`);
    if (!headers.includes('item_code') && !headers.includes('old_item_code')) {
        throw new ImportTemplateError(`Sheet "${sheetDef.name}" ต้องมีคอลัมน์ item_code หรือ old_item_code`);
    }
    const colIdx = {};
    headers.forEach((h, i) => { colIdx[h] = i; });
    const cell = (row, k) => (colIdx[k] === undefined ? '' : String(row[colIdx[k]] ?? '').trim());
    // แถวคำอธิบาย (ขึ้นต้นด้วย "(") และแถวว่างไม่นับ
    const rows = [], rowNums = [];
    aoa.slice(1).forEach((row, i) => {
        const key = cell(row, 'item_code') || cell(row, 'old_item_code') || cell(row, 'warehouse_code');
        if (key && !key.startsWith('(')) { rows.push(row); rowNums.push(i + 2); }
    });
    const raw = (row, k) => (colIdx[k] === undefined ? '' : row[colIdx[k]]); // วันที่: ตัวเลข serial ของ Excel หรือข้อความ
    return { present: true, colIdx, rows, rowNums, cell, raw };
};

const up = (s) => String(s ?? '').trim().toUpperCase();
// คีย์ยอด: สินค้า+คลัง+ตำแหน่ง+ล็อต (+Serial ของสินค้า SPECIFIC)
const keyOf = (r) => `${r.item_id}|${r.warehouse_id}|${r.location_id || 0}|${r.lot_no || ''}|${r.serial_no || ''}`;

// ยอดเดิมของคีย์: ยอดคงเหลือปัจจุบัน + แถวยอดยกมาที่ยังมีผล + มีเอกสาร IM เคลื่อนไหวหรือไม่ (ตัดสินว่าทับยอดได้ไหม)
const existingOf = async (db, r) => {
    const { STOCK_BALANCE_KEY } = tx();
    const serial = r.serial_no || null;
    let currentQty = 0;
    if (serial) {
        const l = (await db.query(`SELECT 1 FROM im_stock_layer WHERE item_id=$1 AND serial_no=$2 AND remaining_qty > 0 LIMIT 1`,
            [r.item_id, serial])).rows[0];
        currentQty = l ? 1 : 0;
    } else {
        const b = (await db.query(`SELECT qty_on_hand FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY}`,
            [r.item_id, r.warehouse_id, r.location_id || null, r.lot_no || null])).rows[0];
        currentQty = b ? Number(b.qty_on_hand) : 0;
    }
    const params = serial ? [r.item_id, serial] : [r.item_id, r.warehouse_id, r.location_id || null, r.lot_no || null];
    const ob = (await db.query(`
        SELECT d.id, d.batch_id, d.qty FROM im_opening_balance_batch_detail d
          JOIN im_opening_balance_batch b ON b.id = d.batch_id
         WHERE b.reversed_at IS NULL AND d.replaced_by_batch_id IS NULL AND d.item_id = $1
           AND ${serial ? `d.serial_no = $2` : `d.warehouse_id = $2 AND COALESCE(d.location_id,0) = COALESCE($3::int,0)
           AND COALESCE(d.lot_no,'') = COALESCE($4,'') AND d.serial_no IS NULL`}`, params)).rows;
    const moved = (await db.query(`
        SELECT t.doc_no FROM im_transaction_detail dt JOIN im_transaction t ON t.id = dt.header_id
         WHERE dt.item_id = $1 AND t.status NOT IN ('Draft','Deleted')
           AND ${serial ? `dt.serial_no = $2` : `((t.warehouse_id = $2 AND COALESCE(dt.location_id,0) = COALESCE($3::int,0))
                OR (t.to_warehouse_id = $2 AND COALESCE(dt.to_location_id,0) = COALESCE($3::int,0)))
           AND COALESCE(dt.lot_no,'') = COALESCE($4,'')`}
         LIMIT 1`, params)).rows[0];
    const obQty = ob.reduce((s, x) => s + Number(x.qty), 0);
    const exists = Math.abs(currentQty) > 0.0000005 || ob.length > 0;
    let reason = null;
    if (moved) reason = `มีเอกสาร ${moved.doc_no} เคลื่อนไหวแล้ว`;
    else if (Math.abs(currentQty - obQty) > 0.0000005) reason = 'ยอดคงเหลือไม่ได้มาจากยอดยกมาอย่างเดียว';
    return {
        exists, current_qty: currentQty, ob_rows: ob.length, ob_batches: [...new Set(ob.map(x => batchNo(x.batch_id)))],
        can_replace: exists && !reason, replace_block: exists ? reason : null,
    };
};

// งวดของวันที่ตั้งยอด
const periodOf = async (db, date) => (await db.query(`
    SELECT period_name, gl_status, im_status FROM gl_posting_period
     WHERE $1::date BETWEEN period_start_date AND period_end_date ORDER BY period_start_date LIMIT 1`, [date])).rows[0] || null;

// กระทบยอดกับ GL ต่อบัญชีสินค้าคงเหลือ ณ วันที่ตั้งยอด: มูลค่าสต็อกเดิม (IM_STOCK_MOVES) + จากไฟล์ เทียบยอดบัญชี (ปีบัญชีของวันนั้น ถึงวันนั้น)
const reconcileWithGl = async (db, rows, date) => {
    try {
        const { resolveInventoryAccount } = tx();
        const { IM_STOCK_MOVES, ensureOpeningTables } = require('../../utils/imReportFilter');
        await ensureOpeningTables(db);
        const accOf = new Map();
        const acc = async (itemId, whId) => {
            const k = `${itemId}|${whId}`;
            if (!accOf.has(k)) accOf.set(k, await resolveInventoryAccount(db, itemId, whId, null).catch(() => 0));
            return accOf.get(k);
        };
        const fileMap = new Map(), subMap = new Map();
        for (const r of rows) {
            const a = await acc(r.item_id, r.warehouse_id);
            fileMap.set(a, (fileMap.get(a) || 0) + Number(r.qty) * Number(r.unit_cost));
        }
        const sub = await db.query(`
            SELECT m.item_id, m.warehouse_id, SUM(m.value) AS v FROM ${IM_STOCK_MOVES('$1')} m
             WHERE m.warehouse_id IS NOT NULL GROUP BY 1, 2 HAVING SUM(m.value) <> 0`, [date]);
        for (const s of sub.rows) {
            const a = await acc(s.item_id, s.warehouse_id);
            subMap.set(a, (subMap.get(a) || 0) + Number(s.v));
        }
        const r2 = (n) => Math.round(n * 100) / 100;
        const ids = [...new Set([...fileMap.keys(), ...subMap.keys()])].filter(x => x);
        const missing = (fileMap.get(0) || 0) + (subMap.get(0) || 0);
        if (!ids.length) return { rows: [], no_account_value: r2(missing) };
        const [glR, accR] = await Promise.all([
            db.query(`
                SELECT d.account_id, SUM(d.debit_lc - d.credit_lc) AS amt
                  FROM gl_entry_detail d
                  JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
                  JOIN gl_posting_period p ON p.id = h.period_id
                 WHERE d.account_id = ANY($1::int[]) AND h.doc_date <= $2::date
                   AND p.fiscal_year_id = (SELECT fiscal_year_id FROM gl_posting_period
                                            WHERE $2::date BETWEEN period_start_date AND period_end_date ORDER BY id LIMIT 1)
                 GROUP BY d.account_id`, [ids, date]),
            db.query(`SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [ids]),
        ]);
        const glMap = new Map(glR.rows.map(x => [Number(x.account_id), Number(x.amt) || 0]));
        return {
            no_account_value: r2(missing),
            rows: ids.map(id => {
                const a = accR.rows.find(x => Number(x.id) === Number(id)) || {};
                const ex = subMap.get(id) || 0, fi = fileMap.get(id) || 0, gl = glMap.get(Number(id)) || 0;
                return { account_id: id, account_code: a.account_code || '', account_name_thai: a.account_name_thai || '', account_name_eng: a.account_name_eng || '',
                    existing_lc: r2(ex), file_lc: r2(fi), after_lc: r2(ex + fi), gl_lc: r2(gl), diff: r2(ex + fi - gl) };
            }).sort((x, y) => x.account_code.localeCompare(y.account_code)),
        };
    } catch (err) {
        console.error('im opening balance reconcileWithGl:', err.message);
        return { rows: [], no_account_value: 0 };
    }
};

// ตรวจแถวของไฟล์ → { errors, data }
const validateRows = async (db, sheet) => {
    await LOT.ensureLotSchema(db);
    const [itemsR, warehousesR, locationsR, defaultsR] = await Promise.all([
        db.query(`SELECT i.id, i.item_code, i.old_item_code, i.item_name_th, i.item_name_en, i.costing_method, i.is_lot_tracked, i.standard_cost,
                         i.is_expiry_controlled, i.shelf_life_days, i.is_serial_tracked,
                         i.is_active, i.item_type, COALESCE(u.uom_code, '') AS base_uom_code, COALESCE(u.decimal_places, 0) AS base_decimals
                    FROM im_item i LEFT JOIN im_uom u ON u.id = i.base_uom_id`),
        db.query(`SELECT id, warehouse_code FROM im_warehouse WHERE is_active = true`),
        db.query(`SELECT id, warehouse_id, location_code, location_type, is_active FROM im_location`),
        db.query(`SELECT warehouse_id, id, location_code FROM im_location WHERE is_default = true AND location_type = 'BIN' AND is_active = true`),
    ]);
    const byCode = new Map(itemsR.rows.map(i => [up(i.item_code), i]));
    const byOld = new Map();
    for (const i of itemsR.rows) {
        if (!i.old_item_code) continue;
        const k = up(i.old_item_code);
        if (!byOld.has(k)) byOld.set(k, []);
        byOld.get(k).push(i);
    }
    const whMap = new Map(warehousesR.rows.map(w => [up(w.warehouse_code), w]));
    const locMap = new Map(locationsR.rows.map(l => [`${l.warehouse_id}|${up(l.location_code)}`, l]));
    const defLoc = new Map(defaultsR.rows.map(l => [l.warehouse_id, l]));

    const errors = [], data = [];
    const seen = new Map();
    for (let i = 0; i < sheet.rows.length; i++) {
        const row = sheet.rows[i], rowNum = sheet.rowNums[i];
        const get = (k) => sheet.cell(row, k);
        const itemCode = up(get('item_code')), oldCode = up(get('old_item_code'));
        const whCode = up(get('warehouse_code')), locCode = up(get('location_code'));
        const lotNo = get('lot_no'), serialNo = get('serial_no'), qtyStr = get('qty'), costStr = get('unit_cost');
        const rowErrors = [];
        const label = itemCode || oldCode || '-';

        let item = null;
        if (itemCode) {
            item = byCode.get(itemCode) || null;
            if (!item) rowErrors.push({ column: 'item_code', message: `ไม่พบสินค้ารหัส "${itemCode}"` });
        } else if (oldCode) {
            const m = byOld.get(oldCode) || [];
            if (m.length === 0) rowErrors.push({ column: 'old_item_code', message: `ไม่พบสินค้าที่มีรหัสสินค้าเก่า "${oldCode}"` });
            else if (m.length > 1) rowErrors.push({ column: 'old_item_code', message: `รหัสสินค้าเก่า "${oldCode}" ซ้ำกัน ${m.length} รายการ (${m.map(x => x.item_code).join(', ')}) — ใช้คอลัมน์ item_code แทน` });
            else item = m[0];
        } else {
            rowErrors.push({ column: 'item_code', message: 'ต้องระบุรหัสสินค้า หรือรหัสสินค้าเก่า' });
        }
        if (item && !item.is_active) rowErrors.push({ column: 'item_code', message: `สินค้า "${item.item_code}" ถูกปิดใช้งาน` });
        if (item && item.item_type && item.item_type !== 'STOCK') rowErrors.push({ column: 'item_code', message: `สินค้า "${item.item_code}" ไม่ใช่สินค้าที่เก็บสต็อก` });

        const wh = whMap.get(whCode) || null;
        if (!whCode) rowErrors.push({ column: 'warehouse_code', message: 'จำเป็นต้องระบุรหัสคลังสินค้า' });
        else if (!wh) rowErrors.push({ column: 'warehouse_code', message: `ไม่พบคลังสินค้า "${whCode}"` });

        let loc = null, locDefaulted = false;
        if (wh && locCode) {
            loc = locMap.get(`${wh.id}|${locCode}`) || null;
            if (!loc) rowErrors.push({ column: 'location_code', message: `ไม่พบตำแหน่ง "${locCode}" ในคลังนี้` });
            else if (loc.location_type !== 'BIN') rowErrors.push({ column: 'location_code', message: `ตำแหน่ง "${locCode}" เป็นกลุ่ม (GROUP) เก็บสินค้าไม่ได้` });
            else if (loc.is_active === false) rowErrors.push({ column: 'location_code', message: `ตำแหน่ง "${locCode}" ปิดใช้งานอยู่` });
        } else if (wh && defLoc.has(wh.id)) {
            loc = defLoc.get(wh.id);
            locDefaulted = true;
        }

        const qty = Number(qtyStr);
        if (!qtyStr || Number.isNaN(qty) || qty <= 0) rowErrors.push({ column: 'qty', message: 'จำนวนต้องเป็นตัวเลขมากกว่า 0' });
        else if (item) {
            const decErr = checkDecimals(qty, item.base_decimals, item.base_uom_code);
            if (decErr) rowErrors.push({ column: 'qty', message: decErr });
            if ((item.costing_method === 'SPECIFIC' || item.is_serial_tracked) && qty !== 1) rowErrors.push({ column: 'qty', message: 'สินค้า Serial ต้องมีจำนวน 1 ต่อแถว (1 แถวต่อ 1 Serial)' });
        }

        let unitCost = costStr ? Number(costStr) : null;
        if (item && item.costing_method === 'STANDARD') unitCost = Number(item.standard_cost) || 0;
        else if (!costStr || Number.isNaN(unitCost) || unitCost < 0) rowErrors.push({ column: 'unit_cost', message: 'ต้นทุนต่อหน่วยต้องเป็นตัวเลข (บังคับ ยกเว้นสินค้าต้นทุนมาตรฐาน)' });

        if (item && item.is_lot_tracked && !lotNo) rowErrors.push({ column: 'lot_no', message: 'สินค้านี้ติดตามล็อต ต้องระบุเลขที่ล็อต' });
        // สินค้าที่ไม่ติดตามล็อต: เอกสารจ่ายออกไม่ส่งล็อต — ยอดที่ตั้งด้วยเลขล็อตจะหาไม่เจอ
        if (item && !item.is_lot_tracked && lotNo) rowErrors.push({ column: 'lot_no', message: 'สินค้านี้ไม่ได้ติดตามล็อต — ให้เว้นเลขที่ล็อตว่าง' });
        // วันผลิต/วันหมดอายุของล็อต — สินค้าควบคุมวันหมดอายุต้องได้วันหมดอายุ (กรอก หรือวันผลิต + อายุสินค้า หรือมีในทะเบียนล็อตแล้ว)
        const mfgRaw = sheet.raw ? sheet.raw(row, 'lot_mfg_date') : '', expRaw = sheet.raw ? sheet.raw(row, 'lot_expiry_date') : '';
        const lotMfg = mfgRaw === '' ? null : excelDate(mfgRaw), lotExp = expRaw === '' ? null : excelDate(expRaw);
        if (mfgRaw !== '' && !lotMfg) rowErrors.push({ column: 'lot_mfg_date', message: 'วันผลิตไม่ถูกต้อง' });
        if (expRaw !== '' && !lotExp) rowErrors.push({ column: 'lot_expiry_date', message: 'วันหมดอายุไม่ถูกต้อง' });
        if (lotMfg && lotExp && lotExp < lotMfg) rowErrors.push({ column: 'lot_expiry_date', message: 'วันหมดอายุก่อนวันผลิต' });
        if (item && item.is_lot_tracked && lotNo && item.is_expiry_controlled && !lotExp && !(lotMfg && Number(item.shelf_life_days) > 0)) {
            const reg = (await db.query(`SELECT expiry_date FROM im_lot WHERE item_id = $1 AND lot_no = $2`, [item.id, lotNo]).catch(() => ({ rows: [] }))).rows[0];
            if (!reg?.expiry_date) rowErrors.push({ column: 'lot_expiry_date', message: 'สินค้านี้ควบคุมวันหมดอายุ ต้องระบุวันหมดอายุของล็อต (หรือวันผลิต ถ้าสินค้ากำหนดอายุสินค้าไว้)' });
        }
        const specific = item && item.costing_method === 'SPECIFIC';
        // สินค้าคุม Serial ทุกวิธีต้นทุน: 1 แถวต่อ 1 Serial และต้องยังไม่อยู่ในคลัง (ลงทะเบียน im_serial ตอนตั้งยอด — 2027-01-02)
        const serialTracked = !!item && (specific || item.is_serial_tracked);
        if (serialTracked && !serialNo) rowErrors.push({ column: 'serial_no', message: specific ? 'สินค้าระบุตัว (SPECIFIC) ต้องระบุ Serial No.' : 'สินค้าคุม Serial ต้องระบุ Serial No. (1 แถวต่อ 1 Serial)' });
        if (item && !serialTracked && serialNo) rowErrors.push({ column: 'serial_no', message: 'สินค้านี้ไม่ได้คุม Serial — ให้เว้น Serial No. ว่าง' });
        if (serialTracked && serialNo) {
            const s = (await db.query(`SELECT status FROM im_serial WHERE item_id = $1 AND serial_no = $2`, [item.id, serialNo]).catch(() => ({ rows: [] }))).rows[0];
            if (s && s.status === 'IN_STOCK') rowErrors.push({ column: 'serial_no', message: `Serial "${serialNo}" อยู่ในคลังแล้ว` });
        }
        const serial = specific ? serialNo : '';

        if (item && wh && !rowErrors.length) {
            const r = { item_id: item.id, warehouse_id: wh.id, location_id: loc ? loc.id : null, lot_no: lotNo || null, serial_no: serial || null };
            const k = serialTracked ? `S|${item.id}|${serialNo}` : keyOf(r);
            if (seen.has(k)) {
                rowErrors.push(serialTracked
                    ? { column: 'serial_no', message: `Serial "${serialNo}" ซ้ำกับแถว ${seen.get(k)}` }
                    : { column: 'warehouse_code', message: `สินค้า+คลัง+ตำแหน่ง+ล็อตเดียวกับแถว ${seen.get(k)} — รวมเป็นแถวเดียว` });
            } else seen.set(k, rowNum);
        }

        if (rowErrors.length > 0) { errors.push({ row: rowNum, itemCode: label, errors: rowErrors }); continue; }
        data.push({
            row: rowNum, item_id: item.id, item_code: item.item_code, old_item_code: item.old_item_code || null,
            item_name_th: item.item_name_th, item_name_en: item.item_name_en, costing_method: item.costing_method,
            warehouse_id: wh.id, warehouse_code: wh.warehouse_code,
            location_id: loc ? loc.id : null, location_code: loc ? loc.location_code : null, location_defaulted: locDefaulted,
            lot_no: lotNo || null, serial_no: serial || null, qty, unit_cost: unitCost,
            lot_mfg_date: lotMfg, lot_expiry_date: lotExp,
            serials: serialTracked && !specific ? [serialNo] : null,
        });
    }
    // สินค้าคุม Serial ที่ไม่ใช่ SPECIFIC: ยอดคงเหลือเป็นแถวเดียวต่อ สินค้า+คลัง+ตำแหน่ง+ล็อต → รวมแถวของ Serial ที่คีย์เดียวกัน
    //   จำนวน = จำนวน Serial, ต้นทุน = เฉลี่ยถ่วงน้ำหนัก
    const merged = [], byKey = new Map();
    for (const r of data) {
        if (!r.serials) { merged.push(r); continue; }
        const k = keyOf(r), cur = byKey.get(k);
        if (!cur) { byKey.set(k, r); merged.push(r); continue; }
        const q = cur.qty + r.qty;
        cur.unit_cost = q ? (cur.qty * cur.unit_cost + r.qty * r.unit_cost) / q : cur.unit_cost;
        cur.qty = q;
        cur.serials.push(...r.serials);
        cur.row = `${cur.row},${r.row}`;
    }
    return { errors, data: merged };
};

// POST /im_opening_balance/import/validate (multipart: file, import_date) — ตรวจอย่างเดียว ไม่เขียนข้อมูล
const validateFile = [
    upload.single('file'),
    async (req, res) => {
        if (!req.file) return res.status(400).json({ message: 'ไม่พบไฟล์' });
        let workbook;
        try {
            workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
        } catch (err) {
            return res.status(400).json({ message: 'ไม่สามารถอ่านไฟล์ได้: ' + err.message });
        }
        const client = await req.dbPool.connect();
        try {
            await ensureImOpeningBalanceBatchTable(client);
            const date = ymd(req.body?.import_date) || ymd(new Date());
            const sheet = readSheet(workbook, TEMPLATE_SHEETS[0]);
            if (!sheet.present || sheet.rows.length === 0) {
                return res.status(400).json({ message: `ไม่พบข้อมูลใน sheet "${TEMPLATE_SHEETS[0].name}" (ต้องมีแถว header และข้อมูลอย่างน้อย 1 แถว)` });
            }
            const { errors, data } = await validateRows(client, sheet);
            const existing = [];
            for (const r of data) {
                const ex = await existingOf(client, r);
                r.existing = ex.exists;
                if (ex.exists) existing.push({ ...r, ...ex });
            }
            const pairs = [...new Set(data.map(r => `${r.item_id}|${r.warehouse_id}`))];
            let earlier = [];
            if (pairs.length) {
                earlier = (await client.query(`
                    SELECT DISTINCT t.doc_no, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, i.item_code, w.warehouse_code
                      FROM im_transaction t JOIN im_transaction_detail dt ON dt.header_id = t.id
                      JOIN im_item i ON i.id = dt.item_id JOIN im_warehouse w ON w.id = t.warehouse_id
                     WHERE t.status IN ('Posted','Received','Delivered') AND t.doc_date <= $1::date
                       AND (dt.item_id::text || '|' || t.warehouse_id::text) = ANY($2::text[])
                     ORDER BY 2, 1 LIMIT 200`, [date, pairs])).rows;
            }
            const period = await periodOf(client, date);
            const totalValue = data.reduce((s, r) => s + r.qty * r.unit_cost, 0);
            res.json({
                totalRows: data.length + errors.length, validRows: data.length, errorRows: errors.length,
                errors, data, existing,
                import_date: date,
                period, period_open: !!period && period.im_status === 'OPEN',
                earlier_docs: earlier,
                total_value: Math.round(totalValue * 100) / 100,
                items: new Set(data.map(r => r.item_id)).size,
                warehouses: [...new Set(data.map(r => r.warehouse_code))],
                reconcile: await reconcileWithGl(client, data, date),
            });
        } catch (err) {
            if (err instanceof ImportTemplateError) return res.status(400).json({ message: err.message });
            console.error('Import validate error:', err);
            res.status(500).json({ message: 'เกิดข้อผิดพลาด: ' + err.message });
        } finally { client.release(); }
    },
];

// เอาแถวยอดยกมา AVG ออก (ถอย / ทับยอด) ระดับคลัง (user 2027-01-02): ต้นทุนเฉลี่ยเป็นค่าเดียวทั้งคลัง (utils/imAvgWarehouse.js)
//   ลดจำนวนของคีย์ลงเท่าที่แถวนี้ลง และลดมูลค่าคลังลงเท่ามูลค่าเดิมของแถว (จำนวน × ต้นทุนที่นำเข้า) แล้วตั้งต้นทุนเฉลี่ยของคลังใหม่
//   เดิมคืนค่าก่อนตั้งของแถวตัวเอง — แถวอื่นในคลังค้างต้นทุนที่ถูกเฉลี่ยรวมไว้ มูลค่าคลังจึงเพี้ยน
const removeAvgRow = async (client, d, userName) => {
    const { STOCK_BALANCE_KEY, upsertStockBalance } = tx();
    const wh = await AVGWH.warehouseAvg(client, d.item_id, d.warehouse_id, { lock: true });
    const bal = (await client.query(`SELECT qty_on_hand, avg_unit_cost FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY}`,
        [d.item_id, d.warehouse_id, d.location_id, d.lot_no])).rows[0];
    const keyQty = Math.max(0, (bal ? Number(bal.qty_on_hand) : 0) - Number(d.qty));
    const newQty = Math.max(0, wh.qty - Number(d.qty));
    const newValue = Math.max(0, wh.value - Number(d.qty) * Number(d.unit_cost));
    const newAvg = newQty > 0.0000005 ? newValue / newQty : 0;
    await upsertStockBalance(client, { itemId: d.item_id, warehouseId: d.warehouse_id, locationId: d.location_id, lotNo: d.lot_no,
        qty: keyQty, avgCost: newAvg, updatedBy: userName });
    if (newQty > 0.0000005) await AVGWH.setWarehouseAvg(client, d.item_id, d.warehouse_id, newAvg);
};

// ถอนแถวยอดยกมาเดิมของคีย์ (ทับยอด) — คืนจำนวนแถวที่ถอน
const withdrawOpeningRows = async (client, r, newBatchId, userName) => {
    const { upsertStockBalance, recomputeBalanceFromLayers } = tx();
    const serial = r.serial_no || null;
    const rows = (await client.query(`
        SELECT d.* FROM im_opening_balance_batch_detail d JOIN im_opening_balance_batch b ON b.id = d.batch_id
         WHERE b.reversed_at IS NULL AND d.replaced_by_batch_id IS NULL AND d.item_id = $1
           AND ${serial ? `d.serial_no = $2` : `d.warehouse_id = $2 AND COALESCE(d.location_id,0) = COALESCE($3::int,0)
           AND COALESCE(d.lot_no,'') = COALESCE($4,'') AND d.serial_no IS NULL`} FOR UPDATE OF d`,
        serial ? [r.item_id, serial] : [r.item_id, r.warehouse_id, r.location_id || null, r.lot_no || null])).rows;
    for (const d of rows) {
        if (d.stock_layer_id) {
            await client.query(`DELETE FROM im_stock_layer WHERE id=$1`, [d.stock_layer_id]);
            await recomputeBalanceFromLayers(client, { itemId: d.item_id, warehouseId: d.warehouse_id, locationId: d.location_id, lotNo: d.lot_no, updatedBy: userName });
        } else if (d.costing_method === 'AVG') {
            await removeAvgRow(client, d, userName);
        } else {
            await upsertStockBalance(client, { itemId: d.item_id, warehouseId: d.warehouse_id, locationId: d.location_id, lotNo: d.lot_no,
                qty: 0, avgCost: 0, updatedBy: userName });
        }
        await client.query(`UPDATE im_opening_balance_batch_detail SET replaced_by_batch_id=$1 WHERE id=$2`, [newBatchId, d.id]);
    }
    return rows.length;
};

// ลงยอดหนึ่งแถว + เก็บ batch_detail
const applyRow = async (client, { batchId, docNo, date, userName }, r) => {
    const { STOCK_BALANCE_KEY, upsertStockBalance, recomputeBalanceFromLayers } = tx();
    const item = (await client.query(`SELECT * FROM im_item WHERE id=$1`, [r.item_id])).rows[0];
    if (!item) throw Object.assign(new Error(`ไม่พบสินค้า item_id=${r.item_id}`), { status: 400 });
    const cm = item.costing_method;
    const qty = Number(r.qty);
    const uomRow = (await client.query(`${BASE_UOM_SQL} WHERE i.id = $1`, [item.id])).rows[0];
    const decErr = checkDecimals(qty, uomRow?.base_decimals, uomRow?.base_uom_code);
    if (decErr) throw Object.assign(new Error(`${item.item_code}: ${decErr}`), { status: 400 });
    const unitCost = cm === 'STANDARD' ? (Number(item.standard_cost) || 0) : Number(r.unit_cost);
    const base = [batchId, r.item_id, item.item_code, r.warehouse_id, r.location_id || null, r.lot_no || null,
        cm === 'SPECIFIC' ? r.serial_no : null, cm, qty, unitCost];
    if (cm === 'AVG' || cm === 'STANDARD') {
        const bal = (await client.query(`SELECT qty_on_hand, avg_unit_cost FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY} FOR UPDATE`,
            [r.item_id, r.warehouse_id, r.location_id || null, r.lot_no || null])).rows[0];
        const beforeQty = bal ? Number(bal.qty_on_hand) : 0, beforeAvg = bal ? Number(bal.avg_unit_cost) : 0;
        const newQty = beforeQty + qty;
        const newAvg = cm === 'STANDARD' ? unitCost : (newQty === 0 ? 0 : (beforeQty * beforeAvg + qty * unitCost) / newQty);
        await upsertStockBalance(client, { itemId: r.item_id, warehouseId: r.warehouse_id, locationId: r.location_id, lotNo: r.lot_no, qty: newQty, avgCost: newAvg, updatedBy: userName });
        // C1: AVG ต้นทุนเดียวทั้งคลัง — มูลค่าที่เพิ่มเข้าแถวนี้กระจายเป็นต้นทุนเฉลี่ยของคลัง (utils/imAvgWarehouse.js)
        const afterAvg = (await AVGWH.syncIfAvg(client, r.item_id, r.warehouse_id, cm)) ?? newAvg;
        const wh = await AVGWH.warehouseAvg(client, r.item_id, r.warehouse_id); // ยอดรวมคลังหลังลงแถว — ใช้ตรวจก่อนถอย (AVG)
        await client.query(`
            INSERT INTO im_opening_balance_batch_detail
            (batch_id, item_id, item_code, warehouse_id, location_id, lot_no, serial_no, costing_method, qty, unit_cost,
             balance_qty_before, balance_avg_cost_before, balance_qty_after, balance_avg_cost_after, serials, wh_qty_after, wh_value_after)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
            [...base, beforeQty, beforeAvg, newQty, afterAvg, r.serials ? JSON.stringify(r.serials) : null, wh.qty, wh.value]);
        return;
    }
    if (cm !== 'FIFO' && cm !== 'SPECIFIC') throw Object.assign(new Error(`ไม่รู้จัก costing_method '${cm}'`), { status: 400 });
    if (cm === 'SPECIFIC') {
        if (!r.serial_no) throw Object.assign(new Error(`กรุณาระบุ Serial No. สำหรับ ${item.item_code}`), { status: 400 });
        if (qty !== 1) throw Object.assign(new Error(`${item.item_code}: สินค้า Serial ต้องมีจำนวน 1`), { status: 400 });
        const dup = await client.query(`SELECT 1 FROM im_stock_layer WHERE item_id=$1 AND serial_no=$2 AND remaining_qty > 0`, [r.item_id, r.serial_no]);
        if (dup.rows.length) throw Object.assign(new Error(`${item.item_code}: Serial ${r.serial_no} มีอยู่ในสต็อกแล้ว`), { status: 400 });
    }
    const layer = (await client.query(`
        INSERT INTO im_stock_layer
        (item_id, warehouse_id, location_id, lot_no, serial_no, layer_date, received_qty, remaining_qty, unit_cost,
         source_doc_type, source_doc_id, source_doc_no, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,'OPBAL',$9,$10,$11) RETURNING id`,
        [r.item_id, r.warehouse_id, r.location_id || null, r.lot_no || null, cm === 'SPECIFIC' ? r.serial_no : null, date, qty, unitCost,
         batchId, docNo, userName])).rows[0];
    await recomputeBalanceFromLayers(client, { itemId: r.item_id, warehouseId: r.warehouse_id, locationId: r.location_id, lotNo: r.lot_no, updatedBy: userName });
    await client.query(`
        INSERT INTO im_opening_balance_batch_detail
        (batch_id, item_id, item_code, warehouse_id, location_id, lot_no, serial_no, costing_method, qty, unit_cost, stock_layer_id, serials)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [...base, layer.id, r.serials ? JSON.stringify(r.serials) : null]);
};

// POST /im_opening_balance/import/confirm { import_date, description, rows, mode: add | replace | skip }
//   ทั้งชุด (ผิดแถวเดียว = ไม่ตั้งยอดเลย) — งวด IM ของวันที่ต้องเปิด
const confirmImport = async (req, res) => {
    const { description, rows } = req.body;
    const mode = ['add', 'replace', 'skip'].includes(req.body.mode) ? req.body.mode : 'add';
    const date = ymd(req.body.import_date);
    if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ message: 'ไม่มีข้อมูลนำเข้า' });
    if (!date) return res.status(400).json({ message: 'กรุณาระบุวันที่ตั้งยอด' });
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImOpeningBalanceBatchTable(client);
        await ensureImStockBalanceTable(client);
        await ensureImStockLayerTable(client);
        await LOT.ensureLotSchema(client);
        await SERIAL.ensureSerialSchema(client);
        const period = await periodOf(client, date);
        if (!period || period.im_status !== 'OPEN') throw Object.assign(new Error(`งวด IM ของวันที่ ${date} ยังไม่เปิด ตั้งยอดไม่ได้`), { status: 400 });
        await require('../../utils/imClosingLock').assertImNotClosed(client, date);
        const seen = new Set();
        for (const r of rows) {
            const k = r.serial_no ? `S|${r.item_id}|${r.serial_no}` : keyOf(r); // Serial ไม่ใช่ SPECIFIC: คีย์เดียวต่อแถวรวม (ตรวจซีเรียลซ้ำด้านล่าง)
            if (seen.has(k)) throw Object.assign(new Error(`${r.item_code}: แถวซ้ำ (สินค้า+คลัง+ตำแหน่ง+ล็อต)`), { status: 400 });
            seen.add(k);
        }
        const batchId = (await client.query(
            `INSERT INTO im_opening_balance_batch (import_date, description, created_by, import_mode) VALUES ($1,$2,$3,$4) RETURNING id`,
            [date, description || null, userName, mode])).rows[0].id;
        const docNo = batchNo(batchId);
        let imported = 0, skipped = 0, replaced = 0;
        const seenSerial = new Set();
        for (const r of rows) {
            // ตรวจซ้ำที่ server (ไม่เชื่อค่าจากหน้าจอ): ล็อต / ซีเรียล ตามการตั้งค่าสินค้าปัจจุบัน
            const it0 = (await client.query(`SELECT id, item_code, costing_method, is_lot_tracked, is_serial_tracked FROM im_item WHERE id = $1`, [r.item_id])).rows[0];
            if (!it0) throw Object.assign(new Error(`ไม่พบสินค้า item_id=${r.item_id}`), { status: 400 });
            if (it0.is_lot_tracked && !r.lot_no) throw Object.assign(new Error(`${it0.item_code}: สินค้าติดตามล็อต ต้องระบุเลขที่ล็อต`), { status: 400 });
            if (!it0.is_lot_tracked && r.lot_no) throw Object.assign(new Error(`${it0.item_code}: สินค้าไม่ได้ติดตามล็อต — เลขที่ล็อตต้องว่าง`), { status: 400 });
            const serialTracked = it0.costing_method === 'SPECIFIC' || it0.is_serial_tracked;
            const serials = !serialTracked ? [] : it0.costing_method === 'SPECIFIC' ? [r.serial_no].filter(Boolean) : [...new Set((r.serials || []).map(s => String(s).trim()).filter(Boolean))];
            if (serialTracked && serials.length !== Number(r.qty)) {
                throw Object.assign(new Error(`${it0.item_code}: จำนวน ${r.qty} ไม่เท่ากับจำนวน Serial ${serials.length}`), { status: 400 });
            }
            for (const sn of serials) {
                if (seenSerial.has(`${r.item_id}|${sn}`)) throw Object.assign(new Error(`${it0.item_code}: Serial ${sn} ซ้ำ`), { status: 400 });
                seenSerial.add(`${r.item_id}|${sn}`);
                const s = (await client.query(`SELECT status FROM im_serial WHERE item_id = $1 AND serial_no = $2`, [r.item_id, sn])).rows[0];
                if (s && s.status === 'IN_STOCK') throw Object.assign(new Error(`${it0.item_code}: Serial ${sn} อยู่ในคลังแล้ว`), { status: 400 });
            }
            r.serials = serials.length && it0.costing_method !== 'SPECIFIC' ? serials : null;
            const ex = await existingOf(client, r);
            if (ex.exists && mode === 'skip') { skipped++; continue; }
            if (ex.exists && mode === 'replace' && serialTracked) {
                throw Object.assign(new Error(`${it0.item_code}: สินค้าคุม Serial ทับยอดเดิมไม่ได้ — ถอยชุดเดิมก่อน หรือเลือก "เพิ่ม"`), { status: 400 });
            }
            if (ex.exists && mode === 'replace') {
                if (!ex.can_replace) {
                    throw Object.assign(new Error(`${r.item_code} (${r.warehouse_code}${r.location_code ? '/' + r.location_code : ''}): ทับยอดเดิมไม่ได้ — ${ex.replace_block}`), { status: 400 });
                }
                replaced += await withdrawOpeningRows(client, r, batchId, userName);
            }
            await applyRow(client, { batchId, docNo, date, userName }, r);
            // ลงทะเบียนซีเรียลเข้าคลัง — header_id = -เลขชุด (ถอยชุดใช้ reverseSerialMovements(-เลขชุด))
            for (const sn of serials) {
                let cur = (await client.query(`SELECT * FROM im_serial WHERE item_id = $1 AND serial_no = $2 FOR UPDATE`, [r.item_id, sn])).rows[0];
                if (!cur) {
                    cur = (await client.query(`INSERT INTO im_serial (item_id, serial_no, status, first_header_id) VALUES ($1, $2, 'NEW', $3) RETURNING *`,
                        [r.item_id, sn, -batchId])).rows[0];
                    cur.status = null;
                }
                await SERIAL.recordMove(client, cur, { status: 'IN_STOCK', warehouse_id: r.warehouse_id, location_id: r.location_id || null, lot_no: r.lot_no || null },
                    { headerId: -batchId, detailId: null });
            }
            if (r.lot_no) {
                const it = (await client.query(`SELECT * FROM im_item WHERE id = $1`, [r.item_id])).rows[0];
                if (it?.is_lot_tracked) {
                    await LOT.registerLotReceipt(client, { item: it, lotNo: r.lot_no, mfgDate: r.lot_mfg_date, expiryDate: r.lot_expiry_date, docNo, userName });
                }
            }
            imported++;
        }
        if (imported === 0) throw Object.assign(new Error('ไม่มีแถวที่ตั้งยอด (ข้ามทั้งหมด)'), { status: 400 });
        await client.query('COMMIT');
        res.json({ imported, skipped, replaced, batch_id: batchId, batch_no: docNo, errors: [] });
    } catch (err) {
        await client.query('ROLLBACK');
        if (!err.status) console.error('Import confirm error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    } finally { client.release(); }
};

// GET /im_opening_balance/batches — ประวัติการตั้งยอด ใหม่สุดก่อน
const fetchBatches = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImOpeningBalanceBatchTable(client);
        const result = await client.query(`
            SELECT b.id, 'OB-' || LPAD(b.id::text, 6, '0') AS batch_no, to_char(b.import_date, 'YYYY-MM-DD') AS import_date,
                   b.description, b.created_at, b.created_by, b.reversed_at, b.reversed_by, b.reverse_reason, b.import_mode,
                   (SELECT COUNT(*)::int FROM im_opening_balance_batch_detail d WHERE d.batch_id = b.id) AS line_count,
                   (SELECT COUNT(*)::int FROM im_opening_balance_batch_detail d WHERE d.batch_id = b.id AND d.replaced_by_batch_id IS NOT NULL) AS replaced_count,
                   (SELECT COALESCE(SUM(d.qty * d.unit_cost), 0) FROM im_opening_balance_batch_detail d WHERE d.batch_id = b.id AND d.replaced_by_batch_id IS NULL) AS total_value,
                   (SELECT COUNT(*)::int FROM im_opening_balance_batch_detail d WHERE d.replaced_by_batch_id = b.id) AS replaces_count
              FROM im_opening_balance_batch b
             ORDER BY b.id DESC`);
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching opening balance batches:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// GET /im_opening_balance/batch/:id — รายการในชุด + แถวที่ชุดนี้ทับ + ประวัติถอย
const fetchBatch = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImOpeningBalanceBatchTable(client);
        const id = Number(req.params.id);
        const sel = `
            SELECT d.id, d.batch_id, 'OB-' || LPAD(d.batch_id::text, 6, '0') AS batch_no, d.item_id, i.item_code, i.item_name_th, i.item_name_en,
                   w.warehouse_code, l.location_code, d.lot_no, d.serial_no, d.costing_method, d.qty, d.unit_cost,
                   ROUND(d.qty * d.unit_cost, 2) AS value, d.replaced_by_batch_id,
                   CASE WHEN d.replaced_by_batch_id IS NULL THEN NULL ELSE 'OB-' || LPAD(d.replaced_by_batch_id::text, 6, '0') END AS replaced_by_batch_no
              FROM im_opening_balance_batch_detail d
              JOIN im_item i ON i.id = d.item_id
              LEFT JOIN im_warehouse w ON w.id = d.warehouse_id
              LEFT JOIN im_location l ON l.id = d.location_id`;
        const lines = (await client.query(`${sel} WHERE d.batch_id = $1 ORDER BY w.warehouse_code, i.item_code, d.id`, [id])).rows;
        const replaces = (await client.query(`${sel} WHERE d.replaced_by_batch_id = $1 ORDER BY w.warehouse_code, i.item_code, d.id`, [id])).rows;
        res.json({ lines, replaces, reverse_history: await getReverseHistory(client, 'im_opening_balance_batch', id) });
    } catch (error) {
        console.error('Error fetching opening balance batch:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// PUT /im_opening_balance/batch/:id/reverse { reason } — ทั้งชุด ทุกแถวต้องยังไม่เคลื่อนไหว
//   แถวที่ถูกชุดหลังทับไปแล้วไม่ต้องถอย / แถวของชุดก่อนที่ชุดนี้ทับไว้ = คืนกลับ
const reverseBatch = async (req, res) => {
    const { id } = req.params;
    const reason = String(req.body?.reason || '').trim();
    const userName = req.headers.username || null;
    if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการถอยการตั้งยอด' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImOpeningBalanceBatchTable(client);
        const { STOCK_BALANCE_KEY, upsertStockBalance, recomputeBalanceFromLayers } = tx();
        const batch = (await client.query(`SELECT * FROM im_opening_balance_batch WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!batch) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        if (batch.reversed_at) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'ชุดข้อมูลนี้ถูกถอยไปแล้ว' }); }
        {
            const { imClosedPeriodName, imClosedMessage } = require('../../utils/imClosingLock');
            const n = await imClosedPeriodName(client, require('../../utils/dateUtil').ymd(batch.import_date));
            if (n) { await client.query('ROLLBACK'); return res.status(400).json({ message: imClosedMessage(n) }); }
        }

        // ชุดหลังที่ทับแถวของชุดนี้และยังมีผล — ต้องถอยชุดนั้นก่อน (ไม่งั้นคืนแถวผิดลำดับ)
        const later = (await client.query(`
            SELECT DISTINCT d.replaced_by_batch_id AS b FROM im_opening_balance_batch_detail d
              JOIN im_opening_balance_batch nb ON nb.id = d.replaced_by_batch_id AND nb.reversed_at IS NULL
             WHERE d.batch_id = $1`, [id])).rows;
        const rows = (await client.query(`SELECT * FROM im_opening_balance_batch_detail WHERE batch_id=$1 AND replaced_by_batch_id IS NULL ORDER BY id DESC`, [id])).rows;
        if (later.length && rows.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: `ชุดนี้ถูกทับยอดบางส่วนโดย ${later.map(x => batchNo(x.b)).join(', ')} — ถอยชุดนั้นก่อน` });
        }
        // ผ่านที่ 1: ทุกแถวต้องยังไม่เคลื่อนไหว (AVG/STANDARD เทียบยอดหลังตั้งของแถวล่าสุดของคีย์)
        const blocking = [];
        const checked = new Set();
        for (const r of rows) {
            if (r.stock_layer_id) {
                const layer = (await client.query(`SELECT received_qty, remaining_qty FROM im_stock_layer WHERE id=$1 FOR UPDATE`, [r.stock_layer_id])).rows[0];
                if (!layer || Number(layer.remaining_qty) !== Number(layer.received_qty)) {
                    blocking.push({ item_code: r.item_code, warehouse_id: r.warehouse_id, lot_no: r.lot_no, reason: 'มีการเบิก/จ่ายสินค้านี้ไปแล้วหลังตั้งยอด' });
                }
            } else if (r.costing_method === 'AVG' && r.wh_qty_after != null) {
                // AVG: เทียบยอดรวมของคลังกับหลังลงแถวล่าสุดของคลังนี้ในชุด (ต้นทุนเฉลี่ยทั้งคลัง — เทียบรายแถวไม่ได้)
                const k = `W|${r.item_id}|${r.warehouse_id}`;
                if (checked.has(k)) continue;
                checked.add(k);
                const wh = await AVGWH.warehouseAvg(client, r.item_id, r.warehouse_id, { lock: true });
                if (Math.abs(wh.qty - Number(r.wh_qty_after)) > 0.0000005 || Math.abs(wh.value - Number(r.wh_value_after)) > 0.01) {
                    blocking.push({ item_code: r.item_code, warehouse_id: r.warehouse_id, lot_no: r.lot_no, reason: 'มีรายการอื่นเคลื่อนไหวสินค้านี้ในคลังไปแล้วหลังตั้งยอด' });
                }
            } else {
                const k = keyOf(r);
                if (checked.has(k)) continue; // เรียงใหม่ไปเก่า — แถวแรกของคีย์คือแถวล่าสุด
                checked.add(k);
                const bal = (await client.query(`SELECT qty_on_hand, avg_unit_cost FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY} FOR UPDATE`,
                    [r.item_id, r.warehouse_id, r.location_id, r.lot_no])).rows[0];
                const q = bal ? Number(bal.qty_on_hand) : 0, a = bal ? Number(bal.avg_unit_cost) : 0;
                if (Math.abs(q - Number(r.balance_qty_after)) > 0.0000005 || Math.abs(a - Number(r.balance_avg_cost_after)) > 0.00005) {
                    blocking.push({ item_code: r.item_code, warehouse_id: r.warehouse_id, lot_no: r.lot_no, reason: 'มีรายการอื่นเคลื่อนไหวสินค้านี้ไปแล้วหลังตั้งยอด' });
                }
            }
        }
        if (blocking.length > 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'ถอยไม่ได้ เนื่องจากมีรายการที่เคลื่อนไหวไปแล้วหลังตั้งยอด', blocking_rows: blocking });
        }
        // ผ่านที่ 2: ถอยจากแถวล่าสุดไปเก่าสุด (คืนยอดก่อนตั้งของแต่ละแถว)
        for (const r of rows) {
            if (r.stock_layer_id) {
                await client.query(`DELETE FROM im_stock_layer WHERE id=$1`, [r.stock_layer_id]);
                await recomputeBalanceFromLayers(client, { itemId: r.item_id, warehouseId: r.warehouse_id, locationId: r.location_id, lotNo: r.lot_no, updatedBy: userName });
            } else if (r.costing_method === 'AVG') {
                await removeAvgRow(client, r, userName);
            } else {
                await upsertStockBalance(client, { itemId: r.item_id, warehouseId: r.warehouse_id, locationId: r.location_id, lotNo: r.lot_no,
                    qty: r.balance_qty_before, avgCost: r.balance_avg_cost_before, updatedBy: userName });
            }
        }
        // ซีเรียลที่ชุดนี้ลงทะเบียน (header_id = -เลขชุด) — ลบ/คืนสถานะ
        await SERIAL.ensureSerialSchema(client);
        await SERIAL.reverseSerialMovements(client, -Number(id));
        // ล็อตที่ชุดนี้สร้างและยังไม่มีเอกสารอื่นใช้ / ไม่มียอดคงเหลือ — ลบออกจากทะเบียนล็อต
        await client.query(`
            DELETE FROM im_lot l WHERE l.first_doc_no = $1
               AND NOT EXISTS (SELECT 1 FROM im_stock_balance b WHERE b.item_id = l.item_id AND b.lot_no = l.lot_no AND b.qty_on_hand <> 0)
               AND NOT EXISTS (SELECT 1 FROM im_transaction_detail dt WHERE dt.item_id = l.item_id AND dt.lot_no = l.lot_no)
               AND NOT EXISTS (SELECT 1 FROM im_opening_balance_batch_detail od JOIN im_opening_balance_batch ob ON ob.id = od.batch_id
                                WHERE od.item_id = l.item_id AND od.lot_no = l.lot_no AND ob.id <> $2 AND ob.reversed_at IS NULL)`,
            [batchNo(id), Number(id)]).catch(() => {});
        // คืนแถวของชุดก่อนที่ชุดนี้ทับไว้
        const restore = (await client.query(`
            SELECT d.*, b.import_date FROM im_opening_balance_batch_detail d JOIN im_opening_balance_batch b ON b.id = d.batch_id
             WHERE d.replaced_by_batch_id = $1 AND b.reversed_at IS NULL ORDER BY d.id`, [id])).rows;
        for (const d of restore) {
            if (d.stock_layer_id) {
                const layer = (await client.query(`
                    INSERT INTO im_stock_layer
                    (item_id, warehouse_id, location_id, lot_no, serial_no, layer_date, received_qty, remaining_qty, unit_cost,
                     source_doc_type, source_doc_id, source_doc_no, created_by)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,'OPBAL',$9,$10,$11) RETURNING id`,
                    [d.item_id, d.warehouse_id, d.location_id, d.lot_no, d.serial_no, d.import_date, d.qty, d.unit_cost, d.batch_id, batchNo(d.batch_id), userName])).rows[0];
                await recomputeBalanceFromLayers(client, { itemId: d.item_id, warehouseId: d.warehouse_id, locationId: d.location_id, lotNo: d.lot_no, updatedBy: userName });
                await client.query(`UPDATE im_opening_balance_batch_detail SET stock_layer_id=$1, replaced_by_batch_id=NULL WHERE id=$2`, [layer.id, d.id]);
            } else {
                const bal = (await client.query(`SELECT qty_on_hand, avg_unit_cost FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY} FOR UPDATE`,
                    [d.item_id, d.warehouse_id, d.location_id, d.lot_no])).rows[0];
                const bq = bal ? Number(bal.qty_on_hand) : 0, ba = bal ? Number(bal.avg_unit_cost) : 0;
                const nq = bq + Number(d.qty);
                const na = d.costing_method === 'STANDARD' ? Number(d.unit_cost) : (nq === 0 ? 0 : (bq * ba + Number(d.qty) * Number(d.unit_cost)) / nq);
                await upsertStockBalance(client, { itemId: d.item_id, warehouseId: d.warehouse_id, locationId: d.location_id, lotNo: d.lot_no, qty: nq, avgCost: na, updatedBy: userName });
                const naw = (await AVGWH.syncIfAvg(client, d.item_id, d.warehouse_id, d.costing_method)) ?? na;
                await client.query(`
                    UPDATE im_opening_balance_batch_detail SET replaced_by_batch_id=NULL,
                           balance_qty_before=$1, balance_avg_cost_before=$2, balance_qty_after=$3, balance_avg_cost_after=$4 WHERE id=$5`,
                    [bq, ba, nq, naw, d.id]);
            }
        }
        await client.query(`UPDATE im_opening_balance_batch SET reversed_at=NOW(), reversed_by=$1, reverse_reason=$2 WHERE id=$3`, [userName, reason, id]);
        await logReverse(client, {
            sysModule: '31', tableName: 'im_opening_balance_batch', recordId: Number(id), docNo: batchNo(id),
            fromStatus: 'Posted', toStatus: 'Reversed', reason, userId: req.headers.userid || null,
        });
        await client.query('COMMIT');
        res.status(200).json({ reversed: true, line_count: rows.length, restored: restore.length });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error reversing opening balance batch:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

module.exports = { getTemplate, downloadTemplate, validateFile, confirmImport, fetchBatches, fetchBatch, reverseBatch, ensureImOpeningBalanceBatchTable,
    validateRows }; // validateRows: ใช้ในชุดทดสอบ (tests/system)
