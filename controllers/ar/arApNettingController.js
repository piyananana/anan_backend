// controllers/ar/arApNettingController.js — หักกลบลบหนี้ AR/AP (user 2026-12-16, project_ar_ap_netting)
//   ลูกค้าที่เป็นผู้ขายด้วย (ar_customer.vendor_id) — เลือกใบแจ้งหนี้ AR และใบตั้งหนี้ AP ที่ค้าง ยอดสองฝั่งต้องเท่ากัน
//   Draft → Submitted → Approved → Posted (ปฏิเสธ/ถอย → Draft, ลบร่าง = Deleted, ยกเลิกหลังโพสต์ = Void)
//   ต้องอนุมัติก่อนโพสต์: คิวผู้อนุมัติของเมนูที่ส่ง (doc_approval 'ARAP_NET') + วงเงินอนุมัติจ่ายตามยอดหักกลบ
//   โพสต์ = สร้างใบเสร็จรับชำระ AR '80' + ใบจ่ายชำระ AP '80' ในทรานแซกชันเดียว ใช้วิธีชำระหักกลบ (ไม่ผูกธนาคาร)
//   ทั้งคู่ลงบัญชีพักหักกลบเดียวกัน (ใบเสร็จ Dr / ใบจ่าย Cr) → บัญชีพักสุทธิเป็นศูนย์ ทะเบียนลูกหนี้/เจ้าหนี้ตัดยอดครบ
//   ยกเลิก = ยกเลิกใบเสร็จและใบจ่ายพร้อมกัน (หน้าจอ AR/AP ถอย/ยกเลิกเอกสารคู่นี้เองไม่ได้ — utils/arApNetting.js)
//   เฉพาะเอกสารสกุลเงินหลัก (หักกลบเอกสารต่างประเทศต้องคิดกำไร/ขาดทุนอัตราแลกเปลี่ยน — ยังไม่รองรับ)
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const DA = require('../../utils/docApproval');
const { KIND, OPEN, ensureNettingSchema } = require('../../utils/arApNetting');
const { unlinkedPairSuggestions } = require('../../utils/partyLink');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { describeJournalLines } = require('../../utils/glJournalPreview');
const { findOpenConflict, conflictMessage } = require('../../utils/apPayGuard');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { reasonOf, userIdOf } = require('../../utils/docAction');
const { arReportFilters, andJoin } = require('../../utils/arReportFilter');
const { ymd } = require('../../utils/dateUtil');
const { insertArTransaction, ensureArCreateSchema, voidArDocument } = require('./arTransactionController');
const { insertApTransaction, voidApDocument } = require('../ap/apTransactionController');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const AR_TYPES = `('10','30')`; // ใบแจ้งหนี้ / ใบเพิ่มหนี้ — แบบเดียวกับที่หน้ารับชำระเลือกได้
const AP_TYPES = `('10','50')`; // ใบตั้งหนี้ / ใบเพิ่มหนี้ — แบบเดียวกับที่หน้าจ่ายชำระเลือกได้

const errOut = (res, err, label) => {
    if (!err.status) console.error(`Error ${label} ar_ap_netting:`, err);
    res.status(httpStatus(err)).json({ error: err.message, message: err.message || 'Internal server error' });
};
const dateStr = (d) => (d instanceof Date ? ymd(d) : d);

// ── ค่าตั้งต้น ───────────────────────────────────────────────────────────────

const loadSetup = async (db) => (await db.query(`
    SELECT s.*, a.account_code AS clearing_account_code, a.account_name_thai AS clearing_account_name_th,
           a.account_name_eng AS clearing_account_name_en,
           ard.doc_code AS ar_doc_code, ard.doc_name_thai AS ar_doc_name_th, ard.doc_name_eng AS ar_doc_name_en,
           apd.doc_code AS ap_doc_code, apd.doc_name_thai AS ap_doc_name_th, apd.doc_name_eng AS ap_doc_name_en,
           pm.method_code AS payment_method_code, pm.method_name_th AS payment_method_name_th, pm.method_name_en AS payment_method_name_en
      FROM ar_ap_netting_setup s
      LEFT JOIN gl_account a ON a.id = s.clearing_account_id
      LEFT JOIN sa_module_document ard ON ard.id = s.ar_doc_id
      LEFT JOIN sa_module_document apd ON apd.id = s.ap_doc_id
      LEFT JOIN cm_payment_method pm ON pm.id = s.payment_method_id
     WHERE s.id = 1`)).rows[0] || null;

const setupProblem = (s) => {
    if (!s || !s.clearing_account_id) return 'ยังไม่ได้ตั้งค่าบัญชีพักหักกลบลบหนี้ (ปุ่ม "ตั้งค่า" ที่หน้าจอหักกลบลบหนี้)';
    if (!s.ar_doc_id) return 'ยังไม่ได้ตั้งค่าประเภทเอกสารรับชำระ (AR) ที่ใช้หักกลบ';
    if (!s.ap_doc_id) return 'ยังไม่ได้ตั้งค่าประเภทเอกสารจ่ายชำระ (AP) ที่ใช้หักกลบ';
    return null;
};

// GET /ar_ap_netting/setup
const getSetup = async (req, res) => {
    try {
        await ensureNettingSchema(req.dbPool);
        const db = req.dbPool;
        const docs = (await db.query(`
            SELECT id, doc_code, doc_name_thai, doc_name_eng, sys_module FROM sa_module_document
             WHERE sys_doc_type = '80' AND sys_module IN ('11','21') AND COALESCE(is_active, TRUE)
             ORDER BY sys_module, doc_code`)).rows;
        const methods = (await db.query(`
            SELECT id, method_code, method_name_th, method_name_en, gl_account_id FROM cm_payment_method
             WHERE method_type = 'OFFSET' AND COALESCE(is_active, TRUE) ORDER BY method_code`)).rows;
        res.json({
            setup: await loadSetup(db),
            ar_docs: docs.filter(d => d.sys_module === '11'),
            ap_docs: docs.filter(d => d.sys_module === '21'),
            payment_methods: methods,
        });
    } catch (err) { errOut(res, err, 'loading setup'); }
};

