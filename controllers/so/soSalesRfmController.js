// controllers/so/soSalesRfmController.js — กลุ่มลูกค้าตามพฤติกรรม RFM (user 2026-12-19 รายงานวิเคราะห์การขาย ระยะ 2 รายงานที่ 4)
// อ่านอย่างเดียว
//
// GET /so/sales_rfm?as_of=YYYY-MM-DD&months=12 — หนึ่งแถวต่อลูกค้าที่เคยซื้อจนถึงวันที่ as_of
//   first_date / last_date = วันที่เอกสารขายครั้งแรก/ล่าสุด (ไม่นับคืน/ลดหนี้) ทั้งประวัติจนถึง as_of
//   docs = จำนวนเอกสารขายในช่วง months เดือนก่อน as_of · net / cost = ยอดสุทธิ/ต้นทุนในช่วงเดียวกัน (หักคืน/ลดหนี้แล้ว)
//   lifetime_net = ยอดสุทธิทั้งประวัติจนถึง as_of · salesperson = พนักงานขายประจำลูกค้า
//   ตัวกรองชุดเดียวกับรายงานตารางไขว้ (buildBase) — ช่วงวันที่ของ buildBase = ตั้งแต่ต้นจนถึง as_of
//   คะแนน R/F/M และกลุ่มคิดที่หน้าจอ (เปลี่ยนเกณฑ์ได้โดยไม่ต้องเรียกใหม่)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureSalesLineView } = require('../../utils/salesLine');
const { buildBase } = require('./soSalesAnalysisController');

const fetchRfm = async (req, res) => {
    const q = req.query;
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(q.as_of || '')) ? q.as_of : null;
    if (!asOf) return res.status(400).json({ message: 'ต้องระบุวันที่ประเมิน (as_of)' });
    const months = Math.min(Math.max(parseInt(q.months, 10) || 12, 1), 60);
    try {
        await ensureSalesLineView(req.dbPool);
        const { from, where, params, useSp } = buildBase({ ...q, date_from: '1900-01-01', date_to: asOf }, []);
        const f = useSp ? ' * v.share_factor' : '';
        params.push(months);
        const m = `$${params.length}`;
        const r = await req.dbPool.query(`
            SELECT v.customer_id, MIN(c.customer_code) AS customer_code, MIN(c.customer_name_th) AS customer_name_th,
                   MIN(c.customer_name_en) AS customer_name_en, BOOL_AND(COALESCE(c.is_active, true)) AS is_active,
                   MIN(csp.salesperson_code) AS salesperson_code,
                   to_char(MIN(v.doc_date) FILTER (WHERE v.sign > 0), 'YYYY-MM-DD') AS first_date,
                   to_char(MAX(v.doc_date) FILTER (WHERE v.sign > 0), 'YYYY-MM-DD') AS last_date,
                   ($2::date - MAX(v.doc_date) FILTER (WHERE v.sign > 0)) AS days_since,
                   COUNT(DISTINCT v.source || ':' || COALESCE(v.im_transaction_id, v.ar_transaction_id))
                       FILTER (WHERE v.sign > 0 AND v.doc_date > ($2::date - make_interval(months => ${m}))) AS docs,
                   ROUND(COALESCE(SUM(v.net_lc${f}) FILTER (WHERE v.doc_date > ($2::date - make_interval(months => ${m}))), 0), 2) AS net,
                   ROUND(COALESCE(SUM(v.cost_lc${f}) FILTER (WHERE v.doc_date > ($2::date - make_interval(months => ${m}))), 0), 2) AS cost,
                   ROUND(SUM(v.net_lc${f}), 2) AS lifetime_net
              FROM ${from}
              LEFT JOIN cd_salesperson csp ON csp.id = c.salesperson_id
             WHERE ${where.join('\n               AND ')}
               AND v.customer_id IS NOT NULL
             GROUP BY v.customer_id
            HAVING COUNT(*) FILTER (WHERE v.sign > 0) > 0
             ORDER BY MIN(c.customer_code)`, params);
        res.json({ as_of: asOf, months, by_salesperson: useSp, rows: r.rows });
    } catch (err) {
        console.error('sales_rfm:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchRfm };
