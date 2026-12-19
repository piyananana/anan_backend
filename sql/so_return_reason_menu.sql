-- เมนู "เหตุผลการคืนสินค้า" (SoReturnReasonScreen) (ระยะ 3) — 2026-12-19
--   ต่อจาก "ยอดขายเทียบเป้า" ในโฟลเดอร์วิเคราะห์การขายของระบบเดิม
-- หาโฟลเดอร์จากเมนูรายงานตารางไขว้ (SoSalesAnalysisScreen) ก่อน — ถ้ายังไม่มีเมนูนั้นใช้ชื่อโฟลเดอร์เดิม
-- idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- ตาราง so_return_reason (พร้อมเหตุผลตั้งต้น 10 รายการ) และคอลัมน์ return_reason_id ใน im_transaction / ar_transaction
-- สร้างอัตโนมัติครั้งแรกที่ใช้ (utils/returnReason.js)

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'เหตุผลการคืนสินค้า', 'Return Reasons', 'widget', 'SoReturnReasonScreen', 20, true, false
  FROM sa_menu f
 WHERE f.menu_type = 'folder'
   AND (f.id = (SELECT m.parent_id FROM sa_menu m WHERE m.target_path = 'SoSalesAnalysisScreen' ORDER BY m.id LIMIT 1)
        OR f.menu_name IN ('วิเคราะห์การขาย (Sale Analysis)', 'วิเคราะห์การขาย'))
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'SoReturnReasonScreen')
 ORDER BY (f.id = (SELECT m.parent_id FROM sa_menu m WHERE m.target_path = 'SoSalesAnalysisScreen' ORDER BY m.id LIMIT 1)) DESC NULLS LAST, f.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'SoReturnReasonScreen';
