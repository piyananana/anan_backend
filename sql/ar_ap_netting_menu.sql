-- เมนู "หักกลบลบหนี้" (หน้าจอเดียวกัน ArApNettingScreen) — 2026-12-16, project_ar_ap_netting
--   AR: target_path 'ArApNettingScreen' กลุ่มเดียวกับธุรกรรมลูกหนี้ (ArTransactionScreen)
--   AP: target_path 'ApArNettingScreen' กลุ่มเดียวกับจ่ายแบบกลุ่ม (ApBulkPaymentScreen) ถ้าไม่มีใช้กลุ่มของธุรกรรมเจ้าหนี้
--   มีขั้นตอนอนุมัติ (requires_approval) — ตั้งคิวผู้อนุมัติ + "วงเงินอนุมัติจ่าย" ที่หน้าตั้งค่าผู้อนุมัติ ของแต่ละเมนู
-- อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- ตารางของเอกสารสร้างเองตอนเรียก API ครั้งแรก (utils/arApNetting.js)

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system, requires_approval)
SELECT a.parent_id, 'หักกลบลบหนี้ (ลูกหนี้-เจ้าหนี้)', 'AR/AP Netting', 'widget', 'ArApNettingScreen',
       COALESCE((SELECT sort_order + 1 FROM sa_menu WHERE target_path = 'ArTransactionScreen' LIMIT 1),
                (SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = a.parent_id) + 10), true, false, true
  FROM (SELECT (SELECT parent_id FROM sa_menu WHERE target_path = 'ArTransactionScreen' LIMIT 1) AS parent_id) a
 WHERE a.parent_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ArApNettingScreen');

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system, requires_approval)
SELECT a.parent_id, 'หักกลบลบหนี้ (เจ้าหนี้-ลูกหนี้)', 'AP/AR Netting', 'widget', 'ApArNettingScreen',
       COALESCE((SELECT sort_order + 1 FROM sa_menu WHERE target_path = 'ApBulkPaymentScreen' LIMIT 1),
                (SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = a.parent_id) + 10), true, false, true
  FROM (SELECT COALESCE((SELECT parent_id FROM sa_menu WHERE target_path = 'ApBulkPaymentScreen' LIMIT 1),
                        (SELECT parent_id FROM sa_menu WHERE target_path = 'ApTransactionScreen' LIMIT 1)) AS parent_id) a
 WHERE a.parent_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ApArNettingScreen');

UPDATE sa_menu SET requires_approval = true
 WHERE target_path IN ('ArApNettingScreen', 'ApArNettingScreen') AND requires_approval IS DISTINCT FROM true;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order, requires_approval
  FROM sa_menu WHERE target_path IN ('ArApNettingScreen', 'ApArNettingScreen');
