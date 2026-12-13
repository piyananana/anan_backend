-- เมนู "ยื่นแบบ ภ.ง.ด.3/53 (สรรพากร)" (ApWhtFilingScreen) — 2026-12-13
-- กลุ่มเดียวกับรายงานภาษีหัก ณ ที่จ่าย (ApWhtReportScreen) ถ้าไม่มีใช้กลุ่มของธุรกรรมเจ้าหนี้ (ApTransactionScreen)
-- อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT a.parent_id, 'ยื่นแบบ ภ.ง.ด.3/53 และใบเสร็จสรรพากร', 'PND 3/53 Filing & RD Receipts', 'widget', 'ApWhtFilingScreen',
       COALESCE((SELECT sort_order + 1 FROM sa_menu WHERE target_path = 'ApWhtReportScreen' LIMIT 1),
                (SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = a.parent_id) + 10), true, false
  FROM (SELECT COALESCE((SELECT parent_id FROM sa_menu WHERE target_path = 'ApWhtReportScreen' LIMIT 1),
                        (SELECT parent_id FROM sa_menu WHERE target_path = 'ApTransactionScreen' LIMIT 1)) AS parent_id) a
 WHERE a.parent_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ApWhtFilingScreen');

COMMIT;
