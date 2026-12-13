-- เมนู "เลขที่อัตโนมัติหนังสือรับรองหัก ณ ที่จ่าย" (ApWhtCertRunningScreen) — 2026-12-13
-- ถัดจากเลขที่อัตโนมัติใบอนุมัติจ่าย (ApPaymentRunRunningScreen) ถ้าไม่มีใช้กลุ่มของเลขที่อัตโนมัติรหัสผู้ขาย (ApVendorRunningScreen)
-- อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ตารางอยู่ใน sql/ap_wht_certificate.sql (backend สร้างตอนเริ่ม)

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT a.parent_id, 'เลขที่อัตโนมัติหนังสือรับรองหัก ณ ที่จ่าย', 'Withholding Tax Certificate Running', 'widget', 'ApWhtCertRunningScreen',
       COALESCE((SELECT sort_order + 1 FROM sa_menu WHERE target_path = 'ApPaymentRunRunningScreen' LIMIT 1),
                (SELECT sort_order + 2 FROM sa_menu WHERE target_path = 'ApVendorRunningScreen' LIMIT 1)), true, false
  FROM (SELECT COALESCE((SELECT parent_id FROM sa_menu WHERE target_path = 'ApPaymentRunRunningScreen' LIMIT 1),
                        (SELECT parent_id FROM sa_menu WHERE target_path = 'ApVendorRunningScreen' LIMIT 1)) AS parent_id) a
 WHERE a.parent_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ApWhtCertRunningScreen');

COMMIT;
