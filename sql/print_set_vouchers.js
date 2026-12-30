// sql/print_set_vouchers.js — ตั้งค่าครั้งเดียว: ฟอร์มใบสำคัญจ่าย AP/CM และใบสำคัญรับ (ชุดพิมพ์ D5 — user 2026-12-30)
//   node sql/print_set_vouchers.js <database>
//   - PV_AP_A4_LOGO (PAYMENT_VOUCHER): คัดลอกจาก PV_A4_LOGO เปลี่ยนตารางเป็น เลขที่อ้างอิง / รายการ / จำนวนเงิน, ตัดแถวหักมัดจำ
//   - RV_A4_LOGO (RECEIPT_VOUCHER): คัดลอกจาก PV_A4_LOGO เปลี่ยนเป็นผู้จ่ายเงิน / ภาษีขาย / ถูกหัก ณ ที่จ่าย / รับสุทธิ
//   - ผูกเป็นฟอร์มของประเภทเอกสาร AP 60/80 + CM 20/25/30/40 (PV_AP) และ CM 10/15 + AP 65 (RV) ที่ยังไม่ได้ผูก
//   รันซ้ำได้ (ฟอร์มที่มีอยู่แล้วไม่สร้างใหม่ / ประเภทเอกสารที่ผูกแล้วไม่เปลี่ยน)
'use strict';
const { Pool } = require('pg');
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });


const TABLE_COLS = [
  { w: 11, align: 'C', field: 'line_no', title: 'ลำดับ' },
  { w: 32, align: 'L', field: 'item_code', title: 'เลขที่อ้างอิง/บัญชี' },
  { w: 105, align: 'L', field: 'item_desc', title: 'รายการ' },
  { w: 38, align: 'R', field: 'amount', title: 'จำนวนเงิน' },
];

const build = (src, kind) => {
  const pre = kind === 'RV' ? 'pfrv' : 'pfpa';
  const out = [];
  for (const e0 of src.elements) {
    const e = { ...e0, id: e0.id.replace(/^pfpv/, pre) };
    const t = e.text, fd = e.field;
    if (e.type === 'table') e.columns = TABLE_COLS;
    // ตัดแถวหักมัดจำ (AP/CM ไม่มี) แล้วเลื่อนแถวภาษีหัก ณ ที่จ่ายขึ้นแทน
    if (t === 'หักเงินมัดจำ' || fd === 'deposit_total') continue;
    if (t === 'หักภาษี ณ ที่จ่าย' || fd === 'wht_amount') e.y = 200.5;
    if (kind === 'RV') {
      if (t === ' ใบสำคัญจ่าย ') e.text = ' ใบสำคัญรับ ';
      else if (t === 'PAYMENT VOUCHER') e.text = 'RECEIPT VOUCHER';
      else if (t === 'จ่ายให้') e.text = 'รับจาก';
      else if (t === 'Payee') e.text = 'Received from';
      else if (t === '{vendor_code}  {vendor_name}') e.text = '{payer_code}  {payer_name}';
      else if (t === 'วันที่จ่าย') e.text = 'อ้างอิง';
      else if (t === 'Paid on') e.text = 'Ref. no.';
      else if (t === 'ภาษีซื้อ') e.text = 'ภาษีขาย';
      else if (t === 'หักภาษี ณ ที่จ่าย') e.text = 'ถูกหัก ณ ที่จ่าย';
      else if (t === 'จ่ายสุทธิ') e.text = 'รับสุทธิ';
      else if (t === '({net_paid_text})') e.text = '({net_received_text})';
      else if (t === 'ผู้รับเงิน') e.text = 'ผู้จ่ายเงิน';
      else if (t === 'Received by') e.text = 'Paid by';
      if (t === 'ส่วนลด' || fd === 'discount_amount' || fd === 'wht_certificate_nos') continue;
      if (fd && fd.startsWith('vendor_')) e.field = fd.replace('vendor_', 'payer_');
      if (fd === 'payment_date') { e.field = 'ref_no'; delete e.fmt; }
      if (fd === 'net_paid') e.field = 'net_received';
    }
    out.push(e);
  }
  return { ...src, elements: out };
};

// สร้างฟอร์ม + ผูกประเภทเอกสาร บน client ที่เปิดทรานแซกชันไว้แล้ว (ทดสอบแบบ rollback เรียกฟังก์ชันนี้ได้)
const setup = async (c, log = console.log) => {
    const base = (await c.query(`SELECT * FROM im_print_form WHERE form_code = 'PV_A4_LOGO'`)).rows[0];
    if (!base) throw new Error('ไม่พบฟอร์มต้นแบบ PV_A4_LOGO');
    const layout = typeof base.layout_json === 'string' ? JSON.parse(base.layout_json) : base.layout_json;
    const defs = [
      { code: 'PV_AP_A4_LOGO', src: 'PAYMENT_VOUCHER', module: 'AP', kind: 'PV', th: 'ใบสำคัญจ่าย A4 (AP/CM) มีโลโก้', en: 'Payment voucher A4 (AP/CM) with logo',
        docs: [['21', ['60', '80']], ['81', ['20', '25', '30', '40']]] },
      { code: 'RV_A4_LOGO', src: 'RECEIPT_VOUCHER', module: 'CM', kind: 'RV', th: 'ใบสำคัญรับ A4 มีโลโก้', en: 'Receipt voucher A4 with logo',
        docs: [['81', ['10', '15']], ['21', ['65']]] },
    ];
    for (const d of defs) {
      let id = (await c.query(`SELECT id FROM im_print_form WHERE form_code = $1`, [d.code])).rows[0]?.id;
      if (!id) {
        id = (await c.query(`
          INSERT INTO im_print_form (form_code, form_name_th, form_name_en, data_source, print_mode, paper_size, paper_width_mm, paper_height_mm,
                                     offset_x_mm, offset_y_mm, layout_json, is_default, is_active, remark, created_by, updated_by, module)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, TRUE, $13, 'system', 'system', $14) RETURNING id`,
        [d.code, d.th, d.en, d.src, base.print_mode, base.paper_size, base.paper_width_mm, base.paper_height_mm, base.offset_x_mm, base.offset_y_mm,
          JSON.stringify(build(layout, d.kind)), d.kind === 'RV', 'ชุดพิมพ์ D5 (2026-12-30)', d.module])).rows[0].id;
        log('created', d.code, id);
      }
      for (const [sysModule, types] of d.docs) {
        const r = await c.query(`
          INSERT INTO im_print_form_doc_default (doc_id, form_id)
          SELECT x.id, $1 FROM sa_module_document x
           WHERE x.sys_module = $2 AND x.sys_doc_type = ANY($3::text[]) AND x.is_doc_type
             AND NOT EXISTS (SELECT 1 FROM im_print_form_doc_default y WHERE y.doc_id = x.id)`, [id, sysModule, types]);
        log('bound', d.code, sysModule, types.join('/'), r.rowCount);
      }
    }
};

if (require.main === module) (async () => {
  const dbName = process.argv[2];
  if (!dbName) { console.error('usage: node sql/print_set_vouchers.js <database>'); process.exit(1); }
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT) || 5432,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: dbName,
  });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await setup(c);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    c.release();
    await pool.end();
  }
})();

module.exports = { setup };
