// controllers/cm/cmCashFlowStatementController.js
const { httpStatus } = require('../../utils/httpStatus');
const { bankBalanceLc } = require('../../utils/cmBankBalance');
const { addDays, ymd } = require('../../utils/dateUtil');
const { cmFilteredAccounts } = require('../../utils/cmReportFilter');
const { ensureBankItemColumns } = require('../../utils/cmBankItems'); // ตัวกรองบัญชีมาตรฐาน รวมเงินสดย่อย (2026-12-02)
'use strict';

const tableExists = async (client, name) => {
    const r = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=$1`, [name]);
    return r.rows.length > 0;
};

// Calculate balance for a bank account as of a given date
// ยอดธนาคาร ณ วันที่ — utils/cmBankBalance.js
const calcBalance = (client, accId, asOfDate) => bankBalanceLc(client, accId, asOfDate);

const getStatement = async (req, res) => {
    const { date_from, date_to, account_code_from, account_code_to } = req.query;
    if (!date_from || !date_to) {
        return res.status(400).json({ error: 'ต้องระบุ date_from และ date_to' });
    }

    // date before period = opening balance date
    const openingDate = addDays(date_from, -1);

    const client = await req.dbPool.connect();
    try {
        // คอลัมน์ source_type ถูกสร้างตอนใช้ CM ครั้งแรก — ฐานข้อมูลที่ยังไม่เคยใช้เดิม error (แก้ 2026-12-02)
        await ensureBankItemColumns(client);
        const tables = {
            receipt:  await tableExists(client, 'cm_receipt'),
            payment:  await tableExists(client, 'cm_payment'),
            fxReval:  await tableExists(client, 'cm_bank_fx_revaluation'),
        };

        const accsRes = { rows: await cmFilteredAccounts(client, req.query) };

        const rows = [];
        for (const acc of accsRes.rows) {
            // Opening balance (as of day before date_from)
            const opening = await calcBalance(client, acc.id, openingDate, tables);

            // Period receipts / payments — เงินโอนระหว่างบัญชี (CM 50) แยกเป็นโอนเข้า/โอนออก
            let transferIn = 0, transferOut = 0;
            let receipts = 0;
            if (tables.receipt) {
                const r = await client.query(
                    `SELECT COALESCE(SUM(amount_lc) FILTER (WHERE COALESCE(source_type, '') <> 'CM50'),0) AS amt,
                            COALESCE(SUM(amount_lc) FILTER (WHERE source_type = 'CM50'),0) AS transfer
                       FROM cm_receipt
                     WHERE bank_account_id=$1 AND status!='Voided'
                       AND receipt_date>=$2 AND receipt_date<=$3`,
                    [acc.id, date_from, date_to]);
                receipts = parseFloat(r.rows[0].amt);
                transferIn = parseFloat(r.rows[0].transfer);
            }

            // Period payments
            let payments = 0;
            if (tables.payment) {
                const r = await client.query(
                    `SELECT COALESCE(SUM(amount_lc) FILTER (WHERE COALESCE(source_type, '') <> 'CM50'),0) AS amt,
                            COALESCE(SUM(amount_lc) FILTER (WHERE source_type = 'CM50'),0) AS transfer
                       FROM cm_payment
                     WHERE bank_account_id=$1 AND status!='Voided'
                       AND payment_date>=$2 AND payment_date<=$3`,
                    [acc.id, date_from, date_to]);
                payments = parseFloat(r.rows[0].amt);
                transferOut = parseFloat(r.rows[0].transfer);
            }

            // Period FX adjustments
            let fxAdj = 0;
            if (tables.fxReval) {
                const r = await client.query(
                    `SELECT COALESCE(SUM(rl.fx_gain_loss),0) AS adj
                     FROM cm_bank_fx_revaluation_line rl
                     JOIN cm_bank_fx_revaluation rv ON rv.id=rl.revaluation_id
                     WHERE rl.bank_account_id=$1 AND rv.status='Posted'
                       AND rv.revaluation_date>=$2 AND rv.revaluation_date<=$3`,
                    [acc.id, date_from, date_to]);
                fxAdj = parseFloat(r.rows[0].adj);
                // วิธีกลับรายการอัตโนมัติ: หักผลปรับมูลค่าที่ถูกกลับรายการในช่วงนี้
                const rv = await client.query(
                    `SELECT COALESCE(SUM(rl.fx_gain_loss),0) AS adj
                     FROM cm_bank_fx_revaluation_line rl
                     JOIN cm_bank_fx_revaluation rv ON rv.id=rl.revaluation_id
                     WHERE rl.bank_account_id=$1 AND rv.status='Posted' AND to_jsonb(rv)->>'method' = 'REVERSING'
                       AND (to_jsonb(rv)->>'reversal_date')::date BETWEEN $2::date AND $3::date`,
                    [acc.id, date_from, date_to]);
                fxAdj -= parseFloat(rv.rows[0].adj);
            }

            const closing = Math.round(
                (opening + receipts - payments + transferIn - transferOut + fxAdj) * 100) / 100;

            rows.push({
                bank_account_id:   acc.id,
                bank_account_code: acc.account_code,
                bank_account_name: acc.account_name_th,
                bank_account_name_en: acc.account_name_en,
                bank_short_name:   acc.bank_short_name,
                cm_type:           acc.cm_type,
                currency_code:     acc.currency_code,
                opening:  Math.round(opening      * 100) / 100,
                receipts: Math.round(receipts      * 100) / 100,
                payments: Math.round(payments      * 100) / 100,
                transfer_in:  Math.round(transferIn  * 100) / 100,
                transfer_out: Math.round(transferOut * 100) / 100,
                fx_adj:   Math.round(fxAdj         * 100) / 100,
                closing,
            });
        }

        const sumRow = (key) => rows.reduce((s, r) => s + (r[key] || 0), 0);
        res.json({
            date_from,
            date_to,
            rows,
            totals: {
                opening:      Math.round(sumRow('opening')      * 100) / 100,
                receipts:     Math.round(sumRow('receipts')     * 100) / 100,
                payments:     Math.round(sumRow('payments')     * 100) / 100,
                transfer_in:  Math.round(sumRow('transfer_in')  * 100) / 100,
                transfer_out: Math.round(sumRow('transfer_out') * 100) / 100,
                fx_adj:       Math.round(sumRow('fx_adj')       * 100) / 100,
                closing:      Math.round(sumRow('closing')      * 100) / 100,
            },
        });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

module.exports = { getStatement };
