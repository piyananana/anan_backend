// controllers/po/poPendingReceiptReportController.js — รายงานจัดซื้อสินค้าค้างรับ (บรรทัด PO ที่ยังรับสินค้าไม่ครบ)
// อ่านอย่างเดียว — ค้างรับ = จำนวนสั่ง − จำนวนที่รับแล้ว (ใบรับ Posted/Received ที่อ้างอิงบรรทัด ลงวันที่ไม่เกิน ณ วันที่)
// เป็นหน่วยของบรรทัดใบสั่งซื้อ (สูตรเดียวกับ utils/imLineUom poReceivedSql แต่จำกัดวันที่)
//
// ปรับใหม่ 2026-12-04 (project_po_redesign ข้อ 7): มูลค่าค้างรับ (สกุลเงินเอกสาร + สกุลเงินหลักตามอัตราใบสั่งซื้อ),
//   จำนวนวันเลยกำหนด ณ วันที่, ใบรับสินค้าร่างที่อ้างอิงบรรทัด, ตัวกรองผู้ขายมาตรฐาน AP (ช่วงรหัส/กลุ่ม/สกุลเงิน/สาขา),
//   คลัง, สินค้า (ช่วงรหัส/หมวดรวมหมวดย่อย), เฉพาะเลยกำหนด
// query: as_of, po_date_from/to, due_date_from/to, vendor_code_from/to, vendor_group_id, currency_codes, branch_ids,
//        warehouse_ids, item_code_from/to, category_ids, overdue_only=1, vendor_ids, item_ids (เดิมยังใช้ได้)
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { ensurePoPriceColumns, netUnitPriceSql } = require('../../utils/vatCalc');
const { apReportFilters } = require('../../utils/apReportFilter');
const { imItemFilters, ints } = require('../../utils/imReportFilter');
const { BASE_CURRENCY_CODE_SQL } = require('../../utils/baseCurrency');
const { ensurePoDeliveryDate, deliveryDateSql } = require('./poTransactionController');

// วันที่คาดว่าจะได้ของ (user 2026-12-21 ระยะ 3): กำหนดส่งของบรรทัด > หัว PO > วันครบกำหนดจ่าย (PO เก่าที่ยังไม่มีกำหนดส่ง)
const EXPECTED = `COALESCE(${deliveryDateSql('pod', 'po')}, po.due_date)`;

const receivedAsOfSql = (pod, dateParam) => `COALESCE((
    SELECT SUM(CASE WHEN imd.uom_qty IS NOT NULL AND imd.uom_id IS NOT DISTINCT FROM ${pod}.uom_id THEN ABS(imd.uom_qty)
                    ELSE ABS(imd.qty) / NULLIF(${pod}.conversion_factor, 0) END)
      FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
     WHERE imd.ref_po_detail_id = ${pod}.id AND imt.status IN ('Posted', 'Received') AND imt.doc_date <= ${dateParam}::date
), 0)`;

