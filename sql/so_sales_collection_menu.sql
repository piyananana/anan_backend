-- เมนู "ยอดขายเทียบการเก็บเงิน" (ระยะ 2) (SoSalesCollectionScreen) — 2026-12-19
--   ต่อจาก "การคืนสินค้าและลดหนี้" ในโฟลเดอร์วิเคราะห์การขายของระบบเดิม
-- หาโฟลเดอร์จากเมนูรายงานตารางไขว้ (SoSalesAnalysisScreen) ก่อน — ชื่อโฟลเดอร์แก้ได้ที่หน้าเมนู ถ้ายังไม่มีเมนูนั้นใช้ชื่อโฟลเดอร์เดิม
-- idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- ใช้ GET /so/sales_collection (เอกสาร AR) ไม่ต้องสร้างตาราง

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'ยอดขายเทียบการเก็บเงิน', 'Sales vs Collections', 'widget', 'SoSalesCollectionScreen', 17, true, false
  FROM sa_menu f
 WHERE f.menu_type = 'folder'
   AND (f.id = (SELECT m.parent_id FROM sa_menu m WHERE m.target_path = 'SoSalesAnalysisScreen' ORDER BY m.id LIMIT 1)
        OR f.menu_name IN ('วิเคราะห์การขาย (Sale Analysis)', 'วิเคราะห์การขาย'))
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'SoSalesCollectionScreen')
 ORDER BY (f.id = (SELECT m.parent_id FROM sa_menu m WHERE m.target_path = 'SoSalesAnalysisScreen' ORDER BY m.id LIMIT 1)) DESC NULLS LAST, f.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'SoSalesCollectionScreen';
