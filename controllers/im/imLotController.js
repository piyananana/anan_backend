// controllers/im/imLotController.js — หน้าจอข้อมูลล็อต (ImLotScreen) — lot/serial ขั้นที่ 1 (user 2026-12-05)
// ล็อตถูกสร้างอัตโนมัติตอนรับเข้าครั้งแรก (utils/imLot.registerLotReceipt) — หน้านี้แก้วันผลิต/วันหมดอายุ/ล็อตผู้ขาย/หมายเหตุ
// และเปลี่ยนสถานะ ปกติ / กักกัน / ระงับใช้ (ต้องมีเหตุผล เก็บประวัติใน im_lot_status_log)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const LOT = require('../../utils/imLot');
const { ymd } = require('../../utils/dateUtil');

const ensure = async (db) => {
    await require('./imItemController').ensureImItemTable(db);
    await require('./imStockBalanceController').ensureImStockBalanceTable(db);
    await LOT.ensureLotSchema(db);
};

const LIST_SQL = `
    SELECT lt.id, lt.item_id, i.item_code, i.item_name_th, i.item_name_en, lt.lot_no,
           lt.mfg_date::text AS mfg_date, lt.expiry_date::text AS expiry_date, lt.vendor_lot_no, lt.status, lt.status_reason,
           lt.remark, lt.first_doc_no, lt.created_at, lt.created_by, lt.updated_at, lt.updated_by,
           i.is_expiry_controlled, i.min_remaining_shelf_days, i.shelf_life_days,
           u.uom_code AS base_uom_code, u.uom_name_th AS base_uom_name_th, u.uom_name_en AS base_uom_name_en,
           COALESCE(b.qty, 0) AS qty_on_hand, COALESCE(b.value, 0) AS stock_value, COALESCE(b.wh_count, 0) AS warehouse_count,
           CASE WHEN lt.expiry_date IS NULL THEN NULL ELSE (lt.expiry_date - CURRENT_DATE) END AS days_left
      FROM im_lot lt
      JOIN im_item i ON i.id = lt.item_id
      LEFT JOIN im_uom u ON u.id = i.base_uom_id
      LEFT JOIN (SELECT item_id, lot_no, SUM(qty_on_hand) AS qty, SUM(qty_on_hand * avg_unit_cost) AS value,
                        COUNT(DISTINCT warehouse_id) FILTER (WHERE qty_on_hand <> 0) AS wh_count
                   FROM im_stock_balance WHERE lot_no IS NOT NULL GROUP BY item_id, lot_no) b
             ON b.item_id = lt.item_id AND b.lot_no = lt.lot_no`;

