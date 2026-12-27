// controllers/im/imStockAgingReportController.js — รายงานอายุสินค้าคงคลัง ณ วันที่ (user 2026-12-02, project_im_redesign_parts ส่วนที่ 1)
// วิธีคำนวณตามวิธีคิดต้นทุนของสินค้า:
//   - FIFO/SPECIFIC (basis = 'LAYER'): อายุจริงของแต่ละชั้นต้นทุน ณ วันที่ — ยอดของชั้น = รับเข้า − การตัดชั้นของเอกสาร
//     ที่ลงวันที่ไม่เกินวันที่ (และยังไม่ถูกยกเลิก ณ วันนั้น — im_stock_layer_consumption.reversed_date / im_stock_layer.voided_date
//     ที่การยกเลิกเอกสารเก็บไว้) อายุนับจากวันที่รับเข้าเดิม (origin_date ของชั้นที่ได้จากการโอนคลัง หรือ layer_date)
//   - AVG/STANDARD (basis = 'NO_MOVE'): ไม่มีชั้นต้นทุน — ยอด ณ วันที่จาก IM_STOCK_MOVES (รวมยอดยกมาที่นำเข้า) และ
//     อายุ = วันที่จ่ายออกครั้งล่าสุดไม่เกินวันที่ หรือวันที่รับเข้าครั้งแรก (รวมวันที่นำเข้ายอดยกมา — แก้ 2026-12-02 เดิมไม่มีข้อมูล)
//     อายุจริงของสินค้าถัวเฉลี่ยต้องมีตารางติดตามแยก (งานแยกภายหลัง — user 2026-12-02)
// ตัวกรองมาตรฐาน IM (utils/imReportFilter.js) — ช่วงอายุจัดคอลัมน์ฝั่งหน้าจอจาก age_days
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { ensureImPriceColumns } = require('../../utils/vatCalc');
const { reportUom } = require('../../utils/reportUom');
const { imItemFilters, imWarehouseFilters, IM_STOCK_MOVES, ensureOpeningTables } = require('../../utils/imReportFilter');

const getStockAgingReport = async (req, res) => {
    const q = req.query;
    const asOf = q.as_of_date || today();
    const ru = reportUom(q.uom_mode);
    await ensureImPriceColumns(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await ensureOpeningTables(client);
        await require('./imTransactionController').ensureImTransactionTable(client); // reversed_date / voided_date / origin_date
        const params = [asOf];
        const where = [...imItemFilters(q, params, 'it'), ...imWarehouseFilters(q, params, 'r.warehouse_id')];
        if (q.location_code_from) { params.push(q.location_code_from); where.push(`loc.location_code >= $${params.length}`); }
        if (q.location_code_to) { params.push(q.location_code_to); where.push(`loc.location_code <= $${params.length}`); }

        const sql = `
            WITH layer_rows AS (
                SELECT l.item_id, l.warehouse_id, l.location_id, l.lot_no, l.serial_no, l.unit_cost,
                       l.received_qty - COALESCE((
                           SELECT SUM(c.qty) FROM im_stock_layer_consumption c JOIN im_transaction t ON t.id = c.header_id
                            WHERE c.layer_id = l.id AND t.doc_date <= $1::date
                              AND (c.reversed_date IS NULL OR c.reversed_date > $1::date)), 0) AS qty,
                       COALESCE(l.origin_date, l.layer_date) AS age_from
                  FROM im_stock_layer l
                  JOIN im_item it2 ON it2.id = l.item_id AND it2.costing_method IN ('FIFO', 'SPECIFIC')
                 WHERE l.layer_date <= $1::date AND (l.voided_date IS NULL OR l.voided_date > $1::date)
            ),
            moves AS (
                SELECT m.* FROM ${IM_STOCK_MOVES('$1')} m
                  JOIN im_item it3 ON it3.id = m.item_id AND it3.costing_method IN ('AVG', 'STANDARD')
                 WHERE m.warehouse_id IS NOT NULL
            ),
            avg_rows AS (
                SELECT warehouse_id, location_id, item_id, lot_no,
                       SUM(qty) AS qty, SUM(value) AS value,
                       MAX(eff_date) FILTER (WHERE qty < 0) AS last_out,
                       MIN(eff_date) FILTER (WHERE qty > 0) AS first_in
                  FROM moves GROUP BY warehouse_id, location_id, item_id, lot_no
            ),
            rows AS (
                SELECT item_id, warehouse_id, location_id, lot_no, serial_no, qty, unit_cost, qty * unit_cost AS value,
                       ($1::date - age_from) AS age_days, 'LAYER'::text AS basis
                  FROM layer_rows WHERE qty > 0.0000001
                UNION ALL
                SELECT item_id, warehouse_id, location_id, lot_no, NULL::varchar, qty,
                       CASE WHEN qty <> 0 THEN value / qty ELSE 0 END, value,
                       ($1::date - COALESCE(last_out, first_in)), 'NO_MOVE'
                  FROM avg_rows WHERE qty <> 0
            )
            SELECT ${ru.qty('r.qty')} AS qty, ${ru.cost('r.unit_cost')} AS unit_cost, r.value, r.lot_no, r.serial_no, r.age_days, r.basis,
                   it.id AS item_id, it.item_code, it.item_name_th, it.item_name_en, it.costing_method,
                   cat.id AS category_id, cat.category_code, cat.category_name_th, cat.category_name_en,
                   w.id AS warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                   loc.id AS location_id, loc.location_code, loc.location_name,
                   ${ru.uomCols}
              FROM rows r
              JOIN im_item it                ON it.id = r.item_id
              LEFT JOIN im_item_category cat ON cat.id = it.category_id
              JOIN im_warehouse w             ON w.id = r.warehouse_id
              LEFT JOIN im_location loc       ON loc.id = r.location_id
              LEFT JOIN im_uom u              ON u.id = it.base_uom_id
              ${ru.join}
             WHERE ${where.length ? where.join(' AND ') : 'TRUE'}
             ORDER BY cat.category_code NULLS LAST, it.item_code, w.warehouse_code, loc.location_code NULLS FIRST, r.age_days DESC NULLS LAST`;
        const result = await client.query(sql, params);
        res.json(result.rows);
    } catch (err) {
        console.error('IM Stock Aging Report error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { getStockAgingReport };