// PUT /ar_ap_netting/setup { clearing_account_id, ar_doc_id, ap_doc_id, payment_method_id }
const saveSetup = async (req, res) => {
    const b = req.body || {};
    try {
        await ensureNettingSchema(req.dbPool);
        const db = req.dbPool;
        if (!b.clearing_account_id) throw httpErr(400, 'กรุณาเลือกบัญชีพักหักกลบลบหนี้');
        // บัญชีคุมถูกกันที่ route ด้วย rejectHeaderAccounts
        const acc = (await db.query(`SELECT 1 FROM gl_account WHERE id = $1`, [b.clearing_account_id])).rows[0];
        if (!acc) throw httpErr(400, 'ไม่พบบัญชีพักที่เลือก');
        const docOk = async (id, mod) => !id || (await db.query(
            `SELECT 1 FROM sa_module_document WHERE id = $1 AND sys_doc_type = '80' AND sys_module = $2`, [id, mod])).rows.length > 0;
        if (!await docOk(b.ar_doc_id, '11')) throw httpErr(400, 'ประเภทเอกสาร AR ต้องเป็นเอกสารรับชำระ (80)');
        if (!await docOk(b.ap_doc_id, '21')) throw httpErr(400, 'ประเภทเอกสาร AP ต้องเป็นเอกสารจ่ายชำระ (80)');
        await db.query(`
            INSERT INTO ar_ap_netting_setup (id, clearing_account_id, ar_doc_id, ap_doc_id, payment_method_id, updated_by, updated_at)
            VALUES (1, $1, $2, $3, $4, $5, NOW())
            ON CONFLICT (id) DO UPDATE SET clearing_account_id = $1, ar_doc_id = $2, ap_doc_id = $3, payment_method_id = $4,
                                           updated_by = $5, updated_at = NOW()`,
            [b.clearing_account_id, b.ar_doc_id || null, b.ap_doc_id || null, b.payment_method_id || null, req.headers.username || null]);
        res.json({ setup: await loadSetup(db) });
    } catch (err) { errOut(res, err, 'saving setup'); }
};

// ── คู่ลูกค้า-ผู้ขาย ──────────────────────────────────────────────────────────

const arOpenSql = (cust, base) => `
    (SELECT COALESCE(SUM(t.balance_amount_lc), 0) FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
      WHERE t.customer_id = ${cust} AND t.status = 'Posted' AND t.balance_amount_lc > 0.005
        AND d.sys_doc_type IN ${AR_TYPES} AND COALESCE(t.currency_code, ${base}) = ${base})`;
const apOpenSql = (vend, base) => `
    (SELECT COALESCE(SUM(t.balance_amount_lc), 0) FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
      WHERE t.vendor_id = ${vend} AND t.status = 'Posted' AND t.balance_amount_lc > 0.005
        AND d.sys_doc_type IN ${AP_TYPES} AND COALESCE(t.currency_code, ${base}) = ${base})`;

// GET /ar_ap_netting/pairs — ลูกค้าที่ผูกผู้ขายแล้ว พร้อมยอดค้างสองฝั่ง (สกุลเงินหลัก)
const listPairs = async (req, res) => {
    try {
        await ensureNettingSchema(req.dbPool);
        const base = await getBaseCurrencyCode(req.dbPool);
        const r = await req.dbPool.query(`
            SELECT c.id AS customer_id, c.customer_code, c.customer_name_th, c.customer_name_en,
                   v.id AS vendor_id, v.vendor_code, v.vendor_name_th, v.vendor_name_en,
                   ${arOpenSql('c.id', '$1')}::float AS ar_open,
                   ${apOpenSql('v.id', '$1')}::float AS ap_open
              FROM ar_customer c JOIN ap_vendor v ON v.id = c.vendor_id
             ORDER BY c.customer_code`, [base]);
        res.json(r.rows.map(x => ({ ...x, nettable: round2(Math.min(x.ar_open, x.ap_open)) })));
    } catch (err) { errOut(res, err, 'listing pairs'); }
};

