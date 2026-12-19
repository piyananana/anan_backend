-- เมนู "ตั้งเป้าการขาย" (SoSalesTargetScreen) และ "ยอดขายเทียบเป้า" (SoSalesTargetReportScreen) (ระยะ 3) — 2026-12-19
--   ต่อจาก "ยอดขายเทียบการเก็บเงิน" ในโฟลเดอร์วิเคราะห์การขายของระบบเดิม
-- หาโฟลเดอร์จากเมนูรายงานตารางไขว้ (SoSalesAnalysisScreen) ก่อน — ถ้ายังไม่มีเมนูนั้นใช้ชื่อโฟลเดอร์เดิม
-- idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ (ตั้งเป้า: สิทธิ์แก้ไข = บันทึกได้)
-- ตาราง so_sales_target สร้างอัตโนมัติครั้งแรกที่เปิดเมนู (controllers/so/soSalesTargetController.js)

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, x.name, x.name_en, 'widget', x.path, x.sort, true, false
  FROM (VALUES ('ตั้งเป้าการขาย', 'Sales Targets', 'SoSalesTargetScreen', 18),
               ('ยอดขายเทียบเป้า', 'Sales vs Target', 'SoSalesTargetReportScreen', 19)) AS x(name, name_en, path, sort)
  CROSS JOIN LATERAL (
        SELECT f.id FROM sa_menu f
         WHERE f.menu_type = 'folder'
           AND (f.id = (SELECT m.parent_id FROM sa_menu m WHERE m.target_path = 'SoSalesAnalysisScreen' ORDER BY m.id LIMIT 1)
                OR f.menu_name IN ('วิเคราะห์การขาย (Sale Analysis)', 'วิเคราะห์การขาย'))
         ORDER BY (f.id = (SELECT m.parent_id FROM sa_menu m WHERE m.target_path = 'SoSalesAnalysisScreen' ORDER BY m.id LIMIT 1)) DESC NULLS LAST, f.id
         LIMIT 1) f
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = x.path);

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path IN ('SoSalesTargetScreen', 'SoSalesTargetReportScreen') ORDER BY sort_order;
