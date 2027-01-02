// utils/imSerial.js — ทะเบียนซีเรียล (lot/serial ขั้นที่ 3, user 2026-12-05 — project_lot_serial_help_design ข้อ 1ก / 6ง)
//   - im_serial: สถานะปัจจุบันของซีเรียลแต่ละตัว (ในคลัง / ขายแล้ว / เบิกแล้ว / ใช้ผลิต / คืนผู้ขาย / ออกอื่น) + คลัง ตำแหน่ง ล็อต
//   - im_serial_movement: ประวัติต่อเอกสาร (ค่าก่อน/หลัง) — ถอยเอกสารคืนสถานะจากตารางนี้
//   - im_transaction_detail_serial: ซีเรียลของบรรทัด (สินค้าติดตามซีเรียลที่ต้นทุนไม่ใช่ SPECIFIC — 1 บรรทัดหลายซีเรียล
//     จำนวนซีเรียล = จำนวนหน่วยหลัก) สินค้า SPECIFIC ยังใช้ im_transaction_detail.serial_no 1 ตัวต่อบรรทัดเหมือนเดิม
//   - ไม่บังคับซีเรียลใน ปรับยอดจากตรวจนับ ('80') เปลี่ยนราคา ('85') เบิก/รับผลิต ('90'/'95') — ถ้าส่งซีเรียลมาก็บันทึกให้
'use strict';
const { makeEnsureOnce } = require('./schemaOnce');

const SKIP_REQUIRE_TYPES = ['80', '85', '90', '95'];
const OUT_STATUS = {
    30: 'SOLD', 31: 'SOLD', 32: 'SOLD', 33: 'SOLD', 45: 'SOLD',
    60: 'ISSUED', 90: 'CONSUMED', 15: 'RETURNED', 16: 'RETURNED', 20: 'RETURNED',
};
const STATUS_TH = { IN_STOCK: 'อยู่ในคลัง', SOLD: 'ขายแล้ว', ISSUED: 'เบิกแล้ว', CONSUMED: 'ใช้ผลิตแล้ว', RETURNED: 'คืนผู้ขายแล้ว', OUT: 'ออกจากคลังแล้ว' };

const ensureSerialSchemaOnce = makeEnsureOnce(
    [['im_serial', 'last_header_id'], ['im_serial_movement', 'to_status'], ['im_transaction_detail_serial', 'serial_no']],
    async (db) => {
        await db.query(`
            CREATE TABLE IF NOT EXISTS im_serial (
                id              SERIAL PRIMARY KEY,
                item_id         INT NOT NULL REFERENCES im_item(id) ON DELETE CASCADE,
                serial_no       VARCHAR(100) NOT NULL,
                status          VARCHAR(20) NOT NULL DEFAULT 'IN_STOCK',
                warehouse_id    INT,
                location_id     INT,
                lot_no          VARCHAR(50),
                last_header_id  INT,
                first_header_id INT,
                created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                UNIQUE (item_id, serial_no)
            );
            CREATE INDEX IF NOT EXISTS ix_im_serial_serial_no ON im_serial (serial_no);
            CREATE TABLE IF NOT EXISTS im_serial_movement (
                id              SERIAL PRIMARY KEY,
                serial_id       INT NOT NULL REFERENCES im_serial(id) ON DELETE CASCADE,
                header_id       INT NOT NULL,
                detail_id       INT,
                from_status     VARCHAR(20),
                from_warehouse_id INT, from_location_id INT, from_lot_no VARCHAR(50), from_last_header_id INT,
                to_status       VARCHAR(20) NOT NULL,
                to_warehouse_id INT, to_location_id INT, to_lot_no VARCHAR(50),
                created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS ix_im_serial_movement_serial_id ON im_serial_movement (serial_id);
            CREATE INDEX IF NOT EXISTS ix_im_serial_movement_header_id ON im_serial_movement (header_id);
            CREATE TABLE IF NOT EXISTS im_transaction_detail_serial (
                id          SERIAL PRIMARY KEY,
                detail_id   INT NOT NULL REFERENCES im_transaction_detail(id) ON DELETE CASCADE,
                serial_no   VARCHAR(100) NOT NULL,
                UNIQUE (detail_id, serial_no)
            );
            CREATE INDEX IF NOT EXISTS ix_im_transaction_detail_serial_detail_id ON im_transaction_detail_serial (detail_id);
        `);
        // ซีเรียลของสินค้า SPECIFIC ที่ยังอยู่ในคลัง (ชั้นต้นทุนคงเหลือ) — ลงทะเบียนให้
        await db.query(`
            INSERT INTO im_serial (item_id, serial_no, status, warehouse_id, location_id, lot_no, first_header_id, last_header_id)
            SELECT DISTINCT ON (l.item_id, l.serial_no) l.item_id, l.serial_no, 'IN_STOCK', l.warehouse_id, l.location_id, l.lot_no, l.source_doc_id, l.source_doc_id
              FROM im_stock_layer l
             WHERE l.serial_no IS NOT NULL AND l.remaining_qty > 0
             ORDER BY l.item_id, l.serial_no, l.id DESC
            ON CONFLICT (item_id, serial_no) DO NOTHING`);
    },
);

