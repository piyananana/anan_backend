// utils/legacyCleanup.js — ลบตารางเดิมที่ไม่มีหน้าจอ/โมดูลใดใช้แล้ว ทำตอนเริ่ม backend ทุกฐานข้อมูล (idempotent)
// user 2026-12-04 (project_system_review_2026_12): sa_organization ไม่มีหน้าจอและไม่มีโค้ดใช้ → ลบตาราง
// sa_organization_menus อ้างอิง sa_organization อย่างเดียว (ไม่มีข้อมูล ไม่มีโค้ดใช้) จึงลบด้วย
'use strict';

const LEGACY_TABLES = ['sa_organization_menus', 'sa_organization'];

// ลบเฉพาะเมื่อไม่มีตารางอื่นนอกชุดนี้อ้างอิง (foreign key) — ถ้ามีให้ข้ามและแจ้งใน log
const dropLegacyTables = async (db) => {
    const present = (await db.query(
        `SELECT t FROM unnest($1::text[]) t WHERE to_regclass('public.' || t) IS NOT NULL`, [LEGACY_TABLES])).rows.map(r => r.t);
    if (!present.length) return [];
    const refs = (await db.query(`
        SELECT c.conrelid::regclass::text AS from_table, c.confrelid::regclass::text AS to_table
          FROM pg_constraint c
         WHERE c.contype = 'f' AND c.confrelid::regclass::text = ANY($1::text[])
           AND NOT (c.conrelid::regclass::text = ANY($1::text[]))`, [present])).rows;
    if (refs.length) {
        console.warn('legacyCleanup: skip drop, referenced by', refs.map(r => `${r.from_table}->${r.to_table}`).join(', '));
        return [];
    }
    await db.query(`DROP TABLE IF EXISTS ${present.join(', ')}`);
    return present;
};

module.exports = { dropLegacyTables, LEGACY_TABLES };
