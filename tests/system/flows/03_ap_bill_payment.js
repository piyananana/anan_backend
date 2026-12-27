// AP: ใบตั้งหนี้ ร่าง -> Post -> GL; ใบจ่ายชำระ ('80') โอน + หัก ณ ที่จ่าย -> ยอดคงค้าง / cm_payment / แถว WHT / GL;
// ยกเลิกใบจ่ายคืนยอด; จ่ายเกินยอดคงค้างต้องถูกปฏิเสธ
// พฤติกรรมอิง sa_module_document.sys_doc_type เท่านั้น ('10' ใบตั้งหนี้, '80' ใบจ่ายชำระ)
'use strict';
const DATE = '2026-12-15';
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.006;

async function loadCtx(t) {
  const doc = async (sdt) => (await t.q(`SELECT d.id, d.doc_code FROM sa_module_document d JOIN ap_gl_account_setup s ON s.doc_code=d.doc_code
      WHERE d.sys_module='21' AND d.sys_doc_type=$1 AND d.is_active AND s.gl_doc_id IS NOT NULL ORDER BY d.id LIMIT 1`, [sdt]))[0];
  const bill = await doc('10');
  const pay = await doc('80');
  const setup = async (code) => (await t.q(`SELECT * FROM ap_gl_account_setup WHERE doc_code=$1`, [code]))[0];
  const billSetup = await setup(bill.doc_code);
  const paySetup = await setup(pay.doc_code);
  // ผู้ขายที่มีบัญชีเจ้าหนี้ (ผู้ขาย/กลุ่ม) และไม่ระงับจ่าย
  const vendor = (await t.q(`SELECT v.*, COALESCE(v.ap_account_id, g.ap_account_id) AS eff_ap FROM ap_vendor v LEFT JOIN ap_vendor_group g ON g.id=v.vendor_group_id
      WHERE v.is_active AND NOT COALESCE(v.payment_hold,false) AND COALESCE(v.ap_account_id, g.ap_account_id) IS NOT NULL ORDER BY v.vendor_code LIMIT 1`))[0];
  const bank = (await t.q(`SELECT id, gl_account_id FROM cm_bank_account WHERE is_active AND cm_type='BANK' AND gl_account_id IS NOT NULL ORDER BY id LIMIT 1`))[0];
  const pm = (await t.q(`SELECT id, method_code, method_name_th, method_type FROM cm_payment_method WHERE method_type='TRANSFER' ORDER BY id LIMIT 1`))[0];
  const wht = (await t.q(`SELECT id, wht_name, wht_rate::float AS wht_rate, income_type FROM cd_wht_type WHERE wht_rate::float = 3 ORDER BY id LIMIT 1`))[0];
  const cur = (await t.q(`SELECT id FROM cd_currency WHERE currency_code='THB'`))[0];
  return { bill, pay, billSetup, paySetup, vendor, bank, pm, wht, cur };
}

function billBody(c, { base = 10000, action = 'Draft', taxInv = 'TI-SYS-001' } = {}) {
  const vat = r2(base * 0.07), total = r2(base + vat);
  return { action,
    header: { doc_id: c.bill.id, doc_no: 'AUTO', doc_date: DATE, due_date: DATE, vendor_id: c.vendor.id, vendor_code: c.vendor.vendor_code,
      vendor_name_th: c.vendor.vendor_name_th, currency_id: c.cur.id, currency_code: 'THB', exchange_rate: 1,
      subtotal_fc: base, discount_amount_fc: 0, before_vat_fc: base, vat_amount_fc: vat, total_amount_fc: total,
      subtotal_lc: base, discount_amount_lc: 0, before_vat_lc: base, vat_amount_lc: vat, total_amount_lc: total,
      description: '[SYSTEST] ใบตั้งหนี้', price_includes_vat: false, tax_invoice_no: taxInv, tax_invoice_date: DATE, created_by: 'sys01' },
    details: [{ line_no: 1, item_name: 'ค่าบริการทดสอบ', description: 'ค่าบริการทดสอบ', quantity: 1, unit_price_fc: base,
      discount_percent: 0, discount_amount_fc: 0, subtotal_fc: base, vat_type: 'VAT7', vat_rate: 7, vat_amount_fc: vat, total_amount_fc: total,
      expense_account_id: c.billSetup.expense_account_id, subtotal_lc: base, vat_amount_lc: vat, total_amount_lc: total, is_deferred_vat: false }],
    applies: [], payments: [], whts: [] };
}

