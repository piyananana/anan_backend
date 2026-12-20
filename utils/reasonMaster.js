// utils/reasonMaster.js — API ข้อมูลหลัก "รหัสเหตุผล" ที่ใช้ร่วมกัน (user 2026-12-20 รายงานวิเคราะห์การขาย ระยะ 3)
//   ใช้กับ: so_return_reason (utils/returnReason.js) · so_lost_reason (utils/lostReason.js)
//   ตารางมีคอลัมน์เดียวกัน: reason_code (แก้ไม่ได้หลังสร้าง), ชื่อไทย/อังกฤษ, category, description, sort_order, is_active
//   usageCols = นับเอกสารที่ใช้ (แสดงในรายการ) · usageTotal = รวมทุกสถานะ (กันลบ)
'use strict';

const userOf = (req) => req.headers.username || null;

/**
 * @param {object} o
 * @param {string} o.table             ตาราง เช่น 'so_return_reason'
 * @param {string[]} o.categories      กลุ่มสาเหตุที่รับได้ (ค่าอื่น → 'other')
 * @param {(db) => Promise} o.ensure   สร้างตาราง/คอลัมน์ (makeEnsureOnce)
 * @param {string} o.usageCols         SQL คอลัมน์ตัวนับเพิ่มใน SELECT (อ้าง r.id) เช่น `(SELECT ...)::int AS im_docs`
 * @param {string} o.usageTotal        SQL นับเอกสารทุกสถานะที่อ้าง $1 (กันลบ)
 * @param {string} o.label             ชื่อใน log
 */
const makeReasonApi = ({ table, categories, ensure, usageCols, usageTotal, label }) => {
    const bodyOf = (b) => ({
        code: String(b.reason_code || '').trim().toUpperCase(),
        th: String(b.reason_name_thai || '').trim(),
        en: String(b.reason_name_eng || '').trim() || null,
        cat: categories.includes(b.category) ? b.category : 'other',
        desc: String(b.description || '').trim() || null,
        sort: Number.isFinite(Number(b.sort_order)) ? Math.trunc(Number(b.sort_order)) : 0,
        active: b.is_active !== false,
    });

    const fetchAll = async (req, res) => {
        try {
            await ensure(req.dbPool);
            const r = await req.dbPool.query(`
                SELECT r.*, ${usageCols}
                  FROM ${table} r
                 ${req.query.active === '1' ? 'WHERE r.is_active' : ''}
                 ORDER BY r.sort_order, r.reason_code`);
            res.json(r.rows);
        } catch (err) {
            console.error(`${label}:`, err);
            res.status(500).json({ message: err.message });
        }
    };

    const add = async (req, res) => {
        const b = bodyOf(req.body || {});
        if (!b.code || !b.th) return res.status(400).json({ message: 'ต้องระบุรหัสและชื่อเหตุผล' });
        try {
            await ensure(req.dbPool);
            const r = await req.dbPool.query(`
                INSERT INTO ${table} (reason_code, reason_name_thai, reason_name_eng, category, description, sort_order, is_active, created_by)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [b.code, b.th, b.en, b.cat, b.desc, b.sort, b.active, userOf(req)]);
            res.status(201).json(r.rows[0]);
        } catch (err) {
            if (err.code === '23505') return res.status(409).json({ message: 'รหัสเหตุผลนี้มีอยู่แล้ว' });
            console.error(`${label} add:`, err);
            res.status(500).json({ message: err.message });
        }
    };

    const update = async (req, res) => {
        const b = bodyOf(req.body || {});
        if (!b.th) return res.status(400).json({ message: 'ต้องระบุชื่อเหตุผล' });
        try {
            await ensure(req.dbPool);
            // รหัสแก้ไม่ได้หลังสร้าง (เอกสารอ้างด้วย id แต่รายงาน/Excel ที่ส่งออกไปแล้วอ้างด้วยรหัส)
            const r = await req.dbPool.query(`
                UPDATE ${table} SET reason_name_thai=$2, reason_name_eng=$3, category=$4, description=$5, sort_order=$6, is_active=$7,
                       updated_by=$8, updated_at=now()
                 WHERE id=$1 RETURNING *`, [req.params.id, b.th, b.en, b.cat, b.desc, b.sort, b.active, userOf(req)]);
            if (!r.rows.length) return res.status(404).json({ message: 'ไม่พบเหตุผลนี้' });
            res.json(r.rows[0]);
        } catch (err) {
            console.error(`${label} update:`, err);
            res.status(500).json({ message: err.message });
        }
    };

    const remove = async (req, res) => {
        try {
            await ensure(req.dbPool);
            const u = (await req.dbPool.query(`SELECT (${usageTotal}) AS n`, [req.params.id])).rows[0];
            if (Number(u.n) > 0) return res.status(409).json({ message: `มีเอกสาร ${u.n} ใบใช้เหตุผลนี้อยู่ ลบไม่ได้ — ให้ปิดการใช้งานแทน` });
            const r = await req.dbPool.query(`DELETE FROM ${table} WHERE id = $1`, [req.params.id]);
            if (!r.rowCount) return res.status(404).json({ message: 'ไม่พบเหตุผลนี้' });
            res.status(204).send();
        } catch (err) {
            console.error(`${label} delete:`, err);
            res.status(500).json({ message: err.message });
        }
    };

    return { fetchAll, add, update, remove };
};

/** CREATE TABLE ของตารางเหตุผล (คอลัมน์เหมือนกันทุกชนิด) */
const reasonTableSql = (table) => `
    CREATE TABLE IF NOT EXISTS ${table} (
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
    )`;

/** ใส่รหัสตั้งต้นเมื่อตารางว่าง — seed: [[code, th, en, category, sort], ...] */
const seedReasons = async (db, table, seed) => {
    const n = (await db.query(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n;
    if (n > 0) return;
    await db.query(`
        INSERT INTO ${table} (reason_code, reason_name_thai, reason_name_eng, category, sort_order, created_by)
        SELECT *, 'system' FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::int[])
        ON CONFLICT (reason_code) DO NOTHING`,
        [seed.map(s => s[0]), seed.map(s => s[1]), seed.map(s => s[2]), seed.map(s => s[3]), seed.map(s => s[4])]);
};

module.exports = { makeReasonApi, reasonTableSql, seedReasons };
