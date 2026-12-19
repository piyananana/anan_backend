// utils/returnReason.js — เหตุผลการคืนสินค้า/ลดหนี้ฝั่งขาย (user 2026-12-19 รายงานวิเคราะห์การขาย ระยะ 3)
//
// ตาราง so_return_reason: รหัส + ชื่อไทย/อังกฤษ + กลุ่มสาเหตุ (category) — สร้างพร้อมรหัสตั้งต้นครั้งแรกที่ใช้
//   กลุ่ม: quality (สินค้าชำรุด/คุณภาพ) · delivery (การจัดส่ง) · price (ราคา/เอกสาร) · customer (ลูกค้า) · other
// คอลัมน์ return_reason_id ที่หัวเอกสาร (หนึ่งเหตุผลต่อใบ):
//   im_transaction — sys_doc_type '35' รับคืนจากลูกค้า, '40' ลดหนี้ลูกค้า (ประเภทอื่นล้างเป็น NULL เสมอ)
//   ar_transaction — sys_doc_type '50' ลดหนี้, '55' ลดหนี้อ้างอิงใบแจ้งหนี้ · ใบลดหนี้ AR ที่ IM สร้างให้คัดลอกจาก IM ตอน Post
// ไม่บังคับที่ backend (เอกสารที่ระบบสร้างเอง/นำเข้าไม่มีเหตุผล) — หน้าจอบังคับเลือกตอน Post
'use strict';
const { makeEnsureOnce } = require('./schemaOnce');

const CATEGORIES = ['quality', 'delivery', 'price', 'customer', 'other'];
const IM_TYPES = ['35', '40'];
const AR_TYPES = ['50', '55'];

const SEED = [
    ['DMG', 'สินค้าชำรุด / เสียหาย', 'Damaged / defective', 'quality', 10],
    ['EXP', 'สินค้าหมดอายุ / ใกล้หมดอายุ', 'Expired / near expiry', 'quality', 20],
    ['QLT', 'คุณภาพไม่ตรงสเปก', 'Quality not to specification', 'quality', 30],
    ['WRG', 'ส่งผิดรายการ / ผิดรุ่น', 'Wrong item shipped', 'delivery', 40],
    ['OVR', 'ส่งเกินจำนวน', 'Over-shipped', 'delivery', 50],
    ['LATE', 'ส่งล่าช้า', 'Late delivery', 'delivery', 60],
    ['PRC', 'ราคาผิด / ปรับราคา', 'Price error / adjustment', 'price', 70],
    ['DOC', 'ออกเอกสารผิด', 'Document error', 'price', 80],
    ['CHG', 'ลูกค้าเปลี่ยนใจ / ยกเลิกคำสั่งซื้อ', 'Customer changed mind / cancelled', 'customer', 90],
    ['OTH', 'อื่น ๆ', 'Other', 'other', 99],
];

const ensureReturnReasonSchema = makeEnsureOnce(
    [['so_return_reason', 'category'], ['im_transaction', 'return_reason_id'], ['ar_transaction', 'return_reason_id']],
    async (db) => {
        await db.query(`
            CREATE TABLE IF NOT EXISTS so_return_reason (
                id SERIAL PRIMARY KEY,
                reason_code VARCHAR(20) NOT NULL UNIQUE,
                reason_name_thai VARCHAR(200) NOT NULL,
                reason_name_eng VARCHAR(200),
                category VARCHAR(20) NOT NULL DEFAULT 'other',
                description TEXT,
                sort_order INTEGER NOT NULL DEFAULT 0,
                is_active BOOLEAN NOT NULL DEFAULT true,
                created_by VARCHAR(100), created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                updated_by VARCHAR(100), updated_at TIMESTAMPTZ
            )`);
        const n = (await db.query(`SELECT COUNT(*)::int AS n FROM so_return_reason`)).rows[0].n;
        if (n === 0) {
            await db.query(`
                INSERT INTO so_return_reason (reason_code, reason_name_thai, reason_name_eng, category, sort_order, created_by)
                SELECT * , 'system' FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::int[])
                ON CONFLICT (reason_code) DO NOTHING`,
                [SEED.map(s => s[0]), SEED.map(s => s[1]), SEED.map(s => s[2]), SEED.map(s => s[3]), SEED.map(s => s[4])]);
        }
        await db.query(`ALTER TABLE IF EXISTS im_transaction ADD COLUMN IF NOT EXISTS return_reason_id INTEGER REFERENCES so_return_reason(id)`);
        await db.query(`ALTER TABLE IF EXISTS ar_transaction ADD COLUMN IF NOT EXISTS return_reason_id INTEGER REFERENCES so_return_reason(id)`);
    });

const reasonIdOf = (h) => { const v = parseInt(h?.return_reason_id, 10); return v > 0 ? v : null; };

/** บันทึกเหตุผลที่หัวเอกสาร — ประเภทที่ไม่ใช่คืน/ลดหนี้ล้างเป็น NULL · h ไม่มี = ไม่แตะ */
const saveReturnReason = async (client, table, types, id, h) => {
    if (!h || !id) return;
    await ensureReturnReasonSchema(client);
    await client.query(`
        UPDATE ${table} t SET return_reason_id = CASE WHEN d.sys_doc_type = ANY($3::text[]) THEN $2::int ELSE NULL END
          FROM sa_module_document d
         WHERE d.id = t.doc_id AND t.id = $1`, [id, reasonIdOf(h), types]);
};
const saveImReturnReason = (client, id, h) => saveReturnReason(client, 'im_transaction', IM_TYPES, id, h);
const saveArReturnReason = (client, id, h) => saveReturnReason(client, 'ar_transaction', AR_TYPES, id, h);

