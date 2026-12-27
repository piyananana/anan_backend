// controllers/po/poPurchaseProcessController.js — รายงานวิเคราะห์การจัดซื้อ ระยะ 2 ด้านกระบวนการและการเงิน (user 2026-12-21)
// อ่านอย่างเดียว ทุก endpoint ใช้ตัวกรองผู้ขายมาตรฐาน AP
//   GET /po/cycle_time     ระยะเวลาในกระบวนการจัดซื้อ: ใบสั่งซื้อในช่วงวันที่ + ใบขอซื้อต้นทาง + การอนุมัติ + รับของครั้งแรก
//   GET /po/payment_terms  การจ่ายเงินเทียบเครดิตเทอม: ใบตั้งหนี้/เพิ่มหนี้ AP ในช่วงวันที่ + วันครบกำหนด + วันที่จ่ายครบ
//   GET /po/commitments    ภาระผูกพันจาก PO ค้างรับ ณ วันนี้: มูลค่าค้างรับ + วันที่คาดว่าต้องจ่าย
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { ensurePoPriceColumns, netUnitPriceSql } = require('../../utils/vatCalc');
const { apReportFilters } = require('../../utils/apReportFilter');
const { imItemFilters, ints } = require('../../utils/imReportFilter');

const LIMIT = 20000;
const bad = (res, msg) => res.status(400).json({ message: msg });
const vendorConds = (q, params, t) => {
    const out = [];
    const vids = ints(q.vendor_ids);
    if (vids.length) { params.push(vids); out.push(`${t}.vendor_id = ANY($${params.length}::int[])`); }
    out.push(...apReportFilters(q, params, { t, v: 'v', code: `COALESCE(v.vendor_code, ${t}.vendor_code)`, currency: `${t}.currency_code`, branch: `${t}.branch_id` }));
    return out;
};
const send = (res, rows, extra = {}) => {
    const truncated = rows.length > LIMIT;
    res.json({ as_of: today(), truncated, limit: LIMIT, ...extra, rows: truncated ? rows.slice(0, LIMIT) : rows });
};

