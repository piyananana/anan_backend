-- เมนูสร้างฟอร์มแยกตามโมดูล (หน้าจอเดียวกับ ImPrintFormDesignerScreen แต่เห็นเฉพาะฟอร์มของโมดูลนั้น) — user 2026-12-10
-- วางในกลุ่มข้อมูลหลักของแต่ละโมดูล (PO/SO ไม่มีกลุ่มย่อย วางท้ายเมนูโมดูล)
-- อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล; idempotent รันซ้ำได้
-- สิทธิ์ใช้เมนูให้กำหนดที่หน้าสิทธิ์กลุ่ม/ผู้ใช้ตามปกติ

BEGIN;

-- AR: ต่อจาก "ประเภทเอกสารลูกหนี้เชื่อมต่อบัญชีแยกประเภท"
INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'สร้างฟอร์มธุรกรรมลูกหนี้', 'AR Transaction Form Designer', 'widget', 'ArPrintFormDesignerScreen', p.sort_order + 10, true
  FROM (SELECT parent_id, sort_order FROM sa_menu WHERE target_path = 'ArGlAccountSetupScreen' LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'ArPrintFormDesignerScreen');

-- AP: ต่อจาก "ประเภทเอกสารเจ้าหนี้เชื่อมต่อบัญชีแยกประเภท"
INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'สร้างฟอร์มธุรกรรมเจ้าหนี้', 'AP Transaction Form Designer', 'widget', 'ApPrintFormDesignerScreen', p.sort_order + 10, true
  FROM (SELECT parent_id, sort_order FROM sa_menu WHERE target_path = 'ApGlAccountSetupScreen' LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'ApPrintFormDesignerScreen');

-- CM: ต่อจาก "สร้างแบบพิมพ์เช็ค"
INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'สร้างฟอร์มธุรกรรมเงินสด เช็ค และเงินฝาก', 'CM Transaction Form Designer', 'widget', 'CmPrintFormDesignerScreen', p.sort_order + 5, true
  FROM (SELECT parent_id, sort_order FROM sa_menu WHERE target_path = 'CmCheckPrintConfigScreen' LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'CmPrintFormDesignerScreen');

-- PO: ท้ายเมนูจัดซื้อ (ระดับเดียวกับใบสั่งซื้อ)
INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'สร้างฟอร์มเอกสารจัดซื้อ', 'Purchasing Form Designer', 'widget', 'PoPrintFormDesignerScreen',
       (SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = p.parent_id) + 10, true
  FROM (SELECT parent_id FROM sa_menu WHERE target_path = 'PoBulkCloseScreen' LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'PoPrintFormDesignerScreen');

-- SO: ท้ายเมนูขาย (ระดับเดียวกับใบสั่งขาย)
INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'สร้างฟอร์มเอกสารขาย', 'Sales Form Designer', 'widget', 'SoPrintFormDesignerScreen',
       (SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = p.parent_id) + 10, true
  FROM (SELECT parent_id FROM sa_menu WHERE target_path = 'SoBulkCloseScreen' LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'SoPrintFormDesignerScreen');

-- MO: ต่อจาก "ประเภทเอกสารใบสั่งผลิตเชื่อมต่อบัญชีแยกประเภท"
INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'สร้างฟอร์มเอกสารการผลิต', 'Production Form Designer', 'widget', 'MoPrintFormDesignerScreen', p.sort_order + 10, true
  FROM (SELECT parent_id, sort_order FROM sa_menu WHERE target_path = 'MoGlAccountSetupScreen' LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'MoPrintFormDesignerScreen');

COMMIT;
