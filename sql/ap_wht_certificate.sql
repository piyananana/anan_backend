-- หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ) + เลขที่อัตโนมัติ — 2026-12-13
-- backend รันไฟล์นี้ให้ทุกฐานข้อมูลตอนเริ่ม (index.js → apWhtCertificateController.ensureWhtCertSchema) — รันเองซ้ำได้ (idempotent)

-- รูปแบบเลขที่ (1 แถว) — เหมือนเลขที่ใบอนุมัติจ่าย: คำนำหน้า + ส่วนวันที่ (ตามวันที่หนังสือ) + ตัวคั่น + เลขรัน
CREATE TABLE IF NOT EXISTS ap_wht_cert_running (
    id                  SERIAL PRIMARY KEY,
    is_auto_numbering   BOOLEAN DEFAULT TRUE,
    format_prefix       VARCHAR(20) DEFAULT 'WT',
    format_separator    VARCHAR(5)  DEFAULT '-',
    format_suffix_date  VARCHAR(10) DEFAULT 'YYMM',     -- '' / YY / YYYY / YYMM / YYYYMM / YYMMDD (ค.ศ.)
    running_length      INTEGER DEFAULT 4,
    next_running_number INTEGER DEFAULT 1,
    created_at          TIMESTAMPTZ DEFAULT NOW(),
    updated_at          TIMESTAMPTZ DEFAULT NOW(),
    created_by          VARCHAR(100),
    updated_by          VARCHAR(100)
);
INSERT INTO ap_wht_cert_running (format_prefix, created_by, updated_by)
SELECT 'WT', 'system', 'system' WHERE NOT EXISTS (SELECT 1 FROM ap_wht_cert_running);

