// ตัวช่วยร่วมของ flow 02_ar_* / 02_cm_* (ขึ้นต้นด้วย _ เพื่อให้ run_flows ไม่รันเป็น flow)
// สร้างบอดี้แบบเดียวกับหน้าจอ Flutter (lib/ar/widgets/ar_transaction_detail_widget.dart _savePayload)
'use strict';
const DATE = '2026-12-15';
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const near = (a, b, eps = 0.005) => Math.abs(Number(a) - Number(b)) < eps;

// เอกสาร AR ตาม sys_doc_type (+ doc_code ที่ต้องการถ้ามี) — sys_module AR = '11'
async function arDoc(t, sys, code) {
  const rows = await t.q(`SELECT d.id, d.doc_code, s.gl_doc_id, s.revenue_account_id, s.vat_output_account_id, s.wht_account_id,
                                 s.advance_account_id, s.cash_account_id
                            FROM sa_module_document d LEFT JOIN ar_gl_account_setup s ON s.doc_code = d.doc_code
                           WHERE d.sys_module = '11' AND d.sys_doc_type = $1 AND d.is_active
                           ORDER BY (d.doc_code = $2) DESC, d.id LIMIT 1`, [sys, code || '']);
  if (!rows[0]) throw new Error(`ไม่พบประเภทเอกสาร AR sys_doc_type ${sys}`);
  return rows[0];
}

async function setup(t) {
  const cur = (await t.q(`SELECT id, currency_code FROM cd_currency WHERE currency_code='THB'`))[0];
  // ลูกค้านิติบุคคลที่ใช้งานอยู่ ที่หาบัญชีลูกหนี้ได้ (ลูกค้า > กลุ่ม)
  const cust = (await t.q(`SELECT c.id, c.customer_code, c.customer_name_th, COALESCE(c.ar_account_id, g.gl_account_id) AS ar_acc
                             FROM ar_customer c LEFT JOIN ar_customer_group g ON g.id = c.customer_group_id
                            WHERE c.is_active AND c.customer_code LIKE 'CO%' AND COALESCE(c.ar_account_id, g.gl_account_id) IS NOT NULL
                            ORDER BY c.id LIMIT 1`))[0];
  const branch = (await t.q(`SELECT id FROM cd_branch WHERE is_active ORDER BY id LIMIT 1`))[0];
  const pm = async (type) => (await t.q(`SELECT id, method_code, method_name_th, method_type, gl_account_id, cm_bank_account_id
                                          FROM cm_payment_method WHERE is_active AND method_type = $1 ORDER BY id LIMIT 1`, [type]))[0];
  const transfer = await pm('TRANSFER');
  const cheque = await pm('CHECK');
  const bank = (await t.q(`SELECT id, account_code, gl_account_id FROM cm_bank_account
                            WHERE is_active AND cm_type = 'BANK' AND gl_account_id IS NOT NULL AND COALESCE(currency_code,'THB')='THB'
                            ORDER BY (id = $1) DESC, id LIMIT 1`, [transfer?.cm_bank_account_id || 0]))[0];
  const wht = (await t.q(`SELECT id, wht_code, wht_name, income_type, wht_rate FROM cd_wht_type WHERE is_active AND wht_rate = 3 ORDER BY id LIMIT 1`))[0];
  return { cur, cust, branchId: branch && branch.id, transfer, cheque, bank, wht };
}

// แถววิธีรับชำระแบบหน้าจอ: บัญชี GL / บัญชีธนาคาร ตั้งต้นจากวิธีชำระ
function payRow(pm, amount, extra = {}) {
  return { line_no: 1, payment_method_id: pm.id, payment_method_code: pm.method_code, payment_method_name: pm.method_name_th,
    payment_method_type: pm.method_type, cm_bank_account_id: pm.cm_bank_account_id || null, gl_account_id: pm.gl_account_id || null,
    amount_lc: amount, amount_fc: amount, ref_no: null, payment_date: DATE, ...extra };
}

function baseHeader(S, doc, total, extra = {}) {
  return { id: 0, doc_id: doc.id, doc_no: 'AUTO', doc_date: DATE, due_date: '2027-01-14',
    customer_id: S.cust.id, customer_code: S.cust.customer_code, customer_name_th: S.cust.customer_name_th,
    ar_account_id: null, vat_account_id: doc.vat_output_account_id, gl_doc_id: doc.gl_doc_id,
    currency_id: S.cur.id, currency_code: 'THB', exchange_rate: 1,
    subtotal_fc: total, discount_amount_fc: 0, before_vat_fc: total, vat_amount_fc: 0, total_amount_fc: total,
    subtotal_lc: total, discount_amount_lc: 0, before_vat_lc: total, vat_amount_lc: 0, total_amount_lc: total,
    price_includes_vat: false, bill_discount_percent: 0, cash_discount_amount: 0,
    description: '[SYSTEST] AR', status: 'Draft', created_by: 'sys01', branch_id: S.branchId, ...extra };
}

