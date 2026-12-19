-- เมนู "ผลงานพนักงานขายและค่าคอมมิชชั่น" (SoSalesSalespersonScreen) — 2026-12-19
--   ต่อจาก "กำไรขั้นต้น" ในโฟลเดอร์ "วิเคราะห์การขาย (Sale Analysis)" ของระบบเดิม
-- อ้างอิงโฟลเดอร์ด้วยชื่อ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- ใช้ GET /so/sales_salesperson (+ /receipts) และวิว v_sales_line_sp ไม่ต้องสร้างตาราง

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'ผลงานพนักงานขายและค่าคอมมิชชั่น', 'Salesperson Performance & Commission', 'widget', 'SoSalesSalespersonScreen', 10, true, false
  FROM sa_menu f
 WHERE f.menu_type = 'folder' AND f.menu_name = 'วิเคราะห์การขาย (Sale Analysis)'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'SoSalesSalespersonScreen')
 ORDER BY f.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'SoSalesSalespersonScreen';
