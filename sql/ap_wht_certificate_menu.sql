-- เมนู "พิมพ์หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ)" (ApWhtCertificateScreen) — 2026-12-13
-- กลุ่มเดียวกับเมนูพิมพ์ใบขออนุมัติจ่าย (ApRemittanceAdviceScreen) ถ้าไม่มีใช้กลุ่มของธุรกรรมเจ้าหนี้ (ApTransactionScreen)
-- อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT a.parent_id, 'พิมพ์หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ)', 'Print Withholding Tax Certificate (50 Bis)', 'widget', 'ApWhtCertificateScreen',
       COALESCE((SELECT sort_order + 5 FROM sa_menu WHERE target_path = 'ApRemittanceAdviceScreen' LIMIT 1),
                (SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = a.parent_id) + 10), true, false
  FROM (SELECT COALESCE((SELECT parent_id FROM sa_menu WHERE target_path = 'ApRemittanceAdviceScreen' LIMIT 1),
                        (SELECT parent_id FROM sa_menu WHERE target_path = 'ApTransactionScreen' LIMIT 1)) AS parent_id) a
 WHERE a.parent_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ApWhtCertificateScreen');

COMMIT;
