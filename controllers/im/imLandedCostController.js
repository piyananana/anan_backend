// controllers/im/imLandedCostController.js — ใบปันต้นทุนแฝง (user 2026-12-22, project_inventory_costing_design B2)
//
// ปันค่าใช้จ่ายที่บันทึกในใบตั้งหนี้ AP (ค่าขนส่ง อากรขาเข้า ค่าประกัน ค่าพิธีการ ฯลฯ — บันทึกตามปกติด้วยบัญชีค่าใช้จ่ายใดก็ได้)
// เข้าต้นทุนของสินค้าในใบรับสินค้าที่เลือก — ประเภทเอกสาร IM sys_doc_type '76' (เลขที่จากประเภทเอกสารนั้น)
// สถานะ: Draft → Submitted (คิวผู้อนุมัติของเมนู kind IM_LANDED) → Approved → Posted · Draft → Deleted · Posted → Void · ถอยเป็นร่างได้
// หนึ่งใบหนึ่งคลัง:
//   ค่าใช้จ่าย (charges)  = บรรทัดใบตั้งหนี้ AP (ประเภท '10' Posted ที่ไม่ได้สร้างจากใบรับ IM, มีบัญชีค่าใช้จ่าย) ยอดก่อน VAT (สกุลเงินหลัก)
//                          ปันได้ไม่เกินยอดที่ยังไม่ถูกปัน (ใบปันที่โพสต์แล้ว/รอ ที่ไม่ใช่ Void/Deleted หักออก)
//   รายการรับ (lines)     = บรรทัดสินค้านับสต็อกของใบรับสินค้าจากผู้ขาย '10' '11' '12' '14' ในคลังนี้ (Posted/Received)
//   วิธีปัน: VALUE ตามมูลค่ารับ · QTY ตามจำนวนหน่วยหลัก · WEIGHT ตามน้ำหนักที่กรอกต่อบรรทัด · MANUAL กรอกยอดเอง (รวมต้องเท่ายอดค่าใช้จ่าย)
// Post (ต่อบรรทัด ยอดที่ปัน A):
//   ส่วนที่ยังอยู่ในคลัง → เข้ามูลค่าสินค้า · ส่วนที่ขาย/เบิกไปแล้ว → ต้นทุนขาย (บัญชีต้นทุนของสินค้า)
//     FIFO/SPECIFIC: สัดส่วนคงเหลือของชั้นต้นทุนที่เกิดจากใบรับนั้นจริง (remaining ÷ received) และเพิ่มต้นทุนเข้าชั้นนั้น
//     AVG: min(1, คงเหลือปัจจุบันของสินค้าในคลัง ÷ จำนวนที่รับ) และเพิ่มต้นทุนต่อหน่วยเท่ากันทุกตำแหน่ง/ล็อต
//     STANDARD: ทั้งหมดลงบัญชีผลต่างของประเภทเอกสาร (สต็อกยังเป็นต้นทุนมาตรฐาน)
//   สร้างเอกสาร IM '76' (ระบบสร้าง, จำนวน 0 มูลค่า = ส่วนที่เข้าสต็อก) · รายการบัญชี: Dr สินค้าคงคลัง / Dr ต้นทุนขาย (หรือผลต่าง) / Cr บัญชีของบรรทัดใบตั้งหนี้
// ถอยกลับเป็นร่าง / ยกเลิก: แบบเดียวกับใบปรับมูลค่าสินค้า (imCostAdjController.js)
// ต้นทุน B3 — ผลต่างราคาใบแจ้งหนี้ (source = 'PRICE_DIFF', ระบบสร้างและโพสต์เอง autoPriceDiff):
//   เมื่อเปิด im_accounting_setting.price_diff_to_stock และ Post AP/GL ของใบรับ '12' ที่ราคาใบแจ้งหนี้ต่างจากต้นทุนตอนรับ
//   ผลต่างต่อบรรทัด = ยอดสุทธิในใบแจ้งหนี้ − มูลค่าสต็อกตอนรับ (เฉพาะบรรทัด Perpetual ที่ไม่ใช่ต้นทุนมาตรฐาน) → ปันเข้าบรรทัดนั้นเอง
//   ส่วนที่ยังอยู่ในคลังเข้าต้นทุนสินค้า ส่วนที่ขายแล้วเข้าต้นทุนขาย ด้านตรงข้าม = บัญชีผลต่างของประเภทเอกสารใบรับ (ที่ใบแจ้งหนี้ลงไว้)
//   ถอย/ยกเลิกที่หน้าจอนี้ไม่ได้ — ทำพร้อมกับการถอย/ยกเลิกใบรับ (undoPriceDiff / voidPriceDiff เรียกจาก imTransactionController)
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const DA = require('../../utils/docApproval');
const { makeEnsureOnce } = require('../../utils/schemaOnce');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { reasonOf, userIdOf, sendErr, blk } = require('../../utils/docAction');
const { imClosedPeriodName, imClosedMessage } = require('../../utils/imClosingLock');
const { today: todayYmd, ymd } = require('../../utils/dateUtil');
const { fetchSetupByDocCode } = require('./imGlAccountSetupController');
const CA = require('./imCostAdjController');

const KIND = 'IM_LANDED';
const SYS_DOC_TYPE = '76';
const METHODS = ['VALUE', 'QTY', 'WEIGHT', 'MANUAL'];
const RECEIPT_TYPES = ['10', '11', '12', '14'];
const im = () => require('./imTransactionController');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const err = (status, message) => Object.assign(new Error(message), { status });

