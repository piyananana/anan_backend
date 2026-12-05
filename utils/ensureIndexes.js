// utils/ensureIndexes.js — index ของคอลัมน์ที่โยงรายการลูกกับเอกสารแม่ (FK ที่ยังไม่มี index)
// user 2026-12-05 (project_system_review_round2 ข้อ 5): ไม่มี index = เปิด/โพสต์เอกสารหนึ่งใบต้องสแกนตารางรายการทั้งตาราง
// ทำตอนเริ่ม backend ทุกฐานข้อมูล — ข้ามตาราง/คอลัมน์ที่ยังไม่มี และ index ที่มีอยู่แล้ว (idempotent)
'use strict';

const CHILD_LINKS = [
  ['ar_transaction_detail', 'header_id'],
  ['cm_transaction_detail', 'header_id'],
  ['cm_transaction_payment', 'header_id'],
  ['cm_transaction_wht', 'header_id'],
  ['cm_transaction_apply', 'transaction_id'],
  ['cm_bank_statement_line', 'statement_id'],
  ['cm_bank_fx_revaluation_line', 'revaluation_id'],
  ['ap_fx_revaluation_detail', 'revaluation_id'],
  ['ap_payment_run_approval', 'run_id'],
  ['ap_payment_run_detail', 'run_id'],
  ['ap_payment_run_detail', 'ap_transaction_id'],
  ['ap_payment_run_payment', 'ap_transaction_id'],
  ['im_transaction', 'ref_im_transaction_id'],
  ['im_transaction_payment', 'header_id'],
  ['im_transaction_wht', 'header_id'],
  ['im_transaction_advance', 'header_id'],
  ['im_stock_count', 'im_transaction_id'],
  ['mo_bom_detail', 'component_bom_header_id'],
  ['mo_header', 'bom_header_id'],
  ['mo_header', 'parent_mo_id'],
  ['cd_sales_territory', 'parent_id'],
  ['gl_dimension_value', 'parent_id'],
  ['sa_menu', 'parent_id'],
];

// คืนรายชื่อ index ที่สร้างใหม่
const ensureChildIndexes = async (db) => {
  const have = (await db.query(`
      SELECT c.table_name, c.column_name,
             EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
                      WHERE i.indrelid = to_regclass('public.' || c.table_name) AND a.attname = c.column_name) AS indexed
        FROM information_schema.columns c
       WHERE c.table_schema = 'public' AND (c.table_name, c.column_name) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [CHILD_LINKS.map(x => x[0]), CHILD_LINKS.map(x => x[1])])).rows;
  const created = [];
  for (const r of have.filter(r => !r.indexed)) {
    const name = `ix_${r.table_name}_${r.column_name}`.slice(0, 63);
    await db.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${r.table_name} (${r.column_name})`);
    created.push(name);
  }
  return created;
};

module.exports = { ensureChildIndexes, CHILD_LINKS };
