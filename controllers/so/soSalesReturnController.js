// controllers/so/soSalesReturnController.js — การคืนสินค้าและลดหนี้ (user 2026-12-19 รายงานวิเคราะห์การขาย ระยะ 2 รายงานที่ 6)
// อ่านอย่างเดียว
//
// ประเภท (ตาม sys_doc_type ไม่ดู doc_code):
//   ret  = รับคืนสินค้า: IM '35'
//   cn   = ลดหนี้ (ไม่รับของคืน): IM '40' · AR '50', '55' ที่บันทึกใน AR
//   dn   = เพิ่มหนี้: IM '45' · AR '30', '35' ที่บันทึกใน AR
//   sale = ที่เหลือ (ขาย IM '31','32','33' · ใบแจ้งหนี้ AR · ส่งของรอวางบิล ยอด 0)
//
// GET /so/sales_returns?date_from&date_to&row_dim — ตัวกรองชุดเดียวกับรายงานตารางไขว้ (buildBase) + มิติ lot (ล็อตของบรรทัด IM)
//   ต่อแถว: sale_net / sale_qty / sale_docs · ret_net / ret_qty / ret_cost / ret_docs · cn_net / cn_docs · dn_net / dn_docs · net
//   ยอดคืน/ลดหนี้ติดลบตามวิว (หน้าจอแสดงเป็นบวก) · แถวรวม GROUPING SETS ((rk), ()) — g_row = 1
// มิติ reason / reason_cat (ระยะ 3): เหตุผลการคืนที่หัวเอกสาร IM '35'/'40' หรือ AR '50'/'55' (utils/returnReason.js)
//   บรรทัดขาย/เพิ่มหนี้ = กลุ่ม '-' · คืน/ลดหนี้ไม่มีเหตุผล = NULL · ตัวกรอง reason_ids
// GET /so/sales_returns/lines — บรรทัดคืน/ลดหนี้/เพิ่มหนี้ (kinds=ret,cn,dn) + drill_dim/drill_key + เอกสารขายที่อ้างถึง
//   (IM ref_im_transaction_id หรือ AR ref_doc_no) และจำนวนวันจากวันขายถึงวันคืน · สูงสุด 2,000 บรรทัด
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureSalesLineView } = require('../../utils/salesLine');
const { buildBase, DIMS } = require('./soSalesAnalysisController');
const { ensureReturnReasonSchema } = require('../../utils/returnReason');

const KIND_SQL = `CASE WHEN v.source = 'IM' AND v.sys_doc_type = '35' THEN 'ret'
            WHEN (v.source = 'IM' AND v.sys_doc_type = '40') OR (v.source = 'AR' AND v.sys_doc_type IN ('50', '55')) THEN 'cn'
            WHEN (v.source = 'IM' AND v.sys_doc_type = '45') OR (v.source = 'AR' AND v.sys_doc_type IN ('30', '35')) THEN 'dn'
            ELSE 'sale' END`;
const LOT_JOIN = `LEFT JOIN im_transaction_detail ld ON ld.id = v.im_detail_id`;
const LOT_DIM = { key: `NULLIF(ld.lot_no, '')`, code: `NULLIF(ld.lot_no, '')`, name: `NULL::text`, en: `NULL::text` };
// เหตุผลการคืน (ระยะ 3): หัวเอกสาร IM '35'/'40' ก่อน แล้ว AR '50'/'55' (ใบลดหนี้ AR ที่ IM สร้างคัดลอกเหตุผลจาก IM) — utils/returnReason.js
const REASON_JOIN = `LEFT JOIN im_transaction rit ON rit.id = v.im_transaction_id
        LEFT JOIN ar_transaction rat ON rat.id = v.ar_transaction_id
        LEFT JOIN so_return_reason rr ON rr.id = COALESCE(rit.return_reason_id, rat.return_reason_id)`;
