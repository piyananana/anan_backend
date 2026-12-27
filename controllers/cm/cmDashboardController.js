// controllers/cm/cmDashboardController.js — แดชบอร์ด CM (CM ส่วนที่ 2, 2026-12-02)
//   ?as_of_date (ไม่ระบุ = วันนี้) — เดิมคำนวณถึงปี 9999 จึงรวมรายการที่ลงวันที่อนาคต
//   ยอดทุกบัญชี (ธนาคาร + เงินสดย่อย) จาก utils/cmBankBalance.js (สกุลเงินหลัก)
//   เงินสดย่อย: วงเงิน (cm_bank_account.petty_cash_limit) / คงเหลือจริง / ใบสำคัญรอเบิกชดเชย (CM 40)
//     — เดิมวงเงินเป็น 0 เสมอ (ไม่มีช่อง) ทำให้คงเหลือติดลบ
//   เช็คครบกำหนดใน 7 วัน (เช็คล่วงหน้า + เช็ครับ/จ่ายรอเคลียร์), แจ้งเตือนสองภาษาพร้อมเมนูที่ต้องเปิด
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { bankBalanceLc } = require('../../utils/cmBankBalance');
const { getBaseCurrency } = require('../../utils/baseCurrency');
const { ensureBankItemColumns } = require('../../utils/cmBankItems');
const { ensureColumns: ensureBankAccountColumns } = require('./cmBankAccountController');
const { ymd, today, addDays } = require('../../utils/dateUtil');

