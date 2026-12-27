// IM: เบิกสินค้า ('60') และโอนสินค้า ('70') — ยอดคงเหลือ/มูลค่า/ชั้น FIFO/รายการบัญชี, เบิกเกินคงเหลือต้องถูกปฏิเสธ, ยกเลิกคืนสต็อกครบ
// ทุกอย่างวิ่งใน transaction ของ harness (ROLLBACK ตอนจบ) — ตั้งโหมดบัญชีของสินค้าที่ทดสอบเป็น PERPETUAL ชั่วคราวเพื่อตรวจรายการบัญชี
const D = '2026-12-15';
const near = (a, b, tol = 0.011) => Math.abs(Number(a) - Number(b)) <= tol;

module.exports = {
  name: 'เบิกสินค้า / โอนสินค้า / ยกเลิก', module: 'IM',
  desc: 'ISS ลดยอดและมูลค่า + GL, TRF ย้ายยอดพร้อมต้นทุน, เบิกเกินคงเหลือถูกปฏิเสธ, Void คืนยอดเดิม',
  async run(t) {
    const docOf = async (sdt) => (await t.q(`SELECT id, doc_code FROM sa_module_document WHERE sys_module='31' AND sys_doc_type=$1 AND is_active AND is_doc_type ORDER BY sort_order, id LIMIT 1`, [sdt]))[0];
    const bal = async (item, wh, lot = null) => {
      const r = (await t.q(`SELECT COALESCE(SUM(qty_on_hand),0)::float q, COALESCE(SUM(total_value),0)::float v, MAX(avg_unit_cost)::float a
        FROM im_stock_balance WHERE item_id=$1 AND warehouse_id=$2 AND location_id IS NULL AND COALESCE(lot_no,'')=COALESCE($3,'')`, [item, wh, lot]))[0];
      return r;
    };
    const glOf = async (glId) => (await t.q(`SELECT d.account_id, d.debit_lc::float dr, d.credit_lc::float cr FROM gl_entry_detail d WHERE d.header_id=$1`, [glId]));
    const sumGl = (rows) => rows.reduce((s, r) => ({ dr: s.dr + r.dr, cr: s.cr + r.cr }), { dr: 0, cr: 0 });
    const tx = async (id) => (await t.q(`SELECT * FROM im_transaction WHERE id=$1`, [id]))[0];
    const lines = async (id) => t.q(`SELECT * FROM im_transaction_detail WHERE header_id=$1 ORDER BY line_no`, [id]);

    let ISS, TRF, A, F, WH, WH2, BR;
    await t.step('เตรียมข้อมูล: ประเภทเอกสาร ISS/TRF, สินค้าถัวเฉลี่ยและ FIFO(ล็อต) ที่มีคงเหลือ', async () => {
      ISS = await docOf('60'); TRF = await docOf('70');
      t.expect(ISS && TRF, 'ไม่พบประเภทเอกสาร sys_doc_type 60/70');
      A = (await t.q(`SELECT i.id, i.item_code, i.base_uom_id, b.warehouse_id wh FROM im_stock_balance b JOIN im_item i ON i.id=b.item_id
        WHERE i.costing_method='AVG' AND i.is_active AND COALESCE(i.item_type,'STOCK')='STOCK' AND NOT COALESCE(i.is_lot_tracked,false) AND NOT COALESCE(i.is_serial_tracked,false)
          AND b.location_id IS NULL AND b.lot_no IS NULL AND b.qty_on_hand >= 50
          AND NOT EXISTS (SELECT 1 FROM im_stock_balance b2 WHERE b2.item_id=i.id AND b2.warehouse_id<>b.warehouse_id AND b2.qty_on_hand<>0)
        ORDER BY b.qty_on_hand DESC LIMIT 1`))[0];
      t.expect(A, 'ไม่พบสินค้า AVG ที่มีคงเหลือ >= 50');
      WH = A.wh;
      const w = (await t.q(`SELECT id, branch_id FROM im_warehouse WHERE is_active AND id<>$1 ORDER BY id LIMIT 1`, [WH]))[0];
      WH2 = w.id; BR = (await t.q(`SELECT branch_id FROM im_warehouse WHERE id=$1`, [WH]))[0].branch_id;
      F = (await t.q(`SELECT i.id, i.item_code, i.base_uom_id, b.warehouse_id wh, b.lot_no FROM im_stock_balance b JOIN im_item i ON i.id=b.item_id
        WHERE i.costing_method='FIFO' AND i.is_active AND NOT COALESCE(i.is_serial_tracked,false) AND b.location_id IS NULL AND b.qty_on_hand >= 20 AND b.warehouse_id=$1
        ORDER BY b.qty_on_hand DESC LIMIT 1`, [WH]))[0];
      await t.q(`UPDATE im_item SET accounting_mode='PERPETUAL' WHERE id = ANY($1::int[])`, [[A.id, F && F.id].filter(Boolean)]);
      return `ISS=${ISS.doc_code} TRF=${TRF.doc_code} AVG=${A.item_code}@คลัง${WH} FIFO=${F ? F.item_code + ' ล็อต ' + F.lot_no : '-'} คลังปลายทาง=${WH2} (ตั้ง PERPETUAL ชั่วคราว)`;
    });

    const hdr = (doc, extra = {}) => ({ doc_id: doc.id, doc_no: 'AUTO', doc_date: D, warehouse_id: WH, branch_id: BR, currency_code: 'THB', exchange_rate: 1,
      description: '[SYSTEST] ' + doc.doc_code, ...extra });
    const line = async (item, qtyOut, extra = {}) => {
      const sys = t.ok(await t.api.get(`/api/im/im_transaction/system_qty?item_id=${item.id}&warehouse_id=${WH}${item.lot_no ? '&lot_no=' + encodeURIComponent(item.lot_no) : ''}`), 'system_qty').system_qty;
      return { item_id: item.id, item_code: item.item_code, uom_id: item.base_uom_id, system_qty: sys, counted_qty: sys - qtyOut, uom_qty: qtyOut,
        ...(item.lot_no ? { lot_no: item.lot_no } : {}), ...extra };
    };
    const post = async (doc, details, extra = {}) => t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true, header: hdr(doc, extra), details });

    // ---------- 1) เบิกสินค้า AVG ----------
    let issId, a0, issValue;
    await t.step('เบิกสินค้า (ISS) ถัวเฉลี่ย 10 หน่วย: ยอด/มูลค่าลด ต้นทุนเฉลี่ยคงเดิม', async () => {
      a0 = await bal(A.id, WH);
      const r = t.ok(await post(ISS, [await line(A, 10)]), 'post ISS');
      issId = r.id;
      const h = await tx(issId); t.expect(h.status === 'Posted', `สถานะ ${h.status}`);
      const d = (await lines(issId))[0];
      t.expect(near(d.qty, -10, 0.0001), `qty บรรทัด ${d.qty} (คาด -10)`);
      t.expect(near(d.unit_cost, a0.a, 0.0001), `unit_cost ${d.unit_cost} ไม่เท่าต้นทุนเฉลี่ย ${a0.a}`);
      const a1 = await bal(A.id, WH);
      issValue = 10 * a0.a;
      t.expect(near(a1.q, a0.q - 10, 0.0001), `คงเหลือ ${a1.q} (คาด ${a0.q - 10})`);
      t.expect(near(a1.a, a0.a, 0.0001), `ต้นทุนเฉลี่ยเปลี่ยน ${a0.a} -> ${a1.a}`);
      t.expect(near(a1.v, a0.v - issValue, 0.02), `มูลค่า ${a1.v} (คาด ${a0.v - issValue})`);
      return `${r.doc_no}: ${a0.q}->${a1.q} มูลค่า ${a0.v.toFixed(2)}->${a1.v.toFixed(2)} @${a0.a}`;
    });

    await t.step('รายการบัญชีเบิก: Dr บัญชีเบิกใช้ / Cr สินค้าคงเหลือ ตามตัวอย่างบัญชีหน้าจอ, Dr=Cr', async () => {
      const h = await tx(issId);
      t.expect(h.gl_entry_id, 'ไม่มี gl_entry_id (โหมด PERPETUAL ต้องลงบัญชี)');
      const g = (await t.q(`SELECT status, external_source_id, total_debit_lc::float dr, total_credit_lc::float cr FROM gl_entry_header WHERE id=$1`, [h.gl_entry_id]))[0];
      t.expect(g.status === 'Posted' && Number(g.external_source_id) === issId, `หัวรายการบัญชี ${JSON.stringify(g)}`);
      const rows = await glOf(h.gl_entry_id); const s = sumGl(rows);
      t.expect(near(s.dr, s.cr, 0.005), `Dr ${s.dr} != Cr ${s.cr}`);
      t.expect(near(s.dr, issValue, 0.02), `ยอดบัญชี ${s.dr} (คาด ${issValue.toFixed(2)})`);
      const pv = t.ok(await t.api.post('/api/im/im_transaction/gl_accounts', { doc_code: ISS.doc_code, warehouse_id: WH, item_ids: [A.id] }), 'gl_accounts').items[A.id];
      const cr = rows.find(r => r.cr > 0), dr = rows.find(r => r.dr > 0);
      t.expect(Number(cr.account_id) === Number(pv.inventory && pv.inventory.id), `Cr บัญชี ${cr.account_id} ไม่ตรงบัญชีสต็อก ${JSON.stringify(pv.inventory)}`);
      t.expect(Number(dr.account_id) === Number(pv.cogs && pv.cogs.id), `Dr บัญชี ${dr.account_id} ไม่ตรงบัญชีเบิกใช้ ${JSON.stringify(pv.cogs)}`);
      return `Dr ${pv.cogs.code} / Cr ${pv.inventory.code} = ${s.dr.toFixed(2)}`;
    }, { critical: false });

    let overStatus;
    await t.step('เบิกเกินคงเหลือต้องถูกปฏิเสธ และยอดไม่เปลี่ยน', async () => {
      const b = await bal(A.id, WH);
      const r = await post(ISS, [await line(A, b.q + 1000)]);
      t.expect(r.status >= 400, `ระบบรับใบเบิกเกินคงเหลือ (HTTP ${r.status})`);
      t.expect(/ไม่พอ/.test(String(r.body && r.body.message)), `ข้อความไม่บอกว่ายอดไม่พอ: ${JSON.stringify(r.body).slice(0, 200)}`);
      overStatus = r.status;
      const b2 = await bal(A.id, WH);
      t.expect(near(b2.q, b.q, 0.0001) && near(b2.v, b.v, 0.005), 'ยอดเปลี่ยนหลังถูกปฏิเสธ');
      const left = await t.q(`SELECT count(*)::int n FROM im_transaction WHERE description='[SYSTEST] ${ISS.doc_code}' AND status='Posted'`);
      return `HTTP ${r.status} ${String(r.body && r.body.message).slice(0, 100)} (Posted ค้าง ${left[0].n} ใบ = ใบแรกเท่านั้น)`;
    }, { critical: false, independent: true });

    await t.step('ข้อผิดพลาดจากการตรวจสอบ (ยอดไม่พอ) ควรตอบ HTTP 4xx ไม่ใช่ 500', async () => {
      t.expect(overStatus && overStatus < 500, `ได้ HTTP ${overStatus} — หน้าจอจะเห็นเป็นข้อผิดพลาดระบบแทนข้อผิดพลาดของผู้ใช้`);
    }, { critical: false, independent: true });

    await t.step('ยกเลิกใบเบิก: ยอดและมูลค่ากลับเท่าเดิม + รายการบัญชีกลับรายการ', async () => {
      const r0 = await t.api.put(`/api/im/im_transaction/${issId}/void`, {});
      t.expect(r0.status === 400, `ไม่ใส่เหตุผลควรได้ 400 ได้ ${r0.status}`);
      t.ok(await t.api.put(`/api/im/im_transaction/${issId}/void`, { reason: 'systest' }), 'void');
      const h = await tx(issId); t.expect(h.status === 'Void', `สถานะ ${h.status}`);
      const a2 = await bal(A.id, WH);
      t.expect(near(a2.q, a0.q, 0.0001), `คงเหลือ ${a2.q} (คาด ${a0.q})`);
      t.expect(near(a2.v, a0.v, 0.011), `มูลค่า ${a2.v} (คาด ${a0.v})`);
      t.expect(near(a2.a, a0.a, 0.0001), `ต้นทุนเฉลี่ย ${a2.a} (คาด ${a0.a})`);
      t.expect(h.void_gl_entry_id, 'ไม่มีรายการบัญชีกลับรายการ (void_gl_entry_id)');
      const net = (await t.q(`SELECT d.account_id, SUM(d.debit_lc-d.credit_lc)::float n FROM gl_entry_detail d WHERE d.header_id IN ($1,$2) GROUP BY 1`, [h.gl_entry_id, h.void_gl_entry_id]));
      t.expect(net.every(x => near(x.n, 0, 0.005)), `บัญชีสุทธิไม่เป็นศูนย์ ${JSON.stringify(net)}`);
      return `คืนยอด ${a2.q} มูลค่า ${a2.v.toFixed(2)}`;
    }, { critical: false });

    // ---------- 2) เบิกสินค้า FIFO (ล็อต) ----------
    if (F) {
      await t.step('เบิกสินค้า FIFO 5 หน่วย: ตัดชั้นเก่าสุดก่อน ต้นทุนตามชั้น บันทึก consumption', async () => {
        const layers0 = await t.q(`SELECT id, remaining_qty::float r, unit_cost::float c FROM im_stock_layer WHERE item_id=$1 AND warehouse_id=$2 AND COALESCE(lot_no,'')=COALESCE($3,'') AND location_id IS NULL AND remaining_qty>0 ORDER BY layer_date, id`, [F.id, WH, F.lot_no]);
        let need = 5, cost = 0; for (const l of layers0) { const tk = Math.min(need, l.r); cost += tk * l.c; need -= tk; if (!need) break; }
        const b0 = await bal(F.id, WH, F.lot_no);
        const r = t.ok(await post(ISS, [await line(F, 5)]), 'post ISS FIFO');
        const d = (await lines(r.id))[0];
        t.expect(near(d.qty * d.unit_cost, -cost, 0.01), `มูลค่าที่ตัด ${d.qty * d.unit_cost} (คาด -${cost})`);
        const cons = await t.q(`SELECT layer_id, qty::float q FROM im_stock_layer_consumption WHERE header_id=$1 AND reversed_date IS NULL`, [r.id]);
        t.expect(near(cons.reduce((s, c) => s + c.q, 0), 5, 0.0001), `consumption รวม ${JSON.stringify(cons)}`);
        t.expect(Number(cons[0].layer_id) === Number(layers0[0].id), 'ไม่ได้ตัดชั้นที่เก่าที่สุดก่อน');
        const b1 = await bal(F.id, WH, F.lot_no);
        t.expect(near(b1.q, b0.q - 5, 0.0001) && near(b1.v, b0.v - cost, 0.02), `ยอด ${b0.q}/${b0.v} -> ${b1.q}/${b1.v}`);
        const lay = (await t.q(`SELECT SUM(remaining_qty)::float r, SUM(remaining_qty*unit_cost)::float v FROM im_stock_layer WHERE item_id=$1 AND warehouse_id=$2 AND COALESCE(lot_no,'')=COALESCE($3,'') AND location_id IS NULL`, [F.id, WH, F.lot_no]))[0];
        t.expect(near(lay.r, b1.q, 0.0001) && near(lay.v, b1.v, 0.02), `ชั้นคงเหลือ ${lay.r}/${lay.v} ไม่ตรงยอดคงเหลือ ${b1.q}/${b1.v}`);
        const h = await tx(r.id); const s = sumGl(await glOf(h.gl_entry_id));
        t.expect(near(s.dr, s.cr, 0.005) && near(s.dr, cost, 0.02), `GL Dr ${s.dr} Cr ${s.cr} (คาด ${cost})`);
        return `${r.doc_no} ตัด ${cost.toFixed(2)} คงเหลือ ${b1.q}`;
      }, { critical: false, independent: true });
    } else t.note('เบิกสินค้า FIFO', 'ข้าม — ไม่พบสินค้า FIFO ที่มีคงเหลือในคลังเดียวกัน');

    // ---------- 3) โอนสินค้า ----------
    let trfId, s0, d0;
    await t.step('โอนสินค้า (TRF) ถัวเฉลี่ย 20 หน่วยข้ามคลัง: ต้นทาง -20 ปลายทาง +20 ต้นทุนติดไปด้วย มูลค่ารวมคงที่', async () => {
      s0 = await bal(A.id, WH); d0 = await bal(A.id, WH2);
      const r = t.ok(await post(TRF, [await line(A, 20)], { to_warehouse_id: WH2 }), 'post TRF');
      trfId = r.id;
      const s1 = await bal(A.id, WH), d1 = await bal(A.id, WH2);
      t.expect(near(s1.q, s0.q - 20, 0.0001), `ต้นทาง ${s0.q}->${s1.q}`);
      t.expect(near(d1.q, d0.q + 20, 0.0001), `ปลายทาง ${d0.q}->${d1.q}`);
      t.expect(near(s1.a, s0.a, 0.0001), `ต้นทุนเฉลี่ยต้นทางเปลี่ยน ${s0.a}->${s1.a}`);
      const expDst = (d0.v + 20 * s0.a) / (d0.q + 20);
      t.expect(near(d1.a, expDst, 0.0001), `ต้นทุนเฉลี่ยปลายทาง ${d1.a} (คาด ${expDst})`);
      t.expect(near(s1.v + d1.v, s0.v + d0.v, 0.02), `มูลค่ารวมเปลี่ยน ${s0.v + d0.v} -> ${s1.v + d1.v}`);
      const h = await tx(trfId);
      let gl = 'ไม่มีรายการบัญชี (บัญชีสต็อกสองคลังเดียวกัน หักล้างเป็นศูนย์)';
      if (h.gl_entry_id) { const s = sumGl(await glOf(h.gl_entry_id)); t.expect(near(s.dr, s.cr, 0.005) && near(s.dr, 20 * s0.a, 0.02), `GL Dr ${s.dr} Cr ${s.cr}`); gl = `GL ${s.dr.toFixed(2)}`; }
      else {
        const pv = t.ok(await t.api.post('/api/im/im_transaction/gl_accounts', { doc_code: TRF.doc_code, warehouse_id: WH, to_warehouse_id: WH2, item_ids: [A.id] }), 'gl_accounts').items[A.id];
        t.expect(pv.inventory && pv.to_inventory && pv.inventory.id === pv.to_inventory.id, `ไม่มี GL แต่บัญชีสต็อกต้นทาง ${JSON.stringify(pv.inventory)} ต่างจากปลายทาง ${JSON.stringify(pv.to_inventory)}`);
      }
      return `${r.doc_no}: ต้นทาง ${s0.q}->${s1.q}, ปลายทาง ${d0.q}->${d1.q} @${d1.a}; ${gl}`;
    });

    if (F) {
      await t.step('โอนสินค้า FIFO 10 หน่วย: ปลายทางได้ชั้นใหม่ต้นทุนเดิม วันที่รับเดิม (origin_date)', async () => {
        const src = (await t.q(`SELECT id, layer_date, origin_date, unit_cost::float c FROM im_stock_layer WHERE item_id=$1 AND warehouse_id=$2 AND COALESCE(lot_no,'')=COALESCE($3,'') AND location_id IS NULL AND remaining_qty>0 ORDER BY layer_date, id LIMIT 1`, [F.id, WH, F.lot_no]))[0];
        const r = t.ok(await post(TRF, [await line(F, 10)], { to_warehouse_id: WH2 }), 'post TRF FIFO');
        const dl = await t.q(`SELECT received_qty::float q, remaining_qty::float r, unit_cost::float c, to_char(origin_date,'YYYY-MM-DD') od, lot_no FROM im_stock_layer WHERE source_doc_id=$1 AND warehouse_id=$2`, [r.id, WH2]);
        t.expect(dl.length >= 1, 'ไม่มีชั้นที่ปลายทาง');
        t.expect(near(dl.reduce((s, l) => s + l.q, 0), 10, 0.0001), `จำนวนชั้นปลายทาง ${JSON.stringify(dl)}`);
        t.expect(near(dl[0].c, src.c, 0.0001), `ต้นทุนชั้นปลายทาง ${dl[0].c} (คาด ${src.c})`);
        t.expect(dl[0].lot_no === F.lot_no, `ล็อตปลายทาง ${dl[0].lot_no}`);
        const exp = new Date(src.origin_date || src.layer_date); const expS = `${exp.getFullYear()}-${String(exp.getMonth() + 1).padStart(2, '0')}-${String(exp.getDate()).padStart(2, '0')}`;
        t.expect(dl[0].od === expS, `origin_date ${dl[0].od} (คาด ${expS})`);
        const bd = await bal(F.id, WH2, F.lot_no);
        t.expect(near(bd.q, 10, 0.0001) && near(bd.v, 10 * src.c, 0.02), `ยอดปลายทาง ${bd.q}/${bd.v}`);
        return `${r.doc_no}: ชั้นปลายทาง ${dl[0].q}@${dl[0].c} origin ${dl[0].od}`;
      }, { critical: false, independent: true });
    }

    await t.step('ยกเลิกใบโอน: ยอดทั้งต้นทางและปลายทางกลับเท่าเดิม', async () => {
      t.expect(trfId, 'ไม่มีใบโอน');
      t.ok(await t.api.put(`/api/im/im_transaction/${trfId}/void`, { reason: 'systest' }), 'void TRF');
      const s2 = await bal(A.id, WH), d2 = await bal(A.id, WH2);
      t.expect(near(s2.q, s0.q, 0.0001) && near(s2.v, s0.v, 0.011), `ต้นทาง ${s2.q}/${s2.v} (คาด ${s0.q}/${s0.v})`);
      t.expect(near(d2.q, d0.q, 0.0001) && near(d2.v, d0.v, 0.011), `ปลายทาง ${d2.q}/${d2.v} (คาด ${d0.q}/${d0.v})`);
      return `ต้นทาง ${s2.q} ปลายทาง ${d2.q}`;
    }, { critical: false, independent: true });

    await t.step('โอนสินค้าโดยไม่ระบุคลังปลายทางต้องถูกปฏิเสธ', async () => {
      const r = await post(TRF, [await line(A, 1)]);
      t.expect(r.status >= 400, `ระบบรับใบโอนที่ไม่มีคลังปลายทาง (HTTP ${r.status})`);
      return `HTTP ${r.status} ${String(r.body && r.body.message).slice(0, 80)}`;
    }, { critical: false, independent: true });
  },
};
