// controllers/po/poBulkCloseController.js — ปิดใบสั่งซื้อหลายใบ (project_po_redesign ข้อ 9-11, 2026-12-04)
//   GET  /po_transaction/closable_list — ใบที่ปิดได้ (Approved/PartiallyReceived/FullyReceived) + ยอดค้างรับ (หน่วยหลัก/มูลค่า)
//        + ใบรับสินค้าร่างที่อ้างอิง (เลือกปิดไม่ได้) — ตัวกรองผู้ขายมาตรฐาน AP + คลัง + สถานะ + ช่วงวันที่
//   POST /po_transaction/bulk_close { ids, reason } — ปิดในคำสั่งเดียว แต่ละใบใน savepoint ของตัวเอง ใบที่ผิดเงื่อนไขข้าม
//        (ค้างรับแต่ไม่มีเหตุผล / มีใบรับร่าง / สถานะเปลี่ยน) ใบอื่นปิดได้ — คืนผลรายใบ
//   GET  /po_transaction/close_log — ประวัติการปิดล่าสุด (sa_document_reverse_log to_status 'Closed')
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { poReceivedSql } = require('../../utils/imLineUom');
const { ensurePoPriceColumns, netUnitPriceSql } = require('../../utils/vatCalc');
const { apReportFilters } = require('../../utils/apReportFilter');
const { ints, strs } = require('../../utils/imReportFilter');
const { BASE_CURRENCY_CODE_SQL } = require('../../utils/baseCurrency');
const { userIdOf, sendErr } = require('../../utils/docAction');

const CLOSABLE_STATUSES = ['Approved', 'PartiallyReceived', 'FullyReceived'];