// ── ระยะเวลาในกระบวนการ ──
// ใบสั่งซื้อที่ไม่ใช่ร่าง/ลบ ในช่วงวันที่ PO · ใบขอซื้อต้นทาง = ref_pr_id หรือใบขอซื้อของบรรทัดแรกที่อ้าง PR
// อนุมัติใบขอซื้อ = approved_at ล่าสุดใน doc_approval (doc_kind 'PR') · ระยะเวลาอนุมัติเป็นวัน (ทศนิยม = ชั่วโมง)
const fetchCycleTime = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return bad(res, 'ต้องระบุช่วงวันที่');
    try {
        const params = [q.date_from, q.date_to];
        const where = [`po.status NOT IN ('Draft', 'Deleted')`, `po.doc_date BETWEEN $1::date AND $2::date`, ...vendorConds(q, params, 'po')];
        const wh = ints(q.warehouse_ids);
        if (wh.length) { params.push(wh); where.push(`po.warehouse_id = ANY($${params.length}::int[])`); }
        params.push(LIMIT + 1);
        const r = await req.dbPool.query(`
            SELECT po.id AS po_id, po.doc_no AS po_doc_no, to_char(po.doc_date, 'YYYY-MM-DD') AS po_date, po.status AS po_status,
                   po.vendor_id, COALESCE(v.vendor_code, po.vendor_code) AS vendor_code,
                   COALESCE(v.vendor_name_th, po.vendor_name_th) AS vendor_name_th, v.vendor_name_en,
                   po.created_by AS po_created_by, po.approved_by AS po_approved_by, po.branch_id,
                   COALESCE(po.total_amount_lc, po.total_value_lc) AS po_value,
                   ROUND((EXTRACT(EPOCH FROM (po.approved_at - po.submitted_at)) / 86400)::numeric, 2) AS po_approve_days,
                   ROUND((EXTRACT(EPOCH FROM (po.approved_at - po.created_at)) / 86400)::numeric, 2) AS po_create_to_approve_days,
                   pr.id AS pr_id, pr.doc_no AS pr_doc_no, to_char(pr.doc_date, 'YYYY-MM-DD') AS pr_date, pr.requested_by,
                   ROUND((EXTRACT(EPOCH FROM (pra.approved_at - pr.submitted_at)) / 86400)::numeric, 2) AS pr_approve_days,
                   (po.doc_date - pr.doc_date) AS pr_to_po_days,
                   to_char(g.first_date, 'YYYY-MM-DD') AS first_receipt, (g.first_date - po.doc_date) AS po_to_receipt_days,
                   (g.first_date - pr.doc_date) AS pr_to_receipt_days
              FROM po_transaction po
              LEFT JOIN ap_vendor v ON v.id = po.vendor_id
              LEFT JOIN pr_transaction pr ON pr.id = COALESCE(po.ref_pr_id,
                   (SELECT prd.header_id FROM po_transaction_detail pod JOIN pr_transaction_detail prd ON prd.id = pod.ref_pr_detail_id
                     WHERE pod.header_id = po.id ORDER BY pod.line_no LIMIT 1))
              LEFT JOIN LATERAL (SELECT MAX(da.approved_at) AS approved_at FROM doc_approval da
                                  WHERE da.doc_kind = 'PR' AND da.record_id = pr.id AND da.status = 'Approved') pra ON true
              LEFT JOIN LATERAL (SELECT MIN(imt.doc_date) AS first_date
                                   FROM po_transaction_detail pod JOIN im_transaction_detail imd ON imd.ref_po_detail_id = pod.id
                                   JOIN im_transaction imt ON imt.id = imd.header_id
                                  WHERE pod.header_id = po.id AND imt.status IN ('Posted', 'Received')) g ON true
             WHERE ${where.join('\n               AND ')}
             ORDER BY po.doc_date, po.doc_no
             LIMIT $${params.length}`, params);
        send(res, r.rows);
    } catch (err) {
        console.error('cycle_time:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// ── การจ่ายเงินเทียบเครดิตเทอม ──
// ใบตั้งหนี้ ('10') / เพิ่มหนี้ ('35','50') AP ที่ Posted ในช่วงวันที่เอกสาร · จ่ายครบ = ยอดคงเหลือ 0 → วันที่ตัดชำระล่าสุด
// from_cash = ใบตั้งหนี้ที่สร้างจากซื้อเงินสด IM '14' (จ่ายทันที — หน้าจอเลือกไม่นับได้)
const fetchPaymentTerms = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return bad(res, 'ต้องระบุช่วงวันที่');
    try {
        const params = [q.date_from, q.date_to, today()];
        const where = [`t.status = 'Posted'`, `s.sys_doc_type IN ('10', '35', '50')`, `t.doc_date BETWEEN $1::date AND $2::date`, ...vendorConds(q, params, 't')];
        params.push(LIMIT + 1);
        const r = await req.dbPool.query(`
            SELECT t.id, t.doc_no, s.sys_doc_type, s.doc_code, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date,
                   to_char(t.due_date, 'YYYY-MM-DD') AS due_date, (t.due_date - t.doc_date) AS term_days,
                   t.vendor_id, COALESCE(v.vendor_code, t.vendor_code) AS vendor_code,
                   COALESCE(v.vendor_name_th, t.vendor_name_th) AS vendor_name_th, v.vendor_name_en,
                   v.vendor_group_id, t.currency_code, t.total_amount_lc AS amount, COALESCE(t.balance_amount_lc, 0) AS balance,
                   to_char(p.last_date, 'YYYY-MM-DD') AS last_paid, to_char(p.first_date, 'YYYY-MM-DD') AS first_paid,
                   CASE WHEN COALESCE(t.balance_amount_lc, 0) <= 0.005 THEN (p.last_date - t.doc_date) END AS days_to_pay,
                   CASE WHEN COALESCE(t.balance_amount_lc, 0) <= 0.005 THEN (p.last_date - t.due_date) END AS days_vs_due,
                   CASE WHEN COALESCE(t.balance_amount_lc, 0) > 0.005 THEN ($3::date - t.due_date) END AS overdue_days,
                   EXISTS (SELECT 1 FROM im_transaction i JOIN sa_module_document ims ON ims.id = i.doc_id
                            WHERE i.linked_ap_transaction_id = t.id AND ims.sys_doc_type = '14') AS from_cash
              FROM ap_transaction t
              JOIN sa_module_document s ON s.id = t.doc_id
              LEFT JOIN ap_vendor v ON v.id = t.vendor_id
              LEFT JOIN LATERAL (SELECT MIN(a.applied_date) AS first_date, MAX(a.applied_date) AS last_date
                                   FROM ap_transaction_apply a WHERE a.applied_to_id = t.id) p ON true
             WHERE ${where.join('\n               AND ')}
             ORDER BY t.doc_date, t.doc_no
             LIMIT $${params.length}`, params);
        send(res, r.rows);
    } catch (err) {
        console.error('payment_terms:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// ── ภาระผูกพันจาก PO ค้างรับ ──
// บรรทัด PO ที่อนุมัติแล้วและยังรับไม่ครบ ณ วันนี้ (สูตรเดียวกับรายงานจัดซื้อสินค้าค้างรับ) · มูลค่าค้างรับรวม VAT ตามราคาสุทธิ PO
// วันที่คาดว่าต้องจ่าย = วันครบกำหนดของ PO (วันที่ PO + เครดิตเทอม) ถ้าไม่มี = วันที่ PO + เครดิตเทอมของผู้ขาย
const fetchCommitments = async (req, res) => {
    const q = req.query;
    try {
        await ensurePoPriceColumns(req.dbPool);
        const params = [today()];
        const where = [`po.status IN ('Approved', 'PartiallyReceived')`, ...vendorConds(q, params, 'po')];
        const wh = ints(q.warehouse_ids);
        if (wh.length) { params.push(wh); where.push(`po.warehouse_id = ANY($${params.length}::int[])`); }
        where.push(...imItemFilters(q, params, 'ii'));
        params.push(LIMIT + 1);
        const r = await req.dbPool.query(`
            SELECT * FROM (
              SELECT po.id AS po_id, po.doc_no AS po_doc_no, to_char(po.doc_date, 'YYYY-MM-DD') AS po_date, po.status AS po_status,
                     po.vendor_id, COALESCE(v.vendor_code, po.vendor_code) AS vendor_code,
                     COALESCE(v.vendor_name_th, po.vendor_name_th) AS vendor_name_th, v.vendor_name_en,
                     po.currency_code, po.exchange_rate, pod.id AS po_detail_id, pod.line_no,
                     COALESCE(ii.item_code, pod.item_code) AS item_code, COALESCE(ii.item_name_th, pod.item_name) AS item_name, ii.item_name_en,
                     pod.qty_ordered,
                     COALESCE((SELECT SUM(CASE WHEN imd.uom_qty IS NOT NULL AND imd.uom_id IS NOT DISTINCT FROM pod.uom_id THEN ABS(imd.uom_qty)
                                               ELSE ABS(imd.qty) / NULLIF(pod.conversion_factor, 0) END)
                                 FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
                                WHERE imd.ref_po_detail_id = pod.id AND imt.status IN ('Posted', 'Received')), 0) AS qty_received,
                     ${netUnitPriceSql('pod.unit_price_fc', 'pod', 'po')} AS unit_price_fc,
                     CASE WHEN COALESCE(pod.vat_type, 'NOVAT') = 'NOVAT' THEN 0 ELSE COALESCE(pod.vat_rate, 0) END AS vat_rate,
                     to_char(COALESCE(po.due_date,
                             po.doc_date + make_interval(months => COALESCE(po.credit_term_months, v.credit_term_months, 0),
                                                         days => COALESCE(po.credit_term_days, v.credit_term_days, 0))), 'YYYY-MM-DD') AS pay_date,
                     ($1::date - po.doc_date) AS age_days
                FROM po_transaction_detail pod
                JOIN po_transaction po ON po.id = pod.header_id
                LEFT JOIN im_item ii ON ii.id = pod.item_id
                LEFT JOIN ap_vendor v ON v.id = po.vendor_id
               WHERE ${where.join('\n                 AND ')}) x
             WHERE x.qty_ordered - x.qty_received > 0.0000001
             ORDER BY x.pay_date, x.po_doc_no, x.line_no
             LIMIT $${params.length}`, params);
        const rows = r.rows.map((x) => {
            const out = Number(x.qty_ordered) - Number(x.qty_received);
            const fc = Math.round(out * Number(x.unit_price_fc) * 100) / 100;
            const lc = Math.round(fc * (Number(x.exchange_rate) || 1) * 100) / 100;
            const vat = Math.round(lc * Number(x.vat_rate) / 100 * 100) / 100;
            return { ...x, qty_outstanding: out, value_fc: fc, value_lc: lc, vat_lc: vat, total_lc: Math.round((lc + vat) * 100) / 100 };
        });
        send(res, rows);
    } catch (err) {
        console.error('commitments:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchCycleTime, fetchPaymentTerms, fetchCommitments };
