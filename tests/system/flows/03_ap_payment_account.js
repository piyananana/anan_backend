// AP: บัญชีของวิธีจ่ายชำระใช้ค่าปัจจุบัน (user 2027-01-01, utils/paymentAccounts.js) — ทั้ง flow ROLLBACK
//   บันทึกร่างใบจ่ายชำระ -> เปลี่ยนบัญชีของวิธีจ่าย -> เปิดร่างเห็นบัญชีใหม่ -> โพสต์ลงบัญชีใหม่ และแถววิธีจ่ายเก็บบัญชีใหม่
'use strict';
const B = require('./03_ap_bill_payment');

module.exports = {
  name: 'ใบจ่ายชำระ: บัญชีของวิธีจ่ายชำระ ณ ตอนเปิดร่างและตอนโพสต์', module: 'AP',
  desc: 'เปลี่ยนบัญชีของวิธีจ่ายหลังบันทึกร่าง — ร่างแสดงบัญชีใหม่ โพสต์ใช้บัญชีใหม่',
  async run(t) {
    const c = await B.loadCtx(t);
    let billId, payId, newAcc;
    await t.step('ตั้งหนี้ 10,700 (Post) + ใบจ่ายชำระร่าง (โอน)', async () => {
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', B.billBody(c, { action: 'Post', taxInv: 'TI-SYS-PMA' })), 'post bill');
      billId = r.id;
      // แถววิธีจ่ายแบบหน้าจอธุรกรรมเจ้าหนี้: บัญชี GL / บัญชีธนาคาร ตั้งต้นจากวิธีจ่าย
      const pm = (await t.q(`SELECT gl_account_id, cm_bank_account_id FROM cm_payment_method WHERE id = $1`, [c.pm.id]))[0];
      const body = B.payBody(c, { invoices: [{ id: billId, amount: 10700 }], action: 'Draft', refNo: 'SYS-PMA' });
      body.payments[0] = { ...body.payments[0], cm_bank_account_id: pm.cm_bank_account_id, gl_account_id: pm.gl_account_id };
      const p = t.ok(await t.api.post('/api/ap/ap_transaction', body), 'draft payment');
      payId = p.id;
      return `ใบจ่าย ${p.doc_no}`;
    });
    await t.step('เปลี่ยนบัญชีของวิธีจ่าย -> เปิดร่างเห็นบัญชีใหม่', async () => {
      const cur = (await t.q(`SELECT gl_account_id FROM cm_payment_method WHERE id = $1`, [c.pm.id]))[0].gl_account_id;
      newAcc = (await t.q(`SELECT gl_account_id id FROM cm_bank_account WHERE is_active AND gl_account_id IS NOT NULL AND gl_account_id IS DISTINCT FROM $1 ORDER BY id LIMIT 1`, [cur]))[0].id;
      await t.q(`UPDATE cm_payment_method SET gl_account_id = $2 WHERE id = $1`, [c.pm.id, newAcc]);
      const v = t.ok(await t.api.get(`/api/ap/ap_transaction/${payId}`), 'view draft');
      const vp = (v.payments || [])[0];
      t.expect(vp && Number(vp.gl_account_id) === Number(newAcc), `บัญชีวิธีจ่ายที่แสดง ${vp && vp.gl_account_id} (ควร ${newAcc})`);
      return `บัญชีเดิม ${cur} -> ใหม่ ${newAcc}`;
    });
    await t.step('โพสต์ -> Cr บัญชีใหม่ และแถววิธีจ่ายเก็บบัญชีใหม่', async () => {
      // ใบจ่ายที่ไม่ได้มาจากใบแจ้งชำระต้องอนุมัติก่อนโพสต์ — จำลองว่าอนุมัติแล้ว (rollback)
      await t.q(`UPDATE ap_transaction SET status = 'Approved' WHERE id = $1`, [payId]);
      t.ok(await t.api.put(`/api/ap/ap_transaction/${payId}/post`, {}), 'post payment');
      const row = await B.txRow(t, payId);
      t.expect(row.status === 'Posted', `สถานะ ${row.status}`);
      const lines = await B.glLines(t, row.gl_entry_id);
      t.expect(B.balanced(lines), `GL ไม่สมดุล ${B.fmtGl(lines)}`);
      const cr = -B.sumAcc(lines, newAcc);
      t.expect(Math.abs(cr - 10700) < 0.01, `Cr บัญชีใหม่ ${cr} — ${B.fmtGl(lines)}`);
      const stored = (await t.q(`SELECT gl_account_id FROM ap_transaction_payment WHERE header_id = $1`, [payId]))[0].gl_account_id;
      t.expect(Number(stored) === Number(newAcc), `แถววิธีจ่ายเก็บ ${stored}`);
      return B.fmtGl(lines);
    });
  },
};
