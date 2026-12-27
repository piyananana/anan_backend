const { httpStatus } = require('../../utils/httpStatus');
const { ensureSalespersonTable } = require('../../utils/docSalesperson');
const { arReportFilters } = require('../../utils/arReportFilter');
// controllers/ar/arCreditLimitReportController.js
// รายงานวงเงินคงเหลือลูกหนี้

const getCreditLimitReport = async (req, res) => {
    const {
        customer_group_id,
        salesperson_id,
        customer_code_from,
        customer_code_to,
        credit_status, // 'over' | 'remaining' | 'full' | '' (all)
        sort_by,       // 'customer' | 'remaining_asc' | 'remaining_desc'
    } = req.query;

    await ensureSalespersonTable(req.dbPool, 'ar_customer_salesperson', 'ar_customer', 'customer_id');

    const client = await req.dbPool.connect();
    try {
        const params  = [];
        const filters = [];

        // ตัวกรองลูกค้ามาตรฐาน (ระดับลูกค้า): กลุ่ม ช่วงรหัส สกุลเงินของลูกค้า (2026-12-01) — พนักงานขายคงเงื่อนไขเดิม
        filters.push(...arReportFilters({ ...req.query, salesperson_id: undefined }, params, { t: null, branch: null }));
        if (salesperson_id) {
            params.push(parseInt(salesperson_id));
            // ลูกค้าที่มีพนักงานขายคนนี้ (คนหลักหรือคนร่วม) — รายงานวงเงินเป็นระดับลูกค้า ไม่มีเอกสารให้ผูก
            filters.push(`(c.salesperson_id = $${params.length} OR EXISTS (SELECT 1 FROM ar_customer_salesperson xs
                WHERE xs.customer_id = c.id AND xs.salesperson_id = $${params.length}))`);
        }
        const extraFilters = filters.length > 0
            ? 'AND ' + filters.join('\n              AND ')
            : '';

        // sort expression สำหรับ ORDER BY — ต้องใช้ aggregate expression เต็ม (alias ใช้ใน ORDER BY กับ GROUP BY ไม่ได้)
        const outstandingExpr = `COALESCE(SUM(t.balance_amount_lc) FILTER (
                    WHERE t.status = 'Posted'
                      AND d.sys_doc_type IN ('10','30','35')
                      AND t.balance_amount_lc > 0.005
                ), 0)`;
        let orderExpr;
        switch (sort_by) {
            case 'remaining_asc':
                orderExpr = `(COALESCE(c.credit_limit,0) - ${outstandingExpr}) ASC NULLS LAST, c.customer_code ASC`;
                break;
            case 'remaining_desc':
                orderExpr = `(COALESCE(c.credit_limit,0) - ${outstandingExpr}) DESC NULLS LAST, c.customer_code ASC`;
                break;
            default:
                orderExpr = 'c.customer_code ASC';
        }

        // credit_status filter (HAVING)
        let havingClause = '';
        if (credit_status === 'no_limit') {
            // ไม่ระบุวงเงิน: credit_limit = 0 หรือ NULL
            havingClause = `HAVING COALESCE(c.credit_limit,0) = 0`;
        } else if (credit_status === 'over') {
            // เกินวงเงิน: มีวงเงิน AND outstanding >= credit_limit
            havingClause = `HAVING COALESCE(c.credit_limit,0) > 0
                       AND COALESCE(SUM(t.balance_amount_lc) FILTER (
                               WHERE t.status='Posted'
                                 AND d.sys_doc_type IN ('10','30','35')
                                 AND t.balance_amount_lc > 0.005
                           ), 0) >= COALESCE(c.credit_limit,0)`;
        } else if (credit_status === 'remaining') {
            // ยังเหลือวงเงิน: มีวงเงิน AND 0 < outstanding < credit_limit
            havingClause = `HAVING COALESCE(c.credit_limit,0) > 0
                       AND COALESCE(SUM(t.balance_amount_lc) FILTER (
                               WHERE t.status='Posted'
                                 AND d.sys_doc_type IN ('10','30','35')
                                 AND t.balance_amount_lc > 0.005
                           ), 0) > 0
                       AND COALESCE(SUM(t.balance_amount_lc) FILTER (
                               WHERE t.status='Posted'
                                 AND d.sys_doc_type IN ('10','30','35')
                                 AND t.balance_amount_lc > 0.005
                           ), 0) < COALESCE(c.credit_limit,0)`;
        } else if (credit_status === 'full') {
            // เหลือเต็มวงเงิน: มีวงเงิน AND outstanding = 0
            havingClause = `HAVING COALESCE(c.credit_limit,0) > 0
                       AND COALESCE(SUM(t.balance_amount_lc) FILTER (
                               WHERE t.status='Posted'
                                 AND d.sys_doc_type IN ('10','30','35')
                                 AND t.balance_amount_lc > 0.005
                           ), 0) = 0`;
        }

        const result = await client.query(`
            SELECT
                c.id              AS customer_id,
                c.customer_code,
                c.customer_name_th,
                c.customer_name_en,
                COALESCE(c.credit_limit, 0) AS credit_limit,
                COALESCE(SUM(t.balance_amount_lc) FILTER (
                    WHERE t.status = 'Posted'
                      AND d.sys_doc_type IN ('10','30','35')
                      AND t.balance_amount_lc > 0.005
                ), 0) AS outstanding,
                -- เอกสารร่างที่รออนุมัติวงเงิน (credit_status = Pending) — ยังไม่อยู่ในหนี้คงค้าง (2026-12-01)
                COALESCE(SUM(t.total_amount_lc) FILTER (
                    WHERE t.status = 'Draft' AND t.credit_status = 'Pending'
                ), 0) AS pending_approval,
                COUNT(t.id) FILTER (WHERE t.status = 'Draft' AND t.credit_status = 'Pending') AS pending_count,
                c.customer_group_id, c.currency_code
            FROM ar_customer c
            LEFT JOIN ar_transaction t     ON t.customer_id = c.id
            LEFT JOIN sa_module_document d ON d.id = t.doc_id
            WHERE c.is_active = true
              ${extraFilters}
            GROUP BY c.id, c.customer_code, c.customer_name_th, c.customer_name_en, c.credit_limit, c.customer_group_id, c.currency_code
            ${havingClause}
            ORDER BY ${orderExpr}
        `, params);

        const rows = result.rows.map(r => {
            const creditLimit   = Number(r.credit_limit   || 0);
            const outstanding   = Number(r.outstanding    || 0);
            const remaining     = creditLimit - outstanding;

            let status;
            if (creditLimit <= 0) {
                status = 'no_limit';       // ไม่ระบุวงเงิน
            } else if (outstanding <= 0) {
                status = 'full';           // เหลือเต็มวงเงิน
            } else if (outstanding >= creditLimit) {
                status = 'over';           // เกินวงเงิน
            } else {
                status = 'remaining';      // ยังเหลือวงเงิน
            }

            return {
                customer_id:      r.customer_id,
                customer_code:    r.customer_code,
                customer_name_th: r.customer_name_th,
                customer_name_en: r.customer_name_en,
                credit_limit:     creditLimit,
                outstanding:      outstanding,
                remaining:        remaining,
                credit_status:    status,
                pending_approval: Number(r.pending_approval || 0),
                pending_count:    Number(r.pending_count || 0),
            };
        });

        res.json(rows);
    } catch (err) {
        console.error('AR Credit Limit Report error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { getCreditLimitReport };
