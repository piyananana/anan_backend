// controllers/cm/cmMasterToolsController.js
// ข้อมูลสรุปสำหรับหน้าจอข้อมูลหลัก CM แบบ B ของ IM (user 2026-11-28, project_cm_master_screens_redesign)
//   GET /cm_bank_account/balances      ยอดคงเหลือ/รายการยังไม่กระทบยอด/เช็คคงเหลือ ของทุกบัญชี (การ์ดแผงซ้าย)
//   GET /cm_bank_account/:id/summary   ตัวเลขสรุป + บัญชี GL ตามประเภทการชำระเงิน + รายการล่าสุด + สมุดเช็ค
// ยอดคงเหลือคิดแบบเดียวกับ utils/cmBankBalance.js (ยอดยกมาล่าสุด + เงินเข้า − เงินออก + ผลปรับมูลค่า FX ที่ Post)
const { httpStatus } = require('../../utils/httpStatus');
const { bankBalanceLc } = require('../../utils/cmBankBalance');
const { today } = require('../../utils/dateUtil');

const has = async (db, table) =>
    (await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${table}`])).rows[0].ok;

const hasCol = async (db, table, col) =>
    (await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`, [table, col])).rows.length > 0;

const num = (v) => Math.round((Number(v) || 0) * 100) / 100;

// เช็คคงเหลือของเล่ม: เลขสุดท้าย − เลขถัดไป + 1 (เล่มที่ไม่ใช่ Active = 0, เลขไม่ใช่ตัวเลข = ไม่ทราบ)
const REMAIN_SQL = `CASE WHEN cb.status <> 'Active' THEN 0
    WHEN cb.end_check_no ~ '^[0-9]+$' AND COALESCE(cb.next_check_no, cb.start_check_no) ~ '^[0-9]+$'
      THEN GREATEST(cb.end_check_no::bigint - COALESCE(cb.next_check_no, cb.start_check_no)::bigint + 1, 0)
    ELSE NULL END`;
const SIZE_SQL = `CASE WHEN cb.end_check_no ~ '^[0-9]+$' AND cb.start_check_no ~ '^[0-9]+$'
      THEN GREATEST(cb.end_check_no::bigint - cb.start_check_no::bigint + 1, 0) ELSE NULL END`;

// ยอดคงเหลือทุกบัญชีในครั้งเดียว (เหมือน bankBalanceLc แต่เป็นชุด)
const balancesSql = async (db) => {
    const ob = await has(db, 'cm_bank_opening_balance');
    const rc = await has(db, 'cm_receipt');
    const pm = await has(db, 'cm_payment');
    const fx = await has(db, 'cm_bank_fx_revaluation') && await has(db, 'cm_bank_fx_revaluation_line');
    const cb = await has(db, 'cm_checkbook');
    const recRc = rc && await hasCol(db, 'cm_receipt', 'is_reconciled');
    const recPm = pm && await hasCol(db, 'cm_payment', 'is_reconciled');
    const after = (col) => `AND (o.d IS NULL OR ${col} > o.d)`;
    return `
      SELECT ba.id,
             ${ob ? 'COALESCE(o.bal, 0)' : '0'}
             ${rc ? `+ COALESCE((SELECT SUM(amount_lc) FROM cm_receipt r WHERE r.bank_account_id = ba.id AND r.status NOT IN ('Voided', 'Bounced') AND r.receipt_date <= $1::date ${after('r.receipt_date')}), 0)` : ''}
             ${pm ? `- COALESCE((SELECT SUM(amount_lc) FROM cm_payment p WHERE p.bank_account_id = ba.id AND p.status <> 'Voided' AND p.payment_date <= $1::date ${after('p.payment_date')}), 0)` : ''}
             ${fx ? `+ COALESCE((SELECT SUM(rl.fx_gain_loss) FROM cm_bank_fx_revaluation_line rl JOIN cm_bank_fx_revaluation rv ON rv.id = rl.revaluation_id
                       WHERE rl.bank_account_id = ba.id AND rv.status = 'Posted' AND rv.revaluation_date <= $1::date ${after('rv.revaluation_date')}), 0)
                     - COALESCE((SELECT SUM(rl.fx_gain_loss) FROM cm_bank_fx_revaluation_line rl JOIN cm_bank_fx_revaluation rv ON rv.id = rl.revaluation_id
                       WHERE rl.bank_account_id = ba.id AND rv.status = 'Posted' AND to_jsonb(rv)->>'method' = 'REVERSING'
                         AND (to_jsonb(rv)->>'reversal_date')::date <= $1::date ${after("(to_jsonb(rv)->>'reversal_date')::date")}), 0)` : ''}
               AS balance,
             ${recRc ? `(SELECT COUNT(*) FROM cm_receipt r WHERE r.bank_account_id = ba.id AND r.status NOT IN ('Voided', 'Bounced') AND r.is_reconciled IS NOT TRUE)` : '0'}
             + ${recPm ? `(SELECT COUNT(*) FROM cm_payment p WHERE p.bank_account_id = ba.id AND p.status <> 'Voided' AND p.is_reconciled IS NOT TRUE)` : '0'}
               AS unreconciled_count,
             ${cb ? `(SELECT SUM(${REMAIN_SQL}) FROM cm_checkbook cb WHERE cb.bank_account_id = ba.id)` : 'NULL'} AS checks_left,
             ${cb ? `(SELECT COUNT(*) FROM cm_checkbook cb WHERE cb.bank_account_id = ba.id AND cb.status = 'Active')` : '0'} AS active_books
        FROM cm_bank_account ba
        ${ob ? `LEFT JOIN LATERAL (SELECT opening_balance AS bal, as_of_date AS d FROM cm_bank_opening_balance
                   WHERE bank_account_id = ba.id AND as_of_date <= $1::date ORDER BY as_of_date DESC LIMIT 1) o ON TRUE`
             : 'LEFT JOIN LATERAL (SELECT NULL::numeric AS bal, NULL::date AS d) o ON TRUE'}`;
};

