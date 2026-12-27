// controllers/im/imReportController.js — API ร่วมของรายงาน IM ชุดใหม่ (user 2026-12-02, project_im_redesign_parts ส่วนที่ 1)
//   GET /im_report/items           รายงานสินค้า: ตัวกรองมาตรฐาน + สถานะ + ธง (ซื้อ/ขาย/ผลิต/ล็อต/ซีเรียล) +
//                                  ยอดคงเหลือ ณ วันที่ (รวมยอดยกมาที่นำเข้า) + เคลื่อนไหวล่าสุด + จุดสั่งซื้อ
//                                  idle_days = เฉพาะสินค้าไม่เคลื่อนไหวเกิน N วัน, below_reorder = เฉพาะยอดต่ำกว่าจุดสั่งซื้อ
//   GET /im_report/pending_drafts  เอกสาร IM ร่างในช่วง (utils/imReportFilter.js)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { ensureImPriceColumns } = require('../../utils/vatCalc');
const { imItemFilters, imWarehouseFilters, IM_STOCK_MOVES, ensureOpeningTables, getPendingDrafts } = require('../../utils/imReportFilter');

const FLAGS = ['is_purchase_item', 'is_sales_item', 'is_manufactured', 'is_lot_tracked', 'is_serial_tracked'];

const getItems = async (req, res) => {
    const q = req.query;
    const asOf = q.as_of_date || today();
    await ensureImPriceColumns(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await ensureOpeningTables(client);
        const params = [asOf];
        const where = imItemFilters(q, params, 'it');
        if (q.status === 'active') where.push('it.is_active = TRUE');
        else if (q.status === 'inactive') where.push('it.is_active = FALSE');
        for (const f of FLAGS) {
            if (q[f] === 'true' || q[f] === 'false') where.push(`COALESCE(it.${f}, FALSE) = ${q[f] === 'true'}`);
        }
        // ยอดคงเหลือ: เฉพาะคลัง/สาขาที่เลือก (ไม่เลือก = ทุกคลัง)
        const mvWhere = imWarehouseFilters(q, params, 'm.warehouse_id');
        const idle = Number(q.idle_days) > 0 ? Number(q.idle_days) : null;
        if (idle) { params.push(idle); where.push(`(s.last_date IS NULL OR $1::date - s.last_date > $${params.length})`); }
        if (q.below_reorder === 'true') where.push(`COALESCE(it.reorder_point, 0) > 0 AND COALESCE(s.qty, 0) < it.reorder_point`);
        const sql = `
            WITH s AS (
                SELECT m.item_id, SUM(m.qty) AS qty, SUM(m.value) AS value, MAX(m.eff_date) AS last_date
                  FROM ${IM_STOCK_MOVES('$1')} m
                 WHERE m.warehouse_id IS NOT NULL ${mvWhere.length ? 'AND ' + mvWhere.join(' AND ') : ''}
                 GROUP BY m.item_id
            )
            SELECT it.id, it.item_code, it.old_item_code, it.barcode, it.item_name_th, it.item_name_en, it.item_type, it.costing_method,
                   it.standard_cost, it.is_active, it.min_stock_qty, it.max_stock_qty, it.reorder_point, it.shelf_life_days,
                   ${FLAGS.map(f => `it.${f}`).join(', ')},
                   cat.id AS category_id, cat.category_code, cat.category_name_th, cat.category_name_en,
                   u.uom_code, u.uom_name_th, u.uom_name_en,
                   w.warehouse_code AS default_warehouse_code,
                   COALESCE(s.qty, 0) AS qty_on_hand, COALESCE(s.value, 0) AS stock_value,
                   to_char(s.last_date, 'YYYY-MM-DD') AS last_movement_date,
                   CASE WHEN s.last_date IS NULL THEN NULL ELSE ($1::date - s.last_date) END AS idle_days
              FROM im_item it
              LEFT JOIN im_item_category cat ON cat.id = it.category_id
              LEFT JOIN im_uom u ON u.id = it.base_uom_id
              LEFT JOIN im_warehouse w ON w.id = it.default_warehouse_id
              LEFT JOIN s ON s.item_id = it.id
             WHERE ${where.length ? where.join(' AND ') : 'TRUE'}
             ORDER BY cat.category_code NULLS LAST, it.item_code`;
        res.json((await client.query(sql, params)).rows);
    } catch (err) {
        console.error('IM item report error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { getItems, getPendingDrafts };
