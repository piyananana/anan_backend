// VT: รายงานภาษีขาย / ภาษีซื้อ / สรุป ภ.พ.30 ของเดือน 2026-12 — เรียกได้ และยอดตรงกับภาษีของเอกสาร AR/AP/CM ที่โพสต์ในเดือนนั้น
// (เทียบกับ SQL ตรงจากหัวเอกสาร โดยใช้เครื่องหมายตามความหมายของประเภทเอกสาร: ลดหนี้ / คืนเงินมัดจำ = ลดภาษี) — ROLLBACK ตอนจบ
const FROM = '2026-12-01', TO = '2026-12-31';
const near = (a, b, tol = 0.011) => Math.abs(Number(a) - Number(b)) <= tol;
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// ประเภทเอกสาร (sys_doc_type) ที่ลดยอดภาษี: AR 50/55 ลดหนี้, 65 คืนเงินมัดจำ | AP 30 ลดหนี้, 55 ลดหนี้ใบแจ้งหนี้, 65 รับคืนเงินมัดจำ
const NEG = { AR: ['50', '55', '65'], AP: ['30', '55', '65'], CM: [] };
// ภาษีจากหัวเอกสารที่โพสต์ในเดือน (ไม่รวมบรรทัดภาษีขายรอตัด — ลงรายงานตอนรับชำระ)
const sourceSql = (m, table, detail) => `
  SELECT '${m}' AS m, t.id, t.doc_no, s.sys_doc_type sdt,
         (t.vat_amount_lc - COALESCE((SELECT SUM(d.vat_amount_lc) FROM ${detail} d WHERE d.header_id=t.id AND ${m === 'AR' ? 'd.is_deferred_vat' : 'false'}),0))::float v
    FROM ${table} t JOIN sa_module_document s ON s.id=t.doc_id
   WHERE t.status='Posted' AND t.doc_date BETWEEN $1::date AND $2::date AND COALESCE(t.vat_amount_lc,0) <> 0`;

