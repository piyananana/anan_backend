-- เมนูวิเคราะห์ต้นทุนสินค้า ระยะ A (2026-12-22, project_inventory_costing_design) — อ่านอย่างเดียว
--   กระทบยอดสต็อกกับบัญชี (ImCostReconScreen) · วิเคราะห์ผลต่างต้นทุน (ImCostVarianceScreen) · ตรวจสุขภาพต้นทุน (ImCostHealthScreen)
--   วางในโฟลเดอร์ "รายงานยอดสินค้าคงเหลือและการเคลื่อนไหว" ต่อจาก "ติดตามล็อต / ซีเรียล" (sort 51-53)
--   (A4 ต้นทุนต่อหน่วยในบัญชีคุมสินค้า แก้หน้าจอเดิม ไม่มีเมนูใหม่)
-- อ้างอิงโฟลเดอร์ด้วยชื่อ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, x.name, x.name_en, 'widget', x.target, x.sort, true, false
  FROM (SELECT id FROM sa_menu WHERE menu_type = 'folder' AND menu_name = 'รายงานยอดสินค้าคงเหลือและการเคลื่อนไหว' ORDER BY id LIMIT 1) f
 CROSS JOIN (VALUES
       ('กระทบยอดสต็อกกับบัญชี', 'Stock vs GL Reconciliation', 'ImCostReconScreen', 51),
       ('วิเคราะห์ผลต่างต้นทุน', 'Cost Variance Analysis', 'ImCostVarianceScreen', 52),
       ('ตรวจสุขภาพต้นทุน', 'Cost Health Check', 'ImCostHealthScreen', 53)) AS x(name, name_en, target, sort)
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = x.target);

COMMIT;

SELECT id, parent_id, menu_name, target_path, sort_order FROM sa_menu WHERE target_path IN ('ImCostReconScreen', 'ImCostVarianceScreen', 'ImCostHealthScreen') ORDER BY sort_order;