const fetchReport = async (req, res) => {
    const q = req.query;
    const asOf = q.as_of || today();

    await ensurePoPriceColumns(req.dbPool);
    await ensurePoDeliveryDate(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        const params = [asOf];
        const where = [
            `po.status IN ('Approved','PartiallyReceived','FullyReceived')`,
            `po.doc_date <= $1::date`,
        ];
        const dateCond = (val, sql) => { if (val) { params.push(val); where.push(sql.replace('?', `$${params.length}`)); } };
        dateCond(q.po_date_from, `po.doc_date >= ?::date`);
        dateCond(q.po_date_to, `po.doc_date <= ?::date`);
        dateCond(q.due_date_from, `${EXPECTED} >= ?::date`);
        dateCond(q.due_date_to, `${EXPECTED} <= ?::date`);
        const vids = ints(q.vendor_ids);
        if (vids.length) { params.push(vids); where.push(`po.vendor_id = ANY($${params.length}::int[])`); }
        where.push(...apReportFilters(q, params, { t: 'po', v: 'v', code: 'po.vendor_code', currency: 'po.currency_code', branch: 'po.branch_id' }));
        const wh = ints(q.warehouse_ids);
        if (wh.length) { params.push(wh); where.push(`po.warehouse_id = ANY($${params.length}::int[])`); }
        where.push(...imItemFilters(q, params, 'ii'));
        if (q.overdue_only === '1' || q.overdue_only === 'true') where.push(`${EXPECTED} < $1::date`);

        const result = await client.query(`
            SELECT
                po.id AS po_id, po.doc_no AS po_doc_no, po.doc_date AS po_doc_date, po.due_date, po.status AS po_status,
                COALESCE(po.currency_code, ${BASE_CURRENCY_CODE_SQL}) AS currency_code, po.exchange_rate,
                po.branch_id, br.branch_code,
                pod.id AS po_detail_id, pod.line_no, pod.item_id, pod.item_code, pod.item_name,
                ii.item_name_en,
                pod.qty_ordered, ${netUnitPriceSql('pod.unit_price_fc', 'pod', 'po')} AS unit_price_fc,
                ${receivedAsOfSql('pod', '$1')} AS qty_received,
                uu.uom_code, uu.uom_name_th, uu.uom_name_en,
                po.vendor_id, COALESCE(v.vendor_code, po.vendor_code) AS vendor_code,
                COALESCE(v.vendor_name_th, po.vendor_name_th) AS vendor_name_th, v.vendor_name_en,
                po.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                to_char(${EXPECTED}, 'YYYY-MM-DD') AS expected_date,
                CASE WHEN ${deliveryDateSql('pod', 'po')} IS NOT NULL THEN 'delivery' WHEN po.due_date IS NOT NULL THEN 'due' END AS expected_src,
                CASE WHEN ${EXPECTED} < $1::date THEN ($1::date - ${EXPECTED}) ELSE 0 END AS overdue_days,
                (SELECT string_agg(DISTINCT imt.doc_no, ', ')
                   FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
                  WHERE imd.ref_po_detail_id = pod.id
                    AND imt.status NOT IN ('Posted', 'Received', 'Delivered', 'Void', 'Deleted')) AS draft_gr_docs
            FROM po_transaction_detail pod
            JOIN po_transaction po ON po.id = pod.header_id
            LEFT JOIN im_item ii ON ii.id = pod.item_id
            LEFT JOIN im_uom uu ON uu.id = COALESCE(pod.uom_id, ii.base_uom_id)
            LEFT JOIN ap_vendor v  ON v.id = po.vendor_id
            LEFT JOIN im_warehouse w ON w.id = po.warehouse_id
            LEFT JOIN cd_branch br ON br.id = po.branch_id
            WHERE ${where.join(' AND ')}
        `, params);

        const rows = [];
        for (const r of result.rows) {
            const out = (Number(r.qty_ordered) || 0) - (Number(r.qty_received) || 0);
            if (out <= 0.0000001) continue;
            const price = Number(r.unit_price_fc) || 0;
            const fc = Math.round(out * price * 100) / 100;
            rows.push({
                ...r,
                qty_outstanding: out,
                outstanding_value_fc: fc,
                outstanding_value_lc: Math.round(fc * (Number(r.exchange_rate) || 1) * 100) / 100,
            });
        }
        const sortAsc = q.sort_due_date !== 'desc';
        rows.sort((a, b) => {
            const da = a.expected_date ? new Date(a.expected_date).getTime() : Infinity;
            const db = b.expected_date ? new Date(b.expected_date).getTime() : Infinity;
            if (da !== db) return sortAsc ? da - db : db - da;
            return (a.po_doc_no || '').localeCompare(b.po_doc_no || '') || a.line_no - b.line_no;
        });

        res.status(200).json(rows);
    } catch (error) {
        console.error('Error fetching PO pending receipt report:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

module.exports = { fetchReport };
