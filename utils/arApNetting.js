// utils/arApNetting.js — ตารางของเอกสารหักกลบลบหนี้ AR/AP และตัวกันแก้เอกสารที่สร้างจากการหักกลบ
// (user 2026-12-16, project_ar_ap_netting) — ตัวงานอยู่ที่ controllers/ar/arApNettingController.js
'use strict';

const DA = require('./docApproval');
const { ensureCustomerVendorLink } = require('./partyLink');

const KIND = 'ARAP_NET';
const OPEN = `('Draft','Submitted','Approved')`;

const ensured = new Set();
const ensureNettingSchema = async (db) => {
    const dbName = db.options?.database || db.database;
    if (dbName && ensured.has(dbName)) return;
    await ensureCustomerVendorLink(db);
    // ค่าตั้งต้น 1 แถว: บัญชีพักหักกลบ (ใบเสร็จ Dr / ใบจ่าย Cr บัญชีเดียวกัน → ยอดสุทธิเป็นศูนย์),
    // ประเภทเอกสารรับชำระ AR '80' และจ่ายชำระ AP '80' ที่จะสร้าง, วิธีชำระ (ป้ายชื่อในใบเสร็จ/ใบจ่าย)
    await db.query(`
        CREATE TABLE IF NOT EXISTS ar_ap_netting_setup (
            id                  INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
            clearing_account_id INTEGER REFERENCES gl_account(id),
            ar_doc_id           INTEGER,
            ap_doc_id           INTEGER,
            payment_method_id   INTEGER,
            updated_by          VARCHAR(100),
            updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ar_ap_netting (
            id                SERIAL PRIMARY KEY,
            doc_no            VARCHAR(30) NOT NULL UNIQUE,
            doc_date          DATE NOT NULL,
            customer_id       INTEGER NOT NULL REFERENCES ar_customer(id),
            vendor_id         INTEGER NOT NULL REFERENCES ap_vendor(id),
            amount_lc         NUMERIC(18,2) NOT NULL DEFAULT 0,
            description       TEXT,
            branch_id         INTEGER,
            status            VARCHAR(20) NOT NULL DEFAULT 'Draft', -- Draft/Submitted/Approved/Posted/Void/Deleted
            approval_mode     VARCHAR(10) DEFAULT 'ALL',
            ar_transaction_id INTEGER,
            ar_doc_no         VARCHAR(50),
            ap_transaction_id INTEGER,
            ap_doc_no         VARCHAR(50),
            posted_by         VARCHAR(100),
            posted_at         TIMESTAMPTZ,
            void_reason       TEXT,
            voided_by         VARCHAR(100),
            voided_at         TIMESTAMPTZ,
            created_by        VARCHAR(100),
            created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_by        VARCHAR(100),
            updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ar_ap_netting_line (
            id             SERIAL PRIMARY KEY,
            netting_id     INTEGER NOT NULL REFERENCES ar_ap_netting(id) ON DELETE CASCADE,
            side           VARCHAR(2) NOT NULL CHECK (side IN ('AR', 'AP')),
            transaction_id INTEGER NOT NULL,
            amount_lc      NUMERIC(18,2) NOT NULL,
            sort_order     INTEGER NOT NULL DEFAULT 0
        )`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_ar_ap_netting_line_netting ON ar_ap_netting_line (netting_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_ar_ap_netting_line_txn ON ar_ap_netting_line (side, transaction_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_ar_ap_netting_ar_txn ON ar_ap_netting (ar_transaction_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_ar_ap_netting_ap_txn ON ar_ap_netting (ap_transaction_id)`);
    await DA.ensureDocApprovalSchema(db);
    if (dbName && typeof db.release !== 'function') ensured.add(dbName);
};

// ใบเสร็จ AR / ใบจ่าย AP ที่สร้างจากการหักกลบ (ยังไม่ยกเลิก) — ห้ามถอย/ยกเลิก/ลบจากหน้าจอ AR/AP เอง
// ต้องยกเลิกที่หน้าหักกลบลบหนี้ ซึ่งยกเลิกทั้งคู่พร้อมกัน (ไม่งั้นบัญชีพักค้างยอดฝั่งเดียว)
// side: 'AR' | 'AP' — คืนเลขที่เอกสารหักกลบ หรือ null
const nettingLockOf = async (db, side, transactionId) => {
    const exists = (await db.query(`SELECT to_regclass('ar_ap_netting') IS NOT NULL AS ok`)).rows[0].ok;
    if (!exists) return null;
    const col = side === 'AP' ? 'ap_transaction_id' : 'ar_transaction_id';
    const r = await db.query(
        `SELECT doc_no FROM ar_ap_netting WHERE ${col} = $1 AND status = 'Posted' LIMIT 1`, [transactionId]);
    return r.rows[0]?.doc_no || null;
};
const nettingLockMessage = (netNo) =>
    `เอกสารนี้สร้างจากการหักกลบลบหนี้ ${netNo} — ยกเลิกได้ที่หน้าจอหักกลบลบหนี้เท่านั้น (ยกเลิกใบเสร็จและใบจ่ายชำระพร้อมกัน)`;

module.exports = { KIND, OPEN, ensureNettingSchema, nettingLockOf, nettingLockMessage };
