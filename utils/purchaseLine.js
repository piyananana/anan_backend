// utils/purchaseLine.js — v_purchase_line: บรรทัดซื้อชุดเดียวที่รายงานวิเคราะห์การจัดซื้อทุกตัวใช้ (user 2026-12-20)
//
// มิเรอร์ v_sales_line (utils/salesLine.js): ซื้อสินค้าบันทึกใน IM แล้วระบบสร้างใบตั้งหนี้/ส่วนลดรับ/เพิ่มหนี้ AP ให้เอง
// รวมสองโมดูลตรง ๆ ยอดซื้อสินค้าจะนับซ้ำ วิวนี้ถือ "บรรทัด AP ที่ Posted" เป็นยอดซื้อ (ตัวเดียวกับรายงานภาษีซื้อ)
// แล้วต่อบรรทัด IM ที่สร้างบรรทัดนั้นเพื่อเอาสินค้า/จำนวนหน่วยหลัก/มูลค่าสต็อก/คลัง/บรรทัด PO
//
// แหล่งข้อมูล (source):
//   'IM'       บรรทัด AP ที่สร้างจากเอกสาร IM (im_transaction.linked_ap_transaction_id) — IM '11' รับสินค้าเชื่อ,
//              '12' รับสินค้ารอใบแจ้งหนี้ที่ตั้งหนี้แล้ว, '14' ซื้อเงินสด, '15' ส่งคืน / '20' ส่วนลดรับ (AP '30'),
//              '25' เพิ่มหนี้ (AP '50') — บรรทัด AP ลำดับที่ n = บรรทัด IM ลำดับที่ n (postApBillFromGrn /
//              postApCreditDebitNoteFromIm สร้างครบทุกบรรทัดตามลำดับ line_no ของ IM)
//   'AP'       บรรทัด AP ที่บันทึกเอง (ค่าใช้จ่าย บริการ ตั้งเจ้าหนี้อื่น) และใบตั้งหนี้จากการตัดฝากขาย — สินค้าหาจาก
//              item_code ของบรรทัดถ้ามี ไม่นับบรรทัดที่ลงบัญชีพักรอใบกำกับ (GR/IR) เพราะเป็นใบตั้งหนี้ของรับสินค้า '10'
//              ซึ่งนับแล้วที่แถว 'IM_RECV'
//   'IM_RECV'  รับสินค้าที่ยังไม่มีใบตั้งหนี้จากเอกสารนั้น: IM '10' Posted (ตั้งหนี้ใน AP ล้าง GR/IR ภายหลัง) และ '12'
//              Received — ยอดเงินคำนวณจากราคาที่กรอกตอนรับ (สูตรเดียวกับ calcLineAmounts) is_billed = false
//   ไม่นับ: '13' รับฝากขาย (ยังไม่ใช่การซื้อ — ซื้อจริงตอนตัดฝากขายซึ่งมาเป็นแถว 'AP'), AP '60'/'65' มัดจำ
//
// กติกา:
//   - ประเภทเอกสารดูจาก sys_doc_type เสมอ (ไม่ดู doc_code): AP '10','35','50' = +, '30','55' = −
//   - เฉพาะ Posted (IM_RECV: '10' Posted / '12' Received) — ไม่รวม Draft/Void/Deleted
//   - เงินบาท (LC) ทุกคอลัมน์ *_lc; net_lc = ยอดก่อน VAT หลังส่วนลด, gross_lc = ก่อนส่วนลด
//   - stock_value_lc = มูลค่าสต็อกของบรรทัด IM (มีเครื่องหมายตามยอดซื้อ) — สินค้า STANDARD จะต่างจาก net_lc
//   - qty_base = จำนวนหน่วยหลักของสินค้า มีเครื่องหมายตามยอดซื้อ (ส่งคืน = ลบ); qty_doc = จำนวนตามหน่วยในเอกสาร
//   - po_id / po_detail_id: บรรทัด IM ที่อ้าง PO (ref_po_detail_id) หรือ ap_transaction.ref_po_id ของ AP ที่บันทึกเอง
'use strict';

const { ensureImPriceColumns } = require('./vatCalc');

const VIEW_VERSION = 'purchase_line v3 2026-12-21';

