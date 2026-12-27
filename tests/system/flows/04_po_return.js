// PO: คืนสินค้าผู้ขาย ('15') อ้างอิงใบรับ '11' -> สต็อกลด ใบลดหนี้ AP อัตโนมัติ GL; คืนเกินต้องถูกปฏิเสธ; ยกเลิกใบคืน -> สต็อก/AP กลับ
'use strict';
const DATE = '2026-12-15';
const near = (a, b, eps = 0.005) => Math.abs(Number(a) - Number(b)) < eps;

module.exports = {
  name: 'คืนสินค้าผู้ขาย (ใบลดหนี้ AP)', module: 'PO',
  desc: 'รับสินค้า+ตั้งหนี้ แล้วคืนบางส่วนอ้างอิงใบรับ ตรวจสต็อก ใบลดหนี้ AP GL กันคืนเกิน และยกเลิกใบคืน',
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

    const grDoc = await docId('11'), retDoc = await docId('15');
    const vendor = await one(`SELECT v.id, v.vendor_code FROM ap_vendor v WHERE v.is_active AND EXISTS (
        SELECT 1 FROM ap_transaction a WHERE a.vendor_id=v.id AND a.status='Posted') ORDER BY v.id LIMIT 1`);
    const wh = await one(`SELECT id FROM im_warehouse WHERE warehouse_code='W01' AND is_active`);
    // สินค้าใหม่ที่ยังไม่เคยเคลื่อนไหว — ต้นทุนเฉลี่ยหลังรับ = ราคารับพอดี
    const item = await one(`SELECT i.id, i.item_code, i.item_name_th, i.base_uom_id, COALESCE(i.default_vat_type,'VAT07') vat FROM im_item i
        WHERE i.is_active AND i.costing_method='AVG' AND NOT COALESCE(i.is_lot_tracked,false) AND NOT COALESCE(i.is_serial_tracked,false)
          AND NOT EXISTS (SELECT 1 FROM im_stock_balance b WHERE b.item_id=i.id) AND NOT EXISTS (SELECT 1 FROM im_transaction_detail d WHERE d.item_id=i.id)
          AND i.base_uom_id IS NOT NULL ORDER BY i.id OFFSET 1 LIMIT 1`);
    t.note('ข้อมูลทดสอบ', `ผู้ขาย ${vendor.vendor_code} สินค้า ${item.item_code} (AVG ยังไม่มีสต็อก) คลัง W01`);
    const PRICE = 50, RATE = 7;
    // บัญชีรับคืน/ส่วนลดรับบังคับมิติหน่วยงาน (BU, ช่อง 1) — หน้าจอให้เลือกมิติที่หัวเอกสาร
    const bu = (await one(`SELECT v.id FROM gl_dimension_value v JOIN gl_dimension_type ty ON ty.type_code=v.type_code AND ty.slot_no=1 WHERE v.type_code='BU' AND v.is_active ORDER BY (v.value_code='PRO') DESC, v.id LIMIT 1`)).id;
    const line = async (deltaQty, extra) => {
      const b = await bal(item.id, wh.id);
      return { line_no: 1, item_id: item.id, item_code: item.item_code, item_name: item.item_name_th, uom_id: item.base_uom_id, uom_qty: Math.abs(deltaQty),
        system_qty: b.sysQty, counted_qty: b.sysQty + deltaQty, unit_cost_fc: PRICE, vat_type: item.vat, vat_rate: RATE, discount_percent: 0, is_free: false, ...extra };
    };
    let gr, grLineId, ret, retPrice;

    await t.step('เตรียม: รับสินค้า 10 ชิ้น @50 (\'11\' ตั้งหนี้อัตโนมัติ)', async () => {
      const r = t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: { doc_id: grDoc, doc_no: 'AUTO', doc_date: DATE, warehouse_id: wh.id, vendor_id: vendor.id, ref_no: 'SYSTEST-RET-INV', vendor_invoice_date: DATE,
          currency_code: 'THB', exchange_rate: 1, price_includes_vat: false, description: '[SYSTEST] รับเพื่อคืน' },
        details: [await line(10)] }), 'post GR');
      gr = r.header || r;
      const b = await bal(item.id, wh.id);
      t.expect(near(b.qty, 10, 1e-6) && near(b.value, 500, 0.01), `คงเหลือ ${b.qty} มูลค่า ${b.value}`);
      grLineId = (await one(`SELECT id FROM im_transaction_detail WHERE header_id=$1`, [gr.id])).id;
      return `${gr.doc_no} คงเหลือ 10 มูลค่า 500`;
    });

    await t.step('รายการที่คืนได้ (returnable_docs / returnable_lines) แสดงใบรับและราคาเดิม', async () => {
      const docs = t.ok(await t.api.get(`/api/im/im_transaction/returnable_docs?doc_id=${retDoc}&vendor_id=${vendor.id}`), 'returnable_docs');
      const list = Array.isArray(docs) ? docs : (docs.rows || []);
      const lines = t.ok(await t.api.get(`/api/im/im_transaction/${gr.id}/returnable_lines`), 'returnable_lines');
      const l = lines.find(x => x.id === grLineId);
      t.expect(l && near(l.remaining_qty, 10, 1e-6), `คงเหลือคืนได้ ${l && l.remaining_qty}`);
      retPrice = Number(l.return_price_fc);
      t.expect(near(retPrice, PRICE), `ราคาคืน ${retPrice}`);
      return `ใบรับในรายการ ${list.some(d => d.id === gr.id) ? 'มี' : 'ไม่มี'} (${list.length} ใบ), คืนได้ ${l.remaining_qty} @ ${retPrice}`;
    });

    await t.step('คืนสินค้า 3 ชิ้น (\'15\') -> สต็อกลด 3 ที่ต้นทุน 50, ใบลดหนี้ AP 150+10.50, GL Dr เจ้าหนี้ = Cr', async () => {
      const r = t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: { doc_id: retDoc, doc_no: 'AUTO', doc_date: DATE, warehouse_id: wh.id, vendor_id: vendor.id, ref_im_transaction_id: gr.id, ref_no: 'SYSTEST-VCN-1', vendor_invoice_date: DATE, dim1_id: bu,
          currency_code: 'THB', exchange_rate: 1, price_includes_vat: false, description: '[SYSTEST] คืนสินค้า' },
        details: [await line(-3, { unit_cost_fc: retPrice, ref_im_transaction_detail_id: grLineId })] }), 'post return');
      ret = r.header || r;
      const h = await one(`SELECT status, linked_ap_transaction_id ap FROM im_transaction WHERE id=$1`, [ret.id]);
      t.expect(h.status === 'Posted' && h.ap, `สถานะ ${h.status} ap ${h.ap}`);
      ret.ap = h.ap;
      const b = await bal(item.id, wh.id);
      t.expect(near(b.qty, 7, 1e-6) && near(b.value, 350, 0.01), `คงเหลือ ${b.qty} มูลค่า ${b.value}`);
      const d = await one(`SELECT qty::float q, unit_cost::float c FROM im_transaction_detail WHERE header_id=$1`, [ret.id]);
      t.expect(near(d.q, -3, 1e-6) && near(d.c, 50, 0.0001), `บรรทัดคืน qty ${d.q} cost ${d.c}`);
      const ap = await one(`SELECT a.doc_no, a.status, a.before_vat_lc::float net, a.vat_amount_lc::float vat, a.total_amount_lc::float tot, a.gl_entry_id, a.ap_account_id,
          d.sys_doc_type FROM ap_transaction a JOIN sa_module_document d ON d.id=a.doc_id WHERE a.id=$1`, [ret.ap]);
      t.expect(ap.status === 'Posted', `สถานะ AP ${ap.status}`);
      t.expect(near(Math.abs(ap.net), 150) && near(Math.abs(ap.vat), 10.5) && near(Math.abs(ap.tot), 160.5), `ใบลดหนี้ ${ap.net} + ${ap.vat} = ${ap.tot}`);
      const g = await gl(ap.gl_entry_id);
      t.expect(near(g.dr, g.cr) && near(g.dr, 160.5), `GL Dr ${g.dr} Cr ${g.cr}`);
      const apDr = g.lines.filter(l => Number(l.account_id) === Number(ap.ap_account_id)).reduce((s, l) => s + l.dr - l.cr, 0);
      t.expect(near(apDr, 160.5), `Dr เจ้าหนี้ ${apDr}`);
      return `${ret.doc_no} -> ${ap.doc_no} (AP sys_doc_type ${ap.sys_doc_type}): ${g.text}`;
    });

    await t.step('คืนเกินคงเหลือที่คืนได้ของใบรับ (8 > 7) ต้องถูกปฏิเสธ แม้สต็อกพอ (รับเพิ่มอีกใบ 5 ชิ้นก่อน)', async () => {
      t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: { doc_id: grDoc, doc_no: 'AUTO', doc_date: DATE, warehouse_id: wh.id, vendor_id: vendor.id, ref_no: 'SYSTEST-RET-INV2', vendor_invoice_date: DATE,
          currency_code: 'THB', exchange_rate: 1, price_includes_vat: false, description: '[SYSTEST] รับเพิ่ม' },
        details: [await line(5)] }), 'post GR2');
      const b0 = await bal(item.id, wh.id);
      t.expect(near(b0.qty, 12, 1e-6), `คงเหลือก่อนทดสอบ ${b0.qty}`);
      const r = await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: { doc_id: retDoc, doc_no: 'AUTO', doc_date: DATE, warehouse_id: wh.id, vendor_id: vendor.id, ref_im_transaction_id: gr.id, ref_no: 'SYSTEST-VCN-2', dim1_id: bu, currency_code: 'THB', exchange_rate: 1 },
        details: [await line(-8, { unit_cost_fc: PRICE, ref_im_transaction_detail_id: grLineId })] });
      t.expect(r.status >= 400, `ระบบรับคืนเกินคงเหลือของใบรับ (HTTP ${r.status})`);
      t.expect(/คืน/.test(String(r.body && r.body.message)), `ถูกปฏิเสธด้วยเหตุผลอื่น: ${r.body && r.body.message}`);
      const b1 = await bal(item.id, wh.id);
      t.expect(near(b0.qty, b1.qty, 1e-6), 'สต็อกเปลี่ยนทั้งที่ถูกปฏิเสธ');
      return `HTTP ${r.status} ${String(r.body && r.body.message).slice(0, 120)}`;
    }, { critical: false });

    await t.step('คืนสินค้าโดยไม่อ้างอิงใบรับต้องถูกปฏิเสธ', async () => {
      const r = await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: { doc_id: retDoc, doc_no: 'AUTO', doc_date: DATE, warehouse_id: wh.id, vendor_id: vendor.id, currency_code: 'THB', exchange_rate: 1 },
        details: [await line(-1)] });
      t.expect(r.status >= 400, `HTTP ${r.status}`);
      return `HTTP ${r.status}`;
    }, { critical: false, independent: true });

    await t.step('ยกเลิกใบคืน -> สต็อกกลับ +3 มูลค่า +150, ใบลดหนี้ AP ถูกยกเลิก, คืนได้กลับเป็น 10', async () => {
      const bv = await bal(item.id, wh.id);
      const r0 = await t.api.put(`/api/im/im_transaction/${ret.id}/void`, {});
      t.expect(r0.status === 400, `ไม่ใส่เหตุผลควรได้ 400 ได้ ${r0.status}`);
      t.ok(await t.api.put(`/api/im/im_transaction/${ret.id}/void`, { reason: 'systest ยกเลิกใบคืน' }), 'void');
      const h = await one(`SELECT status FROM im_transaction WHERE id=$1`, [ret.id]);
      t.expect(h.status === 'Void', `สถานะ ${h.status}`);
      const b = await bal(item.id, wh.id);
      t.expect(near(b.qty - bv.qty, 3, 1e-6) && near(b.value - bv.value, 150, 0.01), `คงเหลือ ${bv.qty} -> ${b.qty} มูลค่า ${bv.value} -> ${b.value}`);
      const ap = await one(`SELECT status FROM ap_transaction WHERE id=$1`, [ret.ap]);
      t.expect(ap.status === 'Void' || ap.status === 'Voided', `สถานะใบลดหนี้ AP ${ap.status}`);
      const lines = t.ok(await t.api.get(`/api/im/im_transaction/${gr.id}/returnable_lines`), 'returnable_lines');
      const l = lines.find(x => x.id === grLineId);
      t.expect(near(l.remaining_qty, 10, 1e-6), `คืนได้หลังยกเลิก ${l.remaining_qty}`);
      return `AP ${ap.status}, คงเหลือ ${bv.qty} -> ${b.qty}, คืนได้ 10`;
    }, { critical: false });

    await t.step('ยอด GL ทั้งระบบยังสมดุล', async () => {
      const r = await one(`SELECT SUM(debit_amount)::float dr, SUM(credit_amount)::float cr FROM gl_balance_accum`);
      t.expect(near(r.dr, r.cr), `Dr ${r.dr} Cr ${r.cr}`);
    }, { critical: false, independent: true });
  },
};