const ensureLandedSchema = makeEnsureOnce([['im_landed_cost_log', 'phase'], ['im_landed_cost_line', 'cogs_account_id'], ['im_landed_cost', 'source_ap_id']], async (db) => {
    await CA.ensureCostAdjSchema(db);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_landed_cost (
            id SERIAL PRIMARY KEY,
            doc_id INTEGER NOT NULL REFERENCES sa_module_document(id), doc_code VARCHAR(20), doc_no VARCHAR(30) NOT NULL, doc_date DATE NOT NULL,
            warehouse_id INTEGER NOT NULL REFERENCES im_warehouse(id), branch_id INTEGER, description TEXT,
            method VARCHAR(10) NOT NULL DEFAULT 'VALUE',
            status VARCHAR(20) NOT NULL DEFAULT 'Draft', approval_mode VARCHAR(10) DEFAULT 'ALL',
            submitted_at TIMESTAMPTZ, submitted_by VARCHAR(100), approved_at TIMESTAMPTZ, approved_by VARCHAR(100),
            posted_at TIMESTAMPTZ, posted_by VARCHAR(100), im_transaction_id INTEGER, kept_gl_doc_no VARCHAR(50),
            void_reason TEXT, voided_by VARCHAR(100), voided_at TIMESTAMPTZ, void_date DATE,
            created_by VARCHAR(100), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_by VARCHAR(100), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_im_landed_cost_doc_no ON im_landed_cost (doc_id, doc_no)`);
    await db.query(`ALTER TABLE im_landed_cost ADD COLUMN IF NOT EXISTS source VARCHAR(12) NOT NULL DEFAULT 'MANUAL',
                    ADD COLUMN IF NOT EXISTS source_ap_id INTEGER, ADD COLUMN IF NOT EXISTS source_im_id INTEGER`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_landed_cost_charge (
            id SERIAL PRIMARY KEY, header_id INTEGER NOT NULL REFERENCES im_landed_cost(id) ON DELETE CASCADE, line_no INTEGER NOT NULL,
            ap_transaction_id INTEGER NOT NULL, ap_detail_id INTEGER NOT NULL, account_id INTEGER, description TEXT, amount NUMERIC(18,2) NOT NULL)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_im_landed_cost_charge_ap ON im_landed_cost_charge(ap_detail_id)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_landed_cost_line (
            id SERIAL PRIMARY KEY, header_id INTEGER NOT NULL REFERENCES im_landed_cost(id) ON DELETE CASCADE, line_no INTEGER NOT NULL,
            im_transaction_id INTEGER NOT NULL, im_detail_id INTEGER NOT NULL, item_id INTEGER NOT NULL REFERENCES im_item(id),
            weight NUMERIC(18,4), manual_amount NUMERIC(18,2),
            qty NUMERIC(20,6), value_lc NUMERIC(18,2),
            allocated NUMERIC(18,2), onhand_ratio NUMERIC(9,6), to_stock NUMERIC(18,2), to_cogs NUMERIC(18,2), cogs_account_id INTEGER)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_landed_cost_log (
            id SERIAL PRIMARY KEY, header_id INTEGER NOT NULL REFERENCES im_landed_cost(id) ON DELETE CASCADE, line_id INTEGER,
            target VARCHAR(10) NOT NULL, target_id INTEGER NOT NULL, qty NUMERIC(20,6), old_cost NUMERIC(18,6), new_cost NUMERIC(18,6),
            phase VARCHAR(10) NOT NULL DEFAULT 'POST', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
});

// ยอดที่ถูกปันไปแล้วของบรรทัดใบตั้งหนี้ (ใบปันที่ยังไม่ Void/Deleted) — exceptHeader = ใบที่กำลังแก้
const ALLOCATED_SQL = (alias, exceptParam) => `COALESCE((SELECT SUM(c.amount) FROM im_landed_cost_charge c JOIN im_landed_cost lh ON lh.id = c.header_id
    WHERE c.ap_detail_id = ${alias}.id AND lh.status NOT IN ('Void', 'Deleted') AND lh.id IS DISTINCT FROM ${exceptParam}), 0)`;

// GET /im_landed_cost/ap_charges?date_from&date_to&q&except_id — บรรทัดใบตั้งหนี้ที่ยังปันได้
const fetchApCharges = async (req, res) => {
    const q = req.query;
    try {
        await ensureLandedSchema(req.dbPool);
        const p = [q.date_from || '1900-01-01', q.date_to || '2999-12-31', parseInt(q.except_id, 10) || null, `%${`${q.q || ''}`.trim()}%`];
        const r = await req.dbPool.query(`
            SELECT d.id AS ap_detail_id, a.id AS ap_transaction_id, a.doc_no, to_char(a.doc_date, 'YYYY-MM-DD') AS doc_date, a.vendor_id,
                   COALESCE(v.vendor_code, a.vendor_code) AS vendor_code, COALESCE(v.vendor_name_th, a.vendor_name_th) AS vendor_name_th, v.vendor_name_en,
                   d.line_no, d.description, d.expense_account_id AS account_id, ac.account_code, ac.account_name_thai, ac.account_name_eng,
                   d.subtotal_lc AS amount, ${ALLOCATED_SQL('d', '$3::int')} AS allocated
              FROM ap_transaction a
              JOIN sa_module_document md ON md.id = a.doc_id AND md.sys_doc_type = '10'
              JOIN ap_transaction_detail d ON d.header_id = a.id
              LEFT JOIN ap_vendor v ON v.id = a.vendor_id
              LEFT JOIN gl_account ac ON ac.id = d.expense_account_id
             WHERE a.status = 'Posted' AND a.doc_date BETWEEN $1::date AND $2::date AND d.expense_account_id IS NOT NULL AND d.subtotal_lc > 0
               AND NOT EXISTS (SELECT 1 FROM im_transaction t WHERE t.linked_ap_transaction_id = a.id)
               AND ($4 = '%%' OR a.doc_no ILIKE $4 OR d.description ILIKE $4 OR COALESCE(v.vendor_code, a.vendor_code) ILIKE $4 OR COALESCE(v.vendor_name_th, a.vendor_name_th) ILIKE $4)
             ORDER BY a.doc_date DESC, a.doc_no, d.line_no LIMIT 500`, p);
        res.json(r.rows.map((x) => ({ ...x, available: r2(Number(x.amount) - Number(x.allocated)) })).filter((x) => x.available > 0.004));
    } catch (e) { console.error('landed ap_charges:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// GET /im_landed_cost/receipts?warehouse_id&date_from&date_to&q — ใบรับสินค้าจากผู้ขายในคลังนี้
const fetchReceipts = async (req, res) => {
    const q = req.query;
    const wh = parseInt(q.warehouse_id, 10);
    if (!wh) return res.status(400).json({ message: 'ต้องระบุคลัง' });
    try {
        const p = [wh, q.date_from || '1900-01-01', q.date_to || '2999-12-31', RECEIPT_TYPES, `%${`${q.q || ''}`.trim()}%`];
        const r = await req.dbPool.query(`
            SELECT t.id, t.doc_no, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, md.sys_doc_type, md.doc_code,
                   COALESCE(v.vendor_code, t.vendor_code) AS vendor_code, COALESCE(v.vendor_name_th, t.vendor_name_th) AS vendor_name_th, v.vendor_name_en,
                   po.doc_no AS po_doc_no, COUNT(dt.id)::int AS lines, SUM(ABS(dt.total_value_lc)) AS value_lc
              FROM im_transaction t
              JOIN sa_module_document md ON md.id = t.doc_id AND md.sys_doc_type = ANY($4::text[])
              JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE) AND dt.qty > 0
              LEFT JOIN ap_vendor v ON v.id = t.vendor_id
              LEFT JOIN po_transaction po ON po.id = t.ref_po_id
             WHERE t.status IN ('Posted', 'Received') AND t.warehouse_id = $1 AND t.doc_date BETWEEN $2::date AND $3::date
               AND ($5 = '%%' OR t.doc_no ILIKE $5 OR COALESCE(v.vendor_code, t.vendor_code) ILIKE $5 OR COALESCE(v.vendor_name_th, t.vendor_name_th) ILIKE $5 OR po.doc_no ILIKE $5)
             GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9
             ORDER BY t.doc_date DESC, t.doc_no LIMIT 500`, p);
        res.json(r.rows);
    } catch (e) { console.error('landed receipts:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// สัดส่วนที่ยังอยู่ในคลัง (0..1) ของบรรทัดรับ
const onhandRatio = async (db, line, warehouseId) => {
    const it = (await db.query(`SELECT costing_method FROM im_item WHERE id = $1`, [line.item_id])).rows[0];
    const cm = it?.costing_method;
    if (cm === 'STANDARD') return { ratio: 0, costing: cm };
    if (['FIFO', 'SPECIFIC'].includes(cm)) {
        const l = (await db.query(`SELECT COALESCE(SUM(received_qty), 0) AS rec, COALESCE(SUM(remaining_qty), 0) AS rem FROM im_stock_layer
                                    WHERE item_id = $1 AND warehouse_id = $2 AND source_doc_id = $3 AND voided_date IS NULL AND source_doc_type <> 'OPBAL'`,
            [line.item_id, warehouseId, line.im_transaction_id])).rows[0];
        return { ratio: Number(l.rec) > 0 ? Math.min(1, Number(l.rem) / Number(l.rec)) : 0, costing: cm };
    }
    const b = (await db.query(`SELECT COALESCE(SUM(qty_on_hand), 0) AS q FROM im_stock_balance WHERE item_id = $1 AND warehouse_id = $2 AND qty_on_hand > 0`, [line.item_id, warehouseId])).rows[0];
    const q = Number(line.qty) || 0;
    return { ratio: q > 0 ? Math.max(0, Math.min(1, Number(b.q) / q)) : 0, costing: cm };
};

// GET /im_landed_cost/receipt_lines?warehouse_id&im_ids — บรรทัดสินค้าของใบรับที่เลือก + สัดส่วนคงเหลือ
const receiptLines = async (db, warehouseId, imIds) => {
    const r = (await db.query(`
        SELECT dt.id AS im_detail_id, t.id AS im_transaction_id, t.doc_no, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, dt.line_no, dt.item_id,
               i.item_code, i.item_name_th, i.item_name_en, i.costing_method, u.uom_code, u.uom_name_th, u.uom_name_en, ABS(dt.qty) AS qty, ABS(dt.total_value_lc) AS value_lc
          FROM im_transaction t
          JOIN sa_module_document md ON md.id = t.doc_id AND md.sys_doc_type = ANY($3::text[])
          JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE) AND dt.qty > 0
          JOIN im_item i ON i.id = dt.item_id
          LEFT JOIN im_uom u ON u.id = i.base_uom_id
         WHERE t.id = ANY($1::int[]) AND t.warehouse_id = $2 AND t.status IN ('Posted', 'Received')
         ORDER BY t.doc_date, t.doc_no, dt.line_no`, [imIds, warehouseId, RECEIPT_TYPES])).rows;
    for (const l of r) l.onhand_ratio = r4((await onhandRatio(db, l, warehouseId)).ratio);
    return r;
};
const fetchReceiptLines = async (req, res) => {
    const wh = parseInt(req.query.warehouse_id, 10);
    const ids = `${req.query.im_ids || ''}`.split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 200);
    if (!wh) return res.status(400).json({ message: 'ต้องระบุคลัง' });
    try { res.json(ids.length ? await receiptLines(req.dbPool, wh, ids) : []); } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── ปันส่วน ─────────────────────────────────────────────────────────────────
const allocate = (method, total, lines) => {
    const basis = lines.map((l) => method === 'QTY' ? Number(l.qty) || 0 : method === 'WEIGHT' ? Number(l.weight) || 0 : method === 'MANUAL' ? Number(l.manual_amount) || 0 : Number(l.value_lc) || 0);
    if (method === 'MANUAL') {
        const s = r2(basis.reduce((a, b) => a + b, 0));
        if (Math.abs(s - total) > 0.005) throw err(400, `ยอดปันที่กรอกเอง (${s.toFixed(2)}) ต้องเท่ายอดค่าใช้จ่าย (${total.toFixed(2)})`);
        return basis.map(r2);
    }
    const sum = basis.reduce((a, b) => a + b, 0);
    if (sum <= 0) throw err(400, method === 'WEIGHT' ? 'กรุณากรอกน้ำหนักของรายการ' : 'ฐานการปันเป็นศูนย์');
    const out = basis.map((b) => r2(total * b / sum));
    const diff = r2(total - out.reduce((a, b) => a + b, 0));
    if (Math.abs(diff) >= 0.005) { let k = 0; basis.forEach((b, i) => { if (b > basis[k]) k = i; }); out[k] = r2(out[k] + diff); }
    return out;
};

// แผนต่อบรรทัด (ยังไม่เขียน): ยอดปัน สัดส่วนคงเหลือ ส่วนเข้าสต็อก/ต้นทุนขาย
const planDoc = async (db, h, { lock = false } = {}) => {
    const charges = (await db.query(`SELECT * FROM im_landed_cost_charge WHERE header_id = $1 ORDER BY line_no`, [h.id])).rows;
    const lines = (await db.query(`SELECT l.*, i.item_code, i.item_name_th, i.costing_method FROM im_landed_cost_line l JOIN im_item i ON i.id = l.item_id WHERE l.header_id = $1 ORDER BY l.line_no`, [h.id])).rows;
    if (!charges.length) throw err(400, 'กรุณาเลือกค่าใช้จ่ายจากใบตั้งหนี้อย่างน้อย 1 รายการ');
    if (!lines.length) throw err(400, 'กรุณาเลือกใบรับสินค้าที่จะปันเข้า');
    const total = r2(charges.reduce((s, c) => s + Number(c.amount), 0));
    // ตรวจยอดที่ยังปันได้ของบรรทัดใบตั้งหนี้ (ใบอื่นอาจปันไปแล้วหลังบันทึกร่างนี้)
    for (const c of (h.source === 'PRICE_DIFF' ? [] : charges)) {
        const a = (await db.query(`SELECT d.subtotal_lc, ${ALLOCATED_SQL('d', '$2::int')} AS used FROM ap_transaction_detail d WHERE d.id = $1`, [c.ap_detail_id, h.id])).rows[0];
        if (!a) throw err(400, 'ไม่พบบรรทัดใบตั้งหนี้');
        if (Number(c.amount) > r2(Number(a.subtotal_lc) - Number(a.used)) + 0.005) throw err(400, `${c.description || 'ค่าใช้จ่าย'}: ยอดปันเกินยอดที่ยังปันได้ ${r2(Number(a.subtotal_lc) - Number(a.used)).toFixed(2)}`);
    }
    const alloc = allocate(h.method, total, lines);
    const plans = [];
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const { ratio, costing } = await onhandRatio(db, l, h.warehouse_id);
        let toStock = costing === 'STANDARD' ? 0 : r2(alloc[i] * ratio);
        let state = null, costs = null;
        if (Math.abs(toStock) >= 0.005) {
            state = await CA.costState(db, l.item_id, h.warehouse_id, { lock, sourceDocId: ['FIFO', 'SPECIFIC'].includes(costing) ? l.im_transaction_id : null });
            if (state.qty <= 0.0000005) {
                plans.push({ line: l, allocated: alloc[i], ratio: 0, toStock: 0, toCogs: alloc[i], costing });
                continue;
            }
            // ลดมูลค่า (ผลต่างราคาติดลบ): ไม่เกินมูลค่าคงเหลือ ลดตามสัดส่วนมูลค่า (ต้นทุนไม่ติดลบ) ส่วนที่เกินเข้าต้นทุนขาย
            if (toStock < 0 && state.value + toStock < 0) toStock = -r2(state.value);
            costs = toStock >= 0 || state.value <= 0
                ? state.rows.map((r) => r4(r.cost + toStock / state.qty))
                : state.rows.map((r) => r4(r.cost * (1 + toStock / state.value)));
        }
        plans.push({ line: l, allocated: alloc[i], ratio, toStock, toCogs: r2(alloc[i] - toStock), costing, state, costs });
    }
    return { charges, plans, total };
};

const buildJournal = async (db, h, { charges, plans }) => {
    const setup = await fetchSetupByDocCode(db, h.doc_code);
    if (!setup) throw err(400, `ยังไม่ได้ตั้งค่าบัญชีของประเภทเอกสาร ${h.doc_code} (หน้าตั้งค่าบัญชี IM)`);
    const by = new Map();
    const add = (acc, amt, desc) => { const k = `${acc}|${desc}`; by.set(k, { account_id: acc, description: desc, amount: r2((by.get(k)?.amount || 0) + amt) }); };
    const desc = `ปันต้นทุนแฝง ${h.doc_no}`;
    for (const p of plans) {
        if (Math.abs(p.toStock) >= 0.005) add(await im().resolveInventoryAccount(db, p.line.item_id, h.warehouse_id, setup.inventory_account_id), p.toStock, desc);
        if (Math.abs(p.toCogs) >= 0.005) {
            let acc;
            if (p.costing === 'STANDARD') {
                acc = Number(setup.variance_account_id) || null;
                if (!acc) throw err(400, `${p.line.item_code}: สินค้าต้นทุนมาตรฐาน — ตั้ง "บัญชีผลต่าง" ของประเภทเอกสาร ${h.doc_code} ที่หน้าตั้งค่าบัญชี IM`);
            } else {
                const r = (await db.query(`SELECT COALESCE(i.cogs_account_id, c.cogs_account_id) AS a FROM im_item i LEFT JOIN im_item_category c ON c.id = i.category_id WHERE i.id = $1`, [p.line.item_id])).rows[0];
                const company = (await db.query(`SELECT cogs_account_id FROM im_accounting_setting ORDER BY id LIMIT 1`).catch(() => ({ rows: [] }))).rows[0];
                acc = Number(r?.a) || Number(setup.cogs_account_id) || Number(company?.cogs_account_id) || null;
                if (!acc) throw err(400, `${p.line.item_code}: ไม่พบบัญชีต้นทุนขาย (ตั้งที่สินค้า หมวดสินค้า หรือหน้าโหมดบัญชีสินค้าคงคลัง)`);
            }
            p.cogsAccountId = acc;
            add(acc, p.toCogs, desc);
        }
    }
    for (const c of charges) add(Number(c.account_id), -Number(c.amount), `${desc} ${c.description || ''}`.trim());
    const lines = [...by.values()].filter((l) => Math.abs(l.amount) >= 0.005)
        .map((l) => ({ account_id: l.account_id, description: l.description, debit_lc: l.amount > 0 ? l.amount : 0, credit_lc: l.amount < 0 ? -l.amount : 0 }))
        .sort((a, b) => b.debit_lc - a.debit_lc);
    return { setup, lines };
};

// ── อ่าน ────────────────────────────────────────────────────────────────────
const HEADER_SQL = `
    SELECT h.*, to_char(h.doc_date, 'YYYY-MM-DD') AS doc_date_txt, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
           md.doc_name_thai, md.doc_name_eng, t.doc_no AS im_doc_no, g.doc_no AS gl_doc_no, t.gl_entry_id, vg.doc_no AS void_gl_doc_no,
           (SELECT COUNT(*) FROM im_landed_cost_line l WHERE l.header_id = h.id)::int AS line_count,
           (SELECT COALESCE(SUM(c.amount), 0) FROM im_landed_cost_charge c WHERE c.header_id = h.id) AS total_amount
      FROM im_landed_cost h
      LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
      LEFT JOIN sa_module_document md ON md.id = h.doc_id
      LEFT JOIN im_transaction t ON t.id = h.im_transaction_id
      LEFT JOIN gl_entry_header g ON g.id = t.gl_entry_id
      LEFT JOIN gl_entry_header vg ON vg.id = t.void_gl_entry_id`;

const fetchDocs = async (req, res) => {
    try {
        await ensureLandedSchema(req.dbPool);
        const q = req.query;
        const p = [], w = [];
        if (q.date_from) { p.push(`${q.date_from}`.slice(0, 10)); w.push(`h.doc_date >= $${p.length}::date`); }
        if (q.date_to) { p.push(`${q.date_to}`.slice(0, 10)); w.push(`h.doc_date <= $${p.length}::date`); }
        if (q.include_deleted !== '1') w.push(`h.status <> 'Deleted'`);
        res.json((await req.dbPool.query(`${HEADER_SQL} ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY h.doc_date DESC, h.id DESC LIMIT 5000`, p)).rows);
    } catch (e) { console.error('landed docs:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

const laterMovements = async (db, h) => (await db.query(`
    SELECT string_agg(DISTINCT t.doc_no, ', ') AS docs
      FROM im_transaction t JOIN im_transaction_detail d ON d.header_id = t.id
     WHERE t.id <> $2 AND t.id IS DISTINCT FROM $5 AND t.status IN ('Posted', 'Received', 'Delivered', 'Void') AND t.updated_at > $3
       AND (t.warehouse_id = $4 OR t.to_warehouse_id = $4)
       AND d.item_id IN (SELECT item_id FROM im_landed_cost_line WHERE header_id = $1)`,
    [h.id, h.im_transaction_id, h.posted_at, h.warehouse_id, h.source === 'PRICE_DIFF' ? h.source_im_id : null])).rows[0].docs;

const computeBlocks = async (db, h) => {
    const out = { reverse_block: null, void_block: null, delete_block: null };
    const voided = blk('VOIDED', 'ใบนี้ถูกยกเลิกหรือลบแล้ว');
    if (h.source === 'PRICE_DIFF') {
        const b = blk('PRICE_DIFF', 'ใบนี้ระบบสร้างจากผลต่างราคาใบแจ้งหนี้ — ถอยหรือยกเลิกที่เอกสารรับสินค้า (ถอยการตั้งหนี้ / ยกเลิก)');
        return { reverse_block: ['Void', 'Deleted'].includes(h.status) ? voided : b, void_block: ['Void', 'Deleted'].includes(h.status) ? voided : b, delete_block: b };
    }
    switch (h.status) {
        case 'Draft':
            out.reverse_block = blk('NOT_REVERSIBLE', 'ถอยได้เฉพาะใบที่ส่งขออนุมัติ อนุมัติ หรือโพสต์แล้ว');
            out.void_block = blk('NOT_POSTED', 'ใบที่ยังไม่โพสต์ให้ลบแทนการยกเลิก');
            break;
        case 'Submitted': case 'Approved':
            out.void_block = blk('NOT_POSTED', 'ใบที่ยังไม่โพสต์ให้ถอยเป็นร่างแล้วลบ');
            break;
        case 'Posted': {
            const d = ymd(h.doc_date);
            const p = (await db.query(`SELECT 1 FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' AND im_status = 'OPEN'`, [d])).rows[0];
            const closed = p ? await imClosedPeriodName(db, d) : null;
            const later = await laterMovements(db, h);
            out.reverse_block = !p ? blk('PERIOD_CLOSED', 'งวดบัญชีของใบนี้ปิดแล้ว ใช้ยกเลิกแทน')
                : closed ? blk('IM_CLOSED', imClosedMessage(closed), closed)
                : later ? blk('LATER_MOVEMENT', `มีการเคลื่อนไหวของสินค้าหลังโพสต์ (${later}) คืนค่าตรงตัวไม่ได้ ใช้ยกเลิกแทน`, later) : null;
            break;
        }
        default: out.reverse_block = voided; out.void_block = voided;
    }
    if (h.status !== 'Draft') out.delete_block = ['Void', 'Deleted'].includes(h.status) ? voided : blk('NOT_DRAFT', 'ลบได้เฉพาะร่าง');
    return out;
};

