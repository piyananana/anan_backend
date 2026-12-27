// controllers/im/imRecostController.js — ใบคำนวณต้นทุนใหม่ (ระยะ C2 ขั้นที่ 3 ของงานต้นทุนสินค้า, user 2026-12-23 "ทำตามที่แนะนำ")
//
// เอกสารลงย้อนวันที่ทำให้ต้นทุนจ่ายของสินค้า AVG ที่คิดไปก่อนแล้วไม่ตรงกับลำดับวันที่ — ใบนี้คิดใหม่ (utils/imRecost.js)
// แล้วลงรายการปรับปรุงแยก ไม่แก้เอกสารเดิม (C-2):
//   ต่อสินค้า × คลัง: มูลค่าคงเหลือเปลี่ยนเท่าผลรวมผลต่างของบรรทัด → ต้นทุนเฉลี่ยของคลังใหม่ (ทุกตำแหน่ง/ล็อต)
//   ต่อคลัง: เอกสาร IM ระบบ sys '79' (จำนวน 0 มูลค่า = ผลต่าง แยกบรรทัด Perpetual / Periodic)
//   รายการบัญชีเฉพาะบรรทัด Perpetual: สินค้าคงคลัง ± ผลต่าง / บัญชีฝั่งตรงข้ามของบรรทัด (ต้นทุนขาย ฯลฯ แก้ได้ตอนร่าง)
//     โอน: สินค้าคงคลังของคลังต้นทาง/ปลายทาง (อยู่ในรายการบัญชีของคลังต้นทาง) ส่วนที่ไม่สมดุลลง "บัญชีผลต่าง" ของประเภทเอกสาร
// บันทึก = คิดใหม่และเก็บบรรทัด · โพสต์ = คิดใหม่อีกครั้ง ถ้าไม่ตรงกับที่บันทึก (มีการเคลื่อนไหวเพิ่ม) ให้คำนวณใหม่ก่อน (STALE)
// ถอยเป็นร่าง: คืนต้นทุนตรงตัวจาก log เมื่อยังไม่มีการเคลื่อนไหวของสินค้าในใบหลังโพสต์ · ยกเลิก: กลับรายการ ณ วันนี้กับคงเหลือปัจจุบัน
// สถานะ Draft → Submitted → Approved → Posted / Void / Deleted (utils/docApproval.js kind IM_RECOST)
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
const RC = require('../../utils/imRecost');
const AVGWH = require('../../utils/imAvgWarehouse');

const KIND = 'IM_RECOST';
const SYS_DOC_TYPE = '79';
const im = () => require('./imTransactionController');
const r2 = (n) => { const v = Math.round((Number(n) || 0) * 100 + (n >= 0 ? 1e-9 : -1e-9)) / 100; return v === 0 ? 0 : v; };
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const EPS = 0.0000005;
const keyOf = (l) => `${l.src_detail_id}|${l.side}|${l.warehouse_id}`;

