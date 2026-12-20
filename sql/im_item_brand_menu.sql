-- เมนู "ยี่ห้อสินค้า" (ImItemBrandScreen) — 2026-12-20 รายงานวิเคราะห์การขาย ระยะ 3 (มิติยี่ห้อ)
--   ต่อจาก "หมวดหมู่สินค้า" ในโฟลเดอร์ข้อมูลหลักสินค้า (โฟลเดอร์ของ ImItemCategoryScreen)
-- idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- ตาราง im_item_brand และคอลัมน์ im_item.brand_id สร้างอัตโนมัติครั้งแรกที่ใช้ (controllers/im/imItemBrandController.js)

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT m.parent_id, 'ยี่ห้อสินค้า', 'Item Brands', 'widget', 'ImItemBrandScreen', 35, true, false
  FROM sa_menu m
 WHERE m.target_path = 'ImItemCategoryScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ImItemBrandScreen')
 ORDER BY m.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'ImItemBrandScreen';
