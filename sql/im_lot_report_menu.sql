-- เมนูรายงาน "สินค้าใกล้หมดอายุ" (ImLotExpiryReportScreen) และ "ติดตามล็อต / ซีเรียล" (ImLotTraceReportScreen)
-- lot/serial ขั้นที่ 4 (2026-12-05) — วางในกลุ่มเดียวกับรายงานอายุสินค้าคงคลัง (ImStockAgingReportScreen)
-- idempotent รันซ้ำได้; ให้สิทธิ์ผู้ใช้/กลุ่มที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, x.th, x.en, 'widget', x.target,
       COALESCE((SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = p.parent_id), 0) + x.ord, true
  FROM sa_menu p
 CROSS JOIN (VALUES ('สินค้าใกล้หมดอายุ', 'Lot Expiry', 'ImLotExpiryReportScreen', 10),
                    ('ติดตามล็อต / ซีเรียล', 'Lot / Serial Trace', 'ImLotTraceReportScreen', 20)) AS x(th, en, target, ord)
 WHERE p.target_path = 'ImStockAgingReportScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = x.target);

COMMIT;