// GET /ar_ap_netting/balance_report — รายงานยอดคงค้างคู่ค้าที่เป็นทั้งลูกค้าและผู้ขาย (ข้อ 4, 2026-12-16)
//   ต่อคู่: ลูกหนี้คงค้าง/เกินกำหนด, เจ้าหนี้คงค้าง/เกินกำหนด, รอหักกลบ (อยู่ในเอกสารหักกลบที่ยังไม่โพสต์),
//   หักกลบได้ = ยอดค้างฝั่งที่น้อยกว่าหลังหักยอดที่รอหักกลบ, หักกลบล่าสุด · ยอด ณ ปัจจุบัน สกุลเงินหลัก
//   ตัวกรองลูกค้ามาตรฐาน (arReportFilters ระดับลูกค้า) · include_suggested=1 รวมคู่ที่ยังไม่ผูก (เลขภาษี/ชื่อตรงกัน) ด้วย
const balanceReport = async (req, res) => {
    try {
        await ensureNettingSchema(req.dbPool);
        const db = req.dbPool;
        const base = await getBaseCurrencyCode(db);
        const params = [];
        const filters = arReportFilters({ ...req.query, salesperson_id: undefined }, params, { t: null, branch: null });
        const linked = (await db.query(`
            SELECT c.id AS customer_id, c.customer_code, c.customer_name_th, c.customer_name_en,
                   v.id AS vendor_id, v.vendor_code, v.vendor_name_th, v.vendor_name_en, FALSE AS suggested
              FROM ar_customer c JOIN ap_vendor v ON v.id = c.vendor_id
             WHERE TRUE ${andJoin(filters)}`, params)).rows;
        let pairs = linked;
        if (req.query.include_suggested === '1') {
            const sug = await unlinkedPairSuggestions(db);
            const ok = new Set((await db.query(`SELECT c.id FROM ar_customer c WHERE c.vendor_id IS NULL ${andJoin(filters)}`, params)).rows.map(r => r.id));
            pairs = pairs.concat(sug.filter(x => ok.has(x.customer_id)).map(x => ({ ...x, customer_name_en: null, vendor_name_en: null, suggested: true, match_by: x.match_by })));
        }
        if (!pairs.length) return res.json([]);
        const custIds = [...new Set(pairs.map(p => p.customer_id))], vendIds = [...new Set(pairs.map(p => p.vendor_id))];
        const ar = new Map((await db.query(`
            SELECT t.customer_id AS id, SUM(t.balance_amount_lc)::float AS open,
                   COALESCE(SUM(t.balance_amount_lc) FILTER (WHERE t.due_date < CURRENT_DATE), 0)::float AS overdue, COUNT(*)::int AS docs
              FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.customer_id = ANY($1::int[]) AND t.status = 'Posted' AND t.balance_amount_lc > 0.005
               AND d.sys_doc_type IN ${AR_TYPES} AND COALESCE(t.currency_code, $2) = $2
             GROUP BY t.customer_id`, [custIds, base])).rows.map(r => [r.id, r]));
        const ap = new Map((await db.query(`
            SELECT t.vendor_id AS id, SUM(t.balance_amount_lc)::float AS open,
                   COALESCE(SUM(t.balance_amount_lc) FILTER (WHERE t.due_date < CURRENT_DATE), 0)::float AS overdue, COUNT(*)::int AS docs
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.vendor_id = ANY($1::int[]) AND t.status = 'Posted' AND t.balance_amount_lc > 0.005
               AND d.sys_doc_type IN ${AP_TYPES} AND COALESCE(t.currency_code, $2) = $2
             GROUP BY t.vendor_id`, [vendIds, base])).rows.map(r => [r.id, r]));
        const pend = new Map((await db.query(`
            SELECT customer_id, vendor_id, SUM(amount_lc)::float AS amt, string_agg(doc_no, ', ' ORDER BY doc_no) AS nos
              FROM ar_ap_netting WHERE status IN ${OPEN} GROUP BY customer_id, vendor_id`)).rows.map(r => [`${r.customer_id}:${r.vendor_id}`, r]));
        const last = new Map((await db.query(`
            SELECT DISTINCT ON (customer_id, vendor_id) customer_id, vendor_id, doc_no, to_char(doc_date, 'YYYY-MM-DD') AS doc_date
              FROM ar_ap_netting WHERE status = 'Posted' ORDER BY customer_id, vendor_id, doc_date DESC, id DESC`)).rows.map(r => [`${r.customer_id}:${r.vendor_id}`, r]));
        res.json(pairs.map(p => {
            const a = ar.get(p.customer_id) || {}, b = ap.get(p.vendor_id) || {};
            const k = `${p.customer_id}:${p.vendor_id}`;
            const pending = round2(pend.get(k)?.amt);
            const arOpen = round2(a.open), apOpen = round2(b.open);
            return {
                ...p,
                ar_open: arOpen, ar_overdue: round2(a.overdue), ar_docs: a.docs || 0,
                ap_open: apOpen, ap_overdue: round2(b.overdue), ap_docs: b.docs || 0,
                pending, pending_nos: pend.get(k)?.nos || '',
                nettable: round2(Math.max(0, Math.min(arOpen, apOpen) - pending)),
                net: round2(arOpen - apOpen),
                last_netting_no: last.get(k)?.doc_no || '', last_netting_date: last.get(k)?.doc_date || '',
            };
        }));
    } catch (err) { errOut(res, err, 'balance report'); }
};

// GET /ar_ap_netting/link_suggestions — ลูกค้าที่ยังไม่ผูก แต่เลขผู้เสียภาษี/ชื่อตรงกับผู้ขาย
const linkSuggestions = async (req, res) => {
    try {
        await ensureNettingSchema(req.dbPool);
        res.json(await unlinkedPairSuggestions(req.dbPool));
    } catch (err) { errOut(res, err, 'suggesting links'); }
};

// POST /ar_ap_netting/link { pairs: [{ customer_id, vendor_id }] } — ผูกหลายคู่ในครั้งเดียว
const linkPairs = async (req, res) => {
    const pairs = Array.isArray(req.body?.pairs) ? req.body.pairs : [];
    await ensureNettingSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        if (!pairs.length) throw httpErr(400, 'กรุณาเลือกคู่ลูกค้า-ผู้ขายอย่างน้อย 1 คู่');
        await client.query('BEGIN');
        let n = 0;
        for (const p of pairs) {
            const r = await client.query(`
                UPDATE ar_customer SET vendor_id = $1, updated_by = $3, updated_at = NOW()
                 WHERE id = $2 AND EXISTS (SELECT 1 FROM ap_vendor WHERE id = $1)`,
                [Number(p.vendor_id), Number(p.customer_id), req.headers.username || null]);
            n += r.rowCount;
        }
        await client.query('COMMIT');
        res.json({ linked: n });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        errOut(res, err, 'linking');
    } finally { client.release(); }
};

