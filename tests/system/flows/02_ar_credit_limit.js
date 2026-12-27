// AR: วงเงินเครดิต — ยอดไม่เกิน Post ได้, เกินวงเงินต้องบันทึกร่างแล้วขออนุมัติ, อนุมัติแล้ว Post ได้เฉพาะยอดที่อนุมัติ
const L = require('./_02_ar_lib');

module.exports = {
  name: 'วงเงินเครดิตลูกค้า: ขายเกินวงเงินต้องขออนุมัติ', module: 'AR',
  desc: 'ตั้งวงเงิน = ยอดคงค้าง + 5,000 (ใน transaction ทดสอบ), Post เกินถูกกัน, ขออนุมัติ, อนุมัติ, Post',
  async run(t) {
    const S = await L.setup(t);
    const inv = await L.arDoc(t, '10', 'RBL');
    const menu = (await t.q(`SELECT id FROM sa_menu WHERE target_path='ArTransactionScreen' ORDER BY id LIMIT 1`))[0];
    let base, limit, bigId;
    const body = (price, action) => L.linesBody(S, inv, { qty: 1, price, action, desc: '[SYSTEST] ทดสอบวงเงิน' });

    await t.step('ตั้งวงเงินเครดิต = ยอดคงค้างปัจจุบัน + 5,000', async () => {
      const r = t.ok(await t.api.get(`/api/ar/ar_transaction/credit_info?customer_id=${S.cust.id}`), 'credit_info');
      base = Number(r.outstanding) || 0;
      limit = L.r2(base + 5000);
      await t.q(`UPDATE ar_customer SET credit_limit=$1 WHERE id=$2`, [limit, S.cust.id]);
      const r2 = t.ok(await t.api.get(`/api/ar/ar_transaction/credit_info?customer_id=${S.cust.id}`), 'credit_info');
      t.expect(r2.checked === true && L.near(r2.credit_limit, limit), JSON.stringify(r2));
      return `คงค้าง ${L.fmt(base)} วงเงิน ${L.fmt(limit)}`;
    });

    await t.step('ขายเชื่อ 1,070 (ไม่เกินวงเงิน) Post ได้ทันที', async () => {
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', body(1000, 'Post')), 'post small');
      const row = await L.arRow(t, r.id);
      t.expect(row.status === 'Posted', `สถานะ ${row.status}`);
    });

    await t.step('ขายเชื่อ 10,700 (เกินวงเงิน) Post ตรงต้องถูกปฏิเสธ CREDIT_LIMIT', async () => {
      const r = await t.api.post('/api/ar/ar_transaction', body(10000, 'Post'));
      t.expect(r.status === 400 && r.body && r.body.code === 'CREDIT_LIMIT', `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      return `เกิน ${L.fmt(r.body.credit && r.body.credit.over)}`;
    });

    await t.step('บันทึกร่างเกินวงเงินได้ แต่ Post ร่างยังถูกกัน', async () => {
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', body(10000, 'Draft')), 'draft');
      bigId = r.id;
      const b = body(10000, 'Post'); b.header.id = bigId;
      const p = await t.api.put(`/api/ar/ar_transaction/${bigId}`, b);
      t.expect(p.status === 400 && p.body.code === 'CREDIT_LIMIT', `HTTP ${p.status} ${JSON.stringify(p.body).slice(0, 150)}`);
      return r.doc_no;
    });

    let status;
    await t.step('ขออนุมัติเกินวงเงิน (menu ArTransactionScreen)', async () => {
      t.expect(menu, 'ไม่พบเมนู ArTransactionScreen');
      const r0 = await t.api.put(`/api/ar/ar_transaction/${bigId}/credit_request`, {});
      t.expect(r0.status === 400, `ไม่ส่ง menu_id ควรได้ 400 ได้ ${r0.status}`);
      const r = t.ok(await t.api.put(`/api/ar/ar_transaction/${bigId}/credit_request`, { menu_id: menu.id }), 'credit_request');
      status = r.credit_status;
      const row = (await t.q(`SELECT credit_status, credit_amount::float a FROM ar_transaction WHERE id=$1`, [bigId]))[0];
      t.expect(row.credit_status === status && L.near(row.a, 10700), JSON.stringify(row));
      return `${status}: ${r.message}`;
    });

    await t.step('ระหว่างรออนุมัติ แก้ไขร่างต้องถูกกัน', async () => {
      if (status !== 'Pending') return 'อนุมัติอัตโนมัติ (ไม่มีผู้อนุมัติในคิว) — ข้ามการตรวจนี้';
      const b = body(10000, 'Draft'); b.header.id = bigId;
      const r = await t.api.put(`/api/ar/ar_transaction/${bigId}`, b);
      t.expect(r.status === 400, `HTTP ${r.status}`);
    }, { critical: false });

    await t.step('อนุมัติเกินวงเงิน (ผู้ใช้ sys01)', async () => {
      if (status === 'Approved') return 'อนุมัติแล้วตั้งแต่ขอ';
      const r = t.ok(await t.api.put(`/api/ar/ar_transaction/${bigId}/credit_approve`, { remarks: 'systest' }), 'credit_approve');
      status = r.credit_status;
      t.expect(status === 'Approved', `สถานะหลังอนุมัติ ${status} (อาจต้องมีผู้อนุมัติหลายคน)`);
    });

    await t.step('แก้ยอดเป็น 21,400 (เกินยอดที่อนุมัติ) แล้ว Post ต้องถูกกัน', async () => {
      const b = body(20000, 'Post'); b.header.id = bigId;
      const r = await t.api.put(`/api/ar/ar_transaction/${bigId}`, b);
      t.expect(r.status === 400 && r.body.code === 'CREDIT_LIMIT', `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`);
    }, { critical: false });

    await t.step('Post ด้วยยอดที่อนุมัติ (10,700) สำเร็จ', async () => {
      const b = body(10000, 'Post'); b.header.id = bigId;
      t.ok(await t.api.put(`/api/ar/ar_transaction/${bigId}`, b), 'post approved');
      const row = await L.arRow(t, bigId);
      t.expect(row.status === 'Posted' && L.near(row.bal, 10700), `สถานะ ${row.status} คงค้าง ${row.bal}`);
      await L.glOf(t, row.gl_entry_id, 'GL');
    });
  },
};
