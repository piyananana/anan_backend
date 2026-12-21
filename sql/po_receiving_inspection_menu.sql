-- เมนู "ผลการตรวจรับสินค้า" (PoReceivingInspectionScreen) — 2026-12-21 รายงานวิเคราะห์การจัดซื้อ ระยะ 3 ขั้นที่ 3
--   วางต่อจาก "การส่งมอบของผู้ขาย" ในโฟลเดอร์ "วิเคราะห์การซื้อ" (sort 65)
--   ผลตรวจรับบันทึกที่หน้าเอกสาร IM (ใบรับจากผู้ขาย '10'/'11'/'12'/'14') — คอลัมน์สร้างเองครั้งแรกที่ใช้ (utils/poInspection.js)
-- อ้างอิงโฟลเดอร์ด้วยชื่อ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'ผลการตรวจรับสินค้า', 'Receiving Inspection', 'widget', 'PoReceivingInspectionScreen', 65, true, false
  FROM sa_menu f
 WHERE f.menu_type = 'folder' AND f.menu_name = 'วิเคราะห์การซื้อ'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'PoReceivingInspectionScreen')
 ORDER BY f.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'PoReceivingInspectionScreen';
