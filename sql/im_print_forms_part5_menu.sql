-- เมนูพิมพ์แบบฟอร์มเอกสาร IM เพิ่มเติม (IM ส่วนที่ 5 — 2026-12-03)
-- ImPrintGoodsReceiptScreen (GOODS_RECEIPT), ImPrintPurchaseReturnScreen (PURCHASE_RETURN),
-- ImPrintSalesCnDnScreen (SALES_CN_DN), ImPrintStockMovementScreen (STOCK_MOVEMENT)
-- วางในกลุ่มเดียวกับเมนูพิมพ์ใบส่งสินค้า (อ้างอิงด้วย target_path เพราะ id ต่างกันในแต่ละฐานข้อมูล)
-- idempotent รันซ้ำได้; สิทธิ์ใช้เมนูให้กำหนดที่หน้าสิทธิ์กลุ่ม/ผู้ใช้ตามปกติ (ปุ่มพิมพ์ด่วนในหน้าเอกสารใช้สิทธิ์เมนูเหล่านี้)

BEGIN;

INSERT INTO sa_menu (parent_id, menu_name, menu_name_en, menu_type, target_path, sort_order, is_active)
SELECT p.parent_id, v.th, v.en, 'widget', v.path, p.sort_order + v.n, true
  FROM (SELECT parent_id, sort_order FROM sa_menu WHERE target_path = 'ImPrintSalesInvoiceScreen' LIMIT 1) p
 CROSS JOIN (VALUES
       (2, 'พิมพ์ใบรับสินค้า', 'Print Goods Receipt', 'ImPrintGoodsReceiptScreen'),
       (3, 'พิมพ์ใบคืนสินค้า/ใบลดหนี้-เพิ่มหนี้ผู้ขาย', 'Print Purchase Return / Vendor CN-DN', 'ImPrintPurchaseReturnScreen'),
       (4, 'พิมพ์ใบลดหนี้/ใบเพิ่มหนี้ (ลูกค้า)', 'Print Customer Credit / Debit Note', 'ImPrintSalesCnDnScreen'),
       (5, 'พิมพ์ใบเบิก/ใบโอน/ใบปรับยอด', 'Print Issue / Transfer / Adjustment', 'ImPrintStockMovementScreen')
     ) AS v(n, th, en, path)
 WHERE NOT EXISTS (SELECT 1 FROM sa_menu m WHERE m.target_path = v.path);

COMMIT;
