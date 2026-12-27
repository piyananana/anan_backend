// controllers/im/imStockMovementReportController.js
// บัญชีคุมสินค้า (Stock card) — จัดกลุ่ม คลัง > หมวดหมู่ > สินค้า (1 "การ์ด" ต่อ สินค้า+คลัง) พร้อมยอดสะสมต่อบรรทัด
// รายการเคลื่อนไหวจาก utils/imReportFilter.js IM_STOCK_MOVES (เอกสาร IM + ฝั่งรับของการโอน + ยอดยกมาที่นำเข้า —
// แก้ 2026-12-02: เดิมไม่นับยอดยกมาที่นำเข้า) + ตัวกรองมาตรฐาน IM (สินค้า กลุ่มรวมกลุ่มย่อย ประเภท วิธีคิดต้นทุน คลัง สาขาของคลัง)
// การจับกลุ่ม รับ/จ่าย/เบิก/โอน/ปรับ ยึดจาก sys_doc_type (ดู project memory pattern_im_stock_movement_report)
// ยอดยกมา = SUM ก่อน date_from — สินค้าที่มียอดยกมาแต่ไม่มีรายการในช่วงก็แสดง (การ์ดว่าง)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { ensureImPriceColumns } = require('../../utils/vatCalc');
const { reportUom } = require('../../utils/reportUom');
const { imItemFilters, imWarehouseFilters, IM_STOCK_MOVES, ensureOpeningTables } = require('../../utils/imReportFilter');

const RECEIVE_TYPES  = ['10', '11', '12', '13', '14', '25', '35', '40', 'OB']; // GRN, GRB, GRP, ฝากขาย, ซื้อเงินสด, DNS, RTC, CNC, ยอดยกมานำเข้า
const ISSUE_TYPES    = ['30', '31', '32', '33', '20', '45', '15']; // DLN, DLB, DLP, ขายเงินสด, CNS, DNC, RTS

const bucketOf = (sysDocType) => {
    if (RECEIVE_TYPES.includes(sysDocType)) return 'receive';
    if (ISSUE_TYPES.includes(sysDocType)) return 'issue';
    if (sysDocType === '60') return 'withdraw';
    if (sysDocType === '70') return 'transfer';
    if (sysDocType === '80') return 'adjust';
    return 'other';
};

const getStockMovementReport = async (req, res) => {
    const q = req.query;
    const ru = reportUom(q.uom_mode); // หน่วยแสดงผล: หน่วยหลัก (ค่าเริ่มต้น) / หน่วยรายงานของสินค้า
    const dateFrom = q.date_from || today();
    const dateTo   = q.date_to   || today();

    await ensureImPriceColumns(req.dbPool); // is_non_stock — บรรทัดบริการไม่ใช่สต็อก
    const client = await req.dbPool.connect();
    try {
        await ensureOpeningTables(client);
        const params = [dateFrom, dateTo];
        const where = [...imItemFilters(q, params, 'it'), ...imWarehouseFilters(q, params, 's.warehouse_id')];

        const sql = `
            WITH movement AS (SELECT * FROM ${IM_STOCK_MOVES('$2')} mv WHERE mv.warehouse_id IS NOT NULL),
            scope AS (SELECT DISTINCT warehouse_id, item_id FROM movement),
            opening AS (
                SELECT warehouse_id, item_id, SUM(qty) AS opening_qty, SUM(value) AS opening_value
                  FROM movement WHERE eff_date < $1::date GROUP BY warehouse_id, item_id
            ),
            in_range AS (
                -- line_no เป็น tiebreaker จำเป็น (เอกสารหลายบรรทัดของสินค้าเดียวกัน) ต้องตรงกับ ORDER BY ชั้นนอก
                SELECT m.*,
                    SUM(m.qty) OVER (PARTITION BY m.warehouse_id, m.item_id
                        ORDER BY m.eff_date, m.source DESC, COALESCE(m.txn_id, 0), COALESCE(m.batch_id, 0), m.line_no
                        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_qty,
                    SUM(m.value) OVER (PARTITION BY m.warehouse_id, m.item_id
                        ORDER BY m.eff_date, m.source DESC, COALESCE(m.txn_id, 0), COALESCE(m.batch_id, 0), m.line_no
                        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_value
                  FROM movement m WHERE m.eff_date >= $1::date
            )
            SELECT
                ir.txn_id, ir.batch_id, ir.source, ir.doc_no, ir.eff_date AS doc_date, ir.doc_code, ir.doc_name_thai, ir.doc_name_eng, ir.sys_doc_type,
                ${ru.qty('ir.qty')} AS qty, ir.value AS total_value_lc, ir.lot_no, ir.serial_no, ir.is_free,
                ${ru.qty('COALESCE(o.opening_qty, 0) + COALESCE(ir.cum_qty, 0)')} AS running_qty,
                COALESCE(o.opening_value, 0) + COALESCE(ir.cum_value, 0) AS running_value,
                ${ru.qty('COALESCE(o.opening_qty, 0)')} AS opening_qty,
                COALESCE(o.opening_value, 0) AS opening_value,
                w.id AS warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                it.id AS item_id, it.item_code, it.item_name_th, it.item_name_en, it.costing_method, it.item_type,
                it.is_lot_tracked, it.is_serial_tracked,
                cat.id AS category_id, cat.category_code, cat.category_name_th, cat.category_name_en,
                ${ru.uomCols}
            FROM scope s
            LEFT JOIN opening  o  ON o.warehouse_id  = s.warehouse_id AND o.item_id  = s.item_id
            LEFT JOIN in_range ir ON ir.warehouse_id = s.warehouse_id AND ir.item_id = s.item_id
            JOIN im_item it             ON it.id = s.item_id
            LEFT JOIN im_item_category cat ON cat.id = it.category_id
            LEFT JOIN im_warehouse w    ON w.id = s.warehouse_id
            LEFT JOIN im_uom u          ON u.id = it.base_uom_id
            ${ru.join}
            WHERE ${where.length ? where.join(' AND ') : 'TRUE'}
            ORDER BY w.warehouse_code, cat.category_code, it.item_code, ir.eff_date NULLS FIRST, ir.source DESC,
                     COALESCE(ir.txn_id, 0), COALESCE(ir.batch_id, 0), ir.line_no
        `;
        const result = await client.query(sql, params);
        res.json(result.rows.map(row => ({ ...row, bucket: row.sys_doc_type ? bucketOf(row.sys_doc_type) : null })));
    } catch (err) {
        console.error('IM Stock Movement Report error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { getStockMovementReport, bucketOf };
