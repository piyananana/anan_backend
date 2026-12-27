// SO: รับคืนสินค้าจากลูกค้า ('35') อ้างอิงใบส่งสินค้า '31' -> สต็อกกลับที่ต้นทุนเดิม, กลับรายการต้นทุนขาย, ใบลดหนี้ AR อัตโนมัติ, GL
//     รับคืนเกินต้องถูกปฏิเสธ; ยกเลิกใบรับคืน -> สต็อก/AR กลับ
// สินค้าทดสอบ: สินค้าที่ยังไม่เคยเคลื่อนไหว ตั้งเป็น Perpetual (ภายใน transaction ทดสอบ) เพื่อให้ตรวจ GL ต้นทุนขายได้
'use strict';
const DATE = '2026-12-15';
const near = (a, b, eps = 0.005) => Math.abs(Number(a) - Number(b)) < eps;

module.exports = {
  name: 'รับคืนสินค้าจากลูกค้า (ใบลดหนี้ AR)', module: 'SO',
  desc: 'ส่งสินค้า+ตั้งหนี้ แล้วรับคืนบางส่วนอ้างอิงใบส่ง ตรวจสต็อก ต้นทุน ใบลดหนี้ AR GL กันรับคืนเกิน และยกเลิกใบรับคืน',
  async run(t) {
    const one = async (sql, p) => (await t.q(sql, p))[0];
    const docId = async (sdt) => (await one(`SELECT id FROM sa_module_document WHERE sys_module='31' AND sys_doc_type=$1 AND is_active AND is_doc_type
        ORDER BY sort_order NULLS LAST, id LIMIT 1`, [sdt])).id;
    const bal = async (itemId, whId) => {
      const r = await one(`SELECT COALESCE(SUM(qty_on_hand),0)::float q, COALESCE(SUM(qty_on_hand*avg_unit_cost),0)::float v,
          (SELECT qty_on_hand::float FROM im_stock_balance WHERE item_id=$1 AND warehouse_id=$2 AND location_id IS NULL AND lot_no IS NULL) q0
          FROM im_stock_balance WHERE item_id=$1 AND warehouse_id=$2`, [itemId, whId]);
      return { qty: r.q, value: r.v, sysQty: r.q0 || 0 };
    };
    const gl = async (entryId) => {
      const lines = await t.q(`SELECT a.account_code, d.account_id, d.debit_lc::float dr, d.credit_lc::float cr FROM gl_entry_detail d JOIN gl_account a ON a.id=d.account_id
          WHERE d.header_id=$1 ORDER BY d.line_no`, [entryId]);
      const dr = lines.reduce((s, l) => s + l.dr, 0), cr = lines.reduce((s, l) => s + l.cr, 0);
      return { lines, dr, cr, text: lines.map(l => `${l.account_code} ${l.dr ? 'Dr ' + l.dr : 'Cr ' + l.cr}`).join(', ') };
    };

    const grnDoc = await docId('10'), dlnDoc = await docId('31'), retDoc = await docId('35');
    const wh = await one(`SELECT id FROM im_warehouse WHERE warehouse_code='W01' AND is_active`);
    const vendor = await one(`SELECT v.id FROM ap_vendor v WHERE v.is_active AND EXISTS (SELECT 1 FROM ap_transaction a WHERE a.vendor_id=v.id AND a.status='Posted') ORDER BY v.id LIMIT 1`);
    const cust = await one(`SELECT c.id, c.customer_code FROM ar_customer c WHERE c.is_active AND COALESCE(c.credit_limit,0)=0
        AND EXISTS (SELECT 1 FROM ar_transaction a WHERE a.customer_id=c.id AND a.status='Posted') ORDER BY c.id LIMIT 1`);
    const item = await one(`SELECT i.id, i.item_code, i.item_name_th, i.base_uom_id, COALESCE(i.default_vat_type,'VAT07') vat FROM im_item i
        WHERE i.is_active AND i.costing_method='AVG' AND NOT COALESCE(i.is_lot_tracked,false) AND NOT COALESCE(i.is_serial_tracked,false)
          AND NOT EXISTS (SELECT 1 FROM im_stock_balance b WHERE b.item_id=i.id) AND NOT EXISTS (SELECT 1 FROM im_transaction_detail d WHERE d.item_id=i.id)
          AND i.base_uom_id IS NOT NULL ORDER BY i.id OFFSET 2 LIMIT 1`);
    await t.q(`UPDATE im_item SET accounting_mode='PERPETUAL' WHERE id=$1`, [item.id]);
    t.note('ข้อมูลทดสอบ', `ลูกค้า ${cust.customer_code} สินค้า ${item.item_code} (AVG ตั้งเป็น Perpetual) คลัง W01`);

    const RATE = 7, PRICE = 100, COST = 30;
    const imLine = async (delta, extra) => {
      const b = await bal(item.id, wh.id);
      return { line_no: 1, item_id: item.id, item_code: item.item_code, item_name: item.item_name_th, uom_id: item.base_uom_id, uom_qty: Math.abs(delta),
        system_qty: b.sysQty, counted_qty: b.sysQty + delta, vat_type: item.vat, vat_rate: RATE, is_free: false, ...extra };
    };
    const custHeader = (doc, extra) => ({ doc_id: doc, doc_no: 'AUTO', doc_date: DATE, warehouse_id: wh.id, customer_id: cust.id,
      currency_code: 'THB', exchange_rate: 1, price_includes_vat: false, ...extra });
    let dln, dlnLineId, ret, retPrice, retCost;

    await t.step('เตรียม: รับสินค้า 10 @30 (\'10\') แล้วขาย 5 @100 (\'31\') -> คงเหลือ 5 มูลค่า 150, AR 535', async () => {
      t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: { doc_id: grnDoc, doc_no: 'AUTO', doc_date: DATE, warehouse_id: wh.id, vendor_id: vendor.id, currency_code: 'THB', exchange_rate: 1, description: '[SYSTEST] เตรียมสต็อก' },
        details: [await imLine(10, { unit_cost_fc: COST, discount_percent: 0 })] }), 'GRN');
      const r = t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: custHeader(dlnDoc, { description: '[SYSTEST] ขาย' }), details: [await imLine(-5, { unit_price: PRICE })] }), 'DLN');
      dln = r.header || r;
      const h = await one(`SELECT status, linked_ar_transaction_id ar FROM im_transaction WHERE id=$1`, [dln.id]);
      t.expect(h.status === 'Posted' && h.ar, `สถานะ ${h.status} ar ${h.ar}`);
      const ar = await one(`SELECT total_amount_lc::float tot FROM ar_transaction WHERE id=$1`, [h.ar]);
      t.expect(near(ar.tot, 535), `AR ${ar.tot}`);
      const b = await bal(item.id, wh.id);
      t.expect(near(b.qty, 5, 1e-6) && near(b.value, 150, 0.01), `คงเหลือ ${b.qty} มูลค่า ${b.value}`);
      dlnLineId = (await one(`SELECT id FROM im_transaction_detail WHERE header_id=$1`, [dln.id])).id;
      return `${dln.doc_no} AR 535`;
    });

    await t.step('รายการที่รับคืนได้แสดงใบส่งสินค้าและราคาขายเดิม', async () => {
      const lines = t.ok(await t.api.get(`/api/im/im_transaction/${dln.id}/returnable_lines`), 'returnable_lines');
      const l = lines.find(x => x.id === dlnLineId);
      t.expect(l && near(l.remaining_qty, 5, 1e-6), `คืนได้ ${l && l.remaining_qty}`);
      retPrice = Number(l.unit_price); retCost = Number(l.unit_cost); // หน้าจอส่งต้นทุนของบรรทัดต้นฉบับเป็น unit_cost
      t.expect(near(retPrice, PRICE), `ราคาขายเดิม ${retPrice}`);
      return `คืนได้ ${l.remaining_qty} @ ${retPrice}`;
    });

    await t.step('รับคืน 2 ชิ้น (\'35\') -> สต็อก +2 ที่ต้นทุน 30, ใบลดหนี้ AR 200+14 = 214', async () => {
      const r = t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: custHeader(retDoc, { ref_im_transaction_id: dln.id, description: '[SYSTEST] รับคืน' }),
        details: [await imLine(2, { unit_price: retPrice, unit_cost: retCost, ref_im_transaction_detail_id: dlnLineId })] }), 'post return');
      ret = r.header || r;
      const h = await one(`SELECT status, gl_entry_id, linked_ar_transaction_id ar FROM im_transaction WHERE id=$1`, [ret.id]);
      t.expect(h.status === 'Posted' && h.ar, `สถานะ ${h.status} ar ${h.ar}`);
      Object.assign(ret, h);
      const b = await bal(item.id, wh.id);
      t.expect(near(b.qty, 7, 1e-6) && near(b.value, 210, 0.01), `คงเหลือ ${b.qty} มูลค่า ${b.value} (ควร 7 / 210)`);
      const d = await one(`SELECT qty::float q, unit_cost::float c FROM im_transaction_detail WHERE header_id=$1`, [ret.id]);
      t.expect(near(d.q, 2, 1e-6) && near(d.c, COST, 0.0001), `บรรทัด qty ${d.q} cost ${d.c}`);
      const ar = await one(`SELECT a.doc_no, a.status, a.before_vat_lc::float net, a.vat_amount_lc::float vat, a.total_amount_lc::float tot, a.gl_entry_id, a.ar_account_id,
          d.sys_doc_type FROM ar_transaction a JOIN sa_module_document d ON d.id=a.doc_id WHERE a.id=$1`, [h.ar]);
      t.expect(ar.status === 'Posted', `สถานะ AR ${ar.status}`);
      t.expect(near(Math.abs(ar.net), 200) && near(Math.abs(ar.vat), 14) && near(Math.abs(ar.tot), 214), `ใบลดหนี้ ${ar.net} + ${ar.vat} = ${ar.tot}`);
      const g = await gl(ar.gl_entry_id);
      t.expect(near(g.dr, g.cr) && near(g.dr, 214), `GL Dr ${g.dr} Cr ${g.cr}`);
      const arCr = g.lines.filter(l => Number(l.account_id) === Number(ar.ar_account_id)).reduce((s, l) => s + l.cr - l.dr, 0);
      t.expect(near(arCr, 214), `Cr ลูกหนี้ ${arCr}`);
      ret.arGl = g.text; ret.arNo = ar.doc_no; ret.arType = ar.sys_doc_type;
      return `${ret.doc_no} -> ${ar.doc_no} (AR sys_doc_type ${ar.sys_doc_type}): ${g.text}`;
    });

    await t.step('GL กลับรายการต้นทุนขาย: Dr สินค้าคงคลัง 60 / Cr ต้นทุนขาย 60', async () => {
      t.expect(ret.gl_entry_id, 'ไม่มี gl_entry_id (ไม่กลับรายการต้นทุนขาย)');
      const g = await gl(ret.gl_entry_id);
      t.expect(near(g.dr, g.cr) && near(g.dr, 60), `GL Dr ${g.dr} Cr ${g.cr}: ${g.text}`);
      return g.text;
    }, { critical: false });

    await t.step('รับคืนเกินคงเหลือที่คืนได้ (4 > 3) ต้องถูกปฏิเสธ', async () => {
      const b0 = await bal(item.id, wh.id);
      const r = await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: custHeader(retDoc, { ref_im_transaction_id: dln.id }), details: [await imLine(4, { unit_price: retPrice, unit_cost: retCost, ref_im_transaction_detail_id: dlnLineId })] });
      t.expect(r.status >= 400, `ระบบรับคืนเกิน (HTTP ${r.status})`);
      t.expect(near((await bal(item.id, wh.id)).qty, b0.qty, 1e-6), 'สต็อกเปลี่ยนทั้งที่ถูกปฏิเสธ');
      return `HTTP ${r.status} ${String(r.body && r.body.message).slice(0, 120)}`;
    }, { critical: false });

    await t.step('รับคืนจากลูกค้าคนอื่นที่ไม่ใช่ลูกค้าของใบส่งต้องถูกปฏิเสธ', async () => {
      const other = await one(`SELECT id FROM ar_customer WHERE is_active AND id <> $1 ORDER BY id LIMIT 1`, [cust.id]);
      const r = await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: custHeader(retDoc, { customer_id: other.id, ref_im_transaction_id: dln.id }), details: [await imLine(1, { unit_price: retPrice, unit_cost: retCost, ref_im_transaction_detail_id: dlnLineId })] });
      t.expect(r.status >= 400, `HTTP ${r.status}`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });

    await t.step('ยกเลิกใบรับคืน -> สต็อกกลับเป็น 5 มูลค่า 150, ใบลดหนี้ AR ถูกยกเลิก, คืนได้กลับเป็น 5', async () => {
      t.ok(await t.api.put(`/api/im/im_transaction/${ret.id}/void`, { reason: 'systest ยกเลิกใบรับคืน' }), 'void');
      const h = await one(`SELECT status, void_gl_entry_id FROM im_transaction WHERE id=$1`, [ret.id]);
      t.expect(h.status === 'Void', `สถานะ ${h.status}`);
      const b = await bal(item.id, wh.id);
      t.expect(near(b.qty, 5, 1e-6) && near(b.value, 150, 0.01), `คงเหลือ ${b.qty} มูลค่า ${b.value}`);
      const ar = await one(`SELECT status FROM ar_transaction WHERE id=$1`, [ret.ar]);
      t.expect(ar.status === 'Void' || ar.status === 'Voided', `สถานะใบลดหนี้ AR ${ar.status}`);
      if (ret.gl_entry_id) {
        const g = await gl(h.void_gl_entry_id);
        t.expect(h.void_gl_entry_id && near(g.dr, 60), `GL กลับรายการ ${h.void_gl_entry_id} Dr ${g.dr}`);
      }
      const lines = t.ok(await t.api.get(`/api/im/im_transaction/${dln.id}/returnable_lines`), 'returnable_lines');
      t.expect(near(lines.find(x => x.id === dlnLineId).remaining_qty, 5, 1e-6), 'คืนได้ไม่กลับเป็น 5');
      return `AR ${ar.status}, คงเหลือ 5 มูลค่า 150`;
    }, { critical: false });

    await t.step('ยอด GL ทั้งระบบยังสมดุล', async () => {
      const r = await one(`SELECT SUM(debit_amount)::float dr, SUM(credit_amount)::float cr FROM gl_balance_accum`);
      t.expect(near(r.dr, r.cr), `Dr ${r.dr} Cr ${r.cr}`);
    }, { critical: false, independent: true });
  },
};
