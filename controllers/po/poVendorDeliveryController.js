// controllers/po/poVendorDeliveryController.js — การส่งมอบของผู้ขาย (user 2026-12-20 รายงานวิเคราะห์การจัดซื้อ ระยะ 1 รายงานที่ 6)
// อ่านอย่างเดียว — หนึ่งแถวต่อบรรทัดใบสั่งซื้อที่อนุมัติแล้ว (Approved / PartiallyReceived / FullyReceived / Closed) ในช่วงวันที่ PO
//   จำนวนรับ = ใบรับสินค้า Posted/Received ที่อ้างอิงบรรทัด (ref_po_detail_id) ทุกวันที่ เป็นหน่วยของบรรทัด PO
//   (สูตรเดียวกับรายงานจัดซื้อสินค้าค้างรับ) · วันรับครั้งแรก/ล่าสุด · จำนวนครั้งที่รับ · วันจาก PO ถึงรับครั้งแรก/ครบ
//   มูลค่า (สกุลเงินหลัก) = จำนวน × ราคาสุทธิต่อหน่วยของบรรทัด PO × อัตราแลกเปลี่ยนของ PO
//   ระยะ 3 (2026-12-21): กำหนดส่ง = บรรทัด > หัว PO (ว่าง = วัดตรงเวลาไม่ได้) · qty_on_time = จำนวนที่รับภายในกำหนดส่ง
//   late_days = วันรับครบ − กำหนดส่ง (บรรทัดยังไม่ครบและเลยกำหนด = ณ วันนี้ − กำหนดส่ง)
// GET /po/vendor_delivery?date_from&date_to (วันที่ PO) + ตัวกรองผู้ขายมาตรฐาน AP + warehouse_ids + ตัวกรองสินค้า
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { ensurePoPriceColumns, netUnitPriceSql } = require('../../utils/vatCalc');
const { apReportFilters } = require('../../utils/apReportFilter');
const { imItemFilters, ints } = require('../../utils/imReportFilter');
const { ensurePoDeliveryDate, deliveryDateSql } = require('./poTransactionController');

const LIMIT = 20000;

// บรรทัด PO ตามเงื่อนไข — ใช้ร่วมกับคะแนนผู้ขาย (poVendorScorecardController) · คืน { rows, truncated }
const queryLines = async (db, q) => {
        await ensurePoPriceColumns(db);
        await ensurePoDeliveryDate(db);
        const params = [q.date_from, q.date_to, today()];
        const where = [
            `po.status IN ('Approved', 'PartiallyReceived', 'FullyReceived', 'Closed')`,
            `po.doc_date BETWEEN $1::date AND $2::date`,
        ];
        const vids = ints(q.vendor_ids);
        if (vids.length) { params.push(vids); where.push(`po.vendor_id = ANY($${params.length}::int[])`); }
        where.push(...apReportFilters(q, params, { t: 'po', v: 'v', code: 'COALESCE(v.vendor_code, po.vendor_code)', currency: 'po.currency_code', branch: 'po.branch_id' }));
        const wh = ints(q.warehouse_ids);
        if (wh.length) { params.push(wh); where.push(`po.warehouse_id = ANY($${params.length}::int[])`); }
        where.push(...imItemFilters(q, params, 'ii'));
        params.push(LIMIT + 1);

        const r = await db.query(`
            SELECT po.id AS po_id, po.doc_no AS po_doc_no, to_char(po.doc_date, 'YYYY-MM-DD') AS po_date, po.status AS po_status,
                   po.vendor_id, COALESCE(v.vendor_code, po.vendor_code) AS vendor_code,
                   COALESCE(v.vendor_name_th, po.vendor_name_th) AS vendor_name_th, v.vendor_name_en,
                   pod.id AS po_detail_id, pod.line_no, pod.item_id, COALESCE(ii.item_code, pod.item_code) AS item_code,
                   COALESCE(ii.item_name_th, pod.item_name) AS item_name, ii.item_name_en, uu.uom_code, uu.uom_name_th, uu.uom_name_en,
                   pod.qty_ordered, COALESCE(g.qty, 0) AS qty_received, COALESCE(g.docs, 0)::int AS receipts,
                   to_char(g.first_date, 'YYYY-MM-DD') AS first_date, to_char(g.last_date, 'YYYY-MM-DD') AS last_date,
                   (g.first_date - po.doc_date) AS days_first, (g.last_date - po.doc_date) AS days_last,
                   ($3::date - po.doc_date) AS age_days,
                   to_char(${deliveryDateSql('pod', 'po')}, 'YYYY-MM-DD') AS promised_date,
                   (${deliveryDateSql('pod', 'po')} - po.doc_date) AS promised_days,
                   COALESCE(g.qty_on_time, 0) AS qty_on_time,
                   ROUND(${netUnitPriceSql('pod.unit_price_fc', 'pod', 'po')} * COALESCE(po.exchange_rate, 1), 6) AS unit_price_lc
              FROM po_transaction_detail pod
              JOIN po_transaction po ON po.id = pod.header_id
              LEFT JOIN im_item ii ON ii.id = pod.item_id
              LEFT JOIN im_uom uu ON uu.id = COALESCE(pod.uom_id, ii.base_uom_id)
              LEFT JOIN ap_vendor v ON v.id = po.vendor_id
              LEFT JOIN LATERAL (
                  SELECT SUM(CASE WHEN imd.uom_qty IS NOT NULL AND imd.uom_id IS NOT DISTINCT FROM pod.uom_id THEN ABS(imd.uom_qty)
                                  ELSE ABS(imd.qty) / NULLIF(pod.conversion_factor, 0) END) AS qty,
                         COUNT(DISTINCT imt.id) AS docs, MIN(imt.doc_date) AS first_date, MAX(imt.doc_date) AS last_date,
                         SUM(CASE WHEN imt.doc_date <= ${deliveryDateSql('pod', 'po')}
                                  THEN (CASE WHEN imd.uom_qty IS NOT NULL AND imd.uom_id IS NOT DISTINCT FROM pod.uom_id THEN ABS(imd.uom_qty)
                                             ELSE ABS(imd.qty) / NULLIF(pod.conversion_factor, 0) END) END) AS qty_on_time
                    FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
                   WHERE imd.ref_po_detail_id = pod.id AND imt.status IN ('Posted', 'Received')
              ) g ON true
             WHERE ${where.join('\n               AND ')}
             ORDER BY po.doc_date, po.doc_no, pod.line_no
             LIMIT $${params.length}`, params);
        const truncated = r.rows.length > LIMIT;
        return { truncated, rows: truncated ? r.rows.slice(0, LIMIT) : r.rows };
};

const fetchReport = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    try {
        const { truncated, rows } = await queryLines(req.dbPool, q);
        res.json({ as_of: today(), truncated, limit: LIMIT, rows });
    } catch (err) {
        console.error('vendor_delivery:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchReport, queryLines, LIMIT };
