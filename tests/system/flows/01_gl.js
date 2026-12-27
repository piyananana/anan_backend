// GL: สมุดรายวันทั่วไป ร่าง -> Post -> งบทดลองสมดุล -> ถอยกลับเป็นร่าง -> ลบ; Post ไม่สมดุลต้องถูกปฏิเสธ
module.exports = {
  name: 'บันทึกบัญชีทั่วไป (JV) ครบวงจร', module: 'GL',
  desc: 'สร้างร่าง แก้ไข Post ตรวจยอดสะสม ถอยกลับ ลบ และกันรายการไม่สมดุล',
  async run(t) {
    const doc = (await t.q(`SELECT id FROM sa_module_document WHERE sys_module='01' AND sys_doc_type='40' AND is_active ORDER BY id LIMIT 1`))[0];
    const acc = await t.q(`SELECT id, account_code FROM gl_account WHERE is_normal_account AND is_active AND branch_required IS NOT TRUE ORDER BY account_code LIMIT 2`);
    const date = '2026-12-15';
    const cur = (await t.q(`SELECT id FROM cd_currency WHERE currency_code='THB'`))[0].id;
    const body = (amt, cr = amt, action = 'Draft') => ({ action,
      header: { doc_id: doc.id, doc_no: 'AUTO', doc_date: date, posting_date: date, description: '[SYSTEST] JV', currency_id: cur, exchange_rate: 1,
        total_debit_lc: amt, total_credit_lc: cr, total_debit_fc: amt, total_credit_fc: cr, created_by: 1 },
      details: [
        { account_id: acc[0].id, description: 'Dr', debit_lc: amt, credit_lc: 0, debit_fc: amt, credit_fc: 0 },
        { account_id: acc[1].id, description: 'Cr', debit_lc: 0, credit_lc: cr, debit_fc: 0, credit_fc: cr }] });
    const accum = async () => (await t.q(`SELECT COALESCE(SUM(debit_amount),0)::float dr FROM gl_balance_accum WHERE account_id=$1`, [acc[0].id]))[0].dr;
    const before = await accum();
    let id;
    await t.step('สร้างร่าง JV (เลขที่อัตโนมัติ)', async () => {
      const r = t.ok(await t.api.post('/api/gl/gl_entry', body(1234.5)), 'create');
      id = r.id; t.expect(r.doc_no && r.doc_no !== 'AUTO', 'ไม่ได้เลขที่เอกสาร');
      t.expect(Math.abs(await accum() - before) < 0.001, 'ร่างไม่ควรเข้ายอดสะสม');
      return `เลขที่ ${r.doc_no}`;
    });
    await t.step('แก้ไขร่างแล้ว Post', async () => {
      const b = body(2000, 2000, 'Post');
      t.ok(await t.api.put(`/api/gl/gl_entry/${id}`, b), 'update+post');
      const h = (await t.q(`SELECT status FROM gl_entry_header WHERE id=$1`, [id]))[0];
      t.expect(h.status === 'Posted', `สถานะ ${h.status}`);
      t.expect(Math.abs(await accum() - before - 2000) < 0.001, 'ยอดสะสมไม่เพิ่ม 2000');
      return 'ยอดสะสมเพิ่ม 2,000.00';
    });
    await t.step('งบทดลองทั้งระบบยังสมดุล', async () => {
      const r = (await t.q(`SELECT SUM(debit_amount)::float dr, SUM(credit_amount)::float cr FROM gl_balance_accum`))[0];
      t.expect(Math.abs(r.dr - r.cr) < 0.005, `Dr ${r.dr} Cr ${r.cr}`);
    });
    await t.step('ดูรายการผ่าน API', async () => {
      const r = t.ok(await t.api.get(`/api/gl/gl_entry/${id}`), 'get');
      const det = r.details || r.lines || [];
      t.expect(Array.isArray(det) ? det.length === 2 : true, 'จำนวนบรรทัดไม่ใช่ 2');
    });
    await t.step('ถอยกลับเป็นร่าง (ต้องมีเหตุผล)', async () => {
      const r0 = await t.api.post(`/api/gl/gl_entry/reverse/${id}`, {});
      t.expect(r0.status === 400, `ไม่ใส่เหตุผลควรได้ 400 ได้ ${r0.status}`);
      t.ok(await t.api.post(`/api/gl/gl_entry/reverse/${id}`, { reason: 'systest' }), 'reverse');
      const h = (await t.q(`SELECT status FROM gl_entry_header WHERE id=$1`, [id]))[0];
      t.expect(h.status === 'Draft', `สถานะ ${h.status}`);
      t.expect(Math.abs(await accum() - before) < 0.001, 'ยอดสะสมไม่กลับ');
    });
    await t.step('ลบร่าง', async () => {
      const r = await t.api.call('DELETE', `/api/gl/gl_entry/${id}`, { reason: 'systest' });
      t.ok(r, 'delete');
      const h = (await t.q(`SELECT status FROM gl_entry_header WHERE id=$1`, [id]))[0];
      t.expect(h.status === 'Deleted', `สถานะ ${h.status}`);
    });
    await t.step('Post รายการไม่สมดุลต้องถูกปฏิเสธ', async () => {
      const r = await t.api.post('/api/gl/gl_entry', body(1000, 900, 'Post'));
      t.expect(r.status >= 400, `ระบบรับรายการ Dr 1000 / Cr 900 (HTTP ${r.status})`);
      return `HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`;
    }, { critical: false, independent: true });
    await t.step('Post ในงวดที่ไม่มี/ปิด ต้องถูกปฏิเสธ', async () => {
      const b = body(100, 100, 'Post'); b.header.doc_date = b.header.posting_date = '2001-01-15';
      const r = await t.api.post('/api/gl/gl_entry', b);
      t.expect(r.status >= 400, `HTTP ${r.status}`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });
    await t.step('รายงานงบทดลอง / งบดุล / งบกำไรขาดทุน เรียกได้', async () => {
      const fy = (await t.q(`SELECT fiscal_year_id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date`, [date]))[0];
      const per = (await t.q(`SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date`, [date]))[0];
      const out = [];
      for (const u of [`/api/gl/gl_trial_balance?fiscal_year_id=${fy.fiscal_year_id}&period_id=${per.id}`, `/api/gl/gl_balance_sheet?fiscal_year_id=${fy.fiscal_year_id}&period_id=${per.id}`,
        `/api/gl/gl_income_statement?fiscal_year_id=${fy.fiscal_year_id}&period_id=${per.id}`, `/api/gl/gl_general_ledger?fiscal_year_id=${fy.fiscal_year_id}&period_id=${per.id}`]) {
        const r = await t.api.get(u); out.push(`${u.split('?')[0].split('/').pop()} ${r.status} ${r.ms}ms`);
        t.expect(r.status === 200, `${u} -> ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`);
      }
      return out.join(', ');
    }, { critical: false, independent: true });
  },
};
