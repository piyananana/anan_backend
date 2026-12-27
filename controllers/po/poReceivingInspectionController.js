// controllers/po/poReceivingInspectionController.js — ผลการตรวจรับสินค้า (user 2026-12-21 รายงานวิเคราะห์การจัดซื้อ ระยะ 3 ขั้นที่ 3)
// อ่านอย่างเดียว — หนึ่งแถวต่อบรรทัดใบรับสินค้าจากผู้ขาย (utils/poInspection.js INSPECT_TYPES '10','11','12','14')
//   สถานะ Posted / Received ในช่วงวันที่รับ · หน้าจอจัดกลุ่มเอง (ผู้ขาย/สินค้า/หมวด/เดือน/เหตุผล)
//   จำนวนรับ (หน่วยหลัก) = จำนวนที่รับเข้าจริง · จำนวนไม่ผ่าน = rejected_qty_base (ปฏิเสธไม่รับ ไม่อยู่ในสต็อก)
//   ต้นทุนต่อหน่วยหลัก (บาท) = มูลค่าสต็อกของบรรทัด ÷ จำนวน (ไม่มี = unit_cost) — ใช้ประเมินมูลค่าของที่ถูกปฏิเสธ
// GET /po/receiving_inspection?date_from&date_to + ตัวกรองผู้ขายมาตรฐาน AP + warehouse_ids + ตัวกรองสินค้า
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { apReportFilters } = require('../../utils/apReportFilter');
const { imItemFilters, ints } = require('../../utils/imReportFilter');
const { ensurePoInspectionSchema, INSPECT_TYPES } = require('../../utils/poInspection');

const LIMIT = 20000;

// บรรทัดรับตามเงื่อนไข — ใช้ร่วมกับคะแนนผู้ขาย (poVendorScorecardController) · คืน { rows, truncated }
const queryLines = async (db, q) => {
        await ensurePoInspectionSchema(db);
        const params = [q.date_from, q.date_to, INSPECT_TYPES];
        const where = [
            `t.status IN ('Posted', 'Received')`,
            `t.doc_date BETWEEN $1::date AND $2::date`,
            `md.sys_doc_type = ANY($3::text[])`,
            `NOT COALESCE(dt.is_non_stock, false)`,
        ];
        const vids = ints(q.vendor_ids);
        if (vids.length) { params.push(vids); where.push(`t.vendor_id = ANY($${params.length}::int[])`); }
        where.push(...apReportFilters(q, params, { t: 't', v: 'v', code: 'COALESCE(v.vendor_code, t.vendor_code)', currency: 't.currency_code', branch: 't.branch_id' }));
        const wh = ints(q.warehouse_ids);
        if (wh.length) { params.push(wh); where.push(`t.warehouse_id = ANY($${params.length}::int[])`); }
        if (q.inspected === '1') where.push(`t.inspection_result IS NOT NULL`);
        where.push(...imItemFilters(q, params, 'ii'));
        params.push(LIMIT + 1);

        const r = await db.query(`
            SELECT t.id AS im_id, t.doc_no, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, md.sys_doc_type, md.doc_code,
                   t.inspection_result, t.inspection_note, t.inspected_by, to_char(t.inspected_date, 'YYYY-MM-DD') AS inspected_date,
                   t.vendor_id, COALESCE(v.vendor_code, t.vendor_code) AS vendor_code,
                   COALESCE(v.vendor_name_th, t.vendor_name_th) AS vendor_name_th, v.vendor_name_en,
                   dt.id AS detail_id, dt.line_no, dt.item_id, COALESCE(ii.item_code, dt.item_code) AS item_code,
                   COALESCE(ii.item_name_th, dt.item_name) AS item_name, ii.item_name_en,
                   ii.category_id, cat.category_code, cat.category_name_th, cat.category_name_en,
                   bu.uom_code AS base_uom_code, bu.uom_name_th AS base_uom_name_th, bu.uom_name_en AS base_uom_name_en,
                   ABS(COALESCE(dt.qty, 0)) AS qty_base, COALESCE(dt.rejected_qty_base, 0) AS rejected_base,
                   COALESCE(dt.rejected_qty, 0) AS rejected_qty, uu.uom_code, uu.uom_name_th, uu.uom_name_en,
                   ROUND(COALESCE(ABS(dt.total_value_lc) / NULLIF(ABS(dt.qty), 0), dt.unit_cost, 0), 6) AS unit_cost_lc,
                   rr.id AS reason_id, rr.reason_code, rr.reason_name_thai AS reason_name, rr.reason_name_eng AS reason_name_en, rr.category AS reason_cat,
                   po.doc_no AS po_doc_no
              FROM im_transaction_detail dt
              JOIN im_transaction t ON t.id = dt.header_id
              JOIN sa_module_document md ON md.id = t.doc_id
              LEFT JOIN ap_vendor v ON v.id = t.vendor_id
              LEFT JOIN im_item ii ON ii.id = dt.item_id
              LEFT JOIN im_item_category cat ON cat.id = ii.category_id
              LEFT JOIN im_uom bu ON bu.id = ii.base_uom_id
              LEFT JOIN im_uom uu ON uu.id = COALESCE(dt.uom_id, ii.base_uom_id)
              LEFT JOIN po_return_reason rr ON rr.id = dt.reject_reason_id
              LEFT JOIN po_transaction po ON po.id = t.ref_po_id
             WHERE ${where.join('\n               AND ')}
             ORDER BY t.doc_date, t.doc_no, dt.line_no
             LIMIT $${params.length}`, params);
        const truncated = r.rows.length > LIMIT;
        return { truncated, rows: truncated ? r.rows.slice(0, LIMIT) : r.rows };
};

const fetchReport = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    try {
        const { truncated, rows } = await queryLines(req.dbPool, q);
        res.json({ truncated, limit: LIMIT, rows });
    } catch (err) {
        console.error('receiving_inspection:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchReport, queryLines, LIMIT };
