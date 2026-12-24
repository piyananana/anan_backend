// แหล่งข้อมูลพิมพ์ของเอกสาร IM เพิ่มเติม (IM ส่วนที่ 5 — 2026-12-03)
//   GOODS_RECEIPT    ใบรับสินค้า                       IM 10, 11, 12, 13, 14   (โพสต์แล้ว / รับแล้วรอตั้งหนี้ '12')
//   PURCHASE_RETURN  ใบคืนสินค้า/ใบลดหนี้-เพิ่มหนี้ผู้ขาย  IM 15, 16, 20, 25
//   SALES_CN_DN      ใบลดหนี้/ใบเพิ่มหนี้ (ลูกค้า)         IM 35, 40, 45 + AR 30, 35, 50, 55 — มูลค่าตามใบกำกับเดิม/ที่ถูกต้อง/ผลต่าง (ม.86/9, 86/10)
//   STOCK_MOVEMENT   ใบเบิก/ใบโอน/ใบปรับยอด/เบิก-รับผลิต   IM 60, 70, 80, 90, 95   (เอกสารภายใน — พิมพ์ร่างได้ มีลายน้ำ ไม่นับครั้ง)
// helper ร่วมส่งมาจาก utils/printDataSources.js (หลีกเลี่ยง require วนกัน)

