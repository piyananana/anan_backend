// controllers/cm/cmPreCloseCheckController.js — ตรวจสอบก่อนปิดงวด CM (CM ส่วนที่ 4 — user 2026-12-02)
// ตรวจ ณ วันสิ้นงวดที่เลือก (ปีบัญชี + งวด) — ใช้ร่วมกับปิดสิ้นปี CM (cmYearEndController) ณ วันสิ้นปีบัญชี
// severity: ERROR = ต้องแก้ก่อนปิด (ปิดสิ้นปีไม่ได้), WARNING = ควรตรวจ, INFO = แจ้งให้ทราบ
// แก้: เทียบ CM กับ GL ภายในปีบัญชีของวันที่ (เดิมรวม GL ทุกปี + gl_beginning_balance → หลังปิดปีนับซ้ำ) และรวมเงินสดย่อย
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { bankBalanceLc } = require('../../utils/cmBankBalance');
const { ymd } = require('../../utils/dateUtil');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const exists = async (db, t) => (await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`])).rows[0].ok;

// ยอด GL ณ สิ้นวัน = รายการที่ผ่านแล้วในงวดของปีบัญชีที่วันที่นั้นอยู่ (รวมงวดยกยอด) — เหมือนรายงานกระทบยอดธนาคารกับ GL
const glBalanceAt = async (db, glAccountId, date) => r2((await db.query(`
    SELECT COALESCE(SUM(l.debit_lc - l.credit_lc), 0) AS bal
      FROM gl_entry_detail l
      JOIN gl_entry_header h ON h.id = l.header_id
      JOIN gl_posting_period p ON p.id = h.period_id
     WHERE l.account_id = $1 AND h.status = 'Posted' AND h.doc_date <= $2::date
       AND p.fiscal_year_id = (SELECT fiscal_year_id FROM gl_posting_period
                                WHERE $2::date BETWEEN period_start_date AND period_end_date ORDER BY id LIMIT 1)`,
    [glAccountId, date])).rows[0].bal);

const MENUS = {
    CM_TX:     ['CmTransactionScreen', 'ธุรกรรม CM', 'CM Transactions'],
    FX:        ['CmBankFxRevaluationScreen', 'ปรับมูลค่าอัตราแลกเปลี่ยน', 'FX Revaluation'],
    GL_REC:    ['CmBankGlReconcileReportScreen', 'กระทบยอดธนาคารกับ GL', 'Bank-GL Reconciliation'],
    STMT:      ['CmBankStatementScreen', 'Bank Statement', 'Bank Statement'],
    RECON:     ['CmBankReconcileScreen', 'กระทบยอดเงินฝากธนาคาร', 'Bank Reconciliation'],
    PDC:       ['CmPostDatedCheckScreen', 'เช็คลงวันที่ล่วงหน้า', 'Post-dated Cheques'],
    CHEQUE:    ['CmCheckReportScreen', 'รายงานเช็ค', 'Cheque Report'],
};

// บัญชีตามตัวกรอง (ทั้งหมด / BANK / PETTY_CASH) ที่ใช้งาน
const accountsOf = async (db, cmType) => (await db.query(`
    SELECT ba.id, ba.account_code, ba.account_name_th, ba.account_name_en, ba.cm_type,
           COALESCE(NULLIF(ba.currency_code, ''), $2) AS currency_code, ba.gl_account_id,
           ga.account_code AS gl_account_code, ga.account_name_thai AS gl_account_name, ga.account_name_eng AS gl_account_name_en
      FROM cm_bank_account ba LEFT JOIN gl_account ga ON ga.id = ba.gl_account_id
     WHERE ba.is_active IS NOT FALSE AND ($1::text IS NULL OR ba.cm_type = $1)
     ORDER BY ba.account_code`, [cmType || null, await getBaseCurrencyCode(db)])).rows;

// ตรวจทั้งหมด ณ asOf — periodStart = วันเริ่มงวด (ตรวจการปรับมูลค่าในงวด)
const runPreCloseChecks = async (db, { asOf, periodStart, cmType = null }) => {
    const checks = [];
    const add = (key, severity, title, titleEn, docs, menu, count = docs.length) => checks.push({
        check_key: key, severity, title, title_en: titleEn, count, docs: docs.slice(0, 5).map(d => ({ doc_no: d })),
        menu: MENUS[menu]?.[0] || null, menu_name_th: MENUS[menu]?.[1] || null, menu_name_en: MENUS[menu]?.[2] || null,
    });
    const accs = await accountsOf(db, cmType);
    const accIds = accs.map(a => a.id);
    const has = {
        stmt: await exists(db, 'cm_bank_statement'), rc: await exists(db, 'cm_receipt'), pm: await exists(db, 'cm_payment'),
        fx: await exists(db, 'cm_bank_fx_revaluation'), tx: await exists(db, 'cm_transaction'), pdc: await exists(db, 'cm_post_dated_check'),
    };
    const q = async (sql, params) => (await db.query(sql, params)).rows;

    // 1. ERROR — ธุรกรรม CM ร่าง
    if (has.tx) {
        const rows = await q(`SELECT doc_no FROM cm_transaction WHERE status = 'Draft' AND doc_date <= $1 ORDER BY doc_date, id`, [asOf]);
        add('DRAFT_CM_TRANSACTIONS', 'ERROR', 'ธุรกรรม CM ที่ยังไม่ผ่านรายการ', 'CM transactions not yet posted', rows.map(r => r.doc_no), 'CM_TX');
    }
    // 2. ERROR — ปรับมูลค่าร่าง
    if (has.fx) {
        const rows = await q(`SELECT revaluation_date FROM cm_bank_fx_revaluation WHERE status = 'Draft' AND revaluation_date <= $1 ORDER BY revaluation_date`, [asOf]);
        add('DRAFT_FX_REVALUATIONS', 'ERROR', 'ปรับมูลค่าอัตราแลกเปลี่ยนที่ยังเป็นร่าง', 'FX revaluations still in draft',
            rows.map(r => `FX ${ymd(r.revaluation_date)}`), 'FX');
    }
    // 3. ERROR — ยอด CM ≠ GL รายบัญชี
    const accounts = [];
    for (const a of accs) {
        const cm = await bankBalanceLc(db, a.id, asOf);
        const gl = a.gl_account_id ? await glBalanceAt(db, a.gl_account_id, asOf) : null;
        accounts.push({
            bank_account_id: a.id, bank_account_code: a.account_code, bank_account_name: a.account_name_th,
            bank_account_name_en: a.account_name_en, cm_type: a.cm_type, currency_code: a.currency_code,
            gl_account_code: a.gl_account_code, gl_account_name: a.gl_account_name, gl_account_name_en: a.gl_account_name_en,
            cm_balance: cm, gl_balance: gl, difference: gl === null ? null : r2(cm - gl),
        });
    }
    const mism = accounts.filter(a => a.difference !== null && Math.abs(a.difference) >= 0.01);
    add('GL_RECONCILE_MISMATCH', 'ERROR', 'บัญชีที่ยอด CM ไม่ตรงกับ GL ณ สิ้นงวด', 'Accounts where the CM balance differs from GL',
        mism.map(a => `${a.bank_account_code} (${a.difference.toFixed(2)})`), 'GL_REC');

    if (has.stmt) {
        // 4. WARNING — บัญชีธนาคารที่ยังไม่มี Statement ยืนยันถึงสิ้นงวด (เฉพาะบัญชีที่มีรายการหรือเคยมี Statement)
        const banks = accs.filter(a => a.cm_type === 'BANK').map(a => a.id);
        const rows = banks.length ? await q(`
            SELECT ba.account_code, to_char(MAX(s.statement_date_to) FILTER (WHERE s.status = 'Confirmed'), 'DD/MM/YYYY') AS last_to,
                   MAX(s.statement_date_to) FILTER (WHERE s.status = 'Confirmed') AS last_d
              FROM cm_bank_account ba LEFT JOIN cm_bank_statement s ON s.bank_account_id = ba.id
             WHERE ba.id = ANY($1::int[])
               AND (EXISTS (SELECT 1 FROM cm_bank_statement x WHERE x.bank_account_id = ba.id)
                    ${has.rc ? `OR EXISTS (SELECT 1 FROM cm_receipt r WHERE r.bank_account_id = ba.id AND r.receipt_date <= $2::date)` : ''}
                    ${has.pm ? `OR EXISTS (SELECT 1 FROM cm_payment p WHERE p.bank_account_id = ba.id AND p.payment_date <= $2::date)` : ''})
             GROUP BY ba.id, ba.account_code
            HAVING MAX(s.statement_date_to) FILTER (WHERE s.status = 'Confirmed') IS NULL
                OR MAX(s.statement_date_to) FILTER (WHERE s.status = 'Confirmed') < $2::date
             ORDER BY ba.account_code`, [banks, asOf]) : [];
        add('NO_CONFIRMED_STATEMENT', 'WARNING', 'บัญชีธนาคารที่ยังไม่มี Statement ยืนยันถึงสิ้นงวด', 'Bank accounts without a confirmed statement up to period end',
            rows.map(r => `${r.account_code} (${r.last_to ? `ล่าสุด ${r.last_to}` : 'ยังไม่มี'})`), 'STMT');
        // 5. WARNING — Statement ร่าง
        const d = await q(`
            SELECT ba.account_code, s.statement_date_to FROM cm_bank_statement s LEFT JOIN cm_bank_account ba ON ba.id = s.bank_account_id
             WHERE s.status = 'Draft' AND s.statement_date_from <= $1 AND s.bank_account_id = ANY($2::int[]) ORDER BY s.statement_date_to`, [asOf, accIds]);
        add('UNCONFIRMED_STATEMENTS', 'WARNING', 'Bank Statement ที่ยังไม่ยืนยัน', 'Unconfirmed bank statements',
            d.map(r => `${r.account_code || ''} ${ymd(r.statement_date_to)}`.trim()), 'STMT');
        // 6. WARNING — บรรทัดที่ยังไม่กระทบยอด
        const u = await q(`
            SELECT ba.account_code, l.line_date, l.description FROM cm_bank_statement_line l
              JOIN cm_bank_statement s ON s.id = l.statement_id LEFT JOIN cm_bank_account ba ON ba.id = s.bank_account_id
             WHERE s.status = 'Confirmed' AND l.is_reconciled IS NOT TRUE AND l.line_date <= $1 AND s.bank_account_id = ANY($2::int[])
             ORDER BY l.line_date, l.id`, [asOf, accIds]);
        add('UNRECONCILED_LINES', 'WARNING', 'บรรทัด Statement ที่ยังไม่กระทบยอด', 'Statement lines not reconciled',
            u.map(r => `${r.account_code || ''} ${ymd(r.line_date)} ${r.description || ''}`.trim()), 'RECON');
    }
    // 7. WARNING — บัญชีเงินตราต่างประเทศที่ยังไม่ปรับมูลค่าในงวด (มียอด FC)
    if (has.fx) {
        const { calcAccountBalance } = require('./cmBankFxRevaluationController');
        const base = await getBaseCurrencyCode(db);
        const miss = [];
        for (const a of accs.filter(x => x.gl_account_id && x.currency_code !== base)) {
            const done = (await db.query(`
                SELECT 1 FROM cm_bank_fx_revaluation r JOIN cm_bank_fx_revaluation_line l ON l.revaluation_id = r.id
                 WHERE l.bank_account_id = $1 AND r.status = 'Posted' AND r.revaluation_date BETWEEN $2::date AND $3::date LIMIT 1`,
                [a.id, periodStart || asOf, asOf])).rows.length;
            if (done) continue;
            const { balanceFc } = await calcAccountBalance(db, a.id, asOf);
            if (Math.abs(balanceFc) >= 0.0001) miss.push(a.account_code);
        }
        add('FX_NOT_REVALUED', 'WARNING', 'บัญชีเงินตราต่างประเทศที่ยังไม่ปรับมูลค่าในงวด', 'Foreign currency accounts not revalued in the period', miss, 'FX');
    }
    // 8. WARNING — เช็ครับลงวันที่ล่วงหน้าเลยกำหนดยังไม่นำฝาก
    if (has.pdc) {
        const rows = await q(`
            SELECT check_no FROM cm_post_dated_check
             WHERE direction = 'RECEIVED' AND status = 'Holding' AND check_date <= $1
               AND (our_bank_account_id IS NULL OR our_bank_account_id = ANY($2::int[])) ORDER BY check_date`, [asOf, accIds]);
        add('PDC_OVERDUE', 'WARNING', 'เช็คลงวันที่ล่วงหน้าเลยกำหนดยังไม่นำฝาก', 'Post-dated cheques past due, not deposited', rows.map(r => r.check_no), 'PDC');
    }
    // 9-10. INFO — เช็ครับ/จ่ายรอเคลียร์ (เป็นเช็คค้างในงบกระทบยอด ไม่บล็อก)
    if (has.rc) {
        const rows = await q(`SELECT check_no FROM cm_receipt WHERE COALESCE(check_no, '') <> '' AND status = 'Pending'
                                AND receipt_date <= $1 AND bank_account_id = ANY($2::int[]) ORDER BY receipt_date`, [asOf, accIds]);
        add('PENDING_CHECKS_RECEIVED', 'INFO', 'เช็ครับที่ยังรอเคลียร์', 'Received cheques pending clearance', rows.map(r => r.check_no), 'CHEQUE');
    }
    if (has.pm) {
        const rows = await q(`SELECT check_no FROM cm_payment WHERE COALESCE(check_no, '') <> '' AND status = 'Pending'
                                AND payment_date <= $1 AND bank_account_id = ANY($2::int[]) ORDER BY payment_date`, [asOf, accIds]);
        add('PENDING_CHECKS_ISSUED', 'INFO', 'เช็คจ่ายที่ยังรอเคลียร์', 'Issued cheques pending clearance', rows.map(r => r.check_no), 'CHEQUE');
    }
    // 11. INFO — ใบเบิกเงินสดย่อยที่ยังไม่ได้เติมเงิน
    if (has.tx) {
        const rows = await q(`
            SELECT t.doc_no FROM cm_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE d.sys_doc_type = '40' AND t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND t.doc_date <= $1 ORDER BY t.doc_date, t.id`, [asOf]);
        add('PENDING_PETTY_CASH', 'INFO', 'ใบเบิกเงินสดย่อยที่ยังไม่ได้เติมเงิน', 'Petty cash vouchers not yet replenished', rows.map(r => r.doc_no), 'CM_TX');
    }
    const issues = checks.filter(c => c.count > 0);
    return {
        as_of_date: asOf, checks, accounts,
        total_issues: issues.length,
        error_count: issues.filter(i => i.severity === 'ERROR').length,
        warning_count: issues.filter(i => i.severity === 'WARNING').length,
        info_count: issues.filter(i => i.severity === 'INFO').length,
        has_errors: issues.some(i => i.severity === 'ERROR'),
    };
};

// GET /cm_pre_close_check/periods — ปีบัญชีพร้อมงวด (สถานะงวด CM)
const fetchPeriods = async (req, res) => {
    try {
        const years = (await req.dbPool.query(`
            SELECT id, fy_code, to_char(year_start_date, 'YYYY-MM-DD') AS year_start_date,
                   to_char(year_end_date, 'YYYY-MM-DD') AS year_end_date, is_active
              FROM gl_fiscal_year ORDER BY year_start_date DESC`)).rows;
        const periods = (await req.dbPool.query(`
            SELECT id, fiscal_year_id, period_number, period_name,
                   to_char(period_start_date, 'YYYY-MM-DD') AS period_start_date, to_char(period_end_date, 'YYYY-MM-DD') AS period_end_date,
                   COALESCE(cm_status, 'OPEN') AS cm_status, gl_status
              FROM gl_posting_period ORDER BY period_start_date, id`)).rows;
        res.json(years.map(y => ({ ...y, periods: periods.filter(p => p.fiscal_year_id === y.id) })));
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
};

// GET /cm_pre_close_check?period_id=&cm_type=   (period_date= ยังรับได้เพื่อเข้ากันได้)
const runChecks = async (req, res) => {
    const { period_id, period_date, cm_type } = req.query;
    if (!period_id && !period_date) return res.status(400).json({ error: 'ต้องระบุ period_id' });
    const client = await req.dbPool.connect();
    try {
        let asOf = period_date, periodStart = null, period = null;
        if (period_id) {
            period = (await client.query(`
                SELECT p.id, p.period_name, to_char(p.period_start_date, 'YYYY-MM-DD') AS period_start_date,
                       to_char(p.period_end_date, 'YYYY-MM-DD') AS period_end_date, COALESCE(p.cm_status, 'OPEN') AS cm_status,
                       fy.fy_code
                  FROM gl_posting_period p LEFT JOIN gl_fiscal_year fy ON fy.id = p.fiscal_year_id WHERE p.id = $1`, [period_id])).rows[0];
            if (!period) return res.status(404).json({ error: 'ไม่พบงวดบัญชี' });
            asOf = period.period_end_date;
            periodStart = period.period_start_date;
        }
        const r = await runPreCloseChecks(client, { asOf, periodStart, cmType: ['BANK', 'PETTY_CASH'].includes(cm_type) ? cm_type : null });
        res.json({ ...r, period });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

module.exports = { runChecks, fetchPeriods, runPreCloseChecks, glBalanceAt };
