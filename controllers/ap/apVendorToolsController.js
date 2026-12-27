// controllers/ap/apVendorToolsController.js
// เครื่องมือของหน้าจอข้อมูลหลัก AP แบบใหม่ (user 2026-11-28, IM design B — มิเรอร์ controllers/ar/arCustomerToolsController.js):
//   - GET /ap_vendor/balances          ยอดค้างจ่าย/เกินกำหนด/มัดจำคงเหลือต่อผู้ขาย — การ์ดรายการ + ตัวกรอง
//   - GET /ap_vendor/:id/summary       ตัวเลขสรุป, ยอดค้างตามอายุหนี้, เอกสารค้างจ่าย 10 ใบเก่าสุด,
//                                      ที่มาของบัญชีเจ้าหนี้ (ผู้ขาย > กลุ่ม > ประเภทเอกสาร, utils/apAccount.js)
//   - GET /ap_vendor_group/:id/summary ตัวเลขสรุปของกลุ่ม + ผู้ขายในกลุ่ม (ใช้ค่าของกลุ่มหรือตั้งเอง)
//   - GET /ap_year_end_setup/summary   เจ้าหนี้สกุลต่างประเทศที่ค้าง + การปรับมูลค่า FX ล่าสุด
// ยอดค้างจ่ายคิดแบบเดียวกับรายงานอายุเจ้าหนี้/รายงานวงเงิน/ปรับมูลค่า FX: ตั้งหนี้ + เพิ่มหนี้ (10, 50) ที่ยังค้าง, สกุลหลัก, เฉพาะ Posted
// มัดจำคงเหลือ = ใบจ่ายมัดจำ (60) ที่ยังไม่ได้หัก (balance_amount_lc)
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { BASE_CURRENCY_CODE_SQL } = require('../../utils/baseCurrency');

const DEBIT = `('10','50')`;
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

const balanceLateral = (vendorRef, dateParam) => `
    LEFT JOIN LATERAL (
        SELECT SUM(t.balance_amount_lc) FILTER (WHERE d.sys_doc_type IN ${DEBIT}) AS outstanding,
               SUM(t.balance_amount_lc) FILTER (WHERE d.sys_doc_type IN ${DEBIT}
                   AND COALESCE(t.due_date, t.doc_date) < ${dateParam}::date) AS overdue,
               SUM(t.balance_amount_lc) FILTER (WHERE d.sys_doc_type = '60') AS deposit
          FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
         WHERE t.vendor_id = ${vendorRef} AND t.status = 'Posted' AND t.balance_amount_lc > 0.005
           AND (d.sys_doc_type IN ${DEBIT} OR d.sys_doc_type = '60')) b ON true`;

