const { httpStatus } = require('../../utils/httpStatus');
const { cmFilteredAccounts } = require('../../utils/cmReportFilter');
// controllers/cm/cmBankGlReconcileController.js
const { bankBalanceLc } = require('../../utils/cmBankBalance');
const { ymd } = require('../../utils/dateUtil');
const { checksInTransitLc } = require('../../utils/cmCheckClearGl');
'use strict';

const tableExists = async (client, name) => {
    const r = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=$1`, [name]);
    return r.rows.length > 0;
};

// Returns CM-side balance for a bank account as of a date, using opening balance if available
// ยอดธนาคารฝั่ง CM — utils/cmBankBalance.js (ยอดยกมา + เงินเข้า − เงินออก + ผลปรับมูลค่า)
const getCmBalance = (client, bankAccountId, asOfDate) => bankBalanceLc(client, bankAccountId, asOfDate);

const getReport = async (req, res) => {
    const { as_of_date, account_code_from, account_code_to } = req.query;
    if (!as_of_date) return res.status(400).json({ error: 'ต้องระบุ as_of_date' });

    const client = await req.dbPool.connect();
    try {
        const flags = {
            hasReceipt:         await tableExists(client, 'cm_receipt'),
            hasPayment:         await tableExists(client, 'cm_payment'),
            hasFxReval:         await tableExists(client, 'cm_bank_fx_revaluation'),
            hasBB:              await tableExists(client, 'gl_beginning_balance'),
            hasOpeningBalance:  await tableExists(client, 'cm_bank_opening_balance'),
        };

        // บัญชีตามตัวกรองมาตรฐาน (ธนาคาร + เงินสดย่อย) ที่ผูกบัญชี GL แล้ว (2026-12-02)
        const accsRes = { rows: await cmFilteredAccounts(client, req.query, {
            extraWhere: 'ba.gl_account_id IS NOT NULL',
            extraCols: ', ba.gl_account_id, ga.account_code AS gl_account_code, ga.account_name_thai AS gl_account_name, ga.account_name_eng AS gl_account_name_en',
            extraJoin: 'LEFT JOIN gl_account ga ON ga.id = ba.gl_account_id',
        }) };

        const rows = [];
        for (const acc of accsRes.rows) {
            const cmBalance = await getCmBalance(client, acc.id, as_of_date, flags);

            // ยอด GL ณ วันที่ = รายการที่ผ่านแล้วในงวดของปีบัญชีที่วันที่นั้นอยู่ (รวมงวดยกยอด) ลงวันที่ไม่เกิน ณ วันที่
            // เดิมรวมทุกปี + ตาราง gl_beginning_balance → หลังปิดปี รายการยกยอดไปปีใหม่ถูกนับซ้ำ (แก้ 2026-12-02)
            let glBalance = 0;
            const glRes = await client.query(`
                SELECT COALESCE(SUM(l.debit_lc - l.credit_lc),0) AS gl_bal
                FROM gl_entry_detail l
                JOIN gl_entry_header h ON h.id = l.header_id
                JOIN gl_posting_period p ON p.id = h.period_id
                WHERE l.account_id=$1 AND h.status='Posted' AND h.doc_date<=$2
                  AND p.fiscal_year_id = (SELECT fiscal_year_id FROM gl_posting_period
                                           WHERE $2::date BETWEEN period_start_date AND period_end_date ORDER BY id LIMIT 1)`,
                [acc.gl_account_id, as_of_date]);
            glBalance += parseFloat(glRes.rows[0].gl_bal);
            glBalance = Math.round(glBalance * 100) / 100;

            // เช็คที่ยังพักอยู่ในบัญชีพัก (ฝั่ง CM นับเข้าธนาคารแล้ว ฝั่ง GL ย้ายเข้าธนาคารตอนผ่านเช็ค) — ไม่ใช่ผลต่าง
            const inTransit = await checksInTransitLc(client, acc.id, as_of_date);
            const difference = Math.round((cmBalance - inTransit - glBalance) * 100) / 100;

            rows.push({
                bank_account_id:   acc.id,
                bank_account_code: acc.account_code,
                bank_account_name: acc.account_name_th,
                bank_account_name_en: acc.account_name_en,
                bank_short_name:   acc.bank_short_name,
                cm_type:           acc.cm_type,
                currency_code:     acc.currency_code,
                gl_account_code:   acc.gl_account_code,
                gl_account_name:   acc.gl_account_name,
                gl_account_name_en: acc.gl_account_name_en,
                cm_balance:        cmBalance,
                gl_balance:        glBalance,
                checks_in_transit: inTransit,
                difference:        difference,
                is_matched:        Math.abs(difference) < 0.01,
            });
        }

        res.json({ as_of_date, rows,
            total_matched:   rows.filter(r => r.is_matched).length,
            total_unmatched: rows.filter(r => !r.is_matched).length,
        });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

module.exports = { getReport };
