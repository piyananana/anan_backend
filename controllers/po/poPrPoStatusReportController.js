// controllers/po/poPrPoStatusReportController.js — ติดตามใบขอซื้อ(PR) → ใบสั่งซื้อ(PO) → รับสินค้า ระดับบรรทัด — อ่านอย่างเดียว
//
// ปรับใหม่ 2026-12-04 (project_po_redesign ข้อ 8): เดิมจับคู่ระดับหัวเอกสาร (เห็นบรรทัดทั้งใบ ไม่รู้ว่าบรรทัดไหนสั่ง/รับไปเท่าไร)
//   ตอนนี้หนึ่งแถวต่อบรรทัดใบขอซื้อ: ขอ → สั่งแล้ว (บรรทัด PO ที่อ้างอิง ref_pr_detail_id ไม่นับ Void/Deleted) → รับแล้ว
//   (ใบรับ Posted/Received ที่อ้างอิงบรรทัด PO นั้น) แปลงเป็นหน่วยของบรรทัดใบขอซื้อผ่านหน่วยหลัก
//   + ความคืบหน้า (not_ordered / partial_order / waiting / partial_receipt / received / closed)
//   + อายุของบรรทัดที่อนุมัติแล้วยังไม่ออก PO (นับจากวันอนุมัติ ถึง ณ วันที่) + รอบเวลา PR→PO (วันอนุมัติ → วันที่ PO แรก)
//   + ผู้ขอ/ผู้อนุมัติเป็นชื่อ (ไม่ใช่รหัสผู้ใช้)
//   include_po=1: บรรทัดใบสั่งซื้อที่ไม่มีใบขอซื้ออ้างอิง (ตามช่วงวันที่ PO) แสดงต่อท้ายเป็นกลุ่มแยก
// query: as_of, pr_date_from/to, pr_statuses (CSV), progress (CSV), requested_by (CSV user id), item_code_from/to,
//        category_ids, warehouse_ids, include_po, po_date_from/to
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { today, ymd } = require('../../utils/dateUtil');
const { ensureDocApprovalSchema } = require('../../utils/docApproval');
const { imItemFilters, ints, strs } = require('../../utils/imReportFilter');

const USER_NAME = (u) => `COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ${u}.first_name, ${u}.last_name)), ''), ${u}.user_name)`;

// จำนวนหน่วยหลักที่รับแล้วของบรรทัด PO (บรรทัด IM เก็บหน่วยหลัก)
const RECEIVED_BASE = (pod) => `COALESCE((
    SELECT SUM(ABS(imd.qty)) FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
     WHERE imd.ref_po_detail_id = ${pod}.id AND imt.status IN ('Posted', 'Received') AND imt.doc_date <= $1::date), 0)`;

const progressOf = (r, ordered, received, requested) => {
    if (['Closed', 'Void', 'Deleted'].includes(r.status) && ordered < requested - 1e-6) return 'closed';
    if (ordered <= 1e-6) return 'not_ordered';
    if (received >= ordered - 1e-6 && ordered >= requested - 1e-6) return 'received';
    if (received > 1e-6) return 'partial_receipt';
    if (ordered < requested - 1e-6) return 'partial_order';
    return 'waiting';
};

const fetchReport = async (req, res) => {
    await ensureDocApprovalSchema(req.dbPool);
    const q = req.query;
    const asOf = q.as_of || today();
    const progress = strs(q.progress);

    const client = await req.dbPool.connect();
    try {
        const params = [asOf];
        const where = [`pr.doc_date <= $1::date`, `pr.status NOT IN ('Deleted')`];
        if (q.pr_date_from) { params.push(q.pr_date_from); where.push(`pr.doc_date >= $${params.length}::date`); }
        if (q.pr_date_to) { params.push(q.pr_date_to); where.push(`pr.doc_date <= $${params.length}::date`); }
        const st = strs(q.pr_statuses);
        if (st.length) { params.push(st); where.push(`pr.status = ANY($${params.length}::text[])`); }
        const rb = ints(q.requested_by);
        if (rb.length) { params.push(rb); where.push(`pr.requested_by = ANY($${params.length}::int[])`); }
        const wh = ints(q.warehouse_ids);
        if (wh.length) { params.push(wh); where.push(`pr.warehouse_id = ANY($${params.length}::int[])`); }
        where.push(...imItemFilters(q, params, 'ii'));

        const prRes = await client.query(`
            SELECT pr.id AS pr_id, pr.doc_no AS pr_doc_no, pr.doc_date AS pr_doc_date, pr.status,
                   pr.requested_by, ${USER_NAME('ru')} AS requested_by_name,
                   pr.warehouse_id, w.warehouse_code,
                   (SELECT string_agg(${USER_NAME('au')}, ', ' ORDER BY a.sequence_no)
                      FROM doc_approval a LEFT JOIN sa_user au ON au.id = a.approver_user_id
                     WHERE a.doc_kind = 'PR' AND a.record_id = pr.id AND a.status = 'Approved') AS approver_names,
                   (SELECT MAX(a.approved_at)::date FROM doc_approval a
                     WHERE a.doc_kind = 'PR' AND a.record_id = pr.id AND a.status = 'Approved') AS approved_date,
                   prd.id AS pr_detail_id, prd.line_no, prd.item_id, prd.item_code, prd.item_name, ii.item_name_en,
                   u.uom_code, u.uom_name_th, u.uom_name_en, prd.qty_requested, COALESCE(prd.conversion_factor, 1) AS pr_factor, prd.needed_by_date,
                   lk.ordered_base, lk.received_base, lk.po_docs, lk.first_po_date
              FROM pr_transaction_detail prd
              JOIN pr_transaction pr ON pr.id = prd.header_id
              LEFT JOIN im_item ii ON ii.id = prd.item_id
              LEFT JOIN im_uom u ON u.id = COALESCE(prd.uom_id, ii.base_uom_id)
              LEFT JOIN sa_user ru ON ru.id = pr.requested_by
              LEFT JOIN im_warehouse w ON w.id = pr.warehouse_id
              LEFT JOIN LATERAL (
                  SELECT COALESCE(SUM(pod.qty_ordered * pod.conversion_factor), 0) AS ordered_base,
                         COALESCE(SUM(${RECEIVED_BASE('pod')}), 0) AS received_base,
                         string_agg(DISTINCT po.doc_no, ', ') AS po_docs,
                         MIN(po.doc_date) AS first_po_date
                    FROM po_transaction_detail pod JOIN po_transaction po ON po.id = pod.header_id
                   WHERE pod.ref_pr_detail_id = prd.id AND po.status NOT IN ('Void', 'Deleted') AND po.doc_date <= $1::date
              ) lk ON TRUE
             WHERE ${where.join(' AND ')}
             ORDER BY pr.doc_date DESC, pr.id DESC, prd.line_no
        `, params);

        const ymdOf = ymd;
        const dayNo = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
        const days = (d) => { const s = ymd(d); return s ? dayNo(ymd(asOf)) - dayNo(s) : null; };

        const rows = [];
        for (const r of prRes.rows) {
            const f = Number(r.pr_factor) || 1;
            const requested = Number(r.qty_requested) || 0;
            const ordered = (Number(r.ordered_base) || 0) / f;
            const received = (Number(r.received_base) || 0) / f;
            const p = progressOf(r, ordered, received, requested);
            if (progress.length && !progress.includes(p)) continue;
            const approved = ymdOf(r.approved_date);
            const firstPo = ymdOf(r.first_po_date);
            const isApproved = ['Approved', 'PartiallyConverted'].includes(r.status);
            rows.push({
                kind: 'PR', pr_id: r.pr_id, pr_doc_no: r.pr_doc_no, pr_doc_date: ymdOf(r.pr_doc_date), status: r.status,
                requested_by_name: r.requested_by_name, approver_names: r.approver_names, approved_date: approved,
                warehouse_code: r.warehouse_code,
                line_no: r.line_no, item_id: r.item_id, item_code: r.item_code, item_name: r.item_name, item_name_en: r.item_name_en,
                uom_code: r.uom_code, uom_name_th: r.uom_name_th, uom_name_en: r.uom_name_en, qty_requested: requested, qty_ordered: ordered, qty_received: received,
                po_docs: r.po_docs, first_po_date: firstPo, needed_by_date: ymdOf(r.needed_by_date),
                progress: p,
                // อายุของบรรทัดอนุมัติแล้วยังไม่ออก PO ครบ (วันอนุมัติ → ณ วันที่)
                waiting_days: isApproved && ordered < requested - 1e-6 ? days(approved || r.pr_doc_date) : null,
                // รอบเวลา PR → PO (วันอนุมัติ → วันที่ PO แรก)
                cycle_days: firstPo && approved ? Math.max(dayNo(firstPo) - dayNo(approved), 0) : null,
                overdue_need: !!(r.needed_by_date && received < requested - 1e-6 && days(r.needed_by_date) > 0),
            });
        }

        // บรรทัดใบสั่งซื้อที่ไม่มีใบขอซื้ออ้างอิง
        if (q.include_po === '1' || q.include_po === 'true') {
            const pp = [asOf];
            const pw = [`po.doc_date <= $1::date`, `po.status NOT IN ('Void', 'Deleted')`, `pod.ref_pr_detail_id IS NULL`];
            if (q.po_date_from || q.pr_date_from) { pp.push(q.po_date_from || q.pr_date_from); pw.push(`po.doc_date >= $${pp.length}::date`); }
            if (q.po_date_to || q.pr_date_to) { pp.push(q.po_date_to || q.pr_date_to); pw.push(`po.doc_date <= $${pp.length}::date`); }
            if (wh.length) { pp.push(wh); pw.push(`po.warehouse_id = ANY($${pp.length}::int[])`); }
            pw.push(...imItemFilters(q, pp, 'ii'));
            const poRes = await client.query(`
                SELECT po.id AS po_id, po.doc_no, po.doc_date, po.status, ${USER_NAME('cu')} AS created_by_name,
                       w.warehouse_code, COALESCE(v.vendor_code, po.vendor_code) AS vendor_code,
                       pod.line_no, pod.item_id, pod.item_code, pod.item_name, ii.item_name_en, u.uom_code, u.uom_name_th, u.uom_name_en,
                       pod.qty_ordered, pod.conversion_factor, ${RECEIVED_BASE('pod')} AS received_base
                  FROM po_transaction_detail pod
                  JOIN po_transaction po ON po.id = pod.header_id
                  LEFT JOIN im_item ii ON ii.id = pod.item_id
                  LEFT JOIN im_uom u ON u.id = COALESCE(pod.uom_id, ii.base_uom_id)
                  LEFT JOIN im_warehouse w ON w.id = po.warehouse_id
                  LEFT JOIN ap_vendor v ON v.id = po.vendor_id
                  LEFT JOIN sa_user cu ON cu.user_name = po.created_by
                 WHERE ${pw.join(' AND ')}
                 ORDER BY po.doc_date DESC, po.id DESC, pod.line_no
            `, pp);
            for (const r of poRes.rows) {
                const ordered = Number(r.qty_ordered) || 0;
                const received = (Number(r.received_base) || 0) / (Number(r.conversion_factor) || 1);
                const p = progressOf(r, ordered, received, ordered);
                if (progress.length && !progress.includes(p)) continue;
                rows.push({
                    kind: 'PO', po_id: r.po_id, pr_doc_no: null, po_docs: r.doc_no, first_po_date: ymdOf(r.doc_date), status: r.status,
                    requested_by_name: r.created_by_name, vendor_code: r.vendor_code, warehouse_code: r.warehouse_code,
                    line_no: r.line_no, item_id: r.item_id, item_code: r.item_code, item_name: r.item_name, item_name_en: r.item_name_en,
                    uom_code: r.uom_code, uom_name_th: r.uom_name_th, uom_name_en: r.uom_name_en, qty_requested: null, qty_ordered: ordered, qty_received: received,
                    progress: p, waiting_days: null, cycle_days: null, overdue_need: false,
                });
            }
        }

        res.status(200).json(rows);
    } catch (error) {
        console.error('Error fetching PR/PO status report:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

module.exports = { fetchReport };