// ต้องมี im_item + im_transaction_detail ก่อน (ฐานข้อมูลใหม่) — ยังไม่มี = ยังสร้างไม่ได้และไม่จำว่าทำแล้ว
const ensureSerialSchema = async (db) => {
    const r = (await db.query(`SELECT to_regclass('public.im_item') AS a, to_regclass('public.im_transaction_detail') AS b, to_regclass('public.im_stock_layer') AS c`)).rows[0];
    if (!r.a || !r.b || !r.c) return;
    await ensureSerialSchemaOnce(db);
};

const serialError = (message, code) => Object.assign(new Error(message), { status: 400, code });

const normList = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map((s) => String(s ?? '').trim()).filter(Boolean))];

/** ซีเรียลของบรรทัด (ตามลำดับบรรทัดที่ส่งมา) — details[i].serials */
const saveLineSerials = async (client, headerId, details) => {
    if (!Array.isArray(details) || !details.some((d) => Array.isArray(d.serials) && d.serials.length)) return;
    const ids = (await client.query(`SELECT id FROM im_transaction_detail WHERE header_id = $1 ORDER BY line_no`, [headerId])).rows;
    for (let i = 0; i < details.length && i < ids.length; i++) {
        const list = normList(details[i].serials);
        if (!list.length) continue;
        await client.query(`INSERT INTO im_transaction_detail_serial (detail_id, serial_no) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`,
            [ids[i].id, list]);
    }
};

const sysTypeOf = async (client, headerId) => (await client.query(
    `SELECT d.sys_doc_type FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1`, [headerId]
)).rows[0]?.sys_doc_type || '';

