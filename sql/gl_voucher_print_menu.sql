-- เมนูพิมพ์ใบสำคัญ GL (GL_VOUCHER) — 2026-12-13
--   GlPrintVoucherScreen       = หน้าจอพิมพ์ใบสำคัญ (กลุ่มเดียวกับ GlEntryScreen ต่อจากธุรกรรมบัญชีแยกประเภท)
--   GlPrintFormDesignerScreen  = สร้างฟอร์มใบสำคัญ (กลุ่มข้อมูลหลักของ GL ต่อจาก AccountScreen ท้ายกลุ่ม)
-- อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'พิมพ์ใบสำคัญ', 'Print GL Vouchers', 'widget', 'GlPrintVoucherScreen', p.sort_order + 5, true
  FROM (SELECT parent_id, sort_order FROM sa_menu WHERE target_path = 'GlEntryScreen' LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'GlPrintVoucherScreen');

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'สร้างฟอร์มใบสำคัญ', 'GL Voucher Form Designer', 'widget', 'GlPrintFormDesignerScreen',
       (SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = p.parent_id) + 10, true
  FROM (SELECT parent_id FROM sa_menu WHERE target_path = 'AccountScreen' LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'GlPrintFormDesignerScreen');

COMMIT;
