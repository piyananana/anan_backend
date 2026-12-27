// CM: รายรับอื่น (CRC '10') มี VAT รับโอน -> Post -> GL + cm_receipt + ภาษีขาย -> ยกเลิก;
// โอนเงินระหว่างบัญชี (CBT '50') ต้องขออนุมัติก่อน Post -> ส่งอนุมัติ -> อนุมัติ -> Post -> GL
const L = require('./_02_ar_lib');

module.exports = {
  name: 'CM รายรับอื่น + โอนเงินระหว่างบัญชี', module: 'CM',
  desc: 'CRC มี VAT รับเงินโอน Post/GL/ยกเลิก, กันยอดช่องทางรับไม่ตรง, CBT ส่งอนุมัติ-อนุมัติ-Post',
  async run(t) {
    const S = await L.setup(t);
    const doc = async (sys) => (await t.q(`SELECT d.id, d.doc_code, s.revenue_account_id, s.vat_output_account_id, s.gl_doc_id
        FROM sa_module_document d LEFT JOIN cm_transaction_gl_setup s ON s.doc_code=d.doc_code
       WHERE d.sys_module='81' AND d.sys_doc_type=$1 AND d.is_active ORDER BY d.id LIMIT 1`, [sys]))[0];
    const crc = await doc('10'), cbt = await doc('50');
    const menu = (await t.q(`SELECT id FROM sa_menu WHERE target_path='CmTransactionScreen' ORDER BY id LIMIT 1`))[0];
    const banks = await t.q(`SELECT id, account_code, gl_account_id FROM cm_bank_account
       WHERE is_active AND cm_type='BANK' AND gl_account_id IS NOT NULL AND COALESCE(currency_code,'THB')='THB' ORDER BY id LIMIT 2`);
    const hdr = (d, extra = {}) => ({ doc_id: d.id, doc_no: 'AUTO', doc_date: L.DATE, currency_id: S.cur.id, currency_code: 'THB', exchange_rate: 1,
      party_source: null, party_id: null, price_includes_vat: false, description: '[SYSTEST] CM', created_by: 'sys01', branch_id: S.branchId, ...extra });
    const crcBody = (action, payAmt = 1070) => ({ action,
      header: hdr(crc, { counterparty_name: 'ลูกค้าทั่วไป (ทดสอบ)', total_amount_fc: 1070, total_amount_lc: 1070 }),
      details: [{ line_no: 1, description: 'รายได้อื่น (ทดสอบ)', expense_account_id: crc.revenue_account_id, amount_fc: 1000, amount_lc: 1000,
        entered_amount_fc: 1000, vat_type: 'VAT07', vat_rate: 7 }],
      applies: [], whts: [],
      payments: [{ ...L.payRow(S.transfer, payAmt), checkbook_id: null }] });
    const cmRow = async (id) => (await t.q(`SELECT id, doc_no, status, gl_entry_id, total_amount_lc::float total,
        vat_amount_lc::float vat FROM cm_transaction WHERE id=$1`, [id]))[0];
    let id, gl;

    await t.step('รายรับอื่น (CRC) ยอดช่องทางรับ 500 ไม่เท่ายอดเอกสาร 1,070 ต้องถูกปฏิเสธ', async () => {
      const r = await t.api.post('/api/cm/cm_transaction', crcBody('Post', 500));
      t.expect(r.status >= 400, `HTTP ${r.status}`);
      return `HTTP ${r.status}`;
    }, { critical: false });

    await t.step('รายรับอื่น (CRC) 1,000 + VAT 70 รับโอน -> Post', async () => {
      t.expect(crc && crc.gl_doc_id, 'ไม่พบการตั้งค่าบัญชี CRC');
      const r = t.ok(await t.api.post('/api/cm/cm_transaction', crcBody('Post')), 'create CRC');
      id = r.id || (r.header && r.header.id);
      const row = await cmRow(id);
      t.expect(row.status === 'Posted' && L.near(row.total, 1070) && L.near(row.vat, 70), JSON.stringify(row));
      gl = row.gl_entry_id;
      return row.doc_no;
    });

    await t.step('GL CRC: Dr ธนาคาร 1,070 / Cr รายได้ 1,000 / Cr ภาษีขาย 70', async () => {
      const g = await L.glOf(t, gl, 'GL CRC');
      t.expect(L.near(g.acc(S.transfer.gl_account_id).dr, 1070), `Dr ธนาคาร ${g.acc(S.transfer.gl_account_id).dr}`);
      t.expect(L.near(g.acc(crc.revenue_account_id).cr, 1000), `Cr รายได้ ${g.acc(crc.revenue_account_id).cr}`);
      t.expect(L.near(g.acc(crc.vat_output_account_id).cr, 70), `Cr ภาษีขาย ${g.acc(crc.vat_output_account_id).cr}`);
      return g.h.doc_no;
    }, { critical: false });

    await t.step('CRC สร้าง cm_receipt 1,070 และภาษีขาย 70', async () => {
      const cr = await t.q(`SELECT amount_lc::float a, status, source_type FROM cm_receipt WHERE cm_transaction_id=$1`, [id]);
      t.expect(cr.length === 1 && L.near(cr[0].a, 1070), `cm_receipt ${JSON.stringify(cr)}`);
      const vt = await t.q(`SELECT vat_amount_lc::float v FROM vt_transaction WHERE module_code='CM' AND source_header_id=$1 AND NOT is_voided`, [id]);
      t.expect(vt.length >= 1 && L.near(vt.reduce((s, x) => s + x.v, 0), 70), `vt_transaction ${JSON.stringify(vt)}`);
      return `${cr[0].status} ${cr[0].source_type}`;
    }, { critical: false });

    await t.step('ยกเลิก CRC -> Void + GL กลับรายการ + cm_receipt Voided', async () => {
      const r0 = await t.api.put(`/api/cm/cm_transaction/${id}/void`, {});
      t.expect(r0.status === 400, `ไม่ใส่เหตุผลควรได้ 400 ได้ ${r0.status}`);
      t.ok(await t.api.put(`/api/cm/cm_transaction/${id}/void`, { void_reason: '[SYSTEST] ยกเลิก' }), 'void');
      const row = (await t.q(`SELECT status, void_gl_entry_id FROM cm_transaction WHERE id=$1`, [id]).catch(async () =>
        t.q(`SELECT status, NULL::int void_gl_entry_id FROM cm_transaction WHERE id=$1`, [id])))[0];
      t.expect(row.status === 'Void', `สถานะ ${row.status}`);
      const rev = await t.q(`SELECT h.id FROM gl_entry_header h WHERE h.id <> $1 AND h.ref_doc_no = (SELECT doc_no FROM cm_transaction WHERE id=$2)
                               AND h.created_at > now() - interval '1 hour' ORDER BY h.id DESC LIMIT 1`, [gl, id]);
      const revId = row.void_gl_entry_id || (rev[0] && rev[0].id);
      const o = await L.glOf(t, gl, 'GL เดิม'), v = await L.glOf(t, revId, 'GL กลับรายการ');
      for (const a of new Set(o.lines.map(l => l.account_id))) t.expect(L.near(o.acc(a).dr, v.acc(a).cr), `บัญชี ${a} กลับรายการไม่ครบ`);
      const cr = await t.q(`SELECT status FROM cm_receipt WHERE cm_transaction_id=$1`, [id]);
      t.expect(cr.every(c => c.status === 'Voided'), `cm_receipt ${JSON.stringify(cr)}`);
      return v.h.doc_no;
    }, { critical: false });

    // ---- โอนเงินระหว่างบัญชี ----
    let tid;
    const cbtBody = (action) => ({ action, header: hdr(cbt, { from_bank_account_id: banks[0].id, to_bank_account_id: banks[1].id,
      total_amount_fc: 25000, total_amount_lc: 25000, description: '[SYSTEST] โอนระหว่างบัญชี' }), details: [], applies: [], payments: [], whts: [] });

    await t.step('โอนเงินระหว่างบัญชี (CBT) Post ทันทีต้องถูกกัน (ต้องอนุมัติก่อน)', async () => {
      t.expect(banks.length === 2, 'ต้องมีบัญชีธนาคาร 2 บัญชี');
      const r = await t.api.post('/api/cm/cm_transaction', cbtBody('Post'));
      t.expect(r.status >= 400, `HTTP ${r.status}`);
      return `HTTP ${r.status} ${(r.body && r.body.message || '').slice(0, 60)}`;
    }, { critical: false, independent: true });

    await t.step('บันทึกร่าง CBT 25,000 แล้วส่งอนุมัติ', async () => {
      const r = t.ok(await t.api.post('/api/cm/cm_transaction', cbtBody('Draft')), 'draft CBT');
      tid = r.id || (r.header && r.header.id);
      t.ok(await t.api.put(`/api/cm/cm_transaction/${tid}/submit`, { menu_id: menu && menu.id }), 'submit');
      const row = await cmRow(tid);
      t.expect(['Submitted', 'Approved'].includes(row.status), `สถานะ ${row.status}`);
      return `${row.doc_no} -> ${row.status}`;
    }, { independent: true });

    await t.step('Post ก่อนอนุมัติต้องถูกกัน / อนุมัติ', async () => {
      let row = await cmRow(tid);
      if (row.status === 'Submitted') {
        const p = await t.api.put(`/api/cm/cm_transaction/${tid}/post`, {});
        t.expect(p.status === 400, `Post ตอน Submitted ได้ HTTP ${p.status}`);
        t.ok(await t.api.put(`/api/cm/cm_transaction/${tid}/approve`, { remarks: 'systest' }), 'approve');
      }
      row = await cmRow(tid);
      t.expect(row.status === 'Approved', `สถานะ ${row.status}`);
    });

    await t.step('Post CBT -> GL Dr บัญชีปลายทาง / Cr บัญชีต้นทาง 25,000 + รายการธนาคารสองฝั่ง', async () => {
      t.ok(await t.api.put(`/api/cm/cm_transaction/${tid}/post`, {}), 'post');
      const row = await cmRow(tid);
      t.expect(row.status === 'Posted', `สถานะ ${row.status}`);
      const g = await L.glOf(t, row.gl_entry_id, 'GL CBT');
      t.expect(L.near(g.acc(banks[1].gl_account_id).dr, 25000), `Dr ปลายทาง ${g.acc(banks[1].gl_account_id).dr}`);
      t.expect(L.near(g.acc(banks[0].gl_account_id).cr, 25000), `Cr ต้นทาง ${g.acc(banks[0].gl_account_id).cr}`);
      const rc = await t.q(`SELECT bank_account_id, amount_lc::float a FROM cm_receipt WHERE cm_transaction_id=$1`, [tid]);
      const py = await t.q(`SELECT bank_account_id, amount_lc::float a FROM cm_payment WHERE cm_transaction_id=$1`, [tid]);
      t.expect(rc.length === 1 && Number(rc[0].bank_account_id) === banks[1].id && L.near(rc[0].a, 25000), `cm_receipt ${JSON.stringify(rc)}`);
      t.expect(py.length === 1 && Number(py[0].bank_account_id) === banks[0].id && L.near(py[0].a, 25000), `cm_payment ${JSON.stringify(py)}`);
      return `${banks[0].account_code} -> ${banks[1].account_code}`;
    }, { critical: false });
  },
};
