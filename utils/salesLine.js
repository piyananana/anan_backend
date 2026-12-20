// utils/salesLine.js — v_sales_line: บรรทัดขายชุดเดียวที่รายงานวิเคราะห์การขายทุกตัวใช้ (user 2026-12-18)
//
// ทำไมต้องมีวิวกลาง: ขายสินค้าบันทึกใน IM แล้วระบบสร้างใบแจ้งหนี้/ลดหนี้/เพิ่มหนี้ AR ให้อัตโนมัติ — รวมยอดสองโมดูลตรง ๆ
// ยอดขายสินค้าจะนับซ้ำ วิวนี้ถือ "บรรทัด AR ที่ Posted" เป็นยอดขาย (ตัวเดียวกับที่ลงรายได้ใน GL และรายงานภาษีขาย)
// แล้วต่อบรรทัด IM ที่สร้างบรรทัดนั้นเพื่อเอาสินค้า/จำนวนหน่วยหลัก/ต้นทุน/คลัง
//
// แหล่งข้อมูล (source):
//   'IM'       บรรทัด AR ที่สร้างจากเอกสาร IM (im_transaction.linked_ar_transaction_id) — IM '31','32','33' ขาย,
//              '35','40' รับคืน/ลดหนี้, '45' เพิ่มหนี้ — บรรทัด AR ลำดับที่ n = บรรทัด IM ลำดับที่ n (postArBillFromDln /
//              postArCreditDebitNoteFromIm สร้างตามลำดับ line_no ของ IM; ตรวจกับข้อมูลจริงแล้วตรงทุกใบ)
//   'AR'       บรรทัดใบแจ้งหนี้/เพิ่มหนี้/ลดหนี้ AR ที่บันทึกเอง (ไม่มีเอกสาร IM) — งานบริการ หรือวางบิลจากใบส่งของ '30'
//              สินค้าหาจาก item_code ของบรรทัดถ้ามี ต้นทุน = 0
//   'IM_SHIP'  ส่งของแล้วยังไม่ออกใบแจ้งหนี้จากเอกสารนั้น: IM '30' Posted และ '32' Delivered — ยอดขาย 0
//              มีแต่จำนวนและต้นทุน (ต้นทุนขายลง GL แล้วตอนส่งของ) ใบแจ้งหนี้ของ '30' ที่ออกเองใน AR มาเป็นแถว 'AR'
//
// กติกา:
//   - ประเภทเอกสารดูจาก sys_doc_type เสมอ (ไม่ดู doc_code): AR '10','30','35' = +, '50','55' = −
//   - เฉพาะ Posted (IM_SHIP: '30' Posted / '32' Delivered) — ไม่รวม Draft/Void/Deleted (ยกเลิกข้ามเดือนไม่ทำรายการกลับ
//     เหมือนรายงานภาษี: วิเคราะห์การขายดูยอดสุทธิของเอกสารที่ยังมีผล)
//   - เงินบาท (LC) ทุกคอลัมน์ *_lc; net_lc = ยอดก่อน VAT หลังส่วนลดบรรทัด+ท้ายบิล (subtotal_lc)
//   - cost_lc = −total_value_lc ของบรรทัด IM (ขายออก total_value ติดลบ → ต้นทุนบวก, รับคืน → ต้นทุนลบ)
//   - qty_base = จำนวนหน่วยหลักของสินค้า มีเครื่องหมายตามยอดขาย (คืนสินค้า = ลบ); qty_doc = จำนวนตามหน่วยในเอกสาร AR
//
// v_sales_line_sp: แตกบรรทัดตามพนักงานขาย (share_percent ของเอกสาร IM ถ้ามี ไม่งั้นของเอกสาร AR) — เอกสารที่ไม่ได้ระบุ
// พนักงานขายใช้พนักงานขายประจำลูกค้า 100% ยอดคูณ share_factor แล้ว รวมทุกคนได้ยอดเท่าบรรทัดเดิม
'use strict';

const { ensureArDiscountColumns, ensureImPriceColumns } = require('./vatCalc');
const { ensureSalespersonTable, ensureArDocSalesperson } = require('./docSalesperson');

const VIEW_VERSION = 'sales_line v2 2026-12-18';

