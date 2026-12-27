// AP: ใบขออนุมัติจ่าย (ap_payment_run) — เลือกใบตั้งหนี้จาก open_invoices -> หัก ณ ที่จ่าย/ใบลดหนี้ -> ระงับจ่ายกันส่งอนุมัติ
//     -> ส่งอนุมัติ/อนุมัติ -> ส่งชำระ (finalize) สร้างใบจ่ายชำระ '80' ต่อผู้ขาย -> GL สมดุล ยอดรอบ = ยอดสุทธิ
'use strict';
const L = require('./03_ap_bill_payment');
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.006;
const RUN_MENU_SQL = `SELECT id FROM sa_menu WHERE target_path='ApPaymentRunScreen' ORDER BY id LIMIT 1`;

module.exports = {
  name: 'ใบขออนุมัติจ่าย: หักภาษี/ใบลดหนี้ อนุมัติ ส่งชำระ', module: 'AP',
  desc: 'สร้างรอบจ่าย 2 ผู้ขาย หัก WHT + CN, ระงับจ่ายกันส่งอนุมัติ, อนุมัติ, finalize เป็นใบจ่าย 80, ตรวจ GL/ยอด',
  async run(t) {
    const c = await L.loadCtx(t);
    const menuId = (await t.q(RUN_MENU_SQL))[0].id;
    const v2 = (await t.q(`SELECT v.*, COALESCE(v.ap_account_id, g.ap_account_id) AS eff_ap FROM ap_vendor v LEFT JOIN ap_vendor_group g ON g.id=v.vendor_group_id
        WHERE v.is_active AND NOT COALESCE(v.payment_hold,false) AND COALESCE(v.ap_account_id, g.ap_account_id) IS NOT NULL AND v.id <> $1 ORDER BY v.vendor_code LIMIT 1`, [c.vendor.id]))[0];
    const c2 = { ...c, vendor: v2 };
    const cnDoc = (await t.q(`SELECT d.id, s.expense_account_id FROM sa_module_document d JOIN ap_gl_account_setup s ON s.doc_code=d.doc_code
        WHERE d.sys_module='21' AND d.sys_doc_type='30' AND d.is_active AND s.gl_doc_id IS NOT NULL ORDER BY d.id LIMIT 1`))[0];
    const post = async (body) => t.ok(await t.api.post('/api/ap/ap_transaction', body), 'create').id;
    let b1, b2, b3, cn, runId, run;

    await t.step('เตรียมใบตั้งหนี้ 3 ใบ (2 ผู้ขาย) และใบลดหนี้ 1 ใบ', async () => {
      b1 = await post(L.billBody(c, { base: 10000, action: 'Post', taxInv: 'TI-RUN-1' }));
      b2 = await post(L.billBody(c, { base: 5000, action: 'Post', taxInv: 'TI-RUN-2' }));
      b3 = await post(L.billBody(c2, { base: 2000, action: 'Post', taxInv: 'TI-RUN-3' }));
      const cb = L.billBody(c, { base: 1000, action: 'Post', taxInv: 'CN-RUN-1' });
      cb.header.doc_id = cnDoc.id; cb.details[0].expense_account_id = cnDoc.expense_account_id;
      cn = await post(cb);
      return `ผู้ขาย ${c.vendor.vendor_code}: 10,700 + 5,350, CN 1,070; ผู้ขาย ${v2.vendor_code}: 2,140`;
    });

    let lines;
    const pickLines = async () => {
      const r = t.ok(await t.api.get(`/api/ap/ap_payment_run/open_invoices`), 'open_invoices');
      const pick = r.filter(x => [b1, b2, b3].includes(Number(x.txn_id)));
      return pick.map(x => ({ ap_transaction_id: x.txn_id, vendor_id: x.vendor_id, vendor_code: x.vendor_code, vendor_name_th: x.vendor_name_th,
        bank_name: x.bank_name, account_number: x.account_number, account_name: x.account_name,
        invoice_no: x.doc_no, invoice_date: x.doc_date, due_date: x.due_date, invoice_amount_lc: Number(x.balance_amount_lc),
        payment_amount_lc: Number(x.balance_amount_lc), currency_code: x.currency_code, exchange_rate: Number(x.exchange_rate) || 1 }));
    };
    const baseBody = (ls, deductions) => ({ run_date: '2026-12-15', payment_date: '2026-12-15', payment_method_id: c.pm.id, cm_bank_account_id: c.bank.id,
      description: '[SYSTEST] รอบจ่าย', lines: ls, deductions });
    const deds = () => [
      { vendor_id: c.vendor.id, kind: 'WHT', wht_type_id: c.wht.id, wht_rate: 3, base_amount_lc: 15000, amount_lc: 450 },
      { vendor_id: c.vendor.id, kind: 'CN', advance_id: cn, amount_lc: 1070 },
    ];

    await t.step('เลือกใบจาก open_invoices ของหน้าจอรอบจ่าย', async () => {
      lines = await pickLines();
      t.expect(lines.length === 3, `พบ ${lines.length}/3 ใบ`);
    });

    await t.step('ยอดจ่ายรายใบเกินยอดคงค้างต้องถูกปฏิเสธ', async () => {
      const ls = lines.map(l => ({ ...l }));
      ls[0].payment_amount_lc = ls[0].invoice_amount_lc + 5000;
      const r = await t.api.post('/api/ap/ap_payment_run', baseBody(ls, []));
      if (r.status < 400 && r.body && r.body.id) await t.api.call('DELETE', `/api/ap/ap_payment_run/${r.body.id}`, { reason: 'systest' });
      t.expect(r.status >= 400, `ระบบรับรอบจ่ายที่จ่ายใบ ${ls[0].invoice_no} ${ls[0].payment_amount_lc} > คงค้าง ${ls[0].invoice_amount_lc} (HTTP ${r.status})`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });

    await t.step('หักใบลดหนี้เกินคงเหลือในรอบจ่ายต้องถูกปฏิเสธ', async () => {
      const r = await t.api.post('/api/ap/ap_payment_run', baseBody(lines, [{ vendor_id: c.vendor.id, kind: 'CN', advance_id: cn, amount_lc: 9999 }]));
      t.expect(r.status === 400, `HTTP ${r.status}`);
      return String(r.body && r.body.message).slice(0, 100);
    }, { critical: false, independent: true });

    await t.step('สร้างรอบจ่าย หัก ณ ที่จ่าย 450 + ใบลดหนี้ 1,070 -> ยอดสุทธิ 16,670', async () => {
      const r = t.ok(await t.api.post('/api/ap/ap_payment_run', baseBody(lines, deds())), 'create run');
      runId = r.id; run = r;
      t.expect(near(r.gross_amount_lc, 18190), `gross ${r.gross_amount_lc}`);
      t.expect(near(r.total_amount_lc, 16670), `net ${r.total_amount_lc}`);
      t.expect(r.status === 'Draft' && r.deductions.length === 2, `สถานะ ${r.status} หัก ${r.deductions.length}`);
      return `${r.run_number} gross ${r.gross_amount_lc} net ${r.total_amount_lc}`;
    });

    await t.step('ใบตั้งหนี้ที่อยู่ในรอบจ่ายที่ยังไม่จ่าย ใส่รอบอื่นซ้ำไม่ได้', async () => {
      const r = await t.api.post('/api/ap/ap_payment_run', baseBody([lines[0]], []));
      if (r.status < 400 && r.body && r.body.id) await t.api.call('DELETE', `/api/ap/ap_payment_run/${r.body.id}`, { reason: 'systest' });
      t.expect(r.status === 400, `HTTP ${r.status}`);
    }, { critical: false });

    await t.step('ใบลดหนี้ที่กันไว้ในรอบนี้ แสดงยอดหักได้ 0 ในมุมมองรอบอื่น', async () => {
      const r = t.ok(await t.api.get(`/api/ap/ap_payment_run/deduction_options?vendor_id=${c.vendor.id}`), 'options');
      const x = (r.credit_notes || []).find(z => Number(z.id) === Number(cn));
      t.expect(!x || near(x.available_lc, 0), `available ${x && x.available_lc}`);
      const own = t.ok(await t.api.get(`/api/ap/ap_payment_run/deduction_options?vendor_id=${c.vendor.id}&run_id=${runId}`), 'own');
      const y = (own.credit_notes || []).find(z => Number(z.id) === Number(cn));
      t.expect(y && near(y.available_lc, 1070), `own available ${y && y.available_lc}`);
    }, { critical: false });

    await t.step('ระงับจ่ายใบตั้งหนี้ -> ส่งอนุมัติรอบไม่ได้', async () => {
      const h0 = await t.api.put(`/api/ap/ap_payment_release/hold/invoice/${b2}`, { hold: true });
      t.expect(h0.status === 400, `ระงับโดยไม่มีเหตุผลได้ HTTP ${h0.status}`);
      t.ok(await t.api.put(`/api/ap/ap_payment_release/hold/invoice/${b2}`, { hold: true, reason: 'ข้อพิพาทสินค้า' }), 'hold');
      const oi = t.ok(await t.api.get(`/api/ap/ap_payment_run/open_invoices`), 'open_invoices');
      const row = oi.find(x => Number(x.txn_id) === Number(b2));
      t.expect(row && row.invoice_hold === true, 'open_invoices ไม่แสดงธงระงับจ่าย');
      const r = await t.api.put(`/api/ap/ap_payment_run/${runId}/submit`, { menu_id: menuId });
      t.expect(r.status === 400, `ส่งอนุมัติได้ทั้งที่ระงับจ่าย HTTP ${r.status}`);
      t.ok(await t.api.put(`/api/ap/ap_payment_release/hold/invoice/${b2}`, { hold: false }), 'unhold');
      return String(r.body && r.body.message).slice(0, 100);
    }, { critical: false });

    await t.step('ระงับจ่ายผู้ขาย -> ส่งอนุมัติรอบไม่ได้', async () => {
      t.ok(await t.api.put(`/api/ap/ap_payment_release/hold/vendor/${v2.id}`, { hold: true, reason: 'รอเอกสาร' }), 'hold vendor');
      const r = await t.api.put(`/api/ap/ap_payment_run/${runId}/submit`, { menu_id: menuId });
      t.ok(await t.api.put(`/api/ap/ap_payment_release/hold/vendor/${v2.id}`, { hold: false }), 'unhold vendor');
      t.expect(r.status === 400, `HTTP ${r.status}`);
      return String(r.body && r.body.message).slice(0, 100);
    }, { critical: false });

    await t.step('ส่งอนุมัติ (ผู้จัดทำอื่น) -> Submitted แล้วอนุมัติ -> Approved', async () => {
      // จำลองว่าผู้จัดทำคือผู้ใช้อื่น เพื่อให้ sys01 อยู่ในคิวผู้อนุมัติได้ (นโยบายค่าเริ่มต้นไม่ให้อนุมัติเอง)
      const other = (await t.q(`SELECT user_name FROM sa_user WHERE id <> 1 AND user_name IS NOT NULL ORDER BY id LIMIT 1`))[0].user_name;
      await t.q(`UPDATE ap_payment_run SET created_by=$1 WHERE id=$2`, [other, runId]);
      t.ok(await t.api.put(`/api/ap/ap_payment_run/${runId}/submit`, { menu_id: menuId }), 'submit');
      let st = (await t.q(`SELECT status FROM ap_payment_run WHERE id=$1`, [runId]))[0].status;
      const q = await t.q(`SELECT approver_user_name, status FROM doc_approval WHERE doc_kind='AP_PAYRUN' AND record_id=$1 ORDER BY sequence_no`, [runId]);
      if (st === 'Submitted') {
        t.ok(await t.api.put(`/api/ap/ap_payment_run/${runId}/approve`, { remarks: 'systest' }), 'approve');
        st = (await t.q(`SELECT status FROM ap_payment_run WHERE id=$1`, [runId]))[0].status;
      }
      t.expect(st === 'Approved', `สถานะ ${st}`);
      return `คิว ${q.map(x => x.approver_user_name).join(', ')}`;
    });

    let created;
    await t.step('ส่งชำระ (finalize, Post) -> ใบจ่ายชำระ 1 ใบต่อผู้ขาย, รอบเป็น Completed', async () => {
      const r = t.ok(await t.api.put(`/api/ap/ap_payment_run/${runId}/finalize`, { doc_id: c.pay.id, post: true }), 'finalize');
      created = r.created || [];
      t.expect(!(r.errors || []).length, `errors ${JSON.stringify(r.errors)}`);
      t.expect(created.length === 2, `สร้าง ${created.length} ใบ`);
      const st = (await t.q(`SELECT status FROM ap_payment_run WHERE id=$1`, [runId]))[0].status;
      t.expect(st === 'Completed', `สถานะรอบ ${st}`);
      return created.map(x => x.doc_no).join(', ');
    });

    await t.step('ใบจ่ายของผู้ขายที่หัก: Posted, ref = เลขรอบ, WHT 450, หัก CN 1,070, GL สมดุลและถูกบัญชี', async () => {
      const id = created.find(x => Number(x.vendor_id) === Number(c.vendor.id)).ap_transaction_id;
      const p = (await t.q(`SELECT status, ref_no, total_amount_lc::float total, wht_amount_lc::float wht, gl_entry_id FROM ap_transaction WHERE id=$1`, [id]))[0];
      t.expect(p.status === 'Posted' && p.ref_no === run.run_number, `สถานะ ${p.status} ref ${p.ref_no}`);
      t.expect(near(p.wht, 450), `WHT ${p.wht}`);
      const ap = await t.q(`SELECT apply_type, applied_to_id, applied_amount_lc::float a FROM ap_transaction_apply WHERE transaction_id=$1`, [id]);
      t.expect(ap.some(a => a.apply_type === 'cn' && Number(a.applied_to_id) === Number(cn) && near(a.a, 1070)), `apply ${JSON.stringify(ap)}`);
      const gl = await L.glLines(t, p.gl_entry_id);
      t.expect(L.balanced(gl), `GL ไม่สมดุล ${L.fmtGl(gl)}`);
      t.expect(near(L.sumAcc(gl, c.vendor.eff_ap), 16050 - 1070), `เจ้าหนี้สุทธิ: ${L.fmtGl(gl)}`);
      t.expect(near(L.sumAcc(gl, c.bank.gl_account_id), -14530), `ธนาคาร: ${L.fmtGl(gl)}`);
      t.expect(near(L.sumAcc(gl, c.paySetup.wht_payable_account_id), -450), `WHT ค้างจ่าย: ${L.fmtGl(gl)}`);
      return L.fmtGl(gl);
    }, { critical: false });

    await t.step('ยอดคงค้างหลังส่งชำระ: ใบตั้งหนี้ทั้ง 3 = 0, ใบลดหนี้ = 0', async () => {
      const rows = await t.q(`SELECT id, balance_amount_lc::float b FROM ap_transaction WHERE id = ANY($1::int[])`, [[b1, b2, b3, cn]]);
      t.expect(rows.every(x => near(x.b, 0)), JSON.stringify(rows));
    }, { critical: false });

    await t.step('รายการธนาคารของรอบ (cm_payment) รวม = ยอดสุทธิรอบ และผูกกับรอบ', async () => {
      const cm = await t.q(`SELECT amount_lc::float a, ap_payment_run_id, bank_account_id FROM cm_payment
          WHERE ap_transaction_id = ANY($1::int[]) AND status <> 'Voided'`, [created.map(x => x.ap_transaction_id)]);
      const sum = cm.reduce((s, x) => s + x.a, 0);
      const runRow = (await t.q(`SELECT total_amount_lc::float n FROM ap_payment_run WHERE id=$1`, [runId]))[0];
      t.expect(cm.length === 2 && near(sum, 16670) && near(runRow.n, sum), `cm ${JSON.stringify(cm)} รอบ ${runRow.n}`);
      t.expect(cm.every(x => Number(x.ap_payment_run_id) === Number(runId)), `ap_payment_run_id ${JSON.stringify(cm.map(x => x.ap_payment_run_id))}`);
      return `รวม ${sum}`;
    }, { critical: false });

    await t.step('ส่งชำระซ้ำไม่สร้างใบจ่ายเพิ่ม', async () => {
      const r = await t.api.put(`/api/ap/ap_payment_run/${runId}/finalize`, { doc_id: c.pay.id, post: true });
      const n = (await t.q(`SELECT COUNT(*)::int n FROM ap_payment_run_payment WHERE run_id=$1`, [runId]))[0].n;
      t.expect(r.status >= 400 && n === 2, `HTTP ${r.status} ใบจ่าย ${n}`);
      return `HTTP ${r.status}`;
    }, { critical: false });
  },
};