// GET /im_lot?search=&status=&expiry=expired|near|none|all&stock=onhand|all&item_id=
const fetchRows = async (req, res) => {
    try {
        await ensure(req.dbPool);
        const q = req.query;
        const where = [], params = [];
        const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
        if (q.search) add(`(lt.lot_no ILIKE ? OR i.item_code ILIKE $${params.length + 1} OR i.item_name_th ILIKE $${params.length + 1} OR COALESCE(i.item_name_en,'') ILIKE $${params.length + 1} OR COALESCE(lt.vendor_lot_no,'') ILIKE $${params.length + 1})`, `%${q.search}%`);
        if (q.item_id) add('lt.item_id = ?', Number(q.item_id));
        if (LOT.LOT_STATUSES.includes(q.status)) add('lt.status = ?', q.status);
        if (q.expiry === 'expired') where.push('lt.expiry_date < CURRENT_DATE');
        else if (q.expiry === 'near') where.push(`lt.expiry_date >= CURRENT_DATE AND lt.expiry_date < CURRENT_DATE + COALESCE(NULLIF(i.min_remaining_shelf_days, 0), 90)`);
        else if (q.expiry === 'none') where.push('lt.expiry_date IS NULL');
        if (q.stock !== 'all') where.push('COALESCE(b.qty, 0) <> 0');
        const rows = (await req.dbPool.query(`${LIST_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY lt.expiry_date NULLS LAST, i.item_code, lt.lot_no LIMIT 2000`, params)).rows;
        res.json(rows);
    } catch (err) {
        console.error('im_lot fetchRows:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// GET /im_lot/:id → ล็อต + ยอดคงเหลือแยกคลัง/ตำแหน่ง + ประวัติสถานะ + เอกสารที่เคลื่อนไหว (ล่าสุด 100)
const fetchRow = async (req, res) => {
    try {
        await ensure(req.dbPool);
        const lot = (await req.dbPool.query(`${LIST_SQL} WHERE lt.id = $1`, [req.params.id])).rows[0];
        if (!lot) return res.status(404).json({ message: 'ไม่พบล็อต', message_en: 'Lot not found' });
        const [balances, log, docs] = await Promise.all([
            req.dbPool.query(`
                SELECT b.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, b.location_id, l.location_code,
                       b.qty_on_hand, b.avg_unit_cost
                  FROM im_stock_balance b JOIN im_warehouse w ON w.id = b.warehouse_id
                  LEFT JOIN im_location l ON l.id = b.location_id
                 WHERE b.item_id = $1 AND b.lot_no = $2 AND b.qty_on_hand <> 0
                 ORDER BY w.warehouse_code, l.location_code NULLS FIRST`, [lot.item_id, lot.lot_no]),
            req.dbPool.query(`SELECT old_status, new_status, reason, changed_by, changed_at FROM im_lot_status_log WHERE lot_id = $1 ORDER BY changed_at DESC, id DESC`, [lot.id]),
            req.dbPool.query(`
                SELECT t.id, t.doc_no, t.doc_date::text AS doc_date, t.status, d.doc_code, d.sys_doc_type,
                       d.doc_name_thai, d.doc_name_eng, w.warehouse_code, dt.qty
                  FROM im_transaction_detail dt JOIN im_transaction t ON t.id = dt.header_id
                  JOIN sa_module_document d ON d.id = t.doc_id
                  LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
                 WHERE dt.item_id = $1 AND dt.lot_no = $2 AND t.status <> 'Void'
                 ORDER BY t.doc_date DESC, t.id DESC LIMIT 100`, [lot.item_id, lot.lot_no]).catch(() => ({ rows: [] })),
        ]);
        res.json({ ...lot, balances: balances.rows, status_log: log.rows, documents: docs.rows });
    } catch (err) {
        console.error('im_lot fetchRow:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// PUT /im_lot/:id { mfg_date, expiry_date, vendor_lot_no, remark, status, status_reason }
const updateRow = async (req, res) => {
    const b = req.body || {};
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await ensure(client);
        await client.query('BEGIN');
        const cur = (await client.query(`SELECT lt.*, i.is_expiry_controlled, i.item_code FROM im_lot lt JOIN im_item i ON i.id = lt.item_id WHERE lt.id = $1 FOR UPDATE OF lt`,
            [req.params.id])).rows[0];
        if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'ไม่พบล็อต', message_en: 'Lot not found' }); }
        const bad = (th, en) => { const e = new Error(th); e.status = 400; e.en = en; throw e; };
        const mfg = b.mfg_date ? ymd(b.mfg_date) : null;
        const exp = b.expiry_date ? ymd(b.expiry_date) : null;
        if (mfg && exp && exp < mfg) bad('วันหมดอายุต้องไม่ก่อนวันผลิต', 'Expiry date cannot be before the manufacturing date');
        if (cur.is_expiry_controlled && !exp) bad(`${cur.item_code} ควบคุมวันหมดอายุ ต้องระบุวันหมดอายุ`, `${cur.item_code} is expiry-controlled; an expiry date is required`);
        const status = b.status || cur.status;
        if (!LOT.LOT_STATUSES.includes(status)) bad('สถานะไม่ถูกต้อง', 'Invalid status');
        const reason = String(b.status_reason || '').trim();
        if (status !== cur.status && !reason) bad('เปลี่ยนสถานะต้องระบุเหตุผล', 'A reason is required to change the status');
        await client.query(`
            UPDATE im_lot SET mfg_date = $1, expiry_date = $2, vendor_lot_no = $3, remark = $4,
                   status = $5::varchar, status_reason = CASE WHEN $5::varchar = 'NORMAL' THEN NULL WHEN $5::varchar <> status THEN $6 ELSE status_reason END,
                   updated_at = NOW(), updated_by = $7
             WHERE id = $8`,
        [mfg, exp, String(b.vendor_lot_no || '').trim() || null, String(b.remark || '').trim() || null, status, reason || null, userName, cur.id]);
        if (status !== cur.status) {
            await client.query(`INSERT INTO im_lot_status_log (lot_id, old_status, new_status, reason, changed_by) VALUES ($1, $2, $3, $4, $5)`,
                [cur.id, cur.status, status, reason, userName]);
        }
        await client.query('COMMIT');
        req.params.id = String(cur.id);
        return fetchRow(req, res);
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        if (err.status) return res.status(err.status).json({ message: err.message, message_en: err.en });
        console.error('im_lot updateRow:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    } finally { client.release(); }
};

// GET /im_lot/available?item_id=&warehouse_id=&doc_date=&sys_doc_type=&location_id=
// ล็อตที่มีของในคลัง (แยกตำแหน่ง) สำหรับเลือก/จัดล็อตตอนจ่ายออก (lot/serial ขั้นที่ 2) เรียง FEFO: วันหมดอายุก่อน → รับเข้าก่อน
// usable = ใช้กับประเภทเอกสารนี้ได้ (ส่งลูกค้า/เบิกเข้าผลิต: ห้ามหมดอายุ/กักกัน/ระงับ) · near = เหลืออายุน้อยกว่าขั้นต่ำส่งลูกค้า
const fetchAvailable = async (req, res) => {
    try {
        await ensure(req.dbPool);
        const itemId = Number(req.query.item_id), whId = Number(req.query.warehouse_id);
        if (!itemId || !whId) return res.status(400).json({ message: 'item_id และ warehouse_id จำเป็น', message_en: 'item_id and warehouse_id are required' });
        const docDate = ymd(req.query.doc_date) || ymd(new Date());
        const sdt = String(req.query.sys_doc_type || '');
        const restricted = LOT.RESTRICTED_OUT_TYPES.includes(sdt);
        const customer = LOT.CUSTOMER_OUT_TYPES.includes(sdt);
        const locId = Number(req.query.location_id) || null;
        const rows = (await req.dbPool.query(`
            SELECT b.location_id, l.location_code, b.lot_no, b.qty_on_hand, b.avg_unit_cost,
                   lt.id AS lot_id, lt.mfg_date::text AS mfg_date, lt.expiry_date::text AS expiry_date, COALESCE(lt.status, 'NORMAL') AS status,
                   lt.status_reason, CASE WHEN lt.expiry_date IS NULL THEN NULL ELSE (lt.expiry_date - $3::date) END AS days_left,
                   i.min_remaining_shelf_days,
                   (SELECT MIN(y.layer_date)::text FROM im_stock_layer y WHERE y.item_id = b.item_id AND y.warehouse_id = b.warehouse_id
                       AND y.remaining_qty > 0 AND COALESCE(y.location_id, 0) = COALESCE(b.location_id, 0) AND y.lot_no = b.lot_no) AS first_date
              FROM im_stock_balance b
              JOIN im_item i ON i.id = b.item_id
              LEFT JOIN im_location l ON l.id = b.location_id
              LEFT JOIN im_lot lt ON lt.item_id = b.item_id AND lt.lot_no = b.lot_no
             WHERE b.item_id = $1 AND b.warehouse_id = $2 AND b.qty_on_hand > 0 AND COALESCE(b.lot_no, '') <> ''
               AND ($4::int IS NULL OR b.location_id = $4::int)
             ORDER BY lt.expiry_date NULLS LAST, first_date NULLS LAST, b.lot_no, l.location_code NULLS FIRST`,
        [itemId, whId, docDate, locId])).rows;
        const out = rows.map((r) => {
            const left = r.days_left == null ? null : Number(r.days_left);
            let usable = true, reason = null;
            if (restricted && r.status !== 'NORMAL') { usable = false; reason = r.status; }
            else if (restricted && left != null && left < 0) { usable = false; reason = 'EXPIRED'; }
            const min = Number(r.min_remaining_shelf_days) || 0;
            return { ...r, qty_on_hand: Number(r.qty_on_hand), days_left: left, usable, reason,
                near: usable && customer && left != null && min > 0 && left < min };
        });
        res.json(out);
    } catch (err) {
        console.error('im_lot fetchAvailable:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchRows, fetchRow, updateRow, fetchAvailable };