/** บันทึก/Post: สินค้าติดตามซีเรียล (ไม่ใช่ SPECIFIC) จำนวนซีเรียล = จำนวนหน่วยหลักที่ขยับ · ซีเรียลซ้ำในเอกสาร */
const assertSerialsOnLines = async (client, headerId, sysDocType = null) => {
    if (sysDocType == null) sysDocType = await sysTypeOf(client, headerId);
    const rows = (await client.query(`
        SELECT d.id, d.line_no, i.item_code, i.costing_method, ABS(COALESCE(d.counted_qty, 0) - COALESCE(d.system_qty, 0)) AS qty,
               COALESCE((SELECT array_agg(s.serial_no ORDER BY s.id) FROM im_transaction_detail_serial s WHERE s.detail_id = d.id), '{}') AS serials
          FROM im_transaction_detail d JOIN im_item i ON i.id = d.item_id
         WHERE d.header_id = $1 AND i.is_serial_tracked AND NOT COALESCE(d.is_non_stock, FALSE)
         ORDER BY d.line_no`, [headerId])).rows;
    const seen = new Map();
    for (const r of rows) {
        for (const s of r.serials) {
            const k = `${r.item_code}|${s}`;
            if (seen.has(k)) throw serialError(`${r.item_code} ซีเรียล ${s} ซ้ำในเอกสาร (บรรทัด ${seen.get(k)} และ ${r.line_no})`, 'SERIAL_DUP');
            seen.set(k, r.line_no);
        }
        if (r.costing_method === 'SPECIFIC' || SKIP_REQUIRE_TYPES.includes(sysDocType)) continue;
        const qty = Number(r.qty);
        if (qty < 0.000001) continue;
        if (Math.abs(qty - Math.round(qty)) > 0.000001) {
            throw serialError(`${r.item_code} บรรทัด ${r.line_no}: สินค้าติดตามซีเรียลต้องมีจำนวนเป็นจำนวนเต็มของหน่วยหลัก`, 'SERIAL_COUNT');
        }
        if (r.serials.length !== Math.round(qty)) {
            throw serialError(`${r.item_code} บรรทัด ${r.line_no}: ต้องระบุซีเรียล ${Math.round(qty)} ตัว (ระบุแล้ว ${r.serials.length})`, 'SERIAL_COUNT');
        }
    }
};