// GET /ar_ap_netting/open_items?customer_id= — ใบค้างทั้งสองฝั่งของคู่ (exclude_id = เอกสารหักกลบที่กำลังเปิด)
const openItems = async (req, res) => {
    try {
        await ensureNettingSchema(req.dbPool);
        const db = req.dbPool;
        const cust = (await db.query(`
            SELECT c.id, c.customer_code, c.customer_name_th, c.customer_name_en, c.vendor_id,
                   v.vendor_code, v.vendor_name_th, v.vendor_name_en
              FROM ar_customer c LEFT JOIN ap_vendor v ON v.id = c.vendor_id WHERE c.id = $1`, [req.query.customer_id])).rows[0];
        if (!cust) throw httpErr(404, 'ไม่พบลูกค้า');
        if (!cust.vendor_id) throw httpErr(400, 'ลูกค้ารายนี้ยังไม่ได้ผูกกับผู้ขาย (ตั้งที่ข้อมูลลูกค้า ช่อง "เป็นผู้ขายรหัส")');
        const base = await getBaseCurrencyCode(db);
        const ex = Number(req.query.exclude_id) || null;
        const inNet = (side) => `(SELECT n.doc_no FROM ar_ap_netting_line l JOIN ar_ap_netting n ON n.id = l.netting_id
              WHERE l.side = '${side}' AND l.transaction_id = t.id AND n.status IN ${OPEN} AND n.id IS DISTINCT FROM $3::int
              ORDER BY n.id DESC LIMIT 1) AS in_net_no`;
        const ar = (await db.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.due_date, d.doc_code, d.sys_doc_type,
                   t.total_amount_lc::float AS total_amount_lc, t.balance_amount_lc::float AS balance_amount_lc, t.branch_id,
                   ${inNet('AR')}
              FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.customer_id = $1 AND t.status = 'Posted' AND t.balance_amount_lc > 0.005
               AND d.sys_doc_type IN ${AR_TYPES} AND COALESCE(t.currency_code, $2) = $2
             ORDER BY t.due_date NULLS LAST, t.doc_date, t.doc_no`, [cust.id, base, ex])).rows;
        const ap = (await db.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.due_date, d.doc_code, d.sys_doc_type, t.tax_invoice_no,
                   t.total_amount_lc::float AS total_amount_lc, t.balance_amount_lc::float AS balance_amount_lc, t.branch_id,
                   ${inNet('AP')},
                   (SELECT r.run_number FROM ap_payment_run_detail rd JOIN ap_payment_run r ON r.id = rd.run_id
                     WHERE rd.ap_transaction_id = t.id AND r.status IN ${OPEN} ORDER BY r.id DESC LIMIT 1) AS in_run_no
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.vendor_id = $1 AND t.status = 'Posted' AND t.balance_amount_lc > 0.005
               AND d.sys_doc_type IN ${AP_TYPES} AND COALESCE(t.currency_code, $2) = $2
             ORDER BY t.due_date NULLS LAST, t.doc_date, t.doc_no`, [cust.vendor_id, base, ex])).rows;
        res.json({ customer: cust, base_currency: base, ar, ap });
    } catch (err) { errOut(res, err, 'loading open items'); }
};

// ── ตรวจข้อมูล + สร้างเอกสาร ───────────────────────────────────────────────

// body: { doc_date, customer_id, vendor_id, description, branch_id?, ar_items: [{id, amount}], ap_items: [{id, amount}] }
// excludeId = เอกสารหักกลบนี้เอง (ไม่นับว่าชนกับตัวเอง)
const prepareNetting = async (db, body, excludeId = null) => {
    if (!body.doc_date) throw httpErr(400, 'กรุณาระบุวันที่');
    const cust = (await db.query(
        `SELECT id, customer_code, customer_name_th, vendor_id FROM ar_customer WHERE id = $1`, [body.customer_id])).rows[0];
    if (!cust) throw httpErr(400, 'ไม่พบลูกค้า');
    if (!cust.vendor_id || Number(cust.vendor_id) !== Number(body.vendor_id))
        throw httpErr(400, `ลูกค้า ${cust.customer_code} ไม่ได้ผูกกับผู้ขายรายนี้ (ตั้งที่ข้อมูลลูกค้า ช่อง "เป็นผู้ขายรหัส")`);
    const vend = (await db.query(`SELECT id, vendor_code, vendor_name_th FROM ap_vendor WHERE id = $1`, [cust.vendor_id])).rows[0];
    const base = await getBaseCurrencyCode(db);

    const load = async (side, items) => {
        const list = (items || []).map(x => ({ id: Number(x.id), amount: round2(x.amount) })).filter(x => x.id);
        if (!list.length) throw httpErr(400, side === 'AR' ? 'กรุณาเลือกใบแจ้งหนี้ (ลูกหนี้) อย่างน้อย 1 ใบ' : 'กรุณาเลือกใบตั้งหนี้ (เจ้าหนี้) อย่างน้อย 1 ใบ');
        if (new Set(list.map(x => x.id)).size !== list.length) throw httpErr(400, 'เลือกเอกสารซ้ำ');
        const t = side === 'AR' ? 'ar_transaction' : 'ap_transaction';
        const partyCol = side === 'AR' ? 'customer_id' : 'vendor_id';
        const rows = (await db.query(`
            SELECT t.id, t.doc_no, t.status, t.${partyCol} AS party_id, t.balance_amount_lc::float AS balance,
                   COALESCE(t.currency_code, $2) AS currency_code, t.branch_id, d.sys_doc_type
              FROM ${t} t JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = ANY($1::int[])`,
            [list.map(x => x.id), base])).rows;
        const byId = new Map(rows.map(r => [r.id, r]));
        const allowed = side === 'AR' ? ['10', '30'] : ['10', '50'];
        const party = side === 'AR' ? cust.id : vend.id;
        return list.map(x => {
            const r = byId.get(x.id);
            if (!r) throw httpErr(400, `ไม่พบเอกสาร ${side} id ${x.id}`);
            if (Number(r.party_id) !== Number(party)) throw httpErr(400, `${r.doc_no} ไม่ใช่เอกสารของ${side === 'AR' ? 'ลูกค้า' : 'ผู้ขาย'}รายนี้`);
            if (r.status !== 'Posted' || !allowed.includes(r.sys_doc_type)) throw httpErr(400, `${r.doc_no} ไม่ใช่เอกสารที่ค้างชำระ`);
            if (r.currency_code !== base) throw httpErr(400, `${r.doc_no} เป็นสกุลเงิน ${r.currency_code} — หักกลบได้เฉพาะเอกสารสกุลเงินหลัก (${base})`);
            if (x.amount <= 0) throw httpErr(400, `ยอดหักกลบของ ${r.doc_no} ต้องมากกว่า 0`);
            if (x.amount > round2(r.balance) + 0.005) throw httpErr(400, `ยอดหักกลบของ ${r.doc_no} (${x.amount.toFixed(2)}) เกินยอดค้าง (${round2(r.balance).toFixed(2)})`);
            return { ...x, doc_no: r.doc_no, branch_id: r.branch_id };
        });
    };
    const arDocs = await load('AR', body.ar_items);
    const apDocs = await load('AP', body.ap_items);
    const arTotal = round2(arDocs.reduce((s, x) => s + x.amount, 0));
    const apTotal = round2(apDocs.reduce((s, x) => s + x.amount, 0));
    if (Math.abs(arTotal - apTotal) > 0.005)
        throw httpErr(400, `ยอดหักกลบฝั่งลูกหนี้ ${arTotal.toFixed(2)} ไม่เท่ากับฝั่งเจ้าหนี้ ${apTotal.toFixed(2)}`);

    // เอกสารเดียวกันอยู่ในการหักกลบที่ยังไม่โพสต์ฉบับอื่น / ใบตั้งหนี้อยู่ในใบขออนุมัติจ่ายหรือชุดจ่ายที่ยังไม่จ่าย
    const dup = (await db.query(`
        SELECT n.doc_no, l.side, l.transaction_id FROM ar_ap_netting_line l JOIN ar_ap_netting n ON n.id = l.netting_id
         WHERE n.status IN ${OPEN} AND n.id IS DISTINCT FROM $3::int
           AND ((l.side = 'AR' AND l.transaction_id = ANY($1::int[])) OR (l.side = 'AP' AND l.transaction_id = ANY($2::int[])))
         LIMIT 1`, [arDocs.map(x => x.id), apDocs.map(x => x.id), excludeId])).rows[0];
    if (dup) {
        const d = [...arDocs, ...apDocs].find(x => x.id === dup.transaction_id);
        throw httpErr(400, `${d?.doc_no || dup.transaction_id} อยู่ในการหักกลบ ${dup.doc_no} ที่ยังไม่โพสต์แล้ว`);
    }
    const conflict = await findOpenConflict(db, apDocs.map(x => x.id));
    if (conflict) throw httpErr(400, conflictMessage(conflict));

    // สาขา: ระบุมา หรือสาขาเดียวกันของทุกเอกสาร (ต่างสาขา = ไม่ระบุ — ถ้าผังบัญชีบังคับสาขา การโพสต์จะแจ้ง)
    const branches = [...new Set([...arDocs, ...apDocs].map(x => x.branch_id).filter(Boolean))];
    const branchId = body.branch_id || (branches.length === 1 ? branches[0] : null);
    return { cust, vend, arDocs, apDocs, total: arTotal, base, branchId };
};

