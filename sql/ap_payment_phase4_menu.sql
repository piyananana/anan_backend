-- เมนู "ปฏิทินรอบการจ่าย" (ApPaymentScheduleScreen) และ "แผนการจ่ายและเงินสด" (ApCashPlanScreen) — เฟส 4 การจ่ายชำระใหม่ 2026-12-26
--   วางในโฟลเดอร์เดียวกับ "ข้อมูลขออนุมัติจ่าย": ปฏิทินอยู่ก่อนข้อมูลขออนุมัติจ่าย, แผนเงินสดอยู่ถัดจากศูนย์ปล่อยจ่าย
--   idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
--   ตาราง/คอลัมน์ใหม่สร้างอัตโนมัติครั้งแรกที่ใช้ (utils/apPaymentSchedule.js, utils/apPaymentControl.js)

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT m.parent_id, 'ปฏิทินรอบการจ่าย', 'Payment Calendar', 'widget', 'ApPaymentScheduleScreen', m.sort_order - 1, true, false
  FROM sa_menu m
 WHERE m.target_path = 'ApPaymentRunScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ApPaymentScheduleScreen')
 ORDER BY m.id LIMIT 1;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT m.parent_id, 'แผนการจ่ายและเงินสด', 'Payment & Cash Plan', 'widget', 'ApCashPlanScreen', m.sort_order + 1, true, false
  FROM sa_menu m
 WHERE m.target_path = 'ApPaymentReleaseScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ApCashPlanScreen')
 ORDER BY m.id LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, menu_name_en, target_path, sort_order FROM sa_menu
 WHERE target_path IN ('ApPaymentScheduleScreen', 'ApPaymentRunScreen', 'ApPaymentReleaseScreen', 'ApCashPlanScreen') ORDER BY sort_order, id;