// ผู้บันทึก: ใบตั้งหนี้ AP บางใบเก็บรหัสผู้ใช้ (ตัวเลข) แทนชื่อผู้ใช้ — แปลงเป็น sa_user.user_name ให้ตรงกับ IM
const userSql = (x) => `(CASE WHEN ${x} ~ '^[0-9]+$' THEN COALESCE((SELECT su.user_name FROM sa_user su WHERE su.id = ${x}::int), ${x}) ELSE ${x} END)::varchar(100)`;

// ราคาที่กรอกตอนรับของบรรทัด IM (d) — unit_cost_fc สกุลเงินเอกสาร; เอกสารเก่าไม่มี = unit_cost บาท ไม่มีส่วนลด/ราคารวม VAT
// สูตรเดียวกับ calcLineAmounts · คืน 2 lateral ชื่อ <x>p (rt vr incl) และ <x>f (gross_fc net_fc total_fc)
const recvLaterals = (x, d, incl, rate, join = 'CROSS JOIN LATERAL', on = '') => `
  ${join} (
      SELECT CASE WHEN ${d}.unit_cost_fc IS NULL THEN 1 ELSE COALESCE(${rate}, 1) END AS rt,
             CASE WHEN COALESCE(${d}.vat_type, 'NOVAT') = 'NOVAT' THEN 0 ELSE COALESCE(${d}.vat_rate, 0) END AS vr,
             (${incl} IS TRUE AND ${d}.unit_cost_fc IS NOT NULL
              AND COALESCE(${d}.vat_type, 'NOVAT') <> 'NOVAT' AND COALESCE(${d}.vat_rate, 0) > 0) AS incl,
             CASE WHEN COALESCE(${d}.is_free, false) THEN 0 ELSE ABS(COALESCE(${d}.qty, 0)) * COALESCE(${d}.unit_cost_fc, ${d}.unit_cost, 0) END AS entered,
             CASE WHEN COALESCE(${d}.is_free, false) THEN 0
                  WHEN ${d}.unit_cost_fc IS NULL THEN ABS(COALESCE(${d}.qty, 0)) * COALESCE(${d}.unit_cost, 0)
                  WHEN ${d}.discount_amount IS NOT NULL THEN ABS(COALESCE(${d}.qty, 0)) * ${d}.unit_cost_fc - ${d}.discount_amount
                  ELSE ABS(COALESCE(${d}.qty, 0)) * ${d}.unit_cost_fc * (1 - COALESCE(${d}.discount_percent, 0) / 100) END AS after_disc
  ) ${x}p ${on}
  ${join} (
      SELECT CASE WHEN ${x}p.incl THEN ROUND(${x}p.entered * 100 / (100 + ${x}p.vr), 2) ELSE ROUND(${x}p.entered, 2) END AS gross_fc,
             CASE WHEN ${x}p.incl THEN ROUND(ROUND(${x}p.after_disc, 2) - ROUND(ROUND(${x}p.after_disc, 2) * ${x}p.vr / (100 + ${x}p.vr), 2), 2)
                  ELSE ROUND(${x}p.after_disc, 2) END AS net_fc,
             ROUND(${x}p.after_disc, 2) AS total_fc
  ) ${x}f ${on}`;