// บรรทัดที่ไม่ใช่คืน/ลดหนี้ (ขาย/เพิ่มหนี้) ไม่มีเหตุผล → กลุ่ม '-' · คืน/ลดหนี้ที่ไม่ได้เลือกเหตุผล → NULL (ไม่ระบุ)
const RET_ONLY = (expr) => `CASE WHEN ${KIND_SQL} IN ('ret', 'cn') THEN ${expr} ELSE '-' END`;
const REASON_DIM = { key: RET_ONLY('rr.id::text'), code: `rr.reason_code`, name: `rr.reason_name_thai`, en: `rr.reason_name_eng` };
const REASON_CAT_DIM = { key: RET_ONLY('rr.category'), code: `rr.category`, name: `NULL::text`, en: `NULL::text` };
const ROW_DIMS = ['customer', 'customer_group', 'business_type', 'territory', 'salesperson', 'item', 'category', 'brand', 'branch', 'warehouse', 'doc_type', 'month', 'lot', 'reason', 'reason_cat'];
const LOCAL_DIMS = { lot: LOT_DIM, reason: REASON_DIM, reason_cat: REASON_CAT_DIM };
const dimOf = (d) => LOCAL_DIMS[d] || DIMS[d];
const baseFor = (q, d) => {
    const b = buildBase(q, d && !LOCAL_DIMS[d] ? [d] : []);
    b.from += `\n        ${LOT_JOIN}\n        ${REASON_JOIN}`;
    // กรองเหตุผล reason_ids — เหลือเฉพาะคืน/ลดหนี้ที่มีเหตุผลนั้น (ยอดขายหายไปด้วย % เทียบยอดขายจึงไม่มีความหมาย)
    const ids = String(q.reason_ids || '').split(',').map(x => parseInt(x, 10)).filter(x => x > 0);
    if (ids.length) { b.params.push(ids); b.where.push(`rr.id = ANY($${b.params.length}::int[])`); }
    return b;
};