// GET /ap_vendor/balances
const fetchBalances = async (req, res) => {
    try {
        const r = await req.dbPool.query(`
            SELECT t.vendor_id,
                   COALESCE(SUM(t.balance_amount_lc) FILTER (WHERE d.sys_doc_type IN ${DEBIT}), 0)::float AS outstanding,
                   COALESCE(SUM(t.balance_amount_lc) FILTER (WHERE d.sys_doc_type IN ${DEBIT}
                       AND COALESCE(t.due_date, t.doc_date) < $1::date), 0)::float AS overdue,
                   COUNT(*) FILTER (WHERE d.sys_doc_type IN ${DEBIT} AND COALESCE(t.due_date, t.doc_date) < $1::date)::int AS overdue_count,
                   COUNT(*) FILTER (WHERE d.sys_doc_type IN ${DEBIT})::int AS open_count,
                   COALESCE(SUM(t.balance_amount_lc) FILTER (WHERE d.sys_doc_type = '60'), 0)::float AS deposit
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.status = 'Posted' AND t.balance_amount_lc > 0.005
               AND (d.sys_doc_type IN ${DEBIT} OR d.sys_doc_type = '60')
             GROUP BY t.vendor_id`, [today()]);
        // ผู้ขายที่ไม่มีบัญชีธนาคาร — ใช้กับตัวกรอง "ไม่มีบัญชีธนาคาร"
        const banks = (await req.dbPool.query(
            `SELECT vendor_id, COUNT(*)::int AS n FROM ap_vendor_bank_account GROUP BY vendor_id`)).rows;
        const bankMap = new Map(banks.map(b => [Number(b.vendor_id), b.n]));
        const vendors = (await req.dbPool.query(`SELECT id FROM ap_vendor`)).rows;
        const balMap = new Map(r.rows.map(x => [Number(x.vendor_id), x]));
        res.json(vendors.map(v => {
            const b = balMap.get(Number(v.id));
            return {
                vendor_id: v.id,
                outstanding: b?.outstanding ?? 0, overdue: b?.overdue ?? 0,
                overdue_count: b?.overdue_count ?? 0, open_count: b?.open_count ?? 0,
                deposit: b?.deposit ?? 0,
                bank_account_count: bankMap.get(Number(v.id)) || 0,
            };
        }));
    } catch (err) {
        console.error('ap_vendor balances error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// GET /ap_vendor/:id/summary
const fetchSummary = async (req, res) => {
    const id = Number(req.params.id) || 0;
    const asOf = today();
    try {
        const db = req.dbPool;
        const ven = (await db.query(`
            SELECT v.id, v.vendor_group_id, v.ap_account_id, COALESCE(v.credit_limit, 0)::float AS credit_limit,
                   a.account_code AS ap_account_code, a.account_name_thai AS ap_account_name_thai, a.account_name_eng AS ap_account_name_eng,
                   g.group_code, g.ap_account_id AS group_account_id,
                   ga.account_code AS group_account_code, ga.account_name_thai AS group_account_name_thai, ga.account_name_eng AS group_account_name_eng
              FROM ap_vendor v
              LEFT JOIN gl_account a ON a.id = v.ap_account_id
              LEFT JOIN ap_vendor_group g ON g.id = v.vendor_group_id
              LEFT JOIN gl_account ga ON ga.id = g.ap_account_id
             WHERE v.id = $1`, [id])).rows[0];
        if (!ven) return res.status(404).json({ message: 'Vendor not found' });

        const open = (await db.query(`
            SELECT t.id, t.doc_no, d.doc_code, t.doc_date::text AS doc_date, COALESCE(t.due_date, t.doc_date)::text AS due_date,
                   t.balance_amount_lc::float AS balance,
                   ($1::date - COALESCE(t.due_date, t.doc_date)::date) AS days_overdue
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.vendor_id = $2 AND t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND d.sys_doc_type IN ${DEBIT}
             ORDER BY COALESCE(t.due_date, t.doc_date), t.doc_date, t.id`, [asOf, id])).rows;

        const aging = { not_due: 0, d1_30: 0, d31_60: 0, d61_90: 0, over_90: 0, total: 0 };
        let overdue = 0, overdueCount = 0, maxDays = 0;
        for (const o of open) {
            const days = Number(o.days_overdue) || 0;
            const b = Number(o.balance) || 0;
            aging.total += b;
            if (days <= 0) aging.not_due += b;
            else if (days <= 30) aging.d1_30 += b;
            else if (days <= 60) aging.d31_60 += b;
            else if (days <= 90) aging.d61_90 += b;
            else aging.over_90 += b;
            if (days > 0) { overdue += b; overdueCount++; if (days > maxDays) maxDays = days; }
        }
        for (const k of Object.keys(aging)) aging[k] = r2(aging[k]);

        const dep = (await db.query(`
            SELECT COALESCE(SUM(t.balance_amount_lc), 0)::float AS amt, COUNT(*)::int AS cnt
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.vendor_id = $1 AND t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND d.sys_doc_type = '60'`,
            [id])).rows[0];

        const last = async (types) => (await db.query(`
            SELECT t.doc_no, t.doc_date::text AS doc_date
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.vendor_id = $1 AND t.status = 'Posted' AND d.sys_doc_type IN ${types}
             ORDER BY t.doc_date DESC, t.id DESC LIMIT 1`, [id])).rows[0] || null;

        // บัญชีเจ้าหนี้ตามประเภทเอกสาร (ระดับสุดท้าย) — เฉพาะประเภทที่ลงบัญชีเจ้าหนี้
        const docAccounts = (await db.query(`
            SELECT s.doc_code, d.sys_doc_type, a.account_code, a.account_name_thai, a.account_name_eng
              FROM ap_gl_account_setup s
              JOIN sa_module_document d ON d.doc_code = s.doc_code AND d.sys_module = '21'
              LEFT JOIN gl_account a ON a.id = s.ap_account_id
             WHERE d.sys_doc_type IN ('10','30','50')
             ORDER BY d.sys_doc_type, s.doc_code`)).rows;

        res.json({
            as_of: asOf,
            outstanding: r2(aging.total),
            credit_limit: ven.credit_limit,
            open_count: open.length,
            overdue: r2(overdue),
            overdue_count: overdueCount,
            max_days_overdue: maxDays,
            deposit: dep.amt,
            deposit_count: dep.cnt,
            aging,
            oldest_docs: open.slice(0, 10).map(o => ({ ...o, days_overdue: Number(o.days_overdue) })),
            last_bill: await last(DEBIT),
            last_payment: await last(`('80')`),
            ap_account: {
                vendor: ven.ap_account_id
                    ? { id: ven.ap_account_id, code: ven.ap_account_code, name_thai: ven.ap_account_name_thai, name_eng: ven.ap_account_name_eng } : null,
                group_code: ven.group_code,
                group: ven.group_account_id
                    ? { id: ven.group_account_id, code: ven.group_account_code, name_thai: ven.group_account_name_thai, name_eng: ven.group_account_name_eng } : null,
                doc_types: docAccounts,
            },
        });
    } catch (err) {
        console.error('ap_vendor summary error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// GET /ap_vendor_group/:id/summary
const fetchGroupSummary = async (req, res) => {
    const id = Number(req.params.id) || 0;
    try {
        const g = (await req.dbPool.query(
            `SELECT id, credit_term_months, credit_term_days, currency_code FROM ap_vendor_group WHERE id = $1`, [id])).rows[0];
        if (!g) return res.status(404).json({ message: 'Vendor group not found' });
        const rows = (await req.dbPool.query(`
            SELECT v.id, v.vendor_code, v.vendor_name_th, v.vendor_name_en, v.is_active,
                   v.credit_term_months, v.credit_term_days, v.currency_code, v.ap_account_id,
                   COALESCE(b.outstanding, 0)::float AS outstanding, COALESCE(b.overdue, 0)::float AS overdue
              FROM ap_vendor v
              ${balanceLateral('v.id', '$2')}
             WHERE v.vendor_group_id = $1
             ORDER BY v.vendor_code`, [id, today()])).rows;
        const vendors = rows.map(r => ({
            ...r,
            same_term: Number(r.credit_term_months) === Number(g.credit_term_months) && Number(r.credit_term_days) === Number(g.credit_term_days),
            same_currency: String(r.currency_code || '') === String(g.currency_code || ''),
        }));
        const sum = (k) => r2(vendors.reduce((t, c) => t + Number(c[k] || 0), 0));
        res.json({
            vendor_count: vendors.length,
            active_count: vendors.filter(c => c.is_active).length,
            outstanding: sum('outstanding'),
            overdue: sum('overdue'),
            overdue_vendors: vendors.filter(c => c.overdue > 0.005).length,
            own_terms_count: vendors.filter(c => !(c.same_term && c.same_currency)).length,
            own_account_count: vendors.filter(c => c.ap_account_id).length,
            vendors,
        });
    } catch (err) {
        console.error('ap_vendor_group summary error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// GET /ap_year_end_setup/summary — เจ้าหนี้สกุลต่างประเทศที่ค้าง (แบบเดียวกับ apFxRevaluationController.calcRevalDetails:
// ตั้งหนี้/เพิ่มหนี้ Posted ที่ค้าง สกุลไม่ใช่สกุลหลัก, ยอดสกุลเอกสาร = ยอดสกุลหลัก / อัตราล่าสุด) + การปรับมูลค่าล่าสุด
const fetchYearEndSummary = async (req, res) => {
    try {
        const db = req.dbPool;
        const fx = (await db.query(`
            SELECT t.currency_code, COUNT(*)::int AS doc_count, COUNT(DISTINCT t.vendor_id)::int AS vendor_count,
                   SUM(t.balance_amount_lc)::float AS balance_lc,
                   SUM(CASE WHEN COALESCE(t.revaluation_rate, t.exchange_rate) > 0
                            THEN t.balance_amount_lc / COALESCE(t.revaluation_rate, t.exchange_rate) ELSE 0 END)::float AS balance_fc
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE d.sys_doc_type IN ${DEBIT} AND t.status = 'Posted' AND t.balance_amount_lc > 0.005
               AND t.currency_code <> ${BASE_CURRENCY_CODE_SQL}
             GROUP BY t.currency_code ORDER BY t.currency_code`)).rows
            .map(r => ({ ...r, balance_lc: r2(r.balance_lc), balance_fc: r2(r.balance_fc) }));
        res.json({
            as_of: today(),
            fx_currencies: fx,
            fx_doc_count: fx.reduce((t, r) => t + r.doc_count, 0),
            fx_balance_lc: r2(fx.reduce((t, r) => t + r.balance_lc, 0)),
        });
    } catch (err) {
        console.error('ap_year_end summary error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchBalances, fetchSummary, fetchGroupSummary, fetchYearEndSummary };
