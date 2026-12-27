// PO: ใบขอซื้อ -> ใบสั่งซื้อ (ส่งอนุมัติ/อนุมัติ) -> รับสินค้าบางส่วน '11' (ตั้งหนี้ AP อัตโนมัติ) -> รับเกินต้องถูกปฏิเสธ
//     -> รับส่วนที่เหลือ '12' (รอตั้งหนี้) -> Post AP/GL -> PO FullyReceived
// โหมดบัญชีสินค้าใช้ตามค่าจริงของบริษัท (ไม่แก้) — ตรวจ GL ด้วยยอด Dr=Cr + ยอดเจ้าหนี้/VAT/ฝั่งสต็อก
'use strict';
const DATE = '2026-12-15';
const near = (a, b, eps = 0.005) => Math.abs(Number(a) - Number(b)) < eps;

module.exports = {
  name: 'จัดซื้อถึงตั้งหนี้ (PR -> PO -> รับสินค้า -> AP)', module: 'PO',
  desc: 'ใบขอซื้อ แปลงเป็นใบสั่งซื้อ อนุมัติ รับบางส่วน+ตั้งหนี้อัตโนมัติ กันรับเกิน รับส่วนที่เหลือแบบรอตั้งหนี้ แล้วตั้งหนี้',
  async run(t) {
    const one = async (sql, p) => (await t.q(sql, p))[0];
    const docId = async (mod, sdt, code) => (await one(`SELECT id FROM sa_module_document WHERE sys_module=$1 AND sys_doc_type=$2 AND is_active AND is_doc_type
        ${code ? 'AND doc_code=$3' : ''} ORDER BY sort_order NULLS LAST, id LIMIT 1`, code ? [mod, sdt, code] : [mod, sdt])).id;
    const menuOf = async (path) => (await one(`SELECT m.id FROM sa_menu m WHERE m.target_path=$1
        ORDER BY (SELECT COUNT(*) FROM sa_module_approver a WHERE a.menu_id=m.id AND a.is_active) DESC, m.id LIMIT 1`, [path])).id;
    const bal = async (itemId, whId) => {
      const r = await one(`SELECT COALESCE(SUM(qty_on_hand),0)::float q, COALESCE(SUM(qty_on_hand*avg_unit_cost),0)::float v,
          (SELECT qty_on_hand::float FROM im_stock_balance WHERE item_id=$1 AND warehouse_id=$2 AND location_id IS NULL AND lot_no IS NULL) q0
          FROM im_stock_balance WHERE item_id=$1 AND warehouse_id=$2`, [itemId, whId]);
      return { qty: r.q, value: r.v, avg: r.q ? r.v / r.q : 0, sysQty: r.q0 || 0 };
    };
    const gl = async (entryId) => {
      const lines = await t.q(`SELECT a.account_code, d.debit_lc::float dr, d.credit_lc::float cr FROM gl_entry_detail d JOIN gl_account a ON a.id=d.account_id
          WHERE d.header_id=$1 ORDER BY d.line_no`, [entryId]);
      const h = await one(`SELECT status FROM gl_entry_header WHERE id=$1`, [entryId]);
      const dr = lines.reduce((s, l) => s + l.dr, 0), cr = lines.reduce((s, l) => s + l.cr, 0);
      return { lines, dr, cr, status: h && h.status, text: lines.map(l => `${l.account_code} ${l.dr ? 'Dr ' + l.dr : 'Cr ' + l.cr}`).join(', ') };
    };

    // ---- ข้อมูลตั้งต้น ----
    const prDoc = await docId('51', '05'), poDoc = await docId('51', '10');
    const grDoc = await docId('31', '11'), grpDoc = await docId('31', '12');
    const prMenu = await menuOf('PrTransactionScreen'), poMenu = await menuOf('PoTransactionScreen');
    const vendor = await one(`SELECT v.id, v.vendor_code FROM ap_vendor v WHERE v.is_active AND EXISTS (
        SELECT 1 FROM ap_transaction a WHERE a.vendor_id=v.id AND a.status='Posted') ORDER BY v.id LIMIT 1`);
    const wh = await one(`SELECT id FROM im_warehouse WHERE warehouse_code='W01' AND is_active`);
    const item = await one(`SELECT i.id, i.item_code, i.item_name_th, i.base_uom_id, COALESCE(i.default_vat_type,'VAT07') vat FROM im_item i
        JOIN im_stock_balance b ON b.item_id=i.id AND b.warehouse_id=$1 AND b.location_id IS NULL AND b.lot_no IS NULL AND b.qty_on_hand > 20
        WHERE i.is_active AND i.costing_method='AVG' AND NOT COALESCE(i.is_lot_tracked,false) AND NOT COALESCE(i.is_serial_tracked,false)
        ORDER BY b.qty_on_hand DESC LIMIT 1`, [wh.id]);
    // ผู้อนุมัติใบขอซื้อ/ใบสั่งซื้อ: เหลือเฉพาะ sys01 (ผู้ทดสอบ) — ทดสอบเส้นทางอนุมัติได้ด้วยผู้ใช้คนเดียว (ย้อนกลับตอนจบ)
    await t.q(`UPDATE sa_module_approver SET is_active=false WHERE menu_id = ANY($1::int[]) AND approver_user_id <> 1`, [[prMenu, poMenu]]);
    const modeRow = await one(`SELECT COALESCE(i.accounting_mode, c.accounting_mode, w.accounting_mode, s.inventory_accounting_mode) m
        FROM im_item i LEFT JOIN im_item_category c ON c.id=i.category_id, im_warehouse w, im_accounting_setting s WHERE i.id=$1 AND w.id=$2 LIMIT 1`, [item.id, wh.id]);
    t.note('ข้อมูลทดสอบ', `ผู้ขาย ${vendor.vendor_code} คลัง W01 สินค้า ${item.item_code} (AVG, โหมด ${modeRow.m}) เมนู PR ${prMenu} / PO ${poMenu}`);

    const QTY = 10, PRICE = 100, RATE = 7;
    let pr, po, poLine, gr1, gr2;

    await t.step('สร้างใบขอซื้อ (PR) แล้วส่งอนุมัติ/อนุมัติ', async () => {
      const r = t.ok(await t.api.post('/api/po/pr_transaction', {
        header: { doc_id: prDoc, doc_no: 'AUTO', doc_date: DATE, vendor_id: vendor.id, warehouse_id: wh.id, currency_code: 'THB', exchange_rate: 1, description: '[SYSTEST] PR' },
        details: [{ line_no: 1, item_id: item.id, item_code: item.item_code, item_name: item.item_name_th, uom_id: item.base_uom_id, qty_requested: QTY, estimated_unit_cost: PRICE, needed_by_date: DATE }],
      }), 'create PR');
      pr = r.header || r;
      t.expect(pr.status === 'Draft', `สถานะ PR หลังสร้าง ${pr.status}`);
      t.ok(await t.api.put(`/api/po/pr_transaction/${pr.id}/submit`, { menu_id: prMenu }), 'submit PR');
      let s = (await one(`SELECT status FROM pr_transaction WHERE id=$1`, [pr.id])).status;
      if (s === 'Submitted') { t.ok(await t.api.put(`/api/po/pr_transaction/${pr.id}/approve`, { remarks: 'systest' }), 'approve PR'); s = (await one(`SELECT status FROM pr_transaction WHERE id=$1`, [pr.id])).status; }
      t.expect(s === 'Approved', `สถานะ PR ${s}`);
      pr.line = (await one(`SELECT id FROM pr_transaction_detail WHERE header_id=$1`, [pr.id])).id;
      return `${pr.doc_no} Approved`;
    });

    await t.step('แปลง PR เป็นใบสั่งซื้อ (PO) — PR เป็น FullyConverted', async () => {
      const r = t.ok(await t.api.post('/api/po/po_transaction', {
        header: { doc_id: poDoc, doc_no: 'AUTO', doc_date: DATE, vendor_id: vendor.id, warehouse_id: wh.id, currency_code: 'THB', exchange_rate: 1,
          price_includes_vat: false, ref_pr_id: pr.id, description: '[SYSTEST] PO', credit_term_months: 0, credit_term_days: 30 },
        details: [{ line_no: 1, item_id: item.id, item_code: item.item_code, item_name: item.item_name_th, uom_id: item.base_uom_id, qty_ordered: QTY,
          unit_price_fc: PRICE, discount_percent: 0, vat_type: item.vat, vat_rate: RATE, ref_pr_detail_id: pr.line, delivery_date: DATE }],
      }), 'create PO');
      po = r.header || r;
      poLine = (await one(`SELECT id, qty_ordered::float q FROM po_transaction_detail WHERE header_id=$1`, [po.id]));
      const prs = (await one(`SELECT status FROM pr_transaction WHERE id=$1`, [pr.id])).status;
      t.expect(prs === 'FullyConverted', `สถานะ PR ${prs}`);
      const h = await one(`SELECT status, total_amount_lc::float tot, vat_amount_lc::float vat FROM po_transaction WHERE id=$1`, [po.id]).catch(() => null)
        || await one(`SELECT status FROM po_transaction WHERE id=$1`, [po.id]);
      t.expect(h.status === 'Draft', `สถานะ PO ${h.status}`);
      return `${po.doc_no} Draft, PR FullyConverted${h.tot != null ? `, ยอด ${h.tot} VAT ${h.vat}` : ''}`;
    });

    await t.step('แปลง PR เกินจำนวนที่ขอต้องถูกปฏิเสธ', async () => {
      const r = await t.api.post('/api/po/po_transaction', {
        header: { doc_id: poDoc, doc_no: 'AUTO', doc_date: DATE, vendor_id: vendor.id, warehouse_id: wh.id, currency_code: 'THB', exchange_rate: 1, ref_pr_id: pr.id },
        details: [{ item_id: item.id, uom_id: item.base_uom_id, qty_ordered: 1, unit_price_fc: PRICE, vat_type: item.vat, vat_rate: RATE, ref_pr_detail_id: pr.line }],
      });
      t.expect(r.status >= 400, `ระบบรับ PO เกินจำนวน PR (HTTP ${r.status})`);
      return `HTTP ${r.status} ${String(r.body && r.body.message).slice(0, 100)}`;
    }, { critical: false });

    await t.step('ส่งอนุมัติ PO -> Submitted -> อนุมัติ -> Approved', async () => {
      const r1 = t.ok(await t.api.put(`/api/po/po_transaction/${po.id}/submit`, { menu_id: poMenu }), 'submit PO');
      const s1 = (r1.header || r1).status;
      const q = await t.q(`SELECT approver_user_id, status FROM doc_approval WHERE doc_kind='PO' AND record_id=$1`, [po.id]);
      if (s1 === 'Submitted') {
        // ยังไม่อนุมัติ ต้องรับสินค้าไม่ได้
        const rr = await t.api.get(`/api/po/po_transaction/receivable_lines?vendor_id=${vendor.id}`);
        t.expect(!(rr.body || []).some(l => l.header_id === po.id), 'PO ที่ยังไม่อนุมัติโผล่ในรายการรับสินค้าได้');
        t.ok(await t.api.put(`/api/po/po_transaction/${po.id}/approve`, { remarks: 'systest' }), 'approve PO');
      }
      const s = (await one(`SELECT status FROM po_transaction WHERE id=$1`, [po.id])).status;
      t.expect(s === 'Approved', `สถานะ PO ${s}`);
      return `หลังส่ง ${s1} (คิวอนุมัติ ${q.length} คน) -> ${s}`;
    });

    const grLine = async (qty, extra = {}) => {
      const b = await bal(item.id, wh.id);
      return { line_no: 1, item_id: item.id, item_code: item.item_code, item_name: item.item_name_th, uom_id: item.base_uom_id, uom_qty: qty,
        system_qty: b.sysQty, counted_qty: b.sysQty + qty, unit_cost_fc: PRICE, vat_type: item.vat, vat_rate: RATE, discount_percent: 0, is_free: false,
        ref_po_detail_id: poLine.id, ...extra };
    };
    const grHeader = (doc, extra = {}) => ({ doc_id: doc, doc_no: 'AUTO', doc_date: DATE, warehouse_id: wh.id, vendor_id: vendor.id, ref_po_id: po.id,
      currency_code: 'THB', exchange_rate: 1, price_includes_vat: false, description: '[SYSTEST] รับสินค้าตาม PO', ...extra });

    const before = await bal(item.id, wh.id);
    await t.step('รับสินค้าบางส่วน 4 ชิ้น (\'11\' ตั้งหนี้อัตโนมัติ) — สต็อก/ต้นทุนเฉลี่ย/PO PartiallyReceived', async () => {
      const r = t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: grHeader(grDoc, { ref_no: 'SYSTEST-INV-1', vendor_invoice_date: DATE }), details: [await grLine(4)] }), 'post GR 11');
      gr1 = r.header || r;
      const h = await one(`SELECT status, linked_ap_transaction_id ap FROM im_transaction WHERE id=$1`, [gr1.id]);
      t.expect(h.status === 'Posted', `สถานะ GR ${h.status}`);
      gr1.ap = h.ap;
      const after = await bal(item.id, wh.id);
      t.expect(near(after.qty - before.qty, 4, 1e-6), `สต็อกเพิ่ม ${after.qty - before.qty} (ควร 4)`);
      const expAvg = (before.value + 4 * PRICE) / (before.qty + 4);
      t.expect(near(after.avg, expAvg, 0.01), `ต้นทุนเฉลี่ย ${after.avg.toFixed(4)} ควร ${expAvg.toFixed(4)}`);
      const pos = (await one(`SELECT status FROM po_transaction WHERE id=$1`, [po.id])).status;
      t.expect(pos === 'PartiallyReceived', `สถานะ PO ${pos}`);
      return `${gr1.doc_no}: คงเหลือ ${before.qty} -> ${after.qty}, เฉลี่ย ${before.avg.toFixed(4)} -> ${after.avg.toFixed(4)}, PO ${pos}`;
    });

    await t.step('ใบตั้งหนี้ AP อัตโนมัติ: ยอด 400 + VAT 28 = 428, อ้างอิง PO, GL Dr=Cr', async () => {
      t.expect(gr1.ap, 'ไม่มี linked_ap_transaction_id');
      const ap = await one(`SELECT doc_no, status, total_amount_lc::float tot, vat_amount_lc::float vat, before_vat_lc::float net, balance_amount_lc::float bal,
          ref_po_id, gl_entry_id, ap_account_id, due_date::text due FROM ap_transaction WHERE id=$1`, [gr1.ap]);
      t.expect(ap.status === 'Posted', `สถานะ AP ${ap.status}`);
      t.expect(near(ap.net, 400) && near(ap.vat, 28) && near(ap.tot, 428), `ยอด AP ก่อน VAT ${ap.net} VAT ${ap.vat} รวม ${ap.tot}`);
      t.expect(near(ap.bal, 428), `ยอดคงค้าง ${ap.bal}`);
      const g = await gl(ap.gl_entry_id);
      t.expect(g.status === 'Posted', `GL ${g.status}`);
      t.expect(near(g.dr, g.cr) && near(g.dr, 428), `GL Dr ${g.dr} Cr ${g.cr}`);
      const apAcc = (await one(`SELECT account_code FROM gl_account WHERE id=$1`, [ap.ap_account_id])).account_code;
      const apCr = g.lines.filter(l => l.account_code === apAcc).reduce((s, l) => s + l.cr, 0);
      t.expect(near(apCr, 428), `Cr เจ้าหนี้ ${apAcc} = ${apCr}`);
      const vatRow = await one(`SELECT COALESCE(SUM(d.debit_lc),0)::float v FROM gl_entry_detail d JOIN im_gl_account_setup s ON s.doc_code=(SELECT doc_code FROM sa_module_document WHERE id=$2)
          AND d.account_id = s.vat_input_account_id WHERE d.header_id=$1`, [ap.gl_entry_id, grDoc]);
      t.expect(near(vatRow.v, 28), `Dr ภาษีซื้อ ${vatRow.v}`);
      return `${ap.doc_no}: ${g.text}`;
    });

    await t.step('ใบตั้งหนี้ AP จาก \'11\' (สร้าง+Post ครั้งเดียวแบบหน้าจอ) อ้างอิง PO และใช้เครดิตเทอมของ PO', async () => {
      const ap = await one(`SELECT ref_po_id, due_date::text due, credit_term_days FROM ap_transaction WHERE id=$1`, [gr1.ap]);
      const errs = [];
      if (Number(ap.ref_po_id) !== Number(po.id)) errs.push(`ref_po_id=${ap.ref_po_id} (ควร ${po.id})`);
      if (ap.due !== '2027-01-14') errs.push(`due_date=${ap.due} credit_term_days=${ap.credit_term_days} (ควรตามเครดิต PO 30 วัน = 2027-01-14)`);
      t.expect(!errs.length, errs.join('; '));
    }, { critical: false });

    await t.step('รับเกินคงเหลือ PO (7 > คงเหลือ 6) ต้องถูกปฏิเสธ และสต็อกไม่เปลี่ยน', async () => {
      const b0 = await bal(item.id, wh.id);
      const r = await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: grHeader(grDoc, { ref_no: 'SYSTEST-INV-X', vendor_invoice_date: DATE }), details: [await grLine(7)] });
      t.expect(r.status >= 400, `ระบบรับเกิน PO (HTTP ${r.status})`);
      const b1 = await bal(item.id, wh.id);
      t.expect(near(b0.qty, b1.qty, 1e-6), 'สต็อกเปลี่ยนทั้งที่ถูกปฏิเสธ');
      return `HTTP ${r.status} ${String(r.body && r.body.message).slice(0, 120)}`;
    }, { critical: false });

    await t.step('รับส่วนที่เหลือ 6 ชิ้นแบบรอตั้งหนี้ (\'12\') -> Received, PO FullyReceived, ยังไม่มี AP', async () => {
      const b0 = await bal(item.id, wh.id);
      const r = t.ok(await t.api.post('/api/im/im_transaction', { action: 'Post', confirm_backdate: true,
        header: grHeader(grpDoc), details: [await grLine(6)] }), 'post GR 12');
      gr2 = r.header || r;
      const h = await one(`SELECT status, linked_ap_transaction_id ap, gl_entry_id FROM im_transaction WHERE id=$1`, [gr2.id]);
      t.expect(h.status === 'Received', `สถานะ ${h.status}`);
      t.expect(!h.ap && !h.gl_entry_id, `มี AP/GL ก่อนตั้งหนี้ (ap ${h.ap}, gl ${h.gl_entry_id})`);
      const b1 = await bal(item.id, wh.id);
      t.expect(near(b1.qty - b0.qty, 6, 1e-6), `สต็อกเพิ่ม ${b1.qty - b0.qty}`);
      const pos = (await one(`SELECT status FROM po_transaction WHERE id=$1`, [po.id])).status;
      t.expect(pos === 'FullyReceived', `สถานะ PO ${pos}`);
      const rl = t.ok(await t.api.get(`/api/po/po_transaction/receivable_lines?vendor_id=${vendor.id}`), 'receivable_lines');
      t.expect(!rl.some(l => l.header_id === po.id), 'PO ที่รับครบแล้วยังอยู่ในรายการรอรับ');
      return `${gr2.doc_no} Received, PO ${pos}`;
    });

    await t.step('ตั้งหนี้ใบรับ \'12\' (post_billing) -> Posted, AP 600+42=642, GL Dr=Cr', async () => {
      const r = t.ok(await t.api.put(`/api/im/im_transaction/${gr2.id}/post_billing`, { ref_no: 'SYSTEST-INV-2', vendor_invoice_date: DATE }), 'post_billing');
      const h = await one(`SELECT status, linked_ap_transaction_id ap FROM im_transaction WHERE id=$1`, [gr2.id]);
      t.expect(h.status === 'Posted' && h.ap, `สถานะ ${h.status} ap ${h.ap}`);
      const ap = await one(`SELECT doc_no, total_amount_lc::float tot, vat_amount_lc::float vat, gl_entry_id, ref_po_id, tax_invoice_no FROM ap_transaction WHERE id=$1`, [h.ap]);
      t.expect(near(ap.tot, 642) && near(ap.vat, 42), `AP รวม ${ap.tot} VAT ${ap.vat}`);
      t.expect(ap.tax_invoice_no === 'SYSTEST-INV-2', `เลขที่ใบกำกับ ${ap.tax_invoice_no}`);
      const g = await gl(ap.gl_entry_id);
      t.expect(near(g.dr, g.cr) && near(g.cr, 642), `GL Dr ${g.dr} Cr ${g.cr}`);
      const pos = (await one(`SELECT status FROM po_transaction WHERE id=$1`, [po.id])).status;
      t.expect(pos === 'FullyReceived', `สถานะ PO หลังตั้งหนี้ ${pos}`);
      return `${ap.doc_no}: ${g.text}`;
    });

    await t.step('ใบตั้งหนี้ AP จาก \'12\' (post_billing) อ้างอิง PO และใช้เครดิตเทอมของ PO', async () => {
      const ap = await one(`SELECT a.ref_po_id, a.due_date::text due, a.credit_term_days, p.credit_term_days po_days FROM ap_transaction a
          JOIN im_transaction t ON t.linked_ap_transaction_id=a.id LEFT JOIN po_transaction p ON p.id=$2 WHERE t.id=$1`, [gr2.id, po.id]);
      t.expect(Number(ap.ref_po_id) === Number(po.id) && ap.due === '2027-01-14', `ref_po_id=${ap.ref_po_id} due=${ap.due} days=${ap.credit_term_days} (PO ${ap.po_days} วัน)`);
      return `ref_po_id ${ap.ref_po_id}, ครบกำหนด ${ap.due}`;
    }, { critical: false });

    await t.step('ปิด PO ที่รับครบ -> Closed', async () => {
      t.ok(await t.api.put(`/api/po/po_transaction/${po.id}/close`, { reason: 'systest รับครบ' }), 'close PO');
      const s = (await one(`SELECT status FROM po_transaction WHERE id=$1`, [po.id])).status;
      t.expect(s === 'Closed', `สถานะ ${s}`);
    }, { critical: false });

    await t.step('ยอด GL ทั้งระบบยังสมดุล (gl_balance_accum)', async () => {
      const r = await one(`SELECT SUM(debit_amount)::float dr, SUM(credit_amount)::float cr FROM gl_balance_accum`);
      t.expect(near(r.dr, r.cr), `Dr ${r.dr} Cr ${r.cr}`);
    }, { critical: false, independent: true });
  },
};
