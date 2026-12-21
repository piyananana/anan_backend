-- เมนู "เหตุผลการส่งคืนสินค้าให้ผู้ขาย" (PoReturnReasonScreen) — 2026-12-21 วิเคราะห์การจัดซื้อ ระยะ 3
--   วางในโฟลเดอร์ "ข้อมูลหลัก" ใต้ "จัดการการจัดซื้อ" (แบบเดียวกับเหตุผลที่ไม่ได้งานของฝั่งขาย)
--   อ้างอิงโฟลเดอร์ด้วยชื่อ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ที่หน้าสิทธิ์ตามปกติ
--   ตาราง po_return_reason + รหัสตั้งต้น 10 รายการ สร้างเองครั้งแรกที่ใช้ (utils/poReturnReason.js) ไม่ต้องรัน SQL

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'เหตุผลการส่งคืนสินค้า', 'Vendor Return Reasons', 'widget', 'PoReturnReasonScreen', 20, true, false
  FROM (SELECT c.id FROM sa_menu c JOIN sa_menu p ON p.id = c.parent_id
         WHERE c.menu_type = 'folder' AND c.menu_name = 'ข้อมูลหลัก' AND p.menu_name = 'จัดการการจัดซื้อ'
         ORDER BY c.id LIMIT 1) f
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu x WHERE x.target_path = 'PoReturnReasonScreen');

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'PoReturnReasonScreen';