// ใบจ่ายชำระแบบหน้าจอ: ยอดรวม = ยอดตัดใบตั้งหนี้ − มัดจำ − ใบลดหนี้ (ก่อนหัก ณ ที่จ่าย), ช่องทางจ่าย = ยอดรวม − WHT
function payBody(c, { invoices = [], cns = [], advances = [], whtBase = 0, action = 'Draft', refNo = null } = {}) {
  const inv = invoices.reduce((s, a) => s + a.amount, 0);
  const total = r2(inv - advances.reduce((s, a) => s + a.amount, 0) - cns.reduce((s, a) => s + a.amount, 0));
  const whtAmt = whtBase ? r2(whtBase * c.wht.wht_rate / 100) : 0;
  const cash = r2(total - whtAmt);
  return { action,
    header: { doc_id: c.pay.id, doc_no: 'AUTO', doc_date: DATE, vendor_id: c.vendor.id, vendor_code: c.vendor.vendor_code, vendor_name_th: c.vendor.vendor_name_th,
      currency_id: c.cur.id, currency_code: 'THB', exchange_rate: 1,
      subtotal_fc: total, discount_amount_fc: 0, before_vat_fc: total, vat_amount_fc: 0, total_amount_fc: total,
      subtotal_lc: total, discount_amount_lc: 0, before_vat_lc: total, vat_amount_lc: 0, total_amount_lc: total,
      ref_no: refNo, description: '[SYSTEST] จ่ายชำระ', created_by: 'sys01' },
    details: [],
    applies: [
      ...invoices.map(a => ({ applied_to_id: a.id, applied_amount_fc: a.amount, applied_amount_lc: a.amount, apply_type: 'invoice' })),
      ...advances.map(a => ({ applied_to_id: a.id, applied_amount_fc: a.amount, applied_amount_lc: a.amount, apply_type: 'advance' })),
      ...cns.map(a => ({ applied_to_id: a.id, applied_amount_fc: a.amount, applied_amount_lc: a.amount, apply_type: 'cn' })),
    ],
    payments: cash > 0 ? [{ line_no: 1, payment_method_id: c.pm.id, payment_method_code: c.pm.method_code, payment_method_name: c.pm.method_name_th,
      payment_method_type: c.pm.method_type, cm_bank_account_id: c.bank.id, amount_lc: cash, amount_fc: cash, payment_date: DATE }] : [],
    whts: whtAmt ? [{ wht_type_id: c.wht.id, wht_type: c.wht.wht_name, income_type: c.wht.income_type, wht_rate: c.wht.wht_rate,
      base_amount_lc: whtBase, wht_amount_lc: whtAmt, description: null }] : [],
    _cash: cash, _wht: whtAmt, _total: total };
}

async function glLines(t, glId) {
  return t.q(`SELECT d.account_id, a.account_code, d.debit_lc::float dr, d.credit_lc::float cr FROM gl_entry_detail d JOIN gl_account a ON a.id=d.account_id
      WHERE d.header_id=$1 ORDER BY d.line_no`, [glId]);
}
const sumAcc = (lines, acc) => lines.filter(l => Number(l.account_id) === Number(acc)).reduce((s, l) => s + l.dr - l.cr, 0);
const balanced = (lines) => near(lines.reduce((s, l) => s + l.dr, 0), lines.reduce((s, l) => s + l.cr, 0));
const fmtGl = (lines) => lines.map(l => `${l.account_code} ${l.dr ? 'Dr ' + l.dr : 'Cr ' + l.cr}`).join(', ');
const txRow = async (t, id) => (await t.q(`SELECT id, doc_no, status, total_amount_lc::float total, paid_amount_lc::float paid, balance_amount_lc::float bal,
    wht_amount_lc::float wht, gl_entry_id, ap_account_id FROM ap_transaction WHERE id=$1`, [id]))[0];

