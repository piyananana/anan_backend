// controllers/im/imNrvController.js — ใบทบทวนค่าเผื่อสินค้าลดมูลค่า (ต้นทุน B4, user 2026-12-22 "ทำตามที่แนะนำ" ข้อ 5)
//
// มาตรฐานการบัญชี (TAS 2): สินค้าคงเหลือแสดงด้วยราคาทุนหรือมูลค่าสุทธิที่จะได้รับ (NRV) แล้วแต่ราคาใดต่ำกว่า
// ทบทวนตอนสิ้นงวด: ระบบเสนอค่าเผื่อต่อสินค้า × คลัง ผู้ใช้แก้/ยืนยัน → ลงบัญชีเฉพาะส่วนเปลี่ยนแปลงของค่าเผื่อ
//   ไม่เปลี่ยนต้นทุนต่อหน่วยของสินค้า (ค่าเผื่อเป็นบัญชีปรับมูลค่าแยก) จึงไม่มีเอกสาร IM และไม่กระทบรายงานสต็อก
//
// ข้อเสนอต่อสินค้า (ยอด ณ วันที่เอกสาร จาก IM_STOCK_MOVES ของคลังนั้น):
//   ราคาขาย/หน่วยหลัก = ราคาขายสุทธิเฉลี่ยจาก v_sales_line ย้อนหลัง price_months เดือน (ไม่รวมของแถม)
//                       ไม่มีขาย → ราคาต่ำสุดในรายการราคาขายที่ใช้อยู่ (หน่วยหลัก จำนวนขั้นต่ำ 0) → ไม่ทราบราคา
//   NRV/หน่วย = ราคาขาย × (1 − sell_cost_pct%) · ส่วนต่ำกว่าทุน = max(0, มูลค่าทุน − จำนวน × NRV/หน่วย)
//   อายุสินค้า = วันที่เอกสาร − วันที่รับเข้าล่าสุด (ไม่นับรับโอนจากคลังอื่น) ≥ age2_days → age2_pct, ≥ age1_days → age1_pct
//   ข้อเสนอ = min(มูลค่าทุน, max(ส่วนต่ำกว่าทุน, มูลค่าทุน × % ตามอายุ))
//
// ค่าเผื่อเดิม = บรรทัดของใบที่ Posted ล่าสุดของคลังเดียวกัน · ส่วนเปลี่ยนแปลง = ค่าเผื่อใหม่ − เดิม
//   (สินค้าที่มีค่าเผื่อเดิมแต่ไม่อยู่ในใบใหม่ = กลับรายการเป็น 0 — ระบบเพิ่มบรรทัดให้ตอนโพสต์)
//   เพิ่ม: Dr บัญชีขาดทุนจากการลดมูลค่า ("บัญชีผลต่าง" ของประเภทเอกสาร) / Cr บัญชีค่าเผื่อ (หน้าโหมดบัญชีสินค้าคงคลัง)
//   ลด: กลับด้าน
// โพสต์ได้เฉพาะวันที่ ≥ ใบที่ Posted ล่าสุดของคลังนั้น · ถอย/ยกเลิกได้เฉพาะใบล่าสุดของคลัง
// สถานะ Draft → Submitted → Approved → Posted / Void / Deleted (utils/docApproval.js kind IM_NRV)
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const DA = require('../../utils/docApproval');
const { makeEnsureOnce } = require('../../utils/schemaOnce');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { reasonOf, userIdOf, sendErr, blk } = require('../../utils/docAction');
const { imClosedPeriodName, imClosedMessage } = require('../../utils/imClosingLock');
const { today: todayYmd, ymd } = require('../../utils/dateUtil');
const { fetchSetupByDocCode } = require('./imGlAccountSetupController');
const { IM_STOCK_MOVES, ensureOpeningTables } = require('../../utils/imReportFilter');
const { ensureSalesLineView } = require('../../utils/salesLine');
const CA = require('./imCostAdjController');
const { getBaseCurrency } = require('../../utils/baseCurrency');

const KIND = 'IM_NRV';
const SYS_DOC_TYPE = '77';
const im = () => require('./imTransactionController');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const err = (status, message) => Object.assign(new Error(message), { status });
const num = (v, d) => (v == null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));