module.exports = {
  name: 'รายงานภาษีมูลค่าเพิ่ม ธ.ค. 2026', module: 'VT',
  desc: 'OUTPUT/INPUT/SUMMARY ตอบ 200, ยอดรวมตรงกับ vt_transaction และภาษีของเอกสารที่โพสต์, ภ.พ.30 คำนวณสอดคล้อง, ยกเลิกในเดือนหลุดจากรายงาน',
  async run(t) {
    const rep = {};
    await t.step('เรียกรายงาน สาขา / ภาษีขาย / ภาษีซื้อ / สรุป ภ.พ.30 ได้ (HTTP 200)', async () => {
      const out = [];
      t.ok(await t.api.get('/api/vt/vat_report/branches'), 'branches');
      for (const k of ['OUTPUT', 'INPUT', 'SUMMARY']) {
        const r = await t.api.get(`/api/vt/vat_report?kind=${k}&date_from=${FROM}&date_to=${TO}`);
        t.expect(r.status === 200, `${k} -> ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`);
        rep[k] = r.body; out.push(`${k} ${r.ms}ms`);
      }
      const bad = await t.api.get(`/api/vt/vat_report?date_from=${FROM}&date_to=${TO}`);
      t.expect(bad.status === 400, `ไม่ระบุ kind ควรได้ 400 ได้ ${bad.status}`);
      return out.join(', ') + ` | ภาษีขาย ${rep.OUTPUT.totals.all.vat} (${rep.OUTPUT.rows.length} แถว) ภาษีซื้อ ${rep.INPUT.totals.all.vat} (${rep.INPUT.rows.length} แถว)`;
    });

    await t.step('ยอดรวมรายงานตรงกับ vt_transaction (ไม่รวมรายการที่ยกเลิก) และผลรวมแถว = ยอดรวม', async () => {
      const q = async (side, mod) => (await t.q(`SELECT COALESCE(SUM(vat_amount_lc),0)::float v, COALESCE(SUM(base_amount_lc),0)::float b FROM vt_transaction
        WHERE NOT is_voided AND doc_date BETWEEN $1::date AND $2::date AND (vat_type=$3 OR (vat_type='VAT_DEFERRED' AND module_code=$4))`, [FROM, TO, side, mod]))[0];
      const o = await q('OUTPUT_VAT', 'AR'), i = await q('INPUT_VAT', 'AP');
      for (const [k, s] of [['OUTPUT', o], ['INPUT', i]]) {
        const tot = rep[k].totals.all;
        t.expect(near(tot.vat, s.v, 0.02) && near(tot.base, s.b, 0.02), `${k}: รายงาน ${tot.vat}/${tot.base} vs vt_transaction ${r2(s.v)}/${r2(s.b)}`);
        const rs = rep[k].rows.reduce((a, r) => a + r.vat_amount, 0);
        t.expect(near(rs, tot.vat, 0.02), `${k}: ผลรวมแถว ${r2(rs)} != ยอดรวม ${tot.vat}`);
        t.expect(near(tot.vat, rep[k].totals.std.vat + rep[k].totals.zero.vat + rep[k].totals.exempt.vat, 0.02), `${k}: STD+ZERO+EXEMPT ไม่เท่ายอดรวม`);
      }
      return `ภาษีขาย ${r2(o.v)} ภาษีซื้อ ${r2(i.v)}`;
    }, { critical: false });

    const reconcile = async (side) => {
      const mods = side === 'OUTPUT' ? [['AR', 'ar_transaction', 'ar_transaction_detail']] : [['AP', 'ap_transaction', 'ap_transaction_detail'], ['CM', 'cm_transaction', 'cm_transaction_detail']];
      let docs = [];
      for (const [m, tb, dt] of mods) docs = docs.concat(await t.q(sourceSql(m, tb, dt), [FROM, TO]));
      // CM: เฉพาะเอกสารที่มีบรรทัดภาษีซื้อ (ภาษีขายของ CM ไม่มีในข้อมูลนี้)
      const expected = r2(docs.reduce((s, d) => s + (NEG[d.m].includes(d.sdt) ? -1 : 1) * d.v, 0));
      const got = rep[side].totals.all.vat;
      // แถวรายงานต่อเอกสาร เทียบเครื่องหมายที่คาด — แสดงเอกสารที่ไม่ตรง
      const byDoc = new Map();
      for (const r of rep[side].rows) { const k = `${r.module_code}|${r.source_header_id}`; byDoc.set(k, r2((byDoc.get(k) || 0) + r.vat_amount)); }
      const diffs = docs.map(d => ({ d, exp: r2((NEG[d.m].includes(d.sdt) ? -1 : 1) * d.v), got: byDoc.get(`${d.m}|${d.id}`) || 0 }))
        .filter(x => !near(x.exp, x.got, 0.02)).map(x => `${x.d.m} ${x.d.doc_no} (sys_doc_type ${x.d.sdt}) รายงาน ${x.got} คาด ${x.exp}`);
      return { expected, got, diffs, n: docs.length };
    };

    await t.step('ภาษีขายในรายงานตรงกับภาษีของเอกสาร AR ที่โพสต์ในเดือน (ลดหนี้/คืนมัดจำเป็นยอดลบ)', async () => {
      const r = await reconcile('OUTPUT');
      t.expect(near(r.got, r.expected, 0.02) && !r.diffs.length, `รายงาน ${r.got} vs เอกสาร ${r.expected}; ไม่ตรง: ${r.diffs.join('; ')}`);
      return `${r.n} เอกสาร ยอด ${r.expected}`;
    }, { critical: false, independent: true });

    await t.step('ภาษีซื้อในรายงานตรงกับภาษีของเอกสาร AP/CM ที่โพสต์ในเดือน (ลดหนี้/รับคืนมัดจำเป็นยอดลบ)', async () => {
      const r = await reconcile('INPUT');
      t.expect(near(r.got, r.expected, 0.02) && !r.diffs.length, `รายงาน ${r.got} vs เอกสาร ${r.expected}; ไม่ตรง: ${r.diffs.join('; ')}`);
      return `${r.n} เอกสาร ยอด ${r.expected}`;
    }, { critical: false, independent: true });

    await t.step('สรุป ภ.พ.30: ช่องตรงกับรายงานภาษีขาย/ซื้อ และคำนวณภาษีชำระ/ชำระเกินถูกต้อง', async () => {
      const p = rep.SUMMARY.pp30, o = rep.OUTPUT.totals, i = rep.INPUT.totals;
      t.expect(near(p.b5_output_vat, o.all.vat) && near(p.b7_input_vat, i.all.vat), `b5 ${p.b5_output_vat} vs ${o.all.vat}, b7 ${p.b7_input_vat} vs ${i.all.vat}`);
      t.expect(near(p.b1_sales, o.all.base) && near(p.b4_taxable, o.std.base) && near(p.b2_zero, o.zero.base) && near(p.b3_exempt, o.exempt.base), 'ช่องยอดขาย b1-b4 ไม่ตรงรายงานภาษีขาย');
      t.expect(near(p.b1_sales, p.b2_zero + p.b3_exempt + p.b4_taxable, 0.02), `b1 ${p.b1_sales} != b2+b3+b4`);
      t.expect(near(p.b6_purchase, i.all.base), `b6 ${p.b6_purchase} vs ${i.all.base}`);
      const net = r2(p.b5_output_vat - p.b7_input_vat);
      t.expect(near(p.b8_payable, Math.max(0, net)) && near(p.b9_overpaid, Math.max(0, -net)), `b8 ${p.b8_payable} b9 ${p.b9_overpaid} net ${net}`);
      t.expect(rep.SUMMARY.due_date === '2027-01-15', `กำหนดยื่น ${rep.SUMMARY.due_date}`);
      const cf = t.ok(await t.api.get(`/api/vt/vat_report?kind=SUMMARY&date_from=${FROM}&date_to=${TO}&carry_forward=100`), 'carry').pp30;
      t.expect(near(cf.b11_net_payable, Math.max(0, net - 100)) && near(cf.b12_net_overpaid, Math.max(0, 100 - net)), `ยกมา 100: b11 ${cf.b11_net_payable} b12 ${cf.b12_net_overpaid}`);
      return `ขาย ${p.b5_output_vat} ซื้อ ${p.b7_input_vat} ชำระ ${p.b8_payable} ชำระเกิน ${p.b9_overpaid}`;
    }, { critical: false, independent: true });

    await t.step('สรุป ภ.พ.30: ยอดภาษีตามรายงานตรงกับยอดเคลื่อนไหวบัญชีภาษีขาย/ซื้อใน GL', async () => {
      const g = rep.SUMMARY.gl || {};
      const acc = g.accounts || [];
      t.expect(acc.length === 2, `ไม่มีข้อมูลเทียบ GL ${JSON.stringify(g).slice(0, 120)}`);
      const bad = acc.filter(a => !near(a.diff, 0, 0.02));
      const un = (g.unmatched || []).slice(0, 5).map(u => `${u.doc_no}/${u.account_code} ${u.amount}`).join(', ');
      t.expect(!bad.length, bad.map(a => `${a.side}: รายงาน ${a.report} GL ${a.gl} ต่าง ${a.diff}`).join('; ') + (un ? ` | รายการบัญชีภาษีที่ไม่มีข้อมูลภาษี: ${un}` : ''));
      return acc.map(a => `${a.side} ${a.report}=${a.gl}`).join(', ');
    }, { critical: false, independent: true });

    await t.step('ยกเลิกใบแจ้งหนี้ AR ในเดือนเดียวกัน: รายการภาษีถูกทำเครื่องหมายยกเลิก ภาษีขายลดตามยอดใบนั้น', async () => {
      const cands = await t.q(`SELECT t.id, t.doc_no, t.vat_amount_lc::float v FROM ar_transaction t JOIN sa_module_document s ON s.id=t.doc_id
        WHERE s.sys_doc_type='10' AND t.status='Posted' AND t.doc_date BETWEEN $1::date AND $2::date AND t.vat_amount_lc > 0
          AND EXISTS (SELECT 1 FROM vt_transaction v WHERE v.module_code='AR' AND v.source_header_id=t.id AND NOT v.is_voided) ORDER BY t.id DESC LIMIT 8`, [FROM, TO]);
      let done = null; const tried = [];
      for (const c of cands) {
        const r = await t.api.put(`/api/ar/ar_transaction/${c.id}/void`, { reason: '[SYSTEST] void', void_reason: '[SYSTEST] void' });
        if (r.status === 200) { done = c; break; }
        tried.push(`${c.doc_no}:${r.status} ${String(r.body && (r.body.message || r.body.error)).slice(0, 50)}`);
      }
      t.expect(done, `ยกเลิกใบแจ้งหนี้ไม่ได้เลย: ${tried.join('; ')}`);
      const vt = (await t.q(`SELECT bool_and(is_voided) all_voided, COALESCE(SUM(vat_amount_lc),0)::float v FROM vt_transaction WHERE module_code='AR' AND source_header_id=$1 AND vat_type='OUTPUT_VAT' AND doc_date BETWEEN $2::date AND $3::date`, [done.id, FROM, TO]))[0];
      const after = t.ok(await t.api.get(`/api/vt/vat_report?kind=OUTPUT&date_from=${FROM}&date_to=${TO}`), 'OUTPUT after').totals.all.vat;
      t.expect(near(after, rep.OUTPUT.totals.all.vat - done.v, 0.02), `ภาษีขายหลังยกเลิก ${after} (คาด ${r2(rep.OUTPUT.totals.all.vat - done.v)}) vt=${JSON.stringify(vt)}`);
      return `${done.doc_no} ภาษี ${done.v}: ${rep.OUTPUT.totals.all.vat} -> ${after}`;
    }, { critical: false, independent: true });

    await t.step('ถอยแล้วโพสต์ใบคืน / รับคืนเงินมัดจำ (65) ที่มีภาษี: รายการภาษีเป็นยอดลบ (กลับรายการภาษีของใบมัดจำ)', async () => {
      const docs = await t.q(`SELECT 'ar' m, t.id, t.doc_no, t.vat_amount_lc::float v FROM ar_transaction t JOIN sa_module_document s ON s.id=t.doc_id
          WHERE s.sys_doc_type='65' AND t.status='Posted' AND t.vat_amount_lc > 0
        UNION ALL SELECT 'ap', t.id, t.doc_no, t.vat_amount_lc::float FROM ap_transaction t JOIN sa_module_document s ON s.id=t.doc_id
          WHERE s.sys_doc_type='65' AND t.status='Posted' AND t.vat_amount_lc > 0 ORDER BY 1, 2 LIMIT 4`);
      if (!docs.length) return 'ไม่มีใบ 65 ที่มีภาษีให้ทดสอบ';
      const out = [];
      for (const d of docs) {
        const url = `/api/${d.m}/${d.m}_transaction/${d.id}`;
        t.ok(await t.api.put(`${url}/reverse`, { reason: '[SYSTEST] H1' }), `ถอย ${d.doc_no}`);
        if (d.m === 'ap') t.ok(await t.api.put(`${url}/post`, {}), `โพสต์ ${d.doc_no}`);
        else {
          const g = t.ok(await t.api.get(url), `เปิด ${d.doc_no}`);
          t.ok(await t.api.put(url, { header: g.header, details: g.details, applies: g.applies, payments: g.payments, whts: g.whts || [], action: 'Post' }), `โพสต์ ${d.doc_no}`);
        }
        const vt = (await t.q(`SELECT COALESCE(SUM(vat_amount_lc),0)::float v FROM vt_transaction WHERE module_code=$1 AND source_header_id=$2 AND NOT is_voided`, [d.m.toUpperCase(), d.id]))[0].v;
        t.expect(near(vt, -d.v, 0.02), `${d.doc_no}: ภาษีในรายงาน ${vt} คาด ${-d.v}`);
        out.push(`${d.doc_no} ${vt}`);
      }
      return out.join(', ');
    }, { critical: false, independent: true });
  },
};