-- หนังสือที่ออกเลขแล้ว: 1 ใบที่ใช้งานต่อ 1 เอกสารจ่าย (ใบจ่ายชำระ AP / รายจ่าย CM) — ยกเลิกแล้วออกใหม่ได้
CREATE TABLE IF NOT EXISTS ap_wht_certificate (
    id             SERIAL PRIMARY KEY,
    source         VARCHAR(2)  NOT NULL CHECK (source IN ('AP', 'CM')),
    header_id      INTEGER     NOT NULL,                -- ap_transaction.id / cm_transaction.id
    certificate_no VARCHAR(40) NOT NULL UNIQUE,         -- เลขที่ยกเลิกแล้วไม่นำกลับมาใช้
    cert_date      DATE        NOT NULL,                -- วันที่หนังสือ = วันที่เอกสารจ่าย
    pnd_form       VARCHAR(10),                         -- pnd3 / pnd53
    payer_option   SMALLINT    DEFAULT 3,               -- ผู้จ่ายเงิน (1) ออกให้ครั้งเดียว (2) ออกให้ตลอดไป (3) หัก ณ ที่จ่าย (4) อื่นๆ
    issued_at      TIMESTAMPTZ DEFAULT NOW(),
    issued_by      VARCHAR(100),
    cancelled_at   TIMESTAMPTZ,
    cancelled_by   VARCHAR(100),
    cancel_reason  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ap_wht_cert_active ON ap_wht_certificate (source, header_id) WHERE cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_ap_wht_cert_date ON ap_wht_certificate (cert_date);

-- ยื่นแบบ ภ.ง.ด.3 / ภ.ง.ด.53 ต่อกรมสรรพากร + เลขที่ใบเสร็จรับเงินของสรรพากร — 2026-12-13
--   1 แถว = 1 ครั้งที่ยื่น (ยื่นปกติ form_type 0 / ยื่นเพิ่มเติมครั้งที่ 1-99) ต่อ เดือนภาษี + แบบ + สาขา
--   รายการภาษีที่ยื่นแล้วเก็บเป็นภาพ ณ วันยื่น (ap_wht_filing_line) — 1 รายการภาษียื่นได้ครั้งเดียว ยื่นเพิ่มเติมใช้รายการที่ยังไม่ได้ยื่น
CREATE TABLE IF NOT EXISTS ap_wht_filing (
    id               SERIAL PRIMARY KEY,
    tax_year         INTEGER     NOT NULL,              -- ค.ศ.
    tax_month        SMALLINT    NOT NULL,
    pnd_form         VARCHAR(10) NOT NULL CHECK (pnd_form IN ('pnd3', 'pnd53')),
    branch_no        VARCHAR(6)  NOT NULL DEFAULT '000000', -- สาขาผู้มีหน้าที่หักภาษี (6 หลัก)
    form_type        SMALLINT    NOT NULL DEFAULT 0,    -- 0 = ยื่นปกติ, 1-99 = ยื่นเพิ่มเติมครั้งที่
    status           VARCHAR(12) NOT NULL DEFAULT 'Prepared' CHECK (status IN ('Prepared', 'Filed', 'Cancelled')),
    -- ข้อมูลส่วนหัวแฟ้ม (Format กลาง V2.0)
    sender_id        VARCHAR(4)  DEFAULT '0000',        -- รหัสผู้นำส่ง
    sender_role      SMALLINT    DEFAULT 1,             -- 1 ผู้หักภาษี 2 ผู้กระทำการแทน 3 ตัวกลาง 4 ยื่นรวม
    dept_name        VARCHAR(80),
    section1         BOOLEAN     DEFAULT TRUE,          -- ภ.ง.ด.53/3: มาตรา 3 เตรส
    section2         BOOLEAN     DEFAULT FALSE,         -- ภ.ง.ด.53: มาตรา 65 จัตวา / ภ.ง.ด.3: มาตรา 48 ทวิ
    section3         BOOLEAN     DEFAULT FALSE,         -- ภ.ง.ด.53: มาตรา 69 ทวิ / ภ.ง.ด.3: มาตรา 50 (3)(4)(5)
    lto              BOOLEAN     DEFAULT FALSE,         -- ผู้ประกอบการรายใหญ่
    branch_type      VARCHAR(1)  DEFAULT '',            -- V / S / ว่าง
    rd_user_id       VARCHAR(20),                       -- รหัสลงทะเบียน / รหัสเข้าสู่ระบบ e-Filing
    form_flag        SMALLINT    DEFAULT 2,             -- 1 ยื่นสื่อฝากไฟล์ 2 ยื่นผ่านอินเทอร์เน็ต
    include_cm       BOOLEAN     DEFAULT TRUE,
    -- ยอดตามแบบ
    total_count      INTEGER       DEFAULT 0,           -- จำนวนราย (แถว D)
    line_count       INTEGER       DEFAULT 0,           -- จำนวนรายการภาษี
    total_amount     NUMERIC(18,2) DEFAULT 0,
    total_tax        NUMERIC(18,2) DEFAULT 0,
    surcharge        NUMERIC(18,2) DEFAULT 0,           -- เงินเพิ่ม
    penalty          NUMERIC(18,2) DEFAULT 0,           -- เบี้ยปรับ (ไม่อยู่ในแฟ้ม เก็บตามใบเสร็จ)
    -- การยื่นจริง + ใบเสร็จของกรมสรรพากร
    filed_date       DATE,
    rd_ref_no        VARCHAR(60),                       -- เลขอ้างอิงการยื่นแบบ
    rd_receipt_no    VARCHAR(60),                       -- เลขที่ใบเสร็จรับเงินของกรมสรรพากร
    rd_receipt_date  DATE,
    paid_amount      NUMERIC(18,2),                     -- ยอดชำระตามใบเสร็จ
    note             TEXT,
    file_generated_at TIMESTAMPTZ,
    file_count       INTEGER DEFAULT 0,
    created_at       TIMESTAMPTZ DEFAULT NOW(),
    created_by       VARCHAR(100),
    updated_at       TIMESTAMPTZ DEFAULT NOW(),
    updated_by       VARCHAR(100),
    filed_by         VARCHAR(100),
    cancelled_at     TIMESTAMPTZ,
    cancelled_by     VARCHAR(100),
    cancel_reason    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ap_wht_filing_active ON ap_wht_filing (tax_year, tax_month, pnd_form, branch_no, form_type) WHERE status <> 'Cancelled';

CREATE TABLE IF NOT EXISTS ap_wht_filing_line (
    id           SERIAL PRIMARY KEY,
    filing_id    INTEGER NOT NULL REFERENCES ap_wht_filing(id) ON DELETE CASCADE,
    source       VARCHAR(2)  NOT NULL,                  -- AP / CM
    wht_line_id  INTEGER     NOT NULL,                  -- ap_transaction_wht.id / cm_transaction_wht.id
    header_id    INTEGER     NOT NULL,
    doc_no       VARCHAR(40),
    paid_date    DATE,
    payee_code   VARCHAR(40),
    payee_name   VARCHAR(300),
    tax_id       VARCHAR(20),
    payee_branch VARCHAR(10),
    title_name   VARCHAR(100),
    first_name   VARCHAR(200),
    last_name    VARCHAR(100),
    addr         JSONB,                                 -- build/room/floor/village/add_no/moo/soi/street/tambon/amphur/province/postal
    wht_rate     NUMERIC(6,2),
    base_amount  NUMERIC(18,2),
    tax_amount   NUMERIC(18,2),
    income_type  VARCHAR(100),
    pay_con      SMALLINT DEFAULT 1                     -- 1 หัก ณ ที่จ่าย 2 ออกให้ตลอดไป 3 ออกให้ครั้งเดียว
);
-- ยกเลิกแบบ = ลบรายการ (คงหัวไว้พร้อมเหตุผล) จึงใช้ unique ธรรมดาได้
CREATE UNIQUE INDEX IF NOT EXISTS ux_ap_wht_filing_line_src ON ap_wht_filing_line (source, wht_line_id);
CREATE INDEX IF NOT EXISTS ix_ap_wht_filing_line_filing ON ap_wht_filing_line (filing_id);
