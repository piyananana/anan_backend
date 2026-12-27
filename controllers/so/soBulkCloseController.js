// controllers/so/soBulkCloseController.js — ปิดใบสั่งขาย / ใบเสนอราคาหมดอายุหลายใบ (project_so_redesign ข้อ 7-9, 2026-12-04)
//   มิเรอร์ poBulkCloseController
//   GET  /so_transaction/closable_list — ใบสั่งขายที่ปิดได้ (Approved/PartiallyDelivered/FullyDelivered) + ยอดค้างส่ง
//        + ใบส่งสินค้าร่างที่อ้างอิง (เลือกปิดไม่ได้) + มัดจำคงเหลือที่ยังไม่ได้หัก (เตือน ปิดได้)
//   GET  /quote_transaction/expired_list — ใบเสนอราคาที่เลยวันใช้ได้ถึง (ณ วันที่) และยังเปิดอยู่ + ยอดที่ยังไม่ออกใบสั่งขาย
//   POST /so_transaction/bulk_close { kind: 'SO' | 'QUOTE', ids, reason, lost_reason_id (QUOTE ที่ยังสั่งไม่ครบ ต้องมี) } — แต่ละใบใน savepoint ของตัวเอง คืนผลรายใบ
//   GET  /so_transaction/close_log — ประวัติการปิดล่าสุดของใบสั่งขายและใบเสนอราคา
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { soDeliveredSql } = require('../../utils/imLineUom');
const { ensureSoPriceColumns, netUnitPriceSql } = require('../../utils/vatCalc');
const { arReportFilters } = require('../../utils/arReportFilter');
const { ints, strs } = require('../../utils/imReportFilter');
const { BASE_CURRENCY_CODE_SQL } = require('../../utils/baseCurrency');
const { userIdOf, sendErr } = require('../../utils/docAction');
const { today } = require('../../utils/dateUtil');
const { ensureSalespersonTable } = require('../../utils/docSalesperson');

const CLOSABLE_STATUSES = ['Approved', 'PartiallyDelivered', 'FullyDelivered'];

const customerFilters = (q, params, t, spTable) => {
    const { salesperson_id: sp, ...rest } = q;
    const out = arReportFilters(rest, params, { t, c: 'c', code: `${t}.customer_code`, currency: `${t}.currency_code`, branch: `${t}.branch_id` });
    if (sp) { params.push(parseInt(sp, 10)); out.push(`EXISTS (SELECT 1 FROM ${spTable} xs WHERE xs.header_id = ${t}.id AND xs.salesperson_id = $${params.length})`); }
    const wh = ints(q.warehouse_ids);
    if (wh.length) { params.push(wh); out.push(`${t}.warehouse_id = ANY($${params.length}::int[])`); }
    const cids = ints(q.customer_ids);
    if (cids.length) { params.push(cids); out.push(`${t}.customer_id = ANY($${params.length}::int[])`); }
    return out;
};