const tableExists = async (client, name) =>
    (await client.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${name}`])).rows[0].ok;
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

const getDashboard = async (req, res) => {
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(req.query.as_of_date || '') ? req.query.as_of_date : today();
    const due7 = addDays(asOf, 7);
    const client = await req.dbPool.connect();
    try {
        await ensureBankItemColumns(client);
        await ensureBankAccountColumns(client);
        const hasFxReval = await tableExists(client, 'cm_bank_fx_revaluation');
        const hasCmTx = await tableExists(client, 'cm_transaction');
        const hasStmt = await tableExists(client, 'cm_bank_statement');
        const hasPdc = await tableExists(client, 'cm_post_dated_check');
        const hasExport = await tableExists(client, 'cm_bank_file_export_line');
        const { code: baseCode } = await getBaseCurrency(req.dbPool);

        // ── 1. ยอดทุกบัญชีที่ใช้งาน ─────────────────────────────────────────
        const accs = (await client.query(`
            SELECT ba.id, ba.account_code, ba.account_name_th, ba.account_name_en, ba.currency_code, ba.cm_type,
                   ba.petty_cash_limit, cb.short_name AS bank_short_name
              FROM cm_bank_account ba LEFT JOIN cd_bank cb ON cb.id = ba.bank_id
             WHERE ba.is_active = TRUE
             ORDER BY ba.cm_type, ba.account_code`)).rows;
        const pcv = new Map();
        if (hasCmTx) {
            // ใบเบิกเงินสดย่อย (CM 40) ที่ยังไม่ได้เบิกชดเชย ณ วันที่
            const r = await client.query(`
                SELECT t.bank_account_id, COUNT(*)::int AS cnt, COALESCE(SUM(t.balance_amount_lc),0) AS amt
                  FROM cm_transaction t JOIN sa_module_document d ON d.id = t.doc_id
                 WHERE d.sys_doc_type = '40' AND t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND t.doc_date <= $1::date
                 GROUP BY t.bank_account_id`, [asOf]);
            for (const x of r.rows) pcv.set(x.bank_account_id, { count: x.cnt, amount: r2(x.amt) });
        }
        const accounts = [];
        for (const a of accs) {
            const balance = await bankBalanceLc(client, a.id, asOf);
            const p = pcv.get(a.id) || { count: 0, amount: 0 };
            const limit = a.cm_type === 'PETTY_CASH' && a.petty_cash_limit != null ? r2(a.petty_cash_limit) : null;
            accounts.push({
                bank_account_id: a.id, bank_account_code: a.account_code,
                bank_account_name: a.account_name_th, bank_account_name_en: a.account_name_en,
                bank_short_name: a.bank_short_name, currency_code: a.currency_code || baseCode, cm_type: a.cm_type,
                balance: r2(balance),
                petty_cash_limit: limit,
                pending_reimburse: p.amount, pending_reimburse_count: p.count,
            });
        }
        const banks = accounts.filter((a) => a.cm_type !== 'PETTY_CASH');
        const petty = accounts.filter((a) => a.cm_type === 'PETTY_CASH');
        const foreign = {};
        for (const a of banks.filter((x) => x.currency_code !== baseCode)) {
            const f = foreign[a.currency_code] || (foreign[a.currency_code] = { currency_code: a.currency_code, accounts: 0, balance_lc: 0 });
            f.accounts++; f.balance_lc = r2(f.balance_lc + a.balance);
        }

        // ── 2. เช็ครอเคลียร์ ─────────────────────────────────────────────────
        const pend = async (t) => {
            const r = (await client.query(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM(amount_lc),0) AS amt FROM ${t}
                WHERE check_no IS NOT NULL AND check_no<>'' AND status='Pending' AND ${t === 'cm_receipt' ? 'receipt_date' : 'payment_date'} <= $1::date`, [asOf])).rows[0];
            return { count: r.cnt, amount: r2(r.amt) };
        };
        const pendingReceived = await pend('cm_receipt');
        const pendingIssued = await pend('cm_payment');

        // ── 3. เช็คครบกำหนดใน 7 วัน (รวมที่เลยกำหนดแล้วแต่ยังไม่นำฝาก/เคลียร์) ─────────
        const dueParts = [
            `SELECT COALESCE(check_date, receipt_date) AS check_date, 'RECEIVED' AS kind, check_no, COALESCE(customer_name_th,'') AS party, amount_lc AS amount, ar_doc_no AS doc_no, 'Pending' AS status, FALSE AS pdc
               FROM cm_receipt WHERE check_no IS NOT NULL AND check_no<>'' AND status='Pending' AND COALESCE(check_date, receipt_date) <= $1::date`,
            `SELECT COALESCE(check_date, payment_date), 'ISSUED', check_no, COALESCE(payee_name_th,''), amount_lc, ap_doc_no, 'Pending', FALSE
               FROM cm_payment WHERE check_no IS NOT NULL AND check_no<>'' AND status='Pending' AND COALESCE(check_date, payment_date) <= $1::date`,
        ];
        if (hasPdc) dueParts.push(`SELECT check_date, direction, check_no, COALESCE(payee_payer_name,''), amount, NULL, status, TRUE
               FROM cm_post_dated_check WHERE status IN ('Holding','Deposited') AND check_date <= $1::date`);
        const dueChecks = (await client.query(`SELECT * FROM (${dueParts.join(' UNION ALL ')}) x ORDER BY check_date, check_no LIMIT 50`, [due7])).rows
            .map((x) => ({ ...x, check_date: ymd(x.check_date), amount: r2(x.amount), overdue: ymd(x.check_date) < asOf }));

        // ── 4. แจ้งเตือน (สองภาษา + เมนูที่ต้องเปิด) ────────────────────────────
        const alerts = [];
        const add = (key, severity, th, en, count, menu, menuTh, menuEn) => {
            if (count > 0) alerts.push({ key, severity, title_th: th, title_en: en, count, menu, menu_name_th: menuTh, menu_name_en: menuEn });
        };
        if (hasPdc) {
            const n = (await client.query(`SELECT COUNT(*)::int AS c FROM cm_post_dated_check WHERE direction='RECEIVED' AND status='Holding' AND check_date < $1::date`, [asOf])).rows[0].c;
            add('PDC_OVERDUE', 'ERROR', 'เช็ครับเลยกำหนดยังไม่นำฝาก', 'Received cheques past due, not deposited', n,
                'CmPostDatedCheckScreen', 'เช็คลงวันที่ล่วงหน้า', 'Post-Dated Cheques');
        }
        if (hasFxReval) {
            const n = (await client.query(`SELECT COUNT(*)::int AS c FROM cm_bank_fx_revaluation WHERE status='Draft'`)).rows[0].c;
            add('DRAFT_FX_REVAL', 'ERROR', 'ปรับมูลค่า FX ร่างรอผ่านรายการ', 'Draft FX revaluations waiting to post', n,
                'CmBankFxRevaluationScreen', 'ปรับมูลค่าเงินฝากตามอัตราแลกเปลี่ยน', 'Bank FX Revaluation');
        }
        const neg = accounts.filter((a) => a.balance < -0.004).length;
        add('NEGATIVE_BALANCE', 'ERROR', 'บัญชียอดติดลบ', 'Accounts with a negative balance', neg,
            'CmCashPositionReportScreen', 'รายงานสถานะเงินสด/เงินฝาก', 'Cash Position Report');
        if (hasStmt) {
            const n = (await client.query(`SELECT COUNT(*)::int AS c FROM cm_bank_statement WHERE status='Draft'`)).rows[0].c;
            add('UNCONFIRMED_STMT', 'WARNING', 'Bank statement ยังไม่ยืนยัน', 'Bank statements not confirmed', n,
                'CmBankStatementScreen', 'Bank Statement', 'Bank Statement');
        }
        if (hasCmTx) {
            const n = (await client.query(`SELECT COUNT(*)::int AS c FROM cm_transaction WHERE status='Draft' AND doc_date <= $1::date`, [asOf])).rows[0].c;
            add('DRAFT_CM_TX', 'WARNING', 'ธุรกรรม CM ร่างค้าง', 'Draft CM transactions', n,
                'CmTransactionScreen', 'ธุรกรรม CM', 'CM Transactions');
        }
        {
            const n = (await client.query(`
                SELECT COUNT(*)::int AS c FROM cm_payment p
                 WHERE p.status='Pending' AND p.payment_method_type='TRANSFER' AND p.payment_date <= $1::date
                   ${hasExport ? 'AND NOT EXISTS (SELECT 1 FROM cm_bank_file_export_line l WHERE l.payment_id = p.id)' : ''}`, [due7])).rows[0].c;
            add('NOT_EXPORTED', 'WARNING', 'รายการจ่ายโอนยังไม่ส่งออกไฟล์', 'Transfer payments not yet exported', n,
                'CmBankFileExportScreen', 'สร้างไฟล์โอนจ่าย', 'Bank File Export');
        }
        const pcvCount = [...pcv.values()].reduce((s, x) => s + x.count, 0);
        add('PENDING_PCV', 'INFO', 'ใบสำคัญเงินสดย่อยรอเบิกชดเชย', 'Petty cash vouchers waiting for reimbursement', pcvCount,
            'CmTransactionScreen', 'ธุรกรรม CM', 'CM Transactions');

        // ── 5. ธุรกรรมล่าสุด (ทุกที่มา: AR / AP / CM) ─────────────────────────────
        const recent = (await client.query(`
            SELECT * FROM (
              (SELECT receipt_date AS tx_date, ar_doc_no AS doc_no, 'RECEIPT' AS tx_type,
                      CASE WHEN cm_transaction_id IS NOT NULL THEN 'CM' WHEN ar_transaction_id IS NOT NULL THEN 'AR' WHEN ap_transaction_id IS NOT NULL THEN 'AP' ELSE '' END AS source,
                      COALESCE(NULLIF(customer_name_th,''), drawer_bank, '') AS description, amount_lc, id
                 FROM cm_receipt WHERE status<>'Voided' AND receipt_date <= $1::date ORDER BY receipt_date DESC, id DESC LIMIT 15)
              UNION ALL
              (SELECT payment_date, ap_doc_no, 'PAYMENT',
                      CASE WHEN cm_transaction_id IS NOT NULL THEN 'CM' WHEN ap_transaction_id IS NOT NULL THEN 'AP' WHEN ar_transaction_id IS NOT NULL THEN 'AR' ELSE '' END,
                      COALESCE(payee_name_th, ''), amount_lc, id
                 FROM cm_payment WHERE status<>'Voided' AND payment_date <= $1::date ORDER BY payment_date DESC, id DESC LIMIT 15)
            ) t ORDER BY tx_date DESC, id DESC LIMIT 15`, [asOf])).rows
            .map((t) => ({ tx_date: ymd(t.tx_date), doc_no: t.doc_no, tx_type: t.tx_type, source: t.source, description: t.description, amount_lc: r2(t.amount_lc) }));

        res.json({
            as_of_date: asOf,
            base_currency: baseCode,
            accounts,
            total_bank_balance_lc: r2(banks.filter((b) => b.currency_code === baseCode).reduce((s, b) => s + b.balance, 0)),
            base_bank_accounts: banks.filter((b) => b.currency_code === baseCode).length,
            foreign: Object.values(foreign),
            petty_cash: {
                accounts: petty.length,
                balance: r2(petty.reduce((s, a) => s + a.balance, 0)),
                limit: r2(petty.reduce((s, a) => s + (a.petty_cash_limit || 0), 0)),
                pending_reimburse: r2(petty.reduce((s, a) => s + a.pending_reimburse, 0)),
            },
            pending_checks_received: pendingReceived,
            pending_checks_issued: pendingIssued,
            due_checks: dueChecks,
            alerts,
            recent_transactions: recent,
        });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

module.exports = { getDashboard };
