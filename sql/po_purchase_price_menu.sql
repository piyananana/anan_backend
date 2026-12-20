-- เมนู "แนวโน้มราคาซื้อและเทียบผู้ขาย" (PoPurchasePriceScreen) — 2026-12-20
--   วางต่อจากรายวันซื้อและประวัติการซื้อ ในโฟลเดอร์ "วิเคราะห์การซื้อ" ของระบบเดิม — เมนูเดิมในโฟลเดอร์ยังไม่มีหน้าจอ (target_path ว่าง)
--   คงไว้ก่อน ผู้ใช้ตัดสินใจเองว่าจะปิดเมนูใดเมื่อรายงานใหม่ทดแทนได้
-- อ้างอิงโฟลเดอร์ด้วยชื่อ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- วิว v_purchase_line สร้างเองครั้งแรกที่เปิดรายงาน (utils/purchaseLine.js) ไม่ต้องรัน SQL
-- ตรวจยอดกับฐานข้อมูลใหม่ก่อนใช้: node scripts/checkPurchaseLine.js <ชื่อฐานข้อมูล>

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'แนวโน้มราคาซื้อและเทียบผู้ขาย', 'Purchase Price Trend and Vendor Comparison', 'widget', 'PoPurchasePriceScreen', 8, true, false
  FROM sa_menu f
 WHERE f.menu_type = 'folder' AND f.menu_name = 'วิเคราะห์การซื้อ'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'PoPurchasePriceScreen')
 ORDER BY f.id
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path = 'PoPurchasePriceScreen';