module.exports = {
  name: 'ใบตั้งหนี้ + ใบจ่ายชำระ (โอน + หัก ณ ที่จ่าย)', module: 'AP',
  desc: 'ตั้งหนี้ร่าง->Post, จ่ายชำระหัก ณ ที่จ่ายโดยโอน, ตรวจ GL/cm_payment/WHT, ยกเลิกคืนยอด, กันจ่ายเกิน',
  loadCtx, billBody, payBody, glLines, sumAcc, balanced, fmtGl, txRow,
  async run(t) {
    const c = await loadCtx(t);
    // นโยบายการจ่าย: ยกเกณฑ์ไม่ต้องอนุมัติ (ทดสอบการอนุมัติแยกที่ 03_ap_controls) — ย้อนกลับตอนจบ
    await t.q(`INSERT INTO ap_payment_policy (id, no_approval_max_amount) VALUES (1, 99999999) ON CONFLICT (id) DO UPDATE SET no_approval_max_amount = 99999999`);
    t.note('ข้อมูลตั้งต้น', `ผู้ขาย ${c.vendor.vendor_code} (บัญชีเจ้าหนี้ ${c.vendor.eff_ap}), ตั้งหนี้ ${c.bill.doc_code}, จ่าย ${c.pay.doc_code}, ธนาคาร ${c.bank.id}/GL ${c.bank.gl_account_id}, WHT ${c.wht.id}`);
    let billId, payId;

    await t.step('สร้างใบตั้งหนี้ร่าง 10,000 + VAT 7%', async () => {
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', billBody(c)), 'create bill');
      billId = r.id;
      const tx = await txRow(t, billId);
      t.expect(tx.status === 'Draft', `สถานะ ${tx.status}`);
      t.expect(!tx.gl_entry_id, 'ร่างไม่ควรมีรายการบัญชี');
      t.expect(near(tx.bal, 10700), `ยอดคงค้าง ${tx.bal}`);
      return `เลขที่ ${tx.doc_no}`;
    });

    await t.step('แก้ไขร่างแล้ว Post ใบตั้งหนี้ -> GL Dr ค่าใช้จ่าย/ภาษีซื้อ Cr เจ้าหนี้', async () => {
      t.ok(await t.api.put(`/api/ap/ap_transaction/${billId}`, billBody(c)), 'update');
      t.ok(await t.api.put(`/api/ap/ap_transaction/${billId}/post`, {}), 'post');
      const tx = await txRow(t, billId);
      t.expect(tx.status === 'Posted', `สถานะ ${tx.status}`);
      t.expect(tx.gl_entry_id, 'ไม่มี gl_entry_id');
      const gl = await glLines(t, tx.gl_entry_id);
      t.expect(balanced(gl), `GL ไม่สมดุล: ${fmtGl(gl)}`);
      t.expect(near(sumAcc(gl, c.vendor.eff_ap), -10700), `Cr เจ้าหนี้ ${c.vendor.eff_ap} ไม่ใช่ 10,700: ${fmtGl(gl)}`);
      t.expect(near(sumAcc(gl, c.billSetup.vat_input_account_id), 700), `Dr ภาษีซื้อไม่ใช่ 700: ${fmtGl(gl)}`);
      t.expect(near(sumAcc(gl, c.billSetup.expense_account_id), 10000), `Dr ค่าใช้จ่ายไม่ใช่ 10,000: ${fmtGl(gl)}`);
      const vt = await t.q(`SELECT COALESCE(SUM(vat_amount_lc),0)::float v FROM vt_transaction WHERE module_code='AP' AND source_header_id=$1 AND NOT is_voided`, [billId]);
      t.expect(near(vt[0].v, 700), `รายงานภาษีซื้อ ${vt[0].v}`);
      return fmtGl(gl);
    });

    await t.step('ใบตั้งหนี้ปรากฏในรายการค้างจ่ายของผู้ขาย', async () => {
      const r = t.ok(await t.api.get(`/api/ap/ap_transaction/open_invoices?vendor_id=${c.vendor.id}`), 'open_invoices');
      const row = (Array.isArray(r) ? r : r.rows || []).find(x => Number(x.id) === Number(billId));
      t.expect(row, 'ไม่พบใบตั้งหนี้ในรายการค้างจ่าย');
      t.expect(near(row.balance_amount_lc, 10700), `ยอดค้าง ${row.balance_amount_lc}`);
    }, { critical: false });

    let pb;
    await t.step('จ่ายชำระโอน หัก ณ ที่จ่าย 3% (Post ทันที)', async () => {
      pb = payBody(c, { invoices: [{ id: billId, amount: 10700 }], whtBase: 10000, action: 'Post' });
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', pb), 'create payment');
      payId = r.id;
      const p = await txRow(t, payId);
      t.expect(p.status === 'Posted', `สถานะใบจ่าย ${p.status}`);
      t.expect(near(p.wht, 300), `wht_amount_lc ${p.wht}`);
      const b = await txRow(t, billId);
      t.expect(near(b.bal, 0) && near(b.paid, 10700), `ใบตั้งหนี้คงค้าง ${b.bal} จ่ายแล้ว ${b.paid}`);
      return `ใบจ่าย ${p.doc_no} โอน ${pb._cash} หัก ณ ที่จ่าย ${pb._wht}`;
    });

    await t.step('GL ใบจ่าย: Dr เจ้าหนี้ 10,700 / Cr ธนาคาร 10,400 / Cr ภาษีหัก ณ ที่จ่ายค้างจ่าย 300', async () => {
      const p = await txRow(t, payId);
      const gl = await glLines(t, p.gl_entry_id);
      t.expect(balanced(gl), `GL ไม่สมดุล: ${fmtGl(gl)}`);
      t.expect(near(sumAcc(gl, c.vendor.eff_ap), 10700), `Dr เจ้าหนี้: ${fmtGl(gl)}`);
      t.expect(near(sumAcc(gl, c.bank.gl_account_id), -10400), `Cr ธนาคาร: ${fmtGl(gl)}`);
      t.expect(near(sumAcc(gl, c.paySetup.wht_payable_account_id), -300), `Cr WHT ค้างจ่าย: ${fmtGl(gl)}`);
      return fmtGl(gl);
    }, { critical: false });

    await t.step('รายการจ่ายธนาคาร (cm_payment) และแถวภาษีหัก ณ ที่จ่าย', async () => {
      const cm = await t.q(`SELECT amount_lc::float amt, bank_account_id, status, payment_method_type FROM cm_payment WHERE ap_transaction_id=$1`, [payId]);
      t.expect(cm.length === 1, `cm_payment ${cm.length} แถว`);
      t.expect(near(cm[0].amt, 10400), `cm_payment ยอด ${cm[0].amt}`);
      t.expect(Number(cm[0].bank_account_id) === Number(c.bank.id), `บัญชีธนาคาร ${cm[0].bank_account_id}`);
      t.expect(cm[0].status === 'Pending', `สถานะ ${cm[0].status}`);
      const w = await t.q(`SELECT wht_type_id, wht_rate::float rate, base_amount_lc::float base, wht_amount_lc::float amt FROM ap_transaction_wht WHERE header_id=$1`, [payId]);
      t.expect(w.length === 1 && near(w[0].amt, 300) && near(w[0].base, 10000) && Number(w[0].wht_type_id) === Number(c.wht.id), `WHT ${JSON.stringify(w)}`);
      return `cm_payment ${cm[0].amt} ${cm[0].status}; WHT ${w[0].base} x ${w[0].rate}% = ${w[0].amt}`;
    }, { critical: false });

    await t.step('ยกเลิกใบจ่ายต้องระบุเหตุผล', async () => {
      const r = await t.api.put(`/api/ap/ap_transaction/${payId}/void`, {});
      t.expect(r.status === 400, `ไม่ใส่เหตุผลได้ HTTP ${r.status}`);
    }, { critical: false });

    await t.step('ยกเลิกใบจ่าย -> ใบตั้งหนี้กลับมาค้างจ่าย, GL กลับรายการ, cm_payment Voided', async () => {
      t.ok(await t.api.put(`/api/ap/ap_transaction/${payId}/void`, { void_reason: 'systest' }), 'void');
      const p = (await t.q(`SELECT status, void_gl_entry_id FROM ap_transaction WHERE id=$1`, [payId]))[0];
      t.expect(p.status === 'Void', `สถานะ ${p.status}`);
      const b = await txRow(t, billId);
      t.expect(near(b.bal, 10700) && near(b.paid, 0), `ใบตั้งหนี้คงค้าง ${b.bal} จ่ายแล้ว ${b.paid}`);
      const rev = await glLines(t, p.void_gl_entry_id);
      t.expect(balanced(rev) && near(sumAcc(rev, c.vendor.eff_ap), -10700) && near(sumAcc(rev, c.bank.gl_account_id), 10400), `GL กลับรายการ: ${fmtGl(rev)}`);
      const cm = await t.q(`SELECT status FROM cm_payment WHERE ap_transaction_id=$1`, [payId]);
      t.expect(cm.every(x => x.status === 'Voided'), `cm_payment ${JSON.stringify(cm)}`);
      return 'คืนยอด 10,700';
    });

    await t.step('จ่ายเกินยอดคงค้างต้องถูกปฏิเสธ (ตัด 15,000 กับใบที่ค้าง 10,700)', async () => {
      const before = await txRow(t, billId);
      const r = await t.api.post('/api/ap/ap_transaction', payBody(c, { invoices: [{ id: billId, amount: 15000 }], action: 'Draft' }));
      const after = await txRow(t, billId);
      t.expect(r.status >= 400, `ระบบรับใบจ่ายร่างที่ตัดเกินยอด (HTTP ${r.status}) ใบตั้งหนี้คงค้าง ${before.bal} -> ${after.bal}`);
      return `HTTP ${r.status} ${JSON.stringify(r.body && r.body.message).slice(0, 120)}`;
    }, { critical: false, independent: true });

    await t.step('จ่ายเกินยอดคงค้างแบบ Post ต้องถูกปฏิเสธ', async () => {
      const before = await txRow(t, billId);
      const r = await t.api.post('/api/ap/ap_transaction', payBody(c, { invoices: [{ id: billId, amount: 15000 }], action: 'Post' }));
      const after = await txRow(t, billId);
      t.expect(r.status >= 400, `ระบบ Post ใบจ่ายที่ตัดเกินยอด (HTTP ${r.status}) ใบตั้งหนี้คงค้าง ${before.bal} -> ${after.bal}`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });

    await t.step('ช่องทางจ่ายน้อยกว่ายอดตัดหนี้ (ไม่มี WHT) -> ต้องถูกปฏิเสธหรือ GL สมดุล', async () => {
      const b = payBody(c, { invoices: [{ id: billId, amount: 1000 }], action: 'Post' });
      b.payments[0].amount_lc = b.payments[0].amount_fc = 900; // จ่ายจริงน้อยกว่ายอดตัดหนี้ โดยไม่มี WHT
      const r = await t.api.post('/api/ap/ap_transaction', b);
      if (r.status >= 400) return `ปฏิเสธ HTTP ${r.status}`;
      const p = await txRow(t, r.body.id);
      const gl = await glLines(t, p.gl_entry_id);
      t.expect(balanced(gl), `ระบบ Post GL ไม่สมดุล: ${fmtGl(gl)}`);
      return `รับ และ GL สมดุล ${fmtGl(gl)}`;
    }, { critical: false, independent: true });
  },
};