// สร้างใบเสร็จ AR + ใบจ่าย AP ที่โพสต์แล้ว (ภายใน transaction ของผู้เรียก) — คืน { ar, ap }
const postPair = async (client, { docNo, docDate, description, prep, setup, userName }) => {
    const pmCode = setup.payment_method_code || 'OFFSET';
    const pmName = setup.payment_method_name_th || 'หักกลบลบหนี้';
    const payment = {
        payment_method_id: setup.payment_method_id || null, payment_method_code: pmCode, payment_method_name: pmName,
        payment_method_type: 'OFFSET', cm_bank_account_id: null, gl_account_id: setup.clearing_account_id,
        amount_lc: prep.total, amount_fc: prep.total, ref_no: docNo,
    };
    const totals = { subtotal_fc: prep.total, subtotal_lc: prep.total, before_vat_fc: prep.total, before_vat_lc: prep.total,
                     total_amount_fc: prep.total, total_amount_lc: prep.total };
    const desc = description || `หักกลบลบหนี้ ${docNo}`;
    const ar = await insertArTransaction(client, {
        header: {
            doc_id: setup.ar_doc_id, doc_no: 'AUTO', doc_date: docDate,
            customer_id: prep.cust.id, customer_code: prep.cust.customer_code, customer_name_th: prep.cust.customer_name_th,
            currency_code: prep.base, exchange_rate: 1, ...totals,
            ref_no: docNo, description: `${desc} (หักกับผู้ขาย ${prep.vend.vendor_code})`,
            branch_id: prep.branchId, created_by: userName,
        },
        details: [],
        applies: prep.arDocs.map(x => ({ applied_to_id: x.id, applied_amount_lc: x.amount, applied_amount_fc: x.amount, apply_type: 'invoice' })),
        payments: [payment], whts: [], salespersons: [], action: 'Post',
    });
    const ap = await insertApTransaction(client, {
        header: {
            doc_id: setup.ap_doc_id, doc_no: 'AUTO', doc_date: docDate,
            vendor_id: prep.vend.id, vendor_code: prep.vend.vendor_code, vendor_name_th: prep.vend.vendor_name_th,
            currency_code: prep.base, exchange_rate: 1, ...totals,
            ref_no: docNo, description: `${desc} (หักกับลูกค้า ${prep.cust.customer_code})`,
            branch_id: prep.branchId, created_by: userName,
        },
        details: [],
        applies: prep.apDocs.map(x => ({ applied_to_id: x.id, applied_amount_lc: x.amount, applied_amount_fc: x.amount, apply_type: 'invoice' })),
        payments: [payment], whts: [], action: 'Post',
    }, { preApproved: true }); // ผ่านการอนุมัติที่เอกสารหักกลบแล้ว (วงเงินอนุมัติจ่ายตามยอดหักกลบ)
    return { ar, ap };
};

