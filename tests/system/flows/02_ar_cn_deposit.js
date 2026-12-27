// AR: ใบลดหนี้อ้างใบแจ้งหนี้ ('55'), ใบลดหนี้มีรายการ ('50'), รับเงินมัดจำ ('60') แล้วรับชำระโดยหักมัดจำ + ลดหนี้
// ตรวจยอดคงค้างทุกใบ GL ทุกใบ และการยกเลิกใบเสร็จคืนยอดมัดจำ/ลดหนี้
const L = require('./_02_ar_lib');

module.exports = {
  name: 'ลดหนี้ + รับมัดจำ -> รับชำระหักมัดจำและลดหนี้', module: 'AR',
  desc: 'RCB ลดหนี้อ้างใบแจ้งหนี้, RCN ลดหนี้มีรายการ, DP1 รับมัดจำ (VAT), RCH หักมัดจำ+ลดหนี้, ยกเลิกใบเสร็จ',
  async run(t) {
    const S = await L.setup(t);
    const inv = await L.arDoc(t, '10', 'RBL');
    const cn55 = await L.arDoc(t, '55', 'RCB');
    const cn50 = await L.arDoc(t, '50', 'RCN');
    const dep = await L.arDoc(t, '60', 'DP1');
    const rcpt = await L.arDoc(t, '80', 'RCH');
    const reason = (await t.q(`SELECT id FROM so_return_reason ORDER BY id LIMIT 1`).catch(() => []))[0];
    const ids = {};
    const gl = {};

    await t.step('ตั้งหนี้ใบแจ้งหนี้ 10,700 (Post)', async () => {
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', L.linesBody(S, inv, { qty: 1, price: 10000, action: 'Post', desc: '[SYSTEST] ขายเชื่อ (ลดหนี้/มัดจำ)' })), 'invoice');
      ids.inv = r.id;
      const row = await L.arRow(t, r.id);
      t.expect(row.status === 'Posted' && L.near(row.bal, 10700), `สถานะ ${row.status} คงค้าง ${row.bal}`);
      return r.doc_no;
    });

    await t.step('ใบลดหนี้อ้างใบแจ้งหนี้ (RCB) 700 -> ใบแจ้งหนี้คงค้าง 10,000', async () => {
      const b = { header: L.baseHeader(S, cn55, 700, { description: '[SYSTEST] ลดหนี้อ้างใบแจ้งหนี้', return_reason_id: reason && reason.id }),
        details: [], applies: [{ applied_to_id: ids.inv, applied_amount_fc: 700, applied_amount_lc: 700, apply_type: 'invoice' }], payments: [], whts: [], action: 'Post' };
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', b), 'cn55');
      ids.cn55 = r.id;
      const row = await L.arRow(t, r.id), invRow = await L.arRow(t, ids.inv);
      t.expect(row.status === 'Posted', `สถานะ ${row.status}`);
      t.expect(L.near(row.bal, 0), `ใบลดหนี้ 55 ไม่ควรมียอดคงค้างของตัวเอง (${row.bal})`);
      t.expect(L.near(invRow.bal, 10000), `ใบแจ้งหนี้คงค้าง ${invRow.bal}`);
      gl.cn55 = row.gl_entry_id;
      return r.doc_no;
    });

    await t.step('GL ใบลดหนี้ RCB: Dr รายได้(ลดหนี้) 700 / Cr ลูกหนี้ 700', async () => {
      const g = await L.glOf(t, gl.cn55, 'GL RCB');
      t.expect(L.near(g.acc(S.cust.ar_acc).cr, 700), `Cr ลูกหนี้ ${g.acc(S.cust.ar_acc).cr}`);
      t.expect(L.near(g.acc(cn55.revenue_account_id).dr, 700), `Dr บัญชีลดหนี้ ${g.acc(cn55.revenue_account_id).dr}`);
      const vt = await t.q(`SELECT COUNT(*)::int n FROM vt_transaction WHERE module_code='AR' AND source_header_id=$1`, [ids.cn55]);
      t.note('ข้อสังเกต RCB', `ใบลดหนี้อ้างใบแจ้งหนี้ไม่มีบรรทัด -> ลงรายได้เต็ม 700 ไม่แยกภาษีขาย (vt_transaction ${vt[0].n} แถว)`);
    }, { critical: false });

    await t.step('ใบลดหนี้มีรายการ (RCN) 1,000 + VAT 70 -> GL กลับทิศ + ภาษีขายติดลบ', async () => {
      const b = L.linesBody(S, cn50, { qty: 1, price: 1000, action: 'Post', desc: '[SYSTEST] ลดหนี้มีรายการ' });
      b.header.return_reason_id = reason && reason.id;
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', b), 'cn50');
      ids.cn50 = r.id;
      const row = await L.arRow(t, r.id);
      t.expect(row.status === 'Posted' && L.near(row.bal, 1070), `สถานะ ${row.status} ยอดคงเหลือใบลดหนี้ ${row.bal}`);
      const g = await L.glOf(t, row.gl_entry_id, 'GL RCN');
      t.expect(L.near(g.acc(S.cust.ar_acc).cr, 1070), `Cr ลูกหนี้ ${g.acc(S.cust.ar_acc).cr}`);
      t.expect(L.near(g.acc(cn50.revenue_account_id).dr, 1000), `Dr ลดหนี้ ${g.acc(cn50.revenue_account_id).dr}`);
      t.expect(L.near(g.acc(cn50.vat_output_account_id).dr, 70), `Dr ภาษีขาย ${g.acc(cn50.vat_output_account_id).dr}`);
      const vt = await t.q(`SELECT vat_amount_lc::float v FROM vt_transaction WHERE module_code='AR' AND source_header_id=$1 AND NOT is_voided`, [ids.cn50]);
      t.expect(vt.length === 1 && L.near(vt[0].v, -70), `ภาษีขายของใบลดหนี้ ${JSON.stringify(vt)}`);
      return r.doc_no;
    }, { critical: false });

    await t.step('รับเงินมัดจำ (DP1) 1,000 + VAT 70 โอนเข้าธนาคาร -> GL + cm_receipt', async () => {
      const b = L.linesBody(S, dep, { qty: 1, price: 1000, action: 'Post', revenueAccountId: null, desc: '[SYSTEST] รับมัดจำ' });
      b.header.due_date = null;
      b.payments = [L.payRow(S.transfer, 1070)];
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', b), 'deposit');
      ids.dep = r.id;
      const row = await L.arRow(t, r.id);
      t.expect(row.status === 'Posted' && L.near(row.bal, 1070), `สถานะ ${row.status} คงเหลือมัดจำ ${row.bal}`);
      const g = await L.glOf(t, row.gl_entry_id, 'GL มัดจำ');
      t.expect(L.near(g.acc(S.transfer.gl_account_id).dr, 1070), `Dr ธนาคาร ${g.acc(S.transfer.gl_account_id).dr}`);
      t.expect(L.near(g.acc(dep.advance_account_id).cr, 1000), `Cr เงินมัดจำรับ ${g.acc(dep.advance_account_id).cr}`);
      t.expect(L.near(g.acc(dep.vat_output_account_id).cr, 70), `Cr ภาษีขาย(มัดจำ) ${g.acc(dep.vat_output_account_id).cr}`);
      const cr = await t.q(`SELECT amount_lc::float a, status FROM cm_receipt WHERE ar_transaction_id=$1`, [ids.dep]);
      t.expect(cr.length === 1 && L.near(cr[0].a, 1070), `cm_receipt ${JSON.stringify(cr)}`);
      return r.doc_no;
    });

    await t.step('มัดจำแสดงในรายการมัดจำคงเหลือของลูกค้า', async () => {
      const r = t.ok(await t.api.get(`/api/ar/ar_transaction/open_advances?customer_id=${S.cust.id}`), 'open_advances');
      const list = Array.isArray(r) ? r : (r.rows || []);
      t.expect(list.some(x => Number(x.id) === ids.dep), 'ไม่พบใบมัดจำในรายการ');
    }, { critical: false });

    let cash;
    await t.step('ใบเสร็จ: ตัดหนี้ 10,000 − มัดจำ 1,070 − ลดหนี้ 1,070 = รับโอน 7,860 (Post)', async () => {
      const cns = ids.cn50 ? [{ id: ids.cn50, amount: 1070 }] : [];
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: ids.inv, amount: 10000 }], advances: [{ id: ids.dep, amount: 1070 }], cns });
      cash = b._cash;
      const r = t.ok(await t.api.post('/api/ar/ar_transaction', b), 'receipt');
      ids.rc = r.id;
      const row = await L.arRow(t, r.id);
      t.expect(row.status === 'Posted', `สถานะ ${row.status}`);
      gl.rc = row.gl_entry_id;
      return `${r.doc_no} รับเงิน ${L.fmt(cash)}`;
    });

    await t.step('ยอดคงค้าง: ใบแจ้งหนี้ 0, มัดจำ 0, ใบลดหนี้ 0', async () => {
      const i = await L.arRow(t, ids.inv), d = await L.arRow(t, ids.dep);
      const out = [`ใบแจ้งหนี้ ${i.bal}`, `มัดจำ ${d.bal}`];
      t.expect(L.near(i.bal, 0), out.join(', '));
      t.expect(L.near(d.bal, 0), out.join(', '));
      if (ids.cn50) { const c = await L.arRow(t, ids.cn50); out.push(`ลดหนี้ ${c.bal}`); t.expect(L.near(c.bal, 0), out.join(', ')); }
      return out.join(', ');
    }, { critical: false });

    await t.step('GL ใบเสร็จ: Dr ธนาคาร + Dr มัดจำรับ 1,000 + Dr ภาษีขายของมัดจำ 70 / Cr ลูกหนี้สุทธิ', async () => {
      const g = await L.glOf(t, gl.rc, 'GL ใบเสร็จ');
      t.expect(L.near(g.acc(S.transfer.gl_account_id).dr, cash), `Dr ธนาคาร ${g.acc(S.transfer.gl_account_id).dr} (คาด ${cash})`);
      t.expect(L.near(g.acc(rcpt.advance_account_id).dr, 1000), `Dr เงินมัดจำรับ ${g.acc(rcpt.advance_account_id).dr}`);
      t.expect(L.near(g.acc(rcpt.vat_output_account_id).dr, 70), `Dr ภาษีขายของมัดจำ ${g.acc(rcpt.vat_output_account_id).dr}`);
      const ar = g.acc(S.cust.ar_acc);
      const expAr = ids.cn50 ? 10000 - 1070 : 10000;
      t.expect(L.near(ar.cr - ar.dr, expAr), `Cr ลูกหนี้สุทธิ ${ar.cr - ar.dr} (คาด ${expAr})`);
      const neg = await t.q(`SELECT vat_amount_lc::float v FROM vt_transaction WHERE module_code='AR' AND source_header_id=$1 AND NOT is_voided`, [ids.rc]);
      return `ภาษีขายติดลบของมัดจำที่หัก: ${neg.map(x => x.v).join(', ') || 'ไม่มี'}`;
    }, { critical: false });

    await t.step('ยกเลิกใบมัดจำที่ถูกหักแล้วต้องถูกปฏิเสธ', async () => {
      const r = await t.api.put(`/api/ar/ar_transaction/${ids.dep}/void`, { void_reason: 'systest' });
      t.expect(r.status === 400, `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`);
      return `${r.body && r.body.code}`;
    }, { critical: false });

    await t.step('ยกเลิกใบเสร็จ -> คืนยอดใบแจ้งหนี้ 10,000 / มัดจำ 1,070 / ลดหนี้ 1,070', async () => {
      t.ok(await t.api.put(`/api/ar/ar_transaction/${ids.rc}/void`, { void_reason: '[SYSTEST] ยกเลิก' }), 'void');
      const i = await L.arRow(t, ids.inv), d = await L.arRow(t, ids.dep);
      const c = ids.cn50 ? await L.arRow(t, ids.cn50) : { bal: 1070 };
      t.expect(L.near(i.bal, 10000) && L.near(d.bal, 1070) && L.near(c.bal, 1070), `ใบแจ้งหนี้ ${i.bal} มัดจำ ${d.bal} ลดหนี้ ${c.bal}`);
      const rv = await L.arRow(t, ids.rc);
      await L.glOf(t, rv.void_gl_entry_id, 'GL กลับรายการ');
      const vt = await t.q(`SELECT COUNT(*)::int n FROM vt_transaction WHERE module_code='AR' AND source_header_id=$1 AND NOT is_voided`, [ids.rc]);
      t.expect(vt[0].n === 0, `ภาษีขายของใบเสร็จยังไม่ถูกยกเลิก ${vt[0].n} แถว`);
    }, { critical: false });

    await t.step('ยกเลิกใบลดหนี้ RCB -> ใบแจ้งหนี้คงค้างกลับเป็น 10,700', async () => {
      t.ok(await t.api.put(`/api/ar/ar_transaction/${ids.cn55}/void`, { void_reason: '[SYSTEST] ยกเลิก' }), 'void cn55');
      const i = await L.arRow(t, ids.inv);
      t.expect(L.near(i.bal, 10700), `ใบแจ้งหนี้คงค้าง ${i.bal}`);
    }, { critical: false });

    await t.step('ใบเสร็จหักมัดจำเกินยอดมัดจำคงเหลือ (5,000 จาก 1,070) ต้องถูกปฏิเสธ', async () => {
      const b = L.receiptBody(S, rcpt, { invoices: [{ id: ids.inv, amount: 10700 }], advances: [{ id: ids.dep, amount: 5000 }] });
      const r = await t.api.post('/api/ar/ar_transaction', b);
      const d = await L.arRow(t, ids.dep);
      t.expect(r.status >= 400, `ระบบรับไว้ (HTTP ${r.status}) ยอดมัดจำคงเหลือ ${d.bal}`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });
  },
};
