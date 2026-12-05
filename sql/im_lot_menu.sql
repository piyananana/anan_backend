-- เมนู "ข้อมูลล็อต" (ImLotScreen) — lot/serial ขั้นที่ 1 (2026-12-05)
-- วางในกลุ่มเดียวกับเมนูสินค้า (ImItemScreen) ต่อท้ายกลุ่ม (อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล)
-- idempotent รันซ้ำได้; ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'ข้อมูลล็อต', 'Lots', 'widget', 'ImLotScreen',
       COALESCE((SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = p.parent_id), 0) + 10, true
  FROM sa_menu p
 WHERE p.target_path = 'ImItemScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ImLotScreen')
 LIMIT 1;

COMMIT;
