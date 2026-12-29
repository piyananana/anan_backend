-- เมนูพิมพ์ใบสั่งผลิต (แบบฟอร์มพิมพ์ แหล่งข้อมูล MO_WORK_ORDER = MO ใบสั่งผลิต sys_doc_type 10 ใช้ภายใน) — user 2026-12-28
-- วางในกลุ่มเดียวกับ "ใบสั่งผลิต" ต่อจากเมนูนั้น (อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล)
-- idempotent รันซ้ำได้; สิทธิ์ใช้เมนูให้กำหนดที่หน้าสิทธิ์กลุ่ม/ผู้ใช้ตามปกติ
-- anandev: รันแล้ว 2026-12-28 (menu id 658) พร้อมฟอร์ม MO_A4 และ STK_HALF_A4 (ข้อมูลในฐาน ไม่มีไฟล์ SQL)

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'พิมพ์ใบสั่งผลิต', 'Print Production Order', 'widget', 'MoPrintWorkOrderScreen', p.sort_order + 1, true
  FROM (SELECT parent_id, sort_order FROM sa_menu WHERE target_path = 'MoHeaderScreen' AND is_active ORDER BY id LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'MoPrintWorkOrderScreen');

COMMIT;
