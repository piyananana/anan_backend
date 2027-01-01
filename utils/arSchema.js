// utils/arSchema.js — ตาราง/คอลัมน์ของเอกสาร AR ที่เคยเพิ่มด้วย ALTER TABLE ทุกครั้งที่บันทึก/เปิดดู (user 2026-12-30, project_ar_receipt_review A1)
//   ALTER TABLE ... ADD COLUMN IF NOT EXISTS ล็อกทั้งตาราง (ACCESS EXCLUSIVE) แม้คอลัมน์มีอยู่แล้ว — อยู่ใน transaction ของการบันทึก
//   = ผู้ใช้อื่นที่อ่าน/บันทึก ar_transaction ค้างจนกว่าการบันทึกนั้นจะเสร็จ → รวมไว้ที่นี่ ทำครั้งเดียวต่อฐานข้อมูล (makeEnsureOnce)
'use strict';
const { makeEnsureOnce } = require('./schemaOnce');

const run = async (db) => {
    await db.query(`
        ALTER TABLE ar_transaction
        ADD COLUMN IF NOT EXISTS billing_date DATE,
        ADD COLUMN IF NOT EXISTS expected_payment_date DATE,
        ADD COLUMN IF NOT EXISTS customer_po_no VARCHAR(50),
        ADD COLUMN IF NOT EXISTS customer_po_date DATE,
        ADD COLUMN IF NOT EXISTS price_includes_vat BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS credit_term_months INTEGER,
        ADD COLUMN IF NOT EXISTS credit_term_days INTEGER,
        ADD COLUMN IF NOT EXISTS wht_amount_lc NUMERIC(18,4) NOT NULL DEFAULT 0,
        -- ใบรับชำระ: ค่าธรรมเนียม/ส่วนขาดที่ยอมรับ (C8) และยอดรับเกินที่เก็บเป็นเครดิตของลูกค้า (C9)
        ADD COLUMN IF NOT EXISTS fee_amount_fc NUMERIC(18,4) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS fee_amount_lc NUMERIC(18,4) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS excess_amount_fc NUMERIC(18,4) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS excess_amount_lc NUMERIC(18,4) NOT NULL DEFAULT 0`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ar_transaction_payment (
            id                   SERIAL PRIMARY KEY,
            header_id            INT NOT NULL REFERENCES ar_transaction(id) ON DELETE CASCADE,
            line_no              INT NOT NULL DEFAULT 1,
            payment_method_id    INT REFERENCES cm_payment_method(id),
            payment_method_code  VARCHAR(50),
            payment_method_name  VARCHAR(200),
            payment_method_type  VARCHAR(30) NOT NULL DEFAULT 'CASH',
            cm_bank_account_id   INT REFERENCES cm_bank_account(id),
            gl_account_id        INT REFERENCES gl_account(id),
            amount_lc            NUMERIC(18,4) NOT NULL DEFAULT 0,
            amount_fc            NUMERIC(18,4) NOT NULL DEFAULT 0,
            ref_no               VARCHAR(100),
            payment_date         DATE,
            remark               TEXT,
            drawer_bank_name     VARCHAR(100),
            drawer_bank_branch   VARCHAR(100),
            drawer_account_no    VARCHAR(50),
            card_type            VARCHAR(20),
            card_last4           CHAR(4),
            approval_code        VARCHAR(20),
            terminal_id          VARCHAR(20),
            batch_no             VARCHAR(20),
            created_at           TIMESTAMP NOT NULL DEFAULT NOW(),
            created_by           VARCHAR(100)
        )`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_ar_transaction_payment_header ON ar_transaction_payment(header_id)`);
    // ตารางเก่าที่สร้างด้วย created_by INT → VARCHAR
    await db.query(`
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM information_schema.columns
                        WHERE table_name = 'ar_transaction_payment' AND column_name = 'created_by' AND data_type = 'integer') THEN
                ALTER TABLE ar_transaction_payment ALTER COLUMN created_by TYPE VARCHAR(100) USING created_by::VARCHAR;
            END IF;
        END $$`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ar_transaction_wht (
            id              SERIAL PRIMARY KEY,
            header_id       INT NOT NULL REFERENCES ar_transaction(id) ON DELETE CASCADE,
            line_no         INT NOT NULL DEFAULT 1,
            wht_type_id     INT REFERENCES cd_wht_type(id) ON DELETE SET NULL,
            wht_code        VARCHAR(20),
            wht_name        VARCHAR(200),
            income_type     VARCHAR(20),
            wht_rate        NUMERIC(5,2),
            base_amount_lc  NUMERIC(18,4) NOT NULL DEFAULT 0,
            wht_amount_lc   NUMERIC(18,4) NOT NULL DEFAULT 0
        )`);
    // เลขที่/วันที่หนังสือรับรอง 50 ทวิ — แก้ได้หลังโพสต์ (B7)
    await db.query(`ALTER TABLE ar_transaction_wht
        ADD COLUMN IF NOT EXISTS certificate_no VARCHAR(50),
        ADD COLUMN IF NOT EXISTS description TEXT,
        ADD COLUMN IF NOT EXISTS certificate_date DATE`);
    await db.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS linked_ar_receipt_id INTEGER`);
    // บัญชีและวงเงินค่าธรรมเนียม/ส่วนขาดรับชำระ ต่อประเภทเอกสาร (C8)
    await db.query(`ALTER TABLE ar_gl_account_setup
        ADD COLUMN IF NOT EXISTS receipt_fee_account_id INTEGER REFERENCES gl_account(id),
        ADD COLUMN IF NOT EXISTS receipt_fee_limit NUMERIC(18,2) NOT NULL DEFAULT 0`);
    // vt_transaction.vat_type เดิม VARCHAR(15) — 'VAT_DEFERRED' ต้องการยาวกว่า
    await db.query(`
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM information_schema.columns
                        WHERE table_name = 'vt_transaction' AND column_name = 'vat_type' AND character_maximum_length < 30) THEN
                ALTER TABLE vt_transaction ALTER COLUMN vat_type TYPE VARCHAR(30);
            END IF;
        END $$`);
};

const ensureArDocSchema = makeEnsureOnce([
    ['ar_transaction', 'excess_amount_lc'],
    ['ar_transaction', 'credit_term_days'],
    ['ar_transaction_payment', 'batch_no'],
    ['ar_transaction_wht', 'certificate_date'],
    ['im_transaction', 'linked_ar_receipt_id'],
    ['ar_gl_account_setup', 'receipt_fee_limit'],
], run);

module.exports = { ensureArDocSchema };