const fullDoc = async (db, id) => {
    const h = (await db.query(`${HEADER_SQL} WHERE h.id = $1`, [id])).rows[0];
    if (!h) return null;
    const charges = (await db.query(`
        SELECT c.*, a.doc_no AS ap_doc_no, to_char(a.doc_date, 'YYYY-MM-DD') AS ap_doc_date, COALESCE(v.vendor_code, a.vendor_code) AS vendor_code,
               COALESCE(v.vendor_name_th, a.vendor_name_th) AS vendor_name_th, v.vendor_name_en, d.subtotal_lc AS ap_amount,
               ${ALLOCATED_SQL('d', 'c.header_id')} AS allocated_other, ac.account_code, ac.account_name_thai, ac.account_name_eng
          FROM im_landed_cost_charge c
          LEFT JOIN ap_transaction a ON a.id = c.ap_transaction_id
          LEFT JOIN ap_transaction_detail d ON d.id = c.ap_detail_id
          LEFT JOIN ap_vendor v ON v.id = a.vendor_id
          LEFT JOIN gl_account ac ON ac.id = c.account_id
         WHERE c.header_id = $1 ORDER BY c.line_no`, [id])).rows;
    const lines = (await db.query(`
        SELECT l.*, t.doc_no, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, i.item_code, i.item_name_th, i.item_name_en, i.costing_method, u.uom_code, u.uom_name_th, u.uom_name_en
          FROM im_landed_cost_line l LEFT JOIN im_transaction t ON t.id = l.im_transaction_id
          JOIN im_item i ON i.id = l.item_id LEFT JOIN im_uom u ON u.id = i.base_uom_id
         WHERE l.header_id = $1 ORDER BY l.line_no`, [id])).rows;
    if (!['Posted', 'Void'].includes(h.status)) {
        for (const l of lines) l.cur_ratio = r4((await onhandRatio(db, l, h.warehouse_id)).ratio);
    }
    return { ...h, charges, lines, approvals: await DA.loadApprovals(db, KIND, Number(id)), ...(await computeBlocks(db, h)),
        reverse_history: await getReverseHistory(db, 'im_landed_cost', id) };
};

