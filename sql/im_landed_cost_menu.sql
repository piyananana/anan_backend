-- ใบปันต้นทุนแฝง (ImLandedCostScreen) — 2026-12-22 ต้นทุนสินค้า B2 (project_inventory_costing_design)
--   1. ประเภทเอกสาร IM sys_doc_type '76' รหัส LDC (เมื่อยังไม่มีประเภทเอกสาร '76') วางต่อจากประเภทเอกสารปรับยอดสินค้า
--   2. ตั้งค่าบัญชี IM ของ LDC คัดลอกประเภทเอกสาร GL / บัญชีสต็อก / บัญชีผลต่าง จากประเภทเอกสาร '80' ใบแรก
--      (บัญชีต้นทุนขาย: สินค้า → หมวด → ช่องต้นทุนขายของประเภทเอกสาร → บริษัท · บัญชีผลต่างใช้กับสินค้าต้นทุนมาตรฐาน) แก้ได้ที่หน้าตั้งค่าบัญชี IM
--   3. สิทธิ์ประเภทเอกสาร LDC ให้ผู้ใช้ที่มีสิทธิ์ประเภทเอกสาร '80' อยู่แล้ว
--   4. เมนูในโฟลเดอร์ "การปรับปรุงต้นทุน" (sort 30 ต่อจากใบปรับมูลค่าสินค้า)
-- อ้างอิงด้วยชื่อ/ประเภทระบบ เพราะ id ต่างกันในแต่ละฐานข้อมูล · idempotent รันซ้ำได้ · ให้สิทธิ์เมนูที่หน้าสิทธิ์ตามปกติ

BEGIN;

INSERT INTO sa_module_document (doc_code, doc_name_thai, doc_name_eng, parent_id, sort_order, is_doc_type, is_auto_numbering,
                                format_prefix, format_separator, format_suffix_date, next_running_number, running_length, is_active, sys_module, sys_doc_type)
SELECT 'LDC', 'ปันต้นทุนแฝง', 'Landed cost allocation', a.parent_id, 76, true, true, 'LDC', '-', 'YY', 1, 4, true, '31', '76'
  FROM (SELECT parent_id FROM sa_module_document WHERE sys_module = '31' AND sys_doc_type = '80' ORDER BY id LIMIT 1) a
 WHERE NOT EXISTS (SELECT 1 FROM sa_module_document WHERE sys_module = '31' AND sys_doc_type = '76')
   AND NOT EXISTS (SELECT 1 FROM sa_module_document WHERE doc_code = 'LDC');

INSERT INTO im_gl_account_setup (doc_code, target_module, gl_doc_id, inventory_account_id, variance_account_id, created_by, updated_by)
SELECT d.doc_code, 'NONE', s.gl_doc_id, s.inventory_account_id, s.variance_account_id, 'system', 'system'
  FROM sa_module_document d
  LEFT JOIN LATERAL (SELECT g.* FROM im_gl_account_setup g JOIN sa_module_document x ON x.doc_code = g.doc_code
                      WHERE x.sys_module = '31' AND x.sys_doc_type = '80' ORDER BY g.id LIMIT 1) s ON true
 WHERE d.sys_module = '31' AND d.sys_doc_type = '76'
   AND NOT EXISTS (SELECT 1 FROM im_gl_account_setup g WHERE g.doc_code = d.doc_code);

INSERT INTO sa_user_document (user_id, doc_id, created_by)
SELECT DISTINCT ud.user_id, d.id, 1
  FROM sa_user_document ud
  JOIN sa_module_document a ON a.id = ud.doc_id AND a.sys_module = '31' AND a.sys_doc_type = '80'
  CROSS JOIN sa_module_document d
 WHERE d.sys_module = '31' AND d.sys_doc_type = '76'
   AND NOT EXISTS (SELECT 1 FROM sa_user_document x WHERE x.user_id = ud.user_id AND x.doc_id = d.id);

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system)
SELECT f.id, 'ใบปันต้นทุนแฝง', 'Landed Cost Allocation', 'widget', 'ImLandedCostScreen', 30, true, false
  FROM sa_menu f
 WHERE f.menu_type = 'folder' AND f.menu_name = 'การปรับปรุงต้นทุน'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'ImLandedCostScreen')
 ORDER BY f.id
 LIMIT 1;

COMMIT;

SELECT 'doc' AS k, id::text, doc_code AS v FROM sa_module_document WHERE sys_module = '31' AND sys_doc_type = '76'
UNION ALL SELECT 'gl_setup', id::text, doc_code FROM im_gl_account_setup WHERE doc_code IN (SELECT doc_code FROM sa_module_document WHERE sys_module = '31' AND sys_doc_type = '76')
UNION ALL SELECT 'rights', COUNT(*)::text, '' FROM sa_user_document WHERE doc_id IN (SELECT id FROM sa_module_document WHERE sys_module = '31' AND sys_doc_type = '76')
UNION ALL SELECT 'menu', id::text, menu_name FROM sa_menu WHERE target_path = 'ImLandedCostScreen';