const fetchReturns = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    const rowDim = ROW_DIMS.includes(q.row_dim) ? q.row_dim : 'customer';
    try {
        await ensureSalesLineView(req.dbPool);
        await ensureReturnReasonSchema(req.dbPool);
        const { from, where, params, useSp } = baseFor(q, rowDim);
        const d = dimOf(rowDim);
        const f = useSp ? ' * share_factor' : '';
        const dk = `source || ':' || COALESCE(im_transaction_id, ar_transaction_id)`;
        const r = await req.dbPool.query(`
            SELECT rk, MIN(rcode) AS rcode, MIN(rname) AS rname, MIN(rname_en) AS rname_en, GROUPING(rk) AS g_row,
                   ROUND(COALESCE(SUM(net_lc${f}) FILTER (WHERE kind = 'sale'), 0), 2) AS sale_net,
                   ROUND(COALESCE(SUM(qty_base${f}) FILTER (WHERE kind = 'sale'), 0), 4) AS sale_qty,
                   COUNT(DISTINCT ${dk}) FILTER (WHERE kind = 'sale' AND sign > 0) AS sale_docs,
                   ROUND(COALESCE(SUM(net_lc${f}) FILTER (WHERE kind = 'ret'), 0), 2) AS ret_net,
                   ROUND(COALESCE(SUM(qty_base${f}) FILTER (WHERE kind = 'ret'), 0), 4) AS ret_qty,
                   ROUND(COALESCE(SUM(cost_lc${f}) FILTER (WHERE kind = 'ret'), 0), 2) AS ret_cost,
                   COUNT(DISTINCT ${dk}) FILTER (WHERE kind = 'ret') AS ret_docs,
                   ROUND(COALESCE(SUM(net_lc${f}) FILTER (WHERE kind = 'cn'), 0), 2) AS cn_net,
                   COUNT(DISTINCT ${dk}) FILTER (WHERE kind = 'cn') AS cn_docs,
                   ROUND(COALESCE(SUM(net_lc${f}) FILTER (WHERE kind = 'dn'), 0), 2) AS dn_net,
                   COUNT(DISTINCT ${dk}) FILTER (WHERE kind = 'dn') AS dn_docs,
                   ROUND(COALESCE(SUM(net_lc${f}), 0), 2) AS net,
                   COUNT(DISTINCT customer_id) FILTER (WHERE kind IN ('ret', 'cn')) AS ret_customers
              FROM (
                SELECT v.*, ${KIND_SQL} AS kind,
                       ${d.key} AS rk, ${d.code}::text AS rcode, ${d.name}::text AS rname, ${d.en}::text AS rname_en
                  FROM ${from}
                 WHERE ${where.join('\n                   AND ')}
              ) v
             GROUP BY GROUPING SETS ((rk), ())
             ORDER BY g_row, rk NULLS LAST`, params);
        res.json({ row_dim: rowDim, by_salesperson: useSp, rows: r.rows });
    } catch (err) {
        console.error('sales_returns:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const fetchReturnLines = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    const dim = ROW_DIMS.includes(q.drill_dim) ? q.drill_dim : null;
    const kinds = String(q.kinds || 'ret,cn,dn').split(',').filter(k => ['ret', 'cn', 'dn', 'sale'].includes(k));
    try {
        await ensureSalesLineView(req.dbPool);
        await ensureReturnReasonSchema(req.dbPool);
        const { from, where, params, useSp } = baseFor(q, dim);
        if (dim) {
            const key = dimOf(dim).key;
            if (q.drill_key === undefined || q.drill_key === '') where.push(`${key} IS NULL`);
            else { params.push(String(q.drill_key)); where.push(`${key} = $${params.length}`); }
        }
        params.push(kinds.length ? kinds : ['ret', 'cn', 'dn']);
        where.push(`${KIND_SQL} = ANY($${params.length}::text[])`);
        const f = useSp ? ' * v.share_factor' : '';
        const r = await req.dbPool.query(`
            SELECT ${KIND_SQL} AS kind, v.source, to_char(v.doc_date, 'YYYY-MM-DD') AS doc_date, v.doc_no, v.ar_doc_no, v.sys_doc_type,
                   md.doc_name_thai, md.doc_name_eng,
                   c.customer_code, c.customer_name_th, c.customer_name_en,
                   COALESCE(it.item_code, v.item_code) AS item_code, COALESCE(it.item_name_th, v.item_name) AS item_name, it.item_name_en,
                   NULLIF(ld.lot_no, '') AS lot_no,
                   rr.reason_code, rr.reason_name_thai, rr.reason_name_eng,
                   ROUND(v.qty_base${f}, 4) AS qty, ROUND(v.net_lc${f}, 2) AS net, ROUND(v.cost_lc${f}, 2) AS cost,
                   COALESCE(rim.doc_no, NULLIF(at.ref_doc_no, '')) AS ref_doc_no,
                   to_char(COALESCE(rim.doc_date, rar.doc_date), 'YYYY-MM-DD') AS ref_doc_date,
                   (v.doc_date - COALESCE(rim.doc_date, rar.doc_date)) AS days_after_sale
              FROM ${from}
              LEFT JOIN sa_module_document md ON md.id = v.doc_id
              LEFT JOIN im_transaction imt ON imt.id = v.im_transaction_id
              LEFT JOIN im_transaction rim ON rim.id = imt.ref_im_transaction_id
              LEFT JOIN ar_transaction at ON at.id = v.ar_transaction_id
              -- AR: ref_doc_id = ประเภทเอกสารที่อ้างถึง (ไม่ใช่ id เอกสาร) + ref_doc_no
              LEFT JOIN LATERAL (SELECT x.doc_date FROM ar_transaction x
                                  WHERE rim.id IS NULL AND NULLIF(at.ref_doc_no, '') IS NOT NULL AND x.doc_no = at.ref_doc_no
                                    AND (at.ref_doc_id IS NULL OR x.doc_id = at.ref_doc_id) AND x.customer_id = at.customer_id
                                  ORDER BY x.id LIMIT 1) rar ON true
             WHERE ${where.join('\n               AND ')}
             ORDER BY v.doc_date, v.doc_no
             LIMIT 2000`, params);
        res.json(r.rows);
    } catch (err) {
        console.error('sales_returns/lines:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchReturns, fetchReturnLines };