module.exports = (h) => {
  const {
    f, COMPANY_FIELDS, PRINT_FIELDS, ymdSql, num, round2, s, calcLineAmounts, ensureImPriceColumns, thaiAddress, englishAmountText,
    loadBranches, companyTaxFields, taxBranchTh, taxBranchEn, userDisplayName, loadCurrencies, loadBaseCurrency, currencyFields,
    amountWords, totalsFields, headerVatRate, docCond, limitSql, withCurrency, salesListDocs, SALES_INVOICE,
  } = h;

  const STATUS_TH = { Draft: 'ร่าง', Pending: 'รออนุมัติ', Posted: 'โพสต์แล้ว', Received: 'รับแล้ว รอตั้งหนี้', Delivered: 'ส่งแล้ว รอตั้งหนี้' };
  const STATUS_EN = { Draft: 'Draft', Pending: 'Pending approval', Posted: 'Posted', Received: 'Received, not billed', Delivered: 'Delivered, not billed' };
  const statusFields = (st) => ({ status_label: STATUS_TH[st] || s(st), status_label_en: STATUS_EN[st] || s(st) });
  const tableExists = async (db, t) => (await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [t])).rows[0].ok;
  const companyTaxId = async (db) => s((await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0]?.tax_id_number);
  const userNames = async (db, names) => {
    const list = [...new Set(names.map(s).filter(Boolean))];
    if (!list.length) return new Map();
    return new Map((await db.query(`SELECT user_name, first_name, last_name FROM sa_user WHERE user_name = ANY($1::text[])`, [list]))
      .rows.map(u => [u.user_name, userDisplayName(u)]));
  };

  // ── ฟิลด์ร่วม ────────────────────────────────────────────────────────────
  const DOC_FIELDS = [
    f('doc_no', 'เลขที่เอกสาร', 'Document no.', 'document'),
    f('doc_date', 'วันที่เอกสาร', 'Document date', 'document', 'date'),
    f('doc_type_code', 'รหัสประเภทเอกสาร', 'Doc type code', 'document'),
    f('doc_type_name', 'ชื่อประเภทเอกสาร', 'Doc type name', 'document'),
    f('doc_type_name_en', 'ชื่อประเภทเอกสาร (อังกฤษ)', 'Doc type name (EN)', 'document'),
    f('status_label', 'สถานะเอกสาร', 'Document status', 'document'),
    f('status_label_en', 'สถานะเอกสาร (อังกฤษ)', 'Document status (EN)', 'document'),
    f('ref_no', 'เลขที่อ้างอิง', 'Reference no.', 'document'),
    f('description', 'หมายเหตุ', 'Remark', 'document'),
    f('warehouse_code', 'รหัสคลังสินค้า', 'Warehouse code', 'document'),
    f('warehouse_name', 'คลังสินค้า', 'Warehouse', 'document'),
    f('warehouse_name_en', 'คลังสินค้า (อังกฤษ)', 'Warehouse (EN)', 'document'),
    f('prepared_by', 'ผู้จัดทำ', 'Prepared by', 'document'),
    f('gl_doc_no', 'เลขที่รายการบัญชี', 'GL voucher no.', 'document'),
  ];
  const DRAFT_FIELD = f('draft_label', 'ร่าง (ว่างเมื่อเอกสารโพสต์แล้ว)', 'Draft label (blank when posted)', 'print');
  const VENDOR_FIELDS = [
    f('vendor_code', 'รหัสผู้ขาย', 'Vendor code', 'vendor'),
    f('vendor_name', 'ชื่อผู้ขาย', 'Vendor name', 'vendor'),
    f('vendor_name_en', 'ชื่อผู้ขาย (อังกฤษ)', 'Vendor name (EN)', 'vendor'),
    f('vendor_address', 'ที่อยู่ผู้ขาย', 'Vendor address', 'vendor'),
    f('vendor_address1', 'ที่อยู่ผู้ขาย บรรทัด 1', 'Vendor address line 1', 'vendor'),
    f('vendor_address2', 'ที่อยู่ผู้ขาย บรรทัด 2', 'Vendor address line 2', 'vendor'),
    f('vendor_tax_id', 'เลขประจำตัวผู้เสียภาษีผู้ขาย', 'Vendor tax ID', 'vendor'),
    f('vendor_branch_label', 'สำนักงานใหญ่/สาขาที่ xxxxx (ผู้ขาย)', 'Head office/Branch xxxxx (vendor)', 'vendor'),
    f('vendor_branch_label_en', 'สำนักงานใหญ่/สาขาที่ (ผู้ขาย) อังกฤษ', 'Head office/Branch (vendor, EN)', 'vendor'),
    f('vendor_tax_id_branch', 'เลขผู้เสียภาษี + สาขา (ผู้ขาย)', 'Tax ID + branch (vendor)', 'vendor'),
  ];
  const MONEY_TOTAL_FIELDS = [
    f('currency_code', 'สกุลเงิน', 'Currency', 'document'),
    f('currency_name', 'ชื่อสกุลเงิน', 'Currency name', 'document'),
    f('currency_name_en', 'ชื่อสกุลเงิน (อังกฤษ)', 'Currency name (EN)', 'document'),
    f('exchange_rate', 'อัตราแลกเปลี่ยน', 'Exchange rate', 'document', 'number'),
    f('subtotal', 'รวมเงิน', 'Subtotal', 'total', 'money'),
    f('discount_amount', 'ส่วนลด', 'Discount', 'total', 'money'),
    f('before_vat', 'มูลค่าก่อนภาษี', 'Amount before VAT', 'total', 'money'),
    f('vat_rate', 'อัตราภาษี (%)', 'VAT rate (%)', 'total', 'number'),
    f('vat_amount', 'ภาษีมูลค่าเพิ่ม', 'VAT amount', 'total', 'money'),
    f('total_amount', 'จำนวนเงินรวมทั้งสิ้น', 'Grand total', 'total', 'money'),
    f('total_qty', 'จำนวนรวม', 'Total quantity', 'total', 'qty'),
    f('amount_text', 'จำนวนเงินตัวอักษร', 'Amount in words', 'total'),
    f('amount_text_en', 'จำนวนเงินตัวอักษร (อังกฤษ)', 'Amount in words (EN)', 'total'),
    f('base_currency_code', 'สกุลเงินหลัก', 'Base currency', 'total'),
    f('before_vat_lc', 'มูลค่าก่อนภาษี (สกุลเงินหลัก)', 'Amount before VAT (base currency)', 'total', 'money'),
    f('vat_amount_lc', 'ภาษีมูลค่าเพิ่ม (สกุลเงินหลัก)', 'VAT amount (base currency)', 'total', 'money'),
    f('total_amount_lc', 'จำนวนเงินรวมทั้งสิ้น (สกุลเงินหลัก)', 'Grand total (base currency)', 'total', 'money'),
    f('line_count', 'จำนวนรายการ', 'Line count', 'total', 'number'),
  ];
  const ITEM_LINE_FIELDS = [
    f('line_no', 'ลำดับ', 'No.', 'line', 'number', 'L'),
    f('item_code', 'รหัสสินค้า', 'Item code', 'line', 'text', 'L'),
    f('item_name', 'ชื่อสินค้า', 'Item name', 'line', 'text', 'L'),
    f('item_name_en', 'ชื่อสินค้า (อังกฤษ)', 'Item name (EN)', 'line', 'text', 'L'),
    f('description', 'รายละเอียด', 'Description', 'line', 'text', 'L'),
    f('item_desc', 'ชื่อสินค้า + รายละเอียด', 'Item name + description', 'line', 'text', 'L'),
    f('item_desc_en', 'ชื่อสินค้า (อังกฤษ) + รายละเอียด', 'Item name (EN) + description', 'line', 'text', 'L'),
    f('qty', 'จำนวน', 'Quantity', 'line', 'qty', 'L'),
    f('unit', 'หน่วย', 'Unit', 'line', 'text', 'L'),
    f('unit_en', 'หน่วย (อังกฤษ)', 'Unit (EN)', 'line', 'text', 'L'),
    f('location_code', 'รหัสตำแหน่งเก็บ', 'Location code', 'line', 'text', 'L'),
    f('location_name', 'ตำแหน่งเก็บ', 'Location', 'line', 'text', 'L'),
    f('lot_no', 'เลขล็อต', 'Lot no.', 'line', 'text', 'L'),
    f('serial_no', 'Serial', 'Serial no.', 'line', 'text', 'L'),
    f('lot_serial', 'ล็อต / Serial', 'Lot / serial', 'line', 'text', 'L'),
  ];
  const PRICE_LINE_FIELDS = [
    f('unit_price', 'ราคาต่อหน่วย', 'Unit price', 'line', 'money', 'L'),
    f('discount_percent', 'ส่วนลด %', 'Discount %', 'line', 'number', 'L'),
    f('discount_amount', 'ส่วนลด', 'Discount', 'line', 'money', 'L'),
    f('amount', 'จำนวนเงิน', 'Amount', 'line', 'money', 'L'),
    f('vat_rate', 'อัตราภาษี (%)', 'VAT rate (%)', 'line', 'number', 'L'),
    f('vat_amount', 'ภาษี', 'VAT', 'line', 'money', 'L'),
    f('line_total', 'จำนวนเงินรวมภาษี', 'Amount incl. VAT', 'line', 'money', 'L'),
  ];
  const ORIG_FIELDS = (party) => [
    f('cn_dn_title', 'ชื่อเอกสาร (ใบลดหนี้/ใบเพิ่มหนี้)', 'Document title (credit/debit note)', 'cndn'),
    f('cn_dn_title_en', 'ชื่อเอกสาร (อังกฤษ)', 'Document title (EN)', 'cndn'),
    f('orig_doc_no', `เลขที่${party}เดิมที่อ้างอิง`, 'Original document no.', 'cndn'),
    f('orig_doc_date', `วันที่${party}เดิม`, 'Original document date', 'cndn', 'date'),
    f('orig_amount', 'มูลค่าสินค้าตามเอกสารเดิม', 'Value per original document', 'cndn', 'money'),
    f('correct_amount', 'มูลค่าที่ถูกต้อง', 'Correct value', 'cndn', 'money'),
    f('diff_amount', 'ผลต่าง', 'Difference', 'cndn', 'money'),
    f('diff_vat', 'ภาษีมูลค่าเพิ่มของผลต่าง', 'VAT on difference', 'cndn', 'money'),
    f('diff_total', 'ผลต่างรวมภาษี', 'Difference incl. VAT', 'cndn', 'money'),
    f('reason', 'เหตุผลการลด/เพิ่มหนี้ (หมายเหตุเอกสาร)', 'Reason (document remark)', 'cndn'),
  ];
  const lotSerial = (l) => [s(l.lot_no), s(l.serial_no)].filter(Boolean).join(' / ');

  // ── รายการเอกสาร IM ทั่วไป ───────────────────────────────────────────────
  // party: vendor | warehouse — ชื่อในคอลัมน์ "คู่ค้า" ของหน้าพิมพ์ (warehouse = คลัง → คลังปลายทาง)
  const imListDocs = async (db, opts, { party, statuses, draftStatuses = [] }) => {
    await ensureImPriceColumns(db);
    const st = [...statuses, ...(opts.includeDraft ? draftStatuses : [])];
    const p = [opts.docIds, st];
    const partySql = party === 'vendor'
      ? `t.vendor_code AS customer_code, COALESCE(NULLIF(to_jsonb(t)->>'bill_to_name', ''), t.vendor_name_th) AS customer_name,
         COALESCE(NULLIF(to_jsonb(t)->>'bill_to_name', ''), NULLIF(v.vendor_name_en, ''), t.vendor_name_th) AS customer_name_en`
      : `w.warehouse_code AS customer_code,
         w.warehouse_name_th || COALESCE(' -> ' || NULLIF(tw.warehouse_name_th, ''), '') AS customer_name,
         COALESCE(NULLIF(w.warehouse_name_en, ''), w.warehouse_name_th) || COALESCE(' -> ' || COALESCE(NULLIF(tw.warehouse_name_en, ''), tw.warehouse_name_th), '') AS customer_name_en`;
    // ยอดเงิน: ผู้ขาย = ราคาทุนตามเอกสาร (+VAT) / ภายใน = มูลค่าต้นทุน (สกุลเงินหลัก)
    const amountSql = party === 'vendor'
      ? `(SELECT COALESCE(SUM(ROUND(ABS(x.qty) * COALESCE(x.unit_cost_fc, x.unit_cost, 0) * (1 - COALESCE(x.discount_percent, 0) / 100), 2)
                  * (1 + CASE WHEN COALESCE(x.vat_type, 'NOVAT') = 'NOVAT' OR t.price_includes_vat THEN 0 ELSE COALESCE(x.vat_rate, 0) / 100 END)), 0)
            FROM im_transaction_detail x WHERE x.header_id = t.id)::float`
      : `(SELECT COALESCE(SUM(ABS(COALESCE(x.total_value_lc, 0))), 0) FROM im_transaction_detail x WHERE x.header_id = t.id)::float`;
    const rows = (await db.query(`
        SELECT 'IM:' || t.id AS key, 'IM' AS module, t.id, d.doc_code, d.sys_doc_type, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status,
               ${partySql}, ${amountSql} AS total_amount, ${party === 'vendor' ? 't.currency_code' : 'NULL'} AS currency_code
          FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id
          LEFT JOIN ap_vendor v ON v.id = t.vendor_id
          LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
          LEFT JOIN im_warehouse tw ON tw.id = t.to_warehouse_id
         WHERE t.doc_id = ANY($1::int[]) AND t.status = ANY($2::text[]) ${docCond(p, 't', 'IM', opts)}
         ORDER BY t.doc_date, t.doc_no${limitSql(opts.keys, opts.limit)}`, p)).rows;
    return (await withCurrency(db, rows)).map(r => ({ ...r, is_draft: draftStatuses.includes(r.status) }));
  };

  // ── เอกสารฝั่งผู้ขาย (ใบรับ / ใบคืน / ลดหนี้-เพิ่มหนี้ผู้ขาย) ─────────────────────
  // ราคา = ราคาทุนที่บันทึกในเอกสาร (สกุลเงินเอกสาร, หน่วยตามที่กรอก) ส่วนลด/VAT ต่อบรรทัด — ยอดคำนวณเหมือนใบสำคัญจ่าย
  const loadVendorDocs = async (db, ids) => {
    await ensureImPriceColumns(db);
    const out = new Map();
    if (!ids.length) return out;
    const hasPo = await tableExists(db, 'po_transaction');
    const heads = (await db.query(`
        SELECT t.id, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status, t.ref_no, t.description, t.currency_code,
               t.exchange_rate::float AS exchange_rate, t.price_includes_vat, t.branch_id, t.created_by, t.gl_doc_no,
               t.vendor_id, t.vendor_code, t.vendor_name_th, t.ref_im_transaction_id, t.ref_doc_no AS ref_doc_text,
               d.doc_code, d.doc_name_thai, d.doc_name_eng, d.sys_doc_type,
               to_jsonb(t)->>'bill_to_name' AS bill_to_name, to_jsonb(t)->>'bill_to_address' AS bill_to_address,
               to_jsonb(t)->>'bill_to_tax_id' AS bill_to_tax_id, to_jsonb(t)->>'bill_to_branch' AS bill_to_branch,
               ${ymdSql('t.vendor_invoice_date')} AS vendor_invoice_date, t.linked_ap_doc_no,
               w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
               ri.doc_no AS ref_im_doc_no, ${ymdSql('ri.doc_date')} AS ref_im_doc_date,
               ${hasPo ? `po.doc_no AS po_doc_no, ${ymdSql('po.doc_date')} AS po_doc_date, po.created_by AS po_created_by` : `NULL AS po_doc_no, NULL AS po_doc_date, NULL AS po_created_by`},
               v.vendor_name_en, v.tax_id AS v_tax_id, to_jsonb(v)->>'tax_branch_code' AS v_branch, to_jsonb(a) AS v_addr
          FROM im_transaction t
          JOIN sa_module_document d ON d.id = t.doc_id
          LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
          LEFT JOIN im_transaction ri ON ri.id = t.ref_im_transaction_id
          ${hasPo ? 'LEFT JOIN po_transaction po ON po.id = t.ref_po_id' : ''}
          LEFT JOIN ap_vendor v ON v.id = t.vendor_id
          LEFT JOIN LATERAL (SELECT * FROM ap_vendor_address x WHERE x.vendor_id = t.vendor_id
                              ORDER BY (x.address_type = 'billing') DESC, x.is_default DESC, x.id LIMIT 1) a ON TRUE
         WHERE t.id = ANY($1::int[])`, [ids])).rows;
    const lines = (await db.query(`
        SELECT dt.header_id, dt.line_no, COALESCE(NULLIF(dt.item_code, ''), it.item_code) AS item_code,
               COALESCE(NULLIF(dt.item_name, ''), it.item_name_th) AS item_name, it.item_name_en, dt.description,
               (CASE WHEN (dt.conversion_factor <> 1 AND dt.uom_qty IS NOT NULL) THEN dt.uom_qty ELSE ABS(dt.qty) END)::float AS qty,
               COALESCE(CASE WHEN (dt.conversion_factor <> 1 AND dt.uom_qty IS NOT NULL) THEN COALESCE(dt.uom_unit_cost_fc, dt.uom_unit_cost) END,
                        dt.unit_cost_fc, dt.unit_cost, 0)::float AS price,
               COALESCE(dt.discount_percent, 0)::float AS discount_percent, dt.discount_amount::float AS disc_amount_entered,
               COALESCE(dt.vat_type, 'NOVAT') AS vat_type, COALESCE(dt.vat_rate, 0)::float AS vat_rate,
               u.uom_code, u.uom_name_th, u.uom_name_en, dt.lot_no, dt.serial_no,
               loc.location_code, loc.location_name, loc.location_name_en, ABS(dt.qty)::float AS base_qty,
               bu.uom_code AS base_uom_code, bu.uom_name_th AS base_uom_name_th, bu.uom_name_en AS base_uom_name_en
          FROM im_transaction_detail dt LEFT JOIN im_uom u ON u.id = dt.uom_id LEFT JOIN im_item it ON it.id = dt.item_id
          LEFT JOIN im_uom bu ON bu.id = it.base_uom_id
          LEFT JOIN im_location loc ON loc.id = dt.location_id
         WHERE dt.header_id = ANY($1::int[]) ORDER BY dt.header_id, dt.line_no, dt.id`, [ids])).rows;
    const branches = await loadBranches(db, heads.map(x => x.branch_id));
    const taxId = await companyTaxId(db);
    const base = await loadBaseCurrency(db);
    const curOf = (x) => s(x.currency_code) || base;
    const currencies = await loadCurrencies(db, heads.map(curOf));
    const users = await userNames(db, [...heads.map(x => x.created_by), ...heads.map(x => x.po_created_by)]);
    const qtyText = (q) => Number(q).toLocaleString('en-US', { maximumFractionDigits: 4 });
    const moneyText = (v) => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    for (const x of heads) {
      const rate = curOf(x) === base ? 1 : (num(x.exchange_rate) || 1);
      const bt = s(x.bill_to_name);
      const addr = bt ? null : thaiAddress(x.v_addr);
      const [btLine1, ...btRest] = s(x.bill_to_address).split(/\r?\n/);
      const code = bt ? s(x.bill_to_branch) : s(x.v_branch);
      const vTax = bt ? s(x.bill_to_tax_id) : s(x.v_tax_id);
      const ls = lines.filter(l => l.header_id === x.id).map((l, i) => {
        const vr = l.vat_type === 'NOVAT' ? 0 : l.vat_rate;
        const incl = x.price_includes_vat === true && vr > 0;
        const a = calcLineAmounts({ qty: l.qty, price: l.price, discountPercent: l.discount_percent, discountAmount: l.disc_amount_entered,
          vatRate: vr, priceIncludesVat: incl });
        const name = s(l.item_name), desc = s(l.description), nameEn = s(l.item_name_en) || name;
        const join = (n) => (n && desc && desc !== n ? `${n} ${desc}` : (n || desc));
        const unit = s(l.uom_name_th) || s(l.uom_code);
        const unitEn = s(l.uom_name_en) || unit;
        // ราคา/หน่วยบัญชี = มูลค่าหลังส่วนลด ไม่รวม VAT (สกุลเงินหลัก) ต่อหน่วยนับหลักของสินค้า
        const baseCost = l.base_qty ? round2(a.net * rate / l.base_qty) : 0;
        const baseUnit = s(l.base_uom_name_th) || s(l.base_uom_code);
        return {
          line_no: i + 1, item_code: s(l.item_code), item_name: name || desc, item_name_en: nameEn || desc, description: desc,
          item_desc: join(name), item_desc_en: join(nameEn),
          qty: l.qty, unit, unit_en: unitEn,
          qty_unit: `${qtyText(l.qty)} ${unit}`.trim(), qty_unit_en: `${qtyText(l.qty)} ${unitEn}`.trim(),
          warehouse_code: s(x.warehouse_code), warehouse_name: s(x.warehouse_name_th),
          base_qty: l.base_qty, base_unit: baseUnit, base_unit_cost: baseCost,
          base_cost_label: `(ราคา/หน่วยบัญชี  ${moneyText(baseCost)} )`,
          base_cost_label_en: `(Cost per ${s(l.base_uom_name_en) || baseUnit || 'base unit'}  ${moneyText(baseCost)} )`,
          location_code: s(l.location_code), location_name: s(l.location_name) || s(l.location_code),
          lot_no: s(l.lot_no), serial_no: s(l.serial_no), lot_serial: lotSerial(l),
          unit_price: incl ? round2(l.price * 100 / (100 + vr)) : l.price, discount_percent: l.discount_percent, discount_amount: a.discount,
          gross_amount: a.gross, amount: a.net, vat_rate: vr, vat_amount: a.vat, line_total: round2(a.net + a.vat),
          amount_lc: round2(a.net * rate), vat_amount_lc: round2(a.vat * rate),
        };
      });
      const gross = ls.reduce((t, l) => t + l.gross_amount, 0);
      const sub = ls.reduce((t, l) => t + l.amount, 0);
      const vat = ls.reduce((t, l) => t + l.vat_amount, 0);
      const subLc = ls.reduce((t, l) => t + l.amount_lc, 0);
      const vatLc = ls.reduce((t, l) => t + l.vat_amount_lc, 0);
      const T = { subtotal: gross, discount: gross - sub, beforeVat: sub, vat, total: sub + vat, vatRate: headerVatRate(ls), qty: ls.reduce((t, l) => t + l.qty, 0) };
      const L = { subtotal: round2(gross * rate), discount: round2(gross * rate) - subLc, beforeVat: subLc, vat: vatLc, total: subLc + vatLc };
      const br = branches.get(x.branch_id) || branches.get(0);
      out.set(`IM:${x.id}`, {
        sys_doc_type: x.sys_doc_type, ref_im_transaction_id: x.ref_im_transaction_id, ref_doc_text: s(x.ref_doc_text),
        header: {
          ...br, ...companyTaxFields(taxId, br),
          vendor_code: s(x.vendor_code), vendor_name: bt || s(x.vendor_name_th), vendor_name_en: bt || s(x.vendor_name_en) || s(x.vendor_name_th),
          vendor_address: bt ? s(x.bill_to_address).replace(/\s*\r?\n\s*/g, ' ') : addr.full,
          vendor_address1: bt ? s(btLine1) : addr.line1, vendor_address2: bt ? btRest.map(s).filter(Boolean).join(' ') : addr.line2,
          vendor_tax_id: vTax, vendor_branch_label: taxBranchTh(code), vendor_branch_label_en: taxBranchEn(code),
          vendor_tax_id_branch: [vTax, taxBranchTh(code)].filter(Boolean).join(' '),
          doc_no: s(x.doc_no), doc_date: x.doc_date, ...statusFields(x.status),
          doc_type_code: s(x.doc_code), doc_type_name: s(x.doc_name_thai), doc_type_name_en: s(x.doc_name_eng) || s(x.doc_name_thai),
          ref_no: s(x.ref_no), description: s(x.description), gl_doc_no: s(x.gl_doc_no),
          vendor_invoice_no: s(x.ref_no), vendor_invoice_date: x.vendor_invoice_date || '',
          po_doc_no: s(x.po_doc_no), po_doc_date: x.po_doc_date || '',
          po_ordered_by: users.get(s(x.po_created_by)) || s(x.po_created_by),
          ref_doc_no: s(x.ref_im_doc_no) || s(x.ref_doc_text), ref_doc_date: x.ref_im_doc_date || '',
          ap_doc_no: s(x.linked_ap_doc_no),
          warehouse_code: s(x.warehouse_code), warehouse_name: s(x.warehouse_name_th), warehouse_name_en: s(x.warehouse_name_en) || s(x.warehouse_name_th),
          prepared_by: users.get(s(x.created_by)) || s(x.created_by),
          ...currencyFields(currencies, curOf(x)), currency_code: curOf(x), exchange_rate: rate,
          line_count: ls.length,
          ...totalsFields(T, curOf(x), base, L),
        },
        lines: ls,
      });
    }
    return out;
  };
  const stripMeta = (m) => new Map([...m].map(([k, v]) => [k, { header: v.header, lines: v.lines }]));

  const VENDOR_DOC_FIELDS = [
    f('vendor_invoice_no', 'เลขที่ใบกำกับภาษี/ใบส่งของผู้ขาย', 'Vendor invoice / delivery no.', 'document'),
    f('vendor_invoice_date', 'วันที่ใบกำกับภาษีผู้ขาย', 'Vendor invoice date', 'document', 'date'),
    f('po_doc_no', 'เลขที่ใบสั่งซื้อ', 'Purchase order no.', 'document'),
    f('po_doc_date', 'วันที่ใบสั่งซื้อ', 'Purchase order date', 'document', 'date'),
    f('po_ordered_by', 'ผู้สั่งซื้อ (ผู้จัดทำใบสั่งซื้อ)', 'Ordered by (PO creator)', 'document'),
    f('ref_doc_no', 'เลขที่เอกสารรับที่อ้างอิง', 'Ref. receipt no.', 'document'),
    f('ref_doc_date', 'วันที่เอกสารรับที่อ้างอิง', 'Ref. receipt date', 'document', 'date'),
    f('ap_doc_no', 'เลขที่เอกสาร AP ที่สร้าง', 'Linked AP document no.', 'document'),
  ];

  // เฉพาะใบรับสินค้า: จำนวน+หน่วย, คลังรายบรรทัด (= คลังของเอกสาร), ราคา/หน่วยบัญชี (ใช้เป็นบรรทัดที่ 2 ใต้รายการได้)
  const RECEIPT_LINE_FIELDS = [
    f('qty_unit', 'จำนวน + หน่วย', 'Quantity + unit', 'line', 'text', 'L'),
    f('qty_unit_en', 'จำนวน + หน่วย (อังกฤษ)', 'Quantity + unit (EN)', 'line', 'text', 'L'),
    f('warehouse_code', 'รหัสคลัง', 'Warehouse code', 'line', 'text', 'L'),
    f('warehouse_name', 'คลัง', 'Warehouse', 'line', 'text', 'L'),
    f('base_qty', 'จำนวน (หน่วยหลัก)', 'Quantity (base unit)', 'line', 'qty', 'L'),
    f('base_unit', 'หน่วยหลัก', 'Base unit', 'line', 'text', 'L'),
    f('base_unit_cost', 'ราคา/หน่วยบัญชี (ต่อหน่วยหลัก สกุลเงินหลัก)', 'Cost per base unit (base currency)', 'line', 'money', 'L'),
    f('base_cost_label', '(ราคา/หน่วยบัญชี xxx )', '(Cost per base unit xxx ) TH', 'line', 'text', 'L'),
    f('base_cost_label_en', '(ราคา/หน่วยบัญชี xxx ) อังกฤษ', '(Cost per base unit xxx ) EN', 'line', 'text', 'L'),
  ];

  const GOODS_RECEIPT = {
    key: 'GOODS_RECEIPT',
    name_th: 'ใบรับสินค้า',
    name_en: 'Goods Receipt',
    party: 'vendor',
    menu: 'ImPrintGoodsReceiptScreen',
    docTypes: [{ module: 'IM', sys_module: '31', sys_doc_types: ['10', '11', '12', '13', '14'] }],
    fields: [...COMPANY_FIELDS, ...VENDOR_FIELDS, ...DOC_FIELDS, ...VENDOR_DOC_FIELDS, ...MONEY_TOTAL_FIELDS, ...PRINT_FIELDS,
      ...ITEM_LINE_FIELDS, ...PRICE_LINE_FIELDS, ...RECEIPT_LINE_FIELDS],
    // '12' รับของแล้วรอใบแจ้งหนี้ (Received) พิมพ์ใบรับสินค้าได้
    listDocs: (db, opts) => imListDocs(db, opts, { party: 'vendor', statuses: ['Posted', 'Received'] }),
    loadDocs: async (db, keys) => stripMeta(await loadVendorDocs(db, imIdsOf(keys))),
  };

  // ใบคืน/ลดหนี้-เพิ่มหนี้ผู้ขาย — มูลค่าเดิมจากเอกสารรับที่อ้างอิง ('15'/'16') เอกสารไม่อ้างอิง ('20'/'25') มูลค่าเดิมว่าง
  const PURCHASE_RETURN = {
    key: 'PURCHASE_RETURN',
    name_th: 'ใบคืนสินค้า / ใบลดหนี้-เพิ่มหนี้ผู้ขาย',
    name_en: 'Purchase Return / Vendor Credit-Debit Note',
    party: 'vendor',
    menu: 'ImPrintPurchaseReturnScreen',
    docTypes: [{ module: 'IM', sys_module: '31', sys_doc_types: ['15', '16', '20', '25'] }],
    fields: [...COMPANY_FIELDS, ...VENDOR_FIELDS, ...DOC_FIELDS, ...VENDOR_DOC_FIELDS, ...ORIG_FIELDS('เอกสารรับ'), ...MONEY_TOTAL_FIELDS,
      ...PRINT_FIELDS, ...ITEM_LINE_FIELDS, ...PRICE_LINE_FIELDS],
    listDocs: (db, opts) => imListDocs(db, opts, { party: 'vendor', statuses: ['Posted'] }),
    loadDocs: async (db, keys) => {
      const docs = await loadVendorDocs(db, imIdsOf(keys));
      const refIds = [...new Set([...docs.values()].map(d => d.ref_im_transaction_id).filter(Boolean))];
      const refs = await loadVendorDocs(db, refIds);
      const out = new Map();
      for (const [k, d] of docs) {
        const ref = d.ref_im_transaction_id ? refs.get(`IM:${d.ref_im_transaction_id}`) : null;
        const isDebit = d.sys_doc_type === '25';
        out.set(k, { header: { ...d.header, ...origFields(d.header, ref?.header, isDebit, 'vendor') }, lines: d.lines });
      }
      return out;
    },
  };

  // ม.86/9-86/10: มูลค่าตามเอกสารเดิม / มูลค่าที่ถูกต้อง / ผลต่าง / VAT ของผลต่าง — ไม่มีเอกสารเดิมในระบบ = มูลค่าเดิม/ที่ถูกต้องว่าง
  const origFields = (hd, orig, isDebit, side) => {
    const diff = round2(num(hd.before_vat));
    const origAmt = orig ? round2(num(orig.before_vat)) : null;
    return {
      cn_dn_title: isDebit ? 'ใบเพิ่มหนี้' : (side === 'vendor' ? 'ใบคืนสินค้า/ใบลดหนี้' : 'ใบลดหนี้'),
      cn_dn_title_en: isDebit ? 'Debit Note' : (side === 'vendor' ? 'Goods Return / Credit Note' : 'Credit Note'),
      orig_doc_no: orig ? s(orig.doc_no) : s(hd.ref_doc_no), orig_doc_date: orig ? orig.doc_date : (hd.ref_doc_date || ''),
      orig_amount: origAmt, correct_amount: origAmt === null ? null : round2(isDebit ? origAmt + diff : origAmt - diff),
      diff_amount: diff, diff_vat: round2(num(hd.vat_amount)), diff_total: round2(num(hd.total_amount)), reason: s(hd.description),
    };
  };
  const imIdsOf = (keys) => keys.filter(k => k.startsWith('IM:')).map(k => Number(k.split(':')[1])).filter(Boolean);

  // ── ใบลดหนี้ / ใบเพิ่มหนี้ลูกค้า ─────────────────────────────────────────────
  // ข้อมูลหลักใช้ตัวโหลดเดียวกับใบกำกับภาษี (SALES_INVOICE.loadDocs) + มูลค่าเดิมจากใบกำกับที่อ้างอิง:
  //   IM '35' = ใบส่งสินค้าเดิม (ref_im_transaction_id) / AR = ใบแจ้งหนี้ที่ตัดชำระ (ar_transaction_apply 'invoice'/'dn_ref')
  //   ไม่มีการอ้างอิงในระบบ = ใช้เลขที่อ้างอิงที่พิมพ์ไว้ (ref_doc_no) มูลค่าเดิมว่าง
  const AR_DEBIT = ['30', '35'];
  const SALES_CN_DN = {
    key: 'SALES_CN_DN',
    name_th: 'ใบลดหนี้ / ใบเพิ่มหนี้ (ลูกค้า)',
    name_en: 'Credit / Debit Note (Customer)',
    party: 'customer',
    menu: 'ImPrintSalesCnDnScreen',
    docTypes: [
      { module: 'IM', sys_module: '31', sys_doc_types: ['35', '40', '45'] },
      { module: 'AR', sys_module: '11', sys_doc_types: ['30', '35', '50', '55'] },
    ],
    get fields() {
      const skip = new Set(['receipt', 'payment', 'deposit']);
      return [...SALES_INVOICE.fields.filter(x => !skip.has(x.group)), ...ORIG_FIELDS('ใบกำกับภาษี')];
    },
    listDocs: (db, opts) => salesListDocs(db, opts, ['Posted']),
    loadDocs: async (db, keys) => {
      const docs = await SALES_INVOICE.loadDocs(db, keys);
      const imIds = imIdsOf(keys);
      const arIds = keys.filter(k => k.startsWith('AR:')).map(k => Number(k.split(':')[1])).filter(Boolean);
      const meta = new Map();
      if (imIds.length) {
        for (const r of (await db.query(`
            SELECT t.id, d.sys_doc_type, t.ref_im_transaction_id FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.id = ANY($1::int[])`, [imIds])).rows) {
          meta.set(`IM:${r.id}`, { debit: r.sys_doc_type === '45', refs: r.ref_im_transaction_id ? [`IM:${r.ref_im_transaction_id}`] : [] });
        }
      }
      if (arIds.length) {
        const rows = (await db.query(`
            SELECT t.id, d.sys_doc_type,
                   ARRAY(SELECT DISTINCT a.applied_to_id FROM ar_transaction_apply a
                          WHERE a.transaction_id = t.id AND a.apply_type IN ('invoice', 'dn_ref') AND a.applied_to_id IS NOT NULL) AS refs
              FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = ANY($1::int[])`, [arIds])).rows;
        for (const r of rows) meta.set(`AR:${r.id}`, { debit: AR_DEBIT.includes(r.sys_doc_type), refs: (r.refs || []).map(id => `AR:${id}`) });
      }
      const refKeys = [...new Set([...meta.values()].flatMap(m => m.refs))];
      const origs = refKeys.length ? await SALES_INVOICE.loadDocs(db, refKeys) : new Map();
      const out = new Map();
      for (const [k, d] of docs) {
        const m = meta.get(k) || { debit: false, refs: [] };
        const os = m.refs.map(r => origs.get(r)).filter(Boolean).map(o => o.header);
        // หลายใบกำกับ: รวมมูลค่า เลขที่คั่นด้วย , วันที่ = ใบล่าสุด
        const orig = os.length ? {
          doc_no: os.map(o => o.doc_no).join(', '), doc_date: os.map(o => o.doc_date).sort().pop(),
          before_vat: os.reduce((t, o) => t + num(o.before_vat), 0),
        } : null;
        out.set(k, { header: { ...d.header, ...origFields(d.header, orig, m.debit, 'customer') }, lines: d.lines });
      }
      return out;
    },
  };

  // ── ใบเบิก / ใบโอน / ใบปรับยอด / เบิก-รับผลิต (เอกสารภายใน) ─────────────────────
  // ต้นทุน = มูลค่าที่ลงคลัง (total_value_lc, สกุลเงินหลัก) — เอกสารร่างยังไม่มีต้นทุน = 0
  const STOCK_MOVEMENT = {
    key: 'STOCK_MOVEMENT',
    name_th: 'ใบเบิก / ใบโอน / ใบปรับยอด / เบิก-รับผลิต',
    name_en: 'Issue / Transfer / Adjustment / Production Slip',
    party: 'warehouse',
    menu: 'ImPrintStockMovementScreen',
    allowDraft: true,
    docTypes: [{ module: 'IM', sys_module: '31', sys_doc_types: ['60', '70', '80', '90', '95'] }],
    fields: [
      ...COMPANY_FIELDS, ...DOC_FIELDS,
      f('to_warehouse_code', 'รหัสคลังปลายทาง', 'Destination warehouse code', 'document'),
      f('to_warehouse_name', 'คลังปลายทาง', 'Destination warehouse', 'document'),
      f('to_warehouse_name_en', 'คลังปลายทาง (อังกฤษ)', 'Destination warehouse (EN)', 'document'),
      f('mo_doc_no', 'เลขที่ใบสั่งผลิต', 'Production order no.', 'document'),
      f('mo_doc_date', 'วันที่ใบสั่งผลิต', 'Production order date', 'document', 'date'),
      f('total_qty', 'จำนวนรวม', 'Total quantity', 'total', 'qty'),
      f('total_cost', 'มูลค่าต้นทุนรวม', 'Total cost', 'total', 'money'),
      f('base_currency_code', 'สกุลเงินหลัก', 'Base currency', 'total'),
      f('line_count', 'จำนวนรายการ', 'Line count', 'total', 'number'),
      ...PRINT_FIELDS, DRAFT_FIELD,
      ...ITEM_LINE_FIELDS,
      f('to_location_code', 'รหัสตำแหน่งปลายทาง', 'Destination location code', 'line', 'text', 'L'),
      f('to_location_name', 'ตำแหน่งปลายทาง', 'Destination location', 'line', 'text', 'L'),
      f('adjust_sign', 'เพิ่ม/ลด (+/-)', 'Increase/decrease (+/-)', 'line', 'text', 'L'),
      f('signed_qty', 'จำนวน (มีเครื่องหมาย)', 'Signed quantity', 'line', 'qty', 'L'),
      f('system_qty', 'ยอดตามระบบ (ปรับยอด)', 'System quantity (adjustment)', 'line', 'qty', 'L'),
      f('counted_qty', 'ยอดตรวจนับ (ปรับยอด)', 'Counted quantity (adjustment)', 'line', 'qty', 'L'),
      f('unit_cost', 'ต้นทุนต่อหน่วย', 'Unit cost', 'line', 'money', 'L'),
      f('total_cost', 'มูลค่าต้นทุน', 'Cost value', 'line', 'money', 'L'),
      f('account_code', 'รหัสบัญชีค่าใช้จ่าย (ใบเบิก)', 'Expense account code (issue)', 'line', 'text', 'L'),
      f('account_name', 'ชื่อบัญชีค่าใช้จ่าย', 'Expense account name', 'line', 'text', 'L'),
    ],
    listDocs: (db, opts) => imListDocs(db, opts, { party: 'warehouse', statuses: ['Posted'], draftStatuses: ['Draft', 'Pending'] }),
    loadDocs: async (db, keys) => {
      const ids = imIdsOf(keys);
      const out = new Map();
      if (!ids.length) return out;
      const hasMo = await tableExists(db, 'mo_header');
      const heads = (await db.query(`
          SELECT t.id, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status, t.ref_no, t.description, t.branch_id, t.created_by, t.gl_doc_no,
                 d.doc_code, d.doc_name_thai, d.doc_name_eng, d.sys_doc_type,
                 w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                 tw.warehouse_code AS to_wh_code, tw.warehouse_name_th AS to_wh_name, tw.warehouse_name_en AS to_wh_name_en,
                 ${hasMo ? `mo.doc_no AS mo_doc_no, ${ymdSql('mo.doc_date')} AS mo_doc_date` : 'NULL AS mo_doc_no, NULL AS mo_doc_date'}
            FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
            LEFT JOIN im_warehouse tw ON tw.id = t.to_warehouse_id
            ${hasMo ? 'LEFT JOIN mo_header mo ON mo.id = t.ref_mo_id' : ''}
           WHERE t.id = ANY($1::int[])`, [ids])).rows;
      const lines = (await db.query(`
          SELECT dt.header_id, dt.line_no, COALESCE(NULLIF(dt.item_code, ''), it.item_code) AS item_code,
                 COALESCE(NULLIF(dt.item_name, ''), it.item_name_th) AS item_name, it.item_name_en, dt.description,
                 dt.qty::float AS raw_qty, dt.uom_qty::float AS uom_qty, COALESCE(dt.conversion_factor, 1)::float AS cf,
                 dt.system_qty::float AS system_qty, dt.counted_qty::float AS counted_qty,
                 COALESCE(dt.total_value_lc, 0)::float AS value_lc,
                 u.uom_code, u.uom_name_th, u.uom_name_en, dt.lot_no, dt.serial_no,
                 loc.location_code, loc.location_name, tl.location_code AS to_loc_code, tl.location_name AS to_loc_name,
                 ga.account_code, ga.account_name_thai AS account_name, ga.account_name_eng AS account_name_en
            FROM im_transaction_detail dt LEFT JOIN im_uom u ON u.id = dt.uom_id LEFT JOIN im_item it ON it.id = dt.item_id
            LEFT JOIN im_location loc ON loc.id = dt.location_id
            LEFT JOIN im_location tl ON tl.id = dt.to_location_id
            LEFT JOIN gl_account ga ON ga.id = (to_jsonb(dt)->>'gl_account_id')::int
           WHERE dt.header_id = ANY($1::int[]) ORDER BY dt.header_id, dt.line_no, dt.id`, [ids])).rows;
      const branches = await loadBranches(db, heads.map(x => x.branch_id));
      const taxId = await companyTaxId(db);
      const base = await loadBaseCurrency(db);
      const users = await userNames(db, heads.map(x => x.created_by));
      for (const x of heads) {
        const ls = lines.filter(l => l.header_id === x.id).map((l, i) => {
          // หน่วยตามที่กรอก (uom_qty) เมื่อไม่ใช่หน่วยหลัก — เครื่องหมายตามจำนวนในคลัง (ปรับยอด + / -)
          const qty = l.cf !== 1 && l.uom_qty !== null ? Math.abs(l.uom_qty) : Math.abs(num(l.raw_qty));
          const cost = Math.abs(l.value_lc);
          const name = s(l.item_name), desc = s(l.description), nameEn = s(l.item_name_en) || name;
          const join = (n) => (n && desc && desc !== n ? `${n} ${desc}` : (n || desc));
          const neg = num(l.raw_qty) < 0;
          return {
            line_no: i + 1, item_code: s(l.item_code), item_name: name || desc, item_name_en: nameEn || desc, description: desc,
            item_desc: join(name), item_desc_en: join(nameEn),
            qty, signed_qty: neg ? -qty : qty, adjust_sign: x.sys_doc_type === '80' ? (neg ? '-' : '+') : '',
            unit: s(l.uom_name_th) || s(l.uom_code), unit_en: s(l.uom_name_en) || s(l.uom_name_th) || s(l.uom_code),
            location_code: s(l.location_code), location_name: s(l.location_name) || s(l.location_code),
            to_location_code: s(l.to_loc_code), to_location_name: s(l.to_loc_name) || s(l.to_loc_code),
            lot_no: s(l.lot_no), serial_no: s(l.serial_no), lot_serial: lotSerial(l),
            system_qty: l.system_qty, counted_qty: l.counted_qty,
            unit_cost: qty ? round2(cost / qty) : 0, total_cost: round2(cost),
            account_code: s(l.account_code), account_name: s(l.account_name),
          };
        });
        const br = branches.get(x.branch_id) || branches.get(0);
        out.set(`IM:${x.id}`, {
          header: {
            ...br, ...companyTaxFields(taxId, br),
            doc_no: s(x.doc_no), doc_date: x.doc_date, ...statusFields(x.status),
            doc_type_code: s(x.doc_code), doc_type_name: s(x.doc_name_thai), doc_type_name_en: s(x.doc_name_eng) || s(x.doc_name_thai),
            ref_no: s(x.ref_no), description: s(x.description), gl_doc_no: s(x.gl_doc_no),
            warehouse_code: s(x.warehouse_code), warehouse_name: s(x.warehouse_name_th), warehouse_name_en: s(x.warehouse_name_en) || s(x.warehouse_name_th),
            to_warehouse_code: s(x.to_wh_code), to_warehouse_name: s(x.to_wh_name), to_warehouse_name_en: s(x.to_wh_name_en) || s(x.to_wh_name),
            mo_doc_no: s(x.mo_doc_no), mo_doc_date: x.mo_doc_date || '',
            prepared_by: users.get(s(x.created_by)) || s(x.created_by),
            total_qty: ls.reduce((t, l) => t + l.qty, 0), total_cost: round2(ls.reduce((t, l) => t + l.total_cost, 0)),
            base_currency_code: base, line_count: ls.length,
          },
          lines: ls,
        });
      }
      return out;
    },
  };

  return { GOODS_RECEIPT, PURCHASE_RETURN, SALES_CN_DN, STOCK_MOVEMENT };
};
