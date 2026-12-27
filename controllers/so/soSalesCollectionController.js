// controllers/so/soSalesCollectionController.js — ยอดขายเทียบการเก็บเงิน (user 2026-12-19 รายงานวิเคราะห์การขาย ระยะ 2 รายงานที่ 7)
// อ่านอย่างเดียว — ใช้เอกสาร AR (ยอดรวม VAT เงินบาท) เพราะการเก็บเงินตัดกับใบแจ้งหนี้ ไม่ใช่บรรทัดสินค้า
//
// ใบแจ้งหนี้ = AR sys_doc_type '10','30','35' (ใบแจ้งหนี้/เพิ่มหนี้) Posted · ใบรับชำระ = '80' Posted × ar_transaction_apply 'invoice'
// GET /so/sales_collection?date_from&date_to&row_dim (customer|salesperson|territory|customer_group|business_type|branch|month)
//   A ใบแจ้งหนี้ในช่วง (เดือน = เดือนของใบแจ้งหนี้):
//     billed = ยอดรวม VAT · deposit = มัดจำที่หักในใบ · paid_end = รับชำระถึงวันสิ้นสุด (ใบรับชำระลงวันที่ ≤ date_to) · inv_count
//   B ใบรับชำระในช่วง (เดือน = เดือนของใบรับชำระ) ตัดใบแจ้งหนี้วันที่ใดก็ได้:
//     collected · days_amt = Σ ยอด × (วันรับชำระ − วันที่ใบแจ้งหนี้) → ระยะเก็บเงินเฉลี่ยถ่วงยอด
//     late_amt = Σ ยอด × (วันรับชำระ − วันครบกำหนด) · ontime = ยอดที่รับภายในวันครบกำหนด · receipts
//   C ค้างชำระ ณ วันสิ้นสุด (ใบแจ้งหนี้ลงวันที่ ≤ date_to): ยอดคงเหลือปัจจุบัน + ยอดที่เอกสาร Posted ลงวันที่หลัง date_to ตัดไป
//     − ใบเพิ่มหนี้ภายหลังที่รวมเข้ายอดใบแจ้งหนี้ (apply_type dn_ref) — ใบเพิ่มหนี้ '35' เองมียอดคงเหลือ 0
//     outstanding · overdue (ครบกำหนดก่อน date_to) · over90 · มิติเดือนไม่มีส่วนนี้ (มีแต่แถวรวม)
//   พนักงานขาย: แบ่งตามสัดส่วนของใบแจ้งหนี้ (INV_SHARE — กติกาเดียวกับรายงานผลงานพนักงานขาย) เมื่อแยก/กรองพนักงานขาย
//   ตัวกรอง: ฝั่งลูกค้า/สาขา/สกุลเงิน/พนักงานขาย (custWhere) · แถวรวม GROUPING SETS ((rk), ()) — g_row = 1
// GET /so/sales_collection/invoices — ใบแจ้งหนี้ของแถวที่กด (drill_dim/drill_key) ในช่วง พร้อมยอดรับ/คงเหลือ ณ วันสิ้นสุด สูงสุด 2,000 ใบ
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { INV_SHARE, custWhere } = require('./soSalespersonController');

const ROW_DIMS = {
    customer: { key: `inv.customer_id::text`, code: `c.customer_code`, name: `c.customer_name_th`, en: `c.customer_name_en` },
    salesperson: { key: `sh.salesperson_id::text`, code: `sp.salesperson_code`, name: `sp.salesperson_name_thai`, en: `sp.salesperson_name_eng`, join: `LEFT JOIN cd_salesperson sp ON sp.id = sh.salesperson_id`, sp: true },
    territory: { key: `c.sales_territory_id::text`, code: `tr.territory_code`, name: `tr.territory_name_thai`, en: `tr.territory_name_eng`, join: `LEFT JOIN cd_sales_territory tr ON tr.id = c.sales_territory_id` },
    customer_group: { key: `c.customer_group_id::text`, code: `cg.group_code`, name: `cg.group_name_thai`, en: `cg.group_name_eng`, join: `LEFT JOIN ar_customer_group cg ON cg.id = c.customer_group_id` },
    business_type: { key: `c.business_type_id::text`, code: `bt.business_type_code`, name: `bt.business_type_name_thai`, en: `bt.business_type_name_eng`, join: `LEFT JOIN cd_business_type bt ON bt.id = c.business_type_id` },
    branch: { key: `inv.branch_id::text`, code: `br.branch_code`, name: `br.branch_name_thai`, en: `br.branch_name_eng`, join: `LEFT JOIN cd_branch br ON br.id = inv.branch_id` },
    month: { month: true, code: `NULL::text`, name: `NULL::text`, en: `NULL::text` },
};
const INV_TYPES = `('10', '30', '35')`;