// ใบแจ้งหนี้ / ใบลดหนี้มีรายการ / ใบมัดจำ: บรรทัดเดียว qty×price + VAT 7%
function linesBody(S, doc, { qty = 1, price, vat = 7, revenueAccountId, action = 'Draft', desc = '[SYSTEST]' }) {
  const sub = r2(qty * price), v = r2(sub * vat / 100), tot = r2(sub + v);
  const header = baseHeader(S, doc, tot, { subtotal_fc: sub, before_vat_fc: sub, vat_amount_fc: v, subtotal_lc: sub, before_vat_lc: sub, vat_amount_lc: v, description: desc });
  const details = [{ line_no: 1, item_code: null, item_name: 'บริการทดสอบระบบ', description: desc, quantity: qty, unit_code: null,
    unit_price_fc: price, discount_percent: 0, discount_amount_fc: 0, subtotal_fc: sub, vat_type: vat ? 'VAT07' : 'NOVAT', vat_rate: vat,
    vat_amount_fc: v, total_amount_fc: tot, revenue_account_id: revenueAccountId === undefined ? doc.revenue_account_id : revenueAccountId,
    subtotal_lc: sub, vat_amount_lc: v, total_amount_lc: tot, is_deferred_vat: false }];
  return { header, details, applies: [], payments: [], whts: [], action, _sub: sub, _vat: v, _total: tot };
}

// ใบเสร็จรับชำระ ('80'): total = ยอดตัดหนี้ − มัดจำ − ลดหนี้ − WHT (เหมือน _recalcTotals)
function receiptBody(S, doc, { invoices = [], advances = [], cns = [], whts = [], payments, action = 'Post', desc = '[SYSTEST] รับชำระ', extra = {} }) {
  const sum = (a) => a.reduce((s, x) => s + x.amount, 0);
  const whtTotal = whts.reduce((s, w) => s + w.wht_amount_lc, 0);
  const cash = r2(sum(invoices) - sum(advances) - sum(cns) - whtTotal);
  const header = baseHeader(S, doc, cash, { description: desc, due_date: null, ...extra });
  const applies = [
    ...invoices.map(a => ({ applied_to_id: a.id, applied_amount_fc: a.amount, applied_amount_lc: a.amount, apply_type: 'invoice' })),
    ...advances.map(a => ({ applied_to_id: a.id, applied_amount_fc: a.amount, applied_amount_lc: a.amount, apply_type: 'advance' })),
    ...cns.map(a => ({ applied_to_id: a.id, applied_amount_fc: a.amount, applied_amount_lc: a.amount, apply_type: 'cn' })),
  ];
  return { header, details: [], applies, payments: payments || [payRow(S.transfer, cash)], whts, action, _cash: cash };
}

const arRow = async (t, id) => (await t.q(`SELECT t.id, t.doc_no, t.status, t.gl_entry_id, t.void_gl_entry_id, t.ar_account_id,
     t.total_amount_lc::float total, t.paid_amount_lc::float paid, t.balance_amount_lc::float bal, t.wht_amount_lc::float wht
   FROM ar_transaction t WHERE t.id = $1`, [id]))[0];

// รายการบัญชี: ตรวจว่ามีและ Dr = Cr แล้วคืนตัวช่วยหาเดบิต/เครดิตต่อบัญชี
async function glOf(t, glId, label = 'GL') {
  t.expect(glId, `${label}: ไม่มี gl_entry_id`);
  const h = (await t.q(`SELECT id, doc_no, status, total_debit_lc::float dr, total_credit_lc::float cr FROM gl_entry_header WHERE id=$1`, [glId]))[0];
  t.expect(h, `${label}: ไม่พบหัวรายการบัญชี ${glId}`);
  const lines = await t.q(`SELECT account_id, debit_lc::float dr, credit_lc::float cr FROM gl_entry_detail WHERE header_id=$1 ORDER BY line_no`, [glId]);
  t.expect(lines.length >= 2, `${label}: มีบรรทัดบัญชี ${lines.length} บรรทัด`);
  const dr = r2(lines.reduce((s, l) => s + l.dr, 0)), cr = r2(lines.reduce((s, l) => s + l.cr, 0));
  t.expect(near(dr, cr), `${label} ไม่สมดุล: เดบิต ${dr} / เครดิต ${cr}`);
  t.expect(near(h.dr, dr) && near(h.cr, cr), `${label}: ยอดหัวรายการ (${h.dr}/${h.cr}) ไม่ตรงกับบรรทัด (${dr}/${cr})`);
  const acc = (id) => { const ls = lines.filter(l => Number(l.account_id) === Number(id)); return { dr: r2(ls.reduce((s, l) => s + l.dr, 0)), cr: r2(ls.reduce((s, l) => s + l.cr, 0)), n: ls.length }; };
  return { h, lines, dr, cr, acc };
}

const fmt = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

module.exports = { DATE, r2, near, fmt, arDoc, setup, payRow, baseHeader, linesBody, receiptBody, arRow, glOf };
