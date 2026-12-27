// controllers/im/imItemBrandController.js — ยี่ห้อสินค้า (user 2026-12-20 รายงานวิเคราะห์การขาย ระยะ 3: มิติยี่ห้อ)
//   im_item_brand + im_item.brand_id (หนึ่งยี่ห้อต่อสินค้า ไม่บังคับ)
//   ใช้: หน้าข้อมูลสินค้า / นำเข้าสินค้า (brand_code) · ตัวกรอง brand_ids ของรายงาน IM/การขาย (utils/imReportFilter.js)
//        · มิติ brand ของรายงานวิเคราะห์การขาย (soSalesAnalysisController DIMS)
//   โครงเดียวกับ imPriceGroupController.js — รหัสแก้ไม่ได้หลังสร้าง, ลบได้เฉพาะยี่ห้อที่ยังไม่มีสินค้าใช้
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { makeEnsureOnce } = require('../../utils/schemaOnce');

const ensureImItemBrandTable = makeEnsureOnce([['im_item_brand', 'brand_code'], ['im_item', 'brand_id']], async (db) => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_item_brand (
            id              SERIAL PRIMARY KEY,
            brand_code      VARCHAR(20)  NOT NULL UNIQUE,
            brand_name_th   VARCHAR(100) NOT NULL,
            brand_name_en   VARCHAR(100),
            description     TEXT,
            is_active       BOOLEAN      NOT NULL DEFAULT true,
            created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
            updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
            created_by      VARCHAR(100),
            updated_by      VARCHAR(100)
        )`);
    // im_item อาจยังไม่มี (ฐานข้อมูลใหม่) — ensureImItemTable เรียกซ้ำหลังสร้าง im_item
    await db.query(`ALTER TABLE IF EXISTS im_item ADD COLUMN IF NOT EXISTS brand_id INTEGER REFERENCES im_item_brand(id)`);
    if ((await db.query(`SELECT to_regclass('public.im_item') AS t`)).rows[0].t) {
        await db.query(`CREATE INDEX IF NOT EXISTS idx_im_item_brand ON im_item(brand_id)`);
    }
});

const userOf = (req) => req.headers.username || null;
const NOT_FOUND = { message: 'ไม่พบยี่ห้อสินค้า' };

// GET /im_item_brand?with_usage=1 — with_usage: จำนวนสินค้า (ทั้งหมด/ใช้งาน) ของแต่ละยี่ห้อ
const fetchRows = async (req, res) => {
    try {
        await ensureImItemBrandTable(req.dbPool);
        const withUsage = ['1', 'true'].includes(String(req.query.with_usage || ''));
        const r = await req.dbPool.query(withUsage
            ? `SELECT b.*, COALESCE(n.items, 0)::int AS item_count, COALESCE(n.active_items, 0)::int AS active_item_count
                 FROM im_item_brand b
                 LEFT JOIN (SELECT brand_id, COUNT(*) AS items, COUNT(*) FILTER (WHERE is_active) AS active_items
                              FROM im_item WHERE brand_id IS NOT NULL GROUP BY brand_id) n ON n.brand_id = b.id
                ORDER BY b.brand_code`
            : `SELECT * FROM im_item_brand ORDER BY brand_code`);
        res.json(r.rows);
    } catch (err) {
        console.error('im_item_brand fetch:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const fetchActiveRows = async (req, res) => {
    try {
        await ensureImItemBrandTable(req.dbPool);
        res.json((await req.dbPool.query(`SELECT * FROM im_item_brand WHERE is_active ORDER BY brand_code`)).rows);
    } catch (err) {
        console.error('im_item_brand active:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const fetchRow = async (req, res) => {
    try {
        await ensureImItemBrandTable(req.dbPool);
        const r = await req.dbPool.query(`SELECT * FROM im_item_brand WHERE id = $1`, [req.params.id]);
        if (!r.rows.length) return res.status(404).json(NOT_FOUND);
        res.json(r.rows[0]);
    } catch (err) {
        console.error('im_item_brand row:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const bodyOf = (b) => ({
    code: String(b.brand_code || '').trim().toUpperCase(),
    th: String(b.brand_name_th || '').trim(),
    en: String(b.brand_name_en || '').trim() || null,
    desc: String(b.description || '').trim() || null,
    active: b.is_active !== false,
});

const addRow = async (req, res) => {
    const b = bodyOf(req.body || {});
    if (!b.code || !b.th) return res.status(400).json({ message: 'ต้องระบุรหัสและชื่อยี่ห้อ' });
    try {
        await ensureImItemBrandTable(req.dbPool);
        const r = await req.dbPool.query(`
            INSERT INTO im_item_brand (brand_code, brand_name_th, brand_name_en, description, is_active, created_by, updated_by)
            VALUES ($1,$2,$3,$4,$5,$6,$6) RETURNING *`, [b.code, b.th, b.en, b.desc, b.active, userOf(req)]);
        res.status(201).json(r.rows[0]);
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ message: `รหัสยี่ห้อ '${b.code}' มีอยู่แล้ว` });
        console.error('im_item_brand add:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const updateRow = async (req, res) => {
    const b = bodyOf(req.body || {});
    if (!b.th) return res.status(400).json({ message: 'ต้องระบุชื่อยี่ห้อ' });
    try {
        await ensureImItemBrandTable(req.dbPool);
        const r = await req.dbPool.query(`
            UPDATE im_item_brand SET brand_name_th = $2, brand_name_en = $3, description = $4, is_active = $5,
                   updated_by = $6, updated_at = NOW()
             WHERE id = $1 RETURNING *`, [req.params.id, b.th, b.en, b.desc, b.active, userOf(req)]);
        if (!r.rows.length) return res.status(404).json(NOT_FOUND);
        res.json(r.rows[0]);
    } catch (err) {
        console.error('im_item_brand update:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const deleteRow = async (req, res) => {
    try {
        await ensureImItemBrandTable(req.dbPool);
        const n = (await req.dbPool.query(`SELECT COUNT(*)::int AS n FROM im_item WHERE brand_id = $1`, [req.params.id])).rows[0].n;
        if (n > 0) return res.status(409).json({ message: `มีสินค้า ${n} รายการใช้ยี่ห้อนี้อยู่ ลบไม่ได้ — ให้ปิดการใช้งานแทน` });
        const r = await req.dbPool.query(`DELETE FROM im_item_brand WHERE id = $1`, [req.params.id]);
        if (!r.rowCount) return res.status(404).json(NOT_FOUND);
        res.status(204).send();
    } catch (err) {
        console.error('im_item_brand delete:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

/** รหัสยี่ห้อ (ไม่สนตัวพิมพ์) → id — ใช้ตอนนำเข้าสินค้า; ไม่พบ = undefined */
const brandIdMap = async (db) => {
    await ensureImItemBrandTable(db);
    const m = new Map();
    for (const r of (await db.query(`SELECT id, brand_code, is_active FROM im_item_brand`)).rows) m.set(r.brand_code.toUpperCase(), r);
    return m;
};

module.exports = { ensureImItemBrandTable, fetchRows, fetchActiveRows, fetchRow, addRow, updateRow, deleteRow, brandIdMap };