const journalOf = async (db, table, id) => {
    const g = (await db.query(`SELECT gl_entry_id FROM ${table} WHERE id = $1`, [id])).rows[0]?.gl_entry_id;
    if (!g) return [];
    const lines = (await db.query(`
        SELECT account_id, description, debit_lc AS debit, credit_lc AS credit, branch_id
          FROM gl_entry_detail WHERE header_id = $1 ORDER BY line_no`, [g])).rows;
    return describeJournalLines(db, lines);
};

// ลองโพสต์ในทรานแซกชันแล้วย้อนกลับ — ได้รายการบัญชีจริงของใบเสร็จและใบจ่าย (และพบปัญหาการโพสต์ก่อนส่งอนุมัติ)
const trialJournal = async (pool, body, excludeId) => {
    await ensureArCreateSchema(pool);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const setup = await loadSetup(client);
        const sp = setupProblem(setup);
        if (sp) throw httpErr(400, sp);
        const prep = await prepareNetting(client, body, excludeId);
        const { ar, ap } = await postPair(client, {
            docNo: body.doc_no || '(ตัวอย่าง)', docDate: body.doc_date, description: body.description, prep, setup, userName: null });
        return {
            total: prep.total,
            ar_journal: await journalOf(client, 'ar_transaction', ar.id),
            ap_journal: await journalOf(client, 'ap_transaction', ap.id),
        };
    } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
    }
};

// ── เอกสารหักกลบ ────────────────────────────────────────────────────────────

const nextDocNo = async (client, date) => {
    await client.query(`LOCK TABLE ar_ap_netting IN SHARE ROW EXCLUSIVE MODE`);
    const prefix = `NT${String(date).slice(0, 7).replace('-', '')}-`;
    const last = (await client.query(`
        SELECT MAX(CAST(SUBSTRING(doc_no FROM $2::int) AS INTEGER)) AS n FROM ar_ap_netting
         WHERE doc_no LIKE $1 AND SUBSTRING(doc_no FROM $2::int) ~ '^[0-9]+$'`, [`${prefix}%`, prefix.length + 1])).rows[0].n || 0;
    return `${prefix}${String(last + 1).padStart(4, '0')}`;
};

// รายการของเอกสารในรูปแบบ body ของ prepare
const bodyOf = async (db, n) => {
    const lines = (await db.query(`
        SELECT side, transaction_id AS id, amount_lc::float AS amount FROM ar_ap_netting_line
         WHERE netting_id = $1 ORDER BY sort_order, id`, [n.id])).rows;
    return {
        doc_no: n.doc_no, doc_date: dateStr(n.doc_date), customer_id: n.customer_id, vendor_id: n.vendor_id,
        description: n.description, branch_id: n.branch_id,
        ar_items: lines.filter(l => l.side === 'AR'), ap_items: lines.filter(l => l.side === 'AP'),
    };
};

// GET /ar_ap_netting?status=
const listNettings = async (req, res) => {
    try {
        await ensureNettingSchema(req.dbPool);
        const params = [];
        let where = `n.status <> 'Deleted'`;
        if (req.query.status) { params.push(req.query.status); where = `n.status = $1`; }
        const r = await req.dbPool.query(`
            SELECT n.id, n.doc_no, n.doc_date, n.amount_lc::float AS amount_lc, n.status, n.description,
                   n.ar_doc_no, n.ap_doc_no, n.created_by,
                   c.customer_code, c.customer_name_th, c.customer_name_en, v.vendor_code, v.vendor_name_th, v.vendor_name_en
              FROM ar_ap_netting n JOIN ar_customer c ON c.id = n.customer_id JOIN ap_vendor v ON v.id = n.vendor_id
             WHERE ${where} ORDER BY n.doc_date DESC, n.id DESC`, params);
        res.json(r.rows);
    } catch (err) { errOut(res, err, 'listing'); }
};

// GET /ar_ap_netting/:id — หัว + รายการ + ขั้นตอนอนุมัติ + ประวัติการถอย
const getNetting = async (req, res) => {
    try {
        await ensureNettingSchema(req.dbPool);
        const id = Number(req.params.id);
        const n = (await req.dbPool.query(`
            SELECT n.*, n.amount_lc::float AS amount_lc,
                   c.customer_code, c.customer_name_th, c.customer_name_en, v.vendor_code, v.vendor_name_th, v.vendor_name_en
              FROM ar_ap_netting n JOIN ar_customer c ON c.id = n.customer_id JOIN ap_vendor v ON v.id = n.vendor_id
             WHERE n.id = $1`, [id])).rows[0];
        if (!n) throw httpErr(404, 'Not found');
        const lines = (await req.dbPool.query(`
            SELECT l.id, l.side, l.transaction_id, l.amount_lc::float AS amount_lc,
                   COALESCE(ar.doc_no, ap.doc_no) AS doc_no, COALESCE(ar.doc_date, ap.doc_date) AS doc_date,
                   COALESCE(ar.due_date, ap.due_date) AS due_date,
                   COALESCE(ar.balance_amount_lc, ap.balance_amount_lc)::float AS balance_amount_lc
              FROM ar_ap_netting_line l
              LEFT JOIN ar_transaction ar ON l.side = 'AR' AND ar.id = l.transaction_id
              LEFT JOIN ap_transaction ap ON l.side = 'AP' AND ap.id = l.transaction_id
             WHERE l.netting_id = $1 ORDER BY l.side DESC, l.sort_order, l.id`, [id])).rows;
        res.json({
            ...n, doc_date: dateStr(n.doc_date), lines,
            approvals: await DA.loadApprovals(req.dbPool, KIND, id),
            reverse_history: await getReverseHistory(req.dbPool, 'ar_ap_netting', id),
        });
    } catch (err) { errOut(res, err, 'fetching'); }
};

