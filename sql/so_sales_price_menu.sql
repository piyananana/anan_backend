-- เมนู "ขายตรงตามรายการราคาหรือไม่" (ระยะ 2) (SoSalesPriceScreen) — 2026-12-19
--   ต่อจาก "ผลงานพนักงานขายและค่าคอมมิชชั่น" ในโฟลเดอร์ "วิเคราะห์การขาย (Sale Analysis)" ของระบบเดิม
-- อ้างอิงโฟลเดอร์ด้วยชื่อ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- ใช้ GET /so/sales_price_check (วิว v_sales_line_sp + ตารางราคา) ไม่ต้องสร้างตาราง

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'ขายตรงตามรายการราคาหรือไม่', 'Selling Price vs Price List', 'widget', 'SoSalesPriceScreen', 11, true, false
  FROM sa_menu f
 WHERE f.menu_type = 'folder' AND f.menu_name = 'วิเคราะห์การขาย (Sale Analysis)'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'SoSalesPriceScreen')
 ORDER BY f.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'SoSalesPriceScreen';
