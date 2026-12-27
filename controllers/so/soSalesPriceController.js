// controllers/so/soSalesPriceController.js — ขายตรงตามรายการราคาหรือไม่ (user 2026-12-19 รายงานวิเคราะห์การขาย ระยะ 2 รายงานที่ 1)
// อ่านอย่างเดียว
//
// GET /so/sales_price_check — บรรทัดขายสินค้าใน IM ('31','32','33' ไม่ใช่ของแถม ไม่ใช่คืน/ลดหนี้) เทียบราคาตามตารางราคาของลูกค้า
//   ณ วันที่เอกสาร ตามกติกาเดียวกับ resolveItemPrice (imPriceListController):
//     ตารางราคา = ตารางที่ผูกกับลูกค้า (ar_customer.price_list_id) ถ้าใช้งานอยู่และสกุลเงินตรงกับเอกสาร ไม่งั้นตาราง default ของ SALES
//     บรรทัดราคา = โปรโมชั่นก่อน → หน่วยเดียวกับเอกสารก่อน → ไม่ระบุหน่วยทีหลัง → min_qty สูงสุดที่ไม่เกินจำนวน · วันที่มีผลครอบวันที่เอกสาร
//     บรรทัดหน่วยหลัก/ไม่ระบุหน่วย ใช้กับหน่วยอื่นได้ × conversion_factor · ราคารวม/ไม่รวม VAT แปลงตามเอกสาร (convertListPrice)
//   price = ราคาต่อหน่วยที่กรอกในเอกสาร (ก่อนส่วนลด) · net_price = หลังส่วนลดบรรทัด+ท้ายบิล (ต่อหน่วยในเอกสาร)
//   variance_lc = (net_price - list_price) × จำนวน × อัตราแลกเปลี่ยน ทำเป็นไม่รวม VAT — ติดลบ = ขายต่ำกว่าราคาตามรายการ
//   แบ่งแถวตามพนักงานขาย (v_sales_line_sp) — share_factor ใช้กับยอดเงินเมื่อรวมตามพนักงานขาย
//   ตัวกรองชุดเดียวกับรายงานตารางไขว้ (buildBase) · สูงสุด LIMIT แถว
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureSalesLineView } = require('../../utils/salesLine');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { buildBase } = require('./soSalesAnalysisController');

const LIMIT = 20000;

