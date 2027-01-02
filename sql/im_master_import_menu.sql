-- เมนู "นำเข้าข้อมูลหน่วยนับ" (ImUomImportScreen) และ "นำเข้าข้อมูลหมวดสินค้า" (ImItemCategoryImportScreen) — 2027-01-02
--   วางในโฟลเดอร์เดียวกับ "นำเข้าข้อมูลสินค้าคลัง" ก่อนเมนูนั้น (ต้องมีหน่วยนับ/หมวดก่อนนำเข้าสินค้า)
--   อ้างอิงโฟลเดอร์ด้วย target_path (id ต่างกันในแต่ละฐานข้อมูล) · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT a.parent_id, 'นำเข้าข้อมูลหน่วยนับ', 'Import Units of Measure', 'widget', 'ImUomImportScreen', 4, true, false
  FROM sa_menu a WHERE a.target_path = 'ImItemImportScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ImUomImportScreen')
 ORDER BY a.id LIMIT 1;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT a.parent_id, 'นำเข้าข้อมูลหมวดสินค้า', 'Import Item Categories', 'widget', 'ImItemCategoryImportScreen', 6, true, false
  FROM sa_menu a WHERE a.target_path = 'ImItemImportScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ImItemCategoryImportScreen')
 ORDER BY a.id LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path IN ('ImUomImportScreen', 'ImItemCategoryImportScreen');