const recordMove = async (client, cur, to, { headerId, detailId }) => {
    await client.query(`
        INSERT INTO im_serial_movement (serial_id, header_id, detail_id, from_status, from_warehouse_id, from_location_id, from_lot_no, from_last_header_id,
                                        to_status, to_warehouse_id, to_location_id, to_lot_no)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [cur.id, headerId, detailId || null, cur.status ?? null, cur.warehouse_id ?? null, cur.location_id ?? null, cur.lot_no ?? null, cur.last_header_id ?? null,
        to.status, to.warehouse_id ?? null, to.location_id ?? null, to.lot_no ?? null]);
    await client.query(`UPDATE im_serial SET status = $1, warehouse_id = $2, location_id = $3, lot_no = $4, last_header_id = $5, updated_at = NOW() WHERE id = $6`,
        [to.status, to.warehouse_id ?? null, to.location_id ?? null, to.lot_no ?? null, headerId, cur.id]);
};

/**
 * Post บรรทัด: ขยับสถานะซีเรียล — รับเข้า (variance > 0): ต้องไม่อยู่ในคลังอยู่แล้ว / จ่ายออก: ต้องอยู่ในคลังนี้ (และล็อตตรงกัน)
 * transfer = { toWarehouseId, toLocationId } สำหรับโอน ('70')
 */
const applySerialMovement = async (client, { headerId, sysDocType, item, d, warehouseId, direction, transfer = null }) => {
    if (!item.is_serial_tracked || d.is_non_stock) return;
    let list;
    if (item.costing_method === 'SPECIFIC') list = d.serial_no ? [String(d.serial_no).trim()] : [];
    else list = (await client.query(`SELECT serial_no FROM im_transaction_detail_serial WHERE detail_id = $1 ORDER BY id`, [d.id])).rows.map((r) => r.serial_no);
    if (!list.length || !direction) return;
    for (const sn of list) {
        let cur = (await client.query(`SELECT * FROM im_serial WHERE item_id = $1 AND serial_no = $2 FOR UPDATE`, [item.id, sn])).rows[0];
        if (direction > 0) {
            if (cur && cur.status === 'IN_STOCK') {
                throw serialError(`${item.item_code} ซีเรียล ${sn} อยู่ในคลังแล้ว รับเข้าซ้ำไม่ได้`, 'SERIAL_IN_STOCK');
            }
            if (!cur) {
                cur = (await client.query(`INSERT INTO im_serial (item_id, serial_no, status, first_header_id) VALUES ($1, $2, 'NEW', $3) RETURNING *`,
                    [item.id, sn, headerId])).rows[0];
                cur.status = null; // movement: ก่อนหน้านี้ยังไม่มีในทะเบียน (ถอยแล้วลบทิ้ง)
            }
            await recordMove(client, cur, { status: 'IN_STOCK', warehouse_id: warehouseId, location_id: d.location_id, lot_no: d.lot_no || null }, { headerId, detailId: d.id });
        } else {
            if (!cur || cur.status !== 'IN_STOCK' || Number(cur.warehouse_id) !== Number(warehouseId)) {
                const where = !cur ? 'ไม่มีในทะเบียน' : cur.status !== 'IN_STOCK' ? (STATUS_TH[cur.status] || cur.status) : 'อยู่คลังอื่น';
                throw serialError(`${item.item_code} ซีเรียล ${sn} ไม่อยู่ในคลังนี้ (${where})`, 'SERIAL_NOT_IN_STOCK');
            }
            if (item.is_lot_tracked && d.lot_no && cur.lot_no && cur.lot_no !== d.lot_no) {
                throw serialError(`${item.item_code} ซีเรียล ${sn} อยู่ในล็อต ${cur.lot_no} ไม่ใช่ล็อต ${d.lot_no}`, 'SERIAL_LOT_MISMATCH');
            }
            const to = transfer
                ? { status: 'IN_STOCK', warehouse_id: transfer.toWarehouseId, location_id: transfer.toLocationId, lot_no: cur.lot_no }
                : { status: OUT_STATUS[Number(sysDocType)] || 'OUT', warehouse_id: cur.warehouse_id, location_id: cur.location_id, lot_no: cur.lot_no };
            await recordMove(client, cur, to, { headerId, detailId: d.id });
        }
    }
};

/** ถอย/ยกเลิกเอกสาร: คืนสถานะซีเรียลตามประวัติของเอกสารนี้ (ล่าสุดก่อน) — ซีเรียลที่ถูกเอกสารอื่นใช้ต่อแล้วถอยไม่ได้ */
const reverseSerialMovements = async (client, headerId) => {
    if (!(await client.query(`SELECT to_regclass('public.im_serial_movement') AS t`)).rows[0].t) return;
    const moves = (await client.query(`
        SELECT m.*, s.serial_no, s.last_header_id AS cur_last, i.item_code
          FROM im_serial_movement m JOIN im_serial s ON s.id = m.serial_id JOIN im_item i ON i.id = s.item_id
         WHERE m.header_id = $1 ORDER BY m.id DESC`, [headerId])).rows;
    for (const m of moves) {
        if (Number(m.cur_last) !== Number(headerId)) {
            throw serialError(`${m.item_code} ซีเรียล ${m.serial_no} ถูกใช้ในเอกสารอื่นหลังจากนี้แล้ว — ถอยเอกสารนั้นก่อน`, 'SERIAL_USED_LATER');
        }
        if (m.from_status == null) {
            await client.query(`DELETE FROM im_serial WHERE id = $1`, [m.serial_id]);
            continue;
        }
        await client.query(`UPDATE im_serial SET status = $1, warehouse_id = $2, location_id = $3, lot_no = $4, last_header_id = $5, updated_at = NOW() WHERE id = $6`,
            [m.from_status, m.from_warehouse_id, m.from_location_id, m.from_lot_no, m.from_last_header_id, m.serial_id]);
    }
    await client.query(`DELETE FROM im_serial_movement WHERE header_id = $1`, [headerId]);
};

module.exports = {
    STATUS_TH, SKIP_REQUIRE_TYPES, ensureSerialSchema, saveLineSerials, assertSerialsOnLines, applySerialMovement, reverseSerialMovements,
    recordMove, // ยอดยกมาสินค้า: ลงทะเบียนซีเรียลด้วย header_id = -เลขชุด (imOpeningBalanceImportController)
};