// POST /ar_ap_netting — สร้างเป็น Draft
const createNetting = async (req, res) => {
    const userName = req.headers.username || null;
    await ensureNettingSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const body = req.body || {};
        const prep = await prepareNetting(client, body);
        const docNo = await nextDocNo(client, body.doc_date);
        const n = (await client.query(`
            INSERT INTO ar_ap_netting (doc_no, doc_date, customer_id, vendor_id, amount_lc, description, branch_id, status, created_by, updated_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,'Draft',$8,$8) RETURNING id, doc_no`,
            [docNo, body.doc_date, prep.cust.id, prep.vend.id, prep.total, body.description || null, prep.branchId, userName])).rows[0];
        let i = 0;
        for (const [side, list] of [['AR', prep.arDocs], ['AP', prep.apDocs]]) {
            for (const x of list) {
                await client.query(`INSERT INTO ar_ap_netting_line (netting_id, side, transaction_id, amount_lc, sort_order) VALUES ($1,$2,$3,$4,$5)`,
                    [n.id, side, x.id, x.amount, i++]);
            }
        }
        await client.query('COMMIT');
        res.status(201).json(n);
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        errOut(res, err, 'creating');
    } finally { client.release(); }
};

// POST /ar_ap_netting/preview (body) — ตัวอย่างรายการบัญชีก่อนบันทึก
const previewBody = async (req, res) => {
    try {
        await ensureNettingSchema(req.dbPool);
        res.json(await trialJournal(req.dbPool, req.body || {}, null));
    } catch (err) { errOut(res, err, 'previewing'); }
};

// POST /ar_ap_netting/:id/preview — รายการบัญชีของเอกสาร (โพสต์แล้ว = รายการจริง)
const previewNetting = async (req, res) => {
    try {
        await ensureNettingSchema(req.dbPool);
        const n = (await req.dbPool.query(`SELECT * FROM ar_ap_netting WHERE id = $1`, [req.params.id])).rows[0];
        if (!n) throw httpErr(404, 'Not found');
        if (n.status === 'Posted' || n.status === 'Void') {
            return res.json({
                total: Number(n.amount_lc),
                ar_journal: n.ar_transaction_id ? await journalOf(req.dbPool, 'ar_transaction', n.ar_transaction_id) : [],
                ap_journal: n.ap_transaction_id ? await journalOf(req.dbPool, 'ap_transaction', n.ap_transaction_id) : [],
            });
        }
        res.json(await trialJournal(req.dbPool, await bodyOf(req.dbPool, n), n.id));
    } catch (err) { errOut(res, err, 'previewing'); }
};

