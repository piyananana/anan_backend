-- เมนูพิมพ์ใบรับเงินมัดจำ (แบบฟอร์มพิมพ์ แหล่งข้อมูล AR_DEPOSIT = AR ใบรับเงินมัดจำ sys_doc_type 60) — user 2026-12-24
-- วางต่อจาก "พิมพ์ใบเสร็จรับเงิน" (อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล)
-- idempotent รันซ้ำได้; สิทธิ์ใช้เมนูให้กำหนดที่หน้าสิทธิ์กลุ่ม/ผู้ใช้ตามปกติ

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, 'พิมพ์ใบรับเงินมัดจำ', 'Print Deposit Receipt', 'widget', 'ArPrintDepositScreen', p.sort_order + 1, true
  FROM (SELECT parent_id, sort_order FROM sa_menu WHERE target_path = 'ArPrintReceiptScreen' AND is_active ORDER BY id LIMIT 1) p
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = 'ArPrintDepositScreen');

COMMIT;
