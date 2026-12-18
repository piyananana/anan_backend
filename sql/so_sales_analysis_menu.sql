-- เมนู "วิเคราะห์การขาย (ตารางไขว้)" (SoSalesAnalysisScreen) — 2026-12-18
--   วางเป็นรายการแรกในโฟลเดอร์ "วิเคราะห์การขาย (Sale Analysis)" ของระบบเดิม — เมนูเดิมในโฟลเดอร์ยังไม่มีหน้าจอ (target_path ว่าง)
--   คงไว้ก่อน ผู้ใช้ตัดสินใจเองว่าจะปิดเมนูใดเมื่อรายงานใหม่ทดแทนได้
-- อ้างอิงโฟลเดอร์ด้วยชื่อ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- วิว v_sales_line / v_sales_line_sp สร้างเองครั้งแรกที่เปิดรายงาน (utils/salesLine.js) ไม่ต้องรัน SQL

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'วิเคราะห์การขาย (ตารางไขว้)', 'Sales Analysis (Pivot)', 'widget', 'SoSalesAnalysisScreen', 5, true, false
  FROM sa_menu f
 WHERE f.menu_type = 'folder' AND f.menu_name = 'วิเคราะห์การขาย (Sale Analysis)'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'SoSalesAnalysisScreen')
 ORDER BY f.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'SoSalesAnalysisScreen';
