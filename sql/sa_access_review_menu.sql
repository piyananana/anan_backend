-- เมนู "รายงานทบทวนสิทธิ์ผู้ใช้" (SaAccessReviewReportScreen) — จัดการระบบ > การเข้าถึงระบบ — 2026-12-06
-- user 2026-12-06 (project_user_access_review_report): รายงานผู้ใช้และสิทธิ์สำหรับผู้ตรวจสอบระบบ
-- วางกลุ่มเดียวกับ "สิทธิ์เมนูของผู้ใช้" (อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล) ต่อท้าย "ตรวจสอบการเข้าใช้งาน"
-- ให้สิทธิ์: ผู้ใช้ประเภท developer/administrator ทุกคน + กลุ่มที่มีเมนู "สิทธิ์เมนูของผู้ใช้" อยู่แล้ว
-- idempotent รันซ้ำได้

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active, is_system, theme_color)
SELECT p.parent_id, 'รายงานทบทวนสิทธิ์ผู้ใช้', 'User Access Review', 'widget', 'SaAccessReviewReportScreen',
       COALESCE((SELECT MAX(sort_order) FROM sa_menu WHERE parent_id = p.parent_id), 0) + 10, true, false, 'forest'
  FROM sa_menu p
 WHERE p.target_path = 'UserMenuScreen'
   AND NOT EXISTS (SELECT 1 FROM sa_menu WHERE target_path = 'SaAccessReviewReportScreen')
 LIMIT 1;

-- ผู้ใช้: developer/administrator (ดู พิมพ์ ส่งออก + เพิ่ม/แก้/ลบ กฎแบ่งแยกหน้าที่)
INSERT INTO sa_user_menu (user_id, menu_id, can_view, can_create, can_edit, can_delete, can_approve, can_print, can_export)
SELECT u.id, m.id, true, true, true, true, false, true, true
  FROM sa_user u CROSS JOIN sa_menu m
 WHERE m.target_path = 'SaAccessReviewReportScreen' AND u.user_type IN ('developer', 'administrator')
ON CONFLICT (user_id, menu_id) DO NOTHING;

-- กลุ่มที่ดูแลสิทธิ์ผู้ใช้อยู่แล้ว
INSERT INTO sa_group_menu (group_id, menu_id, can_view, can_create, can_edit, can_delete, can_approve, can_print, can_export)
SELECT DISTINCT gm.group_id, m.id, true, true, true, true, false, true, true
  FROM sa_group_menu gm
  JOIN sa_menu um ON um.id = gm.menu_id AND um.target_path = 'UserMenuScreen'
 CROSS JOIN sa_menu m
 WHERE m.target_path = 'SaAccessReviewReportScreen'
ON CONFLICT (group_id, menu_id) DO NOTHING;

COMMIT;
