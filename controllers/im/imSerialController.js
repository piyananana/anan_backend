// controllers/im/imSerialController.js — ทะเบียนซีเรียล (ImSerialScreen) + ซีเรียลที่อยู่ในคลังสำหรับเลือกตอนจ่ายออก
// lot/serial ขั้นที่ 3 (user 2026-12-05) — อ่านอย่างเดียว ซีเรียลเปลี่ยนสถานะผ่านการ Post เอกสาร IM เท่านั้น (utils/imSerial)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const SER = require('../../utils/imSerial');

const ensure = async (db) => {
    await require('./imTransactionController').ensureImTransactionTable(db);
    await SER.ensureSerialSchema(db);
};

const LIST_SQL = `
    SELECT s.id, s.item_id, i.item_code, i.item_name_th, i.item_name_en, s.serial_no, s.status, s.lot_no,
           s.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, s.location_id, l.location_code,
           s.created_at, s.updated_at,
           lt.doc_no AS last_doc_no, lt.doc_date::text AS last_doc_date, ld.doc_name_thai AS last_doc_name_thai, ld.doc_name_eng AS last_doc_name_eng,
           c.customer_code, c.customer_name_th, c.customer_name_en,
           ft.doc_no AS first_doc_no, ft.doc_date::text AS first_doc_date, v.vendor_code, v.vendor_name_th, v.vendor_name_en
      FROM im_serial s
      JOIN im_item i ON i.id = s.item_id
      LEFT JOIN im_warehouse w ON w.id = s.warehouse_id
      LEFT JOIN im_location l ON l.id = s.location_id
      LEFT JOIN im_transaction lt ON lt.id = s.last_header_id
      LEFT JOIN sa_module_document ld ON ld.id = lt.doc_id
      LEFT JOIN ar_customer c ON c.id = lt.customer_id
      LEFT JOIN im_transaction ft ON ft.id = s.first_header_id
      LEFT JOIN ap_vendor v ON v.id = ft.vendor_id`;

// GET /im_serial?search=&status=&item_id=&warehouse_id=
const fetchRows = async (req, res) => {
    try {
        await ensure(req.dbPool);
        const q = req.query, where = [], params = [];
        const add = (sql, v) => { params.push(v); where.push(sql.split('?').join(`$${params.length}`)); };
        if (q.search) add(`(s.serial_no ILIKE ? OR i.item_code ILIKE ? OR i.item_name_th ILIKE ? OR COALESCE(i.item_name_en,'') ILIKE ? OR COALESCE(c.customer_name_th,'') ILIKE ? OR COALESCE(lt.doc_no,'') ILIKE ?)`, `%${q.search}%`);
        if (q.status) add('s.status = ?', String(q.status));
        if (q.item_id) add('s.item_id = ?', Number(q.item_id));
        if (q.warehouse_id) add('s.warehouse_id = ?', Number(q.warehouse_id));
        const rows = (await req.dbPool.query(`${LIST_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY s.updated_at DESC, s.id DESC LIMIT 2000`, params)).rows;
        res.json(rows);
    } catch (err) {
        console.error('im_serial fetchRows:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// GET /im_serial/available?item_id=&warehouse_id=&lot_no= — ซีเรียลที่อยู่ในคลังนี้ (เลือกตอนจ่ายออก)
const fetchAvailable = async (req, res) => {
    try {
        await ensure(req.dbPool);
        const itemId = Number(req.query.item_id), whId = Number(req.query.warehouse_id);
        if (!itemId || !whId) return res.status(400).json({ message: 'item_id และ warehouse_id จำเป็น', message_en: 'item_id and warehouse_id are required' });
        const lot = String(req.query.lot_no || '').trim() || null;
        const rows = (await req.dbPool.query(`
            SELECT s.serial_no, s.lot_no, s.location_id, l.location_code
              FROM im_serial s LEFT JOIN im_location l ON l.id = s.location_id
             WHERE s.item_id = $1 AND s.warehouse_id = $2 AND s.status = 'IN_STOCK' AND ($3::text IS NULL OR s.lot_no = $3)
             ORDER BY s.updated_at, s.serial_no`, [itemId, whId, lot])).rows;
        res.json(rows);
    } catch (err) {
        console.error('im_serial fetchAvailable:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// GET /im_serial/:id → ซีเรียล + ประวัติการเคลื่อนไหว (เอกสาร คลัง สถานะ คู่ค้า)
const fetchRow = async (req, res) => {
    try {
        await ensure(req.dbPool);
        const row = (await req.dbPool.query(`${LIST_SQL} WHERE s.id = $1`, [req.params.id])).rows[0];
        if (!row) return res.status(404).json({ message: 'ไม่พบซีเรียล', message_en: 'Serial not found' });
        const moves = (await req.dbPool.query(`
            SELECT m.id, m.from_status, m.to_status, m.created_at, t.id AS header_id, t.doc_no, t.doc_date::text AS doc_date, t.status AS doc_status,
                   d.doc_name_thai, d.doc_name_eng, d.sys_doc_type,
                   fw.warehouse_code AS from_warehouse_code, tw.warehouse_code AS to_warehouse_code, m.to_lot_no,
                   c.customer_code, c.customer_name_th, c.customer_name_en, v.vendor_code, v.vendor_name_th, v.vendor_name_en
              FROM im_serial_movement m
              JOIN im_transaction t ON t.id = m.header_id
              JOIN sa_module_document d ON d.id = t.doc_id
              LEFT JOIN im_warehouse fw ON fw.id = m.from_warehouse_id
              LEFT JOIN im_warehouse tw ON tw.id = m.to_warehouse_id
              LEFT JOIN ar_customer c ON c.id = t.customer_id
              LEFT JOIN ap_vendor v ON v.id = t.vendor_id
             WHERE m.serial_id = $1 ORDER BY m.id`, [row.id])).rows;
        res.json({ ...row, movements: moves });
    } catch (err) {
        console.error('im_serial fetchRow:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchRows, fetchAvailable, fetchRow };
