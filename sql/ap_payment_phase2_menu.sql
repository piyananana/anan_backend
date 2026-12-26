-- เฟส 2 การจ่ายชำระใหม่ 2026-12-25: ยุบ "จ่ายชำระทีละหลายราย" เข้า "ข้อมูลขออนุมัติจ่าย"
--   เมนูเดิมยังเปิดได้เพื่อดำเนินการชุดที่ค้าง/ดูย้อนหลัง (backend ไม่ให้สร้างชุดใหม่แล้ว) — เปลี่ยนชื่อให้รู้ว่าเลิกใช้
--   idempotent รันซ้ำได้

BEGIN;

UPDATE sa_menu SET menu_name = 'จ่ายชำระทีละหลายราย (เดิม — ดูย้อนหลัง)', menu_name_en = 'Bulk Payment (legacy, view only)', updated_at = NOW()
 WHERE target_path = 'ApBulkPaymentScreen' AND menu_name <> 'จ่ายชำระทีละหลายราย (เดิม — ดูย้อนหลัง)';

COMMIT;

SELECT id, menu_name, menu_name_en, target_path FROM sa_menu WHERE target_path = 'ApBulkPaymentScreen';
