-- เมนู "ศูนย์ปล่อยจ่าย" (ApPaymentReleaseScreen) — เฟส 3 การจ่ายชำระใหม่ 2026-12-26
--   วางในโฟลเดอร์เดียวกับ "ข้อมูลขออนุมัติจ่าย" ถัดจากเมนูนั้น
--   idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
--   ตาราง/คอลัมน์ใหม่สร้างอัตโนมัติครั้งแรกที่ใช้ (utils/apPaymentControl.js, utils/apPaymentPolicy.js)

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT m.parent_id, 'ศูนย์ปล่อยจ่าย', 'Payment Release Center', 'widget', 'ApPaymentReleaseScreen', m.sort_order + 1, true, false
  FROM sa_menu m
 WHERE m.target_path = 'ApPaymentRunScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ApPaymentReleaseScreen')
 ORDER BY m.id LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, menu_name_en, target_path, sort_order FROM sa_menu
 WHERE target_path IN ('ApPaymentRunScreen', 'ApPaymentReleaseScreen') ORDER BY id;