/** IM '35'/'40' Post → ใบลดหนี้ AR ที่สร้างให้ได้เหตุผลเดียวกัน */
const copyImReturnReasonToAr = async (client, imId, arId) => {
    if (!imId || !arId) return;
    await ensureReturnReasonSchema(client);
    await client.query(`
        UPDATE ar_transaction a SET return_reason_id = t.return_reason_id
          FROM im_transaction t
         WHERE t.id = $1 AND a.id = $2 AND t.return_reason_id IS NOT NULL`, [imId, arId]);
};

// ---------- API: /so/return_reason ----------
const userOf = (req) => req.headers.username || null;
const bodyOf = (b) => ({
    code: String(b.reason_code || '').trim().toUpperCase(),
    th: String(b.reason_name_thai || '').trim(),
    en: String(b.reason_name_eng || '').trim() || null,
    cat: CATEGORIES.includes(b.category) ? b.category : 'other',
    desc: String(b.description || '').trim() || null,
    sort: Number.isFinite(Number(b.sort_order)) ? Math.trunc(Number(b.sort_order)) : 0,
    active: b.is_active !== false,
});

const fetchReasons = async (req, res) => {
    try {
        await ensureReturnReasonSchema(req.dbPool);
        const r = await req.dbPool.query(`
            SELECT r.*,
                   (SELECT COUNT(*) FROM im_transaction t WHERE t.return_reason_id = r.id AND t.status NOT IN ('Void', 'Deleted'))::int AS im_docs,
                   (SELECT COUNT(*) FROM ar_transaction a WHERE a.return_reason_id = r.id AND a.status NOT IN ('Void', 'Deleted'))::int AS ar_docs
              FROM so_return_reason r
             ${req.query.active === '1' ? 'WHERE r.is_active' : ''}
             ORDER BY r.sort_order, r.reason_code`);
        res.json(r.rows);
    } catch (err) {
        console.error('return_reason:', err);
        res.status(500).json({ message: err.message });
    }
};

const addReason = async (req, res) => {
    const b = bodyOf(req.body || {});
    if (!b.code || !b.th) return res.status(400).json({ message: 'ต้องระบุรหัสและชื่อเหตุผล' });
    try {
        await ensureReturnReasonSchema(req.dbPool);
        const r = await req.dbPool.query(`
            INSERT INTO so_return_reason (reason_code, reason_name_thai, reason_name_eng, category, description, sort_order, is_active, created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [b.code, b.th, b.en, b.cat, b.desc, b.sort, b.active, userOf(req)]);
        res.status(201).json(r.rows[0]);
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ message: 'รหัสเหตุผลนี้มีอยู่แล้ว' });
        console.error('return_reason add:', err);
        res.status(500).json({ message: err.message });
    }
};

const updateReason = async (req, res) => {
    const b = bodyOf(req.body || {});
    if (!b.th) return res.status(400).json({ message: 'ต้องระบุชื่อเหตุผล' });
    try {
        await ensureReturnReasonSchema(req.dbPool);
        // รหัสแก้ไม่ได้หลังสร้าง (เอกสารอ้างด้วย id แต่รายงาน/Excel ที่ส่งออกไปแล้วอ้างด้วยรหัส)
        const r = await req.dbPool.query(`
            UPDATE so_return_reason SET reason_name_thai=$2, reason_name_eng=$3, category=$4, description=$5, sort_order=$6, is_active=$7,
                   updated_by=$8, updated_at=now()
             WHERE id=$1 RETURNING *`, [req.params.id, b.th, b.en, b.cat, b.desc, b.sort, b.active, userOf(req)]);
        if (!r.rows.length) return res.status(404).json({ message: 'ไม่พบเหตุผลนี้' });
        res.json(r.rows[0]);
    } catch (err) {
        console.error('return_reason update:', err);
        res.status(500).json({ message: err.message });
    }
};

const deleteReason = async (req, res) => {
    try {
        await ensureReturnReasonSchema(req.dbPool);
        const u = (await req.dbPool.query(`
            SELECT (SELECT COUNT(*) FROM im_transaction WHERE return_reason_id = $1) + (SELECT COUNT(*) FROM ar_transaction WHERE return_reason_id = $1) AS n`,
            [req.params.id])).rows[0];
        if (Number(u.n) > 0) return res.status(409).json({ message: `มีเอกสาร ${u.n} ใบใช้เหตุผลนี้อยู่ ลบไม่ได้ — ให้ปิดการใช้งานแทน` });
        const r = await req.dbPool.query(`DELETE FROM so_return_reason WHERE id = $1`, [req.params.id]);
        if (!r.rowCount) return res.status(404).json({ message: 'ไม่พบเหตุผลนี้' });
        res.status(204).send();
    } catch (err) {
        console.error('return_reason delete:', err);
        res.status(500).json({ message: err.message });
    }
};

module.exports = {
    CATEGORIES, IM_TYPES, AR_TYPES,
    ensureReturnReasonSchema, saveImReturnReason, saveArReturnReason, copyImReturnReasonToAr,
    fetchReasons, addReason, updateReason, deleteReason,
};
