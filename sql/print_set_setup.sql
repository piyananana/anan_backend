-- sql/print_set_setup.sql — ตั้งค่าครั้งเดียวสำหรับชุดพิมพ์จากหน้าธุรกรรม (user 2026-12-30, project_print_set)
-- รันด้วยมือครั้งเดียวต่อฐานข้อมูล (ไม่รันตอนเริ่มระบบ — รันซ้ำจะให้สิทธิ์พิมพ์คืนกับคนที่ถูกถอดภายหลัง)
BEGIN;

-- D1: สิทธิ์พิมพ์ = can_print ของเมนูหน้าธุรกรรม — ให้ทุกคนที่เห็นเมนูได้สิทธิ์พิมพ์ (เดิมปุ่มพิมพ์ใช้สิทธิ์เมนูพิมพ์แยก)
WITH t AS (
    SELECT id FROM sa_menu WHERE is_active AND target_path IN (
        'ImTransactionScreen', 'MoIssueScreen', 'MoReceiptScreen', 'ArTransactionScreen', 'ApTransactionScreen',
        'CmTransactionScreen', 'GlEntryScreen', 'PoTransactionScreen', 'PrTransactionScreen', 'QuoteTransactionScreen',
        'SoTransactionScreen', 'MoHeaderScreen', 'ArApNettingScreen', 'ApArNettingScreen', 'ImCostAdjScreen',
        'ImLandedCostScreen', 'ImNrvScreen', 'ImStdCostScreen', 'ImRecostScreen', 'ImPriceChangeScreen'))
UPDATE sa_user_menu um SET can_print = TRUE, updated_at = NOW()
  FROM t WHERE um.menu_id = t.id AND COALESCE(um.can_view, TRUE) AND NOT COALESCE(um.can_print, FALSE);

WITH t AS (
    SELECT id FROM sa_menu WHERE is_active AND target_path IN (
        'ImTransactionScreen', 'MoIssueScreen', 'MoReceiptScreen', 'ArTransactionScreen', 'ApTransactionScreen',
        'CmTransactionScreen', 'GlEntryScreen', 'PoTransactionScreen', 'PrTransactionScreen', 'QuoteTransactionScreen',
        'SoTransactionScreen', 'MoHeaderScreen', 'ArApNettingScreen', 'ApArNettingScreen', 'ImCostAdjScreen',
        'ImLandedCostScreen', 'ImNrvScreen', 'ImStdCostScreen', 'ImRecostScreen', 'ImPriceChangeScreen'))
UPDATE sa_group_menu gm SET can_print = TRUE, updated_at = NOW()
  FROM t WHERE gm.menu_id = t.id AND COALESCE(gm.can_view, TRUE) AND NOT COALESCE(gm.can_print, FALSE);

-- D8: ใบกำกับขายเชื่อ/ขายเงินสด AR ใช้ INV_PRE เป็นฟอร์มเริ่มต้น, ลบฟอร์มทดสอบ TEST_INVOICE
UPDATE im_print_form SET is_default = (form_code = 'INV_PRE'), updated_at = NOW()
 WHERE data_source = 'SALES_INVOICE' AND (is_default OR form_code = 'INV_PRE');
DELETE FROM im_print_form WHERE form_code = 'TEST_INVOICE' AND data_source = 'SALES_INVOICE';

-- ขายโดยใบกำกับภาษีอย่างย่อ (IM 33) ทุกประเภทเอกสารใช้ RCT_PRE (เดิมผูกไว้บางประเภท ที่เหลือจะตกไปใช้ INV_PRE)
INSERT INTO im_print_form_doc_default (doc_id, form_id)
SELECT d.id, f.id FROM sa_module_document d CROSS JOIN im_print_form f
 WHERE d.sys_module = '31' AND d.sys_doc_type = '33' AND d.is_doc_type AND f.form_code = 'RCT_PRE'
   AND NOT EXISTS (SELECT 1 FROM im_print_form_doc_default x WHERE x.doc_id = d.id);

COMMIT;