const fetchDoc = async (req, res) => {
    try {
        await ensureLandedSchema(req.dbPool);
        await DA.ensureDocApprovalSchema(req.dbPool);
        const d = await fullDoc(req.dbPool, req.params.id);
        if (!d) return res.status(404).json({ message: 'ไม่พบใบปันต้นทุนแฝง' });
        res.json(d);
    } catch (e) { console.error('landed doc:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── บันทึกร่าง ──────────────────────────────────────────────────────────────
const writeBody = async (client, id, b, warehouseId) => {
    const charges = Array.isArray(b.charges) ? b.charges : [];
    const lines = Array.isArray(b.lines) ? b.lines : [];
    if (!charges.length) throw err(400, 'กรุณาเลือกค่าใช้จ่ายจากใบตั้งหนี้อย่างน้อย 1 รายการ');
    if (!lines.length) throw err(400, 'กรุณาเลือกใบรับสินค้าที่จะปันเข้า');
    await client.query(`DELETE FROM im_landed_cost_charge WHERE header_id = $1`, [id]);
    await client.query(`DELETE FROM im_landed_cost_line WHERE header_id = $1`, [id]);
    const seenC = new Set();
    let n = 1;
    for (const c of charges) {
        const d = parseInt(c.ap_detail_id, 10);
        if (!d || seenC.has(d)) throw err(400, 'บรรทัดใบตั้งหนี้ซ้ำหรือไม่ถูกต้อง');
        seenC.add(d);
        const a = (await client.query(`SELECT d.id, d.header_id, d.expense_account_id, d.description, d.subtotal_lc, ${ALLOCATED_SQL('d', '$2::int')} AS used
                                          FROM ap_transaction_detail d JOIN ap_transaction t ON t.id = d.header_id AND t.status = 'Posted' WHERE d.id = $1`, [d, id])).rows[0];
        if (!a) throw err(400, 'ไม่พบบรรทัดใบตั้งหนี้ หรือใบตั้งหนี้ยังไม่ Post');
        const avail = r2(Number(a.subtotal_lc) - Number(a.used));
        if (avail <= 0.004) throw err(400, `${a.description || 'ค่าใช้จ่าย'}: ถูกปันครบแล้วในใบปันต้นทุนแฝงใบอื่น`);
        const amt = c.amount == null || c.amount === '' ? avail : r2(c.amount);
        if (!(amt > 0)) throw err(400, `${a.description || 'ค่าใช้จ่าย'}: ยอดปันต้องมากกว่า 0`);
        if (amt > avail + 0.005) throw err(400, `${a.description || 'ค่าใช้จ่าย'}: ปันได้ไม่เกิน ${avail.toFixed(2)}`);
        await client.query(`INSERT INTO im_landed_cost_charge (header_id, line_no, ap_transaction_id, ap_detail_id, account_id, description, amount) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [id, n++, a.header_id, a.id, a.expense_account_id, a.description, amt]);
    }
    const rl = await receiptLines(client, warehouseId, [...new Set(lines.map((l) => parseInt(l.im_transaction_id, 10)).filter(Boolean))]);
    const byDetail = new Map(rl.map((x) => [x.im_detail_id, x]));
    const seenL = new Set();
    n = 1;
    for (const l of lines) {
        const x = byDetail.get(parseInt(l.im_detail_id, 10));
        if (!x) throw err(400, 'บรรทัดใบรับไม่อยู่ในคลังนี้ หรือไม่ใช่ใบรับสินค้าจากผู้ขายที่ Post แล้ว');
        if (seenL.has(x.im_detail_id)) throw err(400, `${x.item_code}: บรรทัดรับซ้ำ`);
        seenL.add(x.im_detail_id);
        await client.query(`INSERT INTO im_landed_cost_line (header_id, line_no, im_transaction_id, im_detail_id, item_id, weight, manual_amount, qty, value_lc) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [id, n++, x.im_transaction_id, x.im_detail_id, x.item_id, l.weight == null || l.weight === '' ? null : Number(l.weight),
                l.manual_amount == null || l.manual_amount === '' ? null : r2(l.manual_amount), x.qty, x.value_lc]);
    }
};

const txn = async (req, res, work, status = 200) => {
    const client = await req.dbPool.connect();
    try {
        await ensureLandedSchema(client);
        await DA.ensureDocApprovalSchema(client);
        await client.query('BEGIN');
        const id = await work(client);
        await client.query('COMMIT');
        res.status(status).json(await fullDoc(req.dbPool, id));
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error('landed:', e);
        res.status(httpStatus(e)).json({ message: e.message });
    } finally { client.release(); }
};

const createDoc = (req, res) => txn(req, res, async (client) => {
    const b = req.body || {};
    const user = req.headers.username || null;
    const doc = (await client.query(`SELECT id, doc_code, sys_doc_type FROM sa_module_document WHERE id = $1 AND is_active = true`, [b.doc_id])).rows[0];
    if (!doc || doc.sys_doc_type !== SYS_DOC_TYPE) throw err(400, 'กรุณาเลือกประเภทเอกสารปันต้นทุนแฝง');
    if (!b.warehouse_id || !b.doc_date) throw err(400, 'กรุณาระบุคลังและวันที่');
    const wh = (await client.query(`SELECT branch_id FROM im_warehouse WHERE id = $1`, [b.warehouse_id])).rows[0];
    if (!wh) throw err(400, 'ไม่พบคลัง');
    const method = METHODS.includes(b.method) ? b.method : 'VALUE';
    const docNo = await im().generateDocNo(client, doc.id, `${b.doc_date}`.slice(0, 10), b.branch_id || wh.branch_id || null);
    if (!docNo) throw err(400, 'ออกเลขที่อัตโนมัติไม่ได้ ตรวจการตั้งเลขที่ของประเภทเอกสาร');
    const id = (await client.query(`INSERT INTO im_landed_cost (doc_id, doc_code, doc_no, doc_date, warehouse_id, branch_id, description, method, created_by, updated_by)
                                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) RETURNING id`,
        [doc.id, doc.doc_code, docNo, `${b.doc_date}`.slice(0, 10), b.warehouse_id, b.branch_id || wh.branch_id || null, `${b.description ?? ''}`.trim() || null, method, user])).rows[0].id;
    await writeBody(client, id, b, b.warehouse_id);
    return id;
}, 201);

const lockHeader = async (client, id) => {
    const h = (await client.query(`SELECT * FROM im_landed_cost WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!h) throw err(404, 'ไม่พบใบปันต้นทุนแฝง');
    h.doc_date = ymd(h.doc_date);
    return h;
};

const updateDoc = (req, res) => txn(req, res, async (client) => {
    const b = req.body || {};
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Draft') throw err(400, 'แก้ไขได้เฉพาะใบที่เป็นร่าง');
    if (!b.warehouse_id || !b.doc_date) throw err(400, 'กรุณาระบุคลังและวันที่');
    await client.query(`UPDATE im_landed_cost SET doc_date = $1, warehouse_id = $2, branch_id = COALESCE($3, branch_id), description = $4, method = $5, updated_by = $6, updated_at = NOW() WHERE id = $7`,
        [`${b.doc_date}`.slice(0, 10), b.warehouse_id, b.branch_id || null, `${b.description ?? ''}`.trim() || null, METHODS.includes(b.method) ? b.method : 'VALUE', req.headers.username || null, h.id]);
    await writeBody(client, h.id, b, b.warehouse_id);
    return h.id;
});

const submitDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Draft') throw err(400, 'ส่งขออนุมัติได้เฉพาะใบที่เป็นร่าง');
    await planDoc(client, h);
    const user = req.headers.username || null;
    const q = await DA.buildQueue(client, { kind: KIND, recordId: h.id, menuId: req.body?.menu_id, docCode: h.doc_code });
    const st = q.count === 0 ? 'Approved' : 'Submitted';
    await client.query(`UPDATE im_landed_cost SET status = $1::varchar, approval_mode = $2, submitted_at = NOW(), submitted_by = $3::varchar,
                               approved_at = CASE WHEN $1::varchar = 'Approved' THEN NOW() END, approved_by = CASE WHEN $1::varchar = 'Approved' THEN $3::varchar END,
                               updated_by = $3, updated_at = NOW() WHERE id = $4`, [st, q.mode, user, h.id]);
    return h.id;
});

const approveDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Submitted') throw err(400, 'อนุมัติได้เฉพาะใบที่รออนุมัติ');
    const done = await DA.approveStep(client, { kind: KIND, recordId: h.id, userId: Number(req.headers.userid) || null, mode: h.approval_mode, remarks: req.body?.remarks });
    if (done) await client.query(`UPDATE im_landed_cost SET status = 'Approved', approved_at = NOW(), approved_by = $1, updated_by = $1, updated_at = NOW() WHERE id = $2`, [req.headers.username || null, h.id]);
    return h.id;
});

const rejectDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Submitted') throw err(400, 'ไม่อนุมัติได้เฉพาะใบที่รออนุมัติ');
    await DA.rejectStep(client, { kind: KIND, recordId: h.id, userId: Number(req.headers.userid) || null, remarks: req.body?.remarks });
    await client.query(`UPDATE im_landed_cost SET status = 'Draft', updated_by = $1, updated_at = NOW() WHERE id = $2`, [req.headers.username || null, h.id]);
    return h.id;
});

const fetchMyPending = async (req, res) => {
    const userId = Number(req.headers.userid);
    if (!userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    try {
        await ensureLandedSchema(req.dbPool);
        await DA.ensureDocApprovalSchema(req.dbPool);
        const r = await req.dbPool.query(`
            SELECT h.id, h.doc_no, h.doc_date, w.warehouse_name_th, h.description, h.submitted_by,
                   (SELECT COALESCE(SUM(c.amount), 0) FROM im_landed_cost_charge c WHERE c.header_id = h.id) AS total_amount
              FROM im_landed_cost h LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
             WHERE h.status = 'Submitted' AND ${DA.myTurnSql('h', '$1', '$2')}
             ORDER BY h.submitted_at DESC NULLS LAST, h.id DESC`, [KIND, userId]);
        res.json(r.rows);
    } catch (e) { console.error('landed my_pending:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── ตัวอย่าง / โพสต์ ────────────────────────────────────────────────────────
const previewJournal = async (req, res) => {
    try {
        await ensureLandedSchema(req.dbPool);
        const h = (await req.dbPool.query(`SELECT * FROM im_landed_cost WHERE id = $1`, [req.params.id])).rows[0];
        if (!h) return res.status(404).json({ message: 'ไม่พบใบปันต้นทุนแฝง' });
        h.doc_date = ymd(h.doc_date);
        const t = h.im_transaction_id ? (await req.dbPool.query(`SELECT gl_entry_id, void_gl_entry_id FROM im_transaction WHERE id = $1`, [h.im_transaction_id])).rows[0] : null;
        const glLines = async (gid) => gid ? (await req.dbPool.query(`SELECT account_id, description, debit_lc, credit_lc FROM gl_entry_detail WHERE header_id = $1 ORDER BY line_no`, [gid])).rows : [];
        if (t?.gl_entry_id) {
            return res.json({ posted: true, journal: await CA.journalJson(req.dbPool, await glLines(t.gl_entry_id)),
                void_journal: t.void_gl_entry_id ? await CA.journalJson(req.dbPool, await glLines(t.void_gl_entry_id)) : null });
        }
        const plan = await planDoc(req.dbPool, h);
        const { lines } = await buildJournal(req.dbPool, h, plan);
        res.json({ posted: false, journal: await CA.journalJson(req.dbPool, lines),
            plan: plan.plans.map((p) => ({ line_id: p.line.id, allocated: p.allocated, ratio: r4(p.ratio), to_stock: p.toStock, to_cogs: p.toCogs })) });
    } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

const postDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Approved') throw err(400, 'โพสต์ได้เฉพาะใบที่อนุมัติแล้ว');
    await postInternal(client, h, req.headers.username || null);
    return h.id;
});

// โพสต์ (ใช้ทั้งปุ่มโพสต์ และผลต่างราคาอัตโนมัติ) — h.doc_date เป็น 'YYYY-MM-DD'
const postInternal = async (client, h, user) => {
    const periodId = await CA.openPeriodFor(client, h.doc_date);
    const plan = await planDoc(client, h, { lock: true });
    const { setup, lines: glLines } = await buildJournal(client, h, plan);
    const toStockTotal = r2(plan.plans.reduce((s, p) => s + p.toStock, 0));
    const imId = (await client.query(`
        INSERT INTO im_transaction (doc_id, doc_no, doc_code, doc_date, period_id, warehouse_id, description, status, total_qty, total_value_lc, branch_id, created_by, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'Posted',0,$8,$9,$10,$10) RETURNING id`,
        [h.doc_id, h.doc_no, h.doc_code, h.doc_date, periodId, h.warehouse_id, h.description || 'ปันต้นทุนแฝง', toStockTotal, h.branch_id || null, user])).rows[0].id;
    let n = 1;
    for (const p of plan.plans) {
        if (p.state && p.costs && Math.abs(p.toStock) >= 0.005) {
            await CA.applyCosts(client, { headerId: h.id, lineId: p.line.id, phase: 'POST', state: p.state, costs: p.costs, warehouseId: h.warehouse_id, userName: user, logTable: 'im_landed_cost_log' });
            await client.query(`
                INSERT INTO im_transaction_detail (header_id, line_no, item_id, item_code, item_name, system_qty, counted_qty, qty, unit_cost, total_value_lc,
                                                   balance_qty_before, balance_avg_cost_before, description, gl_mode)
                VALUES ($1,$2,$3,$4,$5,$6,$6,0,$7,$8,$6,$9,$10,'PERPETUAL')`,
                [imId, n++, p.line.item_id, p.line.item_code, p.line.item_name_th, p.state.qty, r4((p.state.value + p.toStock) / p.state.qty), p.toStock, p.state.avg, `ต้นทุนแฝงของ ${p.line.im_transaction_id}`]);
        }
        await client.query(`UPDATE im_landed_cost_line SET allocated = $1, onhand_ratio = $2, to_stock = $3, to_cogs = $4, cogs_account_id = $5 WHERE id = $6`,
            [p.allocated, r4(p.ratio), p.toStock, p.toCogs, p.cogsAccountId || null, p.line.id]);
    }
    const gid = await CA.insertGl(client, { setup, h, lines: glLines, docDate: h.doc_date, periodId, imId, description: `ปันต้นทุนแฝง ${h.doc_no}${h.description ? ` ${h.description}` : ''}`, keptNo: h.kept_gl_doc_no });
    await client.query(`UPDATE im_transaction SET gl_entry_id = $1 WHERE id = $2`, [gid, imId]);
    await client.query(`UPDATE im_landed_cost SET status = 'Posted', im_transaction_id = $1, kept_gl_doc_no = NULL, posted_at = NOW(), posted_by = $2, updated_by = $2, updated_at = NOW() WHERE id = $3`, [imId, user, h.id]);
};

// ── ถอย / ยกเลิก / ลบ ───────────────────────────────────────────────────────
const reasonAction = (kind, label, work) => async (req, res) => {
    const reason = reasonOf(req);
    if (!reason) return sendErr(res, 400, `กรุณาระบุเหตุผล${label}`);
    const client = await req.dbPool.connect();
    try {
        await ensureLandedSchema(client);
        await DA.ensureDocApprovalSchema(client);
        await client.query('BEGIN');
        const h = await lockHeader(client, req.params.id);
        const b = (await computeBlocks(client, h))[kind];
        if (b) { await client.query('ROLLBACK'); return sendErr(res, 400, b.message, { code: b.code, ref: b.ref }); }
        const user = req.headers.username || null;
        const to = await work(client, h, { reason, user });
        await logReverse(client, { sysModule: '31', tableName: 'im_landed_cost', recordId: Number(h.id), docNo: h.doc_no, fromStatus: h.status, toStatus: to, reason, userId: userIdOf(req) });
        await client.query('COMMIT');
        if (to === 'Deleted') return res.json({ message: 'Deleted' });
        res.json(await fullDoc(req.dbPool, h.id));
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error(`landed ${kind}:`, e);
        sendErr(res, httpStatus(e), e.message);
    } finally { client.release(); }
};

const undoPost = async (client, h, user) => {
    const logs = (await client.query(`SELECT * FROM im_landed_cost_log WHERE header_id = $1 AND phase = 'POST' ORDER BY id DESC`, [h.id])).rows;
    const touched = new Map();
    for (const g of logs) {
        if (g.target === 'LAYER') {
            const l = (await client.query(`UPDATE im_stock_layer SET unit_cost = $1 WHERE id = $2 RETURNING item_id, location_id, lot_no`, [g.old_cost, g.target_id])).rows[0];
            if (l) touched.set(`${l.item_id}|${l.location_id ?? ''}|${l.lot_no ?? ''}`, l);
        } else {
            await client.query(`UPDATE im_stock_balance SET avg_unit_cost = $1, updated_at = NOW(), updated_by = $3 WHERE id = $2`, [g.old_cost, g.target_id, user]);
        }
    }
    for (const t of touched.values()) await im().recomputeBalanceFromLayers(client, { itemId: t.item_id, warehouseId: h.warehouse_id, locationId: t.location_id, lotNo: t.lot_no, updatedBy: user });
    await client.query(`DELETE FROM im_landed_cost_log WHERE header_id = $1`, [h.id]);
    let kept = null;
    if (h.im_transaction_id) {
        const t = (await client.query(`SELECT gl_entry_id FROM im_transaction WHERE id = $1`, [h.im_transaction_id])).rows[0];
        if (t?.gl_entry_id) {
            kept = (await client.query(`SELECT doc_no FROM gl_entry_header WHERE id = $1`, [t.gl_entry_id])).rows[0]?.doc_no || null;
            await client.query(`UPDATE im_transaction SET gl_entry_id = NULL WHERE id = $1`, [h.im_transaction_id]);
            await client.query(`DELETE FROM gl_entry_header WHERE id = $1`, [t.gl_entry_id]);
        }
        await client.query(`DELETE FROM im_transaction WHERE id = $1`, [h.im_transaction_id]);
    }
    await client.query(`UPDATE im_landed_cost_line SET allocated = NULL, onhand_ratio = NULL, to_stock = NULL, to_cogs = NULL, cogs_account_id = NULL WHERE header_id = $1`, [h.id]);
    return kept;
};

const reverseDoc = reasonAction('reverse_block', 'การถอยเอกสาร', async (client, h, { user }) => {
    const kept = h.status === 'Posted' ? await undoPost(client, h, user) : null;
    await DA.skipPending(client, KIND, h.id);
    await client.query(`UPDATE im_landed_cost SET status = 'Draft', im_transaction_id = NULL, kept_gl_doc_no = COALESCE($1, kept_gl_doc_no), submitted_at = NULL, submitted_by = NULL,
                               approved_at = NULL, approved_by = NULL, posted_at = NULL, posted_by = NULL, updated_by = $2, updated_at = NOW() WHERE id = $3`, [kept, user, h.id]);
    return 'Draft';
});

// Posted → Void: ดึงส่วนที่เข้าสต็อกออกจากยอดคงเหลือปัจจุบัน (ตามสัดส่วนมูลค่า) ณ วันนี้ + กลับรายการบัญชีทั้งใบ
const voidDoc = reasonAction('void_block', 'การยกเลิก', async (client, h, { reason, user }) => {
    await voidInternal(client, h, reason, user);
    return 'Void';
});

const voidInternal = async (client, h, reason, user) => {
    const voidDate = todayYmd();
    const periodId = await CA.openPeriodFor(client, voidDate);
    const lines = (await client.query(`SELECT l.*, i.item_code, i.costing_method FROM im_landed_cost_line l JOIN im_item i ON i.id = l.item_id WHERE l.header_id = $1 ORDER BY l.line_no`, [h.id])).rows;
    for (const l of lines) {
        const amt = Number(l.to_stock) || 0;
        if (Math.abs(amt) < 0.005) continue;
        const state = await CA.costState(client, l.item_id, h.warehouse_id, { lock: true });
        if (state.qty <= 0.0000005 || state.value - amt < -0.005) throw err(400, `${l.item_code}: ยอดคงเหลือปัจจุบันไม่พอให้ดึงต้นทุนแฝงออก (ขาย/เบิกไปแล้ว) ยกเลิกไม่ได้ ให้ทำใบปรับมูลค่าแทน`);
        const costs = state.rows.map((r) => r4(state.value > 0 ? r.cost * (1 - amt / state.value) : r.cost));
        await CA.applyCosts(client, { headerId: h.id, lineId: l.id, phase: 'VOID', state, costs, warehouseId: h.warehouse_id, userName: user, logTable: 'im_landed_cost_log' });
    }
    const t = (await client.query(`SELECT * FROM im_transaction WHERE id = $1 FOR UPDATE`, [h.im_transaction_id])).rows[0];
    let revId = null;
    if (t?.gl_entry_id) {
        const orig = (await client.query(`SELECT * FROM gl_entry_header WHERE id = $1`, [t.gl_entry_id])).rows[0];
        const rev = (await client.query(`SELECT account_id, description, debit_lc, credit_lc FROM gl_entry_detail WHERE header_id = $1 ORDER BY line_no`, [t.gl_entry_id])).rows
            .map((x) => ({ account_id: x.account_id, description: `[ยกเลิก] ${x.description || ''}`, debit_lc: Number(x.credit_lc), credit_lc: Number(x.debit_lc) }));
        revId = await CA.insertGl(client, { setup: { gl_doc_id: orig.doc_id }, h, lines: rev, docDate: voidDate, periodId, imId: t.id, description: `[ยกเลิก ${h.doc_no}] ${reason}` });
    }
    await client.query(`UPDATE im_transaction SET status = 'Void', void_reason = $1, voided_by = $2, voided_at = NOW(), void_date = $3, void_gl_entry_id = $4, updated_by = $2, updated_at = NOW() WHERE id = $5`,
        [reason, user, voidDate, revId, h.im_transaction_id]);
    await client.query(`UPDATE im_landed_cost SET status = 'Void', void_reason = $1, voided_by = $2, voided_at = NOW(), void_date = $3, updated_by = $2, updated_at = NOW() WHERE id = $4`, [reason, user, voidDate, h.id]);
};

const deleteDoc = reasonAction('delete_block', 'การลบ', async (client, h, { user }) => {
    await client.query(`UPDATE im_landed_cost SET status = 'Deleted', updated_by = $1, updated_at = NOW() WHERE id = $2`, [user, h.id]);
    return 'Deleted';
});

// ── ต้นทุน B3: ผลต่างราคาใบแจ้งหนี้อัตโนมัติ ─────────────────────────────────
// เรียกจาก postBillingForGrn ('12' Post AP/GL) หลังสร้างใบแจ้งหนี้ — คืนเลขที่ใบปันที่สร้าง (null = ไม่มีผลต่าง/ปิดการตั้งค่า)
const autoPriceDiff = async (client, { imId, apId, userName }) => {
    // อ่านแบบไม่ทำให้ transaction ล้ม: ตาราง/คอลัมน์อาจยังไม่ถูกสร้าง (ยังไม่เคยเปิดหน้าโหมดบัญชีสินค้าคงคลัง)
    const hasTable = (await client.query(`SELECT to_regclass('public.im_accounting_setting') IS NOT NULL AS ok`)).rows[0].ok;
    if (!hasTable) return null;
    const on = (await client.query(`SELECT to_jsonb(s)->>'price_diff_to_stock' AS v FROM im_accounting_setting s ORDER BY s.id LIMIT 1`)).rows[0]?.v === 'true';
    if (!on) return null;
    await ensureLandedSchema(client);
    const t = (await client.query(`SELECT t.*, md.doc_code AS d_doc_code FROM im_transaction t JOIN sa_module_document md ON md.id = t.doc_id WHERE t.id = $1`, [imId])).rows[0];
    const ap = (await client.query(`SELECT doc_no, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, branch_id FROM ap_transaction WHERE id = $1`, [apId])).rows[0];
    const imLines = (await client.query(`
        SELECT dt.id, dt.item_id, ABS(dt.qty) AS qty, dt.unit_cost, dt.gl_mode, COALESCE(dt.is_non_stock, FALSE) AS ns, i.item_code, i.costing_method
          FROM im_transaction_detail dt JOIN im_item i ON i.id = dt.item_id WHERE dt.header_id = $1 ORDER BY dt.line_no`, [imId])).rows;
    const apLines = (await client.query(`SELECT id, subtotal_lc FROM ap_transaction_detail WHERE header_id = $1 ORDER BY line_no`, [apId])).rows;
    const diffs = [];
    for (let i = 0; i < imLines.length && i < apLines.length; i++) {
        const l = imLines[i];
        if (l.ns || l.gl_mode === 'PERIODIC' || l.costing_method === 'STANDARD') continue;
        const stockValue = r2(Number(l.qty) * Number(l.unit_cost));
        const diff = r2(Number(apLines[i].subtotal_lc) - stockValue);
        if (Math.abs(diff) >= 0.005) diffs.push({ l, apDetailId: apLines[i].id, diff, stockValue });
    }
    if (!diffs.length) return null;
    const varAcc = Number((await client.query(`SELECT variance_account_id FROM im_gl_account_setup WHERE doc_code = $1`, [t.doc_code || t.d_doc_code])).rows[0]?.variance_account_id) || null;
    if (!varAcc) throw err(400, `ยังไม่ได้ตั้งบัญชีผลต่างต้นทุนของประเภทเอกสาร ${t.doc_code || t.d_doc_code}`);
    const doc = (await client.query(`SELECT id, doc_code FROM sa_module_document WHERE sys_module = '31' AND sys_doc_type = $1 AND is_active = true ORDER BY id LIMIT 1`, [SYS_DOC_TYPE])).rows[0];
    if (!doc) throw err(400, 'เปิดใช้ "ผลต่างราคาใบแจ้งหนี้เข้าต้นทุนสินค้า" แล้ว แต่ยังไม่มีประเภทเอกสารปันต้นทุนแฝง (ระบบ 76) — สร้างที่หน้าประเภทเอกสาร หรือปิดการตั้งค่าที่หน้าโหมดบัญชีสินค้าคงคลัง');
    const docDate = ap.doc_date;
    // ตั้งหนี้ใหม่หลังถอย: ใช้ใบเดิม (เลขที่เดิม) ที่ถูกถอยไว้
    const old = (await client.query(`SELECT id, doc_no FROM im_landed_cost WHERE source = 'PRICE_DIFF' AND source_im_id = $1 AND status = 'Deleted' ORDER BY id DESC LIMIT 1 FOR UPDATE`, [imId])).rows[0];
    if (old) {
        await client.query(`DELETE FROM im_landed_cost_charge WHERE header_id = $1`, [old.id]);
        await client.query(`DELETE FROM im_landed_cost_line WHERE header_id = $1`, [old.id]);
        await client.query(`UPDATE im_landed_cost SET doc_date = $1, source_ap_id = $2, description = $3, status = 'Approved', approved_at = NOW(), approved_by = $4, updated_by = $4, updated_at = NOW() WHERE id = $5`,
            [docDate, apId, `ผลต่างราคาใบแจ้งหนี้ ${ap.doc_no} / ใบรับ ${t.doc_no}`, userName, old.id]);
    }
    const docNo = old ? old.doc_no : await im().generateDocNo(client, doc.id, docDate, t.branch_id || ap.branch_id || null);
    if (!docNo) throw err(400, 'ออกเลขที่ใบปันต้นทุนแฝงอัตโนมัติไม่ได้ ตรวจการตั้งเลขที่ของประเภทเอกสาร');
    const id = old ? old.id : (await client.query(`
        INSERT INTO im_landed_cost (doc_id, doc_code, doc_no, doc_date, warehouse_id, branch_id, description, method, status, source, source_ap_id, source_im_id,
                                    submitted_at, submitted_by, approved_at, approved_by, created_by, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'MANUAL','Approved','PRICE_DIFF',$8,$9,NOW(),$10,NOW(),$10,$10,$10) RETURNING id`,
        [doc.id, doc.doc_code, docNo, docDate, t.warehouse_id, t.branch_id || ap.branch_id || null,
            `ผลต่างราคาใบแจ้งหนี้ ${ap.doc_no} / ใบรับ ${t.doc_no}`, apId, imId, userName])).rows[0].id;
    let n = 1;
    for (const d of diffs) {
        await client.query(`INSERT INTO im_landed_cost_charge (header_id, line_no, ap_transaction_id, ap_detail_id, account_id, description, amount) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [id, n, apId, d.apDetailId, varAcc, `ผลต่างราคา ${d.l.item_code}`, d.diff]);
        await client.query(`INSERT INTO im_landed_cost_line (header_id, line_no, im_transaction_id, im_detail_id, item_id, manual_amount, qty, value_lc) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [id, n++, imId, d.l.id, d.l.item_id, d.diff, d.l.qty, d.stockValue]);
    }
    const h = await lockHeader(client, id);
    await postInternal(client, h, userName);
    return docNo;
};

// ถอยการตั้งหนี้ของใบรับ: คืนต้นทุนตรงตัว (ไม่มีการเคลื่อนไหวหลังโพสต์) แล้วเก็บใบปันเป็น "ลบแล้ว"
const undoPriceDiff = async (client, apId, userName) => {
    if (!apId) return;
    const ok = (await client.query(`SELECT to_regclass('public.im_landed_cost') IS NOT NULL AS ok`)).rows[0].ok;
    if (!ok) return;
    await ensureLandedSchema(client);
    const docs = (await client.query(`SELECT id FROM im_landed_cost WHERE source = 'PRICE_DIFF' AND source_ap_id = $1 AND status = 'Posted' FOR UPDATE`, [apId])).rows;
    for (const x of docs) {
        const h = await lockHeader(client, x.id);
        const later = await laterMovements(client, h);
        if (later) throw err(400, `ใบปันผลต่างราคา ${h.doc_no}: มีการเคลื่อนไหวของสินค้าหลังโพสต์ (${later}) คืนต้นทุนตรงตัวไม่ได้ — ใช้ยกเลิกเอกสารรับสินค้าแทนการถอย`);
        const kept = await undoPost(client, h, userName);
        // เก็บเลขที่ใบปัน + เลขที่ GL ไว้ใช้ซ้ำเมื่อตั้งหนี้ใบรับนี้ใหม่ (autoPriceDiff)
        await client.query(`UPDATE im_landed_cost SET status = 'Deleted', im_transaction_id = NULL, kept_gl_doc_no = COALESCE($3, kept_gl_doc_no), updated_by = $1, updated_at = NOW() WHERE id = $2`, [userName, h.id, kept]);
        await logReverse(client, { sysModule: '31', tableName: 'im_landed_cost', recordId: Number(h.id), docNo: h.doc_no, fromStatus: 'Posted', toStatus: 'Deleted', reason: 'ถอยการตั้งหนี้ของใบรับสินค้า', userId: null });
    }
};

// ยกเลิกใบรับ/ใบแจ้งหนี้: ยกเลิกใบปันผลต่างราคา ณ วันนี้
const voidPriceDiff = async (client, apId, reason, userName) => {
    if (!apId) return;
    const ok = (await client.query(`SELECT to_regclass('public.im_landed_cost') IS NOT NULL AS ok`)).rows[0].ok;
    if (!ok) return;
    await ensureLandedSchema(client);
    const docs = (await client.query(`SELECT id FROM im_landed_cost WHERE source = 'PRICE_DIFF' AND source_ap_id = $1 AND status = 'Posted' FOR UPDATE`, [apId])).rows;
    for (const x of docs) {
        const h = await lockHeader(client, x.id);
        await voidInternal(client, h, reason, userName);
        await logReverse(client, { sysModule: '31', tableName: 'im_landed_cost', recordId: Number(h.id), docNo: h.doc_no, fromStatus: 'Posted', toStatus: 'Void', reason, userId: null });
    }
};

module.exports = {
    autoPriceDiff, undoPriceDiff, voidPriceDiff,
    SYS_DOC_TYPE, KIND, ensureLandedSchema,
    fetchApCharges, fetchReceipts, fetchReceiptLines, fetchDocs, fetchDoc, fetchMyPending, createDoc, updateDoc, submitDoc, approveDoc, rejectDoc,
    previewJournal, postDoc, reverseDoc, voidDoc, deleteDoc,
};