const PURCHASE_LINE_SQL = `
SELECT CASE WHEN a.im_id IS NULL THEN 'AP' ELSE 'IM' END::varchar(8) AS source,
       COALESCE(a.im_doc_id, a.doc_id) AS doc_id,
       COALESCE(a.im_doc_no, a.doc_no) AS doc_no,
       COALESCE(a.im_sys_doc_type, a.ap_sys_doc_type)::varchar(4) AS sys_doc_type,
       CASE WHEN a.im_id IS NULL THEN '21' ELSE '31' END::varchar(4) AS sys_module,
       a.doc_date, a.period_id, a.sg::int AS sign, true AS is_billed,
       a.id AS ap_transaction_id, d.id AS ap_detail_id, a.doc_no AS ap_doc_no,
       a.im_id AS im_transaction_id, l.id AS im_detail_id,
       a.vendor_id, a.branch_id, a.im_warehouse_id AS warehouse_id,
       COALESCE(pd.header_id, a.ref_po_id) AS po_id, l.ref_po_detail_id AS po_detail_id,
       COALESCE(l.item_id, it.id) AS item_id,
       COALESCE(l.item_code, NULLIF(d.item_code, '')) AS item_code,
       COALESCE(NULLIF(l.item_name, ''), d.description) AS item_name,
       COALESCE(l.is_free, false) AS is_free,
       (a.sg * COALESCE(ABS(l.qty), CASE WHEN it.id IS NOT NULL THEN d.quantity END, 0))::numeric(20,6) AS qty_base,
       (a.sg * COALESCE(d.quantity, 0))::numeric(20,6) AS qty_doc,
       d.unit_code::varchar(50) AS unit_code,
       (a.sg * (COALESCE(d.subtotal_lc, 0) + ROUND(COALESCE(d.discount_amount_fc, 0) * COALESCE(a.exchange_rate, 1), 2)))::numeric(18,2) AS gross_lc,
       (a.sg * ROUND(COALESCE(d.discount_amount_fc, 0) * COALESCE(a.exchange_rate, 1), 2))::numeric(18,2) AS discount_lc,
       (a.sg * COALESCE(d.subtotal_lc, 0))::numeric(18,2) AS net_lc,
       (a.sg * COALESCE(d.vat_amount_lc, 0))::numeric(18,2) AS vat_lc,
       (a.sg * ABS(COALESCE(l.total_value_lc, 0)))::numeric(18,4) AS stock_value_lc,
       a.currency_id, a.exchange_rate, (a.sg * COALESCE(d.subtotal_fc, 0))::numeric(18,2) AS net_fc,
       d.expense_account_id, d.vat_type,
       COALESCE(d.dim1_id, a.dim1_id) AS dim1_id, COALESCE(d.dim2_id, a.dim2_id) AS dim2_id, COALESCE(d.dim3_id, a.dim3_id) AS dim3_id,
       COALESCE(d.dim4_id, a.dim4_id) AS dim4_id, COALESCE(d.dim5_id, a.dim5_id) AS dim5_id,
       -- ราคาตอนรับของ (บาท ก่อน VAT หลังส่วนลด ตามราคาที่กรอกในใบรับ) — เฉพาะบรรทัดรับสินค้า ใช้เทียบราคา PO / รับ / ใบแจ้งหนี้
       (CASE WHEN l.id IS NULL OR a.im_sys_doc_type NOT IN ('10', '11', '12', '14') THEN NULL
             ELSE a.sg * ROUND(rf.net_fc * rp.rt, 2) END)::numeric(18,2) AS recv_net_lc,
       ${userSql('COALESCE(a.im_created_by, a.created_by)')} AS created_by
  FROM ap_transaction t
  JOIN sa_module_document s ON s.id = t.doc_id AND s.sys_doc_type IN ('10', '30', '35', '50', '55')
  -- ไม่ใช้ CTE: วิวต้องให้เงื่อนไขวันที่/ผู้ขายของรายงานลงไปถึงดัชนีของ ap_transaction ได้
  CROSS JOIN LATERAL (
      SELECT t.*, s.sys_doc_type AS ap_sys_doc_type, CASE WHEN s.sys_doc_type IN ('30', '55') THEN -1 ELSE 1 END AS sg,
             im.id AS im_id, im.doc_id AS im_doc_id, im.doc_no AS im_doc_no, im.warehouse_id AS im_warehouse_id,
             im.sys_doc_type AS im_sys_doc_type, im.price_includes_vat AS im_incl, im.exchange_rate AS im_rate, im.created_by AS im_created_by
        FROM (SELECT 1) z
        LEFT JOIN LATERAL (SELECT i.id, i.doc_id, i.doc_no, i.warehouse_id, ims.sys_doc_type, i.price_includes_vat, i.exchange_rate, i.created_by
                             FROM im_transaction i JOIN sa_module_document ims ON ims.id = i.doc_id
                            WHERE i.linked_ap_transaction_id = t.id ORDER BY i.id LIMIT 1) im ON true
  ) a
  JOIN ap_transaction_detail d ON d.header_id = t.id
  -- บรรทัด AP ลำดับที่ n (line_no เริ่ม 1) = บรรทัด IM ลำดับที่ n
  LEFT JOIN LATERAL (SELECT x.* FROM im_transaction_detail x WHERE x.header_id = a.im_id
                      ORDER BY x.line_no, x.id OFFSET GREATEST(d.line_no - 1, 0) LIMIT 1) l ON a.im_id IS NOT NULL
  LEFT JOIN po_transaction_detail pd ON pd.id = l.ref_po_detail_id${recvLaterals('r', 'l', 'a.im_incl', 'a.im_rate', 'LEFT JOIN LATERAL', 'ON true')}
  LEFT JOIN im_item it ON a.im_id IS NULL AND NULLIF(d.item_code, '') IS NOT NULL AND it.item_code = d.item_code
 WHERE t.status = 'Posted'
   AND (a.im_id IS NOT NULL OR d.expense_account_id IS NULL
        OR NOT EXISTS (SELECT 1 FROM im_gl_account_setup g WHERE g.grir_account_id = d.expense_account_id))
UNION ALL
SELECT 'IM_RECV', t.doc_id, t.doc_no, s.sys_doc_type, '31', t.doc_date, t.period_id, 1, false,
       NULL, NULL, NULL, t.id, d.id,
       t.vendor_id, t.branch_id, t.warehouse_id, pd.header_id, d.ref_po_detail_id,
       d.item_id, d.item_code, d.item_name, COALESCE(d.is_free, false),
       ABS(COALESCE(d.qty, 0))::numeric(20,6), COALESCE(ABS(d.uom_qty), ABS(d.qty), 0)::numeric(20,6), u.uom_code::varchar(50),
       ROUND(f.gross_fc * p.rt, 2)::numeric(18,2),
       (ROUND(f.gross_fc * p.rt, 2) - ROUND(f.net_fc * p.rt, 2))::numeric(18,2),
       ROUND(f.net_fc * p.rt, 2)::numeric(18,2),
       (CASE WHEN p.incl THEN ROUND(f.total_fc * p.rt, 2) - ROUND(f.net_fc * p.rt, 2)
             ELSE ROUND(ROUND(f.net_fc * p.rt, 2) * p.vr / 100, 2) END)::numeric(18,2),
       ABS(COALESCE(d.total_value_lc, 0))::numeric(18,4),
       t.currency_id, t.exchange_rate, f.net_fc::numeric(18,2), NULL::int, d.vat_type,
       COALESCE(d.dim1_id, t.dim1_id), COALESCE(d.dim2_id, t.dim2_id), COALESCE(d.dim3_id, t.dim3_id),
       COALESCE(d.dim4_id, t.dim4_id), COALESCE(d.dim5_id, t.dim5_id),
       ROUND(f.net_fc * p.rt, 2)::numeric(18,2), ${userSql('t.created_by')}
  FROM im_transaction t
  JOIN sa_module_document s ON s.id = t.doc_id
  JOIN im_transaction_detail d ON d.header_id = t.id
  LEFT JOIN po_transaction_detail pd ON pd.id = d.ref_po_detail_id
  LEFT JOIN im_uom u ON u.id = d.uom_id
  -- ราคาที่กรอกตอนรับ — สูตร calcLineAmounts (recvLaterals)${recvLaterals('', 'd', 't.price_includes_vat', 't.exchange_rate')}
 WHERE ((s.sys_doc_type = '10' AND t.status = 'Posted') OR (s.sys_doc_type = '12' AND t.status = 'Received'))
   AND t.linked_ap_transaction_id IS NULL`;

