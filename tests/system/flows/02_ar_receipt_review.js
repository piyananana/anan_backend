// AR: ตรวจขั้นตอนรับชำระ (user 2026-12-30, project_ar_receipt_review) — ทั้ง flow ROLLBACK
//   ยอดวิธีรับชำระไม่ตรง / ไม่ระบุวิธีรับชำระ, ค่าธรรมเนียม/ส่วนขาด + วงเงิน, ยอดรับเกินเป็นเครดิตลูกค้าแล้วใช้หักครั้งต่อไป,
//   ใบวางบิลรับชำระบางส่วน, VAT รอตัดบัญชีรับชำระ 3 งวดไม่เหลือเศษ, บัญชีของวิธีรับชำระ ณ ตอนโพสต์, แก้เลขที่หนังสือรับรองหลังโพสต์
const L = require('./_02_ar_lib');

module.exports = {
  name: 'รับชำระ: ค่าธรรมเนียม / รับเกิน / ใบวางบิล / VAT รอตัด / บัญชีวิธีรับชำระ / หนังสือรับรอง', module: 'AR',
  desc: 'การปรับปรุงขั้นตอนรับชำระ 11 ข้อ (2026-12-30)',
  async run(t) {
    const S = await L.setup(t);
    const inv = await L.arDoc(t, '10', 'RBL');
    const rcpt = await L.arDoc(t, '80', 'RCH');
    const bcDoc = await L.arDoc(t, '70', 'RBC');
    const postInvoice = async (price, opts = {}) => {
      const b = L.linesBody(S, inv, { price, action: 'Post', desc: '[SYSTEST] รับชำระ review', ...opts });
      if (opts.deferred) b.details[0].is_deferred_vat = true;
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', b), 'post invoice');
      return { id: r.id, doc_no: r.doc_no, total: b._total };
    };
    const post = (b) => t.api.post('/api/ar/ar_transaction', b);
    const feeAcc = (await t.q(`SELECT a.id FROM gl_account a WHERE a.is_active AND a.is_normal_account AND a.account_code LIKE '5%'
                                ORDER BY a.account_code LIMIT 1`))[0];
    t.note('ข้อมูลที่ใช้', `ลูกค้า ${S.cust.customer_code}, ใบเสร็จ ${rcpt.doc_code}, ใบวางบิล ${bcDoc.doc_code}, บัญชีค่าธรรมเนียม ${feeAcc && feeAcc.id}`);

    let A, B;
    await t.step('ตั้งหนี้ใบแจ้งหนี้ทดสอบ 10,700 และ 5,350', async () => {
      A = await postInvoice(10000); B = await postInvoice(5000);
      return `${A.doc_no} / ${B.doc_no}`;
    });

    await t.step('B5: ยอดวิธีรับชำระไม่เท่ายอดที่ต้องรับ -> 400 พร้อมยอดขาด', async () => {
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: A.id, amount: 10700 }], payments: [L.payRow(S.transfer, 10000)] });
      const r = await post(b);
      t.expect(r.status === 400 && /ไม่เท่ากับยอดที่ต้องรับ/.test(r.body.error || r.body.message), `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      return r.body.error;
    });

    await t.step('B5: ไม่ระบุวิธีรับชำระ -> 400', async () => {
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: A.id, amount: 10700 }], payments: [] });
      const r = await post(b);
      t.expect(r.status === 400 && /ยังไม่ได้ระบุวิธีรับชำระ/.test(r.body.error || ''), `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      return r.body.error;
    });

    await t.step('C8: ค่าธรรมเนียมยังไม่ตั้งบัญชี -> 400 / ตั้งบัญชี + วงเงิน 50 แล้วเกินวงเงิน -> 400', async () => {
      const body = (fee) => {
        const b = L.receiptBody(S, rcpt, { invoices: [{ id: A.id, amount: 10700 }], payments: [L.payRow(S.transfer, 10700 - fee)] });
        b.header = { ...b.header, fee_amount_fc: fee, total_amount_fc: 10700 - fee, total_amount_lc: 10700 - fee, subtotal_fc: 10700 - fee, subtotal_lc: 10700 - fee, before_vat_fc: 10700 - fee, before_vat_lc: 10700 - fee };
        return b;
      };
      await t.q(`UPDATE ar_gl_account_setup SET receipt_fee_account_id = NULL, receipt_fee_limit = 0 WHERE doc_code = $1`, [rcpt.doc_code]);
      let r = await post(body(25));
      t.expect(r.status === 400 && /ยังไม่ได้ตั้งค่าบัญชีค่าธรรมเนียม/.test(r.body.error || ''), `ไม่มีบัญชี: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      await t.q(`UPDATE ar_gl_account_setup SET receipt_fee_account_id = $2, receipt_fee_limit = 50 WHERE doc_code = $1`, [rcpt.doc_code, feeAcc.id]);
      r = await post(body(100));
      t.expect(r.status === 400 && /เกินวงเงิน/.test(r.body.error || ''), `เกินวงเงิน: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      return r.body.error;
    });

    await t.step('C8: ลูกค้าโอนขาด 25 (ค่าธรรมเนียม) -> Dr ค่าธรรมเนียม 25, ใบแจ้งหนี้ปิดยอด', async () => {
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: A.id, amount: 10700 }], payments: [L.payRow(S.transfer, 10675)] });
      b.header = { ...b.header, fee_amount_fc: 25, total_amount_fc: 10675, total_amount_lc: 10675, subtotal_fc: 10675, subtotal_lc: 10675, before_vat_fc: 10675, before_vat_lc: 10675 };
      const r = t.ok(await post(b), 'post receipt with fee');
      const row = await L.arRow(t, r.id);
      const g = await L.glOf(t, row.gl_entry_id, 'GL ใบเสร็จค่าธรรมเนียม');
      t.expect(L.near(g.acc(feeAcc.id).dr, 25), `Dr ค่าธรรมเนียม ${g.acc(feeAcc.id).dr}`);
      t.expect(L.near(g.acc(S.cust.ar_acc).cr, 10700), `Cr ลูกหนี้ ${g.acc(S.cust.ar_acc).cr}`);
      const ia = await L.arRow(t, A.id);
      t.expect(L.near(ia.bal, 0), `ใบแจ้งหนี้คงค้าง ${ia.bal}`);
      return `${r.doc_no} Dr=Cr ${L.fmt(g.dr)}`;
    });

    let RC;
    await t.step('C9: รับเกิน 650 -> Cr ลูกหนี้ 5,350 + 650, ยอดเครดิตของใบเสร็จ 650 และแสดงในรายการหักได้', async () => {
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: B.id, amount: 5350 }], payments: [L.payRow(S.transfer, 6000)] });
      b.header = { ...b.header, excess_amount_fc: 650, total_amount_fc: 6000, total_amount_lc: 6000, subtotal_fc: 6000, subtotal_lc: 6000, before_vat_fc: 6000, before_vat_lc: 6000 };
      const r = t.ok(await post(b), 'post receipt with excess');
      RC = r;
      const row = await L.arRow(t, r.id);
      const g = await L.glOf(t, row.gl_entry_id, 'GL ใบเสร็จรับเกิน');
      t.expect(L.near(g.acc(S.cust.ar_acc).cr, 6000), `Cr ลูกหนี้รวม ${g.acc(S.cust.ar_acc).cr}`);
      t.expect(L.near(row.bal, 650), `ยอดเครดิตคงเหลือของใบเสร็จ ${row.bal}`);
      const list = t.ok(await t.api.get(`/api/ar/ar_transaction/open_credit_notes?customer_id=${S.cust.id}`), 'open_credit_notes');
      const me = (Array.isArray(list) ? list : []).find(x => Number(x.id) === r.id);
      t.expect(me && L.near(me.total_amount_lc, 650) && L.near(me.balance_amount_lc, 650), `รายการหักได้ ${JSON.stringify(me)}`);
      return `${r.doc_no} เครดิต 650`;
    });

    await t.step('C9: ใบเสร็จครั้งถัดไปหักเครดิต 650 + โอน 420 สำหรับใบแจ้งหนี้ 1,070 -> เครดิตเหลือ 0', async () => {
      const C = await postInvoice(1000);
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: C.id, amount: 1070 }], cns: [{ id: RC.id, amount: 650 }] });
      const r = t.ok(await post(b), 'post receipt using credit');
      const row = await L.arRow(t, r.id);
      await L.glOf(t, row.gl_entry_id, 'GL ใบเสร็จใช้เครดิต');
      const rc = await L.arRow(t, RC.id);
      const c = await L.arRow(t, C.id);
      t.expect(L.near(rc.bal, 0) && L.near(c.bal, 0), `เครดิตเหลือ ${rc.bal}, ใบแจ้งหนี้คงค้าง ${c.bal}`);
      const v = await t.api.put(`/api/ar/ar_transaction/${RC.id}/void`, { void_reason: 'test' });
      t.expect(v.status >= 400, `ยกเลิกใบเสร็จที่เครดิตถูกใช้แล้วต้องไม่ได้ (HTTP ${v.status})`);
      return `${r.doc_no} cash ${L.fmt(b._cash)}`;
    });

    await t.step('A2: ใบวางบิล 2 ใบแจ้งหนี้ รับชำระใบเดียว -> ใบวางบิลยังค้างส่วนที่เหลือ / ยกเลิกใบเสร็จ -> คืนยอดเต็ม', async () => {
      const D = await postInvoice(2000), E = await postInvoice(3000);
      const tot = D.total + E.total;
      const bcBody = L.baseHeader(S, bcDoc, tot, { description: '[SYSTEST] วางบิล', billing_date: L.DATE });
      const bc = t.ok(await post({ header: bcBody, details: [], payments: [], whts: [], action: 'Post',
        applies: [D, E].map(x => ({ applied_to_id: x.id, applied_amount_fc: x.total, applied_amount_lc: x.total, apply_type: 'bc_invoice' })) }), 'post BC');
      let bcr = await L.arRow(t, bc.id);
      t.expect(L.near(bcr.bal, tot), `ใบวางบิลเริ่มต้น ${bcr.bal}`);
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: D.id, amount: D.total }], extra: { ref_no: bc.doc_no } });
      const r = t.ok(await post(b), 'post partial receipt');
      bcr = await L.arRow(t, bc.id);
      t.expect(L.near(bcr.bal, E.total), `ใบวางบิลหลังรับบางส่วน ${bcr.bal} (ควร ${E.total})`);
      t.ok(await t.api.put(`/api/ar/ar_transaction/${r.id}/void`, { void_reason: 'test' }), 'void receipt');
      bcr = await L.arRow(t, bc.id);
      t.expect(L.near(bcr.bal, tot), `ใบวางบิลหลังยกเลิกใบเสร็จ ${bcr.bal}`);
      return `${bc.doc_no}: ${L.fmt(tot)} -> ${L.fmt(E.total)} -> ${L.fmt(tot)}`;
    });

    await t.step('B4: VAT รอตัดบัญชีรับชำระ 3 งวด (356.67/356.67/356.66) -> รับรู้ภาษีรวม 70.00 พอดี', async () => {
      const F = await postInvoice(1000, { deferred: true });
      const parts = [356.67, 356.67, 356.66];
      const gls = [];
      for (const amt of parts) {
        const r = t.ok(await post(L.receiptBody(S, rcpt, { invoices: [{ id: F.id, amount: amt }] })), `receipt ${amt}`);
        gls.push((await L.arRow(t, r.id)).gl_entry_id);
      }
      const vt = (await t.q(`SELECT COALESCE(SUM(v.vat_amount_lc), 0)::float s, COALESCE(SUM(v.base_amount_lc), 0)::float b FROM vt_transaction v
                               JOIN ar_transaction_detail d ON d.id = v.source_detail_id
                              WHERE v.vat_type = 'VAT_DEFERRED' AND d.header_id = $1 AND NOT v.is_voided`, [F.id]))[0];
      t.expect(L.near(vt.s, 70) && L.near(vt.b, 1000), `รายงานภาษี: ภาษี ${vt.s} ฐาน ${vt.b}`);
      const pend = (await t.q(`SELECT COALESCE(SUM(debit_lc), 0)::float s FROM gl_entry_detail WHERE header_id = ANY($1::int[]) AND account_id = $2`,
        [gls, (await t.q(`SELECT vat_pending_output_account_id id FROM ar_gl_account_setup WHERE doc_code = $1`, [rcpt.doc_code]))[0].id]))[0];
      t.expect(L.near(pend.s, 70), `GL ล้างภาษีรอตัด ${pend.s}`);
      return `ภาษี ${vt.s} ฐาน ${vt.b}`;
    });

    await t.step('A3: ร่างบันทึกไว้ก่อนเปลี่ยนบัญชีของวิธีรับชำระ -> โพสต์ใช้บัญชีใหม่', async () => {
      const G = await postInvoice(500);
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: G.id, amount: G.total }], action: 'Draft' });
      const r = t.ok(await post(b), 'draft receipt');
      const newAcc = (await t.q(`SELECT gl_account_id id FROM cm_bank_account WHERE is_active AND gl_account_id IS NOT NULL AND gl_account_id <> $1 ORDER BY id LIMIT 1`,
        [S.transfer.gl_account_id || 0]))[0].id;
      await t.q(`UPDATE cm_payment_method SET gl_account_id = $2 WHERE id = $1`, [S.transfer.id, newAcc]);
      const view = t.ok(await t.api.get(`/api/ar/ar_transaction/${r.id}`), 'view draft');
      const vp = (view.payments || [])[0];
      t.expect(vp && Number(vp.gl_account_id) === Number(newAcc), `เปิดร่างแล้วบัญชีวิธีรับชำระ ${vp && vp.gl_account_id} (ควร ${newAcc})`);
      const pb = { ...b, action: 'Post', header: { ...b.header, id: r.id, updated_by: 'sys01' } };
      t.ok(await t.api.put(`/api/ar/ar_transaction/${r.id}`, pb), 'post draft');
      const g = await L.glOf(t, (await L.arRow(t, r.id)).gl_entry_id, 'GL');
      t.expect(L.near(g.acc(newAcc).dr, G.total), `Dr บัญชีใหม่ (${newAcc}) = ${g.acc(newAcc).dr}`);
      return `บัญชีเดิม ${S.transfer.gl_account_id} -> ใหม่ ${newAcc}`;
    });

    await t.step('B7: แก้เลขที่/วันที่หนังสือรับรอง 50 ทวิ หลังโพสต์ (ไม่ถอยเอกสาร)', async () => {
      const H = await postInvoice(10000);
      const w = { line_no: 1, wht_type_id: S.wht.id, wht_code: S.wht.wht_code, wht_name: S.wht.wht_name, income_type: S.wht.income_type,
        wht_rate: Number(S.wht.wht_rate), base_amount_lc: 10000, wht_amount_lc: 300, certificate_no: null };
      const r = t.ok(await post(L.receiptBody(S, rcpt, { invoices: [{ id: H.id, amount: 10700 }], whts: [w] })), 'post receipt with WHT');
      const wid = (await t.q(`SELECT id FROM ar_transaction_wht WHERE header_id = $1`, [r.id]))[0].id;
      const glBefore = (await L.arRow(t, r.id)).gl_entry_id;
      t.ok(await t.api.put(`/api/ar/ar_transaction/${r.id}/wht_cert`, { rows: [{ id: wid, certificate_no: 'WT-2701-0009', certificate_date: '2027-01-05' }] }), 'wht_cert');
      const x = (await t.q(`SELECT certificate_no, to_char(certificate_date, 'YYYY-MM-DD') d FROM ar_transaction_wht WHERE id = $1`, [wid]))[0];
      const row = await L.arRow(t, r.id);
      t.expect(x.certificate_no === 'WT-2701-0009' && x.d === '2027-01-05', JSON.stringify(x));
      t.expect(row.status === 'Posted' && row.gl_entry_id === glBefore, `สถานะ ${row.status}, GL ${row.gl_entry_id}/${glBefore}`);
      return `${x.certificate_no} ${x.d}`;
    });
  },
};
