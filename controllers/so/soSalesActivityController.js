// controllers/so/soSalesActivityController.js — ลูกค้าใหม่ ลูกค้าหยุดซื้อ สินค้าไม่เคลื่อนไหว (user 2026-12-19 รายงานวิเคราะห์การขาย ระยะ 2 รายงานที่ 5)
// อ่านอย่างเดียว
//
// GET /so/sales_activity?date_from&date_to — ตัวกรองชุดเดียวกับรายงานตารางไขว้ (buildBase) ประวัติทั้งหมดจนถึง date_to
//   customers: หนึ่งแถวต่อลูกค้าที่เคยซื้อ — first_date / last_date (เอกสารขาย ไม่นับคืน/ลดหนี้) · days_since (นับถึง date_to)
//              period_net / period_cost / period_docs = ในช่วง date_from..date_to · docs_life = เอกสารขายทั้งประวัติ
//              net_before_last = ยอดสุทธิ 12 เดือนจนถึงวันที่ซื้อล่าสุด (ยอดต่อปีที่หายไปถ้าหยุดซื้อ)
//              prev_net = ยอดช่วงเดียวกันปีก่อน · lifetime_net · salesperson_code (ประจำลูกค้า) · territory_code
//   items: สินค้าทุกตัวตามตัวกรองสินค้า (ใช้งานอยู่ หรือเคยขาย) — first_date / last_date ที่ขาย · qty_12m / net_12m = 12 เดือนจนถึง date_to
//          period_qty / period_net · prev_net · stock_qty / stock_value = คงเหลือปัจจุบัน (im_stock_balance ตามคลัง/สาขาของคลัง)
//   ตัวกรองลูกค้า/พนักงานขาย/สาขาเอกสาร มีผลกับการขาย — สินค้าที่ไม่มีขายภายใต้ตัวกรองนั้นนับเป็นไม่เคลื่อนไหว
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureSalesLineView } = require('../../utils/salesLine');
const { imItemFilters, imWarehouseFilters } = require('../../utils/imReportFilter');
const { buildBase } = require('./soSalesAnalysisController');

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const fetchActivity = async (req, res) => {
    const q = req.query;
    if (!DATE.test(String(q.date_from || '')) || !DATE.test(String(q.date_to || ''))) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    if (q.date_from > q.date_to) return res.status(400).json({ message: 'วันที่เริ่มต้องไม่เกินวันที่สิ้นสุด' });
    try {
        await ensureSalesLineView(req.dbPool);
        const base = { ...q, date_from: '1900-01-01', date_to: q.date_to };

        // ---- ลูกค้า ----
        const c1 = buildBase(base, []);
        const f1 = c1.useSp ? ' * v.share_factor' : '';
        c1.params.push(q.date_from);
        const pf = `$${c1.params.length}::date`;
        const inP = `v.doc_date >= ${pf}`;
        const inPrev = `v.doc_date BETWEEN (${pf} - interval '1 year')::date AND ($2::date - interval '1 year')::date`;
        const cust = await req.dbPool.query(`
            SELECT s.*, ($2::date - s.last_date::date) AS days_since,
                   (SELECT ROUND(COALESCE(SUM(v.net_lc${f1}), 0), 2)
                      FROM ${c1.from}
                     WHERE ${c1.where.join(' AND ')} AND v.customer_id = s.customer_id
                       AND v.doc_date > (s.last_date::date - interval '1 year')::date AND v.doc_date <= s.last_date::date) AS net_before_last
              FROM (
                SELECT v.customer_id, MIN(c.customer_code) AS customer_code, MIN(c.customer_name_th) AS customer_name_th,
                       MIN(c.customer_name_en) AS customer_name_en, BOOL_AND(COALESCE(c.is_active, true)) AS is_active,
                       MIN(csp.salesperson_code) AS salesperson_code, MIN(csp.salesperson_name_thai) AS salesperson_name_th,
                       MIN(csp.salesperson_name_eng) AS salesperson_name_en,
                       MIN(ctr.territory_code) AS territory_code, MIN(ctr.territory_name_thai) AS territory_name_th,
                       MIN(ctr.territory_name_eng) AS territory_name_en,
                       to_char(MIN(v.doc_date) FILTER (WHERE v.sign > 0), 'YYYY-MM-DD') AS first_date,
                       to_char(MAX(v.doc_date) FILTER (WHERE v.sign > 0), 'YYYY-MM-DD') AS last_date,
                       COUNT(DISTINCT v.source || ':' || COALESCE(v.im_transaction_id, v.ar_transaction_id)) FILTER (WHERE v.sign > 0) AS docs_life,
                       COUNT(DISTINCT v.source || ':' || COALESCE(v.im_transaction_id, v.ar_transaction_id)) FILTER (WHERE v.sign > 0 AND ${inP}) AS period_docs,
                       ROUND(COALESCE(SUM(v.net_lc${f1}) FILTER (WHERE ${inP}), 0), 2) AS period_net,
                       ROUND(COALESCE(SUM(v.cost_lc${f1}) FILTER (WHERE ${inP}), 0), 2) AS period_cost,
                       ROUND(COALESCE(SUM(v.net_lc${f1}) FILTER (WHERE ${inPrev}), 0), 2) AS prev_net,
                       ROUND(SUM(v.net_lc${f1}), 2) AS lifetime_net
                  FROM ${c1.from}
                  LEFT JOIN cd_salesperson csp ON csp.id = c.salesperson_id
                  LEFT JOIN cd_sales_territory ctr ON ctr.id = c.sales_territory_id
                 WHERE ${c1.where.join('\n                   AND ')}
                   AND v.customer_id IS NOT NULL
                 GROUP BY v.customer_id
                HAVING COUNT(*) FILTER (WHERE v.sign > 0) > 0
              ) s
             ORDER BY s.customer_code`, c1.params);

        // ---- สินค้า ----
        const c2 = buildBase(base, []);
        const f2 = c2.useSp ? ' * v.share_factor' : '';
        const p2 = c2.params;
        p2.push(q.date_from);
        const pf2 = `$${p2.length}::date`;
        const itemConds = imItemFilters(q, p2, 'i');
        const whConds = imWarehouseFilters(q, p2, 'b.warehouse_id');
        const items = await req.dbPool.query(`
            SELECT i.id AS item_id, i.item_code, i.item_name_th, i.item_name_en, i.item_type, COALESCE(i.is_active, true) AS is_active,
                   to_char(i.created_at, 'YYYY-MM-DD') AS created_date,
                   cat.category_code, cat.category_name_th, cat.category_name_en, u.uom_code, u.uom_name_th, u.uom_name_en,
                   s.first_date, s.last_date, ($2::date - s.last_date::date) AS days_since,
                   COALESCE(s.period_qty, 0) AS period_qty, COALESCE(s.period_net, 0) AS period_net,
                   COALESCE(s.qty_12m, 0) AS qty_12m, COALESCE(s.net_12m, 0) AS net_12m, COALESCE(s.prev_net, 0) AS prev_net,
                   COALESCE(st.qty, 0) AS stock_qty, COALESCE(st.value, 0) AS stock_value
              FROM im_item i
              LEFT JOIN im_item_category cat ON cat.id = i.category_id
              LEFT JOIN im_uom u ON u.id = i.base_uom_id
              LEFT JOIN (
                SELECT v.item_id,
                       to_char(MIN(v.doc_date) FILTER (WHERE v.sign > 0), 'YYYY-MM-DD') AS first_date,
                       to_char(MAX(v.doc_date) FILTER (WHERE v.sign > 0), 'YYYY-MM-DD') AS last_date,
                       ROUND(SUM(v.qty_base${f2}) FILTER (WHERE v.doc_date >= ${pf2}), 4) AS period_qty,
                       ROUND(SUM(v.net_lc${f2}) FILTER (WHERE v.doc_date >= ${pf2}), 2) AS period_net,
                       ROUND(SUM(v.qty_base${f2}) FILTER (WHERE v.doc_date > ($2::date - interval '1 year')::date), 4) AS qty_12m,
                       ROUND(SUM(v.net_lc${f2}) FILTER (WHERE v.doc_date > ($2::date - interval '1 year')::date), 2) AS net_12m,
                       ROUND(SUM(v.net_lc${f2}) FILTER (WHERE v.doc_date BETWEEN (${pf2} - interval '1 year')::date AND ($2::date - interval '1 year')::date), 2) AS prev_net
                  FROM ${c2.from}
                 WHERE ${c2.where.join('\n                   AND ')}
                   AND v.item_id IS NOT NULL
                 GROUP BY v.item_id
              ) s ON s.item_id = i.id
              LEFT JOIN (
                SELECT b.item_id, SUM(b.qty_on_hand) AS qty, ROUND(SUM(b.total_value), 2) AS value
                  FROM im_stock_balance b
                 ${whConds.length ? 'WHERE ' + whConds.join(' AND ') : ''}
                 GROUP BY b.item_id
              ) st ON st.item_id = i.id
             WHERE (COALESCE(i.is_active, true) OR s.item_id IS NOT NULL OR COALESCE(st.qty, 0) <> 0)
               ${itemConds.map(x => 'AND ' + x).join('\n               ')}
             ORDER BY i.item_code`, p2);

        res.json({ date_from: q.date_from, date_to: q.date_to, by_salesperson: c1.useSp, customers: cust.rows, items: items.rows });
    } catch (err) {
        console.error('sales_activity:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchActivity };
