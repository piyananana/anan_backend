// controllers/im/imStdCostController.js — ใบปรับต้นทุนมาตรฐาน (ต้นทุน B5, user 2026-12-22 "ทำตามที่แนะนำ")
//
// สินค้า STANDARD: ยอดคงเหลือ (im_stock_balance.avg_unit_cost) = im_item.standard_cost ตอนเคลื่อนไหวล่าสุด
//   เดิมแก้ต้นทุนมาตรฐานที่หน้าสินค้าแล้วสต็อกเดิมเปลี่ยนมูลค่าเงียบ ๆ ตอนเคลื่อนไหวครั้งถัดไป (ไม่มีรายการบัญชี)
//   ตอนนี้หน้าสินค้าแก้ไม่ได้เมื่อมีคงเหลือ (imItemController) — ต้องใช้ใบนี้
// ใบนี้ไม่ผูกคลัง: ตีมูลค่าคงเหลือทุกคลังของสินค้าเป็นต้นทุนมาตรฐานใหม่ + ตั้ง im_item.standard_cost ตอนโพสต์
//   ต่อคลังที่มีคงเหลือ: เอกสาร IM ระบบ sys '78' (จำนวน 0 มูลค่า = ส่วนต่าง) + รายการบัญชีของคลังนั้น
//   ตีมูลค่าเพิ่ม Dr สินค้าคงคลัง (คลัง → สินค้า → หมวด → ประเภทเอกสาร) / Cr บัญชีผลต่าง ("บัญชีผลต่าง" ของประเภทเอกสาร) · ลดกลับทิศ
// ถอยกลับเป็นร่าง: คืนต้นทุนเดิมตรงตัวจาก log + ต้นทุนมาตรฐานเดิม — ได้เมื่อยังไม่มีการเคลื่อนไหวของสินค้าหลังโพสต์
// ยกเลิก: กลับไปใช้ต้นทุนมาตรฐานเดิม ณ วันนี้ กับคงเหลือปัจจุบัน (ต้นทุนมาตรฐานของสินค้าต้องยังเป็นค่าของใบนี้)
// สถานะ Draft → Submitted → Approved → Posted / Void / Deleted (utils/docApproval.js kind IM_STD_COST)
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

const KIND = 'IM_STD_COST';
const SYS_DOC_TYPE = '78';
const im = () => require('./imTransactionController');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const err = (status, message) => Object.assign(new Error(message), { status });

