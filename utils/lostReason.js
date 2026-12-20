// utils/lostReason.js — เหตุผลที่ไม่ได้งาน (ใบเสนอราคาที่ปิดโดยยังออกใบสั่งขายไม่ครบ) (user 2026-12-20 รายงานวิเคราะห์การขาย ระยะ 3)
//
// ตาราง so_lost_reason: โครงเดียวกับ so_return_reason (utils/reasonMaster.js) — สร้างพร้อมรหัสตั้งต้นครั้งแรกที่ใช้
//   กลุ่ม: price (ราคา/เงื่อนไข) · competitor (คู่แข่ง) · timing (ระยะเวลา) · product (สินค้า/สเปก) · customer (ลูกค้า) · other
// quote_transaction.lost_reason_id (หนึ่งเหตุผลต่อใบ):
//   ปิดใบเสนอราคา (ทีละใบ / ปิดหลายใบ) ที่ยังสั่งไม่ครบ ต้องเลือกเหตุผล — สั่งครบแล้วล้างเป็น NULL
//   ถอยการปิด (Closed → เปิดใหม่) ล้างเป็น NULL
// มูลค่าที่ไม่ได้งาน = มูลค่าบรรทัด × สัดส่วนที่ยังไม่ออกใบสั่งขาย (LOST_VALUE)
'use strict';
const { makeEnsureOnce } = require('./schemaOnce');
const { makeReasonApi, reasonTableSql, seedReasons } = require('./reasonMaster');

const CATEGORIES = ['price', 'competitor', 'timing', 'product', 'customer', 'other'];

const SEED = [
    ['PRICE', 'ราคาสูงกว่าคู่แข่ง', 'Price higher than competitor', 'price', 10],
    ['TERM', 'เงื่อนไขชำระเงิน / เครดิตไม่ตรงความต้องการ', 'Payment / credit terms not accepted', 'price', 20],
    ['COMP', 'ลูกค้าเลือกคู่แข่ง (บริการ / ความสัมพันธ์)', 'Customer chose a competitor', 'competitor', 30],
    ['LEAD', 'ระยะเวลาส่งของนานเกินไป', 'Lead time too long', 'timing', 40],
    ['SLOW', 'เสนอราคาช้า / ติดตามไม่ทัน', 'Quote sent too late / no follow-up', 'timing', 50],
    ['SPEC', 'สินค้าไม่ตรงสเปก', 'Product does not meet specification', 'product', 60],
    ['STOCK', 'ไม่มีสินค้า / ผลิตไม่ทัน', 'Out of stock / cannot supply', 'product', 70],
    ['BUDG', 'ลูกค้าไม่มีงบ / เลื่อนโครงการ', 'No budget / project postponed', 'customer', 80],
    ['CANC', 'ลูกค้ายกเลิกความต้องการ', 'Customer cancelled the need', 'customer', 90],
    ['OTH', 'อื่น ๆ', 'Other', 'other', 99],
];

const ensureLostReasonSchema = makeEnsureOnce(
    [['so_lost_reason', 'category'], ['quote_transaction', 'lost_reason_id']],
    async (db) => {
        await db.query(reasonTableSql('so_lost_reason'));
        await seedReasons(db, 'so_lost_reason', SEED);
        await db.query(`ALTER TABLE IF EXISTS quote_transaction ADD COLUMN IF NOT EXISTS lost_reason_id INTEGER REFERENCES so_lost_reason(id)`);
    });

/** มูลค่า (สกุลหลัก) ส่วนที่ยังไม่ออกใบสั่งขายของใบเสนอราคา q (SQL expression) */
const LOST_VALUE = (q) => `COALESCE((
    SELECT SUM(COALESCE(qd.total_value_lc, 0) * GREATEST(1 - COALESCE((
               SELECT SUM(sod.qty_ordered * sod.conversion_factor) FROM so_transaction_detail sod
                 JOIN so_transaction so ON so.id = sod.header_id
                WHERE sod.ref_quote_detail_id = qd.id AND so.status NOT IN ('Void', 'Deleted')), 0)
             / NULLIF(qd.qty_quoted * COALESCE(qd.conversion_factor, 1), 0), 0))
      FROM quote_transaction_detail qd WHERE qd.header_id = ${q}.id), 0)`;

/** ตรวจรหัสเหตุผลที่ส่งมาตอนปิด — คืน id หรือ null (ไม่มี/ไม่พบ/หยุดใช้) */
const activeLostReasonId = async (client, raw) => {
    const id = parseInt(raw, 10);
    if (!(id > 0)) return null;
    await ensureLostReasonSchema(client);
    const r = await client.query(`SELECT id FROM so_lost_reason WHERE id = $1 AND is_active`, [id]);
    return r.rows[0]?.id ?? null;
};

/** ชื่อเหตุผลสำหรับประวัติเอกสาร: "PRICE ราคาสูงกว่าคู่แข่ง" */
const lostReasonLabel = async (client, id) => {
    if (!id) return null;
    const r = (await client.query(`SELECT reason_code, reason_name_thai FROM so_lost_reason WHERE id = $1`, [id])).rows[0];
    return r ? `${r.reason_code} ${r.reason_name_thai}` : null;
};

const setQuoteLostReason = async (client, quoteId, reasonId) => {
    await ensureLostReasonSchema(client);
    await client.query(`UPDATE quote_transaction SET lost_reason_id = $2 WHERE id = $1`, [quoteId, reasonId || null]);
};

// ---------- API: /so/lost_reason ----------
const api = makeReasonApi({
    table: 'so_lost_reason', categories: CATEGORIES, ensure: ensureLostReasonSchema, label: 'lost_reason',
    usageCols: `(SELECT COUNT(*) FROM quote_transaction q WHERE q.lost_reason_id = r.id AND q.status = 'Closed')::int AS quote_docs,
               (SELECT COALESCE(SUM(${LOST_VALUE('q')}), 0) FROM quote_transaction q WHERE q.lost_reason_id = r.id AND q.status = 'Closed')::float8 AS lost_value_lc`,
    usageTotal: `SELECT COUNT(*) FROM quote_transaction WHERE lost_reason_id = $1`,
});

module.exports = {
    CATEGORIES, LOST_VALUE,
    ensureLostReasonSchema, activeLostReasonId, lostReasonLabel, setQuoteLostReason,
    fetchReasons: api.fetchAll, addReason: api.add, updateReason: api.update, deleteReason: api.remove,
};