const ensureNrvSchema = makeEnsureOnce([['im_nrv_line', 'last_sale_date'], ['im_nrv', 'kept_gl_doc_no']], async (db) => {
    await im().ensureImTransactionTable(db);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_nrv (
            id               SERIAL PRIMARY KEY,
            doc_id           INTEGER NOT NULL REFERENCES sa_module_document(id),
            doc_code         VARCHAR(20),
            doc_no           VARCHAR(30) NOT NULL,
            doc_date         DATE NOT NULL,
            warehouse_id     INTEGER NOT NULL REFERENCES im_warehouse(id),
            branch_id        INTEGER,
            description      TEXT,
            sell_cost_pct    NUMERIC(9,2) NOT NULL DEFAULT 5,
            price_months     INTEGER NOT NULL DEFAULT 6,
            age1_days        INTEGER NOT NULL DEFAULT 180,
            age1_pct         NUMERIC(9,2) NOT NULL DEFAULT 50,
            age2_days        INTEGER NOT NULL DEFAULT 365,
            age2_pct         NUMERIC(9,2) NOT NULL DEFAULT 100,
            status           VARCHAR(20) NOT NULL DEFAULT 'Draft',
            approval_mode    VARCHAR(10) DEFAULT 'ALL',
            submitted_at     TIMESTAMPTZ, submitted_by VARCHAR(100),
            approved_at      TIMESTAMPTZ, approved_by VARCHAR(100),
            posted_at        TIMESTAMPTZ, posted_by VARCHAR(100),
            gl_entry_id      INTEGER, void_gl_entry_id INTEGER,
            kept_gl_doc_no   VARCHAR(50),
            void_reason      TEXT, voided_by VARCHAR(100), voided_at TIMESTAMPTZ, void_date DATE,
            created_by       VARCHAR(100), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_by       VARCHAR(100), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_im_nrv_doc_no ON im_nrv (doc_id, doc_no)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_im_nrv_wh ON im_nrv (warehouse_id, status, doc_date)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_nrv_line (
            id                SERIAL PRIMARY KEY,
            header_id         INTEGER NOT NULL REFERENCES im_nrv(id) ON DELETE CASCADE,
            line_no           INTEGER NOT NULL,
            item_id           INTEGER NOT NULL REFERENCES im_item(id),
            qty               NUMERIC(20,6) NOT NULL DEFAULT 0,
            cost_value        NUMERIC(18,2) NOT NULL DEFAULT 0,
            sell_price        NUMERIC(18,4),
            price_source      VARCHAR(12),
            nrv_unit          NUMERIC(18,4),
            shortfall         NUMERIC(18,2),
            last_receipt_date DATE,
            last_sale_date    DATE,
            age_days          INTEGER,
            age_pct           NUMERIC(9,2),
            proposed          NUMERIC(18,2) NOT NULL DEFAULT 0,
            allowance         NUMERIC(18,2) NOT NULL DEFAULT 0,
            prev_allowance    NUMERIC(18,2),
            change            NUMERIC(18,2),
            reason            TEXT)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_im_nrv_line_header ON im_nrv_line(header_id)`);
    // บัญชีค่าเผื่อสินค้าลดมูลค่า (บัญชีปรับมูลค่าสินค้าคงเหลือ ฝั่งสินทรัพย์) — ตั้งที่หน้าโหมดบัญชีสินค้าคงคลัง
    await db.query(`ALTER TABLE im_accounting_setting ADD COLUMN IF NOT EXISTS nrv_allowance_account_id INTEGER`).catch(() => {});
});

// ── ค่าเผื่อเดิมของคลัง (ใบที่ Posted ล่าสุด) ─────────────────────────────
const lastPosted = async (db, warehouseId, exceptId = null) => (await db.query(`
    SELECT id, doc_no, to_char(doc_date, 'YYYY-MM-DD') AS doc_date FROM im_nrv
     WHERE warehouse_id = $1 AND status = 'Posted' AND id IS DISTINCT FROM $2
     ORDER BY doc_date DESC, posted_at DESC, id DESC LIMIT 1`, [warehouseId, exceptId])).rows[0] || null;
const prevAllowances = async (db, warehouseId, exceptId = null) => {
    const p = await lastPosted(db, warehouseId, exceptId);
    const m = new Map();
    if (p) for (const r of (await db.query(`SELECT item_id, allowance FROM im_nrv_line WHERE header_id = $1`, [p.id])).rows) m.set(Number(r.item_id), r2(r.allowance));
    return { prev: p, map: m };
};

// ── ข้อเสนอ ──────────────────────────────────────────────────────────────
const params = (b) => ({
    sell_cost_pct: Math.max(0, Math.min(100, num(b.sell_cost_pct, 5))),
    price_months: Math.max(1, Math.min(60, Math.round(num(b.price_months, 6)))),
    age1_days: Math.max(0, Math.round(num(b.age1_days, 180))),
    age1_pct: Math.max(0, Math.min(100, num(b.age1_pct, 50))),
    age2_days: Math.max(0, Math.round(num(b.age2_days, 365))),
    age2_pct: Math.max(0, Math.min(100, num(b.age2_pct, 100))),
});

const proposeLines = async (db, { warehouseId, asOf, p, exceptId = null }) => {
    await ensureOpeningTables(db);
    await ensureSalesLineView(db);
    const stock = (await db.query(`
        SELECT m.item_id, SUM(m.qty) AS qty, SUM(m.value) AS value,
               MAX(m.eff_date) FILTER (WHERE m.qty > 0 AND m.source <> 'TRF_IN') AS last_in,
               MAX(m.eff_date) FILTER (WHERE m.qty < 0) AS last_out
          FROM ${IM_STOCK_MOVES('$1')} m
         WHERE m.warehouse_id = $2
         GROUP BY m.item_id`, [asOf, warehouseId])).rows;
    const { map: prevMap } = await prevAllowances(db, warehouseId, exceptId);
    const ids = [...new Set([...stock.filter((s) => Number(s.qty) > 0.0000005).map((s) => Number(s.item_id)), ...prevMap.keys()])];
    if (!ids.length) return [];
    const sales = new Map((await db.query(`
        SELECT item_id, SUM(net_lc) AS net, SUM(qty_base) AS q, MAX(doc_date) FILTER (WHERE qty_base > 0) AS last_sale
          FROM v_sales_line
         WHERE item_id = ANY($1::int[]) AND NOT COALESCE(is_free, FALSE) AND doc_date <= $2::date
           AND doc_date > ($2::date - make_interval(months => $3))
         GROUP BY item_id`, [ids, asOf, p.price_months])).rows.map((r) => [Number(r.item_id), r]));
    const lastSaleAll = new Map((await db.query(`
        SELECT item_id, MAX(doc_date) AS d FROM v_sales_line WHERE item_id = ANY($1::int[]) AND qty_base > 0 AND doc_date <= $2::date GROUP BY item_id`,
        [ids, asOf])).rows.map((r) => [Number(r.item_id), r.d]));
    const baseCur = (await getBaseCurrency(db)).id;
    const listPrice = new Map((await db.query(`
        SELECT d.item_id, MIN(d.unit_price_fc) AS price
          FROM im_price_list_detail d JOIN im_price_list l ON l.id = d.price_list_id AND l.is_active AND COALESCE(l.list_type, 'SALES') = 'SALES'
          JOIN im_item i ON i.id = d.item_id
         WHERE d.item_id = ANY($1::int[]) AND COALESCE(d.min_qty, 0) = 0 AND d.unit_price_fc > 0
           AND (d.uom_id IS NULL OR d.uom_id = i.base_uom_id)
           AND (d.effective_from IS NULL OR d.effective_from <= $2::date) AND (d.effective_to IS NULL OR d.effective_to >= $2::date)
           AND (l.currency_id IS NULL OR l.currency_id = $3)
         GROUP BY d.item_id`, [ids, asOf, baseCur])).rows.map((r) => [Number(r.item_id), Number(r.price)]));
    const items = new Map((await db.query(`
        SELECT i.id, i.item_code, i.item_name_th, i.item_name_en, i.costing_method, u.uom_code, u.uom_name_th, u.uom_name_en
          FROM im_item i LEFT JOIN im_uom u ON u.id = i.base_uom_id WHERE i.id = ANY($1::int[])`, [ids])).rows.map((r) => [Number(r.id), r]));
    const stockBy = new Map(stock.map((s) => [Number(s.item_id), s]));
    const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
    const out = [];
    for (const id of ids) {
        const s = stockBy.get(id) || {};
        const it = items.get(id) || {};
        const qty = Math.max(0, Number(s.qty) || 0);
        const value = qty > 0 ? Math.max(0, r2(s.value)) : 0;
        const sl = sales.get(id);
        let price = null, src = null;
        if (sl && Number(sl.q) > 0 && Number(sl.net) > 0) { price = r4(Number(sl.net) / Number(sl.q)); src = 'SALES'; }
        else if (listPrice.get(id) > 0) { price = r4(listPrice.get(id)); src = 'PRICE_LIST'; }
        const nrvUnit = price == null ? null : r4(price * (1 - p.sell_cost_pct / 100));
        const shortfall = nrvUnit == null ? null : r2(Math.max(0, value - qty * nrvUnit));
        const lastIn = s.last_in ? ymd(s.last_in) : null;
        const age = lastIn ? Math.max(0, Math.round((asOfMs - Date.parse(`${lastIn}T00:00:00Z`)) / 86400000)) : null;
        const agePct = age == null ? 0 : (p.age2_days > 0 && age >= p.age2_days ? p.age2_pct : p.age1_days > 0 && age >= p.age1_days ? p.age1_pct : 0);
        const proposed = r2(Math.min(value, Math.max(shortfall || 0, value * agePct / 100)));
        out.push({
            item_id: id, item_code: it.item_code, item_name_th: it.item_name_th, item_name_en: it.item_name_en, costing_method: it.costing_method, uom_code: it.uom_code, uom_name_th: it.uom_name_th, uom_name_en: it.uom_name_en,
            qty: r4(qty), cost_value: value, unit_cost: qty > 0 ? r4(value / qty) : 0, sell_price: price, price_source: src, nrv_unit: nrvUnit, shortfall,
            last_receipt_date: lastIn, last_sale_date: lastSaleAll.get(id) ? ymd(lastSaleAll.get(id)) : null, age_days: age, age_pct: agePct,
            proposed, allowance: proposed, prev_allowance: prevMap.get(id) || 0,
        });
    }
    out.sort((a, b) => (b.proposed - a.proposed) || (b.prev_allowance - a.prev_allowance) || `${a.item_code}`.localeCompare(`${b.item_code}`));
    return out;
};

// POST /im_nrv/propose { warehouse_id, doc_date, ...params, id? } — ข้อเสนอทุกสินค้าที่มีคงเหลือ + สินค้าที่มีค่าเผื่อเดิม
const fetchProposal = async (req, res) => {
    const b = req.body || {};
    const wh = parseInt(b.warehouse_id, 10);
    const asOf = `${b.doc_date || ''}`.slice(0, 10);
    if (!wh || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return res.status(400).json({ message: 'ต้องระบุคลังและวันที่' });
    try {
        await ensureNrvSchema(req.dbPool);
        const prev = await lastPosted(req.dbPool, wh, b.id ? Number(b.id) : null);
        res.json({ prev_doc: prev, lines: await proposeLines(req.dbPool, { warehouseId: wh, asOf, p: params(b), exceptId: b.id ? Number(b.id) : null }) });
    } catch (e) { console.error('nrv propose:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── อ่าน ────────────────────────────────────────────────────────────────────
const HEADER_SQL = `
    SELECT h.*, to_char(h.doc_date, 'YYYY-MM-DD') AS doc_date_txt, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
           md.doc_name_thai, md.doc_name_eng, g.doc_no AS gl_doc_no, vg.doc_no AS void_gl_doc_no,
           (SELECT COUNT(*) FROM im_nrv_line l WHERE l.header_id = h.id)::int AS line_count,
           (SELECT COALESCE(SUM(l.cost_value), 0) FROM im_nrv_line l WHERE l.header_id = h.id) AS total_cost,
           (SELECT COALESCE(SUM(l.allowance), 0) FROM im_nrv_line l WHERE l.header_id = h.id) AS total_allowance,
           (SELECT SUM(l.change) FROM im_nrv_line l WHERE l.header_id = h.id) AS total_change
      FROM im_nrv h
      LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
      LEFT JOIN sa_module_document md ON md.id = h.doc_id
      LEFT JOIN gl_entry_header g ON g.id = h.gl_entry_id
      LEFT JOIN gl_entry_header vg ON vg.id = h.void_gl_entry_id`;

const loadLines = async (db, id) => (await db.query(`
    SELECT l.*, to_char(l.last_receipt_date, 'YYYY-MM-DD') AS last_receipt_date, to_char(l.last_sale_date, 'YYYY-MM-DD') AS last_sale_date,
           i.item_code, i.item_name_th, i.item_name_en, i.costing_method, u.uom_code, u.uom_name_th, u.uom_name_en
      FROM im_nrv_line l JOIN im_item i ON i.id = l.item_id LEFT JOIN im_uom u ON u.id = i.base_uom_id
     WHERE l.header_id = $1 ORDER BY l.line_no`, [id])).rows;

const fetchDocs = async (req, res) => {
    try {
        await ensureNrvSchema(req.dbPool);
        const q = req.query;
        const p = [], w = [];
        if (q.date_from) { p.push(`${q.date_from}`.slice(0, 10)); w.push(`h.doc_date >= $${p.length}::date`); }
        if (q.date_to) { p.push(`${q.date_to}`.slice(0, 10)); w.push(`h.doc_date <= $${p.length}::date`); }
        if (q.include_deleted !== '1') w.push(`h.status <> 'Deleted'`);
        res.json((await req.dbPool.query(`${HEADER_SQL} ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY h.doc_date DESC, h.id DESC LIMIT 5000`, p)).rows);
    } catch (e) { console.error('nrv docs:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

const isLatest = async (db, h) => {
    const p = await lastPosted(db, h.warehouse_id);
    return !p || Number(p.id) === Number(h.id);
};

const computeBlocks = async (db, h) => {
    const out = { reverse_block: null, void_block: null, delete_block: null };
    const voided = blk('VOIDED', 'ใบนี้ถูกยกเลิกหรือลบแล้ว');
    switch (h.status) {
        case 'Draft':
            out.reverse_block = blk('NOT_REVERSIBLE', 'ถอยได้เฉพาะใบที่ส่งขออนุมัติ อนุมัติ หรือโพสต์แล้ว');
            out.void_block = blk('NOT_POSTED', 'ใบที่ยังไม่โพสต์ให้ลบแทนการยกเลิก');
            break;
        case 'Submitted': case 'Approved':
            out.void_block = blk('NOT_POSTED', 'ใบที่ยังไม่โพสต์ให้ถอยเป็นร่างแล้วลบ');
            break;
        case 'Posted': {
            if (!(await isLatest(db, h))) {
                const p = await lastPosted(db, h.warehouse_id);
                const b = blk('LATER_REVIEW', `มีใบทบทวนของคลังนี้ที่โพสต์ภายหลัง (${p.doc_no}) ถอยหรือยกเลิกใบนั้นก่อน`, p.doc_no);
                out.reverse_block = b; out.void_block = b;
                break;
            }
            const d = ymd(h.doc_date);
            const per = (await db.query(`SELECT 1 FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN'`, [d])).rows[0];
            out.reverse_block = per ? null : blk('PERIOD_CLOSED', 'งวดบัญชีของใบนี้ปิดแล้ว ใช้ยกเลิกแทน');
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
    const lines = await loadLines(db, id);
    let prevDoc = null;
    if (!['Posted', 'Void'].includes(h.status)) {
        // ค่าเผื่อเดิมล่าสุด (ร่าง/รออนุมัติ) — ตอนโพสต์คิดใหม่อีกครั้ง
        const pa = await prevAllowances(db, h.warehouse_id, h.id);
        prevDoc = pa.prev;
        for (const l of lines) { l.prev_allowance = pa.map.get(Number(l.item_id)) || 0; l.change = r2(Number(l.allowance) - l.prev_allowance); }
        const inDoc = new Set(lines.map((l) => Number(l.item_id)));
        h.missing_prev = [...pa.map.entries()].filter(([k, v]) => !inDoc.has(k) && v !== 0).length;
    }
    return { ...h, prev_doc: prevDoc, lines, approvals: await DA.loadApprovals(db, KIND, Number(id)), ...(await computeBlocks(db, h)),
        reverse_history: await getReverseHistory(db, 'im_nrv', id) };
};

const fetchDoc = async (req, res) => {
    try {
        await ensureNrvSchema(req.dbPool);
        await DA.ensureDocApprovalSchema(req.dbPool);
        const d = await fullDoc(req.dbPool, req.params.id);
        if (!d) return res.status(404).json({ message: 'ไม่พบใบทบทวนค่าเผื่อสินค้าลดมูลค่า' });
        res.json(d);
    } catch (e) { console.error('nrv doc:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── บันทึกร่าง ──────────────────────────────────────────────────────────────
// เก็บเฉพาะบรรทัดที่มีข้อเสนอ ค่าเผื่อ หรือค่าเผื่อเดิม (สินค้าอื่นค่าเผื่อ 0 อยู่แล้ว)
const writeLines = async (client, id, lines) => {
    await client.query(`DELETE FROM im_nrv_line WHERE header_id = $1`, [id]);
    const seen = new Set();
    let n = 1;
    for (const l of Array.isArray(lines) ? lines : []) {
        const itemId = parseInt(l.item_id, 10);
        if (!itemId) throw err(400, 'รายการสินค้าไม่ถูกต้อง');
        if (seen.has(itemId)) throw err(400, `${l.item_code || itemId}: สินค้าซ้ำ`);
        seen.add(itemId);
        const cost = r2(num(l.cost_value, 0));
        const allowance = r2(num(l.allowance, 0));
        const proposed = r2(num(l.proposed, 0));
        if (allowance < 0) throw err(400, `${l.item_code || itemId}: ค่าเผื่อติดลบไม่ได้`);
        if (allowance > cost + 0.005) throw err(400, `${l.item_code || itemId}: ค่าเผื่อ (${allowance.toFixed(2)}) เกินมูลค่าทุนคงเหลือ (${cost.toFixed(2)})`);
        if (allowance === 0 && proposed === 0 && !(num(l.prev_allowance, 0) > 0)) continue;
        await client.query(`
            INSERT INTO im_nrv_line (header_id, line_no, item_id, qty, cost_value, sell_price, price_source, nrv_unit, shortfall, last_receipt_date, last_sale_date,
                                     age_days, age_pct, proposed, allowance, reason)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
            [id, n++, itemId, num(l.qty, 0), cost, l.sell_price == null || l.sell_price === '' ? null : num(l.sell_price, null),
                ['SALES', 'PRICE_LIST', 'MANUAL'].includes(l.price_source) ? l.price_source : null, num(l.nrv_unit, null), num(l.shortfall, null),
                l.last_receipt_date ? `${l.last_receipt_date}`.slice(0, 10) : null, l.last_sale_date ? `${l.last_sale_date}`.slice(0, 10) : null,
                l.age_days == null ? null : Math.round(num(l.age_days, 0)), num(l.age_pct, null), proposed, allowance, `${l.reason ?? ''}`.trim() || null]);
    }
};

const txn = async (req, res, work, status = 200) => {
    const client = await req.dbPool.connect();
    try {
        await ensureNrvSchema(client);
        await DA.ensureDocApprovalSchema(client);
        await client.query('BEGIN');
        const id = await work(client);
        await client.query('COMMIT');
        res.status(status).json(await fullDoc(req.dbPool, id));
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error('nrv:', e);
        res.status(httpStatus(e)).json({ message: e.message });
    } finally { client.release(); }
};

const headerValues = (b) => {
    const p = params(b);
    return [p.sell_cost_pct, p.price_months, p.age1_days, p.age1_pct, p.age2_days, p.age2_pct];
};

const createDoc = (req, res) => txn(req, res, async (client) => {
    const b = req.body || {};
    const user = req.headers.username || null;
    const doc = (await client.query(`SELECT id, doc_code, sys_doc_type FROM sa_module_document WHERE id = $1 AND is_active = true`, [b.doc_id])).rows[0];
    if (!doc || doc.sys_doc_type !== SYS_DOC_TYPE) throw err(400, 'กรุณาเลือกประเภทเอกสารทบทวนค่าเผื่อสินค้าลดมูลค่า');
    if (!b.warehouse_id) throw err(400, 'กรุณาเลือกคลัง');
    if (!b.doc_date) throw err(400, 'กรุณาระบุวันที่');
    const wh = (await client.query(`SELECT branch_id FROM im_warehouse WHERE id = $1`, [b.warehouse_id])).rows[0];
    if (!wh) throw err(400, 'ไม่พบคลัง');
    const docDate = `${b.doc_date}`.slice(0, 10);
    const docNo = await im().generateDocNo(client, doc.id, docDate, b.branch_id || wh.branch_id || null);
    if (!docNo) throw err(400, 'ออกเลขที่อัตโนมัติไม่ได้ ตรวจการตั้งเลขที่ของประเภทเอกสาร');
    const id = (await client.query(`
        INSERT INTO im_nrv (doc_id, doc_code, doc_no, doc_date, warehouse_id, branch_id, description, sell_cost_pct, price_months, age1_days, age1_pct, age2_days, age2_pct, created_by, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING id`,
        [doc.id, doc.doc_code, docNo, docDate, b.warehouse_id, b.branch_id || wh.branch_id || null, `${b.description ?? ''}`.trim() || null, ...headerValues(b), user])).rows[0].id;
    await writeLines(client, id, b.lines);
    return id;
}, 201);

const updateDoc = (req, res) => txn(req, res, async (client) => {
    const b = req.body || {};
    const h = (await client.query(`SELECT * FROM im_nrv WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!h) throw err(404, 'ไม่พบใบทบทวนค่าเผื่อสินค้าลดมูลค่า');
    if (h.status !== 'Draft') throw err(400, 'แก้ไขได้เฉพาะใบที่เป็นร่าง');
    if (!b.warehouse_id || !b.doc_date) throw err(400, 'กรุณาระบุคลังและวันที่');
    await client.query(`
        UPDATE im_nrv SET doc_date = $1, warehouse_id = $2, branch_id = COALESCE($3, branch_id), description = $4,
               sell_cost_pct = $5, price_months = $6, age1_days = $7, age1_pct = $8, age2_days = $9, age2_pct = $10, updated_by = $11, updated_at = NOW()
         WHERE id = $12`,
        [`${b.doc_date}`.slice(0, 10), b.warehouse_id, b.branch_id || null, `${b.description ?? ''}`.trim() || null, ...headerValues(b), req.headers.username || null, h.id]);
    await writeLines(client, h.id, b.lines);
    return h.id;
});

// ── อนุมัติ ─────────────────────────────────────────────────────────────────
const lockHeader = async (client, id) => {
    const h = (await client.query(`SELECT * FROM im_nrv WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!h) throw err(404, 'ไม่พบใบทบทวนค่าเผื่อสินค้าลดมูลค่า');
    h.doc_date = ymd(h.doc_date);
    return h;
};

const accounts = async (db, h) => {
    const setup = await fetchSetupByDocCode(db, h.doc_code);
    if (!setup) throw err(400, `ยังไม่ได้ตั้งค่าบัญชีของประเภทเอกสาร ${h.doc_code} (หน้าตั้งค่าบัญชี IM)`);
    const loss = Number(setup.variance_account_id) || null;
    if (!loss) throw err(400, `ตั้ง "บัญชีผลต่าง" (= บัญชีขาดทุนจากการลดมูลค่าสินค้า) ของประเภทเอกสาร ${h.doc_code} ที่หน้าตั้งค่าบัญชี IM`);
    const s = (await db.query(`SELECT to_jsonb(s)->>'nrv_allowance_account_id' AS a FROM im_accounting_setting s ORDER BY s.id LIMIT 1`).catch(() => ({ rows: [] }))).rows[0];
    const allowance = Number(s?.a) || null;
    if (!allowance) throw err(400, 'ตั้ง "บัญชีค่าเผื่อสินค้าลดมูลค่า" ที่หน้าโหมดบัญชีสินค้าคงคลังก่อน');
    return { setup, loss, allowance };
};

// แผนโพสต์: บรรทัดของใบ + สินค้าที่มีค่าเผื่อเดิมแต่ไม่อยู่ในใบ (กลับเป็น 0)
const planDoc = async (db, h) => {
    const lines = await loadLines(db, h.id);
    const pa = await prevAllowances(db, h.warehouse_id, h.id);
    if (pa.prev && pa.prev.doc_date > h.doc_date) throw err(400, `วันที่เอกสารต้องไม่ก่อนใบทบทวนที่โพสต์ล่าสุดของคลังนี้ (${pa.prev.doc_no} วันที่ ${pa.prev.doc_date})`);
    const plans = lines.map((l) => ({ line: l, item_id: Number(l.item_id), allowance: r2(l.allowance), prev: pa.map.get(Number(l.item_id)) || 0 }));
    const inDoc = new Set(plans.map((p) => p.item_id));
    for (const [itemId, v] of pa.map.entries()) if (!inDoc.has(itemId) && v !== 0) plans.push({ line: null, item_id: itemId, allowance: 0, prev: v });
    for (const p of plans) p.change = r2(p.allowance - p.prev);
    if (!plans.length) throw err(400, 'ไม่มีรายการ (ไม่มีค่าเผื่อทั้งใบใหม่และใบเดิม)');
    return { plans, prev: pa.prev };
};

const buildJournal = async (db, h, plans) => {
    const { setup, loss, allowance } = await accounts(db, h);
    const total = r2(plans.reduce((s, p) => s + p.change, 0));
    const desc = `ค่าเผื่อสินค้าลดมูลค่า ${h.doc_no}`;
    const lines = Math.abs(total) < 0.005 ? [] : [
        { account_id: loss, description: desc, debit_lc: total > 0 ? total : 0, credit_lc: total < 0 ? -total : 0 },
        { account_id: allowance, description: desc, debit_lc: total < 0 ? -total : 0, credit_lc: total > 0 ? total : 0 },
    ].sort((a, b) => b.debit_lc - a.debit_lc);
    return { setup, lines, total };
};

const submitDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Draft') throw err(400, 'ส่งขออนุมัติได้เฉพาะใบที่เป็นร่าง');
    const { plans } = await planDoc(client, h);
    await buildJournal(client, h, plans);
    const user = req.headers.username || null;
    const q = await DA.buildQueue(client, { kind: KIND, recordId: h.id, menuId: req.body?.menu_id, docCode: h.doc_code });
    const st = q.count === 0 ? 'Approved' : 'Submitted';
    await client.query(`UPDATE im_nrv SET status = $1::varchar, approval_mode = $2, submitted_at = NOW(), submitted_by = $3::varchar,
                               approved_at = CASE WHEN $1::varchar = 'Approved' THEN NOW() END, approved_by = CASE WHEN $1::varchar = 'Approved' THEN $3::varchar END,
                               updated_by = $3, updated_at = NOW() WHERE id = $4`, [st, q.mode, user, h.id]);
    return h.id;
});

const approveDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Submitted') throw err(400, 'อนุมัติได้เฉพาะใบที่รออนุมัติ');
    const done = await DA.approveStep(client, { kind: KIND, recordId: h.id, userId: Number(req.headers.userid) || null, mode: h.approval_mode, remarks: req.body?.remarks });
    if (done) await client.query(`UPDATE im_nrv SET status = 'Approved', approved_at = NOW(), approved_by = $1, updated_by = $1, updated_at = NOW() WHERE id = $2`, [req.headers.username || null, h.id]);
    return h.id;
});

const rejectDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Submitted') throw err(400, 'ไม่อนุมัติได้เฉพาะใบที่รออนุมัติ');
    await DA.rejectStep(client, { kind: KIND, recordId: h.id, userId: Number(req.headers.userid) || null, remarks: req.body?.remarks });
    await client.query(`UPDATE im_nrv SET status = 'Draft', updated_by = $1, updated_at = NOW() WHERE id = $2`, [req.headers.username || null, h.id]);
    return h.id;
});

const fetchMyPending = async (req, res) => {
    const userId = Number(req.headers.userid);
    if (!userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    try {
        await ensureNrvSchema(req.dbPool);
        await DA.ensureDocApprovalSchema(req.dbPool);
        const r = await req.dbPool.query(`
            SELECT h.id, h.doc_no, h.doc_date, w.warehouse_name_th, h.description, h.submitted_by,
                   (SELECT COALESCE(SUM(l.allowance), 0) FROM im_nrv_line l WHERE l.header_id = h.id) AS total_amount
              FROM im_nrv h LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
             WHERE h.status = 'Submitted' AND ${DA.myTurnSql('h', '$1', '$2')}
             ORDER BY h.submitted_at DESC NULLS LAST, h.id DESC`, [KIND, userId]);
        res.json(r.rows);
    } catch (e) { console.error('nrv my_pending:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── ตัวอย่าง / โพสต์ ────────────────────────────────────────────────────────
const glLines = async (db, gid) => gid ? (await db.query(`SELECT account_id, description, debit_lc, credit_lc FROM gl_entry_detail WHERE header_id = $1 ORDER BY line_no`, [gid])).rows : [];

const previewJournal = async (req, res) => {
    try {
        await ensureNrvSchema(req.dbPool);
        const h = (await req.dbPool.query(`SELECT * FROM im_nrv WHERE id = $1`, [req.params.id])).rows[0];
        if (!h) return res.status(404).json({ message: 'ไม่พบใบทบทวนค่าเผื่อสินค้าลดมูลค่า' });
        h.doc_date = ymd(h.doc_date);
        if (h.status === 'Posted' || h.status === 'Void') {
            return res.json({ posted: true, journal: await CA.journalJson(req.dbPool, await glLines(req.dbPool, h.gl_entry_id)),
                void_journal: h.void_gl_entry_id ? await CA.journalJson(req.dbPool, await glLines(req.dbPool, h.void_gl_entry_id)) : null });
        }
        const { plans, prev } = await planDoc(req.dbPool, h);
        const { lines, total } = await buildJournal(req.dbPool, h, plans);
        res.json({ posted: false, total_change: total, prev_doc: prev, journal: await CA.journalJson(req.dbPool, lines) });
    } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

const postDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Approved') throw err(400, 'โพสต์ได้เฉพาะใบที่อนุมัติแล้ว');
    const user = req.headers.username || null;
    // ค่าเผื่อไม่เกี่ยวกับการปิดงวด IM (ไม่เปลี่ยนสต็อก) — ต้องการเฉพาะงวด GL ที่เปิด
    const per = (await client.query(`SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' LIMIT 1`, [h.doc_date])).rows[0];
    if (!per) throw err(400, `ไม่พบงวดบัญชี GL ที่เปิดอยู่ สำหรับวันที่ ${h.doc_date}`);
    const { plans } = await planDoc(client, h);
    const { setup, lines } = await buildJournal(client, h, plans);
    let n = (await client.query(`SELECT COALESCE(MAX(line_no), 0) AS n FROM im_nrv_line WHERE header_id = $1`, [h.id])).rows[0].n;
    for (const p of plans) {
        if (p.line) {
            await client.query(`UPDATE im_nrv_line SET prev_allowance = $1, change = $2 WHERE id = $3`, [p.prev, p.change, p.line.id]);
        } else {
            // ค่าเผื่อเดิมที่ไม่อยู่ในใบนี้ → กลับรายการเป็น 0 (บันทึกเป็นบรรทัดเพื่อให้ใบนี้เป็นยอดค่าเผื่อครบของคลัง)
            await client.query(`INSERT INTO im_nrv_line (header_id, line_no, item_id, qty, cost_value, proposed, allowance, prev_allowance, change, reason)
                                VALUES ($1,$2,$3,0,0,0,0,$4,$5,'ไม่มีคงเหลือ/ไม่อยู่ในใบ — กลับรายการค่าเผื่อเดิม')`, [h.id, ++n, p.item_id, p.prev, p.change]);
        }
    }
    let gid = null;
    if (lines.length) {
        gid = await CA.insertGl(client, { setup, h, lines, docDate: h.doc_date, periodId: per.id, imId: null,
            description: `ค่าเผื่อสินค้าลดมูลค่า ${h.doc_no}${h.description ? ` ${h.description}` : ''}`, keptNo: h.kept_gl_doc_no });
    }
    await client.query(`UPDATE im_nrv SET status = 'Posted', gl_entry_id = $1, kept_gl_doc_no = NULL, posted_at = NOW(), posted_by = $2, updated_by = $2, updated_at = NOW() WHERE id = $3`, [gid, user, h.id]);
    return h.id;
});

// ── ถอย / ยกเลิก / ลบ ───────────────────────────────────────────────────────
const reasonAction = (kind, label, work) => async (req, res) => {
    const reason = reasonOf(req);
    if (!reason) return sendErr(res, 400, `กรุณาระบุเหตุผล${label}`);
    const client = await req.dbPool.connect();
    try {
        await ensureNrvSchema(client);
        await DA.ensureDocApprovalSchema(client);
        await client.query('BEGIN');
        const h = await lockHeader(client, req.params.id);
        const b = (await computeBlocks(client, h))[kind];
        if (b) { await client.query('ROLLBACK'); return sendErr(res, 400, b.message, { code: b.code, ref: b.ref }); }
        const user = req.headers.username || null;
        const to = await work(client, h, { reason, user });
        await logReverse(client, { sysModule: '31', tableName: 'im_nrv', recordId: Number(h.id), docNo: h.doc_no, fromStatus: h.status, toStatus: to, reason, userId: userIdOf(req) });
        await client.query('COMMIT');
        if (to === 'Deleted') return res.json({ message: 'Deleted' });
        res.json(await fullDoc(req.dbPool, h.id));
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error(`nrv ${kind}:`, e);
        sendErr(res, httpStatus(e), e.message);
    } finally { client.release(); }
};

// บรรทัดกลับรายการที่ระบบเพิ่มตอนโพสต์ (allowance 0 + cost 0 + มีค่าเผื่อเดิม) ลบทิ้งเมื่อถอยเป็นร่าง
const reverseDoc = reasonAction('reverse_block', 'การถอยเอกสาร', async (client, h, { user }) => {
    let kept = null;
    if (h.status === 'Posted') {
        if (h.gl_entry_id) {
            kept = (await client.query(`SELECT doc_no FROM gl_entry_header WHERE id = $1`, [h.gl_entry_id])).rows[0]?.doc_no || null;
            await client.query(`UPDATE im_nrv SET gl_entry_id = NULL WHERE id = $1`, [h.id]);
            await client.query(`DELETE FROM gl_entry_header WHERE id = $1`, [h.gl_entry_id]);
        }
        await client.query(`DELETE FROM im_nrv_line WHERE header_id = $1 AND allowance = 0 AND proposed = 0 AND cost_value = 0 AND reason LIKE 'ไม่มีคงเหลือ/ไม่อยู่ในใบ%'`, [h.id]);
        await client.query(`UPDATE im_nrv_line SET prev_allowance = NULL, change = NULL WHERE header_id = $1`, [h.id]);
    }
    await DA.skipPending(client, KIND, h.id);
    await client.query(`
        UPDATE im_nrv SET status = 'Draft', kept_gl_doc_no = COALESCE($1, kept_gl_doc_no), submitted_at = NULL, submitted_by = NULL,
               approved_at = NULL, approved_by = NULL, posted_at = NULL, posted_by = NULL, updated_by = $2, updated_at = NOW() WHERE id = $3`, [kept, user, h.id]);
    return 'Draft';
});

// Posted → Void: กลับรายการบัญชี ณ วันนี้ ค่าเผื่อของคลังกลับเป็นของใบที่ Posted ก่อนหน้า
const voidDoc = reasonAction('void_block', 'การยกเลิก', async (client, h, { reason, user }) => {
    const voidDate = todayYmd();
    let revId = null;
    if (h.gl_entry_id) {
        const per = (await client.query(`SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' LIMIT 1`, [voidDate])).rows[0];
        if (!per) throw err(400, `ไม่พบงวดบัญชี GL ที่เปิดอยู่ สำหรับวันที่ยกเลิก ${voidDate}`);
        const orig = (await client.query(`SELECT * FROM gl_entry_header WHERE id = $1`, [h.gl_entry_id])).rows[0];
        const lines = (await glLines(client, h.gl_entry_id))
            .map((x) => ({ account_id: x.account_id, description: `[ยกเลิก] ${x.description || ''}`, debit_lc: Number(x.credit_lc), credit_lc: Number(x.debit_lc) }));
        revId = await CA.insertGl(client, { setup: { gl_doc_id: orig.doc_id }, h, lines, docDate: voidDate, periodId: per.id, imId: null,
            description: `[ยกเลิก ${h.doc_no}] ${reason}` });
    }
    await client.query(`UPDATE im_nrv SET status = 'Void', void_gl_entry_id = $1, void_reason = $2, voided_by = $3, voided_at = NOW(), void_date = $4, updated_by = $3, updated_at = NOW() WHERE id = $5`,
        [revId, reason, user, voidDate, h.id]);
    return 'Void';
});

const deleteDoc = reasonAction('delete_block', 'การลบ', async (client, h, { user }) => {
    await client.query(`UPDATE im_nrv SET status = 'Deleted', updated_by = $1, updated_at = NOW() WHERE id = $2`, [user, h.id]);
    return 'Deleted';
});

// GET /im_nrv/balance?warehouse_id — ค่าเผื่อปัจจุบันของคลัง (ใบ Posted ล่าสุด) ใช้แสดงในหน้ารายละเอียด
const fetchBalance = async (req, res) => {
    const wh = parseInt(req.query.warehouse_id, 10);
    if (!wh) return res.status(400).json({ message: 'ต้องระบุคลัง' });
    try {
        await ensureNrvSchema(req.dbPool);
        const p = await lastPosted(req.dbPool, wh);
        const total = p ? Number((await req.dbPool.query(`SELECT COALESCE(SUM(allowance), 0) AS t FROM im_nrv_line WHERE header_id = $1`, [p.id])).rows[0].t) : 0;
        res.json({ doc: p, total_allowance: r2(total) });
    } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

module.exports = {
    SYS_DOC_TYPE, KIND, ensureNrvSchema, proposeLines,
    fetchProposal, fetchBalance, fetchDocs, fetchDoc, fetchMyPending, createDoc, updateDoc, submitDoc, approveDoc, rejectDoc,
    previewJournal, postDoc, reverseDoc, voidDoc, deleteDoc,
};
