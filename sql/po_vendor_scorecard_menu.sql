-- เมนู "คะแนนผู้ขาย" (PoVendorScorecardScreen) — 2026-12-21 รายงานวิเคราะห์การจัดซื้อ ระยะ 3 ขั้นที่ 4
--   วางต่อจาก "ผลการตรวจรับสินค้า" ในโฟลเดอร์ "วิเคราะห์การซื้อ" (sort 66)
--   น้ำหนักคะแนน/เกณฑ์เกรดเก็บในตาราง po_scorecard_setting (สร้างเองครั้งแรกที่ใช้) — ผู้มีสิทธิ์แก้ไขเมนูนี้บันทึกค่าของบริษัทได้
-- อ้างอิงโฟลเดอร์ด้วยชื่อ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'คะแนนผู้ขาย', 'Vendor Scorecard', 'widget', 'PoVendorScorecardScreen', 66, true, false
  FROM sa_menu f
 WHERE f.menu_type = 'folder' AND f.menu_name = 'วิเคราะห์การซื้อ'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'PoVendorScorecardScreen')
 ORDER BY f.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'PoVendorScorecardScreen';
