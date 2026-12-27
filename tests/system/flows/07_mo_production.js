// MO: ใบสั่งผลิตจากสูตรการผลิต (BOM) -> ส่งอนุมัติ/ปล่อย -> เบิกวัตถุดิบ ('90') -> รับสินค้าสำเร็จรูป ('95')
// ต้นทุนรับ = วัตถุดิบที่เบิกจริง + โสหุ้ย % ปันตามแผน, WIP สุทธิเป็นศูนย์เมื่อรับครบ, GL สมดุล, เบิกเกินแผนต้องมีเหตุผล — ROLLBACK ตอนจบ
const D = '2026-12-15';
const near = (a, b, tol = 0.011) => Math.abs(Number(a) - Number(b)) <= tol;

module.exports = {
  name: 'ใบสั่งผลิต: เบิก -> รับ -> ต้นทุน -> ปิด', module: 'MO',
  desc: 'สร้างจาก BOM, ปล่อย, เบิกวัตถุดิบ (ลดสต็อก Dr WIP), เบิกเกินแผนต้องมีเหตุผล, รับสินค้า (ต้นทุน = วัตถุดิบ + โสหุ้ย), WIP เป็นศูนย์, ปิดใบ',
  async run(t) {
    const bal = async (item, wh) => (await t.q(`SELECT COALESCE(SUM(qty_on_hand),0)::float q, COALESCE(SUM(total_value),0)::float v, MAX(avg_unit_cost)::float a
        FROM im_stock_balance WHERE item_id=$1 AND warehouse_id=$2`, [item, wh]))[0];
    const glRows = async (glId) => t.q(`SELECT account_id, debit_lc::float dr, credit_lc::float cr FROM gl_entry_detail WHERE header_id=$1`, [glId]);
    const sum = (rows) => rows.reduce((s, r) => ({ dr: s.dr + r.dr, cr: s.cr + r.cr }), { dr: 0, cr: 0 });
    const moRow = async (id) => (await t.q(`SELECT * FROM mo_header WHERE id=$1`, [id]))[0];

    let bom, comps, WH, BR, ORDER, MOdoc, MOI, MOR, moSetup, menuId;
    await t.step('เตรียมข้อมูล: BOM ต้นทุนจริง + โสหุ้ย % ที่วัตถุดิบมีพอในคลัง', async () => {
      MOdoc = (await t.q(`SELECT d.id, d.doc_code FROM sa_module_document d JOIN mo_gl_account_setup s ON s.doc_code=d.doc_code WHERE d.sys_module='61' AND d.is_active ORDER BY d.id LIMIT 1`))[0];
      MOI = (await t.q(`SELECT id, doc_code FROM sa_module_document WHERE sys_module='31' AND sys_doc_type='90' AND is_active AND is_doc_type ORDER BY sort_order, id LIMIT 1`))[0];
      MOR = (await t.q(`SELECT id, doc_code FROM sa_module_document WHERE sys_module='31' AND sys_doc_type='95' AND is_active AND is_doc_type ORDER BY sort_order, id LIMIT 1`))[0];
      t.expect(MOdoc && MOI && MOR, 'ไม่พบประเภทเอกสารใบสั่งผลิต (ที่ตั้งค่าบัญชีแล้ว) / MOI / MOR');
      moSetup = (await t.q(`SELECT * FROM mo_gl_account_setup WHERE doc_code=$1`, [MOdoc.doc_code]))[0];
      menuId = (await t.q(`SELECT id FROM sa_menu WHERE target_path='MoHeaderScreen' AND is_active ORDER BY id LIMIT 1`))[0]?.id;
      const boms = await t.q(`SELECT b.*, i.item_code, i.costing_method item_cm FROM mo_bom_header b JOIN im_item i ON i.id=b.parent_item_id
        WHERE b.is_active AND b.costing_method='ACTUAL' AND b.issue_method='EXPLICIT' AND b.costing_mode='OVERHEAD_PERCENT' AND i.costing_method IN ('AVG','FIFO')
        ORDER BY b.overhead_percent DESC, b.id`);
      for (const b of boms) {
        const c = await t.q(`SELECT d.*, i.item_code, i.base_uom_id, i.costing_method, COALESCE(i.is_lot_tracked,false) lot, COALESCE(i.is_serial_tracked,false) ser,
            w.wh, w.q FROM mo_bom_detail d JOIN im_item i ON i.id=d.component_item_id
            LEFT JOIN LATERAL (SELECT warehouse_id wh, SUM(qty_on_hand)::float q FROM im_stock_balance s WHERE s.item_id=d.component_item_id GROUP BY 1 ORDER BY 2 DESC LIMIT 1) w ON true
           WHERE d.bom_header_id=$1 ORDER BY d.line_no`, [b.id]);
        if (!c.length || c.some(x => x.ser || !x.q) || new Set(c.map(x => x.wh)).size !== 1) continue;
        const per = (x) => Number(x.quantity_per) / Number(b.bom_qty || 1) * (1 + Number(x.scrap_percent || 0) / 100);
        const maxQty = Math.floor(Math.min(...c.map(x => x.q / per(x))));
        if (maxQty < 1) continue;
        bom = b; comps = c; WH = c[0].wh; ORDER = Math.min(2, maxQty);
        comps.forEach(x => { x.planned = Math.round(per(x) * ORDER * 1e6) / 1e6; });
        break;
      }
      t.expect(bom, 'ไม่พบ BOM ที่วัตถุดิบในคลังพอผลิตอย่างน้อย 1 หน่วย');
      BR = (await t.q(`SELECT branch_id FROM im_warehouse WHERE id=$1`, [WH]))[0].branch_id;
      await t.q(`UPDATE im_item SET accounting_mode='PERPETUAL' WHERE id = ANY($1::int[])`, [[bom.parent_item_id, ...comps.map(c => c.component_item_id)]]);
      return `BOM ${bom.id} ${bom.item_code} โสหุ้ย ${bom.overhead_percent}% สั่งผลิต ${ORDER}: ${comps.map(c => `${c.item_code} ${c.planned}`).join(', ')} คลัง ${WH} (WIP ${moSetup.wip_account_id})`;
    });

    let moId, mo;
    await t.step('สร้างใบสั่งผลิตจาก BOM แล้วส่งอนุมัติ/ปล่อย (Released)', async () => {
      const body = {
        header: { doc_id: MOdoc.id, doc_no: 'AUTO', doc_date: D, bom_header_id: bom.id, warehouse_id: WH, order_qty: ORDER, uom_id: bom.output_uom_id,
          issue_method: bom.issue_method, costing_method: bom.costing_method, costing_mode: bom.costing_mode, overhead_percent: Number(bom.overhead_percent),
          due_date: '2026-12-20', description: '[SYSTEST] MO', branch_id: BR },
        components: comps.map(c => ({ component_item_id: c.component_item_id, item_code: c.item_code, planned_qty: c.planned, uom_id: c.uom_id })),
        outputs: [{ output_item_id: bom.parent_item_id, item_code: bom.item_code, planned_qty: ORDER, uom_id: bom.output_uom_id, is_primary_output: true }],
        operations: [],
      };
      const r = t.ok(await t.api.post('/api/mo/mo_header', body), 'create MO');
      moId = r.id; t.expect(r.status === 'Draft', `สถานะ ${r.status}`);
      t.expect((r.components || []).length === comps.length && (r.outputs || []).length === 1, 'จำนวนบรรทัดไม่ตรง');
      const s = t.ok(await t.api.put(`/api/mo/mo_header/${moId}/submit`, { menu_id: menuId }), 'submit');
      if (s.status === 'Submitted') t.ok(await t.api.put(`/api/mo/mo_header/${moId}/approve`, { remarks: 'systest' }), 'approve');
      mo = await moRow(moId);
      t.expect(mo.status === 'Released', `สถานะหลังอนุมัติ ${mo.status}`);
      return `${r.doc_no} -> ${mo.status}`;
    });

    let issueValue = 0; const c0 = {};
    await t.step('เบิกวัตถุดิบตามแผน: สต็อกลดตามต้นทุน, Dr WIP / Cr สต็อก, ใบสั่งผลิต InProgress', async () => {
      for (const c of comps) c0[c.component_item_id] = await bal(c.component_item_id, WH);
      const det = await t.q(`SELECT id, component_item_id, planned_qty::float p FROM mo_component_detail WHERE header_id=$1 ORDER BY line_no`, [moId]);
      const r = t.ok(await t.api.post('/api/im/im_transaction/mo_issue', { mo_id: moId, doc_id: MOI.id, doc_date: D,
        lines: det.map(d => ({ ref_mo_component_detail_id: d.id, qty: d.p, source: null })) }), 'mo_issue');
      const lines = await t.q(`SELECT item_id, qty::float q, unit_cost::float c FROM im_transaction_detail WHERE header_id=$1`, [r.id]);
      issueValue = lines.reduce((s, l) => s + Math.abs(l.q) * l.c, 0);
      for (const c of comps) {
        const b = await bal(c.component_item_id, WH); const was = c0[c.component_item_id];
        t.expect(near(b.q, was.q - c.planned, 0.0001), `${c.item_code} คงเหลือ ${was.q} -> ${b.q} (คาดลด ${c.planned})`);
        const l = lines.filter(x => Number(x.item_id) === Number(c.component_item_id));
        t.expect(near(b.v, was.v - l.reduce((s, x) => s + Math.abs(x.q) * x.c, 0), 0.03), `${c.item_code} มูลค่า ${was.v} -> ${b.v}`);
      }
      const h = (await t.q(`SELECT gl_entry_id, status FROM im_transaction WHERE id=$1`, [r.id]))[0];
      t.expect(h.status === 'Posted' && h.gl_entry_id, `ใบเบิก ${h.status} gl ${h.gl_entry_id}`);
      const g = await glRows(h.gl_entry_id); const s = sum(g);
      t.expect(near(s.dr, s.cr, 0.005) && near(s.dr, issueValue, 0.03), `GL Dr ${s.dr} Cr ${s.cr} (คาด ${issueValue})`);
      t.expect(g.some(x => Number(x.account_id) === Number(moSetup.wip_account_id) && near(x.dr, issueValue, 0.03)), 'ไม่มี Dr WIP เท่ามูลค่าเบิก');
      mo = await moRow(moId);
      t.expect(mo.status === 'InProgress', `สถานะใบสั่งผลิต ${mo.status}`);
      t.expect(near(mo.wip_balance_lc, issueValue, 0.03), `wip_balance_lc ${mo.wip_balance_lc} (คาด ${issueValue})`);
      return `${r.doc_no}: มูลค่าเบิก ${issueValue.toFixed(2)} WIP ${Number(mo.wip_balance_lc).toFixed(2)}`;
    });

    await t.step('เบิกเกินแผนโดยไม่ระบุเหตุผลต้องถูกปฏิเสธ (OVER_PLAN), ระบุเหตุผลแล้วเบิกได้', async () => {
      const cand = [];
      for (const c of comps) { const b = await bal(c.component_item_id, WH); if (b.q >= 1) cand.push(c); }
      t.expect(cand.length, 'ไม่มีวัตถุดิบเหลือพอทดสอบเบิกเกินแผน');
      const c = cand[0];
      const det = (await t.q(`SELECT id FROM mo_component_detail WHERE header_id=$1 AND component_item_id=$2 LIMIT 1`, [moId, c.component_item_id]))[0];
      const r1 = await t.api.post('/api/im/im_transaction/mo_issue', { mo_id: moId, doc_id: MOI.id, doc_date: D, lines: [{ ref_mo_component_detail_id: det.id, qty: 1 }] });
      t.expect(r1.status === 400 && /เหตุผล/.test(String(r1.body && r1.body.message)), `ไม่มีเหตุผลควรได้ 400 OVER_PLAN ได้ ${r1.status} ${JSON.stringify(r1.body).slice(0, 160)}`);
      const r2 = t.ok(await t.api.post('/api/im/im_transaction/mo_issue', { mo_id: moId, doc_id: MOI.id, doc_date: D,
        lines: [{ ref_mo_component_detail_id: det.id, qty: 1, over_reason: '[SYSTEST] ของเสียระหว่างผลิต' }] }), 'mo_issue over');
      const l = (await t.q(`SELECT qty::float q, unit_cost::float c, mo_over_reason FROM im_transaction_detail WHERE header_id=$1`, [r2.id]))[0];
      t.expect(l.mo_over_reason, 'ไม่ได้บันทึกเหตุผลเบิกเกินแผน');
      issueValue += Math.abs(l.q) * l.c;
      return `ไม่มีเหตุผล HTTP ${r1.status}; มีเหตุผล ${r2.doc_no} เพิ่มวัตถุดิบ ${(Math.abs(l.q) * l.c).toFixed(2)}`;
    }, { critical: false });

    let fg0, unitCost;
    await t.step('รับสินค้าสำเร็จรูปครบตามแผน: ต้นทุน/หน่วย = (วัตถุดิบ + โสหุ้ย %) / จำนวน, สต็อกเพิ่ม, ใบสั่งผลิต Completed', async () => {
      fg0 = await bal(bom.parent_item_id, WH);
      const out = (await t.q(`SELECT id, planned_qty::float p, conversion_factor::float f FROM mo_output_detail WHERE header_id=$1`, [moId]))[0];
      const pv = t.ok(await t.api.post(`/api/mo/mo_header/${moId}/receipt_preview`, { lines: [{ ref_mo_output_detail_id: out.id, qty: out.p }] }), 'receipt_preview');
      const r = t.ok(await t.api.post('/api/im/im_transaction/mo_receipt', { mo_id: moId, doc_id: MOR.id, doc_no: 'AUTO', doc_date: D,
        description: '[SYSTEST] รับสินค้าจากการผลิต', lines: [{ ref_mo_output_detail_id: out.id, qty: out.p }] }), 'mo_receipt');
      const l = (await t.q(`SELECT qty::float q, unit_cost::float c, mo_applied_overhead_unit_cost::float oh FROM im_transaction_detail WHERE header_id=$1`, [r.id]))[0];
      const baseQty = out.p * (out.f || 1);
      const expUnit = issueValue * (1 + Number(bom.overhead_percent) / 100) / baseQty;
      unitCost = l.c;
      t.expect(near(l.q, baseQty, 0.0001), `จำนวนรับ ${l.q} (คาด ${baseQty})`);
      t.expect(near(l.c, expUnit, 0.0001), `ต้นทุน/หน่วย ${l.c} (คาด ${expUnit.toFixed(4)} = (${issueValue.toFixed(2)} x ${1 + Number(bom.overhead_percent) / 100}) / ${baseQty})`);
      t.expect(near(l.oh * baseQty, issueValue * Number(bom.overhead_percent) / 100, 0.02), `โสหุ้ยที่ปัน ${l.oh * baseQty}`);
      const fg1 = await bal(bom.parent_item_id, WH);
      t.expect(near(fg1.q, fg0.q + baseQty, 0.0001), `สินค้าสำเร็จรูป ${fg0.q} -> ${fg1.q}`);
      t.expect(near(fg1.v, fg0.v + baseQty * l.c, 0.03), `มูลค่า ${fg0.v} -> ${fg1.v} (คาดเพิ่ม ${(baseQty * l.c).toFixed(2)})`);
      mo = await moRow(moId);
      t.expect(mo.status === 'Completed', `สถานะใบสั่งผลิต ${mo.status}`);
      return `${r.doc_no}: ${baseQty} @${l.c.toFixed(4)} (preview ${JSON.stringify(pv).slice(0, 80)})`;
    });

    await t.step('รายการบัญชีรับ: Dr สต็อก / Cr WIP + Dr WIP / Cr โสหุ้ยที่ปันเข้างาน; WIP สุทธิของใบสั่งผลิตเป็นศูนย์', async () => {
      const ids = (await t.q(`SELECT gl_entry_id FROM im_transaction WHERE ref_mo_id=$1 AND status='Posted' AND gl_entry_id IS NOT NULL`, [moId])).map(r => r.gl_entry_id);
      t.expect(ids.length >= 2, `รายการบัญชีของใบสั่งผลิต ${ids.length}`);
      for (const id of ids) { const s = sum(await glRows(id)); t.expect(near(s.dr, s.cr, 0.005), `GL ${id} ไม่สมดุล ${s.dr}/${s.cr}`); }
      const wip = (await t.q(`SELECT COALESCE(SUM(debit_lc-credit_lc),0)::float n FROM gl_entry_detail WHERE header_id = ANY($1::int[]) AND account_id=$2`, [ids, moSetup.wip_account_id]))[0].n;
      t.expect(near(wip, 0, 0.03), `WIP คงค้างใน GL ${wip}`);
      const oh = (await t.q(`SELECT COALESCE(SUM(credit_lc-debit_lc),0)::float n FROM gl_entry_detail WHERE header_id = ANY($1::int[]) AND account_id=$2`, [ids, moSetup.applied_overhead_account_id]))[0].n;
      t.expect(near(oh, issueValue * Number(bom.overhead_percent) / 100, 0.03), `Cr โสหุ้ยที่ปัน ${oh} (คาด ${(issueValue * Number(bom.overhead_percent) / 100).toFixed(2)})`);
      mo = await moRow(moId);
      t.expect(near(mo.wip_balance_lc, 0, 0.03), `mo_header.wip_balance_lc ${mo.wip_balance_lc}`);
      return `GL ${ids.length} รายการ WIP สุทธิ ${wip.toFixed(2)} โสหุ้ยที่ปัน ${oh.toFixed(2)}`;
    }, { critical: false });

    await t.step('รายงานต้นทุน/ผลต่าง และ WIP ของใบสั่งผลิต เรียกได้และเห็นใบนี้', async () => {
      const q = 'date_from=2026-12-01&date_to=2026-12-31&as_of=2026-12-31&as_of_date=2026-12-31';
      const out = [];
      for (const u of [`/api/mo/mo_header/report/cost_variance?${q}&detail=1`, `/api/mo/mo_header/report/wip_valuation?${q}`, `/api/mo/mo_header/report/status?${q}`, `/api/mo/mo_header/${moId}`]) {
        const r = await t.api.get(u); out.push(`${u.split('?')[0].split('/').slice(-2).join('/')} ${r.status}`);
        t.expect(r.status === 200, `${u} -> ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`);
      }
      const d = t.ok(await t.api.get(`/api/mo/mo_header/${moId}`), 'mo');
      t.expect(d.cost_summary && near(d.cost_summary.wip_balance, 0, 0.03), `cost_summary ${JSON.stringify(d.cost_summary)}`);
      t.expect(near(d.cost_summary.avg_unit_cost * ORDER, d.cost_summary.transferred_cost, 0.05), `avg_unit_cost x จำนวน ไม่เท่ามูลค่าโอนออก ${JSON.stringify(d.cost_summary)}`);
      return out.join(', ');
    }, { critical: false, independent: true });

    await t.step('ปิดใบสั่งผลิต (Completed -> Closed) WIP คงเหลือไม่มี = ไม่ต้องลงรายการปรับ', async () => {
      const r = t.ok(await t.api.put(`/api/mo/mo_header/${moId}/close`, { close_date: D }), 'close');
      mo = await moRow(moId);
      t.expect(mo.status === 'Closed', `สถานะ ${mo.status}`);
      if (r.close_gl_entry_id) { const s = sum(await glRows(r.close_gl_entry_id)); t.expect(near(s.dr, s.cr, 0.005) && s.dr < 0.05, `ปิดใบมีรายการปรับ WIP ${s.dr}`); }
      return `Closed, รายการปรับ WIP ${r.close_gl_entry_id || '-'}`;
    }, { critical: false });
  },
};