/** FROM/JOIN ร่วม: ใบแจ้งหนี้ inv + ลูกค้า + (สัดส่วนพนักงานขาย) + ตารางของมิติ */
const baseFrom = (q, d) => {
    const useSp = !!d.sp || !!q.salesperson_id;
    return {
        useSp,
        f: useSp ? ' * sh.share_factor' : '',
        joins: `LEFT JOIN ar_customer c ON c.id = inv.customer_id
              ${useSp ? INV_SHARE('inv') : ''}
              ${d.join || ''}`,
    };
};

const dimCols = (d, monthExpr) => `${d.month ? `to_char(${monthExpr}, 'YYYY-MM')` : d.key} AS rk,
                   ${d.month ? `to_char(${monthExpr}, 'YYYY-MM')` : d.code}::text AS rcode, ${d.name}::text AS rname, ${d.en}::text AS rname_en`;

const fetchCollection = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    if (q.date_from > q.date_to) return res.status(400).json({ message: 'วันที่เริ่มต้องไม่เกินวันที่สิ้นสุด' });
    const rowDim = ROW_DIMS[q.row_dim] ? q.row_dim : 'customer';
    const d = ROW_DIMS[rowDim];
    try {
        const db = req.dbPool;
        const { useSp, f, joins } = baseFrom(q, d);
        const outer = (inner) => `
            SELECT rk, MIN(rcode) AS rcode, MIN(rname) AS rname, MIN(rname_en) AS rname_en, GROUPING(rk) AS g_row, ${inner.cols}
              FROM (${inner.sql}) x
             GROUP BY GROUPING SETS ((rk), ())
             ORDER BY g_row, rk NULLS LAST`;

        // A: ใบแจ้งหนี้ในช่วง
        const pa = [q.date_from, q.date_to];
        const wa = custWhere(q, pa, 'inv');
        const A = db.query(outer({
            cols: `ROUND(SUM(billed), 2) AS billed, ROUND(SUM(deposit), 2) AS deposit, ROUND(SUM(paid_end), 2) AS paid_end,
                   COUNT(DISTINCT inv_id) AS inv_count`,
            sql: `SELECT ${dimCols(d, 'inv.doc_date')}, inv.id AS inv_id,
                         COALESCE(inv.total_amount_lc, 0)${f} AS billed, COALESCE(inv.advance_amount_lc, 0)${f} AS deposit,
                         COALESCE(pd.paid, 0)${f} AS paid_end
                    FROM ar_transaction inv
                    JOIN sa_module_document s ON s.id = inv.doc_id AND s.sys_doc_type IN ${INV_TYPES}
                    ${joins}
                    LEFT JOIN LATERAL (SELECT SUM(a.applied_amount_lc) AS paid
                                         FROM ar_transaction_apply a
                                         JOIN ar_transaction r ON r.id = a.transaction_id AND r.status = 'Posted' AND r.doc_date <= $2::date
                                         JOIN sa_module_document rs ON rs.id = r.doc_id AND rs.sys_doc_type = '80'
                                        WHERE a.applied_to_id = inv.id AND a.apply_type = 'invoice') pd ON true
                   WHERE inv.status = 'Posted' AND inv.doc_date BETWEEN $1::date AND $2::date
                     ${wa.map(w => `AND ${w}`).join(' ')}`,
        }), pa);

        // B: ใบรับชำระในช่วง
        const pb = [q.date_from, q.date_to];
        const wb = custWhere(q, pb, 'inv');
        const B = db.query(outer({
            cols: `ROUND(SUM(amt), 2) AS collected, ROUND(SUM(amt * days), 2) AS days_amt, ROUND(SUM(amt * late), 2) AS late_amt,
                   ROUND(SUM(amt) FILTER (WHERE late <= 0), 2) AS ontime, COUNT(DISTINCT rid) AS receipts`,
            sql: `SELECT ${dimCols(d, 'r.doc_date')}, r.id AS rid, a.applied_amount_lc${f} AS amt,
                         (r.doc_date - inv.doc_date) AS days, (r.doc_date - COALESCE(inv.due_date, inv.doc_date)) AS late
                    FROM ar_transaction r
                    JOIN sa_module_document rs ON rs.id = r.doc_id AND rs.sys_doc_type = '80'
                    JOIN ar_transaction_apply a ON a.transaction_id = r.id AND a.apply_type = 'invoice'
                    JOIN ar_transaction inv ON inv.id = a.applied_to_id
                    ${joins}
                   WHERE r.status = 'Posted' AND r.doc_date BETWEEN $1::date AND $2::date
                     ${wb.map(w => `AND ${w}`).join(' ')}`,
        }), pb);

        // C: ค้างชำระ ณ วันสิ้นสุด
        const pc = [q.date_to];
        const wc = custWhere(q, pc, 'inv');
        const dc = d.month ? { ...d, month: false, key: `NULL::text`, code: `NULL::text` } : d;
        const C = db.query(outer({
            cols: `ROUND(SUM(bal), 2) AS outstanding, ROUND(SUM(bal) FILTER (WHERE due < $1::date), 2) AS overdue,
                   ROUND(SUM(bal) FILTER (WHERE due < $1::date - 90), 2) AS over90, COUNT(DISTINCT inv_id) FILTER (WHERE bal > 0) AS open_count`,
            sql: `SELECT ${dimCols(dc, 'inv.doc_date')}, inv.id AS inv_id, COALESCE(inv.due_date, inv.doc_date) AS due,
                         (COALESCE(inv.balance_amount_lc, 0) + COALESCE(lt.amt, 0))${f} AS bal
                    FROM ar_transaction inv
                    JOIN sa_module_document s ON s.id = inv.doc_id AND s.sys_doc_type IN ${INV_TYPES}
                    ${joins}
                    -- ยอดที่ตัดหลังวันสิ้นสุด (รับชำระ/ลดหนี้ที่ลงวันที่ภายหลัง) บวกกลับ · ใบเพิ่มหนี้ภายหลัง (dn_ref เพิ่มยอดใบแจ้งหนี้) หักออก
                    LEFT JOIN LATERAL (SELECT SUM(CASE WHEN a.apply_type = 'dn_ref' THEN -a.applied_amount_lc ELSE a.applied_amount_lc END) AS amt
                                         FROM ar_transaction_apply a
                                         JOIN ar_transaction r ON r.id = a.transaction_id AND r.status = 'Posted' AND r.doc_date > $1::date
                                        WHERE a.applied_to_id = inv.id AND a.apply_type IN ('invoice', 'dn_ref')) lt ON true
                   WHERE inv.status = 'Posted' AND inv.doc_date <= $1::date
                     ${wc.map(w => `AND ${w}`).join(' ')}`,
        }), pc);

        const [a, b, c] = await Promise.all([A, B, C]);
        const m = new Map();
        const put = (r) => {
            if (d.month && r.g_row === 0 && r.outstanding !== undefined) return; // ค้างชำระไม่มีมิติเดือน
            const k = r.g_row === 1 ? '__total' : (r.rk == null ? '__null' : r.rk);
            const cur = m.get(k) || { rk: r.rk, rcode: r.rcode, rname: r.rname, rname_en: r.rname_en, g_row: r.g_row };
            for (const [kk, v] of Object.entries(r)) if (!['rk', 'rcode', 'rname', 'rname_en', 'g_row'].includes(kk)) cur[kk] = v;
            if (cur.rcode == null && r.rcode != null) Object.assign(cur, { rcode: r.rcode, rname: r.rname, rname_en: r.rname_en });
            m.set(k, cur);
        };
        for (const r of [...a.rows, ...b.rows, ...c.rows]) put(r);
        const rows = [...m.values()].sort((x, y) => (x.g_row - y.g_row) || String(x.rk ?? '~').localeCompare(String(y.rk ?? '~')));
        res.json({ row_dim: rowDim, by_salesperson: useSp, rows });
    } catch (err) {
        console.error('sales_collection:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const fetchCollectionInvoices = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    const dim = ROW_DIMS[q.drill_dim] ? q.drill_dim : null;
    const d = dim ? ROW_DIMS[dim] : {};
    try {
        const { f, joins } = baseFrom(q, d);
        const params = [q.date_from, q.date_to];
        const where = custWhere(q, params, 'inv');
        if (dim) {
            const key = d.month ? `to_char(inv.doc_date, 'YYYY-MM')` : d.key;
            if (q.drill_key === undefined || q.drill_key === '') where.push(`${key} IS NULL`);
            else { params.push(String(q.drill_key)); where.push(`${key} = $${params.length}`); }
        }
        const r = await req.dbPool.query(`
            SELECT inv.doc_no, to_char(inv.doc_date, 'YYYY-MM-DD') AS doc_date, to_char(inv.due_date, 'YYYY-MM-DD') AS due_date,
                   s.doc_name_thai, s.doc_name_eng, c.customer_code, c.customer_name_th, c.customer_name_en,
                   ROUND(COALESCE(inv.total_amount_lc, 0)${f}, 2) AS total, ROUND(COALESCE(inv.advance_amount_lc, 0)${f}, 2) AS deposit,
                   ROUND(COALESCE(pd.paid, 0)${f}, 2) AS paid_end,
                   ROUND((COALESCE(inv.balance_amount_lc, 0) + COALESCE(lt.amt, 0))${f}, 2) AS balance_end,
                   to_char(pd.last_date, 'YYYY-MM-DD') AS last_receipt, (pd.last_date - inv.doc_date) AS days_to_last,
                   CASE WHEN COALESCE(inv.balance_amount_lc, 0) + COALESCE(lt.amt, 0) > 0 AND inv.due_date < $2::date
                        THEN $2::date - inv.due_date END AS days_overdue
              FROM ar_transaction inv
              JOIN sa_module_document s ON s.id = inv.doc_id AND s.sys_doc_type IN ${INV_TYPES}
              ${joins}
              LEFT JOIN LATERAL (SELECT SUM(a.applied_amount_lc) AS paid, MAX(r.doc_date) AS last_date
                                   FROM ar_transaction_apply a
                                   JOIN ar_transaction r ON r.id = a.transaction_id AND r.status = 'Posted' AND r.doc_date <= $2::date
                                   JOIN sa_module_document rs ON rs.id = r.doc_id AND rs.sys_doc_type = '80'
                                  WHERE a.applied_to_id = inv.id AND a.apply_type = 'invoice') pd ON true
              LEFT JOIN LATERAL (SELECT SUM(CASE WHEN a.apply_type = 'dn_ref' THEN -a.applied_amount_lc ELSE a.applied_amount_lc END) AS amt
                                   FROM ar_transaction_apply a
                                   JOIN ar_transaction r ON r.id = a.transaction_id AND r.status = 'Posted' AND r.doc_date > $2::date
                                  WHERE a.applied_to_id = inv.id AND a.apply_type IN ('invoice', 'dn_ref')) lt ON true
             WHERE inv.status = 'Posted' AND inv.doc_date BETWEEN $1::date AND $2::date
               ${where.map(w => `AND ${w}`).join(' ')}
             ORDER BY inv.doc_date, inv.doc_no
             LIMIT 2000`, params);
        res.json(r.rows);
    } catch (err) {
        console.error('sales_collection/invoices:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchCollection, fetchCollectionInvoices };
