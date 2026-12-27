// AP: การควบคุมการจ่าย — เกณฑ์ไม่ต้องอนุมัติ (นโยบายการจ่าย), ห้ามอนุมัติเอง, วงเงินอนุมัติจ่าย,
//     ระงับจ่ายผู้ขาย/ใบตั้งหนี้ ทั้งใบจ่ายรายใบและรอบจ่าย, ผู้ปล่อยจ่ายแยกหน้าที่
'use strict';
const L = require('./03_ap_bill_payment');
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.006;
const MUST = 'ต้องส่งขออนุมัติ';

module.exports = {
  name: 'ควบคุมการจ่าย: เกณฑ์อนุมัติ ห้ามอนุมัติเอง ระงับจ่าย', module: 'AP',
  desc: 'นโยบายการจ่าย no_approval_max_amount, self-approve, payment_limit, payment hold, releaser',
  async run(t) {
    const c = await L.loadCtx(t);
    const txMenu = (await t.q(`SELECT id FROM sa_menu WHERE target_path='ApTransactionScreen' ORDER BY id LIMIT 1`))[0].id;
    const runMenu = (await t.q(`SELECT id FROM sa_menu WHERE target_path='ApPaymentRunScreen' ORDER BY id LIMIT 1`))[0].id;
    const other = (await t.q(`SELECT id, user_name FROM sa_user WHERE id <> 1 AND user_name IS NOT NULL ORDER BY id LIMIT 1`))[0];
    const newBill = async (base, ti) => t.ok(await t.api.post('/api/ap/ap_transaction', L.billBody(c, { base, action: 'Post', taxInv: ti })), 'bill').id;
    const status = async (id) => (await t.q(`SELECT status FROM ap_transaction WHERE id=$1`, [id]))[0].status;
    const setPolicy = async (p) => t.ok(await t.api.put('/api/ap/ap_payment_policy', { control_level: 'M', no_approval_max_amount: 50000, allow_self_approve: false,
      require_releaser: false, bank_change_approval: false, bank_change_hold_days: 0, ...p }), 'policy');
    // ให้ sys01 เป็นผู้อนุมัติใบจ่ายประเภทนี้ (แถวเดิมอาจปิดไว้) — ย้อนกลับตอนจบ
    const enableSys01Approver = async () => {
      await t.q(`INSERT INTO sa_user_menu (user_id, menu_id, can_approve) SELECT 1, $1, true WHERE NOT EXISTS (SELECT 1 FROM sa_user_menu WHERE user_id=1 AND menu_id=$1)`, [txMenu]).catch(() => {});
      await t.q(`UPDATE sa_user_menu SET can_approve=true WHERE user_id=1 AND menu_id=$1`, [txMenu]);
      const n = await t.q(`UPDATE sa_module_approver SET is_active=true, payment_limit=GREATEST(COALESCE(payment_limit,0), 1000000)
          WHERE menu_id=$1 AND doc_type=$2 AND approver_user_id=1 RETURNING id`, [txMenu, c.pay.doc_code]);
      if (!n.length) await t.q(`INSERT INTO sa_module_approver (menu_id, doc_type, approval_level, approver_user_id, payment_limit, is_active) VALUES ($1,$2,1,1,1000000,true)`, [txMenu, c.pay.doc_code]);
    };

    await t.step('บันทึกนโยบายการจ่าย: ไม่ต้องอนุมัติถ้าไม่เกิน 50,000, ห้ามอนุมัติเอง', async () => {
      const r = await setPolicy({});
      t.expect(near(r.no_approval_max_amount, 50000) && r.allow_self_approve === false, JSON.stringify(r).slice(0, 200));
      const g = t.ok(await t.api.get('/api/ap/ap_payment_policy'), 'get');
      t.expect(near(g.no_approval_max_amount, 50000), `GET ${g.no_approval_max_amount}`);
    });

    await t.step('ใบจ่ายไม่เกินเกณฑ์ (10,700) Post ได้ทันที', async () => {
      const b = await newBill(10000, 'TI-C1');
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: b, amount: 10700 }], action: 'Post' })), 'pay');
      t.expect(await status(r.id) === 'Posted', 'ไม่ Posted');
    }, { critical: false });

    let bigBill, bigPay;
    await t.step('ใบจ่ายเกินเกณฑ์ (107,000) Post ทันทีถูกปฏิเสธ และไม่กระทบยอด', async () => {
      bigBill = await newBill(100000, 'TI-C2');
      const r = await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: bigBill, amount: 107000 }], action: 'Post' }));
      t.expect(r.status >= 400 && String(r.body && r.body.message).includes(MUST), `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
      const b = await L.txRow(t, bigBill);
      t.expect(near(b.bal, 107000), `ยอดคงค้างเปลี่ยนเป็น ${b.bal}`);
      return `HTTP ${r.status}`;
    }, { critical: false });

    await t.step('ร่างเกินเกณฑ์ แล้วสั่ง Post ตรง ถูกปฏิเสธ', async () => {
      const r = t.ok(await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: bigBill, amount: 107000 }], action: 'Draft' })), 'draft');
      bigPay = r.id;
      const p = await t.api.put(`/api/ap/ap_transaction/${bigPay}/post`, {});
      t.expect(p.status === 400 && await status(bigPay) === 'Draft', `HTTP ${p.status} สถานะ ${await status(bigPay)}`);
    });

    await t.step('ส่งอนุมัติ -> Submitted; ผู้จัดทำ (sys01) อนุมัติเองถูกปฏิเสธ 403', async () => {
      const s = t.ok(await t.api.put(`/api/ap/ap_transaction/${bigPay}/submit`, { menu_id: txMenu }), 'submit');
      t.expect(await status(bigPay) === 'Submitted', `สถานะ ${await status(bigPay)} (${s.message})`);
      const q = await t.q(`SELECT approver_user_id FROM doc_approval WHERE doc_kind='AP_TXN' AND record_id=$1`, [bigPay]);
      t.expect(!q.some(x => Number(x.approver_user_id) === 1), 'ผู้จัดทำอยู่ในคิวผู้อนุมัติ');
      const a = await t.api.put(`/api/ap/ap_transaction/${bigPay}/approve`, { remarks: 'self' });
      t.expect(a.status === 403 && await status(bigPay) === 'Submitted', `HTTP ${a.status} สถานะ ${await status(bigPay)}`);
      return `คิว ${q.map(x => x.approver_user_id).join(',')}; อนุมัติเอง HTTP ${a.status}`;
    });

    await t.step('Post เอกสารที่ยัง Submitted ไม่ได้', async () => {
      const p = await t.api.put(`/api/ap/ap_transaction/${bigPay}/post`, {});
      t.expect(p.status === 400, `HTTP ${p.status}`);
    }, { critical: false });

    await t.step('ผู้จัดทำคนอื่น -> sys01 อนุมัติได้ -> Approved -> Post', async () => {
      // ถอยกลับเป็นร่าง, จำลองผู้จัดทำอื่น, ส่งใหม่
      t.ok(await t.api.put(`/api/ap/ap_transaction/${bigPay}/reverse`, { reason: 'systest' }), 'reverse to draft');
      await enableSys01Approver();
      await t.q(`UPDATE ap_transaction SET created_by=$1 WHERE id=$2`, [other.user_name, bigPay]);
      t.ok(await t.api.put(`/api/ap/ap_transaction/${bigPay}/submit`, { menu_id: txMenu }), 'submit');
      if (await status(bigPay) === 'Submitted') t.ok(await t.api.put(`/api/ap/ap_transaction/${bigPay}/approve`, { remarks: 'ok' }), 'approve');
      t.expect(await status(bigPay) === 'Approved', `สถานะ ${await status(bigPay)}`);
      t.ok(await t.api.put(`/api/ap/ap_transaction/${bigPay}/post`, {}), 'post');
      t.expect(await status(bigPay) === 'Posted', `สถานะ ${await status(bigPay)}`);
      const b = await L.txRow(t, bigBill);
      t.expect(near(b.bal, 0), `ใบตั้งหนี้คงค้าง ${b.bal}`);
    }, { critical: false, independent: true });

    await t.step('ยอดเกินวงเงินอนุมัติจ่ายของผู้อนุมัติทุกคน -> ส่งอนุมัติไม่ได้', async () => {
      const b = await newBill(6000000, 'TI-C3');
      const d = t.ok(await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: b, amount: 6420000 }], action: 'Draft' })), 'draft');
      const lim = await t.q(`SELECT MAX(payment_limit)::float m FROM sa_module_approver WHERE menu_id=$1 AND doc_type=$2 AND is_active`, [txMenu, c.pay.doc_code]);
      const s = await t.api.put(`/api/ap/ap_transaction/${d.id}/submit`, { menu_id: txMenu });
      t.expect(s.status === 400 && await status(d.id) === 'Draft', `HTTP ${s.status} สถานะ ${await status(d.id)} (วงเงินสูงสุด ${lim[0].m})`);
      return String(s.body && s.body.message).slice(0, 100);
    }, { critical: false, independent: true });

    await t.step('นโยบายอนุญาตอนุมัติเอง -> ผู้จัดทำอนุมัติได้', async () => {
      await setPolicy({ allow_self_approve: true });
      await enableSys01Approver();
      const b = await newBill(60000, 'TI-C4');
      const d = t.ok(await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: b, amount: 64200 }], action: 'Draft' })), 'draft');
      t.ok(await t.api.put(`/api/ap/ap_transaction/${d.id}/submit`, { menu_id: txMenu }), 'submit');
      if (await status(d.id) === 'Submitted') t.ok(await t.api.put(`/api/ap/ap_transaction/${d.id}/approve`, {}), 'approve');
      t.expect(await status(d.id) === 'Approved', `สถานะ ${await status(d.id)}`);
      await setPolicy({});
    }, { critical: false, independent: true });

    await t.step('ผู้ขายระงับจ่าย -> Post ใบจ่ายไม่ได้ (แม้ไม่เกินเกณฑ์)', async () => {
      const b = await newBill(1000, 'TI-H1');
      t.ok(await t.api.put(`/api/ap/ap_payment_release/hold/vendor/${c.vendor.id}`, { hold: true, reason: 'รอใบกำกับภาษี' }), 'hold');
      const r = await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: b, amount: 1070 }], action: 'Post' }));
      const bal = (await L.txRow(t, b)).bal;
      t.ok(await t.api.put(`/api/ap/ap_payment_release/hold/vendor/${c.vendor.id}`, { hold: false }), 'unhold');
      t.expect(r.status >= 400 && near(bal, 1070), `HTTP ${r.status} คงค้าง ${bal}`);
      return String(r.body && r.body.message).slice(0, 100);
    }, { critical: false, independent: true });

    await t.step('ใบตั้งหนี้ระงับจ่าย -> Post ใบจ่ายไม่ได้ ทั้งสร้างใหม่และ Post ร่างเดิม', async () => {
      const b = await newBill(1000, 'TI-H2');
      const d = t.ok(await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: b, amount: 1070 }], action: 'Draft' })), 'draft');
      t.ok(await t.api.put(`/api/ap/ap_payment_release/hold/invoice/${b}`, { hold: true, reason: 'ข้อพิพาท' }), 'hold');
      const p = await t.api.put(`/api/ap/ap_transaction/${d.id}/post`, {});
      const b2 = await newBill(1000, 'TI-H3');
      t.ok(await t.api.put(`/api/ap/ap_payment_release/hold/invoice/${b2}`, { hold: true, reason: 'ข้อพิพาท' }), 'hold2');
      const r = await t.api.post('/api/ap/ap_transaction', L.payBody(c, { invoices: [{ id: b2, amount: 1070 }], action: 'Post' }));
      t.expect(p.status === 400 && await status(d.id) === 'Draft', `Post ร่าง HTTP ${p.status}`);
      t.expect(r.status >= 400, `สร้าง+Post HTTP ${r.status}`);
      return `Post ร่าง ${p.status}, สร้างใหม่ ${r.status}`;
    }, { critical: false, independent: true });

    // ---------- รอบจ่าย ----------
    let runId;
    const runBody = async (billId) => {
      const x = (await t.api.get('/api/ap/ap_payment_run/open_invoices')).body.find(z => Number(z.txn_id) === Number(billId));
      return { run_date: '2026-12-15', payment_date: '2026-12-15', payment_method_id: c.pm.id, cm_bank_account_id: c.bank.id,
        lines: [{ ap_transaction_id: x.txn_id, vendor_id: x.vendor_id, vendor_code: x.vendor_code, vendor_name_th: x.vendor_name_th,
          invoice_no: x.doc_no, invoice_amount_lc: Number(x.balance_amount_lc), payment_amount_lc: Number(x.balance_amount_lc) }], deductions: [] };
    };
    let runBill;
    await t.step('รอบจ่าย: ผู้จัดทำอนุมัติรอบของตัวเองไม่ได้', async () => {
      runBill = await newBill(2000, 'TI-R1');
      const r = t.ok(await t.api.post('/api/ap/ap_payment_run', await runBody(runBill)), 'create run');
      runId = r.id;
      t.ok(await t.api.put(`/api/ap/ap_payment_run/${runId}/submit`, { menu_id: runMenu }), 'submit');
      const st = (await t.q(`SELECT status FROM ap_payment_run WHERE id=$1`, [runId]))[0].status;
      t.expect(st === 'Submitted', `สถานะ ${st} (ผ่านโดยไม่มีผู้อนุมัติอื่น?)`);
      const a = await t.api.put(`/api/ap/ap_payment_run/${runId}/approve`, {});
      t.expect(a.status === 403, `HTTP ${a.status}`);
      return `HTTP ${a.status}`;
    }, { critical: false });

    await t.step('รอบจ่ายที่อนุมัติแล้ว แต่ใบตั้งหนี้ถูกระงับจ่ายภายหลัง -> ส่งชำระไม่ได้', async () => {
      // ให้ผู้อื่นเป็นผู้จัดทำแล้วอนุมัติด้วย sys01 (ถอย -> ส่งใหม่)
      t.ok(await t.api.put(`/api/ap/ap_payment_run/${runId}/reverse`, { reason: 'systest' }), 'reverse');
      await t.q(`UPDATE ap_payment_run SET created_by=$1 WHERE id=$2`, [other.user_name, runId]);
      t.ok(await t.api.put(`/api/ap/ap_payment_run/${runId}/submit`, { menu_id: runMenu }), 'submit');
      if ((await t.q(`SELECT status FROM ap_payment_run WHERE id=$1`, [runId]))[0].status === 'Submitted') t.ok(await t.api.put(`/api/ap/ap_payment_run/${runId}/approve`, {}), 'approve');
      t.ok(await t.api.put(`/api/ap/ap_payment_release/hold/invoice/${runBill}`, { hold: true, reason: 'พบปัญหาหลังอนุมัติ' }), 'hold');
      const f = await t.api.put(`/api/ap/ap_payment_run/${runId}/finalize`, { doc_id: c.pay.id, post: true });
      const n = (await t.q(`SELECT COUNT(*)::int n FROM ap_payment_run_payment WHERE run_id=$1`, [runId]))[0].n;
      t.ok(await t.api.put(`/api/ap/ap_payment_release/hold/invoice/${runBill}`, { hold: false }), 'unhold');
      t.expect(f.status === 400 && n === 0, `HTTP ${f.status} สร้างใบจ่าย ${n}`);
      return String(f.body && f.body.message).slice(0, 100);
    }, { critical: false });

    await t.step('นโยบายต้องมีผู้ปล่อยจ่ายแยก: ผู้ที่ไม่อยู่ในรายชื่อส่งชำระไม่ได้', async () => {
      await setPolicy({ require_releaser: true, releaser_ids: [other.id] });
      const f = await t.api.put(`/api/ap/ap_payment_run/${runId}/finalize`, { doc_id: c.pay.id, post: true });
      t.expect(f.status === 403, `HTTP ${f.status} ${JSON.stringify(f.body).slice(0, 100)}`);
      const bad = await t.api.put('/api/ap/ap_payment_policy', { control_level: 'L', require_releaser: true, releaser_ids: [] });
      t.expect(bad.status === 400, `เปิดผู้ปล่อยจ่ายโดยไม่เลือกใครได้ HTTP ${bad.status}`);
      await setPolicy({ require_releaser: false, releaser_ids: [] });
      const ok = await t.api.put(`/api/ap/ap_payment_run/${runId}/finalize`, { doc_id: c.pay.id, post: true });
      t.expect(ok.status === 200 && (ok.body.created || []).length === 1, `ปิดนโยบายแล้วส่งชำระ HTTP ${ok.status} ${JSON.stringify(ok.body).slice(0, 150)}`);
      return `releaser-only HTTP ${f.status}; ปิดนโยบายแล้วส่งชำระสำเร็จ`;
    }, { critical: false });
  },
};
