// AR: ใบแจ้งหนี้ ร่าง -> Post -> GL -> ยอดคงค้าง; ใบเสร็จรับชำระ (โอนเงิน + ภาษีถูกหัก ณ ที่จ่าย) -> ยอดลด, cm_receipt, GL;
// ยกเลิกใบเสร็จ -> คืนยอด + รายการบัญชีกลับ; กันการตัดชำระเกินยอดและยอดรับเงินไม่ตรงยอดตัดหนี้
const L = require('./_02_ar_lib');

module.exports = {
  name: 'ขายเชื่อ -> รับชำระ (โอน + หัก ณ ที่จ่าย) -> ยกเลิกใบเสร็จ', module: 'AR',
  desc: 'ใบแจ้งหนี้ RBL, ใบเสร็จ RCH ชำระด้วยเงินโอนเข้าธนาคาร พร้อม WHT 3%, ยกเลิกใบเสร็จ และการกันข้อมูลผิด',
  async run(t) {
    const S = await L.setup(t);
    const inv = await L.arDoc(t, '10', 'RBL');
    const rcpt = await L.arDoc(t, '80', 'RCH');
    t.note('ข้อมูลที่ใช้', `ลูกค้า ${S.cust.customer_code}, ใบแจ้งหนี้ ${inv.doc_code}, ใบเสร็จ ${rcpt.doc_code}, วิธีรับ ${S.transfer && S.transfer.method_code} -> ธนาคาร ${S.transfer && S.transfer.cm_bank_account_id}, WHT ${S.wht && S.wht.wht_code}`);
    let invId, rcId, rcGl;
    const invBody = (action) => L.linesBody(S, inv, { qty: 2, price: 5000, action, desc: '[SYSTEST] ขายเชื่อ' });

    await t.step('สร้างใบแจ้งหนี้ร่าง (เลขที่อัตโนมัติ ยังไม่ลงบัญชี)', async () => {
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', invBody('Draft')), 'create invoice');
      invId = r.id;
      const row = await L.arRow(t, invId);
      t.expect(row.status === 'Draft', `สถานะ ${row.status}`);
      t.expect(!row.gl_entry_id, 'ร่างไม่ควรมีรายการบัญชี');
      t.expect(r.doc_no && r.doc_no !== 'AUTO', 'ไม่ได้เลขที่เอกสาร');
      return `เลขที่ ${r.doc_no} ยอด 10,700.00`;
    });

    await t.step('Post ใบแจ้งหนี้ -> GL: Dr ลูกหนี้ 10,700 / Cr รายได้ 10,000 / Cr ภาษีขาย 700', async () => {
      t.ok(await t.api.put(`/api/ar/ar_transaction/${invId}`, { ...invBody('Post'), header: { ...invBody('Post').header, id: invId, updated_by: 'sys01' } }), 'post invoice');
      const row = await L.arRow(t, invId);
      t.expect(row.status === 'Posted', `สถานะ ${row.status}`);
      const g = await L.glOf(t, row.gl_entry_id, 'GL ใบแจ้งหนี้');
      const ar = g.acc(S.cust.ar_acc), rev = g.acc(inv.revenue_account_id), vat = g.acc(inv.vat_output_account_id);
      t.expect(L.near(ar.dr, 10700), `Dr ลูกหนี้ (${S.cust.ar_acc}) = ${ar.dr}`);
      t.expect(L.near(rev.cr, 10000), `Cr รายได้ = ${rev.cr}`);
      t.expect(L.near(vat.cr, 700), `Cr ภาษีขาย = ${vat.cr}`);
      t.expect(Number(row.ar_account_id) === Number(S.cust.ar_acc), `ar_account_id ที่เก็บ ${row.ar_account_id}`);
      return `GL ${g.h.doc_no} Dr=Cr ${L.fmt(g.dr)}`;
    });

    await t.step('ยอดคงค้างใบแจ้งหนี้ = 10,700 และมีภาษีขายในรายงานภาษี', async () => {
      const row = await L.arRow(t, invId);
      t.expect(L.near(row.bal, 10700) && L.near(row.paid, 0), `คงค้าง ${row.bal} ชำระ ${row.paid}`);
      const vt = await t.q(`SELECT vat_amount_lc::float v, base_amount_lc::float b FROM vt_transaction WHERE module_code='AR' AND source_header_id=$1 AND NOT is_voided`, [invId]);
      t.expect(vt.length === 1 && L.near(vt[0].v, 700) && L.near(vt[0].b, 10000), `vt_transaction ${JSON.stringify(vt)}`);
    });

    await t.step('ใบแจ้งหนี้แสดงในรายการค้างชำระของหน้าจอรับชำระ', async () => {
      const r = t.ok(await t.api.get(`/api/ar/ar_transaction/open_invoices?customer_id=${S.cust.id}`), 'open_invoices');
      const list = Array.isArray(r) ? r : (r.rows || r.data || []);
      const me = list.find(x => Number(x.id) === invId);
      t.expect(me, 'ไม่พบใบแจ้งหนี้ในรายการค้างชำระ');
      t.expect(L.near(me.balance_amount_lc, 10700), `คงค้างที่แสดง ${me.balance_amount_lc}`);
    }, { critical: false });

    const whtRow = () => ({ line_no: 1, wht_type_id: S.wht.id, wht_code: S.wht.wht_code, wht_name: S.wht.wht_name, income_type: S.wht.income_type,
      wht_rate: Number(S.wht.wht_rate), base_amount_lc: 10000, wht_amount_lc: 300, certificate_no: 'SYS-50T-001' });

    await t.step('ใบเสร็จรับชำระเต็มจำนวน: WHT 300 + โอนเข้าธนาคาร 10,400 -> Post', async () => {
      t.expect(S.transfer && S.transfer.cm_bank_account_id, 'ไม่พบวิธีชำระแบบโอนที่ผูกบัญชีธนาคาร');
      t.expect(S.wht, 'ไม่พบประเภทภาษีหัก ณ ที่จ่าย 3%');
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: invId, amount: 10700 }], whts: [whtRow()] });
      t.expect(L.near(b._cash, 10400), `ยอดรับเงินที่คำนวณ ${b._cash}`);
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', b), 'create receipt');
      rcId = r.id;
      const row = await L.arRow(t, rcId);
      t.expect(row.status === 'Posted', `สถานะ ${row.status}`);
      t.expect(L.near(row.wht, 300), `wht_amount_lc ${row.wht}`);
      rcGl = row.gl_entry_id;
      return `เลขที่ ${r.doc_no}`;
    });

    await t.step('ยอดคงค้างใบแจ้งหนี้เป็น 0 หลังรับชำระ', async () => {
      const row = await L.arRow(t, invId);
      t.expect(L.near(row.bal, 0) && L.near(row.paid, 10700), `คงค้าง ${row.bal} ชำระ ${row.paid}`);
    }, { critical: false });

    await t.step('GL ใบเสร็จ: Dr ธนาคาร 10,400 + Dr ภาษีถูกหัก 300 / Cr ลูกหนี้ 10,700', async () => {
      const g = await L.glOf(t, rcGl, 'GL ใบเสร็จ');
      const bank = g.acc(S.transfer.gl_account_id), wht = g.acc(rcpt.wht_account_id), ar = g.acc(S.cust.ar_acc);
      t.expect(L.near(bank.dr, 10400), `Dr ธนาคาร (${S.transfer.gl_account_id}) = ${bank.dr}`);
      t.expect(L.near(wht.dr, 300), `Dr ภาษีถูกหัก (${rcpt.wht_account_id}) = ${wht.dr}`);
      t.expect(L.near(ar.cr, 10700), `Cr ลูกหนี้ = ${ar.cr}`);
      return `GL ${g.h.doc_no}`;
    }, { critical: false });

    await t.step('สร้างรายการรับเงินธนาคาร (cm_receipt) รอเคลียร์ 10,400', async () => {
      const cr = await t.q(`SELECT id, status, amount_lc::float amt, bank_account_id, source_type, gl_entry_id FROM cm_receipt WHERE ar_transaction_id=$1`, [rcId]);
      t.expect(cr.length === 1, `จำนวน cm_receipt ${cr.length}`);
      t.expect(L.near(cr[0].amt, 10400), `ยอด ${cr[0].amt}`);
      t.expect(Number(cr[0].bank_account_id) === Number(S.transfer.cm_bank_account_id), `บัญชีธนาคาร ${cr[0].bank_account_id}`);
      t.expect(Number(cr[0].gl_entry_id) === Number(rcGl), 'gl_entry_id ไม่ตรงใบเสร็จ');
      return `สถานะ ${cr[0].status}, source ${cr[0].source_type}`;
    }, { critical: false });

    await t.step('บันทึกภาษีถูกหัก ณ ที่จ่ายของใบเสร็จ (ar_transaction_wht)', async () => {
      const w = await t.q(`SELECT wht_amount_lc::float w, base_amount_lc::float b, certificate_no FROM ar_transaction_wht WHERE header_id=$1`, [rcId]);
      t.expect(w.length === 1 && L.near(w[0].w, 300) && L.near(w[0].b, 10000), JSON.stringify(w));
    }, { critical: false });

    await t.step('ยกเลิกใบแจ้งหนี้ที่มีใบเสร็จอ้างอิงต้องถูกปฏิเสธ', async () => {
      const r = await t.api.put(`/api/ar/ar_transaction/${invId}/void`, { void_reason: 'systest' });
      t.expect(r.status === 400, `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`);
      return `HTTP 400 ${r.body && r.body.code}`;
    }, { critical: false });

    await t.step('ยกเลิกใบเสร็จต้องระบุเหตุผล', async () => {
      const r = await t.api.put(`/api/ar/ar_transaction/${rcId}/void`, {});
      t.expect(r.status === 400, `HTTP ${r.status}`);
    }, { critical: false });

    await t.step('ยกเลิกใบเสร็จ -> สถานะ Void + รายการบัญชีกลับ Dr/Cr สลับ', async () => {
      const r = t.ok(await t.api.put(`/api/ar/ar_transaction/${rcId}/void`, { void_reason: '[SYSTEST] ยกเลิก' }), 'void receipt');
      const row = await L.arRow(t, rcId);
      t.expect(row.status === 'Void', `สถานะ ${row.status}`);
      t.expect(row.void_gl_entry_id && Number(r.reversing_gl_entry_id) === Number(row.void_gl_entry_id), 'ไม่มี void_gl_entry_id');
      const o = await L.glOf(t, rcGl, 'GL เดิม'), v = await L.glOf(t, row.void_gl_entry_id, 'GL กลับรายการ');
      for (const id of new Set(o.lines.map(l => l.account_id))) {
        t.expect(L.near(o.acc(id).dr, v.acc(id).cr) && L.near(o.acc(id).cr, v.acc(id).dr), `บัญชี ${id} กลับรายการไม่ครบ`);
      }
      return `GL กลับรายการ ${v.h.doc_no}`;
    });

    await t.step('หลังยกเลิกใบเสร็จ ยอดคงค้างใบแจ้งหนี้กลับเป็น 10,700', async () => {
      const row = await L.arRow(t, invId);
      t.expect(L.near(row.bal, 10700) && L.near(row.paid, 0), `คงค้าง ${row.bal} ชำระ ${row.paid}`);
    }, { critical: false });

    await t.step('หลังยกเลิกใบเสร็จ cm_receipt เป็น Voided', async () => {
      const cr = await t.q(`SELECT status FROM cm_receipt WHERE ar_transaction_id=$1`, [rcId]);
      t.expect(cr.length && cr.every(c => c.status === 'Voided'), JSON.stringify(cr));
    }, { critical: false });

    // ---- การกันข้อมูลผิด (ทำท้ายสุด เพราะถ้าระบบรับไว้จะกระทบยอด) ----
    await t.step('ใบเสร็จตัดชำระเกินยอดคงค้าง (20,000 จาก 10,700) ต้องถูกปฏิเสธ', async () => {
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: invId, amount: 20000 }] });
      const r = await t.api.post('/api/ar/ar_transaction', b);
      const row = await L.arRow(t, invId);
      t.expect(r.status >= 400, `ระบบรับใบเสร็จตัดเกินยอด (HTTP ${r.status}) ยอดคงค้างใบแจ้งหนี้กลายเป็น ${row.bal}`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });

    await t.step('ใบเสร็จที่ยอดรับเงิน (5,000) ไม่เท่ายอดตัดหนี้ (10,700) ต้องถูกปฏิเสธ', async () => {
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: invId, amount: 10700 }], payments: [L.payRow(S.transfer, 5000)] });
      const r = await t.api.post('/api/ar/ar_transaction', b);
      let det = `HTTP ${r.status}`;
      if (r.status < 300) {
        const row = await L.arRow(t, r.body.id);
        const g = await t.q(`SELECT SUM(debit_lc)::float dr, SUM(credit_lc)::float cr FROM gl_entry_detail WHERE header_id=$1`, [row.gl_entry_id]);
        det += ` GL Dr ${g[0].dr} / Cr ${g[0].cr}`;
      }
      t.expect(r.status >= 400, `ระบบรับไว้: ${det}`);
      return det;
    }, { critical: false, independent: true });

    await t.step('Post ใบแจ้งหนี้ในวันที่ไม่มีงวดบัญชีต้องถูกปฏิเสธ', async () => {
      const b = invBody('Post'); b.header.doc_date = '2001-01-15';
      const r = await t.api.post('/api/ar/ar_transaction', b);
      t.expect(r.status >= 400, `HTTP ${r.status}`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });
  },
};
