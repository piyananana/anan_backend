-- เมนู "ทะเบียนซีเรียล" (ImSerialScreen) — lot/serial ขั้นที่ 3 (2026-12-05)
-- วางในกลุ่มเดียวกับเมนูข้อมูลล็อต (ImLotScreen) ถ้ามี ไม่งั้นกลุ่มเดียวกับเมนูสินค้า (ImItemScreen)
-- idempotent รันซ้ำได้; ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'ทะเบียนซีเรียล', 'Serial Numbers', 'widget', 'ImSerialScreen',
       COALESCE((SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = p.parent_id), 0) + 10, true
  FROM sa_menu p
 WHERE p.target_path IN ('ImLotScreen', 'ImItemScreen')
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ImSerialScreen')
 ORDER BY (p.target_path = 'ImLotScreen') DESC
 LIMIT 1;

COMMIT;
