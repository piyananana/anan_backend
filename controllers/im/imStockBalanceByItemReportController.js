// controllers/im/imStockBalanceByItemReportController.js
// สินค้าคงเหลือตามตำแหน่งที่เก็บ — ยอด ณ วันที่ แยก สินค้า/คลัง/ตำแหน่ง/ล็อต/ซีเรียล
// คำนวณจาก utils/imReportFilter.js IM_STOCK_MOVES (ไม่อ่าน im_stock_balance ซึ่งเก็บแค่ยอดปัจจุบัน) — รวมยอดยกมาที่นำเข้า
// (แก้ 2026-12-02) + ตัวกรองมาตรฐาน IM; ตัวกรองยอด balance = CSV ของ pos / neg / zero (ค่าเริ่มต้น pos,neg)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { ensureImPriceColumns } = require('../../utils/vatCalc');
const { reportUom } = require('../../utils/reportUom');
const { imItemFilters, imWarehouseFilters, IM_STOCK_MOVES, ensureOpeningTables, strs } = require('../../utils/imReportFilter');

const getStockBalanceByItemReport = async (req, res) => {
    const q = req.query;
    const dateTo = q.date_to || q.as_of_date || today();
    const ru = reportUom(q.uom_mode);
    await ensureImPriceColumns(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await ensureOpeningTables(client);
        const params = [dateTo];
        const where = [...imItemFilters(q, params, 'it'), ...imWarehouseFilters(q, params, 'b.warehouse_id')];
        if (q.location_code_from) { params.push(q.location_code_from); where.push(`loc.location_code >= $${params.length}`); }
        if (q.location_code_to) { params.push(q.location_code_to); where.push(`loc.location_code <= $${params.length}`); }
        // เดิม balance_filter: has / none / all — ยังรับได้
        const legacy = { has: ['pos', 'neg'], none: ['zero'], all: ['pos', 'neg', 'zero'] }[q.balance_filter];
        const bal = legacy || (strs(q.balance).length ? strs(q.balance) : ['pos', 'neg']);
        const conds = [bal.includes('pos') && 'b.qty > 0', bal.includes('neg') && 'b.qty < 0', bal.includes('zero') && 'b.qty = 0'].filter(Boolean);
        if (conds.length && conds.length < 3) where.push(`(${conds.join(' OR ')})`);

        const sql = `
            WITH balance AS (
                SELECT warehouse_id, location_id, item_id, lot_no, serial_no,
                       SUM(qty) AS qty, SUM(value) AS value, MAX(eff_date) AS last_date
                  FROM ${IM_STOCK_MOVES('$1')} m
                 WHERE m.warehouse_id IS NOT NULL
                 GROUP BY warehouse_id, location_id, item_id, lot_no, serial_no
            )
            SELECT
                ${ru.qty('b.qty')} AS qty, b.value, b.lot_no, b.serial_no, to_char(b.last_date, 'YYYY-MM-DD') AS last_date,
                it.id AS item_id, it.item_code, it.item_name_th, it.item_name_en, it.costing_method, it.item_type,
                it.is_lot_tracked, it.is_serial_tracked,
                cat.id AS category_id, cat.category_code, cat.category_name_th, cat.category_name_en,
                w.id AS warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, w.branch_id,
                loc.id AS location_id, loc.location_code, loc.location_name,
                ${ru.uomCols}
            FROM balance b
            JOIN im_item it                ON it.id = b.item_id
            LEFT JOIN im_item_category cat ON cat.id = it.category_id
            JOIN im_warehouse w             ON w.id = b.warehouse_id
            LEFT JOIN im_location loc       ON loc.id = b.location_id
            LEFT JOIN im_uom u              ON u.id = it.base_uom_id
            ${ru.join}
            WHERE ${where.length ? where.join(' AND ') : 'TRUE'}
            ORDER BY cat.category_code NULLS LAST, it.item_code, w.warehouse_code, loc.location_code NULLS FIRST, b.lot_no NULLS FIRST, b.serial_no NULLS FIRST`;
        const result = await client.query(sql, params);
        res.json(result.rows);
    } catch (err) {
        console.error('IM Stock Balance By Item Report error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { getStockBalanceByItemReport };
