// SO: ใบเสนอราคา -> ใบสั่งขาย (อนุมัติ) -> ส่งสินค้า+ตั้งหนี้ '31' บางส่วน (ต้นทุนขาย FIFO, AR+VAT, GL) -> ส่งเกินต้องถูกปฏิเสธ
//     -> ส่งส่วนที่เหลือ -> SO FullyDelivered; ตรวจวงเงินเครดิตแยกขั้น
// สินค้าทดสอบ: สินค้าที่ยังไม่เคยเคลื่อนไหว ตั้งเป็น FIFO + Perpetual (ภายใน transaction ทดสอบ ย้อนกลับตอนจบ)
// เพื่อให้ตรวจชั้นต้นทุนและรายการต้นทุนขายใน GL ได้ (ค่าเริ่มต้นบริษัทเป็น Periodic ซึ่งไม่ลงต้นทุนขายทันที)
'use strict';
const DATE = '2026-12-15';
const near = (a, b, eps = 0.005) => Math.abs(Number(a) - Number(b)) < eps;

module.exports = {
  name: 'ขายถึงตั้งหนี้ (ใบเสนอราคา -> SO -> ส่งสินค้า -> AR)', module: 'SO',
  desc: 'ใบเสนอราคา แปลงเป็นใบสั่งขาย อนุมัติ ส่งบางส่วน+ตั้งหนี้ ต้นทุนขาย FIFO กันส่งเกิน ส่งครบ และวงเงินเครดิต',
  async run(t) {
    const one = async (sql, p) => (await t.q(sql, p))[0];
    const docId = async (mod, sdt) => (await one(`SELECT id FROM sa_module_document WHERE sys_module=$1 AND sys_doc_type=$2 AND is_active AND is_doc_type
        ORDER BY sort_order NULLS LAST, id LIMIT 1`, [mod, sdt])).id;
    const menuOf = async (path) => (await one(`SELECT m.id FROM sa_menu m WHERE m.target_path=$1
        ORDER BY (SELECT COUNT(*) FROM sa_module_approver a WHERE a.menu_id=m.id AND a.is_active) DESC, m.id LIMIT 1`, [path])).id;
    const bal = async (itemId, whId) => {
      const r = await one(`SELECT COALESCE(SUM(qty_on_hand),0)::float q, COALESCE(SUM(qty_on_hand*avg_unit_cost),0)::float v,
          (SELECT qty_on_hand::float FROM im_stock_balance WHERE item_id=$1 AND warehouse_id=$2 AND location_id IS NULL AND lot_no IS NULL) q0
          FROM im_stock_balance WHERE item_id=$1 AND warehouse_id=$2`, [itemId, whId]);
      return { qty: r.q, value: r.v, sysQty: r.q0 || 0 };
    };
    const layers = async (itemId, whId) => t.q(`SELECT id, received_qty::float rq, remaining_qty::float rem, unit_cost::float c FROM im_stock_layer
        WHERE item_id=$1 AND warehouse_id=$2 AND voided_date IS NULL ORDER BY layer_date, id`, [itemId, whId]);
    const gl = async (entryId) => {
      const lines = await t.q(`SELECT a.account_code, d.account_id, d.debit_lc::float dr, d.credit_lc::float cr FROM gl_entry_detail d JOIN gl_account a ON a.id=d.account_id
          WHERE d.header_id=$1 ORDER BY d.line_no`, [entryId]);
      const dr = lines.reduce((s, l) => s + l.dr, 0), cr = lines.reduce((s, l) => s + l.cr, 0);
      return { lines, dr, cr, text: lines.map(l => `${l.account_code} ${l.dr ? 'Dr ' + l.dr : 'Cr ' + l.cr}`).join(', ') };
    };

    const qtDoc = await docId('41', '05'), soDoc = await docId('41', '10');
    const grnDoc = await docId('31', '10'), dlnDoc = await docId('31', '31');
    const qtMenu = await menuOf('QuoteTransactionScreen'), soMenu = await menuOf('SoTransactionScreen');
    const wh = await one(`SELECT id FROM im_warehouse WHERE warehouse_code='W01' AND is_active`);
    const vendor = await one(`SELECT v.id FROM ap_vendor v WHERE v.is_active AND EXISTS (SELECT 1 FROM ap_transaction a WHERE a.vendor_id=v.id AND a.status='Posted') ORDER BY v.id LIMIT 1`);
    const cust = await one(`SELECT c.id, c.customer_code FROM ar_customer c WHERE c.is_active AND COALESCE(c.credit_limit,0)=0
        AND EXISTS (SELECT 1 FROM ar_transaction a WHERE a.customer_id=c.id AND a.status='Posted')
        -- ไม่มีใบลดหนี้/มัดจำค้าง (ยอดคงค้างติดลบทำให้ทดสอบวงเงินไม่ได้)
        AND NOT EXISTS (SELECT 1 FROM ar_transaction a JOIN sa_module_document d ON d.id=a.doc_id WHERE a.customer_id=c.id AND a.status='Posted'
                        AND d.sys_doc_type IN ('50','55','60') AND a.balance_amount_lc > 0) ORDER BY c.id LIMIT 1`);
    const item = await one(`SELECT i.id, i.item_code, i.item_name_th, i.base_uom_id, COALESCE(i.default_vat_type,'VAT07') vat FROM im_item i
        WHERE i.is_active AND i.costing_method='AVG' AND NOT COALESCE(i.is_lot_tracked,false) AND NOT COALESCE(i.is_serial_tracked,false)
          AND NOT EXISTS (SELECT 1 FROM im_stock_balance b WHERE b.item_id=i.id) AND NOT EXISTS (SELECT 1 FROM im_transaction_detail d WHERE d.item_id=i.id)
          AND i.base_uom_id IS NOT NULL ORDER BY i.id LIMIT 1`);
    await t.q(`UPDATE im_item SET costing_method='FIFO', accounting_mode='PERPETUAL' WHERE id=$1`, [item.id]);
    await t.q(`UPDATE sa_module_approver SET is_active=false WHERE menu_id = ANY($1::int[]) AND approver_user_id <> 1`, [[qtMenu, soMenu]]);
    t.note('ข้อมูลทดสอบ', `ลูกค้า ${cust.customer_code} (ไม่กำหนดวงเงิน) สินค้า ${item.item_code} ตั้งเป็น FIFO/Perpetual คลัง W01 เมนูใบเสนอราคา ${qtMenu} / SO ${soMenu}`);

    const RATE = 7, PRICE = 200;
    const imLine = async (delta, extra) => {
      const b = await bal(item.id, wh.id);
      return { line_no: 1, item_id: item.id, item_code: item.item_code, item_name: item.item_name_th, uom_id: item.base_uom_id, uom_qty: Math.abs(delta),
        system_qty: b.sysQty, counted_qty: b.sysQty + delta, vat_type: item.vat, vat_rate: RATE, is_free: false, ...extra };
    };
    let qt, so, soLine, dln1;

    await t.step('เตรียมสต็อก FIFO: รับ \'10\' 5 ชิ้น @40 และ 5 ชิ้น @60 (2 ชั้นต้นทุน)', async () => {
      for (const [q, c] of [[5, 40], [5, 60]]) {
        t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
          header: { doc_id: grnDoc, doc_no: 'AUTO', doc_date: DATE, warehouse_id: wh.id, vendor_id: vendor.id, currency_code: 'THB', exchange_rate: 1, description: '[SYSTEST] เตรียมสต็อก' },
          details: [await imLine(q, { unit_cost_fc: c, discount_percent: 0 })] }), `GRN @${c}`);
      }
      const L = await layers(item.id, wh.id);
      t.expect(L.length === 2 && near(L[0].c, 40) && near(L[1].c, 60) && near(L[0].rem + L[1].rem, 10, 1e-6), `ชั้นต้นทุน ${JSON.stringify(L)}`);
      const b = await bal(item.id, wh.id);
      t.expect(near(b.qty, 10, 1e-6) && near(b.value, 500, 0.01), `คงเหลือ ${b.qty} มูลค่า ${b.value}`);
      return 'ชั้น 5@40 + 5@60 คงเหลือ 10 มูลค่า 500';
    });

    await t.step('สร้างใบเสนอราคา 8 ชิ้น @200 -> ส่งอนุมัติ/อนุมัติ', async () => {
      const r = t.ok(await t.api.post('/api/so/quote_transaction', {
        header: { doc_id: qtDoc, doc_no: 'AUTO', doc_date: DATE, customer_id: cust.id, warehouse_id: wh.id, currency_code: 'THB', exchange_rate: 1,
          valid_until_date: '2027-01-15', price_includes_vat: false, description: '[SYSTEST] ใบเสนอราคา' },
        details: [{ line_no: 1, item_id: item.id, item_code: item.item_code, item_name: item.item_name_th, uom_id: item.base_uom_id, qty_quoted: 8,
          unit_price_fc: PRICE, discount_percent: 0, vat_type: item.vat, vat_rate: RATE }],
      }), 'create quote');
      qt = r.header || r;
      t.ok(await t.api.put(`/api/so/quote_transaction/${qt.id}/submit`, { menu_id: qtMenu }), 'submit quote');
      let s = (await one(`SELECT status FROM quote_transaction WHERE id=$1`, [qt.id])).status;
      if (s === 'Submitted') { t.ok(await t.api.put(`/api/so/quote_transaction/${qt.id}/approve`, { remarks: 'systest' }), 'approve quote'); s = (await one(`SELECT status FROM quote_transaction WHERE id=$1`, [qt.id])).status; }
      t.expect(s === 'Approved', `สถานะใบเสนอราคา ${s}`);
      qt.line = (await one(`SELECT id FROM quote_transaction_detail WHERE header_id=$1`, [qt.id])).id;
      return `${qt.doc_no} Approved`;
    });

    await t.step('แปลงใบเสนอราคาเป็นใบสั่งขาย -> ใบเสนอราคา FullyConverted -> ส่งอนุมัติ/อนุมัติ SO', async () => {
      const r = t.ok(await t.api.post('/api/so/so_transaction', {
        header: { doc_id: soDoc, doc_no: 'AUTO', doc_date: DATE, customer_id: cust.id, warehouse_id: wh.id, currency_code: 'THB', exchange_rate: 1,
          price_includes_vat: false, ref_quote_id: qt.id, description: '[SYSTEST] ใบสั่งขาย' },
        details: [{ line_no: 1, item_id: item.id, item_code: item.item_code, item_name: item.item_name_th, uom_id: item.base_uom_id, qty_ordered: 8,
          unit_price_fc: PRICE, discount_percent: 0, vat_type: item.vat, vat_rate: RATE, ref_quote_detail_id: qt.line }],
      }), 'create SO');
      so = r.header || r;
      soLine = (await one(`SELECT id FROM so_transaction_detail WHERE header_id=$1`, [so.id])).id;
      const qs = (await one(`SELECT status FROM quote_transaction WHERE id=$1`, [qt.id])).status;
      t.expect(qs === 'FullyConverted', `สถานะใบเสนอราคา ${qs}`);
      t.ok(await t.api.put(`/api/so/so_transaction/${so.id}/submit`, { menu_id: soMenu }), 'submit SO');
      let s = (await one(`SELECT status FROM so_transaction WHERE id=$1`, [so.id])).status;
      const s1 = s;
      if (s === 'Submitted') { t.ok(await t.api.put(`/api/so/so_transaction/${so.id}/approve`, { remarks: 'systest' }), 'approve SO'); s = (await one(`SELECT status FROM so_transaction WHERE id=$1`, [so.id])).status; }
      t.expect(s === 'Approved', `สถานะ SO ${s}`);
      return `${so.doc_no}: หลังส่ง ${s1} -> ${s}, ใบเสนอราคา ${qs}`;
    });

    const dlnHeader = () => ({ doc_id: dlnDoc, doc_no: 'AUTO', doc_date: DATE, warehouse_id: wh.id, customer_id: cust.id, ref_so_id: so.id,
      currency_code: 'THB', exchange_rate: 1, price_includes_vat: false, description: '[SYSTEST] ส่งสินค้าตาม SO' });

    await t.step('ส่งสินค้า 7 ชิ้น (\'31\') -> สต็อกเหลือ 3, ต้นทุนขาย FIFO 5x40+2x60 = 320, SO PartiallyDelivered', async () => {
      const r = t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: dlnHeader(), details: [await imLine(-7, { unit_price: PRICE, ref_so_detail_id: soLine })] }), 'post DLN');
      dln1 = r.header || r;
      const h = await one(`SELECT status, gl_entry_id, linked_ar_transaction_id ar FROM im_transaction WHERE id=$1`, [dln1.id]);
      t.expect(h.status === 'Posted', `สถานะ ${h.status}`);
      Object.assign(dln1, h);
      const d = await one(`SELECT qty::float q, unit_cost::float c, total_value_lc::float v, gl_mode FROM im_transaction_detail WHERE header_id=$1`, [dln1.id]);
      t.expect(near(d.q, -7, 1e-6) && near(d.q * d.c, -320, 0.01), `บรรทัด qty ${d.q} cost ${d.c} (มูลค่า ${d.q * d.c})`);
      const L = await layers(item.id, wh.id);
      t.expect(near(L[0].rem, 0, 1e-6) && near(L[1].rem, 3, 1e-6), `คงเหลือชั้น ${L.map(l => l.rem).join('/')}`);
      const b = await bal(item.id, wh.id);
      t.expect(near(b.qty, 3, 1e-6) && near(b.value, 180, 0.01), `คงเหลือ ${b.qty} มูลค่า ${b.value}`);
      const s = (await one(`SELECT status FROM so_transaction WHERE id=$1`, [so.id])).status;
      t.expect(s === 'PartiallyDelivered', `สถานะ SO ${s}`);
      return `${dln1.doc_no}: ต้นทุน/หน่วย ${d.c.toFixed(4)} โหมด ${d.gl_mode}, ชั้น 0/3, SO ${s}`;
    });

    await t.step('GL ต้นทุนขาย: Dr ต้นทุนขาย 320 / Cr สินค้าคงคลัง 320', async () => {
      t.expect(dln1.gl_entry_id, 'ไม่มี gl_entry_id (ต้นทุนขายไม่ลงบัญชี)');
      const g = await gl(dln1.gl_entry_id);
      t.expect(near(g.dr, g.cr) && near(g.dr, 320), `GL Dr ${g.dr} Cr ${g.cr}: ${g.text}`);
      const setup = await one(`SELECT s.cogs_account_id, s.inventory_account_id FROM im_gl_account_setup s JOIN sa_module_document d ON d.doc_code=s.doc_code WHERE d.id=$1`, [dlnDoc]);
      const cogsDr = g.lines.filter(l => l.dr > 0).reduce((s, l) => s + l.dr, 0);
      t.expect(near(cogsDr, 320), `Dr รวม ${cogsDr}`);
      return `${g.text} (ตั้งค่า COGS ${setup && setup.cogs_account_id} / INV ${setup && setup.inventory_account_id})`;
    }, { critical: false });

    await t.step('ใบแจ้งหนี้ AR อัตโนมัติ: 1,400 + VAT 98 = 1,498, GL Dr ลูกหนี้ / Cr รายได้+ภาษีขาย', async () => {
      t.expect(dln1.ar, 'ไม่มี linked_ar_transaction_id');
      const ar = await one(`SELECT doc_no, status, before_vat_lc::float net, vat_amount_lc::float vat, total_amount_lc::float tot, balance_amount_lc::float bal,
          gl_entry_id, ar_account_id, customer_id FROM ar_transaction WHERE id=$1`, [dln1.ar]);
      t.expect(ar.status === 'Posted', `สถานะ AR ${ar.status}`);
      t.expect(Number(ar.customer_id) === Number(cust.id), 'ลูกค้าไม่ตรง');
      t.expect(near(ar.net, 1400) && near(ar.vat, 98) && near(ar.tot, 1498) && near(ar.bal, 1498), `AR ${ar.net} + ${ar.vat} = ${ar.tot} คงค้าง ${ar.bal}`);
      const g = await gl(ar.gl_entry_id);
      t.expect(near(g.dr, g.cr) && near(g.dr, 1498), `GL Dr ${g.dr} Cr ${g.cr}`);
      const arDr = g.lines.filter(l => Number(l.account_id) === Number(ar.ar_account_id)).reduce((s, l) => s + l.dr - l.cr, 0);
      t.expect(near(arDr, 1498), `Dr ลูกหนี้ ${arDr}`);
      const vt = await one(`SELECT COUNT(*)::int n, COALESCE(SUM(vat_amount_lc),0)::float v FROM vt_transaction WHERE module_code='AR' AND header_id=$1`, [dln1.ar]).catch(() => null);
      return `${ar.doc_no}: ${g.text}${vt ? ` | ภาษีขาย ${vt.n} แถว ${vt.v}` : ''}`;
    });

    await t.step('ส่งเกินคงเหลือ SO (2 > คงเหลือ 1) ต้องถูกปฏิเสธ แม้สต็อกพอ', async () => {
      const b0 = await bal(item.id, wh.id);
      const r = await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: dlnHeader(), details: [await imLine(-2, { unit_price: PRICE, ref_so_detail_id: soLine })] });
      t.expect(r.status >= 400, `ระบบรับส่งเกิน SO (HTTP ${r.status})`);
      t.expect(near((await bal(item.id, wh.id)).qty, b0.qty, 1e-6), 'สต็อกเปลี่ยนทั้งที่ถูกปฏิเสธ');
      return `HTTP ${r.status} ${String(r.body && r.body.message).slice(0, 120)}`;
    }, { critical: false });

    await t.step('ส่งส่วนที่เหลือ 1 ชิ้น -> ต้นทุน 60 (ชั้นที่ 2), SO FullyDelivered', async () => {
      const r = t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: dlnHeader(), details: [await imLine(-1, { unit_price: PRICE, ref_so_detail_id: soLine })] }), 'post DLN2');
      const id = (r.header || r).id;
      const d = await one(`SELECT unit_cost::float c FROM im_transaction_detail WHERE header_id=$1`, [id]);
      t.expect(near(d.c, 60, 0.0001), `ต้นทุน ${d.c}`);
      const s = (await one(`SELECT status FROM so_transaction WHERE id=$1`, [so.id])).status;
      t.expect(s === 'FullyDelivered', `สถานะ SO ${s}`);
      const dl = t.ok(await t.api.get(`/api/so/so_transaction/deliverable_lines?customer_id=${cust.id}`), 'deliverable_lines');
      t.expect(!(dl || []).some(l => l.header_id === so.id), 'SO ที่ส่งครบยังอยู่ในรายการรอส่ง');
      return `SO ${s}, คงเหลือ ${(await bal(item.id, wh.id)).qty}`;
    }, { critical: false });

    await t.step('วงเงินเครดิต: วงเงิน = ยอดค้าง + 100 แล้วส่งอนุมัติ SO ยอด 214 ต้องถูกปฏิเสธ', async () => {
      await t.q(`UPDATE ar_customer SET credit_limit=0.01 WHERE id=$1`, [cust.id]);
      const info = t.ok(await t.api.get(`/api/so/so_transaction/credit_info?customer_id=${cust.id}`), 'credit_info');
      const out = { b: Number(info.outstanding) || 0 };
      t.expect(out.b >= 0, `ยอดค้างติดลบ ${out.b} ทดสอบไม่ได้`);
      await t.q(`UPDATE ar_customer SET credit_limit=$2 WHERE id=$1`, [cust.id, Math.round((out.b + 100) * 100) / 100]);
      try {
        const r = t.ok(await t.api.post('/api/so/so_transaction', {
          header: { doc_id: soDoc, doc_no: 'AUTO', doc_date: DATE, customer_id: cust.id, warehouse_id: wh.id, currency_code: 'THB', exchange_rate: 1, price_includes_vat: false },
          details: [{ item_id: item.id, uom_id: item.base_uom_id, qty_ordered: 1, unit_price_fc: PRICE, discount_percent: 0, vat_type: item.vat, vat_rate: RATE }],
        }), 'create SO');
        const id = (r.header || r).id;
        const s = await t.api.put(`/api/so/so_transaction/${id}/submit`, { menu_id: soMenu });
        t.expect(s.status >= 400, `ส่งอนุมัติผ่านทั้งที่เกินวงเงิน (HTTP ${s.status})`);
        const st = (await one(`SELECT status FROM so_transaction WHERE id=$1`, [id])).status;
        t.expect(st === 'Draft', `สถานะ ${st}`);
        return `ยอดค้าง ${out.b} — HTTP ${s.status} ${String(s.body && s.body.message).slice(0, 120)}`;
      } finally {
        await t.q(`UPDATE ar_customer SET credit_limit=0 WHERE id=$1`, [cust.id]);
      }
    }, { critical: false, independent: true });

    await t.step('ยอด GL ทั้งระบบยังสมดุล', async () => {
      const r = await one(`SELECT SUM(debit_amount)::float dr, SUM(credit_amount)::float cr FROM gl_balance_accum`);
      t.expect(near(r.dr, r.cr), `Dr ${r.dr} Cr ${r.cr}`);
    }, { critical: false, independent: true });
  },
};