const fetchClosableList = async (req, res) => {
    const q = req.query;
    const statusList = strs(q.statuses).filter(s => CLOSABLE_STATUSES.includes(s));
    const client = await req.dbPool.connect();
    try {
        await ensureSoPriceColumns(client);
        await ensureSalespersonTable(client, 'so_transaction_salesperson', 'so_transaction', 'header_id');
        const { ensureDepositRefColumns } = require('../../utils/depositRef');
        await ensureDepositRefColumns(client).catch(() => {});
        const params = [statusList.length > 0 ? statusList : CLOSABLE_STATUSES];
        const where = [`so.status = ANY($1::text[])`];
        const dateCond = (val, sql) => { if (val) { params.push(val); where.push(sql.replace('?', `$${params.length}`)); } };
        dateCond(q.so_date_from, `so.doc_date >= ?::date`);
        dateCond(q.so_date_to, `so.doc_date <= ?::date`);
        dateCond(q.due_date_from, `so.due_date >= ?::date`);
        dateCond(q.due_date_to, `so.due_date <= ?::date`);
        where.push(...customerFilters(q, params, 'so', 'so_transaction_salesperson'));

        const result = await client.query(`
            WITH lines AS (
                SELECT sod.header_id, sod.qty_ordered, sod.conversion_factor,
                       ${soDeliveredSql('sod')} AS delivered,
                       ${netUnitPriceSql('sod.unit_price_fc', 'sod', 'so')} AS net_price
                  FROM so_transaction_detail sod JOIN so_transaction so ON so.id = sod.header_id
                 WHERE so.status = ANY($1::text[])
            )
            SELECT so.id AS so_id, so.doc_no AS so_doc_no, so.doc_date AS so_doc_date, so.due_date, so.status, so.credit_status,
                   so.customer_id, COALESCE(c.customer_code, so.customer_code) AS customer_code,
                   COALESCE(c.customer_name_th, so.customer_name_th) AS customer_name_th, c.customer_name_en,
                   so.warehouse_id, w.warehouse_code,
                   COALESCE(so.currency_code, ${BASE_CURRENCY_CODE_SQL}) AS currency_code, so.exchange_rate,
                   COALESCE(SUM(l.qty_ordered * l.conversion_factor), 0) AS qty_ordered,
                   COALESCE(SUM(LEAST(l.delivered, l.qty_ordered) * l.conversion_factor), 0) AS qty_delivered,
                   COALESCE(SUM(ROUND(GREATEST(l.qty_ordered - l.delivered, 0) * l.net_price, 2)), 0) AS outstanding_value_fc,
                   (SELECT MAX(imt.doc_date) FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
                     JOIN so_transaction_detail s2 ON s2.id = imd.ref_so_detail_id
                     WHERE s2.header_id = so.id AND imt.status IN ('Posted', 'Delivered')) AS last_delivery_date,
                   (SELECT string_agg(DISTINCT imt.doc_no, ', ') FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
                     JOIN so_transaction_detail s2 ON s2.id = imd.ref_so_detail_id
                     WHERE s2.header_id = so.id AND imt.status NOT IN ('Posted', 'Received', 'Delivered', 'Void', 'Deleted')) AS draft_dln_docs
              FROM so_transaction so
              JOIN lines l ON l.header_id = so.id
              LEFT JOIN ar_customer c ON c.id = so.customer_id
              LEFT JOIN im_warehouse w ON w.id = so.warehouse_id
             WHERE ${where.join(' AND ')}
             GROUP BY so.id, c.customer_code, c.customer_name_th, c.customer_name_en, w.warehouse_code
             ORDER BY so.doc_date, so.id
        `, params);

        // มัดจำคงเหลือ — ใบมัดจำ AR (sys_doc_type '60') ที่อ้างอิงใบสั่งขายและยังมียอดคงเหลือ
        const ids = result.rows.map(r => r.so_id);
        const dep = new Map();
        if (ids.length) {
            try {
                const d = await client.query(`
                    SELECT t.ref_so_id AS so_id, SUM(t.balance_amount_lc)::float8 AS bal, string_agg(t.doc_no, ', ' ORDER BY t.doc_date) AS docs
                      FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
                     WHERE t.ref_so_id = ANY($1::int[]) AND d.sys_doc_type = '60'
                       AND t.status NOT IN ('Void', 'Deleted', 'Draft') AND t.balance_amount_lc > 0.005
                     GROUP BY t.ref_so_id`, [ids]);
                for (const x of d.rows) dep.set(x.so_id, x);
            } catch (e) { if (e.code !== '42P01' && e.code !== '42703') throw e; }
        }
        res.status(200).json(result.rows.map(r => ({
            ...r,
            outstanding_value_lc: Math.round((Number(r.outstanding_value_fc) || 0) * (Number(r.exchange_rate) || 1) * 100) / 100,
            deposit_balance_lc: dep.get(r.so_id) ? Math.round(dep.get(r.so_id).bal * 100) / 100 : 0,
            deposit_docs: dep.get(r.so_id)?.docs || null,
        })));
    } catch (error) {
        console.error('Error fetching closable SO list:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

const fetchExpiredQuotes = async (req, res) => {
    const q = req.query;
    const asOf = q.as_of || today();
    const client = await req.dbPool.connect();
    try {
        await require('./soQuoteTransactionController').ensureQuoteTransactionTable(client);
        await ensureSalespersonTable(client, 'quote_transaction_salesperson', 'quote_transaction', 'header_id');
        const params = [asOf];
        const where = [`qt.status IN ('Approved', 'PartiallyConverted')`, `qt.valid_until_date IS NOT NULL`, `qt.valid_until_date < $1::date`];
        if (q.quote_date_from) { params.push(q.quote_date_from); where.push(`qt.doc_date >= $${params.length}::date`); }
        if (q.quote_date_to) { params.push(q.quote_date_to); where.push(`qt.doc_date <= $${params.length}::date`); }
        where.push(...customerFilters(q, params, 'qt', 'quote_transaction_salesperson'));
        const r = await client.query(`
            SELECT qt.id AS quote_id, qt.doc_no AS quote_doc_no, qt.doc_date AS quote_doc_date, qt.valid_until_date, qt.status,
                   ($1::date - qt.valid_until_date) AS expired_days,
                   COALESCE(c.customer_code, qt.customer_code) AS customer_code,
                   COALESCE(c.customer_name_th, qt.customer_name_th) AS customer_name_th, c.customer_name_en,
                   COALESCE(qt.currency_code, ${BASE_CURRENCY_CODE_SQL}) AS currency_code,
                   COALESCE(SUM(qd.total_value_lc), 0)::float8 AS quote_value_lc,
                   COALESCE(SUM(qd.total_value_lc * GREATEST(1 - COALESCE((
                       SELECT SUM(sod.qty_ordered * sod.conversion_factor) FROM so_transaction_detail sod
                         JOIN so_transaction so ON so.id = sod.header_id
                        WHERE sod.ref_quote_detail_id = qd.id AND so.status NOT IN ('Void', 'Deleted')), 0)
                       / NULLIF(qd.qty_quoted * COALESCE(qd.conversion_factor, 1), 0), 0)), 0)::float8 AS open_value_lc
              FROM quote_transaction qt
              JOIN quote_transaction_detail qd ON qd.header_id = qt.id
              LEFT JOIN ar_customer c ON c.id = qt.customer_id
             WHERE ${where.join(' AND ')}
             GROUP BY qt.id, c.customer_code, c.customer_name_th, c.customer_name_en
             ORDER BY qt.valid_until_date, qt.id`, params);
        res.status(200).json(r.rows.map(x => ({ ...x, open_value_lc: Math.round(x.open_value_lc * 100) / 100 })));
    } catch (error) {
        console.error('Error fetching expired quotes:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

const bulkClose = async (req, res) => {
    const kind = req.body?.kind === 'QUOTE' ? 'QUOTE' : 'SO';
    const closeFn = kind === 'QUOTE'
        ? require('./soQuoteTransactionController').closeQuoteInTx
        : require('./soTransactionController').closeSoInTx;
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
    if (!ids.length) return sendErr(res, 400, 'กรุณาเลือกเอกสารอย่างน้อย 1 ใบ');
    if (ids.length > 500) return sendErr(res, 400, 'ปิดได้ครั้งละไม่เกิน 500 ใบ');
    const opts = { reason: String(req.body?.reason || '').trim().slice(0, 500), lostReasonId: req.body?.lost_reason_id, userName: req.headers.username || null, userId: userIdOf(req) };
    const client = await req.dbPool.connect();
    const results = [];
    try {
        await client.query('BEGIN');
        for (const id of ids) {
            await client.query('SAVEPOINT so_close');
            try {
                const r = await closeFn(client, id, opts);
                await client.query(r.ok ? 'RELEASE SAVEPOINT so_close' : 'ROLLBACK TO SAVEPOINT so_close');
                results.push(r.ok ? r : { id, ...r });
            } catch (e) {
                await client.query('ROLLBACK TO SAVEPOINT so_close');
                results.push({ id, ok: false, code: 'ERROR', message: e.message });
            }
        }
        await client.query('COMMIT');
        res.status(200).json({ kind, closed: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, results });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error bulk closing SO/quote:', error);
        sendErr(res, 500, error.message || 'Internal server error');
    } finally { client.release(); }
};

const fetchCloseLog = async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
    try {
        const r = await req.dbPool.query(`
            SELECT CASE WHEN l.table_name = 'quote_transaction' THEN 'QUOTE' ELSE 'SO' END AS kind,
                   l.record_id, l.doc_no, l.from_status, l.reason, l.created_at,
                   COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), u.user_name) AS created_by_name,
                   COALESCE(so.status, qt.status) AS current_status
              FROM sa_document_reverse_log l
              LEFT JOIN sa_user u ON u.id = l.created_by
              LEFT JOIN so_transaction so ON l.table_name = 'so_transaction' AND so.id = l.record_id
              LEFT JOIN quote_transaction qt ON l.table_name = 'quote_transaction' AND qt.id = l.record_id
             WHERE l.table_name IN ('so_transaction', 'quote_transaction') AND l.to_status = 'Closed'
             ORDER BY l.created_at DESC, l.id DESC
             LIMIT $1`, [limit]);
        res.status(200).json(r.rows);
    } catch (error) {
        if (error.code === '42P01') return res.status(200).json([]);
        console.error('Error fetching SO close log:', error);
        sendErr(res, 500, error.message || 'Internal server error');
    }
};

module.exports = { fetchClosableList, fetchExpiredQuotes, bulkClose, fetchCloseLog };
