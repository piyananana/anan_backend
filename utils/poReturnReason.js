// utils/poReturnReason.js — เหตุผลการส่งคืนสินค้า/ลดหนี้ฝั่งซื้อ (user 2026-12-21 รายงานวิเคราะห์การจัดซื้อ ระยะ 3)
//
// ตาราง po_return_reason: โครงเดียวกับ so_return_reason (utils/reasonMaster.js) — สร้างพร้อมรหัสตั้งต้นครั้งแรกที่ใช้
//   กลุ่ม: quality (คุณภาพ/ชำรุด/ตรวจรับไม่ผ่าน) · delivery (การส่งของของผู้ขาย) · price (ราคา/เอกสาร/ส่วนลด)
//          · order (ฝั่งเราสั่งเกิน/ยกเลิก) · other
// คอลัมน์ po_return_reason_id ที่หัวเอกสาร (หนึ่งเหตุผลต่อใบ):
//   im_transaction — sys_doc_type '15' ส่งคืนผู้ขาย, '20' ลดหนี้จากผู้ขาย (ประเภทอื่นล้างเป็น NULL เสมอ)
//   ap_transaction — sys_doc_type '30' ลดหนี้, '55' ลดหนี้อ้างอิงใบตั้งหนี้ · ใบลดหนี้ AP ที่ IM สร้างให้คัดลอกจาก IM ตอน Post
// ไม่บังคับที่ backend (เอกสารที่ระบบสร้างเอง/นำเข้าไม่มีเหตุผล) — หน้าจอบังคับเลือกตอน Post
// ใช้คอลัมน์แยกจาก return_reason_id (ฝั่งขาย) เพราะอ้างตารางเหตุผลคนละตาราง
'use strict';
const { makeEnsureOnce } = require('./schemaOnce');
const { makeReasonApi, reasonTableSql, seedReasons } = require('./reasonMaster');

const CATEGORIES = ['quality', 'delivery', 'price', 'order', 'other'];
const IM_TYPES = ['15', '20'];
const AP_TYPES = ['30', '55'];

const SEED = [
    ['DMG', 'สินค้าชำรุด / เสียหาย', 'Damaged / defective', 'quality', 10],
    ['EXP', 'สินค้าหมดอายุ / อายุสั้นเกินกำหนด', 'Expired / short shelf life', 'quality', 20],
    ['QLT', 'ตรวจรับไม่ผ่าน / ไม่ตรงสเปก', 'Failed inspection / off-spec', 'quality', 30],
    ['WRG', 'ผู้ขายส่งผิดรายการ / ผิดรุ่น', 'Wrong item delivered', 'delivery', 40],
    ['OVR', 'ผู้ขายส่งเกินจำนวน', 'Over-delivered', 'delivery', 50],
    ['LATE', 'ส่งล่าช้าจนไม่ต้องการแล้ว', 'Delivered too late', 'delivery', 60],
    ['PRC', 'ราคาผิด / ปรับราคา', 'Price error / adjustment', 'price', 70],
    ['DSC', 'ส่วนลดตามข้อตกลง / ยอดซื้อ', 'Agreed / volume discount', 'price', 80],
    ['ORD', 'สั่งเกิน / ยกเลิกความต้องการ', 'Over-ordered / need cancelled', 'order', 90],
    ['OTH', 'อื่น ๆ', 'Other', 'other', 99],
];

const ensurePoReturnReasonSchema = makeEnsureOnce(
    [['po_return_reason', 'category'], ['im_transaction', 'po_return_reason_id'], ['ap_transaction', 'po_return_reason_id']],
    async (db) => {
        await db.query(reasonTableSql('po_return_reason'));
        await seedReasons(db, 'po_return_reason', SEED);
        await db.query(`ALTER TABLE IF EXISTS im_transaction ADD COLUMN IF NOT EXISTS po_return_reason_id INTEGER REFERENCES po_return_reason(id)`);
        await db.query(`ALTER TABLE IF EXISTS ap_transaction ADD COLUMN IF NOT EXISTS po_return_reason_id INTEGER REFERENCES po_return_reason(id)`);
    });

const reasonIdOf = (h) => { const v = parseInt(h?.po_return_reason_id, 10); return v > 0 ? v : null; };

/** บันทึกเหตุผลที่หัวเอกสาร — ประเภทที่ไม่ใช่ส่งคืน/ลดหนี้ล้างเป็น NULL · h ไม่มี = ไม่แตะ */
const saveReason = async (client, table, types, id, h) => {
    if (!h || !id) return;
    await ensurePoReturnReasonSchema(client);
    await client.query(`
        UPDATE ${table} t SET po_return_reason_id = CASE WHEN d.sys_doc_type = ANY($3::text[]) THEN $2::int ELSE NULL END
          FROM sa_module_document d
         WHERE d.id = t.doc_id AND t.id = $1`, [id, reasonIdOf(h), types]);
};
const saveImPoReturnReason = (client, id, h) => saveReason(client, 'im_transaction', IM_TYPES, id, h);
const saveApReturnReason = (client, id, h) => saveReason(client, 'ap_transaction', AP_TYPES, id, h);

/** IM '15'/'20' Post → ใบลดหนี้ AP ที่สร้างให้ได้เหตุผลเดียวกัน */
const copyImReturnReasonToAp = async (client, imId, apId) => {
    if (!imId || !apId) return;
    await ensurePoReturnReasonSchema(client);
    await client.query(`
        UPDATE ap_transaction a SET po_return_reason_id = t.po_return_reason_id
          FROM im_transaction t
         WHERE t.id = $1 AND a.id = $2 AND t.po_return_reason_id IS NOT NULL`, [imId, apId]);
};

// ---------- API: /po/return_reason (utils/reasonMaster.js) ----------
// ar_docs = ใบลดหนี้ AP (ใช้ชื่อเดียวกับฝั่งขายเพื่อให้หน้าจอเหตุผลใช้โมเดลเดียวกัน)
const api = makeReasonApi({
    table: 'po_return_reason', categories: CATEGORIES, ensure: ensurePoReturnReasonSchema, label: 'po_return_reason',
    usageCols: `(SELECT COUNT(*) FROM im_transaction t WHERE t.po_return_reason_id = r.id AND t.status NOT IN ('Void', 'Deleted'))::int AS im_docs,
               (SELECT COUNT(*) FROM ap_transaction a WHERE a.po_return_reason_id = r.id AND a.status NOT IN ('Void', 'Deleted'))::int AS ar_docs`,
    usageTotal: `(SELECT COUNT(*) FROM im_transaction WHERE po_return_reason_id = $1) + (SELECT COUNT(*) FROM ap_transaction WHERE po_return_reason_id = $1)`,
});

module.exports = {
    CATEGORIES, IM_TYPES, AP_TYPES,
    ensurePoReturnReasonSchema, saveImPoReturnReason, saveApReturnReason, copyImReturnReasonToAp,
    fetchReasons: api.fetchAll, addReason: api.add, updateReason: api.update, deleteReason: api.remove,
};