const done = new Set();

// สร้าง/อัปเดตวิว — เทียบเวอร์ชันจาก COMMENT ของวิว เปลี่ยน SQL แล้วแก้ VIEW_VERSION วิวจะสร้างใหม่เอง
const ensurePurchaseLineView = async (db) => {
    // รายงานต่อ im_item it แล้วใช้ it.brand_id — ต้องมีคอลัมน์ก่อน (เหมือน ensureSalesLineView)
    await require('../controllers/im/imItemBrandController').ensureImItemBrandTable(db);
    const key = db.options?.database || db.database || 'default';
    if (done.has(key)) return;
    const cur = (await db.query(`SELECT obj_description(to_regclass('public.v_purchase_line'), 'pg_class') AS v`)).rows[0].v;
    if (cur !== VIEW_VERSION) {
        await ensureImPriceColumns(db);
        await db.query(`CREATE INDEX IF NOT EXISTS ix_im_transaction_linked_ap ON im_transaction (linked_ap_transaction_id) WHERE linked_ap_transaction_id IS NOT NULL`);
        await db.query(`DROP VIEW IF EXISTS v_purchase_line`);
        await db.query(`CREATE VIEW v_purchase_line AS ${PURCHASE_LINE_SQL}`);
        await db.query(`COMMENT ON VIEW v_purchase_line IS '${VIEW_VERSION}'`);
    }
    const clean = (await db.query(`SELECT txid_current_if_assigned() IS NULL AS c`)).rows[0].c;
    if (clean) done.add(key);
};

module.exports = { ensurePurchaseLineView, VIEW_VERSION };
