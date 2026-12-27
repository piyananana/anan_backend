// IM: ปรับยอดสินค้า ('80' — counted_qty = ยอดเป้าหมาย หน่วยหลักเท่านั้น), ใบตรวจนับ (im_stock_count -> ปิดใบ = AJS อัตโนมัติ)
// และบรรทัดหลายหน่วยนับ (เบิกเป็นหน่วยรอง แปลงเป็นหน่วยหลัก) — ทุกอย่าง ROLLBACK ตอนจบ
const D = '2026-12-15';
const near = (a, b, tol = 0.011) => Math.abs(Number(a) - Number(b)) <= tol;

module.exports = {
  name: 'ปรับยอดสินค้า / ใบตรวจนับ / หน่วยนับ', module: 'IM',
  desc: 'AJS เพิ่ม/ลด ตีมูลค่าและลงบัญชีผลต่าง, ไม่มีต้นทุนถูกปฏิเสธ, Void คืนยอด, ใบตรวจนับปิดแล้วปรับยอด, เบิกหน่วยรองแปลงเป็นหน่วยหลัก',
  async run(t) {
    const docOf = async (sdt) => (await t.q(`SELECT id, doc_code FROM sa_module_document WHERE sys_module='31' AND sys_doc_type=$1 AND is_active AND is_doc_type ORDER BY sort_order, id LIMIT 1`, [sdt]))[0];
    const bal = async (item, wh, lot = null) => (await t.q(`SELECT COALESCE(SUM(qty_on_hand),0)::float q, COALESCE(SUM(total_value),0)::float v, MAX(avg_unit_cost)::float a
        FROM im_stock_balance WHERE item_id=$1 AND warehouse_id=$2 AND location_id IS NULL AND COALESCE(lot_no,'')=COALESCE($3,'')`, [item, wh, lot]))[0];
    const tx = async (id) => (await t.q(`SELECT * FROM im_transaction WHERE id=$1`, [id]))[0];
    const glRows = async (glId) => t.q(`SELECT account_id, debit_lc::float dr, credit_lc::float cr FROM gl_entry_detail WHERE header_id=$1`, [glId]);
    const sum = (rows) => rows.reduce((s, r) => ({ dr: s.dr + r.dr, cr: s.cr + r.cr }), { dr: 0, cr: 0 });

    let AJS, ISS, A, U, F, WH, BR, setup;
    await t.step('เตรียมข้อมูล: ประเภทเอกสาร AJS/ISS, สินค้า AVG, สินค้าที่มีหน่วยรอง, สินค้า FIFO', async () => {
      AJS = await docOf('80'); ISS = await docOf('60');
      t.expect(AJS && ISS, 'ไม่พบประเภทเอกสาร 80/60');
      setup = (await t.q(`SELECT * FROM im_gl_account_setup WHERE doc_code=$1`, [AJS.doc_code]))[0];
      const pick = `SELECT i.id, i.item_code, i.base_uom_id, b.warehouse_id wh, b.lot_no FROM im_stock_balance b JOIN im_item i ON i.id=b.item_id
        WHERE i.is_active AND COALESCE(i.item_type,'STOCK')='STOCK' AND NOT COALESCE(i.is_serial_tracked,false) AND b.location_id IS NULL AND b.qty_on_hand >= 30`;
      A = (await t.q(`${pick} AND i.costing_method='AVG' AND NOT COALESCE(i.is_lot_tracked,false) AND b.lot_no IS NULL
        AND NOT EXISTS (SELECT 1 FROM im_uom_conversion c WHERE c.item_id=i.id AND c.is_active AND c.uom_id<>i.base_uom_id) ORDER BY b.qty_on_hand DESC LIMIT 1`))[0];
      t.expect(A, 'ไม่พบสินค้า AVG ที่มีคงเหลือ');
      WH = A.wh; BR = (await t.q(`SELECT branch_id FROM im_warehouse WHERE id=$1`, [WH]))[0].branch_id;
      U = (await t.q(`SELECT i.id, i.item_code, i.base_uom_id, c.uom_id alt_uom, c.conversion_factor::float f FROM im_item i
          JOIN im_uom_conversion c ON c.item_id=i.id AND c.is_active AND c.uom_id<>i.base_uom_id AND c.conversion_factor > 1
          JOIN im_stock_balance b ON b.item_id=i.id AND b.warehouse_id=$1 AND b.location_id IS NULL AND b.lot_no IS NULL AND b.qty_on_hand >= 30
          WHERE i.is_active AND i.costing_method IN ('AVG','FIFO') AND NOT COALESCE(i.is_lot_tracked,false) AND NOT COALESCE(i.is_serial_tracked,false)
          ORDER BY c.conversion_factor DESC LIMIT 1`, [WH]))[0];
      F = (await t.q(`${pick} AND b.warehouse_id=$1 AND i.costing_method='FIFO' ORDER BY b.qty_on_hand DESC LIMIT 1`, [WH]))[0];
      await t.q(`UPDATE im_item SET accounting_mode='PERPETUAL' WHERE id = ANY($1::int[])`, [[A.id, U && U.id, F && F.id].filter(Boolean)]);
      return `AJS=${AJS.doc_code} (บัญชีผลต่าง ${setup && setup.variance_account_id}) AVG=${A.item_code} หน่วยรอง=${U ? U.item_code + ' x' + U.f : '-'} FIFO=${F ? F.item_code : '-'} คลัง ${WH}`;
    });

    const hdr = (doc, extra = {}) => ({ doc_id: doc.id, doc_no: 'AUTO', doc_date: D, warehouse_id: WH, branch_id: BR, currency_code: 'THB', exchange_rate: 1, description: '[SYSTEST] ' + doc.doc_code, ...extra });
    const sysQty = async (item) => t.ok(await t.api.get(`/api/im/im_transaction/system_qty?item_id=${item.id}&warehouse_id=${WH}${item.lot_no ? '&lot_no=' + encodeURIComponent(item.lot_no) : ''}`), 'system_qty').system_qty;
    const post = (doc, details) => t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true, header: hdr(doc), details });
    const invAcc = async (item) => t.ok(await t.api.post('/api/im/im_transaction/gl_accounts', { doc_code: AJS.doc_code, warehouse_id: WH, item_ids: [item.id] }), 'gl_accounts').items[item.id].inventory.id;

    let upId, b0, upCost;
    await t.step('ปรับเพิ่ม (นับได้มากกว่าระบบ 10) ต้นทุนที่กรอก: ต้นทุนเฉลี่ยใหม่ถ่วงน้ำหนัก + Dr สต็อก / Cr ผลต่าง', async () => {
      b0 = await bal(A.id, WH); const sys = await sysQty(A);
      upCost = Math.round((b0.a * 1.2 + 1) * 100) / 100;
      const r = t.ok(await post(AJS, [{ item_id: A.id, item_code: A.item_code, uom_id: A.base_uom_id, system_qty: sys, counted_qty: sys + 10, unit_cost: upCost }]), 'post AJS+');
      upId = r.id;
      const b1 = await bal(A.id, WH);
      const expAvg = (b0.v + 10 * upCost) / (b0.q + 10);
      t.expect(near(b1.q, b0.q + 10, 0.0001), `คงเหลือ ${b1.q} (คาด ${b0.q + 10})`);
      t.expect(near(b1.a, expAvg, 0.0001), `ต้นทุนเฉลี่ย ${b1.a} (คาด ${expAvg})`);
      t.expect(near(b1.v, b0.v + 10 * upCost, 0.02), `มูลค่า ${b1.v} (คาด ${b0.v + 10 * upCost})`);
      const h = await tx(upId); t.expect(h.gl_entry_id, 'ไม่มีรายการบัญชี');
      const rows = await glRows(h.gl_entry_id); const s = sum(rows);
      t.expect(near(s.dr, s.cr, 0.005) && near(s.dr, 10 * upCost, 0.02), `GL Dr ${s.dr} Cr ${s.cr} (คาด ${10 * upCost})`);
      const inv = await invAcc(A);
      t.expect(rows.some(x => Number(x.account_id) === Number(inv) && x.dr > 0), `ไม่มี Dr บัญชีสต็อก ${inv}`);
      t.expect(rows.some(x => Number(x.account_id) === Number(setup.variance_account_id) && x.cr > 0), `ไม่มี Cr บัญชีผลต่าง ${setup.variance_account_id}`);
      return `${r.doc_no}: ${b0.q}@${b0.a} -> ${b1.q}@${b1.a.toFixed(4)} GL ${s.dr.toFixed(2)}`;
    });

    await t.step('ปรับลด (นับได้น้อยกว่าระบบ 5): ตัดด้วยต้นทุนเฉลี่ย + Dr ผลต่าง / Cr สต็อก', async () => {
      const bA = await bal(A.id, WH); const sys = await sysQty(A);
      const r = t.ok(await post(AJS, [{ item_id: A.id, item_code: A.item_code, uom_id: A.base_uom_id, system_qty: sys, counted_qty: sys - 5 }]), 'post AJS-');
      const bB = await bal(A.id, WH);
      t.expect(near(bB.q, bA.q - 5, 0.0001) && near(bB.a, bA.a, 0.0001) && near(bB.v, bA.v - 5 * bA.a, 0.02), `ยอด ${bA.q}/${bA.v} -> ${bB.q}/${bB.v}`);
      const h = await tx(r.id); const rows = await glRows(h.gl_entry_id); const s = sum(rows);
      t.expect(near(s.dr, s.cr, 0.005) && near(s.dr, 5 * bA.a, 0.02), `GL Dr ${s.dr} Cr ${s.cr}`);
      t.expect(rows.some(x => Number(x.account_id) === Number(setup.variance_account_id) && x.dr > 0), 'ไม่มี Dr บัญชีผลต่าง');
      // ถอยกลับเพื่อให้ขั้นยกเลิกด้านล่างเทียบกับยอดก่อนปรับเพิ่มได้ตรง
      t.ok(await t.api.put(`/api/im/im_transaction/${r.id}/void`, { reason: 'systest' }), 'void AJS-');
      const bC = await bal(A.id, WH);
      t.expect(near(bC.q, bA.q, 0.0001) && near(bC.v, bA.v, 0.011), `ยกเลิกแล้วยอด ${bC.q}/${bC.v} (คาด ${bA.q}/${bA.v})`);
      return `${r.doc_no}: -5 @${bA.a.toFixed(4)} แล้วยกเลิกคืนยอด`;
    }, { critical: false });

    await t.step('ปรับเพิ่มโดยไม่มีต้นทุนต่อหน่วยต้องถูกปฏิเสธ', async () => {
      const sys = await sysQty(A); const b = await bal(A.id, WH);
      const r = await post(AJS, [{ item_id: A.id, item_code: A.item_code, uom_id: A.base_uom_id, system_qty: sys, counted_qty: sys + 3 }]);
      t.expect(r.status >= 400, `ระบบรับปรับเพิ่มไม่มีต้นทุน (HTTP ${r.status})`);
      const b2 = await bal(A.id, WH); t.expect(near(b2.q, b.q, 0.0001), 'ยอดเปลี่ยน');
      return `HTTP ${r.status} ${String(r.body && r.body.message).slice(0, 90)}`;
    }, { critical: false, independent: true });

    await t.step('ปรับยอดด้วยหน่วยรอง (ไม่ใช่หน่วยหลัก) ต้องถูกปฏิเสธ', async () => {
      t.expect(U, 'ไม่มีสินค้าที่มีหน่วยรอง');
      const sys = await sysQty(U);
      const r = await post(AJS, [{ item_id: U.id, item_code: U.item_code, uom_id: U.alt_uom, system_qty: sys, counted_qty: sys - 1 }]);
      t.expect(r.status >= 400, `ระบบรับปรับยอดด้วยหน่วยรอง (HTTP ${r.status})`);
      return `HTTP ${r.status} ${String(r.body && r.body.message).slice(0, 90)}`;
    }, { critical: false, independent: true });

    await t.step('ยกเลิกใบปรับเพิ่ม: ยอด มูลค่า ต้นทุนเฉลี่ยกลับเท่าเดิม', async () => {
      t.expect(upId, 'ไม่มีใบปรับเพิ่ม');
      t.ok(await t.api.put(`/api/im/im_transaction/${upId}/void`, { reason: 'systest' }), 'void');
      const b2 = await bal(A.id, WH);
      t.expect(near(b2.q, b0.q, 0.0001), `คงเหลือ ${b2.q} (คาด ${b0.q})`);
      t.expect(near(b2.v, b0.v, 0.011), `มูลค่า ${b2.v} (คาด ${b0.v})`);
      t.expect(near(b2.a, b0.a, 0.0001), `ต้นทุนเฉลี่ย ${b2.a} (คาด ${b0.a})`);
      return `${b2.q}@${b2.a}`;
    }, { critical: false, independent: true });

    if (F) {
      await t.step('FIFO: ปรับเพิ่มสร้างชั้นใหม่ตามต้นทุนที่กรอก, ปรับลดตัดชั้นเก่าก่อน', async () => {
        const b = await bal(F.id, WH, F.lot_no); let sys = await sysQty(F);
        const line = (counted, cost) => ({ item_id: F.id, item_code: F.item_code, uom_id: F.base_uom_id, lot_no: F.lot_no || undefined, system_qty: sys, counted_qty: counted, ...(cost != null ? { unit_cost: cost } : {}) });
        const r1 = t.ok(await post(AJS, [line(sys + 4, 99.5)]), 'AJS FIFO+');
        const lay = (await t.q(`SELECT received_qty::float q, remaining_qty::float r, unit_cost::float c FROM im_stock_layer WHERE source_doc_id=$1`, [r1.id]))[0];
        t.expect(lay && near(lay.q, 4, 0.0001) && near(lay.c, 99.5, 0.0001), `ชั้นใหม่ ${JSON.stringify(lay)}`);
        const oldest = (await t.q(`SELECT id, unit_cost::float c, remaining_qty::float r FROM im_stock_layer WHERE item_id=$1 AND warehouse_id=$2 AND COALESCE(lot_no,'')=COALESCE($3,'') AND location_id IS NULL AND remaining_qty>0 ORDER BY layer_date, id LIMIT 1`, [F.id, WH, F.lot_no]))[0];
        sys = await sysQty(F);
        const r2 = t.ok(await post(AJS, [line(sys - 2)]), 'AJS FIFO-');
        const cons = await t.q(`SELECT layer_id FROM im_stock_layer_consumption WHERE header_id=$1`, [r2.id]);
        t.expect(cons.length && Number(cons[0].layer_id) === Number(oldest.id), `ไม่ได้ตัดชั้นเก่าสุด ${JSON.stringify(cons)} vs ${oldest.id}`);
        const b2 = await bal(F.id, WH, F.lot_no);
        t.expect(near(b2.q, b.q + 2, 0.0001) && near(b2.v, b.v + 4 * 99.5 - 2 * Math.min(oldest.c, 1e12), 0.02), `ยอด ${b.q}/${b.v} -> ${b2.q}/${b2.v}`);
        return `+4@99.5 แล้ว -2 ตัดชั้น ${oldest.id}@${oldest.c}`;
      }, { critical: false, independent: true });
    } else t.note('FIFO ปรับยอด', 'ข้าม — ไม่มีสินค้า FIFO ที่มีคงเหลือในคลังนี้');

    await t.step('เบิกเป็นหน่วยรอง: จำนวนแปลงเป็นหน่วยหลัก เก็บ uom_qty/อัตราแปลง มูลค่าตามหน่วยหลัก', async () => {
      t.expect(U, 'ไม่มีสินค้าที่มีหน่วยรอง');
      const b = await bal(U.id, WH); const sys = await sysQty(U);
      // หน้าจอส่ง uom_id + uom_qty (หน่วยในเอกสาร) และ counted_qty = system - จำนวน (ทิศทาง) — backend แปลงเป็นหน่วยหลักเอง
      const r = t.ok(await post(ISS, [{ item_id: U.id, item_code: U.item_code, uom_id: U.alt_uom, uom_qty: 2, system_qty: sys, counted_qty: sys - 2 }]), 'ISS หน่วยรอง');
      const d = (await t.q(`SELECT qty::float q, uom_qty::float uq, conversion_factor::float f, unit_cost::float c, uom_id FROM im_transaction_detail WHERE header_id=$1`, [r.id]))[0];
      t.expect(near(d.q, -2 * U.f, 0.0001), `qty หน่วยหลัก ${d.q} (คาด ${-2 * U.f})`);
      t.expect(near(d.uq, 2, 0.0001) && near(d.f, U.f, 0.0001) && Number(d.uom_id) === Number(U.alt_uom), `uom_qty ${d.uq} factor ${d.f} uom ${d.uom_id}`);
      const b2 = await bal(U.id, WH);
      t.expect(near(b2.q, b.q - 2 * U.f, 0.0001), `คงเหลือ ${b.q} -> ${b2.q} (คาดลด ${2 * U.f})`);
      t.expect(near(b2.v, b.v - 2 * U.f * b.a, 0.02), `มูลค่า ${b.v} -> ${b2.v}`);
      return `${r.doc_no}: 2 หน่วยรอง = ${-d.q} หน่วยหลัก @${d.c}`;
    }, { critical: false, independent: true });

    // ---------- ใบตรวจนับ ----------
    let cntId, cb0, cntCost;
    await t.step('ใบตรวจนับ: สร้าง/ใช้ใบที่บันทึกแล้วของคลัง -> บันทึกยอดนับ (สินค้าทดสอบ +3 ที่เหลือเท่าระบบ) -> ส่งอนุมัติ/อนุมัติ', async () => {
      cb0 = await bal(A.id, WH);
      // ใบตรวจนับห้ามทับซ้อน (สินค้า+ตำแหน่งเดียวกันในใบที่ยังไม่ปิด) — ถ้ามีใบที่บันทึกแล้วครอบคลุมสินค้านี้ ใช้ใบนั้น (ROLLBACK ตอนจบ)
      const open = (await t.q(`SELECT c.id, c.count_no, c.status FROM im_stock_count c JOIN im_stock_count_detail d ON d.header_id=c.id
        WHERE c.warehouse_id=$1 AND d.item_id=$2 AND c.status IN ('Posted','Submitted','Approved') ORDER BY c.id LIMIT 1`, [WH, A.id]))[0];
      let label;
      if (open) {
        cntId = open.id; label = `ใช้ใบเดิม ${open.count_no} (${open.status})`;
        if (open.status !== 'Posted') t.ok(await t.api.put(`/api/im/im_stock_count/${cntId}/reverse`, { reason: 'systest' }), 'reverse to Posted');
      } else {
        const r = t.ok(await t.api.post('/api/im/im_stock_count', { warehouse_id: WH, count_date: D, description: '[SYSTEST] count',
          scope_item_code_from: A.item_code, scope_item_code_to: A.item_code }), 'create count');
        cntId = r.id; label = `สร้าง ${r.count_no}`;
        t.ok(await t.api.put(`/api/im/im_stock_count/${cntId}/post`, {}), 'post count');
      }
      const ln = (await t.q(`SELECT id, item_id, system_qty::float s, location_id, lot_no, unit_cost::float c FROM im_stock_count_detail WHERE header_id=$1 ORDER BY line_no`, [cntId]));
      const main = ln.find(l => Number(l.item_id) === Number(A.id) && !l.location_id && !l.lot_no);
      t.expect(main, 'ไม่มีบรรทัดของสินค้าทดสอบในใบตรวจนับ');
      cntCost = main.c;
      t.ok(await t.api.put(`/api/im/im_stock_count/${cntId}/counts`, { lines: ln.map(l => ({ id: l.id, counted_qty: l.id === main.id ? l.s + 3 : l.s })) }), 'counts');
      const menuId = (await t.q(`SELECT id FROM sa_menu WHERE target_path='ImStockCountSummaryScreen' AND is_active ORDER BY id LIMIT 1`))[0]?.id;
      const sres = t.ok(await t.api.put(`/api/im/im_stock_count/${cntId}/submit`, { menu_id: menuId }), 'submit');
      if (sres.status === 'Submitted') t.ok(await t.api.put(`/api/im/im_stock_count/${cntId}/approve`, { remarks: 'systest' }), 'approve');
      const h = (await t.q(`SELECT status FROM im_stock_count WHERE id=$1`, [cntId]))[0];
      t.expect(h.status === 'Approved', `สถานะ ${h.status}`);
      return `${label}: ${ln.length} บรรทัด, ${A.item_code} ยอดระบบ ${main.s} นับได้ ${main.s + 3} ต้นทุน ${main.c}`;
    }, { critical: false, independent: true });

    await t.step('ปิดใบตรวจนับ: สร้างใบปรับยอด AJS อัตโนมัติ ยอดเพิ่ม 3 ตามผลต่าง + GL สมดุล', async () => {
      t.expect(cntId, 'ไม่มีใบตรวจนับ');
      t.ok(await t.api.put(`/api/im/im_stock_count/${cntId}/close`, {}), 'close');
      const h = (await t.q(`SELECT status, im_transaction_id FROM im_stock_count WHERE id=$1`, [cntId]))[0];
      t.expect(h.status === 'Closed' && h.im_transaction_id, `สถานะ ${h.status} ใบปรับยอด ${h.im_transaction_id}`);
      const adj = (await t.q(`SELECT t.*, d.sys_doc_type FROM im_transaction t JOIN sa_module_document d ON d.id=t.doc_id WHERE t.id=$1`, [h.im_transaction_id]))[0];
      t.expect(adj.sys_doc_type === '80' && adj.status === 'Posted', `ใบปรับยอด ${adj.sys_doc_type}/${adj.status}`);
      const b1 = await bal(A.id, WH);
      t.expect(near(b1.q, cb0.q + 3, 0.0001), `คงเหลือ ${cb0.q} -> ${b1.q} (คาด +3)`);
      t.expect(near(b1.v, cb0.v + 3 * cntCost, 0.03), `มูลค่า ${cb0.v} -> ${b1.v} (คาด +${(3 * cntCost).toFixed(2)} @${cntCost})`);
      t.expect(adj.gl_entry_id, 'ใบปรับยอดไม่มีรายการบัญชี');
      const s = sum(await glRows(adj.gl_entry_id));
      // ยอดระบบถูกคำนวณใหม่ตอนส่งอนุมัติ (ยอด ณ วันที่ตรวจนับ) บรรทัดอื่นในใบเดิมจึงอาจมีผลต่างด้วย — GL ต้องเท่ากับมูลค่ารวมของทุกบรรทัดใบปรับยอด
      const al = await t.q(`SELECT item_id, item_code, qty::float q, unit_cost::float c, gl_mode, lot_no FROM im_transaction_detail WHERE header_id=$1`, [h.im_transaction_id]);
      t.note('ใบปรับยอดจากใบตรวจนับ (บรรทัด / GL)', JSON.stringify(al) + ' | ' + JSON.stringify(await glRows(adj.gl_entry_id)));
      const mine = al.find(x => Number(x.item_id) === Number(A.id));
      t.expect(mine && near(mine.q, 3, 0.0001) && near(mine.c, cntCost, 0.0001), `บรรทัดสินค้าทดสอบในใบปรับยอด ${JSON.stringify(mine)}`);
      // บัญชีสต็อก/ผลต่างเดียวกันทุกบรรทัด → รายการบัญชีหักกลบเป็นยอดสุทธิ
      const tot = al.filter(l => l.gl_mode !== 'PERIODIC').reduce((x, l) => x + Math.round(l.q * l.c * 100) / 100, 0); // บรรทัด Periodic ไม่ลงบัญชีตอนปรับยอด
      t.expect(near(s.dr, s.cr, 0.005), `GL ไม่สมดุล Dr ${s.dr} Cr ${s.cr}`);
      t.expect(near(s.dr, Math.abs(tot), 0.05), `GL ${s.dr} ไม่ตรงมูลค่าสุทธิของบรรทัด Perpetual ในใบปรับยอด ${tot.toFixed(2)} (${al.length} บรรทัด)`);
      return `${adj.doc_no}: ${cb0.q} -> ${b1.q}, ใบปรับยอด ${al.length} บรรทัด GL ${s.dr.toFixed(2)}`;
    }, { critical: false, independent: true });
  },
};
