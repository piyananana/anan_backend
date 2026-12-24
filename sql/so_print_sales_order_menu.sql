-- เมนูพิมพ์ใบสั่งขาย (แบบฟอร์มพิมพ์ แหล่งข้อมูล SALES_ORDER = SO ใบสั่งขาย sys_doc_type 10 ใช้ภายใน) — user 2026-12-24
-- วางในกลุ่มเดียวกับ "ใบสั่งขาย" ต่อจากเมนูนั้น (อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล)
-- idempotent รันซ้ำได้; สิทธิ์ใช้เมนูให้กำหนดที่หน้าสิทธิ์กลุ่ม/ผู้ใช้ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'พิมพ์ใบสั่งขาย', 'Print Sales Order', 'widget', 'SoPrintSalesOrderScreen', p.sort_order + 5, true
  FROM (SELECT parent_id, sort_order FROM sa_menu WHERE target_path = 'SoTransactionScreen' AND is_active ORDER BY id LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'SoPrintSalesOrderScreen');

COMMIT;