const fetchPriceCheck = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    try {
        const db = req.dbPool;
        await ensureSalesLineView(db);
        const base = await getBaseCurrencyCode(db);
        const { from, where, params } = buildBase(q, ['salesperson']);
        params.push(base);
        const b = `$${params.length}`;
        params.push(LIMIT + 1);
        const r = await db.query(`
            SELECT x.*,
                   CASE WHEN x.list_price IS NULL THEN NULL
                        ELSE ROUND((x.net_price - x.list_price) * x.uom_qty * x.exchange_rate
                                   / CASE WHEN x.doc_incl AND x.vat_rate > 0 THEN 1 + x.vat_rate / 100 ELSE 1 END, 2) END AS variance_lc
              FROM (
                SELECT v.im_detail_id, v.salesperson_id, v.share_factor, sp.salesperson_code, sp.salesperson_name_thai AS salesperson_name,
                       sp.salesperson_name_eng AS salesperson_name_en,
                       to_char(v.doc_date, 'YYYY-MM-DD') AS doc_date, v.doc_no, v.ar_doc_no, v.customer_id,
                       c.customer_code, c.customer_name_th, c.customer_name_en, v.item_id,
                       COALESCE(it.item_code, v.item_code) AS item_code, COALESCE(it.item_name_th, v.item_name) AS item_name, it.item_name_en,
                       u.uom_code, u.uom_name_th, u.uom_name_en, h.currency_code, COALESCE(h.exchange_rate, 1) AS exchange_rate, COALESCE(h.price_includes_vat, false) AS doc_incl,
                       CASE WHEN COALESCE(d.vat_type, 'NOVAT') <> 'NOVAT' THEN COALESCE(d.vat_rate, 0) ELSE 0 END AS vat_rate,
                       ABS(COALESCE(d.uom_qty, d.qty)) AS uom_qty,
                       COALESCE(d.uom_unit_price, d.unit_price) AS price,
                       ROUND(COALESCE(d.uom_unit_price, d.unit_price) - COALESCE(d.discount_amount, 0) / NULLIF(ABS(COALESCE(d.uom_qty, d.qty)), 0), 4) AS net_price,
                       v.net_lc, d.ref_so_detail_id IS NOT NULL AS from_so,
                       pl.price_list_code, lp.price_type, lp.min_qty,
                       CASE WHEN lp.unit_price_fc IS NULL THEN NULL ELSE ROUND((
                           -- ราคาในหน่วยของเอกสาร
                           lp.unit_price_fc * CASE WHEN (lp.uom_id IS NOT NULL AND lp.uom_id IS DISTINCT FROM d.uom_id)
                                                     OR (lp.uom_id IS NULL AND COALESCE(d.conversion_factor, 1) <> 1)
                                                   THEN COALESCE(d.conversion_factor, 1) ELSE 1 END
                           -- แปลงรวม/ไม่รวม VAT ให้ตรงกับเอกสาร
                           * CASE WHEN COALESCE(d.vat_type, 'NOVAT') = 'NOVAT' OR COALESCE(d.vat_rate, 0) = 0
                                       OR pl.price_includes_vat = COALESCE(h.price_includes_vat, false) THEN 1
                                  WHEN pl.price_includes_vat THEN 100 / (100 + d.vat_rate)
                                  ELSE (100 + d.vat_rate) / 100 END)::numeric, 4) END AS list_price
                  FROM ${from} -- (buildBase ต่อ cd_salesperson sp ให้แล้วเพราะแถวตามพนักงานขาย)
                  JOIN im_transaction h ON h.id = v.im_transaction_id
                  JOIN im_transaction_detail d ON d.id = v.im_detail_id
                  LEFT JOIN im_uom u ON u.id = d.uom_id
                  -- ตารางราคาของลูกค้า แล้วจึงตาราง default (สกุลเงินตรงกับเอกสาร; ตารางไม่ระบุสกุล = สกุลเงินหลัก)
                  LEFT JOIN LATERAL (
                      SELECT p.id, p.price_list_code, p.price_includes_vat FROM (
                          SELECT pl0.*, 1 AS pri FROM ar_customer cu JOIN im_price_list pl0 ON pl0.id = cu.price_list_id WHERE cu.id = h.customer_id
                          UNION ALL
                          SELECT pl0.*, 2 FROM im_price_list pl0 WHERE pl0.is_default
                      ) p
                       WHERE p.list_type = 'SALES' AND p.is_active
                         AND COALESCE((SELECT cc.currency_code FROM cd_currency cc WHERE cc.id = p.currency_id), ${b}) = COALESCE(h.currency_code, ${b})
                       ORDER BY p.pri LIMIT 1
                  ) pl ON true
                  LEFT JOIN LATERAL (
                      SELECT dd.unit_price_fc, dd.uom_id, dd.min_qty, dd.price_type
                        FROM im_price_list_detail dd
                       WHERE dd.price_list_id = pl.id AND dd.item_id = d.item_id
                         AND (
                               (d.uom_id IS NULL AND dd.min_qty <= ABS(COALESCE(d.uom_qty, d.qty)))
                            OR (dd.uom_id = d.uom_id AND dd.min_qty <= ABS(COALESCE(d.uom_qty, d.qty)))
                            OR (dd.uom_id IS NULL AND dd.min_qty <= ABS(COALESCE(d.uom_qty, d.qty)) * COALESCE(d.conversion_factor, 1))
                            OR (dd.uom_id = it.base_uom_id AND dd.uom_id <> d.uom_id AND dd.min_qty <= ABS(COALESCE(d.uom_qty, d.qty)) * COALESCE(d.conversion_factor, 1))
                         )
                         AND (dd.effective_from IS NULL OR dd.effective_from <= h.doc_date)
                         AND (dd.effective_to IS NULL OR dd.effective_to >= h.doc_date)
                       ORDER BY (dd.price_type = 'PROMOTION') DESC, (dd.uom_id = d.uom_id) DESC NULLS LAST, (dd.uom_id IS NULL) ASC, dd.min_qty DESC
                       LIMIT 1
                  ) lp ON true
                 WHERE ${where.join('\n                   AND ')}
                   AND v.source IN ('IM', 'IM_SHIP') AND v.sign > 0 AND NOT v.is_free AND v.sys_doc_type IN ('31', '32', '33')
                   AND v.im_detail_id IS NOT NULL AND v.item_id IS NOT NULL
              ) x
             ORDER BY x.doc_date, x.doc_no, x.im_detail_id, x.salesperson_code NULLS LAST
             LIMIT $${params.length}`, params);
        const truncated = r.rows.length > LIMIT;
        res.json({ truncated, limit: LIMIT, base_currency: base, rows: truncated ? r.rows.slice(0, LIMIT) : r.rows });
    } catch (err) {
        console.error('sales_price_check:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchPriceCheck };
