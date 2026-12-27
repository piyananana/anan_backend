// controllers/so/soQuoteSoStatusReportController.js — ติดตามใบเสนอราคา → ใบสั่งขาย → ส่งของ ระดับบรรทัด — อ่านอย่างเดียว
//
// ปรับใหม่ 2026-12-04 (project_so_redesign ข้อ 4-6, มิเรอร์ poPrPoStatusReportController):
//   หนึ่งแถวต่อบรรทัดใบเสนอราคา: เสนอ → สั่งแล้ว (บรรทัด SO ที่อ้างอิง ref_quote_detail_id ไม่นับ Void/Deleted) → ส่งแล้ว
//   (เอกสาร IM Posted/Delivered ที่อ้างอิงบรรทัด SO นั้น) แปลงเป็นหน่วยของบรรทัดใบเสนอราคาผ่านหน่วยหลัก
//   + ความคืบหน้า (not_ordered / expired / partial_order / waiting / partial_delivery / delivered / closed)
//     expired = เลยวันใช้ได้ถึง (valid_until_date < ณ วันที่) และยังสั่งไม่ครบ ขณะใบยังเปิดอยู่
//   + มูลค่าเสนอ/มูลค่าที่ออกใบสั่งขาย (สกุลเงินหลัก) สำหรับอัตราปิดการขาย + รอบเวลาใบเสนอราคา → ใบสั่งขายแรก
//   + ผู้จัดทำ/ผู้อนุมัติ/พนักงานขายเป็นชื่อ
//   include_so=1: บรรทัดใบสั่งขายที่ไม่มีใบเสนอราคาอ้างอิง (ตามช่วงวันที่) แสดงต่อท้าย
//   + เหตุผลที่ไม่ได้งาน (so_lost_reason ของใบที่ปิดโดยยังสั่งไม่ครบ) · lost_reason_ids กรองเฉพาะใบที่มีเหตุผลนั้น
//     (user 2026-12-20 รายงานวิเคราะห์การขาย ระยะ 3)
// query: as_of, quote_date_from/to, quote_statuses (CSV), progress (CSV), salesperson_id, customer_code_from/to,
//        customer_group_id, branch_ids, item_code_from/to, category_ids, warehouse_ids, include_so, lost_reason_ids (CSV)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureSalespersonTable } = require('../../utils/docSalesperson');

const { today, ymd } = require('../../utils/dateUtil');
const { ensureDocApprovalSchema } = require('../../utils/docApproval');
const { arReportFilters } = require('../../utils/arReportFilter');
const { imItemFilters, ints, strs } = require('../../utils/imReportFilter');
const { ensureLostReasonSchema } = require('../../utils/lostReason');

const USER_NAME = (u) => `COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ${u}.first_name, ${u}.last_name)), ''), ${u}.user_name)`;
const DELIVERED_BASE = (sod) => `COALESCE((
    SELECT SUM(ABS(imd.qty)) FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
     WHERE imd.ref_so_detail_id = ${sod}.id AND imt.status IN ('Posted', 'Delivered') AND imt.doc_date <= $1::date), 0)`;
const SP_NAMES = (table, alias) => `(SELECT string_agg(sp.salesperson_code || ' ' || COALESCE(sp.salesperson_name_thai, ''), ', ' ORDER BY xs.is_primary DESC, xs.line_no)
       FROM ${table} xs JOIN cd_salesperson sp ON sp.id = xs.salesperson_id WHERE xs.header_id = ${alias}.id)`;

const EPS = 1e-6;
const progressOf = (status, ordered, delivered, quoted, expired) => {
    if (['Closed', 'Void', 'Deleted'].includes(status) && ordered < quoted - EPS) return 'closed';
    if (ordered <= EPS) return expired ? 'expired' : 'not_ordered';
    if (delivered >= ordered - EPS && ordered >= quoted - EPS) return 'delivered';
    if (delivered > EPS) return 'partial_delivery';
    if (ordered < quoted - EPS) return expired ? 'expired' : 'partial_order';
    return 'waiting';
};

const fetchReport = async (req, res) => {
    await ensureDocApprovalSchema(req.dbPool);
    const q = req.query;
    const asOf = q.as_of || today();
    const progress = strs(q.progress);
    const { salesperson_id: spId, ...qNoSp } = q;
    const dayNo = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
    const asOfNo = dayNo(ymd(asOf));

    const client = await req.dbPool.connect();
    try {
        await require('./soQuoteTransactionController').ensureQuoteTransactionTable(client);
        await ensureSalespersonTable(client, 'quote_transaction_salesperson', 'quote_transaction', 'header_id');
        await ensureSalespersonTable(client, 'so_transaction_salesperson', 'so_transaction', 'header_id');
        await ensureLostReasonSchema(client);
        const params = [asOf];
        const where = [`qt.doc_date <= $1::date`, `qt.status NOT IN ('Deleted')`];
        if (q.quote_date_from) { params.push(q.quote_date_from); where.push(`qt.doc_date >= $${params.length}::date`); }
        if (q.quote_date_to) { params.push(q.quote_date_to); where.push(`qt.doc_date <= $${params.length}::date`); }
        const st = strs(q.quote_statuses);
        if (st.length) { params.push(st); where.push(`qt.status = ANY($${params.length}::text[])`); }
        where.push(...arReportFilters(qNoSp, params, { t: 'qt', c: 'c', code: 'qt.customer_code', currency: 'qt.currency_code', branch: 'qt.branch_id' }));
        if (spId) { params.push(parseInt(spId, 10)); where.push(`EXISTS (SELECT 1 FROM quote_transaction_salesperson xs WHERE xs.header_id = qt.id AND xs.salesperson_id = $${params.length})`); }
        const wh = ints(q.warehouse_ids);
        if (wh.length) { params.push(wh); where.push(`qt.warehouse_id = ANY($${params.length}::int[])`); }
        where.push(...imItemFilters(q, params, 'ii'));
        const lr = ints(q.lost_reason_ids);
        if (lr.length) { params.push(lr); where.push(`qt.lost_reason_id = ANY($${params.length}::int[])`); }

        const qRes = await client.query(`
            SELECT qt.id AS quote_id, qt.doc_no AS quote_doc_no, qt.doc_date AS quote_doc_date, qt.status, qt.valid_until_date,
                   ${USER_NAME('pu')} AS prepared_by_name,
                   COALESCE(c.customer_code, qt.customer_code) AS customer_code,
                   COALESCE(c.customer_name_th, qt.customer_name_th) AS customer_name_th, c.customer_name_en,
                   ${SP_NAMES('quote_transaction_salesperson', 'qt')} AS salesperson_names,
                   (SELECT string_agg(${USER_NAME('au')}, ', ' ORDER BY a.sequence_no)
                      FROM doc_approval a LEFT JOIN sa_user au ON au.id = a.approver_user_id
                     WHERE a.doc_kind = 'QUOTE' AND a.record_id = qt.id AND a.status = 'Approved') AS approver_names,
                   (SELECT MAX(a.approved_at)::date FROM doc_approval a
                     WHERE a.doc_kind = 'QUOTE' AND a.record_id = qt.id AND a.status = 'Approved') AS approved_date,
                   qt.lost_reason_id, lr.reason_code AS lost_reason_code, lr.reason_name_thai AS lost_reason_name_th,
                   lr.reason_name_eng AS lost_reason_name_en, lr.category AS lost_reason_category,
                   qd.id AS quote_detail_id, qd.line_no, qd.item_id, qd.item_code, qd.item_name, ii.item_name_en,
                   u.uom_code, u.uom_name_th, u.uom_name_en, qd.qty_quoted, COALESCE(qd.conversion_factor, 1) AS q_factor,
                   COALESCE(qd.total_value_lc, 0) AS quote_value_lc,
                   lk.ordered_base, lk.delivered_base, lk.ordered_value_lc, lk.so_docs, lk.first_so_date
              FROM quote_transaction_detail qd
              JOIN quote_transaction qt ON qt.id = qd.header_id
              LEFT JOIN ar_customer c ON c.id = qt.customer_id
              LEFT JOIN im_item ii ON ii.id = qd.item_id
              LEFT JOIN im_uom u ON u.id = COALESCE(qd.uom_id, ii.base_uom_id)
              LEFT JOIN sa_user pu ON pu.id = qt.prepared_by
              LEFT JOIN so_lost_reason lr ON lr.id = qt.lost_reason_id
              LEFT JOIN LATERAL (
                  SELECT COALESCE(SUM(sod.qty_ordered * sod.conversion_factor), 0) AS ordered_base,
                         COALESCE(SUM(${DELIVERED_BASE('sod')}), 0) AS delivered_base,
                         COALESCE(SUM(sod.total_value_lc), 0) AS ordered_value_lc,
                         string_agg(DISTINCT so.doc_no, ', ') AS so_docs,
                         MIN(so.doc_date) AS first_so_date
                    FROM so_transaction_detail sod JOIN so_transaction so ON so.id = sod.header_id
                   WHERE sod.ref_quote_detail_id = qd.id AND so.status NOT IN ('Void', 'Deleted') AND so.doc_date <= $1::date
              ) lk ON TRUE
             WHERE ${where.join(' AND ')}
             ORDER BY qt.doc_date DESC, qt.id DESC, qd.line_no
        `, params);

        const rows = [];
        for (const r of qRes.rows) {
            const f = Number(r.q_factor) || 1;
            const quoted = Number(r.qty_quoted) || 0;
            const ordered = (Number(r.ordered_base) || 0) / f;
            const delivered = (Number(r.delivered_base) || 0) / f;
            const valid = ymd(r.valid_until_date);
            const open = ['Approved', 'PartiallyConverted'].includes(r.status);
            const expired = open && !!valid && dayNo(valid) < asOfNo;
            const p = progressOf(r.status, ordered, delivered, quoted, expired);
            if (progress.length && !progress.includes(p)) continue;
            const approved = ymd(r.approved_date);
            const firstSo = ymd(r.first_so_date);
            const start = approved || ymd(r.quote_doc_date);
            rows.push({
                kind: 'QUOTE', quote_id: r.quote_id, quote_doc_no: r.quote_doc_no, quote_doc_date: ymd(r.quote_doc_date), status: r.status,
                valid_until_date: valid, expired,
                expires_in_days: open && valid && !expired && ordered < quoted - EPS ? dayNo(valid) - asOfNo : null,
                prepared_by_name: r.prepared_by_name, approver_names: r.approver_names, approved_date: approved,
                salesperson_names: r.salesperson_names,
                customer_code: r.customer_code, customer_name_th: r.customer_name_th, customer_name_en: r.customer_name_en,
                line_no: r.line_no, item_id: r.item_id, item_code: r.item_code, item_name: r.item_name, item_name_en: r.item_name_en,
                uom_code: r.uom_code, uom_name_th: r.uom_name_th, uom_name_en: r.uom_name_en, qty_quoted: quoted, qty_ordered: ordered, qty_delivered: delivered,
                quote_value_lc: Number(r.quote_value_lc) || 0, ordered_value_lc: Number(r.ordered_value_lc) || 0,
                so_docs: r.so_docs, first_so_date: firstSo, progress: p,
                lost_reason_id: r.lost_reason_id, lost_reason_code: r.lost_reason_code, lost_reason_name_th: r.lost_reason_name_th,
                lost_reason_name_en: r.lost_reason_name_en, lost_reason_category: r.lost_reason_category,
                cycle_days: firstSo && start ? Math.max(dayNo(firstSo) - dayNo(start), 0) : null,
            });
        }

        // บรรทัดใบสั่งขายที่ไม่มีใบเสนอราคาอ้างอิง
        if ((q.include_so === '1' || q.include_so === 'true') && !lr.length) { // กรองเหตุผลไม่ได้งาน = ใบเสนอราคาเท่านั้น
            const pp = [asOf];
            const pw = [`so.doc_date <= $1::date`, `so.status NOT IN ('Void', 'Deleted')`, `sod.ref_quote_detail_id IS NULL`];
            const from = q.so_date_from || q.quote_date_from, to = q.so_date_to || q.quote_date_to;
            if (from) { pp.push(from); pw.push(`so.doc_date >= $${pp.length}::date`); }
            if (to) { pp.push(to); pw.push(`so.doc_date <= $${pp.length}::date`); }
            pw.push(...arReportFilters(qNoSp, pp, { t: 'so', c: 'c', code: 'so.customer_code', currency: 'so.currency_code', branch: 'so.branch_id' }));
            if (spId) { pp.push(parseInt(spId, 10)); pw.push(`EXISTS (SELECT 1 FROM so_transaction_salesperson xs WHERE xs.header_id = so.id AND xs.salesperson_id = $${pp.length})`); }
            if (wh.length) { pp.push(wh); pw.push(`so.warehouse_id = ANY($${pp.length}::int[])`); }
            pw.push(...imItemFilters(q, pp, 'ii'));
            const soRes = await client.query(`
                SELECT so.id AS so_id, so.doc_no, so.doc_date, so.status,
                       COALESCE(c.customer_code, so.customer_code) AS customer_code,
                       COALESCE(c.customer_name_th, so.customer_name_th) AS customer_name_th, c.customer_name_en,
                       ${SP_NAMES('so_transaction_salesperson', 'so')} AS salesperson_names,
                       sod.line_no, sod.item_id, sod.item_code, sod.item_name, ii.item_name_en, u.uom_code, u.uom_name_th, u.uom_name_en,
                       sod.qty_ordered, sod.conversion_factor, sod.total_value_lc, ${DELIVERED_BASE('sod')} AS delivered_base
                  FROM so_transaction_detail sod
                  JOIN so_transaction so ON so.id = sod.header_id
                  LEFT JOIN ar_customer c ON c.id = so.customer_id
                  LEFT JOIN im_item ii ON ii.id = sod.item_id
                  LEFT JOIN im_uom u ON u.id = COALESCE(sod.uom_id, ii.base_uom_id)
                 WHERE ${pw.join(' AND ')}
                 ORDER BY so.doc_date DESC, so.id DESC, sod.line_no
            `, pp);
            for (const r of soRes.rows) {
                const ordered = Number(r.qty_ordered) || 0;
                const delivered = (Number(r.delivered_base) || 0) / (Number(r.conversion_factor) || 1);
                const p = progressOf(r.status, ordered, delivered, ordered, false);
                if (progress.length && !progress.includes(p)) continue;
                rows.push({
                    kind: 'SO', so_id: r.so_id, quote_doc_no: null, so_docs: r.doc_no, first_so_date: ymd(r.doc_date), status: r.status,
                    salesperson_names: r.salesperson_names,
                    customer_code: r.customer_code, customer_name_th: r.customer_name_th, customer_name_en: r.customer_name_en,
                    line_no: r.line_no, item_id: r.item_id, item_code: r.item_code, item_name: r.item_name, item_name_en: r.item_name_en,
                    uom_code: r.uom_code, uom_name_th: r.uom_name_th, uom_name_en: r.uom_name_en, qty_quoted: null, qty_ordered: ordered, qty_delivered: delivered,
                    quote_value_lc: 0, ordered_value_lc: Number(r.total_value_lc) || 0, progress: p, cycle_days: null, expired: false,
                });
            }
        }

        res.status(200).json(rows);
    } catch (error) {
        console.error('Error fetching quote/SO status report:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

module.exports = { fetchReport };