// โหลดเอกสารแบบล็อกแถว แล้วทำงานในทรานแซกชันเดียว
const action = (label, okMsg, work) => async (req, res) => {
    const ctx = {
        userId: userIdOf(req), userName: req.headers.username || null,
        menuId: req.body?.menu_id, remarks: req.body?.remarks, reason: reasonOf(req),
    };
    await ensureNettingSchema(req.dbPool);
    await ensureArCreateSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const n = (await client.query(`SELECT * FROM ar_ap_netting WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
        if (!n) throw httpErr(404, 'Not found');
        const out = await work(client, n, ctx);
        await client.query('COMMIT');
        res.status(200).json({ message: (typeof out === 'string' && out) || okMsg, ...(out && typeof out === 'object' ? out : {}) });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        errOut(res, err, label);
    } finally { client.release(); }
};

const setStatus = (client, id, status, userName) => client.query(
    `UPDATE ar_ap_netting SET status = $1, updated_at = NOW(), updated_by = $2 WHERE id = $3`, [status, userName, id]);

// DELETE /:id — Draft เท่านั้น (เก็บไว้เป็นสถานะ Deleted)
const deleteNetting = action('deleting', 'ลบสำเร็จ', async (client, n, { userName }) => {
    if (n.status !== 'Draft') throw httpErr(400, 'ลบได้เฉพาะเอกสารที่เป็น Draft เท่านั้น');
    await setStatus(client, n.id, 'Deleted', userName);
});

// PUT /:id/submit { menu_id } — Draft → Submitted (ไม่มีผู้อนุมัติ + เมนูให้ผ่าน → Approved ทันที)
const submitNetting = action('submitting', 'ส่งอนุมัติสำเร็จ', async (client, n, { menuId, userName }) => {
    if (!menuId) throw httpErr(400, 'ต้องระบุ menu_id');
    if (n.status !== 'Draft') throw httpErr(400, 'ส่งอนุมัติได้เฉพาะเอกสารที่เป็น Draft เท่านั้น');
    await prepareNetting(client, await bodyOf(client, n), n.id); // ยอดค้างอาจเปลี่ยนตั้งแต่บันทึกร่าง
    const q = await DA.buildQueue(client, { kind: KIND, recordId: n.id, menuId, paymentAmount: Number(n.amount_lc) });
    await client.query(`UPDATE ar_ap_netting SET status = 'Submitted', approval_mode = $1, updated_at = NOW(), updated_by = $2 WHERE id = $3`,
        [q.mode, userName, n.id]);
    if (q.count === 0) {
        await setStatus(client, n.id, 'Approved', userName);
        return 'ส่งอนุมัติสำเร็จ (ข้ามขั้นตอนอนุมัติ)';
    }
});

// PUT /:id/approve
const approveNetting = action('approving', 'อนุมัติสำเร็จ', async (client, n, { userId, userName, remarks }) => {
    if (!userId) throw httpErr(401, 'ต้องระบุ UserId');
    if (n.status !== 'Submitted') throw httpErr(400, 'อนุมัติได้เฉพาะเอกสารที่เป็น Submitted เท่านั้น');
    const done = await DA.approveStep(client, { kind: KIND, recordId: n.id, userId, mode: n.approval_mode, remarks });
    if (done) await setStatus(client, n.id, 'Approved', userName);
});

// PUT /:id/reject — Submitted → Draft
const rejectNetting = action('rejecting', 'ปฏิเสธและส่งกลับไปเป็นร่างสำเร็จ', async (client, n, { userId, userName, remarks }) => {
    if (!userId) throw httpErr(401, 'ต้องระบุ UserId');
    if (n.status !== 'Submitted') throw httpErr(400, 'ปฏิเสธได้เฉพาะเอกสารที่เป็น Submitted เท่านั้น');
    await DA.rejectStep(client, { kind: KIND, recordId: n.id, userId, remarks });
    await setStatus(client, n.id, 'Draft', userName);
});

// PUT /:id/reverse { reason } — Submitted/Approved → Draft (ต้องขออนุมัติใหม่)
const reverseNetting = action('reversing', 'ถอยเป็นร่างสำเร็จ', async (client, n, { userId, userName, reason }) => {
    if (!['Submitted', 'Approved'].includes(n.status)) throw httpErr(400, 'ถอยเป็นร่างได้เฉพาะเอกสารที่เป็น Submitted หรือ Approved เท่านั้น (โพสต์แล้วใช้ "ยกเลิก")');
    if (!reason) throw httpErr(400, 'กรุณาระบุเหตุผล');
    await DA.skipPending(client, KIND, n.id);
    await setStatus(client, n.id, 'Draft', userName);
    await logReverse(client, {
        sysModule: '11', tableName: 'ar_ap_netting', recordId: n.id, docNo: n.doc_no,
        fromStatus: n.status, toStatus: 'Draft', reason, userId,
    });
});

// PUT /:id/post — Approved → Posted: สร้างใบเสร็จ AR + ใบจ่าย AP (ต้องอนุมัติแล้วเท่านั้น)
const postNetting = action('posting', 'โพสต์สำเร็จ', async (client, n, { userName }) => {
    if (n.status !== 'Approved') throw httpErr(400, 'โพสต์ได้เฉพาะเอกสารที่อนุมัติแล้วเท่านั้น');
    const setup = await loadSetup(client);
    const sp = setupProblem(setup);
    if (sp) throw httpErr(400, sp);
    const body = await bodyOf(client, n);
    const prep = await prepareNetting(client, body, n.id);
    if (Math.abs(prep.total - Number(n.amount_lc)) > 0.005) throw httpErr(400, 'ยอดหักกลบไม่ตรงกับที่อนุมัติ — กรุณาถอยเป็นร่างแล้วขออนุมัติใหม่');
    const { ar, ap } = await postPair(client, { docNo: n.doc_no, docDate: body.doc_date, description: n.description, prep, setup, userName });
    await client.query(`
        UPDATE ar_ap_netting SET status = 'Posted', ar_transaction_id = $1, ar_doc_no = $2, ap_transaction_id = $3, ap_doc_no = $4,
               posted_by = $5, posted_at = NOW(), updated_by = $5, updated_at = NOW()
         WHERE id = $6`, [ar.id, ar.doc_no, ap.id, ap.doc_no, userName, n.id]);
    return { ar_doc_no: ar.doc_no, ap_doc_no: ap.doc_no };
});

// PUT /:id/void { reason } — Posted → Void: ยกเลิกใบเสร็จและใบจ่ายพร้อมกัน (กลับรายการบัญชีวันนี้ คืนยอดค้าง)
const voidNetting = action('voiding', 'ยกเลิกสำเร็จ', async (client, n, { userId, userName, reason }) => {
    if (n.status !== 'Posted') throw httpErr(400, 'ยกเลิกได้เฉพาะเอกสารที่โพสต์แล้วเท่านั้น');
    if (!reason) throw httpErr(400, 'กรุณาระบุเหตุผลการยกเลิก');
    const voidReason = `[ยกเลิกหักกลบ ${n.doc_no}] ${reason}`;
    const r1 = await voidArDocument(client, n.ar_transaction_id, { voidReason, userId, userName });
    if (r1.error) throw httpErr(r1.httpStatus || 400, `ใบเสร็จ ${n.ar_doc_no}: ${r1.error}`);
    const r2 = await voidApDocument(client, n.ap_transaction_id, { voidReason, userId, userName });
    if (r2.message) throw httpErr(r2.httpStatus || 400, `ใบจ่ายชำระ ${n.ap_doc_no}: ${r2.message}`);
    await client.query(`
        UPDATE ar_ap_netting SET status = 'Void', void_reason = $1, voided_by = $2, voided_at = NOW(), updated_by = $2, updated_at = NOW()
         WHERE id = $3`, [reason, userName, n.id]);
    await logReverse(client, {
        sysModule: '11', tableName: 'ar_ap_netting', recordId: n.id, docNo: n.doc_no,
        fromStatus: 'Posted', toStatus: 'Void', reason, userId,
    });
});

// GET /ar_ap_netting/my_pending — เอกสารที่ถึงคิวผู้ใช้นี้อนุมัติ (กระดิ่งหน้า Home)
const fetchMyPending = async (req, res) => {
    const userId = userIdOf(req);
    if (!userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    try {
        await ensureNettingSchema(req.dbPool);
        const r = await req.dbPool.query(`
            SELECT n.id, n.doc_no, n.doc_date, n.description, n.amount_lc::float AS total_amount_lc, n.created_by AS submitted_by,
                   c.customer_code, c.customer_name_th, v.vendor_code
              FROM ar_ap_netting n JOIN ar_customer c ON c.id = n.customer_id JOIN ap_vendor v ON v.id = n.vendor_id
             WHERE n.status = 'Submitted' AND ${DA.myTurnSql('n', '$1', '$2')}
             ORDER BY n.doc_date DESC, n.id DESC`, [KIND, userId]);
        res.json(r.rows);
    } catch (err) { errOut(res, err, 'fetching pending'); }
};

module.exports = {
    getSetup, saveSetup, listPairs, balanceReport, linkSuggestions, linkPairs, openItems,
    listNettings, getNetting, createNetting, previewBody, previewNetting,
    deleteNetting, submitNetting, approveNetting, rejectNetting, reverseNetting, postNetting, voidNetting, fetchMyPending,
    prepareNetting, postPair, loadSetup,
};
