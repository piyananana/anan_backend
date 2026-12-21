-- เมนูรายงานวิเคราะห์การจัดซื้อ ระยะ 2 (7 รายงาน) — 2026-12-21
--   วางต่อจาก "การส่งมอบของผู้ขาย" ในโฟลเดอร์ "วิเคราะห์การซื้อ" ของระบบเดิม — เมนูเดิมในโฟลเดอร์ยังไม่มีหน้าจอ (target_path ว่าง)
--   คงไว้ก่อน ผู้ใช้ตัดสินใจเองว่าจะปิดเมนูใดเมื่อรายงานใหม่ทดแทนได้
-- อ้างอิงโฟลเดอร์ด้วยชื่อ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- วิว v_purchase_line สร้าง/อัปเดตเองครั้งแรกที่เปิดรายงาน (utils/purchaseLine.js) ไม่ต้องรัน SQL
-- ตรวจยอดกับฐานข้อมูลใหม่ก่อนใช้: node scripts/checkPurchaseLine.js <ชื่อฐานข้อมูล>

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, m.menu_name, m.menu_name_en, 'widget', m.target_path, m.sort_order, true, false
  FROM (SELECT id FROM sa_menu WHERE menu_type = 'folder' AND menu_name = 'วิเคราะห์การซื้อ' ORDER BY id LIMIT 1) f
 CROSS JOIN (VALUES
   ('ราคาไม่ตรงกัน PO / รับสินค้า / ใบแจ้งหนี้', 'PO / Receipt / Invoice Price Match', 'PoPriceMatchScreen', 11),
   ('ส่วนลดที่ได้รับ', 'Discounts Received', 'PoPurchaseDiscountScreen', 12),
   ('การส่งคืนสินค้าให้ผู้ขาย', 'Returns to Vendors', 'PoPurchaseReturnScreen', 13),
   ('ระยะเวลาในกระบวนการจัดซื้อ', 'Purchasing Cycle Time', 'PoCycleTimeScreen', 14),
   ('ซื้อไม่ผ่านใบสั่งซื้อ', 'Purchases Without a PO', 'PoWithoutPoScreen', 15),
   ('การจ่ายเงินเทียบเครดิตเทอม', 'Payments vs Credit Terms', 'PoPaymentTermsScreen', 16),
   ('ภาระผูกพันจาก PO ค้างรับ', 'Open PO Commitments', 'PoCommitmentScreen', 17)
 ) AS m(menu_name, menu_name_en, target_path, sort_order)
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu x WHERE x.target_path = m.target_path);

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu
 WHERE target_path IN ('PoPriceMatchScreen', 'PoPurchaseDiscountScreen', 'PoPurchaseReturnScreen', 'PoCycleTimeScreen',
                       'PoWithoutPoScreen', 'PoPaymentTermsScreen', 'PoCommitmentScreen')
 ORDER BY sort_order;
