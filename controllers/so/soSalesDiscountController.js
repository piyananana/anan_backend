// controllers/so/soSalesDiscountController.js — วิเคราะห์ส่วนลดและของแถม (user 2026-12-19 รายงานวิเคราะห์การขาย ระยะ 2 รายงานที่ 2)
// อ่านอย่างเดียว
//
// GET /so/sales_discount?row_dim=… — ตัวกรอง/มิติชุดเดียวกับรายงานตารางไขว้ (buildBase, DIMS)
//   ต่อแถว: gross (ก่อนส่วนลด) · line_disc (ส่วนลดบรรทัด) · bill_disc (ส่วนลดท้ายบิล %) · cash_disc (ส่วนลดเงินสด)
//           · cn_allow (ลดหนี้/ลดราคาภายหลังที่ไม่ใช่รับคืนสินค้า: AR '50'/'55' ที่บันทึกใน AR และ IM '40') · net · cost
//           · free_cost / free_lines / free_qty (ของแถม) · docs · disc_docs (เอกสารที่มีส่วนลด) · customers
//   ส่วนลดท้ายบิลในบรรทัด AR (bill_discount_amount) = ส่วนลด % ท้ายบิล + ส่วนลดเงินสดที่ปันส่วนลงบรรทัด — แยกส่วนลดเงินสดออกตาม
//   สัดส่วน cash_discount_amount ของหัวเอกสาร ÷ ส่วนลดท้ายบิลรวมของเอกสาร (หัว AR สกุลเงินเอกสาร × อัตราแลกเปลี่ยน)
//   ยอดของเอกสารรับคืน/ลดหนี้ติดลบตามยอดขาย (ส่วนลดที่คืนกลับมาด้วยใบลดหนี้ลดยอดส่วนลดลง)
//   แถวรวม: GROUPING SETS ((rk), ()) — g_row = 1
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureSalesLineView } = require('../../utils/salesLine');
const { buildBase, DIMS } = require('./soSalesAnalysisController');

const fetchDiscount = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    const rowDim = DIMS[q.row_dim] ? q.row_dim : 'customer';
    try {
        await ensureSalesLineView(req.dbPool);
        const { from, where, params, useSp } = buildBase(q, [rowDim]);
        const d = DIMS[rowDim];
        const f = useSp ? ' * v.share_factor' : '';
        const r = await req.dbPool.query(`
            SELECT rk, MIN(rcode) AS rcode, MIN(rname) AS rname, MIN(rname_en) AS rname_en, GROUPING(rk) AS g_row,
                   ROUND(SUM(gross${f}), 2) AS gross,
                   ROUND(SUM(line_disc${f}), 2) AS line_disc,
                   ROUND(SUM((bill_all - cash)${f}), 2) AS bill_disc,
                   ROUND(SUM(cash${f}), 2) AS cash_disc,
                   ROUND(SUM(net_lc${f}) FILTER (WHERE is_allow), 2) AS cn_allow,
                   ROUND(SUM(net_lc${f}), 2) AS net,
                   ROUND(SUM(cost_lc${f}), 2) AS cost,
                   ROUND(SUM(cost_lc${f}) FILTER (WHERE is_free), 2) AS free_cost,
                   COUNT(*) FILTER (WHERE is_free AND sign > 0) AS free_lines,
                   ROUND(SUM(qty_base${f}) FILTER (WHERE is_free), 4) AS free_qty,
                   COUNT(DISTINCT dk) FILTER (WHERE sign > 0) AS docs,
                   COUNT(DISTINCT dk) FILTER (WHERE sign > 0 AND (line_disc <> 0 OR bill_all <> 0)) AS disc_docs,
                   COUNT(DISTINCT customer_id) AS customers
              FROM (
                SELECT v.*, ${d.key} AS rk, ${d.code}::text AS rcode, ${d.name}::text AS rname, ${d.en}::text AS rname_en,
                       v.source || ':' || COALESCE(v.im_transaction_id, v.ar_transaction_id) AS dk,
                       -- ก่อนส่วนลด: ของคืน/ลดหนี้ติดลบตามยอด (gross_lc ของวิวมีเครื่องหมายแล้ว)
                       v.gross_lc AS gross, v.line_discount_lc AS line_disc, v.bill_discount_lc AS bill_all,
                       CASE WHEN v.bill_discount_lc = 0 OR COALESCE(at.cash_discount_amount, 0) = 0 OR COALESCE(bs.s, 0) = 0 THEN 0
                            ELSE ROUND(v.bill_discount_lc * LEAST(1, ABS(at.cash_discount_amount) / bs.s), 2) END AS cash,
                       (v.sign < 0 AND ((v.source = 'AR') OR (v.source = 'IM' AND v.sys_doc_type = '40'))) AS is_allow
                  FROM ${from}
                  LEFT JOIN ar_transaction at ON at.id = v.ar_transaction_id
                  -- ส่วนลดท้ายบิลรวมของเอกสาร (สกุลเงินเอกสาร) จากตาราง ไม่ใช่จากวิว — วิวตามพนักงานขายมีบรรทัดซ้ำต่อคน
                  LEFT JOIN LATERAL (SELECT SUM(ABS(x.bill_discount_amount)) AS s FROM ar_transaction_detail x
                                      WHERE x.header_id = v.ar_transaction_id) bs ON COALESCE(at.cash_discount_amount, 0) <> 0
                 WHERE ${where.join('\n                   AND ')}
              ) v
             GROUP BY GROUPING SETS ((rk), ())
             ORDER BY g_row, rk NULLS LAST`, params);
        res.json({ row_dim: rowDim, by_salesperson: useSp, rows: r.rows });
    } catch (err) {
        console.error('sales_discount:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchDiscount };
