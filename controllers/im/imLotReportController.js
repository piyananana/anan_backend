// controllers/im/imLotReportController.js — รายงานล็อต/ซีเรียล (lot/serial ขั้นที่ 4, user 2026-12-05 — project_lot_serial_help_design ข้อ 6ก/6ข)
//   GET /im_lot_expiry_report — สินค้าคงเหลือตามล็อตพร้อมวันหมดอายุ จัดกลุ่ม หมดอายุ / ใกล้หมดอายุ / ปกติ / ไม่มีวันหมดอายุ (ยอดปัจจุบัน)
//   GET /im_lot_trace_report  — ติดตามล็อตหรือซีเรียล: ทุกเอกสารที่เคลื่อนไหว (รับจากใคร ส่งให้ใคร โอน เบิก) + ยอดสะสม
//                               + ผ่านใบสั่งผลิต 1 ระดับ: ล็อตนี้ถูกใช้ผลิตเป็นล็อตอะไร (ไปข้างหน้า) / ผลิตจากวัตถุดิบล็อตอะไร (ย้อนกลับ)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const LOT = require('../../utils/imLot');
const SER = require('../../utils/imSerial');
const { ymd } = require('../../utils/dateUtil');
const { imItemFilters, imWarehouseFilters, ensureOpeningTables } = require('../../utils/imReportFilter');

const POSTED = `('Posted', 'Received', 'Delivered')`;

const ensure = async (db) => {
    await require('./imTransactionController').ensureImTransactionTable(db);
    await LOT.ensureLotSchema(db);
    await SER.ensureSerialSchema(db);
};

