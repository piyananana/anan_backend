// นำเข้ายอดยกมา AR/AP + ผังบัญชี (user 2027-01-02, project_import_review_2027_01) — ทั้ง flow ROLLBACK
//   AR: ใบแจ้งหนี้มี VAT / ใบลดหนี้คงค้าง (50) / เงินมัดจำคงค้างมี VAT (60) / ระยะเครดิต
//   AP: เลขที่ใบกำกับของผู้ขาย / เลขที่ซ้ำผู้ขายอื่นในประเภทเดียวกัน
//   ผังบัญชี: ชื่ออังกฤษบังคับ / ประเภทบัญชีไม่ถูกต้องตรวจซ้ำที่ server
'use strict';
const L = require('./_02_ar_lib');

module.exports = {
  name: 'นำเข้ายอดยกมา AR/AP และผังบัญชี (ปรับปรุง 2027-01-02)', module: 'AR',
  desc: 'ยอดยกมาฝั่งเครดิตของลูกค้า, VAT ในยอด, ใบกำกับของผู้ขาย, ตรวจซ้ำที่ server',
  async run(t) {
    const S = await L.setup(t);
    const doc = async (mod, sys) => (await t.q(`SELECT id, doc_code FROM sa_module_document WHERE sys_module = $1 AND sys_doc_type = $2 AND is_active AND is_doc_type ORDER BY id LIMIT 1`, [mod, sys]))[0];
    const inv = await doc('11', '10'), cn = await doc('11', '50'), dep = await doc('11', '60');
    const cust = (await t.q(`SELECT id, customer_code, customer_name_th, credit_term_months, credit_term_days FROM ar_customer WHERE id = $1`, [S.cust.id]))[0];
    const base = (over) => ({ customer_id: cust.id, customer_code: cust.customer_code, customer_name_th: cust.customer_name_th,
      doc_date: '2026-12-01', due_date: '2026-12-31', currency_code: 'THB', currency_id: S.cur.id, exchange_rate: 1,
      ar_account_id: S.cust.ar_acc, description: '[SYSTEST] ยอดยกมา', salespersons: [],
      credit_term_months: cust.credit_term_months, credit_term_days: cust.credit_term_days, ...over });

    let ids = {};
    await t.step('AR: นำเข้าใบแจ้งหนี้ (VAT 70 ใน 1,070) + ใบลดหนี้คงค้าง 535 + มัดจำคงค้าง 1,070 (VAT 70)', async () => {
      t.expect(inv && cn && dep, 'ไม่พบประเภทเอกสาร AR 10/50/60');
      const r = t.ok(await t.api.post('/api/ar/ar_customer_balance/import/confirm', { rows: [
        base({ doc_id: inv.id, doc_code: inv.doc_code, doc_no: 'SYS-OB-INV1', amount: 1070, vat_amount: 70 }),
        base({ doc_id: cn.id, doc_code: cn.doc_code, doc_no: 'SYS-OB-CN1', amount: 535 }),
        base({ doc_id: dep.id, doc_code: dep.doc_code, doc_no: 'SYS-OB-DEP1', amount: 1070, vat_amount: 70, ar_account_id: null }),
      ] }), 'confirm');
      t.expect(r.imported === 3 && !(r.errors || []).length, `ผล ${JSON.stringify(r)}`);
      for (const no of ['SYS-OB-INV1', 'SYS-OB-CN1', 'SYS-OB-DEP1']) ids[no] = (await t.q(`SELECT id FROM ar_transaction WHERE doc_no = $1`, [no]))[0].id;
      const h = (await t.q(`SELECT before_vat_fc::float b, vat_amount_fc::float v, total_amount_fc::float tt, credit_term_days FROM ar_transaction WHERE id = $1`, [ids['SYS-OB-INV1']]))[0];
      t.expect(L.near(h.b, 1000) && L.near(h.v, 70) && L.near(h.tt, 1070), `ใบแจ้งหนี้ ${JSON.stringify(h)}`);
      t.expect(Number(h.credit_term_days) === Number(cust.credit_term_days), `ระยะเครดิต ${h.credit_term_days}`);
      return `before ${h.b} vat ${h.v}`;
    });

    await t.step('AR: ใบลดหนี้แสดงในรายการหักได้ และมัดจำแสดงในรายการมัดจำคงค้าง (มีบรรทัด VAT)', async () => {
      const cns = t.ok(await t.api.get(`/api/ar/ar_transaction/open_credit_notes?customer_id=${cust.id}`), 'open_credit_notes');
      t.expect((cns || []).some(x => Number(x.id) === ids['SYS-OB-CN1'] && L.near(x.balance_amount_lc, 535)), 'ไม่พบใบลดหนี้ในรายการหักได้');
      const advs = t.ok(await t.api.get(`/api/ar/ar_transaction/open_advances?customer_id=${cust.id}`), 'open_advances');
      t.expect((advs || []).some(x => Number(x.id) === ids['SYS-OB-DEP1']), 'ไม่พบมัดจำในรายการมัดจำคงค้าง');
      const d = (await t.q(`SELECT subtotal_fc::float s, vat_amount_fc::float v, vat_type FROM ar_transaction_detail WHERE header_id = $1`, [ids['SYS-OB-DEP1']]));
      t.expect(d.length === 1 && L.near(d[0].s, 1000) && L.near(d[0].v, 70), `บรรทัดมัดจำ ${JSON.stringify(d)}`);
      return `มัดจำ ${d[0].vat_type}`;
    });

    await t.step('AP: เลขที่ใบกำกับของผู้ขายถูกเก็บ / เลขที่ซ้ำของผู้ขายอื่นในประเภทเดียวกันถูกปฏิเสธ', async () => {
      const bill = await doc('21', '10');
      const vendors = await t.q(`SELECT v.id, v.vendor_code, v.vendor_name_th, COALESCE(v.ap_account_id, g.ap_account_id) ap
          FROM ap_vendor v LEFT JOIN ap_vendor_group g ON g.id = v.vendor_group_id
         WHERE v.is_active AND COALESCE(v.ap_account_id, g.ap_account_id) IS NOT NULL ORDER BY v.id LIMIT 2`);
      const row = (v, no, extra = {}) => ({ vendor_id: v.id, vendor_code: v.vendor_code, vendor_name_th: v.vendor_name_th, doc_id: bill.id, doc_code: bill.doc_code,
        doc_no: no, doc_date: '2026-12-01', due_date: '2026-12-31', currency_code: 'THB', currency_id: S.cur.id, exchange_rate: 1, amount: 500,
        ap_account_id: v.ap, description: '[SYSTEST]', ...extra });
      const r = t.ok(await t.api.post('/api/ap/ap_vendor_balance/import/confirm', { rows: [
        row(vendors[0], 'SYS-AP-OB1', { tax_invoice_no: 'TAX-VEND-9', tax_invoice_date: '2026-11-30', ref_no: 'PO-OLD-1' }),
        row(vendors[1], 'SYS-AP-OB1'),
      ] }), 'confirm');
      const x = (await t.q(`SELECT tax_invoice_no, to_char(tax_invoice_date,'YYYY-MM-DD') d, ref_no FROM ap_transaction WHERE doc_no = 'SYS-AP-OB1' AND vendor_id = $1`, [vendors[0].id]))[0];
      t.expect(x && x.tax_invoice_no === 'TAX-VEND-9' && x.d === '2026-11-30' && x.ref_no === 'PO-OLD-1', `ใบกำกับ ${JSON.stringify(x)}`);
      t.expect(r.imported === 1 && (r.errors || []).some(e => /ใช้ไปแล้วในประเภทเอกสารนี้/.test(e.message)), `ผล ${JSON.stringify(r)}`);
      return `${x.tax_invoice_no} / ซ้ำถูกปฏิเสธ`;
    });

    await t.step('ผังบัญชี: ไม่มีชื่ออังกฤษ / ประเภทบัญชีผิด -> ปฏิเสธรายแถว', async () => {
      const r = t.ok(await t.api.post('/api/gl/gl_account/import/confirm', { rows: [
        { account_code: 'SYS-T1', account_name_thai: 'ทดสอบ 1', account_name_eng: '', account_type: 'ASSET', normal_balance: 'DR', is_normal_account: true, currency_code: 'THB' },
        { account_code: 'SYS-T2', account_name_thai: 'ทดสอบ 2', account_name_eng: 'Test 2', account_type: 'BOGUS', normal_balance: 'DR', is_normal_account: true, currency_code: 'THB' },
        { account_code: 'SYS-T3', account_name_thai: 'ทดสอบ 3', account_name_eng: 'Test 3', account_type: 'ASSET', normal_balance: 'DR', is_normal_account: true, currency_code: 'THB' },
      ] }), 'confirm');
      const msgs = (r.errors || []).map(e => e.message).join(' | ');
      t.expect(/อังกฤษ/.test(msgs) && /ประเภทบัญชี/.test(msgs), `ข้อความ ${msgs}`);
      const n = (await t.q(`SELECT count(*)::int n FROM gl_account WHERE account_code IN ('SYS-T1','SYS-T2','SYS-T3')`))[0].n;
      t.expect(n === 1, `นำเข้าได้ ${n} บัญชี (ควร 1)`);
      return msgs;
    });
  },
};