const fetchClosableList = async (req, res) => {
    const q = req.query;
    const statusList = strs(q.statuses).filter(s => CLOSABLE_STATUSES.includes(s));

    const client = await req.dbPool.connect();
    try {
        await ensurePoPriceColumns(client);
        const params = [statusList.length > 0 ? statusList : CLOSABLE_STATUSES];
        const where = [`po.status = ANY($1::text[])`];
        const dateCond = (val, sql) => { if (val) { params.push(val); where.push(sql.replace('?', `$${params.length}`)); } };
        dateCond(q.po_date_from, `po.doc_date >= ?::date`);
        dateCond(q.po_date_to, `po.doc_date <= ?::date`);
        dateCond(q.due_date_from, `po.due_date >= ?::date`);
        dateCond(q.due_date_to, `po.due_date <= ?::date`);
        const vids = ints(q.vendor_ids);
        if (vids.length) { params.push(vids); where.push(`po.vendor_id = ANY($${params.length}::int[])`); }
        where.push(...apReportFilters(q, params, { t: 'po', v: 'v', code: 'po.vendor_code', currency: 'po.currency_code', branch: 'po.branch_id' }));
        const wh = ints(q.warehouse_ids);
        if (wh.length) { params.push(wh); where.push(`po.warehouse_id = ANY($${params.length}::int[])`); }

        const result = await client.query(`
            WITH lines AS (
                SELECT pod.header_id, pod.id, pod.qty_ordered, pod.conversion_factor,
                       ${poReceivedSql('pod')} AS received,
                       ${netUnitPriceSql('pod.unit_price_fc', 'pod', 'po')} AS net_price
                  FROM po_transaction_detail pod JOIN po_transaction po ON po.id = pod.header_id
                 WHERE po.status = ANY($1::text[])
            )
            SELECT
                po.id AS po_id, po.doc_no AS po_doc_no, po.doc_date AS po_doc_date, po.due_date, po.status,
                po.vendor_id, COALESCE(v.vendor_code, po.vendor_code) AS vendor_code,
                COALESCE(v.vendor_name_th, po.vendor_name_th) AS vendor_name_th, v.vendor_name_en,
                po.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                COALESCE(po.currency_code, ${BASE_CURRENCY_CODE_SQL}) AS currency_code, po.exchange_rate,
                po.total_value_lc,
                -- รวมเป็นหน่วยหลัก (จำนวน × อัตราแปลงของบรรทัด) — บรรทัดต่างหน่วยกันรวมกันตรงๆ ไม่ได้
                COALESCE(SUM(l.qty_ordered * l.conversion_factor), 0) AS qty_ordered,
                COALESCE(SUM(LEAST(l.received, l.qty_ordered) * l.conversion_factor), 0) AS qty_received,
                COALESCE(SUM(ROUND(GREATEST(l.qty_ordered - l.received, 0) * l.net_price, 2)), 0) AS outstanding_value_fc,
                (SELECT MAX(imt.doc_date) FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
                  JOIN po_transaction_detail p2 ON p2.id = imd.ref_po_detail_id
                  WHERE p2.header_id = po.id AND imt.status IN ('Posted', 'Received')) AS last_receipt_date,
                (SELECT string_agg(DISTINCT imt.doc_no, ', ') FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
                  JOIN po_transaction_detail p2 ON p2.id = imd.ref_po_detail_id
                  WHERE p2.header_id = po.id AND imt.status NOT IN ('Posted', 'Received', 'Delivered', 'Void', 'Deleted')) AS draft_gr_docs
            FROM po_transaction po
            JOIN lines l ON l.header_id = po.id
            LEFT JOIN ap_vendor v ON v.id = po.vendor_id
            LEFT JOIN im_warehouse w ON w.id = po.warehouse_id
            WHERE ${where.join(' AND ')}
            GROUP BY po.id, v.vendor_code, v.vendor_name_th, v.vendor_name_en, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en
            ORDER BY po.doc_date, po.id
        `, params);

        res.status(200).json(result.rows.map(r => ({
            ...r,
            outstanding_value_lc: Math.round((Number(r.outstanding_value_fc) || 0) * (Number(r.exchange_rate) || 1) * 100) / 100,
        })));
    } catch (error) {
        console.error('Error fetching closable PO list:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

const bulkClose = async (req, res) => {
    const { closePoInTx } = require('./poTransactionController');
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
    if (!ids.length) return sendErr(res, 400, 'กรุณาเลือกใบสั่งซื้ออย่างน้อย 1 ใบ');
    if (ids.length > 500) return sendErr(res, 400, 'ปิดได้ครั้งละไม่เกิน 500 ใบ');
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    const opts = { reason, userName: req.headers.username || null, userId: userIdOf(req) };
    const client = await req.dbPool.connect();
    const results = [];
    try {
        await client.query('BEGIN');
        for (const id of ids) {
            await client.query('SAVEPOINT po_close');
            try {
                const r = await closePoInTx(client, id, opts);
                await client.query(r.ok ? 'RELEASE SAVEPOINT po_close' : 'ROLLBACK TO SAVEPOINT po_close');
                results.push(r.ok ? r : { id, ...r });
            } catch (e) {
                await client.query('ROLLBACK TO SAVEPOINT po_close');
                results.push({ id, ok: false, code: 'ERROR', message: e.message });
            }
        }
        await client.query('COMMIT');
        res.status(200).json({ closed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, results });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error bulk closing po_transaction:', error);
        sendErr(res, 500, error.message || 'Internal server error');
    } finally { client.release(); }
};

const fetchCloseLog = async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
    try {
        const r = await req.dbPool.query(`
            SELECT l.record_id AS po_id, l.doc_no, l.from_status, l.reason, l.created_at,
                   COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), u.user_name) AS created_by_name,
                   po.status AS current_status
              FROM sa_document_reverse_log l
              LEFT JOIN sa_user u ON u.id = l.created_by
              LEFT JOIN po_transaction po ON po.id = l.record_id
             WHERE l.table_name = 'po_transaction' AND l.to_status = 'Closed'
             ORDER BY l.created_at DESC, l.id DESC
             LIMIT $1`, [limit]);
        res.status(200).json(r.rows);
    } catch (error) {
        if (error.code === '42P01') return res.status(200).json([]);
        console.error('Error fetching PO close log:', error);
        sendErr(res, 500, error.message || 'Internal server error');
    }
};

module.exports = { fetchClosableList, bulkClose, fetchCloseLog };