// GET /im_lot_expiry_report?as_of_date=&near_days=&bands=EXPIRED,NEAR,OK,NONE&lot_status=&+ตัวกรองสินค้า/คลังมาตรฐาน
const getExpiryReport = async (req, res) => {
    try {
        await ensure(req.dbPool);
        const q = req.query;
        const asOf = ymd(q.as_of_date) || ymd(new Date());
        const nearDays = Math.max(1, Math.min(3650, parseInt(q.near_days, 10) || 90));
        const params = [asOf, nearDays];
        const where = ['b.qty_on_hand <> 0', `COALESCE(b.lot_no, '') <> ''`,
            ...imItemFilters(q, params, 'it'), ...imWarehouseFilters(q, params, 'b.warehouse_id')];
        if (LOT.LOT_STATUSES.includes(q.lot_status)) { params.push(q.lot_status); where.push(`COALESCE(lt.status, 'NORMAL') = $${params.length}`); }
        const rows = (await req.dbPool.query(`
            SELECT * FROM (
              SELECT it.id AS item_id, it.item_code, it.item_name_th, it.item_name_en, it.is_expiry_controlled, it.min_remaining_shelf_days,
                     c.category_code, c.category_name_th, c.category_name_en, u.uom_code AS base_uom_code, u.uom_name_th AS base_uom_name_th, u.uom_name_en AS base_uom_name_en,
                     w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, l.location_code,
                     b.lot_no, lt.id AS lot_id, lt.mfg_date::text AS mfg_date, lt.expiry_date::text AS expiry_date, lt.vendor_lot_no,
                     COALESCE(lt.status, 'NORMAL') AS lot_status,
                     b.qty_on_hand AS qty, b.qty_on_hand * b.avg_unit_cost AS value,
                     CASE WHEN lt.expiry_date IS NULL THEN NULL ELSE lt.expiry_date - $1::date END AS days_left,
                     CASE WHEN lt.expiry_date IS NULL THEN 'NONE'
                          WHEN lt.expiry_date < $1::date THEN 'EXPIRED'
                          WHEN lt.expiry_date < $1::date + GREATEST($2::int, COALESCE(it.min_remaining_shelf_days, 0)) THEN 'NEAR'
                          ELSE 'OK' END AS band
                FROM im_stock_balance b
                JOIN im_item it ON it.id = b.item_id
                LEFT JOIN im_item_category c ON c.id = it.category_id
                LEFT JOIN im_uom u ON u.id = it.base_uom_id
                JOIN im_warehouse w ON w.id = b.warehouse_id
                LEFT JOIN im_location l ON l.id = b.location_id
                LEFT JOIN im_lot lt ON lt.item_id = b.item_id AND lt.lot_no = b.lot_no
               WHERE ${where.join(' AND ')}
            ) x
            ${q.bands ? `WHERE x.band = ANY($${params.push(String(q.bands).split(',').map((s) => s.trim().toUpperCase())) && params.length}::text[])` : ''}
            ORDER BY x.expiry_date NULLS LAST, x.item_code, x.lot_no, x.warehouse_code, x.location_code NULLS FIRST`, params)).rows;
        res.json(rows.map((r) => ({ ...r, qty: Number(r.qty), value: Number(r.value), days_left: r.days_left == null ? null : Number(r.days_left) })));
    } catch (err) {
        console.error('im_lot_expiry_report:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// รายการเคลื่อนไหวของ (สินค้า, ล็อต) — เอกสาร IM ที่ Post แล้ว (โอน = ออก + เข้า) + ยอดยกมาที่นำเข้า
const lotMoves = async (db, itemId, lotNo) => (await db.query(`
    SELECT * FROM (
      SELECT t.doc_date::text AS doc_date, t.id AS header_id, t.doc_no, d.sys_doc_type, d.doc_name_thai, d.doc_name_eng,
             w.warehouse_code, l.location_code, dt.qty::numeric AS qty, dt.line_no, t.ref_mo_id, mo.doc_no AS mo_no,
             v.vendor_code, v.vendor_name_th, v.vendor_name_en, cu.customer_code, cu.customer_name_th, cu.customer_name_en, 'IM' AS src
        FROM im_transaction_detail dt
        JOIN im_transaction t ON t.id = dt.header_id AND t.status IN ${POSTED}
        JOIN sa_module_document d ON d.id = t.doc_id
        LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
        LEFT JOIN im_location l ON l.id = dt.location_id
        LEFT JOIN ap_vendor v ON v.id = t.vendor_id
        LEFT JOIN ar_customer cu ON cu.id = t.customer_id
        LEFT JOIN mo_header mo ON mo.id = t.ref_mo_id
       WHERE dt.item_id = $1 AND dt.lot_no = $2 AND COALESCE(dt.qty, 0) <> 0
      UNION ALL
      SELECT t.doc_date::text, t.id, t.doc_no, '70_IN', d.doc_name_thai, d.doc_name_eng,
             w.warehouse_code, l.location_code, -dt.qty::numeric, dt.line_no, NULL, NULL,
             NULL, NULL, NULL, NULL, NULL, NULL, 'TRF_IN'
        FROM im_transaction_detail dt
        JOIN im_transaction t ON t.id = dt.header_id AND t.status IN ${POSTED}
        JOIN sa_module_document d ON d.id = t.doc_id AND d.sys_doc_type = '70'
        LEFT JOIN im_warehouse w ON w.id = t.to_warehouse_id
        LEFT JOIN im_location l ON l.id = dt.to_location_id
       WHERE dt.item_id = $1 AND dt.lot_no = $2 AND COALESCE(dt.qty, 0) <> 0
      UNION ALL
      SELECT ob.import_date::text, NULL, 'OB-' || LPAD(ob.id::text, 6, '0'), 'OB', 'ยอดยกมา', 'Opening balance',
             w.warehouse_code, l.location_code, od.qty::numeric, 0, NULL, NULL,
             NULL, NULL, NULL, NULL, NULL, NULL, 'OPBAL'
        FROM im_opening_balance_batch_detail od
        JOIN im_opening_balance_batch ob ON ob.id = od.batch_id AND ob.reversed_at IS NULL
        LEFT JOIN im_warehouse w ON w.id = od.warehouse_id
        LEFT JOIN im_location l ON l.id = od.location_id
       WHERE od.item_id = $1 AND od.lot_no = $2
    ) m ORDER BY m.doc_date, (m.src = 'TRF_IN'), m.header_id NULLS FIRST, m.line_no`, [itemId, lotNo])).rows;

// GET /im_lot_trace_report?lot_no=&item_id=  หรือ  ?serial_no=&item_id=
const getTraceReport = async (req, res) => {
    try {
        await ensure(req.dbPool);
        await ensureOpeningTables(req.dbPool); // ยอดยกมาที่นำเข้า (ตารางอาจยังไม่ถูกสร้าง)
        const q = req.query;
        const lotNo = String(q.lot_no || '').trim();
        const serialNo = String(q.serial_no || '').trim();
        const itemId = Number(q.item_id) || null;
        if (!lotNo && !serialNo) return res.status(400).json({ message: 'ระบุเลขล็อต หรือซีเรียล', message_en: 'Enter a lot or serial number' });

        if (serialNo) {
            const serials = (await req.dbPool.query(`
                SELECT s.id, s.item_id, i.item_code, i.item_name_th, i.item_name_en, s.serial_no, s.status, s.lot_no
                  FROM im_serial s JOIN im_item i ON i.id = s.item_id
                 WHERE s.serial_no ILIKE $1 AND ($2::int IS NULL OR s.item_id = $2::int)
                 ORDER BY i.item_code LIMIT 50`, [serialNo, itemId])).rows;
            const out = [];
            for (const s of serials) {
                const moves = (await req.dbPool.query(`
                    SELECT t.doc_date::text AS doc_date, t.id AS header_id, t.doc_no, d.sys_doc_type, d.doc_name_thai, d.doc_name_eng,
                           fw.warehouse_code AS from_warehouse_code, tw.warehouse_code AS to_warehouse_code, m.from_status, m.to_status,
                           v.vendor_code, v.vendor_name_th, v.vendor_name_en, cu.customer_code, cu.customer_name_th, cu.customer_name_en
                      FROM im_serial_movement m JOIN im_transaction t ON t.id = m.header_id JOIN sa_module_document d ON d.id = t.doc_id
                      LEFT JOIN im_warehouse fw ON fw.id = m.from_warehouse_id LEFT JOIN im_warehouse tw ON tw.id = m.to_warehouse_id
                      LEFT JOIN ap_vendor v ON v.id = t.vendor_id LEFT JOIN ar_customer cu ON cu.id = t.customer_id
                     WHERE m.serial_id = $1 ORDER BY m.id`, [s.id])).rows;
                out.push({ kind: 'SERIAL', ...s, moves });
            }
            return res.json({ mode: 'SERIAL', results: out });
        }

        // ล็อต: เลขล็อตเรา หรือเลขล็อตผู้ขาย (ล็อตเดียวกันอาจมีหลายสินค้า)
        const lots = (await req.dbPool.query(`
            SELECT lt.id, lt.item_id, i.item_code, i.item_name_th, i.item_name_en, lt.lot_no, lt.vendor_lot_no,
                   lt.mfg_date::text AS mfg_date, lt.expiry_date::text AS expiry_date, lt.status, u.uom_code AS base_uom_code, u.uom_name_th AS base_uom_name_th, u.uom_name_en AS base_uom_name_en
              FROM im_lot lt JOIN im_item i ON i.id = lt.item_id LEFT JOIN im_uom u ON u.id = i.base_uom_id
             WHERE (lt.lot_no ILIKE $1 OR lt.vendor_lot_no ILIKE $1) AND ($2::int IS NULL OR lt.item_id = $2::int)
             ORDER BY i.item_code, lt.lot_no LIMIT 50`, [lotNo, itemId])).rows;
        const results = [];
        for (const lt of lots) {
            const moves = await lotMoves(req.dbPool, lt.item_id, lt.lot_no);
            const moIds = (src) => [...new Set(moves.filter((m) => m.sys_doc_type === src && m.ref_mo_id).map((m) => m.ref_mo_id))];
            // ไปข้างหน้า: ล็อตนี้ถูกเบิกเข้าใบสั่งผลิต ('90') → ผลผลิตที่รับเข้าจากใบสั่งผลิตเดียวกัน ('95')
            const usedIn = moIds('90');
            const producedLots = usedIn.length ? (await req.dbPool.query(`
                SELECT mo.doc_no AS mo_no, i.item_code, i.item_name_th, i.item_name_en, dt.lot_no, SUM(dt.qty)::numeric AS qty
                  FROM im_transaction_detail dt JOIN im_transaction t ON t.id = dt.header_id AND t.status IN ${POSTED}
                  JOIN sa_module_document d ON d.id = t.doc_id AND d.sys_doc_type = '95'
                  JOIN im_item i ON i.id = dt.item_id LEFT JOIN mo_header mo ON mo.id = t.ref_mo_id
                 WHERE t.ref_mo_id = ANY($1::int[])
                 GROUP BY mo.doc_no, i.item_code, i.item_name_th, i.item_name_en, dt.lot_no ORDER BY mo.doc_no, i.item_code`, [usedIn])).rows : [];
            // ย้อนกลับ: ล็อตนี้ผลิตจากใบสั่งผลิต ('95') → วัตถุดิบที่เบิกเข้าใบสั่งผลิตเดียวกัน ('90')
            const madeBy = moIds('95');
            const componentLots = madeBy.length ? (await req.dbPool.query(`
                SELECT mo.doc_no AS mo_no, i.item_code, i.item_name_th, i.item_name_en, dt.lot_no, -SUM(dt.qty)::numeric AS qty
                  FROM im_transaction_detail dt JOIN im_transaction t ON t.id = dt.header_id AND t.status IN ${POSTED}
                  JOIN sa_module_document d ON d.id = t.doc_id AND d.sys_doc_type = '90'
                  JOIN im_item i ON i.id = dt.item_id LEFT JOIN mo_header mo ON mo.id = t.ref_mo_id
                 WHERE t.ref_mo_id = ANY($1::int[])
                 GROUP BY mo.doc_no, i.item_code, i.item_name_th, i.item_name_en, dt.lot_no ORDER BY mo.doc_no, i.item_code`, [madeBy])).rows : [];
            results.push({ kind: 'LOT', ...lt, moves: moves.map((m) => ({ ...m, qty: Number(m.qty) })),
                produced_lots: producedLots.map((x) => ({ ...x, qty: Number(x.qty) })),
                component_lots: componentLots.map((x) => ({ ...x, qty: Number(x.qty) })) });
        }
        res.json({ mode: 'LOT', results });
    } catch (err) {
        console.error('im_lot_trace_report:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { getExpiryReport, getTraceReport };
