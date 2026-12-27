// AP: จ่ายเงินมัดจำ ('60') แล้วหักในใบจ่ายชำระ ('80' apply_type 'advance');
//     ใบลดหนี้ ('30') หักกลบในใบจ่ายชำระ (apply_type 'cn') + ตรวจกันหักเกิน/หักโดยไม่มีใบตั้งหนี้ + ยกเลิกคืนยอด
'use strict';
const L = require('./03_ap_bill_payment');
const DATE = '2026-12-15';
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.006;

module.exports = {
  name: 'เงินมัดจำจ่าย และหักใบลดหนี้ในใบจ่ายชำระ', module: 'AP',
  desc: 'มัดจำ 60 -> หักในใบจ่าย 80; ใบลดหนี้ 30 -> หักกลบในใบจ่าย 80 (apply_type cn)',
  async run(t) {
    const c = await L.loadCtx(t);
    await t.q(`INSERT INTO ap_payment_policy (id, no_approval_max_amount) VALUES (1, 99999999) ON CONFLICT (id) DO UPDATE SET no_approval_max_amount = 99999999`);
    const dep = (await t.q(`SELECT d.id, d.doc_code FROM sa_module_document d WHERE d.sys_module='21' AND d.sys_doc_type='60' AND d.is_active ORDER BY d.id LIMIT 1`))[0];
    const cnDoc = (await t.q(`SELECT d.id, d.doc_code FROM sa_module_document d JOIN ap_gl_account_setup s ON s.doc_code=d.doc_code
        WHERE d.sys_module='21' AND d.sys_doc_type='30' AND d.is_active AND s.gl_doc_id IS NOT NULL ORDER BY d.id LIMIT 1`))[0];
    const depSetup = (await t.q(`SELECT * FROM ap_gl_account_setup WHERE doc_code=$1`, [dep.doc_code]))[0];
    const cnSetup = (await t.q(`SELECT * FROM ap_gl_account_setup WHERE doc_code=$1`, [cnDoc.doc_code]))[0];
    const other = (await t.q(`SELECT id FROM ap_vendor WHERE is_active AND id <> $1 ORDER BY id LIMIT 1`, [c.vendor.id]))[0];
    t.note('ข้อมูลตั้งต้น', `ผู้ขาย ${c.vendor.vendor_code}; มัดจำ ${dep.doc_code} (บัญชีมัดจำ ${depSetup.advance_account_id}); ใบจ่าย ${c.pay.doc_code} (บัญชีมัดจำ ${c.paySetup.advance_account_id}); ใบลดหนี้ ${cnDoc.doc_code}`);

    const newBill = async (base = 10000, ti = 'TI-SYS-DC') => {
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', L.billBody(c, { base, action: 'Post', taxInv: ti })), 'create bill');
      return r.id;
    };

    // ---------- มัดจำ ----------
    let depId, depGlAdv, billA;
    await t.step('จ่ายเงินมัดจำ 5,000 (โอน) -> GL Dr เงินมัดจำจ่าย / Cr ธนาคาร, cm_payment', async () => {
      const body = { action: 'Post',
        header: { doc_id: dep.id, doc_no: 'AUTO', doc_date: DATE, vendor_id: c.vendor.id, vendor_code: c.vendor.vendor_code, vendor_name_th: c.vendor.vendor_name_th,
          currency_id: c.cur.id, currency_code: 'THB', exchange_rate: 1, subtotal_fc: 5000, before_vat_fc: 5000, vat_amount_fc: 0, total_amount_fc: 5000,
          subtotal_lc: 5000, before_vat_lc: 5000, vat_amount_lc: 0, total_amount_lc: 5000, description: '[SYSTEST] มัดจำ', created_by: 'sys01' },
        details: [{ line_no: 1, item_name: 'มัดจำค่าบริการ', description: 'มัดจำค่าบริการ', quantity: 1, unit_price_fc: 5000, subtotal_fc: 5000,
          vat_type: 'NOVAT', vat_rate: 0, vat_amount_fc: 0, total_amount_fc: 5000, subtotal_lc: 5000, vat_amount_lc: 0, total_amount_lc: 5000, is_deferred_vat: false }],
        applies: [], whts: [],
        payments: [{ line_no: 1, payment_method_id: c.pm.id, payment_method_code: c.pm.method_code, payment_method_type: c.pm.method_type,
          cm_bank_account_id: c.bank.id, amount_lc: 5000, amount_fc: 5000, payment_date: DATE }] };
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', body), 'create deposit');
      depId = r.id;
      const d = await L.txRow(t, depId);
      t.expect(d.status === 'Posted' && near(d.bal, 5000), `สถานะ ${d.status} คงเหลือ ${d.bal}`);
      const gl = await L.glLines(t, d.gl_entry_id);
      t.expect(L.balanced(gl), `GL ไม่สมดุล ${L.fmtGl(gl)}`);
      t.expect(near(L.sumAcc(gl, c.bank.gl_account_id), -5000), `Cr ธนาคาร: ${L.fmtGl(gl)}`);
      const advLine = gl.find(l => l.dr > 0);
      depGlAdv = advLine && advLine.account_id;
      t.expect(Number(depGlAdv) === Number(depSetup.advance_account_id), `Dr ไม่ใช่บัญชีมัดจำของประเภทเอกสารมัดจำ: ${L.fmtGl(gl)}`);
      const cm = await t.q(`SELECT amount_lc::float a FROM cm_payment WHERE ap_transaction_id=$1 AND status<>'Voided'`, [depId]);
      t.expect(cm.length === 1 && near(cm[0].a, 5000), `cm_payment ${JSON.stringify(cm)}`);
      return `${d.doc_no}: ${L.fmtGl(gl)}`;
    });

    await t.step('มัดจำปรากฏในรายการมัดจำคงเหลือ', async () => {
      const r = t.ok(await t.api.get(`/api/ap/ap_transaction/open_advances?vendor_id=${c.vendor.id}`), 'open_advances');
      const row = r.find(x => Number(x.id) === Number(depId));
      t.expect(row && near(row.balance_amount_lc, 5000), `แถว ${JSON.stringify(row)}`);
    }, { critical: false });

    await t.step('หักมัดจำเกินยอดคงเหลือ (6,000 > 5,000) ต้องถูกปฏิเสธ', async () => {
      const b = await newBill(10000, 'TI-OVR');
      const r = await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: b, amount: 10700 }], advances: [{ id: depId, amount: 6000 }], action: 'Draft' }));
      const d = await L.txRow(t, depId);
      if (r.status < 400 && r.body && r.body.id) {
        await t.api.call('DELETE', `/api/ap/ap_transaction/${r.body.id}`, { reason: 'systest cleanup' }); // คืนยอดให้ขั้นถัดไป
      }
      t.expect(r.status >= 400, `ระบบรับ (HTTP ${r.status}) มัดจำคงเหลือหลังบันทึก ${d.bal}`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });

    await t.step('หักมัดจำของผู้ขายอื่นต้องถูกปฏิเสธ', async () => {
      const b = await newBill(1000, 'TI-OTH');
      const body = L.payBody(c, { invoices: [{ id: b, amount: 1070 }], advances: [{ id: depId, amount: 100 }], action: 'Draft' });
      body.header.vendor_id = other.id; // ใบจ่ายของผู้ขายอื่น อ้างมัดจำของผู้ขายนี้
      const r = await t.api.post('/api/ap/ap_transaction', body);
      if (r.status < 400 && r.body && r.body.id) await t.api.call('DELETE', `/api/ap/ap_transaction/${r.body.id}`, { reason: 'systest cleanup' });
      t.expect(r.status >= 400, `ระบบรับใบจ่ายที่หักมัดจำ/ตัดหนี้ของผู้ขายอื่น (HTTP ${r.status})`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });

    let payA;
    await t.step('ใบจ่ายชำระ 10,700 หักมัดจำ 2,000 -> โอนสุทธิ 8,700', async () => {
      billA = await newBill(10000, 'TI-DEP');
      const depBefore = (await L.txRow(t, depId)).bal;
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: billA, amount: 10700 }], advances: [{ id: depId, amount: 2000 }], action: 'Post' })), 'payment');
      payA = r.id;
      const b = await L.txRow(t, billA), d = await L.txRow(t, depId);
      t.expect(near(b.bal, 0), `ใบตั้งหนี้คงค้าง ${b.bal}`);
      t.expect(near(d.bal, depBefore - 2000), `มัดจำคงเหลือ ${depBefore} -> ${d.bal}`);
      const cm = await t.q(`SELECT amount_lc::float a FROM cm_payment WHERE ap_transaction_id=$1`, [payA]);
      t.expect(cm.length === 1 && near(cm[0].a, 8700), `cm_payment ${JSON.stringify(cm)}`);
      return `มัดจำคงเหลือ ${d.bal}`;
    });

    await t.step('GL ใบจ่ายหักมัดจำ: Dr เจ้าหนี้ 10,700 / Cr ธนาคาร 8,700 / Cr บัญชีมัดจำเดียวกับที่ใบมัดจำลงไว้ 2,000', async () => {
      const p = await L.txRow(t, payA);
      const gl = await L.glLines(t, p.gl_entry_id);
      t.expect(L.balanced(gl), `GL ไม่สมดุล ${L.fmtGl(gl)}`);
      t.expect(near(L.sumAcc(gl, c.vendor.eff_ap), 10700) && near(L.sumAcc(gl, c.bank.gl_account_id), -8700), `เจ้าหนี้/ธนาคาร: ${L.fmtGl(gl)}`);
      t.expect(near(L.sumAcc(gl, depGlAdv), -2000),
        `ล้างมัดจำผิดบัญชี: ใบมัดจำ Dr บัญชี id ${depGlAdv} แต่ใบจ่าย Cr ${gl.filter(l => l.cr > 0 && Number(l.account_id) !== Number(c.bank.gl_account_id)).map(l => l.account_code + ' (id ' + l.account_id + ')').join(', ')} — ${L.fmtGl(gl)}`);
      return L.fmtGl(gl);
    }, { critical: false });

    await t.step('ยกเลิกใบจ่ายหักมัดจำ -> มัดจำและใบตั้งหนี้คืนยอด', async () => {
      t.ok(await t.api.put(`/api/ap/ap_transaction/${payA}/void`, { void_reason: 'systest' }), 'void');
      const b = await L.txRow(t, billA), d = await L.txRow(t, depId);
      t.expect(near(b.bal, 10700) && near(d.bal, 5000), `ใบตั้งหนี้ ${b.bal} มัดจำ ${d.bal}`);
    }, { critical: false });

    await t.step('รับคืนเงินมัดจำ (65) 1,000 -> GL Dr ธนาคาร / Cr บัญชีมัดจำเดียวกับที่ใบมัดจำลงไว้', async () => {
      const rf = (await t.q(`SELECT d.id, d.doc_code FROM sa_module_document d JOIN ap_gl_account_setup s ON s.doc_code=d.doc_code
          WHERE d.sys_module='21' AND d.sys_doc_type='65' AND d.is_active AND s.gl_doc_id IS NOT NULL ORDER BY d.id LIMIT 1`))[0];
      if (!rf) return 'ไม่มีประเภทเอกสารรับคืนมัดจำที่ตั้งค่าบัญชีแล้ว';
      const body = { action: 'Post',
        header: { doc_id: rf.id, doc_no: 'AUTO', doc_date: DATE, vendor_id: c.vendor.id, vendor_code: c.vendor.vendor_code, vendor_name_th: c.vendor.vendor_name_th,
          currency_id: c.cur.id, currency_code: 'THB', exchange_rate: 1, subtotal_fc: 1000, before_vat_fc: 1000, vat_amount_fc: 0, total_amount_fc: 1000,
          subtotal_lc: 1000, before_vat_lc: 1000, vat_amount_lc: 0, total_amount_lc: 1000, description: '[SYSTEST] รับคืนมัดจำ', created_by: 'sys01' },
        details: [], whts: [],
        applies: [{ applied_to_id: depId, applied_amount_lc: 1000, applied_amount_fc: 1000, apply_type: 'advance_refund' }],
        payments: [{ line_no: 1, payment_method_id: c.pm.id, payment_method_code: c.pm.method_code, payment_method_type: c.pm.method_type,
          cm_bank_account_id: c.bank.id, amount_lc: 1000, amount_fc: 1000, payment_date: DATE }] };
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', body), 'create refund');
      const x = await L.txRow(t, r.id), d = await L.txRow(t, depId);
      const gl = await L.glLines(t, x.gl_entry_id);
      t.expect(L.balanced(gl), `GL ไม่สมดุล ${L.fmtGl(gl)}`);
      t.expect(near(L.sumAcc(gl, depGlAdv), -1000), `ล้างมัดจำผิดบัญชี (ใบมัดจำลงบัญชี id ${depGlAdv}): ${L.fmtGl(gl)}`);
      t.expect(near(L.sumAcc(gl, c.bank.gl_account_id), 1000), `รับโอนคืนต้องลง Dr บัญชีธนาคารของช่องทางรับเงิน (id ${c.bank.gl_account_id}): ${L.fmtGl(gl)}`);
      t.expect(near(d.bal, 4000), `มัดจำคงเหลือ ${d.bal}`);
      t.ok(await t.api.put(`/api/ap/ap_transaction/${r.id}/void`, { void_reason: 'systest' }), 'void refund');
      return `${x.doc_no}: ${L.fmtGl(gl)}`;
    }, { critical: false });

    // ---------- ใบลดหนี้ ----------
    let cnId, billB, payB;
    await t.step('ใบลดหนี้ 1,000 + VAT -> GL Dr เจ้าหนี้ / Cr ค่าใช้จ่าย + ภาษีซื้อ', async () => {
      const body = L.billBody(c, { base: 1000, action: 'Post', taxInv: 'CN-SYS-1' });
      body.header.doc_id = cnDoc.id; body.header.description = '[SYSTEST] ใบลดหนี้';
      body.details[0].expense_account_id = cnSetup.expense_account_id;
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', body), 'create CN');
      cnId = r.id;
      const x = await L.txRow(t, cnId);
      t.expect(x.status === 'Posted' && near(x.bal, 1070), `สถานะ ${x.status} คงเหลือ ${x.bal}`);
      const gl = await L.glLines(t, x.gl_entry_id);
      t.expect(L.balanced(gl) && near(L.sumAcc(gl, c.vendor.eff_ap), 1070) && near(L.sumAcc(gl, cnSetup.vat_input_account_id), -70), `GL ${L.fmtGl(gl)}`);
      return `${x.doc_no}: ${L.fmtGl(gl)}`;
    });

    await t.step('ใบลดหนี้ปรากฏใน open_credit_notes', async () => {
      const r = t.ok(await t.api.get(`/api/ap/ap_transaction/open_credit_notes?vendor_id=${c.vendor.id}`), 'open_credit_notes');
      const row = r.find(x => Number(x.id) === Number(cnId));
      t.expect(row && near(row.balance_amount_lc, 1070), `แถว ${JSON.stringify(row)}`);
    }, { critical: false });

    await t.step('หักใบลดหนี้เกินคงเหลือ (2,000 > 1,070) ต้องถูกปฏิเสธ', async () => {
      const b = await newBill(5000, 'TI-CNO');
      const r = await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: b, amount: 5350 }], cns: [{ id: cnId, amount: 2000 }], action: 'Draft' }));
      const x = await L.txRow(t, cnId);
      t.expect(r.status >= 400 && near(x.bal, 1070), `HTTP ${r.status} คงเหลือใบลดหนี้ ${x.bal}`);
      return `HTTP ${r.status} ${String(r.body && r.body.message).slice(0, 80)}`;
    }, { critical: false, independent: true });

    await t.step('หักใบลดหนี้โดยไม่มีใบตั้งหนี้ (Post) ต้องถูกปฏิเสธ', async () => {
      const b = L.payBody(c, { cns: [{ id: cnId, amount: 100 }], action: 'Post' });
      const r = await t.api.post('/api/ap/ap_transaction', b);
      const x = await L.txRow(t, cnId);
      t.expect(r.status >= 400 && near(x.bal, 1070), `HTTP ${r.status} คงเหลือใบลดหนี้ ${x.bal}`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });

    await t.step('ใช้ใบตั้งหนี้เป็นใบลดหนี้ (apply_type cn กับใบ 10) ต้องถูกปฏิเสธ', async () => {
      const b1 = await newBill(1000, 'TI-X1');
      const b2 = await newBill(1000, 'TI-X2');
      const r = await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: b1, amount: 1070 }], cns: [{ id: b2, amount: 100 }], action: 'Draft' }));
      t.expect(r.status >= 400, `HTTP ${r.status}`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });

    await t.step('ใบจ่ายชำระ 10,700 หักใบลดหนี้ 1,070 -> โอนสุทธิ 9,630', async () => {
      billB = await newBill(10000, 'TI-CN');
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: billB, amount: 10700 }], cns: [{ id: cnId, amount: 1070 }], action: 'Post' })), 'payment');
      payB = r.id;
      const b = await L.txRow(t, billB), x = await L.txRow(t, cnId), p = await L.txRow(t, payB);
      t.expect(near(b.bal, 0) && near(x.bal, 0), `ใบตั้งหนี้ ${b.bal} ใบลดหนี้ ${x.bal}`);
      t.expect(p.status === 'Posted', `สถานะ ${p.status}`);
      const gl = await L.glLines(t, p.gl_entry_id);
      t.expect(L.balanced(gl), `GL ไม่สมดุล ${L.fmtGl(gl)}`);
      t.expect(near(L.sumAcc(gl, c.vendor.eff_ap), 9630) && near(L.sumAcc(gl, c.bank.gl_account_id), -9630), `GL ${L.fmtGl(gl)}`);
      const ap = await t.q(`SELECT apply_type, applied_amount_lc::float a FROM ap_transaction_apply WHERE transaction_id=$1 ORDER BY id`, [payB]);
      t.expect(ap.some(a => a.apply_type === 'cn' && near(a.a, 1070)), `apply ${JSON.stringify(ap)}`);
      const cm = await t.q(`SELECT amount_lc::float a FROM cm_payment WHERE ap_transaction_id=$1`, [payB]);
      t.expect(cm.length === 1 && near(cm[0].a, 9630), `cm_payment ${JSON.stringify(cm)}`);
      return `${p.doc_no}: ${L.fmtGl(gl)}`;
    });

    await t.step('ใบลดหนี้ที่หักหมดแล้วไม่อยู่ใน open_credit_notes (ยกเว้นมุมมองใบจ่ายของตัวเอง)', async () => {
      const r1 = t.ok(await t.api.get(`/api/ap/ap_transaction/open_credit_notes?vendor_id=${c.vendor.id}`), 'other view');
      t.expect(!r1.some(x => Number(x.id) === Number(cnId)), 'ยังแสดงใบลดหนี้ที่หักหมดแล้ว');
      const r2 = t.ok(await t.api.get(`/api/ap/ap_transaction/open_credit_notes?vendor_id=${c.vendor.id}&transaction_id=${payB}`), 'own view');
      const own = r2.find(x => Number(x.id) === Number(cnId));
      t.expect(own && near(own.balance_amount_lc, 1070), `มุมมองตัวเอง ${JSON.stringify(own)}`);
    }, { critical: false });

    await t.step('ถอยใบลดหนี้ที่ถูกหักแล้วต้องถูกปฏิเสธ', async () => {
      const r = await t.api.post(`/api/ap/ap_transaction/${cnId}/reverse`, { reason: 'systest' });
      const r2 = r.status === 404 ? await t.api.put(`/api/ap/ap_transaction/${cnId}/reverse`, { reason: 'systest' }) : r;
      t.expect(r2.status >= 400, `HTTP ${r2.status}`);
      return `HTTP ${r2.status} ${String(r2.body && r2.body.message).slice(0, 80)}`;
    }, { critical: false });

    await t.step('ยกเลิกใบจ่ายที่หักใบลดหนี้ -> ใบลดหนี้และใบตั้งหนี้คืนยอด', async () => {
      t.ok(await t.api.put(`/api/ap/ap_transaction/${payB}/void`, { void_reason: 'systest' }), 'void');
      const b = await L.txRow(t, billB), x = await L.txRow(t, cnId);
      t.expect(near(b.bal, 10700) && near(x.bal, 1070), `ใบตั้งหนี้ ${b.bal} ใบลดหนี้ ${x.bal}`);
    }, { critical: false });
  },
};