const fetchBankBalances = async (req, res) => {
    try {
        const db = req.dbPool;
        const rows = (await db.query(await balancesSql(db), [today()])).rows;
        res.json(rows.map((r) => ({
            id: r.id,
            balance: num(r.balance),
            unreconciled_count: Number(r.unreconciled_count) || 0,
            checks_left: r.checks_left == null ? null : Number(r.checks_left),
            active_books: Number(r.active_books) || 0,
        })));
    } catch (err) {
        console.error('Error fetching cm bank balances:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const fetchBankSummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const ba = (await db.query(`
            SELECT ba.id, ba.gl_account_id, ga.account_code AS gl_account_code,
                   ga.account_name_thai AS gl_account_name_th, ga.account_name_eng AS gl_account_name_en
              FROM cm_bank_account ba LEFT JOIN gl_account ga ON ga.id = ba.gl_account_id WHERE ba.id = $1`, [id])).rows[0];
        if (!ba) return res.status(404).json({ error: 'Not found' });
        const d = today();
        const balance = await bankBalanceLc(db, id, d);

        // รายการที่ยังไม่กระทบยอด
        const unrec = { in_count: 0, in_amount: 0, out_count: 0, out_amount: 0 };
        let lastReconcile = null;
        if (await has(db, 'cm_receipt') && await hasCol(db, 'cm_receipt', 'is_reconciled')) {
            const u = (await db.query(`SELECT COUNT(*) FILTER (WHERE is_reconciled IS NOT TRUE) n,
                         COALESCE(SUM(amount_lc) FILTER (WHERE is_reconciled IS NOT TRUE),0) a,
                         to_char(MAX(reconcile_date) FILTER (WHERE is_reconciled),'YYYY-MM-DD') lr
                  FROM cm_receipt WHERE bank_account_id = $1 AND status NOT IN ('Voided', 'Bounced')`, [id])).rows[0];
            unrec.in_count = Number(u.n); unrec.in_amount = num(u.a);
            lastReconcile = u.lr;
        }
        if (await has(db, 'cm_payment') && await hasCol(db, 'cm_payment', 'is_reconciled')) {
            const u = (await db.query(`SELECT COUNT(*) FILTER (WHERE is_reconciled IS NOT TRUE) n,
                         COALESCE(SUM(amount_lc) FILTER (WHERE is_reconciled IS NOT TRUE),0) a,
                         to_char(MAX(reconcile_date) FILTER (WHERE is_reconciled),'YYYY-MM-DD') lr
                  FROM cm_payment WHERE bank_account_id = $1 AND status <> 'Voided'`, [id])).rows[0];
            unrec.out_count = Number(u.n); unrec.out_amount = num(u.a);
            if (u.lr && (!lastReconcile || u.lr > lastReconcile)) lastReconcile = u.lr;
        }

        // ใบแจ้งยอดล่าสุด
        let lastStatement = null;
        if (await has(db, 'cm_bank_statement')) {
            lastStatement = (await db.query(`
                SELECT to_char(statement_date_from,'YYYY-MM-DD') AS date_from, to_char(statement_date_to,'YYYY-MM-DD') AS date_to,
                       closing_balance, status
                  FROM cm_bank_statement WHERE bank_account_id = $1 AND status <> 'Deleted'
                 ORDER BY statement_date_to DESC, id DESC LIMIT 1`, [id])).rows[0] || null;
            if (lastStatement) lastStatement.closing_balance = num(lastStatement.closing_balance);
        }

        // บัญชี GL ตามประเภทการชำระเงิน: ประเภทการชำระเงิน › บัญชีธนาคาร
        let methods = [];
        if (await has(db, 'cm_payment_method')) {
            methods = (await db.query(`
                SELECT pm.id, pm.method_code, pm.method_name_th, pm.method_name_en, pm.method_type,
                       pm.gl_account_id, ga.account_code AS gl_account_code,
                       ga.account_name_thai AS gl_account_name_th, ga.account_name_eng AS gl_account_name_en
                  FROM cm_payment_method pm LEFT JOIN gl_account ga ON ga.id = pm.gl_account_id
                 WHERE pm.is_active = TRUE ORDER BY pm.method_code`)).rows.map((m) => ({
                method_code: m.method_code,
                method_name_th: m.method_name_th,
                method_name_en: m.method_name_en,
                method_type: m.method_type,
                source: m.gl_account_id ? 'method' : (ba.gl_account_id ? 'bank' : 'none'),
                gl_account_code: m.gl_account_id ? m.gl_account_code : ba.gl_account_code,
                gl_account_name_th: m.gl_account_id ? m.gl_account_name_th : ba.gl_account_name_th,
                gl_account_name_en: m.gl_account_id ? m.gl_account_name_en : ba.gl_account_name_en,
            }));
        }

        // รายการเข้า-ออก 10 รายการล่าสุด
        const parts = [];
        if (await has(db, 'cm_receipt')) {
            parts.push(`SELECT 'IN' AS dir, id, receipt_date AS dt, ar_doc_no AS doc_no, customer_name_th AS party,
                               payment_method_type, check_no, amount_lc, status, is_reconciled, created_at
                          FROM cm_receipt WHERE bank_account_id = $1 AND status <> 'Voided'`);
        }
        if (await has(db, 'cm_payment')) {
            parts.push(`SELECT 'OUT' AS dir, id, payment_date AS dt, ap_doc_no AS doc_no, payee_name_th AS party,
                               payment_method_type, check_no, amount_lc, status, is_reconciled, created_at
                          FROM cm_payment WHERE bank_account_id = $1 AND status <> 'Voided'`);
        }
        const recent = parts.length === 0 ? [] : (await db.query(`
            SELECT dir, to_char(dt,'YYYY-MM-DD') AS date, doc_no, party, payment_method_type, check_no, amount_lc, status, is_reconciled
              FROM (${parts.join(' UNION ALL ')}) x ORDER BY dt DESC, created_at DESC, id DESC LIMIT 10`, [id])).rows
            .map((r) => ({ ...r, amount_lc: num(r.amount_lc), is_reconciled: r.is_reconciled === true }));

        // สมุดเช็คของบัญชี
        let checkbooks = [];
        if (await has(db, 'cm_checkbook')) {
            checkbooks = (await db.query(`
                SELECT cb.id, cb.checkbook_code, cb.start_check_no, cb.end_check_no, cb.next_check_no, cb.status,
                       to_char(cb.received_date,'YYYY-MM-DD') AS received_date, ${REMAIN_SQL} AS remaining, ${SIZE_SQL} AS size
                  FROM cm_checkbook cb WHERE cb.bank_account_id = $1
                 ORDER BY (cb.status = 'Active') DESC, cb.checkbook_code DESC`, [id])).rows
                .map((r) => ({ ...r, remaining: r.remaining == null ? null : Number(r.remaining), size: r.size == null ? null : Number(r.size) }));
        }
        const active = checkbooks.filter((c) => c.status === 'Active');
        const nextBook = active.slice().sort((a, b) => String(a.next_check_no || '').localeCompare(String(b.next_check_no || '')))[0];

        res.json({
            balance,
            as_of: d,
            unreconciled: unrec,
            last_reconcile_date: lastReconcile || null,
            last_statement: lastStatement,
            methods,
            recent,
            checkbooks,
            checks_left: active.reduce((s, c) => s + (c.remaining || 0), 0),
            active_books: active.length,
            next_check_no: nextBook?.next_check_no || null,
            next_checkbook_code: nextBook?.checkbook_code || null,
        });
    } catch (err) {
        console.error('Error fetching cm bank summary:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// ─── ประเภทการชำระเงิน ──────────────────────────────────────────────────────────
//   GET /cm_payment_method/usage         จำนวนผู้ขายที่ตั้งเป็นช่องทางตั้งต้น ต่อประเภท (การ์ดแผงซ้าย)
//   GET /cm_payment_method/:id/summary   ยอดรับ/จ่ายเดือนนี้ + ผู้ขายที่ใช้ + บัญชี GL ที่ใช้จริง
const vendorHasMethod = async (db) => (await has(db, 'ap_vendor')) && (await hasCol(db, 'ap_vendor', 'payment_method_id'));

const fetchMethodUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const rows = await vendorHasMethod(db)
            ? (await db.query(`SELECT payment_method_id AS id, COUNT(*) AS n FROM ap_vendor WHERE payment_method_id IS NOT NULL GROUP BY 1`)).rows
            : [];
        res.json(rows.map((r) => ({ id: Number(r.id), vendor_count: Number(r.n) })));
    } catch (err) {
        console.error('Error fetching payment method usage:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const fetchMethodSummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const pm = (await db.query(`SELECT id, gl_account_id, cm_bank_account_id FROM cm_payment_method WHERE id = $1`, [id])).rows[0];
        if (!pm) return res.status(404).json({ error: 'Not found' });
        const d = today();
        const monthStart = `${d.slice(0, 7)}-01`;
        const sums = async (table, dateCol) => {
            if (!(await has(db, table))) return { count: 0, amount: 0 };
            const r = (await db.query(`SELECT COUNT(*) n, COALESCE(SUM(amount_lc),0) a FROM ${table}
                 WHERE payment_method_id = $1 AND status <> 'Voided' AND ${dateCol} BETWEEN $2::date AND $3::date`, [id, monthStart, d])).rows[0];
            return { count: Number(r.n), amount: num(r.a) };
        };
        const monthIn = await sums('cm_receipt', 'receipt_date');
        const monthOut = await sums('cm_payment', 'payment_date');

        // ผู้ขายที่ตั้งเป็นช่องทางตั้งต้น (20 รายแรก) + บัญชีรับโอนหลัก
        let vendorCount = 0; let vendorTotal = 0; let vendors = [];
        if (await vendorHasMethod(db)) {
            vendorTotal = Number((await db.query(`SELECT COUNT(*) n FROM ap_vendor`)).rows[0].n);
            vendorCount = Number((await db.query(`SELECT COUNT(*) n FROM ap_vendor WHERE payment_method_id = $1`, [id])).rows[0].n);
            const bank = await has(db, 'ap_vendor_bank_account');
            const grp = await has(db, 'ap_vendor_group');
            vendors = (await db.query(`
                SELECT v.id, v.vendor_code, v.vendor_name_th, v.vendor_name_en, v.is_active,
                       ${grp ? 'g.group_code' : 'NULL'} AS group_code,
                       ${bank ? 'vb.bank_name, vb.account_number' : 'NULL AS bank_name, NULL AS account_number'}
                  FROM ap_vendor v
                  ${grp ? 'LEFT JOIN ap_vendor_group g ON g.id = v.vendor_group_id' : ''}
                  ${bank ? `LEFT JOIN LATERAL (SELECT bank_name, account_number FROM ap_vendor_bank_account b
                               WHERE b.vendor_id = v.id ORDER BY b.is_default DESC NULLS LAST, b.id LIMIT 1) vb ON TRUE` : ''}
                 WHERE v.payment_method_id = $1 ORDER BY v.vendor_code LIMIT 20`, [id])).rows;
        }

        // บัญชี GL ที่ใช้จริง: ของประเภทนี้เอง หรือของบัญชีธนาคารในเอกสาร (ตัวอย่าง 5 บัญชีที่ใช้งาน)
        const gl = pm.gl_account_id
            ? (await db.query(`SELECT account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = $1`, [pm.gl_account_id])).rows[0]
            : null;
        const bankAccounts = (await db.query(`
            SELECT ba.account_code, ba.account_name_th, ba.account_name_en, ga.account_code AS gl_account_code,
                   ga.account_name_thai AS gl_account_name_th, ga.account_name_eng AS gl_account_name_en
              FROM cm_bank_account ba LEFT JOIN gl_account ga ON ga.id = ba.gl_account_id
             WHERE ba.is_active = TRUE
             ORDER BY (ba.id = $1) DESC, ba.account_code LIMIT 5`, [pm.cm_bank_account_id || 0])).rows;
        const bankCount = Number((await db.query(`SELECT COUNT(*) n FROM cm_bank_account WHERE is_active = TRUE`)).rows[0].n);

        res.json({
            month_in: monthIn,
            month_out: monthOut,
            vendor_count: vendorCount,
            vendor_total: vendorTotal,
            vendors,
            gl_source: pm.gl_account_id ? 'method' : 'bank',
            gl_account_code: gl?.account_code || null,
            gl_account_name_th: gl?.account_name_thai || null,
            gl_account_name_en: gl?.account_name_eng || null,
            bank_accounts: bankAccounts,
            bank_account_count: bankCount,
        });
    } catch (err) {
        console.error('Error fetching payment method summary:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// ─── สมุดเช็ค ──────────────────────────────────────────────────────────────────
//   GET /cm_checkbook/account/:bankId/summary  เล่มของบัญชี (คงเหลือ/ใช้ไป) + ตัวเลขสรุป
//   GET /cm_checkbook/:id/checks               เช็คที่ออกจากเล่ม 10 ใบล่าสุด
const paymentHasCheckbook = async (db) => (await has(db, 'cm_payment')) && (await hasCol(db, 'cm_payment', 'checkbook_id'));

const fetchCheckbookAccountSummary = async (req, res) => {
    const bankId = Number(req.params.bankId);
    if (!bankId) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        if (!(await has(db, 'cm_checkbook'))) {
            return res.json({ books: [], checks_left: 0, active_books: 0, next_check_no: null, next_checkbook_code: null,
                month_count: 0, month_amount: 0, pending_count: 0, pending_amount: 0 });
        }
        const withPay = await paymentHasCheckbook(db);
        const books = (await db.query(`
            SELECT cb.id, cb.checkbook_code, cb.start_check_no, cb.end_check_no, cb.next_check_no, cb.status, cb.note,
                   to_char(cb.received_date,'YYYY-MM-DD') AS received_date, ${REMAIN_SQL} AS remaining, ${SIZE_SQL} AS size,
                   ${withPay ? `(SELECT COUNT(*) FROM cm_payment p WHERE p.checkbook_id = cb.id AND p.status <> 'Voided')` : '0'} AS issued_count
              FROM cm_checkbook cb WHERE cb.bank_account_id = $1
             ORDER BY (cb.status = 'Active') DESC, cb.start_check_no`, [bankId])).rows
            .map((r) => ({ ...r, remaining: r.remaining == null ? null : Number(r.remaining), size: r.size == null ? null : Number(r.size), issued_count: Number(r.issued_count) }));
        const active = books.filter((b) => b.status === 'Active');
        // เลขถัดไป = เล่มที่ใช้งานที่เลขถัดไปน้อยที่สุด
        const next = active.filter((b) => b.next_check_no).sort((a, b) =>
            (/^\d+$/.test(a.next_check_no) && /^\d+$/.test(b.next_check_no))
                ? Number(BigInt(a.next_check_no) - BigInt(b.next_check_no)) : String(a.next_check_no).localeCompare(String(b.next_check_no)))[0];
        let month = { n: 0, a: 0 }; let pending = { n: 0, a: 0 };
        if (await has(db, 'cm_payment')) {
            const d = today();
            month = (await db.query(`SELECT COUNT(*) n, COALESCE(SUM(amount_lc),0) a FROM cm_payment
                 WHERE bank_account_id = $1 AND status <> 'Voided' AND COALESCE(check_no,'') <> ''
                   AND payment_date BETWEEN $2::date AND $3::date`, [bankId, `${d.slice(0, 7)}-01`, d])).rows[0];
            pending = (await db.query(`SELECT COUNT(*) n, COALESCE(SUM(amount_lc),0) a FROM cm_payment
                 WHERE bank_account_id = $1 AND status = 'Pending' AND COALESCE(check_no,'') <> ''`, [bankId])).rows[0];
        }
        res.json({
            books,
            checks_left: active.reduce((s, b) => s + (b.remaining || 0), 0),
            active_books: active.length,
            next_check_no: next?.next_check_no || null,
            next_checkbook_code: next?.checkbook_code || null,
            month_count: Number(month.n), month_amount: num(month.a),
            pending_count: Number(pending.n), pending_amount: num(pending.a),
        });
    } catch (err) {
        console.error('Error fetching checkbook summary:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const fetchCheckbookChecks = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const book = (await db.query(`SELECT * FROM cm_checkbook WHERE id = $1`, [id])).rows[0];
        if (!book) return res.status(404).json({ error: 'Not found' });
        if (!(await has(db, 'cm_payment'))) return res.json([]);
        const withPay = await paymentHasCheckbook(db);
        // เช็คของเล่ม = รายการที่อ้างเล่มนี้ หรือเลขเช็คอยู่ในช่วงของเล่ม (รายการเก่าก่อนมีการผูกเล่ม)
        const numeric = /^\d+$/.test(book.start_check_no || '') && /^\d+$/.test(book.end_check_no || '');
        const conds = []; const params = [];
        if (withPay) { params.push(id); conds.push(`p.checkbook_id = $${params.length}`); }
        if (numeric) {
            params.push(book.bank_account_id, book.start_check_no, book.end_check_no);
            const n = params.length;
            conds.push(`(p.bank_account_id = $${n - 2} AND p.check_no ~ '^[0-9]+$' AND p.check_no::numeric BETWEEN $${n - 1}::numeric AND $${n}::numeric)`);
        }
        if (!conds.length) return res.json([]);
        const rows = (await db.query(`
            SELECT p.check_no, to_char(p.check_date,'YYYY-MM-DD') AS check_date, to_char(p.payment_date,'YYYY-MM-DD') AS payment_date,
                   p.payee_name_th, p.ap_doc_no, p.amount_lc, p.status, to_char(p.clearing_date,'YYYY-MM-DD') AS clearing_date
              FROM cm_payment p
             WHERE ${conds.join(' OR ')}
             ORDER BY p.payment_date DESC, p.check_no DESC LIMIT 10`, params)).rows;
        res.json(rows.map((r) => ({ ...r, amount_lc: num(r.amount_lc) })));
    } catch (err) {
        console.error('Error fetching checkbook checks:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

module.exports = {
    fetchBankBalances, fetchBankSummary, fetchMethodUsage, fetchMethodSummary,
    fetchCheckbookAccountSummary, fetchCheckbookChecks,
    has, hasCol, num, REMAIN_SQL, SIZE_SQL,
};

// ─── รูปแบบไฟล์โอนเงิน ───────────────────────────────────────────────────────────
//   POST /cm_bank_file_format/preview   body = รูปแบบที่กำลังแก้ → ตัวอย่างไฟล์ (สร้างด้วยตัวเดียวกับไฟล์จริง)
//                                       + จำนวนผู้ขายที่ใช้งานแต่ยังไม่มีบัญชีรับโอน
const { renderBankFile, SAMPLE_ROWS } = require('../../utils/cmBankFile');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');

const previewBankFile = async (req, res) => {
    try {
        const db = req.dbPool;
        const fmt = req.body || {};
        const baseCode = await getBaseCurrencyCode(db);
        const lines = renderBankFile({ ...fmt, columns: Array.isArray(fmt.columns) ? fmt.columns : [] }, SAMPLE_ROWS(baseCode));
        let noBank = 0;
        if (await has(db, 'ap_vendor') && await has(db, 'ap_vendor_bank_account')) {
            noBank = Number((await db.query(`
                SELECT COUNT(*) n FROM ap_vendor v
                 WHERE v.is_active = TRUE
                   AND NOT EXISTS (SELECT 1 FROM ap_vendor_bank_account b WHERE b.vendor_id = v.id AND COALESCE(b.account_number,'') <> '')`)).rows[0].n);
        }
        res.json({ lines, vendors_without_bank: noBank });
    } catch (err) {
        console.error('Error previewing bank file:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

module.exports.previewBankFile = previewBankFile;
