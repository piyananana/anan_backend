// AR -> CM: รับชำระด้วยเช็ค (RCQ) -> cm_receipt รอเคลียร์ -> ผ่านเช็ค (GL Dr ธนาคาร / Cr เช็ครับ) -> กันยกเลิกใบเสร็จ
// -> ยกเลิกการผ่านเช็ค (GL กลับ) -> เช็คคืน (ยกเลิกใบเสร็จอัตโนมัติ คืนยอดลูกหนี้)
const L = require('./_02_ar_lib');

module.exports = {
  name: 'รับชำระด้วยเช็ค -> ผ่านเช็ค -> ยกเลิกผ่านเช็ค -> เช็คคืน', module: 'CM',
  desc: 'RCQ เช็คเข้าธนาคาร, cm_receipt clear/unclear/bounce และผลต่อ GL และยอดลูกหนี้',
  async run(t) {
    const S = await L.setup(t);
    const inv = await L.arDoc(t, '10', 'RBL');
    const rcq = await L.arDoc(t, '80', 'RCQ');
    const bank = (await t.q(`SELECT id, account_code, gl_account_id FROM cm_bank_account
        WHERE is_active AND cm_type='BANK' AND gl_account_id IS NOT NULL AND COALESCE(currency_code,'THB')='THB' ORDER BY id LIMIT 1`))[0];
    const today = (await t.q(`SELECT to_char(CURRENT_DATE,'YYYY-MM-DD') d`))[0].d;
    let invId, rcId, crId, rcGl, clearGl;
    const chq = (bankId) => [L.payRow(S.cheque, 5350, { cm_bank_account_id: bankId, ref_no: 'SYS0001', payment_date: '2026-12-20', drawer_bank_name: 'ธนาคารทดสอบ' })];

    await t.step('ตั้งหนี้ใบแจ้งหนี้ 5,350 (Post)', async () => {
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', L.linesBody(S, inv, { qty: 1, price: 5000, action: 'Post', desc: '[SYSTEST] ขายเชื่อ (เช็ค)' })), 'invoice');
      invId = r.id;
      return r.doc_no;
    });

    await t.step('รับชำระด้วยเช็คแต่ไม่เลือกบัญชีธนาคารต้องถูกปฏิเสธ', async () => {
      const r = await t.api.post('/api/ar/ar_transaction', L.receiptBody(S, rcq, { invoices: [{ id: invId, amount: 5350 }], payments: chq(null) }));
      t.expect(r.status === 400, `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`);
      const i = await L.arRow(t, invId);
      t.expect(L.near(i.bal, 5350), `ยอดคงค้างเปลี่ยนเป็น ${i.bal} ทั้งที่ถูกปฏิเสธ`);
      return `${r.body && r.body.code}`;
    }, { critical: false });

    await t.step('ใบเสร็จรับเช็ค (RCQ) 5,350 นำฝากธนาคาร -> Post', async () => {
      t.expect(S.cheque && bank, 'ไม่พบวิธีชำระเช็คหรือบัญชีธนาคาร');
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', L.receiptBody(S, rcq, { invoices: [{ id: invId, amount: 5350 }], payments: chq(bank.id) })), 'receipt');
      rcId = r.id;
      const row = await L.arRow(t, rcId), i = await L.arRow(t, invId);
      rcGl = row.gl_entry_id;
      t.expect(row.status === 'Posted' && L.near(i.bal, 0), `สถานะ ${row.status} คงค้างใบแจ้งหนี้ ${i.bal}`);
      const g = await L.glOf(t, rcGl, 'GL ใบเสร็จ');
      t.expect(L.near(g.acc(S.cheque.gl_account_id).dr, 5350), `Dr เช็ครับ (${S.cheque.gl_account_id}) ${g.acc(S.cheque.gl_account_id).dr}`);
      return r.doc_no;
    });

    await t.step('cm_receipt เช็ครอเคลียร์: เลขเช็ค วันที่เช็ค บัญชีพักเช็ค', async () => {
      const cr = await t.q(`SELECT id, status, check_no, to_char(check_date,'YYYY-MM-DD') cd, posted_gl_account_id, bank_account_id, amount_lc::float a
                              FROM cm_receipt WHERE ar_transaction_id=$1`, [rcId]);
      t.expect(cr.length === 1, `จำนวน ${cr.length}`);
      crId = cr[0].id;
      t.expect(cr[0].status === 'Pending' && cr[0].check_no === 'SYS0001' && cr[0].cd === '2026-12-20', JSON.stringify(cr[0]));
      t.expect(Number(cr[0].posted_gl_account_id) === Number(S.cheque.gl_account_id), `posted_gl_account_id ${cr[0].posted_gl_account_id}`);
      t.expect(Number(cr[0].bank_account_id) === bank.id && L.near(cr[0].a, 5350), JSON.stringify(cr[0]));
    });

    await t.step('ผ่านเช็ค -> Cleared + GL Dr ธนาคาร / Cr เช็ครับ 5,350', async () => {
      t.ok(await t.api.put(`/api/cm/cm_receipt/${crId}/clear`, { clearing_date: today, clearing_note: 'systest' }), 'clear');
      const cr = (await t.q(`SELECT status, clear_gl_entry_id FROM cm_receipt WHERE id=$1`, [crId]))[0];
      t.expect(cr.status === 'Cleared', `สถานะ ${cr.status}`);
      clearGl = cr.clear_gl_entry_id;
      const g = await L.glOf(t, clearGl, 'GL ผ่านเช็ค');
      t.expect(L.near(g.acc(bank.gl_account_id).dr, 5350), `Dr ธนาคาร ${g.acc(bank.gl_account_id).dr}`);
      t.expect(L.near(g.acc(S.cheque.gl_account_id).cr, 5350), `Cr เช็ครับ ${g.acc(S.cheque.gl_account_id).cr}`);
      return g.h.doc_no;
    });

    await t.step('ผ่านเช็คซ้ำต้องถูกปฏิเสธ', async () => {
      const r = await t.api.put(`/api/cm/cm_receipt/${crId}/clear`, { clearing_date: today });
      t.expect(r.status === 400, `HTTP ${r.status}`);
    }, { critical: false });

    await t.step('ยกเลิกใบเสร็จที่เช็คผ่านแล้วต้องถูกปฏิเสธ', async () => {
      const r = await t.api.put(`/api/ar/ar_transaction/${rcId}/void`, { void_reason: 'systest' });
      t.expect(r.status === 400, `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`);
      return `${r.body && r.body.code}`;
    }, { critical: false });

    await t.step('ยกเลิกการผ่านเช็ค (ต้องมีเหตุผล) -> Pending + GL กลับรายการ', async () => {
      const r0 = await t.api.put(`/api/cm/cm_receipt/${crId}/unclear`, {});
      t.expect(r0.status === 400, `ไม่ใส่เหตุผลได้ HTTP ${r0.status}`);
      t.ok(await t.api.put(`/api/cm/cm_receipt/${crId}/unclear`, { reason: '[SYSTEST] ยกเลิกผ่านเช็ค' }), 'unclear');
      const cr = (await t.q(`SELECT status FROM cm_receipt WHERE id=$1`, [crId]))[0];
      t.expect(cr.status === 'Pending', `สถานะ ${cr.status}`);
      const rev = await t.q(`SELECT id FROM gl_entry_header WHERE ref_doc_no = (SELECT doc_no FROM gl_entry_header WHERE id=$1) AND id <> $1 ORDER BY id DESC LIMIT 1`, [clearGl]);
      t.expect(rev[0], 'ไม่พบรายการบัญชีกลับรายการผ่านเช็ค');
      const o = await L.glOf(t, clearGl, 'GL ผ่านเช็ค'), v = await L.glOf(t, rev[0].id, 'GL ยกเลิกผ่านเช็ค');
      t.expect(L.near(v.acc(bank.gl_account_id).cr, o.acc(bank.gl_account_id).dr), 'กลับรายการบัญชีธนาคารไม่ครบ');
    }, { critical: false });

    await t.step('เช็คคืน -> cm_receipt Bounced, ใบเสร็จถูกยกเลิก, ใบแจ้งหนี้คงค้างกลับ 5,350', async () => {
      t.ok(await t.api.put(`/api/cm/cm_receipt/${crId}/bounce`, { reason: '[SYSTEST] เช็คคืน' }), 'bounce');
      const cr = (await t.q(`SELECT status FROM cm_receipt WHERE id=$1`, [crId]))[0];
      const row = await L.arRow(t, rcId), i = await L.arRow(t, invId);
      t.expect(cr.status === 'Bounced', `cm_receipt ${cr.status}`);
      t.expect(row.status === 'Void', `ใบเสร็จ ${row.status}`);
      t.expect(L.near(i.bal, 5350), `ใบแจ้งหนี้คงค้าง ${i.bal}`);
      await L.glOf(t, row.void_gl_entry_id, 'GL ยกเลิกใบเสร็จ');
    }, { critical: false });

    await t.step('งบทดลองทั้งระบบยังสมดุล', async () => {
      const r = (await t.q(`SELECT SUM(debit_amount)::float dr, SUM(credit_amount)::float cr FROM gl_balance_accum`))[0];
      t.expect(L.near(r.dr, r.cr), `Dr ${r.dr} Cr ${r.cr}`);
    }, { critical: false, independent: true });
  },
};