const ensureStdCostSchema = makeEnsureOnce([['im_std_cost_wh', 'void_gl_entry_id'], ['im_std_cost', 'kept_gl_doc_nos']], async (db) => {
    await im().ensureImTransactionTable(db);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_std_cost (
            id               SERIAL PRIMARY KEY,
            doc_id           INTEGER NOT NULL REFERENCES sa_module_document(id),
            doc_code         VARCHAR(20),
            doc_no           VARCHAR(30) NOT NULL,
            doc_date         DATE NOT NULL,
            branch_id        INTEGER,
            description      TEXT,
            status           VARCHAR(20) NOT NULL DEFAULT 'Draft',
            approval_mode    VARCHAR(10) DEFAULT 'ALL',
            submitted_at     TIMESTAMPTZ, submitted_by VARCHAR(100),
            approved_at      TIMESTAMPTZ, approved_by VARCHAR(100),
            posted_at        TIMESTAMPTZ, posted_by VARCHAR(100),
            kept_gl_doc_nos  TEXT,
            void_reason      TEXT, voided_by VARCHAR(100), voided_at TIMESTAMPTZ, void_date DATE,
            created_by       VARCHAR(100), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_by       VARCHAR(100), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_im_std_cost_doc_no ON im_std_cost (doc_id, doc_no)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_std_cost_line (
            id             SERIAL PRIMARY KEY,
            header_id      INTEGER NOT NULL REFERENCES im_std_cost(id) ON DELETE CASCADE,
            line_no        INTEGER NOT NULL,
            item_id        INTEGER NOT NULL REFERENCES im_item(id),
            new_cost       NUMERIC(18,4) NOT NULL,
            reason         TEXT,
            old_cost       NUMERIC(18,4),
            qty            NUMERIC(20,6),
            value_before   NUMERIC(18,2),
            value_delta    NUMERIC(18,2))`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_im_std_cost_line_header ON im_std_cost_line(header_id)`);
    // เอกสาร IM + รายการบัญชีต่อคลังที่ถูกตีมูลค่า
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_std_cost_wh (
            id                SERIAL PRIMARY KEY,
            header_id         INTEGER NOT NULL REFERENCES im_std_cost(id) ON DELETE CASCADE,
            warehouse_id      INTEGER NOT NULL,
            im_transaction_id INTEGER,
            value_delta       NUMERIC(18,2),
            void_gl_entry_id  INTEGER)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_std_cost_log (
            id         SERIAL PRIMARY KEY,
            header_id  INTEGER NOT NULL REFERENCES im_std_cost(id) ON DELETE CASCADE,
            line_id    INTEGER,
            target     VARCHAR(10) NOT NULL,
            target_id  INTEGER NOT NULL,
            qty        NUMERIC(20,6),
            old_cost   NUMERIC(18,6),
            new_cost   NUMERIC(18,6),
            phase      VARCHAR(10) NOT NULL DEFAULT 'POST',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
});

// ── สถานะปัจจุบันของสินค้า (ทุกคลัง) ─────────────────────────────────────
const itemState = async (db, itemId, { lock = false } = {}) => {
    const item = (await db.query(`SELECT id, item_code, item_name_th, item_name_en, costing_method, item_type, standard_cost FROM im_item WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [itemId])).rows[0];
    if (!item) throw err(400, `ไม่พบสินค้า id=${itemId}`);
    const rows = (await db.query(`SELECT id, warehouse_id, location_id, lot_no, qty_on_hand AS qty, avg_unit_cost AS cost FROM im_stock_balance
                                   WHERE item_id = $1 AND qty_on_hand > 0 ORDER BY warehouse_id, id${lock ? ' FOR UPDATE' : ''}`, [itemId])).rows;
    for (const r of rows) { r.qty = Number(r.qty); r.cost = Number(r.cost); }
    const qty = rows.reduce((s, r) => s + r.qty, 0);
    const value = r2(rows.reduce((s, r) => s + r.qty * r.cost, 0));
    return { item, std: Number(item.standard_cost) || 0, rows, qty, value };
};

const checkItem = (item) => {
    if (item.item_type && item.item_type !== 'STOCK') throw err(400, `${item.item_code}: ไม่ใช่สินค้าที่นับสต็อก`);
    if (item.costing_method !== 'STANDARD') throw err(400, `${item.item_code}: ไม่ใช่สินค้าต้นทุนมาตรฐาน (ใช้ใบปรับมูลค่าสินค้าแทน)`);
};

// ต่อคลัง: ส่วนต่าง = จำนวน × ทุนใหม่ − มูลค่าเดิม (ปัดต่อแถวแบบเดียวกับยอดคงเหลือ)
const planItem = (state, newCost) => {
    const byWh = new Map();
    for (const r of state.rows) {
        const d = r2(r.qty * newCost) - r2(r.qty * r.cost);
        byWh.set(Number(r.warehouse_id), r2((byWh.get(Number(r.warehouse_id)) || 0) + d));
    }
    const delta = r2([...byWh.values()].reduce((s, v) => s + v, 0));
    return { byWh, delta };
};

// GET /im_std_cost/item_info?item_ids — ต้นทุนมาตรฐานปัจจุบัน + คงเหลือรวมทุกคลัง
const fetchItemInfo = async (req, res) => {
    const ids = `${req.query.item_ids || ''}`.split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 500);
    try {
        const out = [];
        for (const id of ids) {
            const s = await itemState(req.dbPool, id);
            out.push({ item_id: id, costing_method: s.item.costing_method, standard_cost: s.std, qty: r4(s.qty), value: s.value,
                warehouses: new Set(s.rows.map((r) => r.warehouse_id)).size, mixed_cost: s.rows.some((r) => Math.abs(r.cost - s.std) >= 0.00005) });
        }
        res.json(out);
    } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── อ่าน ────────────────────────────────────────────────────────────────────
const HEADER_SQL = `
    SELECT h.*, to_char(h.doc_date, 'YYYY-MM-DD') AS doc_date_txt, md.doc_name_thai, md.doc_name_eng,
           (SELECT COUNT(*) FROM im_std_cost_line l WHERE l.header_id = h.id)::int AS line_count,
           (SELECT SUM(l.value_delta) FROM im_std_cost_line l WHERE l.header_id = h.id) AS total_delta,
           (SELECT string_agg(g.doc_no, ', ' ORDER BY g.doc_no) FROM im_std_cost_wh w JOIN im_transaction t ON t.id = w.im_transaction_id
              JOIN gl_entry_header g ON g.id = t.gl_entry_id WHERE w.header_id = h.id) AS gl_doc_nos,
           (SELECT string_agg(t.doc_no, ', ' ORDER BY t.doc_no) FROM im_std_cost_wh w JOIN im_transaction t ON t.id = w.im_transaction_id WHERE w.header_id = h.id) AS im_doc_nos
      FROM im_std_cost h LEFT JOIN sa_module_document md ON md.id = h.doc_id`;

const loadLines = async (db, id) => (await db.query(`
    SELECT l.*, i.item_code, i.item_name_th, i.item_name_en, i.costing_method, i.standard_cost AS cur_std, u.uom_code, u.uom_name_th, u.uom_name_en
      FROM im_std_cost_line l JOIN im_item i ON i.id = l.item_id LEFT JOIN im_uom u ON u.id = i.base_uom_id
     WHERE l.header_id = $1 ORDER BY l.line_no`, [id])).rows;

const loadWh = async (db, id) => (await db.query(`
    SELECT w.*, wh.warehouse_code, wh.warehouse_name_th, wh.warehouse_name_en, t.doc_no AS im_doc_no, g.doc_no AS gl_doc_no, vg.doc_no AS void_gl_doc_no
      FROM im_std_cost_wh w LEFT JOIN im_warehouse wh ON wh.id = w.warehouse_id
      LEFT JOIN im_transaction t ON t.id = w.im_transaction_id
      LEFT JOIN gl_entry_header g ON g.id = t.gl_entry_id
      LEFT JOIN gl_entry_header vg ON vg.id = w.void_gl_entry_id
     WHERE w.header_id = $1 ORDER BY wh.warehouse_code`, [id])).rows;

const fetchDocs = async (req, res) => {
    try {
        await ensureStdCostSchema(req.dbPool);
        const q = req.query;
        const p = [], w = [];
        if (q.date_from) { p.push(`${q.date_from}`.slice(0, 10)); w.push(`h.doc_date >= $${p.length}::date`); }
        if (q.date_to) { p.push(`${q.date_to}`.slice(0, 10)); w.push(`h.doc_date <= $${p.length}::date`); }
        if (q.include_deleted !== '1') w.push(`h.status <> 'Deleted'`);
        res.json((await req.dbPool.query(`${HEADER_SQL} ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY h.doc_date DESC, h.id DESC LIMIT 5000`, p)).rows);
    } catch (e) { console.error('std_cost docs:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

const laterMovements = async (db, h) => (await db.query(`
    SELECT string_agg(DISTINCT t.doc_no, ', ') AS docs
      FROM im_transaction t JOIN im_transaction_detail d ON d.header_id = t.id
     WHERE t.id NOT IN (SELECT COALESCE(im_transaction_id, 0) FROM im_std_cost_wh WHERE header_id = $1)
       AND t.status IN ('Posted', 'Received', 'Delivered', 'Void') AND t.updated_at > $2
       AND d.item_id IN (SELECT item_id FROM im_std_cost_line WHERE header_id = $1)`,
    [h.id, h.posted_at])).rows[0].docs;

// ต้นทุนมาตรฐานของสินค้าถูกเปลี่ยนต่อจากใบนี้ (ใบอื่นที่โพสต์ภายหลัง)
const laterRevision = async (db, h) => (await db.query(`
    SELECT string_agg(DISTINCT o.doc_no, ', ') AS docs
      FROM im_std_cost o JOIN im_std_cost_line ol ON ol.header_id = o.id
     WHERE o.id <> $1 AND o.status = 'Posted' AND o.posted_at > $2
       AND ol.item_id IN (SELECT item_id FROM im_std_cost_line WHERE header_id = $1)`, [h.id, h.posted_at])).rows[0].docs;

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
            const rev = await laterRevision(db, h);
            if (rev) {
                const b = blk('LATER_REVISION', `มีใบปรับต้นทุนมาตรฐานของสินค้าเดียวกันที่โพสต์ภายหลัง (${rev}) ถอยหรือยกเลิกใบนั้นก่อน`, rev);
                out.reverse_block = b; out.void_block = b;
                break;
            }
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
    const lines = await loadLines(db, id);
    if (!['Posted', 'Void'].includes(h.status)) {
        for (const l of lines) {
            const s = await itemState(db, l.item_id);
            l.cur_qty = r4(s.qty); l.cur_value = s.value; l.cur_std = s.std;
            l.calc_delta = planItem(s, Number(l.new_cost)).delta;
            try { checkItem(s.item); } catch (e) { l.calc_error = e.message; }
        }
    }
    return { ...h, lines, warehouses: await loadWh(db, id), approvals: await DA.loadApprovals(db, KIND, Number(id)), ...(await computeBlocks(db, h)),
        reverse_history: await getReverseHistory(db, 'im_std_cost', id) };
};

const fetchDoc = async (req, res) => {
    try {
        await ensureStdCostSchema(req.dbPool);
        await DA.ensureDocApprovalSchema(req.dbPool);
        const d = await fullDoc(req.dbPool, req.params.id);
        if (!d) return res.status(404).json({ message: 'ไม่พบใบปรับต้นทุนมาตรฐาน' });
        res.json(d);
    } catch (e) { console.error('std_cost doc:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── บันทึกร่าง ──────────────────────────────────────────────────────────────
const writeLines = async (client, id, lines) => {
    if (!Array.isArray(lines) || !lines.length) throw err(400, 'ต้องมีรายการอย่างน้อย 1 รายการ');
    await client.query(`DELETE FROM im_std_cost_line WHERE header_id = $1`, [id]);
    const seen = new Set();
    let n = 1;
    for (const l of lines) {
        const itemId = parseInt(l.item_id, 10);
        if (!itemId) throw err(400, 'รายการสินค้าไม่ถูกต้อง');
        if (seen.has(itemId)) throw err(400, 'สินค้าซ้ำในใบเดียวกัน');
        seen.add(itemId);
        const s = await itemState(client, itemId);
        checkItem(s.item);
        const c = Number(l.new_cost);
        if (l.new_cost == null || l.new_cost === '' || !Number.isFinite(c) || c < 0) throw err(400, `${s.item.item_code}: กรุณากรอกต้นทุนมาตรฐานใหม่`);
        if (Math.abs(c - s.std) < 0.00005) throw err(400, `${s.item.item_code}: ต้นทุนมาตรฐานใหม่เท่ากับปัจจุบัน`);
        await client.query(`INSERT INTO im_std_cost_line (header_id, line_no, item_id, new_cost, reason) VALUES ($1,$2,$3,$4,$5)`,
            [id, n++, itemId, r4(c), `${l.reason ?? ''}`.trim() || null]);
    }
};

const txn = async (req, res, work, status = 200) => {
    const client = await req.dbPool.connect();
    try {
        await ensureStdCostSchema(client);
        await DA.ensureDocApprovalSchema(client);
        await client.query('BEGIN');
        const id = await work(client);
        await client.query('COMMIT');
        res.status(status).json(await fullDoc(req.dbPool, id));
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error('std_cost:', e);
        res.status(httpStatus(e)).json({ message: e.message });
    } finally { client.release(); }
};

const createDoc = (req, res) => txn(req, res, async (client) => {
    const b = req.body || {};
    const user = req.headers.username || null;
    const doc = (await client.query(`SELECT id, doc_code, sys_doc_type FROM sa_module_document WHERE id = $1 AND is_active = true`, [b.doc_id])).rows[0];
    if (!doc || doc.sys_doc_type !== SYS_DOC_TYPE) throw err(400, 'กรุณาเลือกประเภทเอกสารปรับต้นทุนมาตรฐาน');
    if (!b.doc_date) throw err(400, 'กรุณาระบุวันที่');
    const docDate = `${b.doc_date}`.slice(0, 10);
    const docNo = await im().generateDocNo(client, doc.id, docDate, b.branch_id || null);
    if (!docNo) throw err(400, 'ออกเลขที่อัตโนมัติไม่ได้ ตรวจการตั้งเลขที่ของประเภทเอกสาร');
    const id = (await client.query(`
        INSERT INTO im_std_cost (doc_id, doc_code, doc_no, doc_date, branch_id, description, created_by, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING id`,
        [doc.id, doc.doc_code, docNo, docDate, b.branch_id || null, `${b.description ?? ''}`.trim() || null, user])).rows[0].id;
    await writeLines(client, id, b.lines);
    return id;
}, 201);

const updateDoc = (req, res) => txn(req, res, async (client) => {
    const b = req.body || {};
    const h = (await client.query(`SELECT * FROM im_std_cost WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!h) throw err(404, 'ไม่พบใบปรับต้นทุนมาตรฐาน');
    if (h.status !== 'Draft') throw err(400, 'แก้ไขได้เฉพาะใบที่เป็นร่าง');
    if (!b.doc_date) throw err(400, 'กรุณาระบุวันที่');
    await client.query(`UPDATE im_std_cost SET doc_date = $1, branch_id = $2, description = $3, updated_by = $4, updated_at = NOW() WHERE id = $5`,
        [`${b.doc_date}`.slice(0, 10), b.branch_id || null, `${b.description ?? ''}`.trim() || null, req.headers.username || null, h.id]);
    await writeLines(client, h.id, b.lines);
    return h.id;
});

// ── อนุมัติ ─────────────────────────────────────────────────────────────────
const lockHeader = async (client, id) => {
    const h = (await client.query(`SELECT * FROM im_std_cost WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!h) throw err(404, 'ไม่พบใบปรับต้นทุนมาตรฐาน');
    h.doc_date = ymd(h.doc_date);
    return h;
};

const planAll = async (db, h, { lock = false } = {}) => {
    const lines = await loadLines(db, h.id);
    if (!lines.length) throw err(400, 'ไม่มีรายการ');
    const plans = [];
    for (const l of lines) {
        const state = await itemState(db, l.item_id, { lock });
        checkItem(state.item);
        plans.push({ line: l, state, newCost: Number(l.new_cost), ...planItem(state, Number(l.new_cost)) });
    }
    return plans;
};

// รายการบัญชีต่อคลัง: Map(warehouse_id → lines)
const buildJournals = async (db, h, plans) => {
    const setup = await fetchSetupByDocCode(db, h.doc_code);
    if (!setup) throw err(400, `ยังไม่ได้ตั้งค่าบัญชีของประเภทเอกสาร ${h.doc_code} (หน้าตั้งค่าบัญชี IM)`);
    const counter = Number(setup.variance_account_id) || null;
    const byWh = new Map();
    for (const p of plans) {
        for (const [wh, d] of p.byWh.entries()) {
            if (Math.abs(d) < 0.005) continue;
            if (!counter) throw err(400, `ตั้ง "บัญชีผลต่าง" (ผลต่างจากการปรับต้นทุนมาตรฐาน) ของประเภทเอกสาร ${h.doc_code} ที่หน้าตั้งค่าบัญชี IM`);
            const inv = await im().resolveInventoryAccount(db, p.state.item.id, wh, setup.inventory_account_id);
            const m = byWh.get(wh) || new Map();
            const add = (acc, amt) => m.set(acc, r2((m.get(acc) || 0) + amt));
            add(inv, d); add(counter, -d);
            byWh.set(wh, m);
        }
    }
    const desc = `ปรับต้นทุนมาตรฐาน ${h.doc_no}`;
    const out = new Map();
    for (const [wh, m] of byWh.entries()) {
        const lines = [...m.entries()].filter(([, v]) => Math.abs(v) >= 0.005)
            .map(([acc, v]) => ({ account_id: acc, description: desc, debit_lc: v > 0 ? v : 0, credit_lc: v < 0 ? -v : 0 }))
            .sort((a, b) => b.debit_lc - a.debit_lc);
        if (lines.length) out.set(wh, lines);
    }
    return { setup, journals: out };
};

const submitDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Draft') throw err(400, 'ส่งขออนุมัติได้เฉพาะใบที่เป็นร่าง');
    await buildJournals(client, h, await planAll(client, h));
    const user = req.headers.username || null;
    const q = await DA.buildQueue(client, { kind: KIND, recordId: h.id, menuId: req.body?.menu_id, docCode: h.doc_code });
    const st = q.count === 0 ? 'Approved' : 'Submitted';
    await client.query(`UPDATE im_std_cost SET status = $1::varchar, approval_mode = $2, submitted_at = NOW(), submitted_by = $3::varchar,
                               approved_at = CASE WHEN $1::varchar = 'Approved' THEN NOW() END, approved_by = CASE WHEN $1::varchar = 'Approved' THEN $3::varchar END,
                               updated_by = $3, updated_at = NOW() WHERE id = $4`, [st, q.mode, user, h.id]);
    return h.id;
});

const approveDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Submitted') throw err(400, 'อนุมัติได้เฉพาะใบที่รออนุมัติ');
    const done = await DA.approveStep(client, { kind: KIND, recordId: h.id, userId: Number(req.headers.userid) || null, mode: h.approval_mode, remarks: req.body?.remarks });
    if (done) await client.query(`UPDATE im_std_cost SET status = 'Approved', approved_at = NOW(), approved_by = $1, updated_by = $1, updated_at = NOW() WHERE id = $2`, [req.headers.username || null, h.id]);
    return h.id;
});

const rejectDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Submitted') throw err(400, 'ไม่อนุมัติได้เฉพาะใบที่รออนุมัติ');
    await DA.rejectStep(client, { kind: KIND, recordId: h.id, userId: Number(req.headers.userid) || null, remarks: req.body?.remarks });
    await client.query(`UPDATE im_std_cost SET status = 'Draft', updated_by = $1, updated_at = NOW() WHERE id = $2`, [req.headers.username || null, h.id]);
    return h.id;
});

const fetchMyPending = async (req, res) => {
    const userId = Number(req.headers.userid);
    if (!userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    try {
        await ensureStdCostSchema(req.dbPool);
        await DA.ensureDocApprovalSchema(req.dbPool);
        const r = await req.dbPool.query(`
            SELECT h.id, h.doc_no, h.doc_date, NULL::text AS warehouse_name_th, h.description, h.submitted_by,
                   (SELECT COUNT(*) FROM im_std_cost_line l WHERE l.header_id = h.id)::numeric AS total_amount
              FROM im_std_cost h
             WHERE h.status = 'Submitted' AND ${DA.myTurnSql('h', '$1', '$2')}
             ORDER BY h.submitted_at DESC NULLS LAST, h.id DESC`, [KIND, userId]);
        res.json(r.rows);
    } catch (e) { console.error('std_cost my_pending:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── ตัวอย่าง / โพสต์ ────────────────────────────────────────────────────────
const glLines = async (db, gid) => gid ? (await db.query(`SELECT account_id, description, debit_lc, credit_lc FROM gl_entry_detail WHERE header_id = $1 ORDER BY line_no`, [gid])).rows : [];

const previewJournal = async (req, res) => {
    try {
        await ensureStdCostSchema(req.dbPool);
        const h = (await req.dbPool.query(`SELECT * FROM im_std_cost WHERE id = $1`, [req.params.id])).rows[0];
        if (!h) return res.status(404).json({ message: 'ไม่พบใบปรับต้นทุนมาตรฐาน' });
        h.doc_date = ymd(h.doc_date);
        if (['Posted', 'Void'].includes(h.status)) {
            const all = [], voids = [];
            for (const w of await loadWh(req.dbPool, h.id)) {
                const t = w.im_transaction_id ? (await req.dbPool.query(`SELECT gl_entry_id FROM im_transaction WHERE id = $1`, [w.im_transaction_id])).rows[0] : null;
                all.push(...await glLines(req.dbPool, t?.gl_entry_id));
                voids.push(...await glLines(req.dbPool, w.void_gl_entry_id));
            }
            return res.json({ posted: true, journal: await CA.journalJson(req.dbPool, all), void_journal: voids.length ? await CA.journalJson(req.dbPool, voids) : null });
        }
        const { journals } = await buildJournals(req.dbPool, h, await planAll(req.dbPool, h));
        res.json({ posted: false, journal: await CA.journalJson(req.dbPool, [...journals.values()].flat()) });
    } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

const postDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Approved') throw err(400, 'โพสต์ได้เฉพาะใบที่อนุมัติแล้ว');
    const user = req.headers.username || null;
    const periodId = await CA.openPeriodFor(client, h.doc_date);
    const plans = await planAll(client, h, { lock: true });
    const { setup, journals } = await buildJournals(client, h, plans);
    // ตีมูลค่าคงเหลือ + log + ต้นทุนมาตรฐานใหม่ของสินค้า
    const whDelta = new Map();
    const detailRows = new Map(); // wh → [{item, qty, before, delta, avgBefore, newCost}]
    for (const p of plans) {
        for (const r of p.state.rows) {
            if (Math.abs(p.newCost - r.cost) < 0.000001) continue;
            await client.query(`UPDATE im_stock_balance SET avg_unit_cost = $1, updated_at = NOW(), updated_by = $3 WHERE id = $2`, [p.newCost, r.id, user]);
            await client.query(`INSERT INTO im_std_cost_log (header_id, line_id, target, target_id, qty, old_cost, new_cost, phase) VALUES ($1,$2,'BALANCE',$3,$4,$5,$6,'POST')`,
                [h.id, p.line.id, r.id, r.qty, r.cost, p.newCost]);
        }
        await client.query(`UPDATE im_item SET standard_cost = $1, updated_at = NOW() WHERE id = $2`, [p.newCost, p.state.item.id]);
        await client.query(`UPDATE im_std_cost_line SET old_cost = $1, qty = $2, value_before = $3, value_delta = $4 WHERE id = $5`,
            [p.state.std, p.state.qty, p.state.value, p.delta, p.line.id]);
        for (const [wh, d] of p.byWh.entries()) {
            whDelta.set(wh, r2((whDelta.get(wh) || 0) + d));
            const whRows = p.state.rows.filter((r) => Number(r.warehouse_id) === wh);
            const q = whRows.reduce((s, r) => s + r.qty, 0);
            const v = r2(whRows.reduce((s, r) => s + r.qty * r.cost, 0));
            if (!detailRows.has(wh)) detailRows.set(wh, []);
            detailRows.get(wh).push({ item: p.state.item, qty: q, before: v, delta: d, avgBefore: q > 0 ? r4(v / q) : 0, newCost: p.newCost });
        }
    }
    // เอกสาร IM ระบบ + รายการบัญชีต่อคลัง (ใช้เลขที่ GL เดิมเมื่อถอยแล้วโพสต์ใหม่)
    const kept = (h.kept_gl_doc_nos || '').split(',').map((x) => x.trim()).filter(Boolean);
    await client.query(`DELETE FROM im_std_cost_wh WHERE header_id = $1`, [h.id]);
    for (const [wh, d] of whDelta.entries()) {
        const rows = detailRows.get(wh) || [];
        if (!rows.some((x) => Math.abs(x.delta) >= 0.005)) continue;
        const whRow = (await client.query(`SELECT branch_id FROM im_warehouse WHERE id = $1`, [wh])).rows[0];
        const imId = (await client.query(`
            INSERT INTO im_transaction (doc_id, doc_no, doc_code, doc_date, period_id, warehouse_id, description, status, total_qty, total_value_lc, branch_id, created_by, updated_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,'Posted',0,$8,$9,$10,$10) RETURNING id`,
            [h.doc_id, h.doc_no, h.doc_code, h.doc_date, periodId, wh, h.description || 'ปรับต้นทุนมาตรฐาน', d, h.branch_id || whRow?.branch_id || null, user])).rows[0].id;
        let n = 1;
        for (const x of rows) {
            if (Math.abs(x.delta) < 0.005) continue;
            await client.query(`
                INSERT INTO im_transaction_detail (header_id, line_no, item_id, item_code, item_name, system_qty, counted_qty, qty, unit_cost, total_value_lc,
                                                   balance_qty_before, balance_avg_cost_before, description, gl_mode)
                VALUES ($1,$2,$3,$4,$5,$6,$6,0,$7,$8,$6,$9,$10,'PERPETUAL')`,
                [imId, n++, x.item.id, x.item.item_code, x.item.item_name_th, x.qty, x.newCost, x.delta, x.avgBefore, `ต้นทุนมาตรฐาน ${x.avgBefore} -> ${x.newCost}`]);
        }
        const lines = journals.get(wh);
        if (lines) {
            const hh = { ...h, branch_id: h.branch_id || whRow?.branch_id || null };
            const gid = await CA.insertGl(client, { setup, h: hh, lines, docDate: h.doc_date, periodId, imId,
                description: `ปรับต้นทุนมาตรฐาน ${h.doc_no}${h.description ? ` ${h.description}` : ''}`, keptNo: kept.shift() || null });
            await client.query(`UPDATE im_transaction SET gl_entry_id = $1 WHERE id = $2`, [gid, imId]);
        }
        await client.query(`INSERT INTO im_std_cost_wh (header_id, warehouse_id, im_transaction_id, value_delta) VALUES ($1,$2,$3,$4)`, [h.id, wh, imId, d]);
    }
    await client.query(`UPDATE im_std_cost SET status = 'Posted', kept_gl_doc_nos = NULL, posted_at = NOW(), posted_by = $1, updated_by = $1, updated_at = NOW() WHERE id = $2`, [user, h.id]);
    return h.id;
});

// ── ถอย / ยกเลิก / ลบ ───────────────────────────────────────────────────────
const reasonAction = (kind, label, work) => async (req, res) => {
    const reason = reasonOf(req);
    if (!reason) return sendErr(res, 400, `กรุณาระบุเหตุผล${label}`);
    const client = await req.dbPool.connect();
    try {
        await ensureStdCostSchema(client);
        await DA.ensureDocApprovalSchema(client);
        await client.query('BEGIN');
        const h = await lockHeader(client, req.params.id);
        const b = (await computeBlocks(client, h))[kind];
        if (b) { await client.query('ROLLBACK'); return sendErr(res, 400, b.message, { code: b.code, ref: b.ref }); }
        const user = req.headers.username || null;
        const to = await work(client, h, { reason, user });
        await logReverse(client, { sysModule: '31', tableName: 'im_std_cost', recordId: Number(h.id), docNo: h.doc_no, fromStatus: h.status, toStatus: to, reason, userId: userIdOf(req) });
        await client.query('COMMIT');
        if (to === 'Deleted') return res.json({ message: 'Deleted' });
        res.json(await fullDoc(req.dbPool, h.id));
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error(`std_cost ${kind}:`, e);
        sendErr(res, httpStatus(e), e.message);
    } finally { client.release(); }
};

// Posted → Draft: คืนต้นทุนตรงตัวจาก log + ต้นทุนมาตรฐานเดิม แล้วลบเอกสาร IM + รายการบัญชี (เก็บเลขที่ GL ไว้ใช้ซ้ำ)
const undoPost = async (client, h, user) => {
    const logs = (await client.query(`SELECT * FROM im_std_cost_log WHERE header_id = $1 AND phase = 'POST' ORDER BY id DESC`, [h.id])).rows;
    for (const g of logs) await client.query(`UPDATE im_stock_balance SET avg_unit_cost = $1, updated_at = NOW(), updated_by = $3 WHERE id = $2`, [g.old_cost, g.target_id, user]);
    await client.query(`DELETE FROM im_std_cost_log WHERE header_id = $1`, [h.id]);
    for (const l of await loadLines(client, h.id)) {
        if (l.old_cost != null) await client.query(`UPDATE im_item SET standard_cost = $1, updated_at = NOW() WHERE id = $2`, [l.old_cost, l.item_id]);
    }
    const kept = [];
    for (const w of await loadWh(client, h.id)) {
        if (!w.im_transaction_id) continue;
        const t = (await client.query(`SELECT gl_entry_id FROM im_transaction WHERE id = $1`, [w.im_transaction_id])).rows[0];
        if (t?.gl_entry_id) {
            const no = (await client.query(`SELECT doc_no FROM gl_entry_header WHERE id = $1`, [t.gl_entry_id])).rows[0]?.doc_no;
            if (no) kept.push(no);
            await client.query(`UPDATE im_transaction SET gl_entry_id = NULL WHERE id = $1`, [w.im_transaction_id]);
            await client.query(`DELETE FROM gl_entry_header WHERE id = $1`, [t.gl_entry_id]);
        }
        await client.query(`DELETE FROM im_transaction WHERE id = $1`, [w.im_transaction_id]);
    }
    await client.query(`DELETE FROM im_std_cost_wh WHERE header_id = $1`, [h.id]);
    await client.query(`UPDATE im_std_cost_line SET old_cost = NULL, qty = NULL, value_before = NULL, value_delta = NULL WHERE header_id = $1`, [h.id]);
    return kept.length ? kept.join(',') : null;
};

const reverseDoc = reasonAction('reverse_block', 'การถอยเอกสาร', async (client, h, { user }) => {
    const kept = h.status === 'Posted' ? await undoPost(client, h, user) : null;
    await DA.skipPending(client, KIND, h.id);
    await client.query(`
        UPDATE im_std_cost SET status = 'Draft', kept_gl_doc_nos = COALESCE($1, kept_gl_doc_nos), submitted_at = NULL, submitted_by = NULL,
               approved_at = NULL, approved_by = NULL, posted_at = NULL, posted_by = NULL, updated_by = $2, updated_at = NOW() WHERE id = $3`, [kept, user, h.id]);
    return 'Draft';
});

// Posted → Void: กลับไปใช้ต้นทุนมาตรฐานเดิม ณ วันนี้ กับคงเหลือปัจจุบัน + รายการบัญชีกลับรายการต่อคลัง (ยอดตามคงเหลือวันนี้)
const voidDoc = reasonAction('void_block', 'การยกเลิก', async (client, h, { reason, user }) => {
    const voidDate = todayYmd();
    const periodId = await CA.openPeriodFor(client, voidDate);
    const lines = await loadLines(client, h.id);
    const setup = await fetchSetupByDocCode(client, h.doc_code);
    const counter = Number(setup?.variance_account_id) || null;
    const whLines = new Map();
    for (const l of lines) {
        const s = await itemState(client, l.item_id, { lock: true });
        if (Math.abs(s.std - Number(l.new_cost)) >= 0.00005) throw err(400, `${s.item.item_code}: ต้นทุนมาตรฐานปัจจุบัน (${s.std}) ไม่ใช่ค่าของใบนี้แล้ว ยกเลิกไม่ได้`);
        const back = Number(l.old_cost);
        const plan = planItem(s, back);
        for (const r of s.rows) {
            if (Math.abs(back - r.cost) < 0.000001) continue;
            await client.query(`UPDATE im_stock_balance SET avg_unit_cost = $1, updated_at = NOW(), updated_by = $3 WHERE id = $2`, [back, r.id, user]);
            await client.query(`INSERT INTO im_std_cost_log (header_id, line_id, target, target_id, qty, old_cost, new_cost, phase) VALUES ($1,$2,'BALANCE',$3,$4,$5,$6,'VOID')`,
                [h.id, l.id, r.id, r.qty, r.cost, back]);
        }
        await client.query(`UPDATE im_item SET standard_cost = $1, updated_at = NOW() WHERE id = $2`, [back, l.item_id]);
        for (const [wh, d] of plan.byWh.entries()) {
            if (Math.abs(d) < 0.005) continue;
            if (!counter) throw err(400, `ตั้ง "บัญชีผลต่าง" ของประเภทเอกสาร ${h.doc_code} ที่หน้าตั้งค่าบัญชี IM`);
            const inv = await im().resolveInventoryAccount(client, l.item_id, wh, setup.inventory_account_id);
            const m = whLines.get(wh) || new Map();
            m.set(inv, r2((m.get(inv) || 0) + d));
            m.set(counter, r2((m.get(counter) || 0) - d));
            whLines.set(wh, m);
        }
    }
    const whs = await loadWh(client, h.id);
    for (const w of whs) {
        const t = w.im_transaction_id ? (await client.query(`SELECT * FROM im_transaction WHERE id = $1 FOR UPDATE`, [w.im_transaction_id])).rows[0] : null;
        const orig = t?.gl_entry_id ? (await client.query(`SELECT doc_id FROM gl_entry_header WHERE id = $1`, [t.gl_entry_id])).rows[0] : null;
        const m = whLines.get(Number(w.warehouse_id));
        whLines.delete(Number(w.warehouse_id));
        let revId = null;
        const lns = m ? [...m.entries()].filter(([, v]) => Math.abs(v) >= 0.005)
            .map(([acc, v]) => ({ account_id: acc, description: `[ยกเลิก] ปรับต้นทุนมาตรฐาน ${h.doc_no}`, debit_lc: v > 0 ? v : 0, credit_lc: v < 0 ? -v : 0 })) : [];
        if (lns.length && (orig?.doc_id || setup?.gl_doc_id)) {
            revId = await CA.insertGl(client, { setup: { gl_doc_id: orig?.doc_id || setup.gl_doc_id }, h, lines: lns, docDate: voidDate, periodId, imId: t?.id || null,
                description: `[ยกเลิก ${h.doc_no}] ${reason}` });
        }
        if (t) {
            await client.query(`UPDATE im_transaction SET status = 'Void', void_reason = $1, voided_by = $2, voided_at = NOW(), void_date = $3, void_gl_entry_id = $4, updated_by = $2, updated_at = NOW() WHERE id = $5`,
                [reason, user, voidDate, revId, t.id]);
        }
        await client.query(`UPDATE im_std_cost_wh SET void_gl_entry_id = $1 WHERE id = $2`, [revId, w.id]);
    }
    // คลังที่มีคงเหลือวันนี้แต่ไม่มีตอนโพสต์ (รับเข้าหลังโพสต์ที่ต้นทุนใหม่) — รายการบัญชีแยก
    for (const [wh, m] of whLines.entries()) {
        const lns = [...m.entries()].filter(([, v]) => Math.abs(v) >= 0.005)
            .map(([acc, v]) => ({ account_id: acc, description: `[ยกเลิก] ปรับต้นทุนมาตรฐาน ${h.doc_no}`, debit_lc: v > 0 ? v : 0, credit_lc: v < 0 ? -v : 0 }));
        if (!lns.length || !setup?.gl_doc_id) continue;
        const revId = await CA.insertGl(client, { setup, h, lines: lns, docDate: voidDate, periodId, imId: null, description: `[ยกเลิก ${h.doc_no}] ${reason}` });
        await client.query(`INSERT INTO im_std_cost_wh (header_id, warehouse_id, im_transaction_id, value_delta, void_gl_entry_id) VALUES ($1,$2,NULL,0,$3)`, [h.id, wh, revId]);
    }
    await client.query(`UPDATE im_std_cost SET status = 'Void', void_reason = $1, voided_by = $2, voided_at = NOW(), void_date = $3, updated_by = $2, updated_at = NOW() WHERE id = $4`,
        [reason, user, voidDate, h.id]);
    return 'Void';
});

const deleteDoc = reasonAction('delete_block', 'การลบ', async (client, h, { user }) => {
    await client.query(`UPDATE im_std_cost SET status = 'Deleted', updated_by = $1, updated_at = NOW() WHERE id = $2`, [user, h.id]);
    return 'Deleted';
});

// ใช้จากหน้าสินค้า (imItemController): แก้ต้นทุนมาตรฐานเมื่อมีคงเหลือไม่ได้
const onHandQty = async (db, itemId) => Number((await db.query(`SELECT COALESCE(SUM(qty_on_hand), 0) AS q FROM im_stock_balance WHERE item_id = $1 AND qty_on_hand > 0`, [itemId])).rows[0].q);

module.exports = {
    SYS_DOC_TYPE, KIND, ensureStdCostSchema, onHandQty,
    fetchItemInfo, fetchDocs, fetchDoc, fetchMyPending, createDoc, updateDoc, submitDoc, approveDoc, rejectDoc,
    previewJournal, postDoc, reverseDoc, voidDoc, deleteDoc,
};