const SALES_LINE_SQL = `
SELECT CASE WHEN a.im_id IS NULL THEN 'AR' ELSE 'IM' END::varchar(8) AS source,
       COALESCE(a.im_doc_id, a.doc_id) AS doc_id,
       COALESCE(a.im_doc_no, a.doc_no) AS doc_no,
       COALESCE(a.im_sys_doc_type, a.ar_sys_doc_type)::varchar(4) AS sys_doc_type,
       CASE WHEN a.im_id IS NULL THEN '11' ELSE '31' END::varchar(4) AS sys_module,
       a.doc_date, a.period_id, a.sg::int AS sign,
       a.id AS ar_transaction_id, d.id AS ar_detail_id, a.doc_no AS ar_doc_no,
       a.im_id AS im_transaction_id, l.id AS im_detail_id,
       a.customer_id, a.branch_id, a.im_warehouse_id AS warehouse_id,
       COALESCE(a.im_ref_so_id, a.ref_so_id) AS so_id,
       COALESCE(l.item_id, it.id) AS item_id,
       COALESCE(l.item_code, d.item_code) AS item_code,
       COALESCE(NULLIF(l.item_name, ''), d.description) AS item_name,
       COALESCE(l.is_free, false) AS is_free,
       (a.sg * COALESCE(ABS(l.qty), CASE WHEN it.id IS NOT NULL THEN d.quantity END, 0))::numeric(20,6) AS qty_base,
       (a.sg * COALESCE(d.quantity, 0))::numeric(20,6) AS qty_doc,
       d.unit_code,
       (a.sg * (COALESCE(d.subtotal_lc, 0) + ROUND(COALESCE(d.discount_amount_fc, 0) * COALESCE(a.exchange_rate, 1), 2)))::numeric(18,2) AS gross_lc,
       (a.sg * ROUND(COALESCE(d.discount_amount_fc, 0) * COALESCE(a.exchange_rate, 1), 2))::numeric(18,2) AS discount_lc,
       (a.sg * ROUND(COALESCE(d.line_discount_amount, 0) * COALESCE(a.exchange_rate, 1), 2))::numeric(18,2) AS line_discount_lc,
       (a.sg * ROUND(COALESCE(d.bill_discount_amount, 0) * COALESCE(a.exchange_rate, 1), 2))::numeric(18,2) AS bill_discount_lc,
       (a.sg * COALESCE(d.subtotal_lc, 0))::numeric(18,2) AS net_lc,
       (a.sg * COALESCE(d.vat_amount_lc, 0))::numeric(18,2) AS vat_lc,
       (-COALESCE(l.total_value_lc, 0))::numeric(18,4) AS cost_lc,
       a.currency_id, a.exchange_rate, (a.sg * COALESCE(d.subtotal_fc, 0))::numeric(18,2) AS net_fc,
       d.revenue_account_id, d.vat_type,
       COALESCE(d.dim1_id, a.dim1_id) AS dim1_id, COALESCE(d.dim2_id, a.dim2_id) AS dim2_id, COALESCE(d.dim3_id, a.dim3_id) AS dim3_id,
       COALESCE(d.dim4_id, a.dim4_id) AS dim4_id, COALESCE(d.dim5_id, a.dim5_id) AS dim5_id
  FROM ar_transaction t
  JOIN sa_module_document s ON s.id = t.doc_id AND s.sys_doc_type IN ('10', '30', '35', '50', '55')
  -- ไม่ใช้ CTE: วิวต้องให้เงื่อนไขวันที่/ลูกค้าของรายงานลงไปถึงดัชนีของ ar_transaction ได้
  CROSS JOIN LATERAL (
      SELECT t.*, s.sys_doc_type AS ar_sys_doc_type, CASE WHEN s.sys_doc_type IN ('50', '55') THEN -1 ELSE 1 END AS sg,
             im.id AS im_id, im.doc_id AS im_doc_id, im.doc_no AS im_doc_no, im.warehouse_id AS im_warehouse_id,
             im.ref_so_id AS im_ref_so_id, im.sys_doc_type AS im_sys_doc_type
        FROM (SELECT 1) z
        LEFT JOIN LATERAL (SELECT i.id, i.doc_id, i.doc_no, i.warehouse_id, i.ref_so_id, ims.sys_doc_type
                             FROM im_transaction i JOIN sa_module_document ims ON ims.id = i.doc_id
                            WHERE i.linked_ar_transaction_id = t.id ORDER BY i.id LIMIT 1) im ON true
  ) a
  JOIN ar_transaction_detail d ON d.header_id = t.id
  -- บรรทัด AR ลำดับที่ n (line_no เริ่ม 1) = บรรทัด IM ลำดับที่ n
  LEFT JOIN LATERAL (SELECT x.* FROM im_transaction_detail x WHERE x.header_id = a.im_id
                      ORDER BY x.line_no, x.id OFFSET GREATEST(d.line_no - 1, 0) LIMIT 1) l ON a.im_id IS NOT NULL
  LEFT JOIN im_item it ON a.im_id IS NULL AND NULLIF(d.item_code, '') IS NOT NULL AND it.item_code = d.item_code
 WHERE t.status = 'Posted'
UNION ALL
SELECT 'IM_SHIP', t.doc_id, t.doc_no, s.sys_doc_type, '31', t.doc_date, t.period_id, 1,
       NULL, NULL, NULL, t.id, d.id,
       t.customer_id, t.branch_id, t.warehouse_id, t.ref_so_id,
       d.item_id, d.item_code, d.item_name, COALESCE(d.is_free, false),
       ABS(COALESCE(d.qty, 0))::numeric(20,6), 0::numeric(20,6), NULL,
       0, 0, 0, 0, 0, 0, (-COALESCE(d.total_value_lc, 0))::numeric(18,4),
       t.currency_id, t.exchange_rate, 0, NULL, d.vat_type,
       COALESCE(d.dim1_id, t.dim1_id), COALESCE(d.dim2_id, t.dim2_id), COALESCE(d.dim3_id, t.dim3_id),
       COALESCE(d.dim4_id, t.dim4_id), COALESCE(d.dim5_id, t.dim5_id)
  FROM im_transaction t
  JOIN sa_module_document s ON s.id = t.doc_id
  JOIN im_transaction_detail d ON d.header_id = t.id
 WHERE ((s.sys_doc_type = '30' AND t.status = 'Posted') OR (s.sys_doc_type = '32' AND t.status = 'Delivered'))
   AND t.linked_ar_transaction_id IS NULL`;

