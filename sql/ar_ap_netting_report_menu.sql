-- เมนู "รายงานยอดคงค้างคู่ค้าที่เป็นทั้งลูกค้าและผู้ขาย" (หน้าจอเดียวกัน ArApNettingBalanceReportScreen) — 2026-12-16
--   AR: target_path 'ArApNettingBalanceReportScreen' ต่อจากรายงานลูกหนี้คงค้างตามอายุหนี้ (ArAgingReportScreen)
--   AP: target_path 'ApArNettingBalanceReportScreen' ต่อจากรายงานเจ้าหนี้คงค้างตามอายุหนี้ (ApAgingReportScreen)
-- อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ
-- หนังสือยืนยันการหักกลบ (NETTING_CONFIRM) พิมพ์จากหน้าหักกลบลบหนี้ — ไม่มีเมนูพิมพ์แยก

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT r.parent_id, 'รายงานยอดคงค้างคู่ค้าที่เป็นทั้งลูกค้าและผู้ขาย', 'Customer-Vendor Balance Report', 'widget', 'ArApNettingBalanceReportScreen',
       r.sort_order + 1, true, false
  FROM sa_menu r
 WHERE r.target_path = 'ArAgingReportScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ArApNettingBalanceReportScreen')
 LIMIT 1;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT r.parent_id, 'รายงานยอดคงค้างคู่ค้าที่เป็นทั้งผู้ขายและลูกค้า', 'Vendor-Customer Balance Report', 'widget', 'ApArNettingBalanceReportScreen',
       r.sort_order + 1, true, false
  FROM sa_menu r
 WHERE r.target_path = 'ApAgingReportScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ApArNettingBalanceReportScreen')
 LIMIT 1;

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order
  FROM sa_menu WHERE target_path IN ('ArApNettingBalanceReportScreen', 'ApArNettingBalanceReportScreen');
