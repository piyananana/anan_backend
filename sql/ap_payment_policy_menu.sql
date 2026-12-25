-- เมนู "นโยบายการจ่าย" (ApPaymentPolicyScreen) + เปลี่ยนชื่อเมนูพิมพ์ใบแจ้งการชำระเงิน — เฟส 1 การจ่ายชำระใหม่ 2026-12-25
--   วางในโฟลเดอร์ตั้งค่าเจ้าหนี้ (โฟลเดอร์เดียวกับ "เลขที่อัตโนมัติใบอนุมัติจ่าย") ถัดจากเมนูนั้น
--   idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ (สิทธิ์แก้ไข = บันทึกนโยบายได้)
--   ตาราง ap_payment_policy สร้างอัตโนมัติครั้งแรกที่ใช้ (utils/apPaymentPolicy.js) ค่าเริ่มต้น = ระดับกลาง

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT m.parent_id, 'นโยบายการจ่าย', 'Payment Policy', 'widget', 'ApPaymentPolicyScreen', m.sort_order + 5, true, false
  FROM sa_menu m
 WHERE m.target_path = 'ApPaymentRunRunningScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ApPaymentPolicyScreen')
 ORDER BY m.id LIMIT 1;

-- เมนูนี้พิมพ์ใบแจ้งผู้ขายหลังจ่ายแล้ว ไม่ใช่ใบขออนุมัติจ่าย
UPDATE sa_menu SET menu_name = 'พิมพ์ใบแจ้งการชำระเงิน', menu_name_en = 'Print Remittance Advice', updated_at = NOW()
 WHERE target_path = 'ApRemittanceAdviceScreen' AND menu_name <> 'พิมพ์ใบแจ้งการชำระเงิน';

COMMIT;

SELECT id, parent_id, menu_name, menu_name_en, target_path, sort_order FROM sa_menu
 WHERE target_path IN ('ApPaymentPolicyScreen', 'ApRemittanceAdviceScreen') ORDER BY id;
