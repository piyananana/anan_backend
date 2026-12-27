// controllers/im/imItemTransactionReportController.js
// รายงานความเคลื่อนไหวรายสินค้า — รายการระดับบรรทัดสินค้า ทุก sys_doc_type รวมกัน (หน้าจอจัดกลุ่ม/ยอดรวมย่อยเอง)
// ตัวกรองมาตรฐาน IM (utils/imReportFilter.js): สินค้า (กลุ่มรวมกลุ่มย่อย ประเภท วิธีคิดต้นทุน) + คลัง + สาขาของเอกสาร
// รวมยอดยกมาที่นำเข้า (sys_doc_type 'OB') เมื่อเลือกสถานะผ่านรายการ และไม่ได้กรองประเภทเอกสารที่ไม่รวม OB (แก้ 2026-12-02)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { IM_EFFECTIVE_DOC_NO, parseStatuses, IM_LINE_QTY, IM_LINE_VALUE } = require('./imEffectiveTxSql');
const { reportUom } = require('../../utils/reportUom');
const { imItemFilters, imDocBranchFilter, ensureOpeningTables, ints, strs } = require('../../utils/imReportFilter');

const ORDERS = {
    doc_type: 'sys_doc_type, doc_date, txn_sort, line_no',
    item_code: 'item_code, doc_date, txn_sort, line_no',
    party_code: 'party_code NULLS LAST, doc_date, txn_sort, line_no',
    warehouse: 'warehouse_code NULLS LAST, item_code, doc_date, txn_sort, line_no',
};