const ensureRecostSchema = makeEnsureOnce([['im_recost_wh', 'void_gl_entry_id'], ['im_recost_line', 'costing'], ['im_recost_log', 'new_qty']], async (db) => {
    await im().ensureImTransactionTable(db);
    await require('../../utils/imBackdate').ensureBackdateColumns(db);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_recost (
            id               SERIAL PRIMARY KEY,
            doc_id           INTEGER NOT NULL REFERENCES sa_module_document(id),
            doc_code         VARCHAR(20),
            doc_no           VARCHAR(30) NOT NULL,
            doc_date         DATE NOT NULL,
            from_date        DATE NOT NULL,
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
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_im_recost_doc_no ON im_recost (doc_id, doc_no)`);
    // บรรทัด = บรรทัดเอกสารสินค้าเดิมที่ต้นทุนเปลี่ยน (side MAIN = คลังของเอกสาร, IN = ฝั่งปลายทางของการโอน)
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_recost_line (
            id                 SERIAL PRIMARY KEY,
            header_id          INTEGER NOT NULL REFERENCES im_recost(id) ON DELETE CASCADE,
            line_no            INTEGER NOT NULL,
            item_id            INTEGER NOT NULL REFERENCES im_item(id),
            warehouse_id       INTEGER NOT NULL,
            src_txn_id         INTEGER NOT NULL,
            src_detail_id      INTEGER NOT NULL,
            src_doc_no         VARCHAR(60),
            src_doc_date       DATE,
            src_sys_doc_type   VARCHAR(5),
            src_warehouse_id   INTEGER,
            side               VARCHAR(5) NOT NULL DEFAULT 'MAIN',
            gl_mode            VARCHAR(12),
            qty                NUMERIC(20,6),
            book_value         NUMERIC(18,2),
            new_value          NUMERIC(18,2),
            diff               NUMERIC(18,2),
            book_unit          NUMERIC(18,4),
            new_unit           NUMERIC(18,4),
            counter_account_id INTEGER)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_im_recost_line_header ON im_recost_line(header_id)`);
    // รับผลผลิต: ใบสั่งผลิต + ส่วนโสหุ้ย % ของผลต่าง (ลงบัญชีโสหุ้ยที่ปันเข้างานของใบสั่งผลิต)
    await db.query(`ALTER TABLE im_recost_line ADD COLUMN IF NOT EXISTS ref_mo_id INTEGER`);
    await db.query(`ALTER TABLE im_recost_line ADD COLUMN IF NOT EXISTS oh_diff NUMERIC(18,2)`);
    // FIFO: บรรทัดของสินค้า FIFO + log จำนวนคงเหลือของชั้นต้นทุน (target LAYER) สำหรับถอย/ยกเลิกตรงตัว
    await db.query(`ALTER TABLE im_recost_line ADD COLUMN IF NOT EXISTS costing VARCHAR(10)`);
    for (const col of ["target VARCHAR(10) NOT NULL DEFAULT 'BALANCE'", 'old_qty NUMERIC(20,6)', 'new_qty NUMERIC(20,6)']) {
        await db.query(`ALTER TABLE im_recost_log ADD COLUMN IF NOT EXISTS ${col}`);
    }
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_recost_wh (
            id                SERIAL PRIMARY KEY,
            header_id         INTEGER NOT NULL REFERENCES im_recost(id) ON DELETE CASCADE,
            warehouse_id      INTEGER NOT NULL,
            im_transaction_id INTEGER,
            value_delta       NUMERIC(18,2),
            void_gl_entry_id  INTEGER)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_recost_log (
            id         SERIAL PRIMARY KEY,
            header_id  INTEGER NOT NULL REFERENCES im_recost(id) ON DELETE CASCADE,
            target_id  INTEGER NOT NULL,
            qty        NUMERIC(20,6),
            old_cost   NUMERIC(18,6),
            new_cost   NUMERIC(18,6),
            phase      VARCHAR(10) NOT NULL DEFAULT 'POST',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
});

// ── บัญชีฝั่งตรงข้ามเริ่มต้นของบรรทัด ──────────────────────────────────────
// บัญชีของบรรทัด (เบิกใช้ / บัญชีปรับมูลค่าของใบปรับมูลค่า) → เบิก/รับผลิต: WIP ของใบสั่งผลิต (ปิดแล้ว = บัญชีผลต่าง) → ใบปรับมูลค่า: บัญชีผลต่างของประเภทเอกสาร → สินค้า → หมวด → ต้นทุนขายของประเภทเอกสาร → บัญชีเริ่มต้นของบริษัท
const defaultCounters = async (db, lines) => {
    const setupCache = new Map();
    const setupOf = async (code) => {
        if (!setupCache.has(code)) setupCache.set(code, await fetchSetupByDocCode(db, code).catch(() => null));
        return setupCache.get(code);
    };
    // ใบสั่งผลิตที่ปิดแล้ว: WIP ถูกโอนไปบัญชีผลต่างแล้ว → ใช้บัญชีผลต่างของใบสั่งผลิต · ยังไม่ปิด → WIP
    const moWip = new Map();
    const wipOf = async (moId) => {
        if (!moId) return null;
        if (!moWip.has(moId)) {
            const s = await require('../mo/moGlAccountSetupController').fetchMoGlSetup(db, moId).catch(() => null);
            const st = (await db.query(`SELECT status FROM mo_header WHERE id = $1`, [moId])).rows[0]?.status;
            moWip.set(moId, Number(st === 'Closed' ? s?.variance_account_id : s?.wip_account_id) || null);
        }
        return moWip.get(moId);
    };
    const company = (await db.query(`SELECT cogs_account_id FROM im_accounting_setting ORDER BY id LIMIT 1`).catch(() => ({ rows: [] }))).rows[0] || {};
    const itemAcc = new Map((await db.query(`
        SELECT i.id, COALESCE(i.cogs_account_id, c.cogs_account_id) AS cogs FROM im_item i LEFT JOIN im_item_category c ON c.id = i.category_id
         WHERE i.id = ANY($1::int[])`, [[...new Set(lines.map((l) => l.item_id))]])).rows.map((r) => [r.id, Number(r.cogs) || null]));
    for (const l of lines) {
        if (l.src_sys_doc_type === '70') { l.counter_account_id = null; continue; } // โอน: สินค้าคงคลังทั้งสองฝั่ง
        const s = await setupOf(l.src_doc_code);
        l.counter_account_id = Number(l.line_account_id)
            || (['90', '95'].includes(l.src_sys_doc_type) ? (await wipOf(l.ref_mo_id)) || Number(s?.wip_account_id) : 0)
            || (l.src_sys_doc_type === '75' ? Number(s?.variance_account_id) : 0)
            || itemAcc.get(l.item_id) || Number(s?.cogs_account_id) || Number(company.cogs_account_id) || null;
    }
};

// ผลคำนวณ → บรรทัดที่จะเก็บ (เฉพาะผลต่าง ≥ 0.01)
const linesFromCompute = (res) => {
    const out = [];
    for (const g of res.groups) {
        for (const l of g.lines) {
            if (Math.abs(l.diff) < 0.005) continue;
            out.push({
                item_id: g.item_id, item_code: g.item_code, item_name_th: g.item_name_th, item_name_en: g.item_name_en,
                warehouse_id: g.warehouse_id, warehouse_code: g.warehouse_code,
                src_txn_id: l.txn_id, src_detail_id: l.detail_id, src_doc_no: l.doc_no, src_doc_code: l.doc_code, src_doc_date: l.doc_date,
                src_sys_doc_type: l.sys_doc_type, src_warehouse_id: l.src_warehouse_id, side: l.side, gl_mode: l.gl_mode,
                qty: l.qty, book_value: l.book_value, new_value: l.new_value, diff: l.diff, book_unit: l.book_unit, new_unit: l.new_unit,
                line_account_id: l.line_account_id, ref_mo_id: l.ref_mo_id || null, oh_diff: l.oh_diff || 0, costing: g.costing || l.costing || 'AVG',
            });
        }
    }
    return out;
};

const computeLines = async (db, fromDate) => {
    const res = await RC.computeRecost(db, { fromDate });
    const lines = linesFromCompute(res);
    await defaultCounters(db, lines);
    return { res, lines };
};

// POST /im_recost/propose { from_date } — ตัวอย่างผลกระทบ (อ่านอย่างเดียว) + บัญชีฝั่งตรงข้ามเริ่มต้น
const propose = async (req, res) => {
    try {
        await ensureRecostSchema(req.dbPool);
        const fromDate = `${req.body?.from_date || ''}`.slice(0, 10);
        const { res: r, lines } = await computeLines(req.dbPool, fromDate);
        const nm = await CA.accountName(req.dbPool, lines.map((l) => l.counter_account_id));
        for (const l of lines) {
            const a = nm.get(Number(l.counter_account_id)) || {};
            l.account_code = a.account_code || null; l.account_name_thai = a.account_name_thai || null; l.account_name_eng = a.account_name_eng || null;
        }
        res.json({ from_date: fromDate, totals: r.totals, groups: r.groups.map(({ lines: _l, ...g }) => g), lines, skipped: r.skipped || [] });
    } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

// GET /im_recost/backdated — เอกสารลงย้อนวันที่ของสินค้า AVG (แนะนำวันที่เริ่มคำนวณ)
const fetchBackdated = async (req, res) => {
    try {
        await ensureRecostSchema(req.dbPool);
        res.json(await RC.backdatedDocs(req.dbPool, { fromDate: `${req.query.from_date || '1900-01-01'}`.slice(0, 10) }));
    } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── อ่าน ────────────────────────────────────────────────────────────────────
const HEADER_SQL = `
    SELECT h.*, to_char(h.doc_date, 'YYYY-MM-DD') AS doc_date_txt, to_char(h.from_date, 'YYYY-MM-DD') AS from_date_txt, md.doc_name_thai, md.doc_name_eng,
           (SELECT COUNT(*) FROM im_recost_line l WHERE l.header_id = h.id)::int AS line_count,
           (SELECT SUM(l.diff) FROM im_recost_line l WHERE l.header_id = h.id) AS total_delta,
           (SELECT string_agg(g.doc_no, ', ' ORDER BY g.doc_no) FROM im_recost_wh w JOIN im_transaction t ON t.id = w.im_transaction_id
              JOIN gl_entry_header g ON g.id = t.gl_entry_id WHERE w.header_id = h.id) AS gl_doc_nos,
           (SELECT string_agg(t.doc_no, ', ' ORDER BY t.doc_no) FROM im_recost_wh w JOIN im_transaction t ON t.id = w.im_transaction_id WHERE w.header_id = h.id) AS im_doc_nos
      FROM im_recost h LEFT JOIN sa_module_document md ON md.id = h.doc_id`;

const loadLines = async (db, id) => (await db.query(`
    SELECT l.*, to_char(l.src_doc_date, 'YYYY-MM-DD') AS src_doc_date, i.item_code, i.item_name_th, i.item_name_en, u.uom_code, u.uom_name_th, u.uom_name_en,
           w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, a.account_code, a.account_name_thai, a.account_name_eng
      FROM im_recost_line l JOIN im_item i ON i.id = l.item_id LEFT JOIN im_uom u ON u.id = i.base_uom_id
      LEFT JOIN im_warehouse w ON w.id = l.warehouse_id LEFT JOIN gl_account a ON a.id = l.counter_account_id
     WHERE l.header_id = $1 ORDER BY l.line_no`, [id])).rows;

const loadWh = async (db, id) => (await db.query(`
    SELECT w.*, wh.warehouse_code, wh.warehouse_name_th, wh.warehouse_name_en, t.doc_no AS im_doc_no, g.doc_no AS gl_doc_no, vg.doc_no AS void_gl_doc_no
      FROM im_recost_wh w LEFT JOIN im_warehouse wh ON wh.id = w.warehouse_id
      LEFT JOIN im_transaction t ON t.id = w.im_transaction_id
      LEFT JOIN gl_entry_header g ON g.id = t.gl_entry_id
      LEFT JOIN gl_entry_header vg ON vg.id = w.void_gl_entry_id
     WHERE w.header_id = $1 ORDER BY wh.warehouse_code`, [id])).rows;

const fetchDocs = async (req, res) => {
    try {
        await ensureRecostSchema(req.dbPool);
        const q = req.query;
        const p = [], w = [];
        if (q.date_from) { p.push(`${q.date_from}`.slice(0, 10)); w.push(`h.doc_date >= $${p.length}::date`); }
        if (q.date_to) { p.push(`${q.date_to}`.slice(0, 10)); w.push(`h.doc_date <= $${p.length}::date`); }
        if (q.include_deleted !== '1') w.push(`h.status <> 'Deleted'`);
        res.json((await req.dbPool.query(`${HEADER_SQL} ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY h.doc_date DESC, h.id DESC LIMIT 5000`, p)).rows);
    } catch (e) { console.error('recost docs:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// การเคลื่อนไหวของสินค้า × คลังในใบหลังโพสต์ (ไม่นับเอกสาร IM ของใบนี้)
const laterMovements = async (db, h) => (await db.query(`
    SELECT string_agg(DISTINCT t.doc_no, ', ') AS docs
      FROM im_transaction t JOIN im_transaction_detail d ON d.header_id = t.id
     WHERE t.id NOT IN (SELECT COALESCE(im_transaction_id, 0) FROM im_recost_wh WHERE header_id = $1)
       AND t.status IN ('Posted', 'Received', 'Delivered', 'Void') AND COALESCE(t.posted_at, t.updated_at) > $2
       AND d.item_id IN (SELECT item_id FROM im_recost_line WHERE header_id = $1)`, [h.id, h.posted_at])).rows[0].docs;

const laterRecost = async (db, h) => (await db.query(`
    SELECT string_agg(DISTINCT o.doc_no, ', ') AS docs
      FROM im_recost o JOIN im_recost_line ol ON ol.header_id = o.id
     WHERE o.id <> $1 AND o.status = 'Posted' AND o.posted_at > $2
       AND ol.item_id IN (SELECT item_id FROM im_recost_line WHERE header_id = $1)`, [h.id, h.posted_at])).rows[0].docs;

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
            const rec = await laterRecost(db, h);
            if (rec) {
                const b = blk('LATER_RECOST', `มีใบคำนวณต้นทุนใหม่ของสินค้าเดียวกันที่โพสต์ภายหลัง (${rec}) ถอยหรือยกเลิกใบนั้นก่อน`, rec);
                out.reverse_block = b; out.void_block = b;
                break;
            }
            const d = ymd(h.doc_date);
            const p = (await db.query(`SELECT 1 FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' AND im_status = 'OPEN'`, [d])).rows[0];
            const closed = p ? await imClosedPeriodName(db, d) : null;
            const later = await laterMovements(db, h);
            // FIFO: ยกเลิกต้องคืนจำนวนคงเหลือของชั้นต้นทุนตรงตัว จึงทำได้เมื่อยังไม่มีการเคลื่อนไหวหลังโพสต์เช่นเดียวกับถอย
            const hasFifo = (await db.query(`SELECT 1 FROM im_recost_line WHERE header_id = $1 AND costing = 'FIFO' LIMIT 1`, [h.id])).rows.length > 0;
            if (hasFifo && later) out.void_block = blk('FIFO_LATER_MOVEMENT', `ใบนี้มีสินค้า FIFO และมีการเคลื่อนไหวหลังโพสต์ (${later}) คืนชั้นต้นทุนตรงตัวไม่ได้`, later);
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

// บรรทัดที่บันทึกยังตรงกับผลคำนวณล่าสุดหรือไม่
const staleCheck = (saved, fresh) => {
    if (saved.length !== fresh.length) return true;
    const m = new Map(saved.map((l) => [keyOf(l), Number(l.diff)]));
    return fresh.some((l) => !m.has(keyOf(l)) || Math.abs(m.get(keyOf(l)) - Number(l.diff)) >= 0.01);
};

const fullDoc = async (db, id) => {
    const h = (await db.query(`${HEADER_SQL} WHERE h.id = $1`, [id])).rows[0];
    if (!h) return null;
    const lines = await loadLines(db, id);
    let stale = false, skipped = [];
    if (!['Posted', 'Void', 'Deleted'].includes(h.status)) {
        try {
            const c = await computeLines(db, h.from_date_txt);
            stale = staleCheck(lines, c.lines);
            skipped = c.res.skipped || [];
        } catch (e) { stale = true; }
    }
    return { ...h, stale, skipped, lines, warehouses: await loadWh(db, id), approvals: await DA.loadApprovals(db, KIND, Number(id)), ...(await computeBlocks(db, h)),
        reverse_history: await getReverseHistory(db, 'im_recost', id) };
};

const fetchDoc = async (req, res) => {
    try {
        await ensureRecostSchema(req.dbPool);
        await DA.ensureDocApprovalSchema(req.dbPool);
        const d = await fullDoc(req.dbPool, req.params.id);
        if (!d) return res.status(404).json({ message: 'ไม่พบใบคำนวณต้นทุนใหม่' });
        res.json(d);
    } catch (e) { console.error('recost doc:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── บันทึกร่าง (คิดใหม่ทุกครั้ง เก็บบัญชีฝั่งตรงข้ามที่ผู้ใช้แก้ไว้) ─────────
const writeLines = async (client, id, fromDate, docDate, counters) => {
    const { lines } = await computeLines(client, fromDate);
    if (!lines.length) throw err(400, 'ไม่พบผลต่างของต้นทุนตั้งแต่วันที่เริ่มคำนวณ ไม่ต้องทำใบนี้');
    const maxSrc = lines.reduce((m, l) => (l.src_doc_date > m ? l.src_doc_date : m), '');
    if (docDate < maxSrc) throw err(400, `วันที่ใบต้องไม่ก่อนวันที่ของเอกสารที่ปรับ (ล่าสุด ${maxSrc})`);
    const ov = counters && typeof counters === 'object' ? counters : {};
    await client.query(`DELETE FROM im_recost_line WHERE header_id = $1`, [id]);
    let n = 1;
    for (const l of lines) {
        const k = keyOf(l);
        const acc = Object.prototype.hasOwnProperty.call(ov, k) ? (Number(ov[k]) || null) : l.counter_account_id;
        await client.query(`
            INSERT INTO im_recost_line (header_id, line_no, item_id, warehouse_id, src_txn_id, src_detail_id, src_doc_no, src_doc_date, src_sys_doc_type,
                                        src_warehouse_id, side, gl_mode, qty, book_value, new_value, diff, book_unit, new_unit, counter_account_id, ref_mo_id, oh_diff, costing)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
            [id, n++, l.item_id, l.warehouse_id, l.src_txn_id, l.src_detail_id, l.src_doc_no, l.src_doc_date, l.src_sys_doc_type,
             l.src_warehouse_id, l.side, l.gl_mode, l.qty, l.book_value, l.new_value, l.diff, l.book_unit, l.new_unit, acc, l.ref_mo_id, l.oh_diff, l.costing]);
    }
};

const txn = async (req, res, work, status = 200) => {
    const client = await req.dbPool.connect();
    try {
        await ensureRecostSchema(client);
        await DA.ensureDocApprovalSchema(client);
        await client.query('BEGIN');
        const id = await work(client);
        await client.query('COMMIT');
        res.status(status).json(await fullDoc(req.dbPool, id));
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error('recost:', e);
        res.status(httpStatus(e)).json({ message: e.message, ...(e.code ? { code: e.code } : {}) });
    } finally { client.release(); }
};

const datesOf = (b) => {
    const docDate = `${b.doc_date || ''}`.slice(0, 10), fromDate = `${b.from_date || ''}`.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(docDate)) throw err(400, 'กรุณาระบุวันที่');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) throw err(400, 'กรุณาระบุวันที่เริ่มคำนวณ');
    if (fromDate > docDate) throw err(400, 'วันที่เริ่มคำนวณต้องไม่หลังวันที่ใบ');
    return { docDate, fromDate };
};

const createDoc = (req, res) => txn(req, res, async (client) => {
    const b = req.body || {};
    const user = req.headers.username || null;
    const doc = (await client.query(`SELECT id, doc_code, sys_doc_type FROM sa_module_document WHERE id = $1 AND is_active = true`, [b.doc_id])).rows[0];
    if (!doc || doc.sys_doc_type !== SYS_DOC_TYPE) throw err(400, 'กรุณาเลือกประเภทเอกสารคำนวณต้นทุนใหม่');
    const { docDate, fromDate } = datesOf(b);
    const docNo = await im().generateDocNo(client, doc.id, docDate, b.branch_id || null);
    if (!docNo) throw err(400, 'ออกเลขที่อัตโนมัติไม่ได้ ตรวจการตั้งเลขที่ของประเภทเอกสาร');
    const id = (await client.query(`
        INSERT INTO im_recost (doc_id, doc_code, doc_no, doc_date, from_date, branch_id, description, created_by, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id`,
        [doc.id, doc.doc_code, docNo, docDate, fromDate, b.branch_id || null, `${b.description ?? ''}`.trim() || null, user])).rows[0].id;
    await writeLines(client, id, fromDate, docDate, b.counters);
    return id;
}, 201);

const updateDoc = (req, res) => txn(req, res, async (client) => {
    const b = req.body || {};
    const h = (await client.query(`SELECT * FROM im_recost WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!h) throw err(404, 'ไม่พบใบคำนวณต้นทุนใหม่');
    if (h.status !== 'Draft') throw err(400, 'แก้ไขได้เฉพาะใบที่เป็นร่าง');
    const { docDate, fromDate } = datesOf(b);
    await client.query(`UPDATE im_recost SET doc_date = $1, from_date = $2, branch_id = $3, description = $4, updated_by = $5, updated_at = NOW() WHERE id = $6`,
        [docDate, fromDate, b.branch_id || null, `${b.description ?? ''}`.trim() || null, req.headers.username || null, h.id]);
    await writeLines(client, h.id, fromDate, docDate, b.counters);
    return h.id;
});

// ── อนุมัติ ─────────────────────────────────────────────────────────────────
const lockHeader = async (client, id) => {
    const h = (await client.query(`SELECT * FROM im_recost WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!h) throw err(404, 'ไม่พบใบคำนวณต้นทุนใหม่');
    h.doc_date = ymd(h.doc_date);
    h.from_date = ymd(h.from_date);
    return h;
};

// รายการบัญชีต่อคลัง: Map(gl warehouse → [{account_id, debit_lc, credit_lc}]) — เฉพาะบรรทัด Perpetual
const buildJournals = async (db, h, lines, { sign = 1, prefix = '' } = {}) => {
    const setup = await fetchSetupByDocCode(db, h.doc_code);
    if (!setup) throw err(400, `ยังไม่ได้ตั้งค่าบัญชีของประเภทเอกสาร ${h.doc_code} (หน้าตั้งค่าบัญชี IM)`);
    const byWh = new Map();
    const bucket = (wh) => { if (!byWh.has(wh)) byWh.set(wh, { m: new Map(), clearing: 0 }); return byWh.get(wh); };
    for (const l of lines) {
        if (l.gl_mode !== 'PERPETUAL') continue;
        const d = r2(Number(l.diff) * sign);
        if (Math.abs(d) < 0.005) continue;
        const isTrf = l.src_sys_doc_type === '70';
        const glWh = l.side === 'IN' ? Number(l.src_warehouse_id) : Number(l.warehouse_id);
        const b = bucket(glWh);
        const add = (acc, amt) => b.m.set(acc, r2((b.m.get(acc) || 0) + amt));
        const inv = await im().resolveInventoryAccount(db, l.item_id, l.warehouse_id, setup.inventory_account_id);
        add(inv, d);
        if (isTrf) { b.clearing = r2(b.clearing - d); continue; }
        const counter = Number(l.counter_account_id);
        if (!counter) throw err(400, `${l.item_code || l.item_id} ${l.src_doc_no}: กรุณาเลือกบัญชีฝั่งตรงข้าม`);
        // รับผลผลิตแบบโสหุ้ย %: ส่วนโสหุ้ยลงบัญชีโสหุ้ยที่ปันเข้างาน (เหมือนตอนรับ: Dr WIP / Cr โสหุ้ยที่ปันเข้างาน)
        const oh = r2(Number(l.oh_diff || 0) * sign);
        if (Math.abs(oh) >= 0.005 && l.ref_mo_id) {
            const ms = await require('../mo/moGlAccountSetupController').fetchMoGlSetup(db, l.ref_mo_id).catch(() => null);
            if (!Number(ms?.applied_overhead_account_id)) throw err(400, `${l.src_doc_no}: ยังไม่ได้ตั้งบัญชีโสหุ้ยการผลิตที่ปันเข้างาน ที่หน้าตั้งค่าบัญชีใบสั่งผลิต`);
            add(counter, -(d - oh));
            add(Number(ms.applied_overhead_account_id), -oh);
        } else {
            add(counter, -d);
        }
    }
    const desc = `${prefix}คำนวณต้นทุนใหม่ ${h.doc_no}`;
    const out = new Map();
    for (const [wh, b] of byWh.entries()) {
        if (Math.abs(b.clearing) >= 0.005) {
            const v = Number(setup.variance_account_id);
            if (!v) throw err(400, `ตั้ง "บัญชีผลต่าง" ของประเภทเอกสาร ${h.doc_code} ที่หน้าตั้งค่าบัญชี IM (ใช้กับผลต่างของการโอนที่ลงบัญชีไม่ครบทั้งสองฝั่ง)`);
            b.m.set(v, r2((b.m.get(v) || 0) + b.clearing));
        }
        const lns = [...b.m.entries()].filter(([, v]) => Math.abs(v) >= 0.005)
            .map(([acc, v]) => ({ account_id: acc, description: desc, debit_lc: v > 0 ? v : 0, credit_lc: v < 0 ? -v : 0 }))
            .sort((a, b2) => b2.debit_lc - a.debit_lc);
        if (lns.length) out.set(wh, lns);
    }
    return { setup, journals: out };
};

const submitDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Draft') throw err(400, 'ส่งขออนุมัติได้เฉพาะใบที่เป็นร่าง');
    const lines = await loadLines(client, h.id);
    if (!lines.length) throw err(400, 'ไม่มีรายการ');
    await buildJournals(client, h, lines);
    const user = req.headers.username || null;
    const q = await DA.buildQueue(client, { kind: KIND, recordId: h.id, menuId: req.body?.menu_id, docCode: h.doc_code });
    const st = q.count === 0 ? 'Approved' : 'Submitted';
    await client.query(`UPDATE im_recost SET status = $1::varchar, approval_mode = $2, submitted_at = NOW(), submitted_by = $3::varchar,
                               approved_at = CASE WHEN $1::varchar = 'Approved' THEN NOW() END, approved_by = CASE WHEN $1::varchar = 'Approved' THEN $3::varchar END,
                               updated_by = $3, updated_at = NOW() WHERE id = $4`, [st, q.mode, user, h.id]);
    return h.id;
});

const approveDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Submitted') throw err(400, 'อนุมัติได้เฉพาะใบที่รออนุมัติ');
    const done = await DA.approveStep(client, { kind: KIND, recordId: h.id, userId: Number(req.headers.userid) || null, mode: h.approval_mode, remarks: req.body?.remarks });
    if (done) await client.query(`UPDATE im_recost SET status = 'Approved', approved_at = NOW(), approved_by = $1, updated_by = $1, updated_at = NOW() WHERE id = $2`, [req.headers.username || null, h.id]);
    return h.id;
});

const rejectDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Submitted') throw err(400, 'ไม่อนุมัติได้เฉพาะใบที่รออนุมัติ');
    await DA.rejectStep(client, { kind: KIND, recordId: h.id, userId: Number(req.headers.userid) || null, remarks: req.body?.remarks });
    await client.query(`UPDATE im_recost SET status = 'Draft', updated_by = $1, updated_at = NOW() WHERE id = $2`, [req.headers.username || null, h.id]);
    return h.id;
});

const fetchMyPending = async (req, res) => {
    const userId = Number(req.headers.userid);
    if (!userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    try {
        await ensureRecostSchema(req.dbPool);
        await DA.ensureDocApprovalSchema(req.dbPool);
        const r = await req.dbPool.query(`
            SELECT h.id, h.doc_no, h.doc_date, NULL::text AS warehouse_name_th, h.description, h.submitted_by,
                   (SELECT SUM(l.diff) FROM im_recost_line l WHERE l.header_id = h.id) AS total_amount
              FROM im_recost h
             WHERE h.status = 'Submitted' AND ${DA.myTurnSql('h', '$1', '$2')}
             ORDER BY h.submitted_at DESC NULLS LAST, h.id DESC`, [KIND, userId]);
        res.json(r.rows);
    } catch (e) { console.error('recost my_pending:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── ตัวอย่าง / โพสต์ ────────────────────────────────────────────────────────
const glLines = async (db, gid) => gid ? (await db.query(`SELECT account_id, description, debit_lc, credit_lc FROM gl_entry_detail WHERE header_id = $1 ORDER BY line_no`, [gid])).rows : [];

const previewJournal = async (req, res) => {
    try {
        await ensureRecostSchema(req.dbPool);
        const h = (await req.dbPool.query(`SELECT * FROM im_recost WHERE id = $1`, [req.params.id])).rows[0];
        if (!h) return res.status(404).json({ message: 'ไม่พบใบคำนวณต้นทุนใหม่' });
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
        const { journals } = await buildJournals(req.dbPool, h, await loadLines(req.dbPool, h.id));
        res.json({ posted: false, journal: await CA.journalJson(req.dbPool, [...journals.values()].flat()) });
    } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

// มูลค่าคงเหลือของสินค้า × คลังเปลี่ยน delta → ต้นทุนเฉลี่ยใหม่ของคลัง (log ทุกแถวสำหรับถอยตรงตัว)
const applyDelta = async (client, h, itemId, itemCode, wh, delta, phase, user) => {
    const s = await AVGWH.warehouseAvg(client, itemId, wh, { lock: true });
    if (s.qty <= EPS) throw err(400, `${itemCode}: คงเหลือในคลังเป็น 0 ปรับมูลค่า ${r2(delta)} ไม่ได้`);
    if (s.value + delta < -0.005) throw err(400, `${itemCode}: มูลค่าหลังปรับติดลบ`);
    const newAvg = Math.max(0, (s.value + delta) / s.qty);
    for (const r of s.rows) {
        await client.query(`INSERT INTO im_recost_log (header_id, target_id, qty, old_cost, new_cost, phase) VALUES ($1,$2,$3,$4,$5,$6)`,
            [h.id, r.id, r.qty_on_hand, r.avg_unit_cost, newAvg, phase]);
    }
    await AVGWH.setWarehouseAvg(client, itemId, wh, newAvg);
    await client.query(`UPDATE im_stock_balance SET updated_by = $3 WHERE item_id = $1 AND warehouse_id = $2`, [itemId, wh, user]);
    return { qty: s.qty, avgBefore: s.avg ?? 0, newAvg };
};

// FIFO: ตั้งจำนวนคงเหลือของชั้นต้นทุนเป็นค่าที่เล่นได้ (log target LAYER) แล้วคิดยอดคงเหลือใหม่ต่อตำแหน่ง/ล็อต
const recomputeKeys = async (client, keys, user) => {
    for (const k of keys.values()) await im().recomputeBalanceFromLayers(client, { itemId: k.item_id, warehouseId: k.warehouse_id, locationId: k.location_id, lotNo: k.lot_no, updatedBy: user });
};
const applyFifoLayers = async (client, h, itemId, wh, plan, user) => {
    const before = await AVGWH.warehouseAvg(client, itemId, wh, { lock: true });
    const keys = new Map();
    for (const p of plan) {
        const cur = (await client.query(`SELECT remaining_qty, unit_cost FROM im_stock_layer WHERE id = $1 FOR UPDATE`, [p.layer_id])).rows[0];
        if (!cur || Math.abs(Number(cur.remaining_qty) - p.old_remaining) > 0.000001) throw err(409, 'ชั้นต้นทุน FIFO เปลี่ยนไปแล้ว ถอยเป็นร่างแล้วบันทึกใหม่เพื่อคำนวณอีกครั้ง', { code: 'STALE' });
        await client.query(`UPDATE im_stock_layer SET remaining_qty = $1 WHERE id = $2`, [p.new_remaining, p.layer_id]);
        await client.query(`INSERT INTO im_recost_log (header_id, target, target_id, qty, old_qty, new_qty, old_cost, new_cost, phase) VALUES ($1,'LAYER',$2,$3,$4,$5,$6,$6,'POST')`,
            [h.id, p.layer_id, p.new_remaining, p.old_remaining, p.new_remaining, cur.unit_cost]);
        keys.set(`${p.location_id || 0}|${p.lot_no || ''}`, { item_id: itemId, warehouse_id: wh, location_id: p.location_id, lot_no: p.lot_no });
    }
    await recomputeKeys(client, keys, user);
    const after = await AVGWH.warehouseAvg(client, itemId, wh);
    return { qty: before.qty, avgBefore: before.avg ?? 0, newAvg: after.avg ?? 0 };
};

// คืนชั้นต้นทุน FIFO จาก log (ถอย / ยกเลิก)
const restoreFifoLayers = async (client, h, user) => {
    const logs = (await client.query(`SELECT g.*, l.item_id, l.warehouse_id, l.location_id, l.lot_no FROM im_recost_log g JOIN im_stock_layer l ON l.id = g.target_id
                                       WHERE g.header_id = $1 AND g.phase = 'POST' AND g.target = 'LAYER' ORDER BY g.id DESC`, [h.id])).rows;
    const keys = new Map();
    for (const g of logs) {
        await client.query(`UPDATE im_stock_layer SET remaining_qty = $1 WHERE id = $2`, [g.old_qty, g.target_id]);
        keys.set(`${g.item_id}|${g.warehouse_id}|${g.location_id || 0}|${g.lot_no || ''}`, g);
    }
    await recomputeKeys(client, keys, user);
};

const postDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Approved') throw err(400, 'โพสต์ได้เฉพาะใบที่อนุมัติแล้ว');
    const user = req.headers.username || null;
    const periodId = await CA.openPeriodFor(client, h.doc_date);
    const lines = await loadLines(client, h.id);
    if (!lines.length) throw err(400, 'ไม่มีรายการ');
    const fresh = await computeLines(client, h.from_date);
    if (staleCheck(lines, fresh.lines)) {
        throw err(409, 'ผลคำนวณไม่ตรงกับที่บันทึกไว้ (มีการเคลื่อนไหวของสินค้าเพิ่ม) ถอยเป็นร่างแล้วบันทึกใหม่เพื่อคำนวณอีกครั้ง', { code: 'STALE' });
    }
    const { setup, journals } = await buildJournals(client, h, lines);
    // ต่อสินค้า × คลัง × โหมด: ผลรวมผลต่าง
    const groups = new Map();
    for (const l of lines) {
        const k = `${l.item_id}|${l.warehouse_id}`;
        if (!groups.has(k)) groups.set(k, { item: { id: l.item_id, item_code: l.item_code, item_name_th: l.item_name_th }, wh: Number(l.warehouse_id), total: 0, byMode: new Map(), fifo: l.costing === 'FIFO' });
        const g = groups.get(k);
        const mode = l.gl_mode === 'PERPETUAL' ? 'PERPETUAL' : 'PERIODIC';
        g.total = r2(g.total + Number(l.diff));
        g.byMode.set(mode, r2((g.byMode.get(mode) || 0) + Number(l.diff)));
    }
    const whRows = new Map();
    for (const g of groups.values()) {
        if (Math.abs(g.total) < 0.005) continue;
        const a = g.fifo
            ? await applyFifoLayers(client, h, g.item.id, g.wh, (fresh.res.fifo_layers || []).filter((x) => x.item_id === g.item.id && x.warehouse_id === g.wh), user)
            : await applyDelta(client, h, g.item.id, g.item.item_code, g.wh, g.total, 'POST', user);
        if (!whRows.has(g.wh)) whRows.set(g.wh, []);
        for (const [mode, v] of g.byMode.entries()) {
            if (Math.abs(v) >= 0.005) whRows.get(g.wh).push({ item: g.item, mode, delta: v, ...a });
        }
    }
    const kept = (h.kept_gl_doc_nos || '').split(',').map((x) => x.trim()).filter(Boolean);
    await client.query(`DELETE FROM im_recost_wh WHERE header_id = $1`, [h.id]);
    const whIds = new Set([...whRows.keys(), ...journals.keys()]);
    for (const wh of whIds) {
        const rows = whRows.get(wh) || [];
        const d = r2(rows.reduce((s, x) => s + x.delta, 0));
        const whRow = (await client.query(`SELECT branch_id FROM im_warehouse WHERE id = $1`, [wh])).rows[0];
        const imId = (await client.query(`
            INSERT INTO im_transaction (doc_id, doc_no, doc_code, doc_date, period_id, warehouse_id, description, status, total_qty, total_value_lc, branch_id, created_by, updated_by, posted_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,'Posted',0,$8,$9,$10,$10,clock_timestamp()) RETURNING id`,
            [h.doc_id, h.doc_no, h.doc_code, h.doc_date, periodId, wh, h.description || 'คำนวณต้นทุนใหม่', d, h.branch_id || whRow?.branch_id || null, user])).rows[0].id;
        let n = 1;
        for (const x of rows) {
            await client.query(`
                INSERT INTO im_transaction_detail (header_id, line_no, item_id, item_code, item_name, system_qty, counted_qty, qty, unit_cost, total_value_lc,
                                                   balance_qty_before, balance_avg_cost_before, description, gl_mode)
                VALUES ($1,$2,$3,$4,$5,$6,$6,0,$7,$8,$6,$9,$10,$11)`,
                [imId, n++, x.item.id, x.item.item_code, x.item.item_name_th, x.qty, r4(x.newAvg), x.delta, r4(x.avgBefore),
                 `คำนวณต้นทุนใหม่ตั้งแต่ ${h.from_date}: ${r4(x.avgBefore)} -> ${r4(x.newAvg)}`, x.mode]);
        }
        const jl = journals.get(wh);
        if (jl) {
            const hh = { ...h, branch_id: h.branch_id || whRow?.branch_id || null };
            const gid = await CA.insertGl(client, { setup, h: hh, lines: jl, docDate: h.doc_date, periodId, imId,
                description: `คำนวณต้นทุนใหม่ ${h.doc_no}${h.description ? ` ${h.description}` : ''}`, keptNo: kept.shift() || null });
            await client.query(`UPDATE im_transaction SET gl_entry_id = $1 WHERE id = $2`, [gid, imId]);
        }
        await client.query(`INSERT INTO im_recost_wh (header_id, warehouse_id, im_transaction_id, value_delta) VALUES ($1,$2,$3,$4)`, [h.id, wh, imId, d]);
    }
    await client.query(`UPDATE im_recost SET status = 'Posted', kept_gl_doc_nos = NULL, posted_at = NOW(), posted_by = $1, updated_by = $1, updated_at = NOW() WHERE id = $2`, [user, h.id]);
    return h.id;
});

// ── ถอย / ยกเลิก / ลบ ───────────────────────────────────────────────────────
const reasonAction = (kind, label, work) => async (req, res) => {
    const reason = reasonOf(req);
    if (!reason) return sendErr(res, 400, `กรุณาระบุเหตุผล${label}`);
    const client = await req.dbPool.connect();
    try {
        await ensureRecostSchema(client);
        await DA.ensureDocApprovalSchema(client);
        await client.query('BEGIN');
        const h = await lockHeader(client, req.params.id);
        const b = (await computeBlocks(client, h))[kind];
        if (b) { await client.query('ROLLBACK'); return sendErr(res, 400, b.message, { code: b.code, ref: b.ref }); }
        const user = req.headers.username || null;
        const to = await work(client, h, { reason, user });
        await logReverse(client, { sysModule: '31', tableName: 'im_recost', recordId: Number(h.id), docNo: h.doc_no, fromStatus: h.status, toStatus: to, reason, userId: userIdOf(req) });
        await client.query('COMMIT');
        if (to === 'Deleted') return res.json({ message: 'Deleted' });
        res.json(await fullDoc(req.dbPool, h.id));
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error(`recost ${kind}:`, e);
        sendErr(res, httpStatus(e), e.message);
    } finally { client.release(); }
};

// Posted → Draft: คืนต้นทุนตรงตัวจาก log แล้วลบเอกสาร IM + รายการบัญชี (เก็บเลขที่ GL ไว้ใช้ซ้ำ)
const undoPost = async (client, h, user) => {
    await restoreFifoLayers(client, h, user);
    const logs = (await client.query(`SELECT * FROM im_recost_log WHERE header_id = $1 AND phase = 'POST' AND COALESCE(target, 'BALANCE') = 'BALANCE' ORDER BY id DESC`, [h.id])).rows;
    for (const g of logs) await client.query(`UPDATE im_stock_balance SET avg_unit_cost = $1, updated_at = NOW(), updated_by = $3 WHERE id = $2`, [g.old_cost, g.target_id, user]);
    await client.query(`DELETE FROM im_recost_log WHERE header_id = $1`, [h.id]);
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
    await client.query(`DELETE FROM im_recost_wh WHERE header_id = $1`, [h.id]);
    return kept.length ? kept.join(',') : null;
};

const reverseDoc = reasonAction('reverse_block', 'การถอยเอกสาร', async (client, h, { user }) => {
    const kept = h.status === 'Posted' ? await undoPost(client, h, user) : null;
    await DA.skipPending(client, KIND, h.id);
    await client.query(`
        UPDATE im_recost SET status = 'Draft', kept_gl_doc_nos = COALESCE($1, kept_gl_doc_nos), submitted_at = NULL, submitted_by = NULL,
               approved_at = NULL, approved_by = NULL, posted_at = NULL, posted_by = NULL, updated_by = $2, updated_at = NOW() WHERE id = $3`, [kept, user, h.id]);
    return 'Draft';
});

// Posted → Void: หักผลต่างคืนจากคงเหลือปัจจุบัน ณ วันนี้ + รายการบัญชีกลับรายการต่อคลัง
const voidDoc = reasonAction('void_block', 'การยกเลิก', async (client, h, { reason, user }) => {
    const voidDate = todayYmd();
    const periodId = await CA.openPeriodFor(client, voidDate);
    const lines = await loadLines(client, h.id);
    const groups = new Map();
    for (const l of lines) {
        const k = `${l.item_id}|${l.warehouse_id}`;
        if (l.costing === 'FIFO') continue; // FIFO คืนชั้นต้นทุนตรงตัวด้านล่าง
        const g = groups.get(k) || { itemId: l.item_id, code: l.item_code, wh: Number(l.warehouse_id), total: 0 };
        g.total = r2(g.total + Number(l.diff));
        groups.set(k, g);
    }
    for (const g of groups.values()) {
        if (Math.abs(g.total) >= 0.005) await applyDelta(client, h, g.itemId, g.code, g.wh, -g.total, 'VOID', user);
    }
    await restoreFifoLayers(client, h, user);
    for (const w of await loadWh(client, h.id)) {
        const t = w.im_transaction_id ? (await client.query(`SELECT * FROM im_transaction WHERE id = $1 FOR UPDATE`, [w.im_transaction_id])).rows[0] : null;
        let revId = null;
        if (t?.gl_entry_id) {
            const orig = (await client.query(`SELECT doc_id FROM gl_entry_header WHERE id = $1`, [t.gl_entry_id])).rows[0];
            const lns = (await glLines(client, t.gl_entry_id)).map((x) => ({ account_id: x.account_id, description: `[ยกเลิก] ${x.description || ''}`.trim(),
                debit_lc: Number(x.credit_lc) || 0, credit_lc: Number(x.debit_lc) || 0 }));
            if (lns.length) {
                revId = await CA.insertGl(client, { setup: { gl_doc_id: orig.doc_id }, h, lines: lns, docDate: voidDate, periodId, imId: t.id,
                    description: `[ยกเลิก ${h.doc_no}] ${reason}` });
            }
        }
        if (t) {
            await client.query(`UPDATE im_transaction SET status = 'Void', void_reason = $1, voided_by = $2, voided_at = NOW(), void_date = $3, void_gl_entry_id = $4, updated_by = $2, updated_at = NOW() WHERE id = $5`,
                [reason, user, voidDate, revId, t.id]);
        }
        await client.query(`UPDATE im_recost_wh SET void_gl_entry_id = $1 WHERE id = $2`, [revId, w.id]);
    }
    await client.query(`UPDATE im_recost SET status = 'Void', void_reason = $1, voided_by = $2, voided_at = NOW(), void_date = $3, updated_by = $2, updated_at = NOW() WHERE id = $4`,
        [reason, user, voidDate, h.id]);
    return 'Void';
});

const deleteDoc = reasonAction('delete_block', 'การลบ', async (client, h, { user }) => {
    await client.query(`UPDATE im_recost SET status = 'Deleted', updated_by = $1, updated_at = NOW() WHERE id = $2`, [user, h.id]);
    return 'Deleted';
});

module.exports = {
    SYS_DOC_TYPE, KIND, ensureRecostSchema,
    propose, fetchBackdated, fetchDocs, fetchDoc, fetchMyPending, createDoc, updateDoc, submitDoc, approveDoc, rejectDoc,
    previewJournal, postDoc, reverseDoc, voidDoc, deleteDoc,
};
