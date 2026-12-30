-- เมนู "ตั้งค่าชุดพิมพ์" (SaPrintSetSettingScreen) — 2026-12-30 (project_print_set D6)
--   ต่อจาก "สิทธิ์การอนุมัติและลายเซ็น" ในโฟลเดอร์เดียวกัน (อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล)
--   idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ · ตาราง im_print_set_setting สร้างเองตอน backend เริ่ม (sql/print_form.sql)

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT a.parent_id, 'ตั้งค่าชุดพิมพ์', 'Print Set Settings', 'widget', 'SaPrintSetSettingScreen', a.sort_order + 1, true, false
  FROM sa_menu a
 WHERE a.target_path = 'SaModuleApproverScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'SaPrintSetSettingScreen')
 ORDER BY a.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'SaPrintSetSettingScreen';
