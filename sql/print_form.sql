-- แบบฟอร์มพิมพ์กลาง (หน้าจอออกแบบ + หน้าจอพิมพ์) — 2026-10-23
-- ใช้ร่วมทุกแบบฟอร์ม: แต่ละฟอร์มผูกกับแหล่งข้อมูล (utils/printDataSources.js) เช่น SALES_INVOICE
-- idempotent — รันซ้ำได้ (ระบบสร้างให้เองตอนใช้งานครั้งแรกด้วย: controllers/im/imPrintFormController.js)

CREATE TABLE IF NOT EXISTS im_print_form (
    id               SERIAL PRIMARY KEY,
    form_code        VARCHAR(30)  NOT NULL UNIQUE,
    form_name_th     VARCHAR(200) NOT NULL,
    form_name_en     VARCHAR(200),
    data_source      VARCHAR(30)  NOT NULL,                -- SALES_INVOICE ...
    print_mode       VARCHAR(12)  NOT NULL DEFAULT 'LASER',  -- LASER = พิมพ์รูปพื้นหลัง+ข้อมูล / PREPRINTED = ข้อมูลอย่างเดียว (dot-matrix)
    paper_size       VARCHAR(12)  NOT NULL DEFAULT 'A4',     -- A4 / A5 / LETTER / CONT_9x11 / CONT_9x5.5 / CUSTOM (ป้ายกำกับ — ขนาดจริงใช้ width/height)
    paper_width_mm   NUMERIC(7,2) NOT NULL DEFAULT 210,
    paper_height_mm  NUMERIC(7,2) NOT NULL DEFAULT 297,
    offset_x_mm      NUMERIC(6,2) NOT NULL DEFAULT 0,        -- ค่าชดเชยตำแหน่งทั้งหน้า (ปรับเครื่องพิมพ์ป้อนกระดาษเหลื่อม)
    offset_y_mm      NUMERIC(6,2) NOT NULL DEFAULT 0,
    layout_json      JSONB        NOT NULL DEFAULT '{"elements":[]}',  -- ชิ้นงานทั้งหมด (หน่วย มม.)
    is_default       BOOLEAN      NOT NULL DEFAULT FALSE,    -- ฟอร์มเริ่มต้นของแหล่งข้อมูล (มีได้ 1 ฟอร์มต่อแหล่งข้อมูล)
    is_active        BOOLEAN      NOT NULL DEFAULT TRUE,
    remark           TEXT,
    created_by       VARCHAR(100),
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_by       VARCHAR(100),
    updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_im_print_form_source ON im_print_form (data_source);

-- ชุดสำเนา — LASER: จำนวนแถว = จำนวนแผ่นที่พิมพ์ต่อเอกสาร, แต่ละสำเนามีรูปพื้นหลังของตัวเอง
-- PREPRINTED: รูปพื้นหลังใช้จัดตำแหน่งในหน้าจอออกแบบเท่านั้น (พิมพ์ 1 ชุด กระดาษก๊อปปี้ทำสำเนาเอง)
-- แยกจาก im_print_form เพราะรูปมีขนาดใหญ่ — รายการฟอร์มไม่ต้องโหลดรูป
CREATE TABLE IF NOT EXISTS im_print_form_copy (
    id               SERIAL PRIMARY KEY,
    form_id          INTEGER      NOT NULL REFERENCES im_print_form(id) ON DELETE CASCADE,
    copy_no          SMALLINT     NOT NULL,
    copy_name_th     VARCHAR(100) NOT NULL,
    copy_name_en     VARCHAR(100),
    bg_image         TEXT,                                   -- data URL (JPEG/PNG base64)
    bg_offset_x_mm   NUMERIC(6,2) NOT NULL DEFAULT 0,        -- ปรับรูปให้ตรงกระดาษ: ขยับ / ย่อขยาย / หมุน
    bg_offset_y_mm   NUMERIC(6,2) NOT NULL DEFAULT 0,
    bg_scale         NUMERIC(6,4) NOT NULL DEFAULT 1,
    bg_rotate_deg    NUMERIC(6,2) NOT NULL DEFAULT 0,
    UNIQUE (form_id, copy_no)
);

-- ประวัติการพิมพ์ — print_no นับต่อเอกสาร (ครั้งที่ 2 ขึ้นไป = "พิมพ์ซ้ำครั้งที่ print_no-1")
CREATE TABLE IF NOT EXISTS im_print_log (
    id               SERIAL PRIMARY KEY,
    data_source      VARCHAR(30)  NOT NULL,
    doc_module       VARCHAR(10)  NOT NULL,                  -- IM / AR ...
    record_id        INTEGER      NOT NULL,
    doc_no           VARCHAR(50),
    form_id          INTEGER      REFERENCES im_print_form(id) ON DELETE SET NULL,
    form_name        VARCHAR(200),
    print_no         INTEGER      NOT NULL,
    copies           VARCHAR(200),                           -- ชื่อสำเนาที่พิมพ์ (คั่นด้วย , )
    printed_by       VARCHAR(100),
    printed_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_im_print_log_doc ON im_print_log (doc_module, record_id);

-- IM ส่วนที่ 5 (2026-12-03): เหตุผลพิมพ์ซ้ำ + ฟอร์มเริ่มต้นต่อประเภทเอกสาร
ALTER TABLE im_print_log ADD COLUMN IF NOT EXISTS reason TEXT;              -- เหตุผลพิมพ์ซ้ำ (บังคับเมื่อพิมพ์ครั้งที่ 2 ขึ้นไป)
CREATE INDEX IF NOT EXISTS idx_im_print_log_form ON im_print_log (form_id);

-- ฟอร์มเริ่มต้นของประเภทเอกสาร (sa_module_document.id) — 1 ฟอร์มต่อประเภทเอกสาร
-- ไม่มีแถว = ใช้ฟอร์มที่ติ๊กเริ่มต้นของแหล่งข้อมูล (im_print_form.is_default) แล้วจึงฟอร์มแรก
CREATE TABLE IF NOT EXISTS im_print_form_doc_default (
    doc_id           INTEGER      PRIMARY KEY,
    form_id          INTEGER      NOT NULL REFERENCES im_print_form(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_im_print_form_doc_default_form ON im_print_form_doc_default (form_id);

-- โมดูลเจ้าของฟอร์ม (2026-12-10): แต่ละโมดูลมีหน้าจอสร้างฟอร์มของตัวเอง เห็นเฉพาะฟอร์มของโมดูลนั้น
-- แหล่งข้อมูลที่รวมเอกสารหลายโมดูล (เช่น SALES_INVOICE = IM + AR) สร้างฟอร์มได้ทั้งสองโมดูล หน้าจอพิมพ์ใช้ได้ทุกฟอร์มของแหล่งข้อมูล
-- ฟอร์มเริ่มต้นของแหล่งข้อมูล (is_default) มีได้ 1 ฟอร์มต่อแหล่งข้อมูลต่อโมดูล
ALTER TABLE im_print_form ADD COLUMN IF NOT EXISTS module VARCHAR(4) NOT NULL DEFAULT 'IM';
UPDATE im_print_form SET module = 'AR' WHERE data_source = 'BILLING_NOTE' AND module <> 'AR';  -- แหล่งข้อมูลของ AR อย่างเดียว
CREATE INDEX IF NOT EXISTS idx_im_print_form_module ON im_print_form (module);

-- ตั้งค่าชุดพิมพ์ต่อประเภทเอกสารต้นทาง (ชุดพิมพ์ 2026-12-30): doc_id 0 = เอกสารที่ไม่มีประเภทเอกสาร (หักกลบ)
--   auto_open = เปิดกล่องพิมพ์อัตโนมัติหลังโพสต์ (D6 ค่าเริ่มต้นปิด)
--   ticks = ค่าติ๊กเริ่มต้นของรายการ { "<group>:<data_source>": true/false } ไม่มีคีย์ = ตามระบบ
CREATE TABLE IF NOT EXISTS im_print_set_setting (
    module           VARCHAR(10)  NOT NULL,
    doc_id           INTEGER      NOT NULL DEFAULT 0,
    auto_open        BOOLEAN      NOT NULL DEFAULT FALSE,
    ticks            JSONB        NOT NULL DEFAULT '{}'::jsonb,
    updated_by       VARCHAR(100),
    updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (module, doc_id)
);