const getItemTransactionReport = async (req, res) => {
    const q = req.query;
    // หน่วยแสดงผล: base (ค่าเริ่มต้น) = หน่วยหลัก, report = หน่วยรายงานของสินค้า, doc = หน่วยที่กรอกในเอกสาร
    const ru = reportUom(q.uom_mode);
    const isDoc = q.uom_mode === 'doc';
    const baseQty = `(${IM_LINE_QTY}) * t.sign`;
    const qtySql = isDoc
        ? `CASE WHEN dt.uom_qty IS NOT NULL AND dt.uom_id IS NOT NULL THEN SIGN(${baseQty}) * dt.uom_qty ELSE ${baseQty} END`
        : ru.qty(baseQty);
    const uomSql = isDoc
        ? `COALESCE(du.uom_code, u.uom_code) AS uom_code,
           CASE WHEN du.id IS NULL THEN u.uom_name_th ELSE du.uom_name_th END AS uom_name_th,
           CASE WHEN du.id IS NULL THEN u.uom_name_en ELSE du.uom_name_en END AS uom_name_en`
        : ru.uomCols;
    const dateFrom = q.date_from || today();
    const dateTo   = q.date_to   || today();

    const client = await req.dbPool.connect();
    try {
        await ensureOpeningTables(client);
        // ค่าเริ่มต้น: Posted / Received / Delivered / Void — เอกสารที่ยกเลิกแสดง ณ วันที่เดิม และรายการกลับ "(VOID)" ณ วันที่ยกเลิก
        const statusList = parseStatuses(q.statuses, ['Posted', 'Received', 'Delivered', 'Void']);
        const types = strs(q.sys_doc_types);
        const params = [dateFrom, dateTo, statusList];
        const where = [...imItemFilters(q, params, 'it'), ...imDocBranchFilter(q, params, 't')];
        if (types.length) { params.push(types); where.push(`d.sys_doc_type = ANY($${params.length}::text[])`); }
        const wh = ints(q.warehouse_ids);
        let whOb = 'TRUE';
        if (wh.length) {
            params.push(wh);
            where.push(`(t.warehouse_id = ANY($${params.length}::int[]) OR t.to_warehouse_id = ANY($${params.length}::int[]))`);
            whOb = `od.warehouse_id = ANY($${params.length}::int[])`;
        }
        const obBranch = imDocBranchFilter(q, params, 'w2');
        const obItems = imItemFilters(q, params, 'it');
        const withOb = statusList.includes('Posted') && (!types.length || types.includes('OB'));

        const sql = `
            SELECT * FROM (
                SELECT t.id AS txn_id, t.id AS txn_sort, ${IM_EFFECTIVE_DOC_NO} AS doc_no, t.eff_date AS doc_date,
                       d.doc_code, d.doc_name_thai, d.doc_name_eng, d.sys_doc_type,
                       COALESCE(t.vendor_code, t.customer_code)       AS party_code,
                       COALESCE(t.vendor_name_th, t.customer_name_th) AS party_name,
                       dt.item_id, COALESCE(dt.item_code, it.item_code) AS item_code, it.item_name_th, it.item_name_en,
                       ${qtySql} AS qty, ${uomSql},
                       ${isDoc ? 'dt.unit_cost' : ru.cost('dt.unit_cost')} AS unit_cost, (${IM_LINE_VALUE}) * t.sign AS total_value_lc, dt.is_free, dt.lot_no, dt.serial_no, dt.line_no,
                       w.warehouse_code, tw.warehouse_code AS to_warehouse_code, loc.location_code,
                       t.status, t.is_reversal, t.branch_id
                  FROM im_transaction_detail dt
                  JOIN (
                      SELECT t.*, t.doc_date AS eff_date, 1 AS sign, FALSE AS is_reversal FROM im_transaction t
                       WHERE t.status = ANY($3::text[])
                      UNION ALL
                      SELECT t.*, COALESCE(t.void_date, t.doc_date) AS eff_date, -1 AS sign, TRUE AS is_reversal FROM im_transaction t
                       WHERE t.status = 'Void' AND 'Void' = ANY($3::text[])
                  ) t ON t.id = dt.header_id
                  JOIN sa_module_document d  ON d.id = t.doc_id
                  LEFT JOIN im_item it       ON it.id = dt.item_id
                  LEFT JOIN im_uom u         ON u.id  = COALESCE(it.base_uom_id, dt.uom_id)
                  LEFT JOIN im_uom du        ON du.id = CASE WHEN dt.uom_qty IS NOT NULL THEN dt.uom_id END
                  LEFT JOIN im_warehouse w   ON w.id = t.warehouse_id
                  LEFT JOIN im_warehouse tw  ON tw.id = t.to_warehouse_id
                  LEFT JOIN im_location loc  ON loc.id = dt.location_id
                  ${ru.join}
                 WHERE t.eff_date >= $1::date AND t.eff_date <= $2::date
                   ${where.length ? 'AND ' + where.join(' AND ') : ''}
                ${withOb ? `
                UNION ALL
                SELECT NULL, -b.id, 'OB-' || LPAD(b.id::text, 6, '0'), b.import_date, 'OB', 'ยอดยกมานำเข้า', 'Imported opening balance', 'OB',
                       NULL, NULL, od.item_id, it.item_code, it.item_name_th, it.item_name_en,
                       ${ru.qty('od.qty')}, ${isDoc ? 'u.uom_code, u.uom_name_th, u.uom_name_en' : ru.uomCols},
                       ${isDoc ? 'od.unit_cost' : ru.cost('od.unit_cost')}, ROUND(od.qty * od.unit_cost, 2), FALSE, od.lot_no, od.serial_no, od.id,
                       w2.warehouse_code, NULL, loc.location_code, 'Posted', FALSE, w2.branch_id
                  FROM im_opening_balance_batch b
                  JOIN im_opening_balance_batch_detail od ON od.batch_id = b.id
                  JOIN im_item it ON it.id = od.item_id
                  LEFT JOIN im_uom u ON u.id = it.base_uom_id
                  LEFT JOIN im_warehouse w2 ON w2.id = od.warehouse_id
                  LEFT JOIN im_location loc ON loc.id = od.location_id
                  ${ru.join}
                 WHERE b.reversed_at IS NULL AND od.replaced_by_batch_id IS NULL AND b.import_date >= $1::date AND b.import_date <= $2::date AND ${whOb}
                   ${[...obBranch, ...obItems].map(x => 'AND ' + x).join(' ')}` : ''}
            ) x
            ORDER BY ${ORDERS[q.sort] || 'doc_date, txn_sort, line_no'}`;
        const result = await client.query(sql, params);
        res.json(result.rows);
    } catch (err) {
        console.error('IM Item Transaction Report error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { getItemTransactionReport };
