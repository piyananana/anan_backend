-- เมนู "ตารางจับคู่สิทธิ์ API" (SaPermMapScreen) — ผู้พัฒนาระบบเท่านั้น (is_system) — 2026-12-04
-- วางในกลุ่มเดียวกับหน้าเมนู (MenuScreen) ของงานพัฒนาระบบ (อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล)
-- idempotent รันซ้ำได้; developer เห็นเมนูระบบทุกเมนู ให้สิทธิ์ที่หน้าสิทธิ์ผู้ใช้ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT p.parent_id, 'ตารางจับคู่สิทธิ์ API', 'API Permission Map', 'widget', 'SaPermMapScreen',
       COALESCE((SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = p.parent_id), 0) + 10, true, true
  FROM sa_menu p
 WHERE p.target_path = 'MenuScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'SaPermMapScreen')
 LIMIT 1;

COMMIT;