// สัดส่วนพนักงานขายต่อเอกสาร: เอกสาร IM ก่อน (ที่หน้าจอขายกรอก) แล้วจึงเอกสาร AR — ไม่มีเลยใช้พนักงานขายประจำลูกค้า
const SALES_LINE_SP_SQL = `
SELECT v.*, sp.salesperson_id, sp.share_factor, sp.is_primary,
       (v.net_lc * sp.share_factor)::numeric(18,4) AS sp_net_lc,
       (v.cost_lc * sp.share_factor)::numeric(18,4) AS sp_cost_lc
  FROM v_sales_line v
  CROSS JOIN LATERAL (
      -- สัดส่วนรวมไม่ถึง/เกิน 100 หรือไม่ได้กรอก: ปรับให้รวมเป็น 1 (ไม่กรอกเลย = หารเท่ากัน) ยอดรวมทุกคนจึงเท่าบรรทัดเดิม
      SELECT x.salesperson_id, x.is_primary,
             CASE WHEN SUM(x.pct) OVER () > 0 THEN x.pct / SUM(x.pct) OVER () ELSE 1.0 / COUNT(*) OVER () END AS share_factor
        FROM (
          SELECT p.salesperson_id, COALESCE(p.share_percent, 0) AS pct, COALESCE(p.is_primary, false) AS is_primary
            FROM im_transaction_salesperson p WHERE p.header_id = v.im_transaction_id
          UNION ALL
          SELECT p.salesperson_id, COALESCE(p.share_percent, 0), COALESCE(p.is_primary, false)
            FROM ar_transaction_salesperson p
           WHERE p.header_id = v.ar_transaction_id
             AND NOT EXISTS (SELECT 1 FROM im_transaction_salesperson q WHERE q.header_id = v.im_transaction_id)
          UNION ALL
          SELECT c.salesperson_id, 100, true FROM (SELECT 1) z LEFT JOIN ar_customer c ON c.id = v.customer_id
           WHERE true
             AND NOT EXISTS (SELECT 1 FROM im_transaction_salesperson q WHERE q.header_id = v.im_transaction_id)
             AND NOT EXISTS (SELECT 1 FROM ar_transaction_salesperson q WHERE q.header_id = v.ar_transaction_id)
        ) x
  ) sp`;

const done = new Set();

// สร้าง/อัปเดตวิว — เทียบเวอร์ชันจาก COMMENT ของวิว เปลี่ยน SQL แล้วแก้ VIEW_VERSION วิวจะสร้างใหม่เอง
const ensureSalesLineView = async (db) => {
    // รายงานทุกตัวต่อ im_item it แล้วใช้ it.brand_id (มิติ/ตัวกรองยี่ห้อ 2026-12-20) — ต้องมีคอลัมน์ก่อน
    await require('../controllers/im/imItemBrandController').ensureImItemBrandTable(db);
    const key = db.options?.database || db.database || 'default';
    if (done.has(key)) return;
    const cur = (await db.query(`SELECT obj_description(to_regclass('public.v_sales_line_sp'), 'pg_class') AS v`)).rows[0].v;
    if (cur !== VIEW_VERSION) {
        await ensureArDiscountColumns(db);
        await ensureImPriceColumns(db);
        await ensureArDocSalesperson(db);
        await ensureSalespersonTable(db, 'im_transaction_salesperson', 'im_transaction', 'header_id');
        await db.query(`CREATE INDEX IF NOT EXISTS ix_im_transaction_linked_ar ON im_transaction (linked_ar_transaction_id) WHERE linked_ar_transaction_id IS NOT NULL`);
        await db.query(`DROP VIEW IF EXISTS v_sales_line_sp`);
        await db.query(`DROP VIEW IF EXISTS v_sales_line`);
        await db.query(`CREATE VIEW v_sales_line AS ${SALES_LINE_SQL}`);
        await db.query(`CREATE VIEW v_sales_line_sp AS ${SALES_LINE_SP_SQL}`);
        await db.query(`COMMENT ON VIEW v_sales_line IS '${VIEW_VERSION}'`);
        await db.query(`COMMENT ON VIEW v_sales_line_sp IS '${VIEW_VERSION}'`);
    }
    const clean = (await db.query(`SELECT txid_current_if_assigned() IS NULL AS c`)).rows[0].c;
    if (clean) done.add(key);
};

module.exports = { ensureSalesLineView, VIEW_VERSION };
