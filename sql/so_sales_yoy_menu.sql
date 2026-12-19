-- เมนู "เทียบยอดขายปีนี้กับปีก่อน" (SoSalesYoyScreen) — 2026-12-19
--   ต่อจาก "ยอดขายรายเดือน 12 เดือน" ในโฟลเดอร์ "วิเคราะห์การขาย (Sale Analysis)" ของระบบเดิม
-- อ้างอิงโฟลเดอร์ด้วยชื่อ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- ใช้ API เดียวกับรายงานตารางไขว้ (GET /so/sales_analysis) ไม่ต้องสร้างตาราง

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'เทียบยอดขายปีนี้กับปีก่อน', 'Sales: This Year vs Last Year', 'widget', 'SoSalesYoyScreen', 7, true, false
  FROM sa_menu f
 WHERE f.menu_type = 'folder' AND f.menu_name = 'วิเคราะห์การขาย (Sale Analysis)'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'SoSalesYoyScreen')
 ORDER BY f.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'SoSalesYoyScreen';
