// แหล่งข้อมูลพิมพ์ของเอกสาร PO (2026-12-23)
//   PURCHASE_ORDER   ใบสั่งซื้อ   PO 10 — อนุมัติแล้วขึ้นไป (Approved / รับบางส่วน / รับครบ / ปิด)
//                    ร่าง / รออนุมัติ พิมพ์ได้แบบมีลายน้ำ "ร่าง" ไม่นับครั้งพิมพ์
//   PURCHASE_REQUISITION ใบขอซื้อ PO 05 — key "PR:id" (ตาราง pr_transaction) ฟอร์มอยู่ในโมดูล PO
//                    อนุมัติแล้วขึ้นไป (Approved / แปลงบางส่วน / แปลงครบ / ปิด) ร่าง/รออนุมัติพิมพ์ได้แบบลายน้ำ
// helper ร่วมส่งมาจาก utils/printDataSources.js (หลีกเลี่ยง require วนกัน)

const { ensurePoPriceColumns } = require('./vatCalc');

module.exports = (h) => {
  const {
    f, COMPANY_FIELDS, PRINT_FIELDS, ymdSql, num, round2, s, calcLineAmounts, thaiAddress,
    loadBranches, companyTaxFields, taxBranchTh, taxBranchEn, userDisplayName, loadCurrencies, loadBaseCurrency, currencyFields,
    totalsFields, headerVatRate, docCond, limitSql, withCurrency, loadApprovers, approverFields,
  } = h;

  const PRINT_STATUSES = ['Approved', 'PartiallyReceived', 'FullyReceived', 'Closed'];
  const DRAFT_STATUSES = ['Draft', 'Submitted'];
  const STATUS_TH = { Draft: 'ร่าง', Submitted: 'รออนุมัติ', Approved: 'อนุมัติแล้ว', PartiallyReceived: 'รับบางส่วน', FullyReceived: 'รับครบแล้ว', Closed: 'ปิดแล้ว' };
  const STATUS_EN = { Draft: 'Draft', Submitted: 'Pending approval', Approved: 'Approved', PartiallyReceived: 'Partially received', FullyReceived: 'Fully received', Closed: 'Closed' };

  const creditFields = (months, days) => ({
    credit_days: days || 0,
    credit_term: months || days ? `เครดิต${months ? ` ${months} เดือน` : ''}${days ? ` ${days} วัน` : ''}` : 'เงินสด',
    credit_term_en: months || days
      ? `Credit${months ? ` ${months} month${months === 1 ? '' : 's'}` : ''}${days ? ` ${days} day${days === 1 ? '' : 's'}` : ''}` : 'Cash',
  });

  const PURCHASE_ORDER = {
    key: 'PURCHASE_ORDER',
    name_th: 'ใบสั่งซื้อ',
    name_en: 'Purchase Order',
    party: 'vendor',
    menu: 'PoPrintPurchaseOrderScreen',
    allowDraft: true,
    docTypes: [{ module: 'PO', sys_module: '51', sys_doc_types: ['10'] }],
    fields: [
      ...COMPANY_FIELDS,
      f('vendor_code', 'รหัสผู้ขาย', 'Vendor code', 'vendor'),
      f('vendor_name', 'ชื่อผู้ขาย', 'Vendor name', 'vendor'),
      f('vendor_name_en', 'ชื่อผู้ขาย (อังกฤษ)', 'Vendor name (EN)', 'vendor'),
      f('vendor_address', 'ที่อยู่ผู้ขาย', 'Vendor address', 'vendor'),
      f('vendor_address1', 'ที่อยู่ผู้ขาย บรรทัด 1', 'Vendor address line 1', 'vendor'),
      f('vendor_address2', 'ที่อยู่ผู้ขาย บรรทัด 2', 'Vendor address line 2', 'vendor'),
      f('vendor_address3', 'ที่อยู่ผู้ขาย บรรทัด 3 (โทร. โทรศัพท์, มือถือ)', 'Vendor address line 3 (Tel.)', 'vendor'),
      f('vendor_address3_en', 'ที่อยู่ผู้ขาย บรรทัด 3 (Tel.) อังกฤษ', 'Vendor address line 3 (Tel., EN)', 'vendor'),
      f('vendor_phones', 'โทรศัพท์ผู้ขาย', 'Vendor phone', 'vendor'),
      f('vendor_contact_name', 'ผู้ติดต่อของผู้ขาย', 'Vendor contact person', 'vendor'),
      f('vendor_tax_id', 'เลขประจำตัวผู้เสียภาษีผู้ขาย', 'Vendor tax ID', 'vendor'),
      f('vendor_branch_label', 'สำนักงานใหญ่/สาขาที่ xxxxx (ผู้ขาย)', 'Head office/Branch xxxxx (vendor)', 'vendor'),
      f('vendor_branch_label_en', 'สำนักงานใหญ่/สาขาที่ (ผู้ขาย) อังกฤษ', 'Head office/Branch (vendor, EN)', 'vendor'),
      f('vendor_tax_id_branch', 'เลขผู้เสียภาษี + สาขา (ผู้ขาย)', 'Tax ID + branch (vendor)', 'vendor'),
      f('doc_no', 'เลขที่ใบสั่งซื้อ', 'PO no.', 'document'),
      f('doc_date', 'วันที่ใบสั่งซื้อ', 'PO date', 'document', 'date'),
      f('doc_type_code', 'รหัสประเภทเอกสาร', 'Doc type code', 'document'),
      f('doc_type_name', 'ชื่อประเภทเอกสาร', 'Doc type name', 'document'),
      f('doc_type_name_en', 'ชื่อประเภทเอกสาร (อังกฤษ)', 'Doc type name (EN)', 'document'),
      f('status_label', 'สถานะเอกสาร', 'Document status', 'document'),
      f('status_label_en', 'สถานะเอกสาร (อังกฤษ)', 'Document status (EN)', 'document'),
      f('description', 'หมายเหตุ', 'Remark', 'document'),
      f('delivery_date', 'วันที่ต้องการรับสินค้า', 'Required delivery date', 'document', 'date'),
      f('due_date', 'วันครบกำหนดชำระ', 'Payment due date', 'document', 'date'),
      f('credit_term', 'เงื่อนไขการชำระ (เครดิต x วัน)', 'Payment term', 'document'),
      f('credit_term_en', 'เงื่อนไขการชำระ (อังกฤษ)', 'Payment term (EN)', 'document'),
      f('credit_days', 'จำนวนวันเครดิต', 'Credit days', 'document', 'number'),
      f('warehouse_code', 'รหัสคลังที่รับสินค้า', 'Receiving warehouse code', 'document'),
      f('warehouse_name', 'คลังที่รับสินค้า', 'Receiving warehouse', 'document'),
      f('warehouse_name_en', 'คลังที่รับสินค้า (อังกฤษ)', 'Receiving warehouse (EN)', 'document'),
      f('pr_doc_no', 'เลขที่ใบขอซื้อ', 'Purchase requisition no.', 'document'),
      f('pr_doc_date', 'วันที่ใบขอซื้อ', 'Purchase requisition date', 'document', 'date'),
      f('prepared_by', 'ผู้จัดทำ', 'Prepared by', 'document'),
      f('approver_code', 'รหัสผู้อนุมัติ', 'Approver code', 'document'),
      f('approver_name', 'ชื่อผู้อนุมัติ', 'Approver name', 'document'),
      f('approve_date', 'วันที่อนุมัติ', 'Approval date', 'document', 'date'),
      f('draft_label', 'ร่าง (ว่างเมื่ออนุมัติแล้ว)', 'Draft label (blank when approved)', 'print'),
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
      ...PRINT_FIELDS,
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
      f('qty_unit', 'จำนวน + หน่วย', 'Quantity + unit', 'line', 'text', 'L'),
      f('line_delivery_date', 'วันที่ต้องการรับ (บรรทัด)', 'Line delivery date', 'line', 'date', 'L'),
      f('unit_price', 'ราคาต่อหน่วย', 'Unit price', 'line', 'money', 'L'),
      f('discount_percent', 'ส่วนลด %', 'Discount %', 'line', 'number', 'L'),
      f('discount_text', 'ส่วนลด (เช่น 5%)', 'Discount (e.g. 5%)', 'line', 'text', 'L'),
      f('discount_amount', 'ส่วนลด (จำนวนเงิน)', 'Discount amount', 'line', 'money', 'L'),
      f('amount', 'จำนวนเงิน', 'Amount', 'line', 'money', 'L'),
      f('vat_rate', 'อัตราภาษี (%)', 'VAT rate (%)', 'line', 'number', 'L'),
      f('vat_amount', 'ภาษี', 'VAT', 'line', 'money', 'L'),
      f('line_total', 'จำนวนเงินรวมภาษี', 'Amount incl. VAT', 'line', 'money', 'L'),
    ],

    listDocs: async (db, opts) => {
      await ensurePoPriceColumns(db);
      const st = [...PRINT_STATUSES, ...(opts.includeDraft ? DRAFT_STATUSES : [])];
      const p = [opts.docIds, st];
      const rows = (await db.query(`
          SELECT 'PO:' || t.id AS key, 'PO' AS module, t.id, d.doc_code, d.sys_doc_type, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status,
                 t.vendor_code AS customer_code, t.vendor_name_th AS customer_name,
                 COALESCE(NULLIF(v.vendor_name_en, ''), t.vendor_name_th) AS customer_name_en,
                 COALESCE(t.total_amount_lc, 0)::float / COALESCE(NULLIF(t.exchange_rate, 0), 1)::float AS total_amount, t.currency_code
            FROM po_transaction t JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN ap_vendor v ON v.id = t.vendor_id
           WHERE t.doc_id = ANY($1::int[]) AND t.status = ANY($2::text[]) ${docCond(p, 't', 'PO', opts)}
           ORDER BY t.doc_date, t.doc_no${limitSql(opts.keys, opts.limit)}`, p)).rows;
      return (await withCurrency(db, rows)).map(r => ({ ...r, is_draft: DRAFT_STATUSES.includes(r.status) }));
    },

    loadDocs: async (db, keys) => {
      const ids = keys.filter(k => k.startsWith('PO:')).map(k => Number(k.split(':')[1])).filter(Boolean);
      const out = new Map();
      if (!ids.length) return out;
      await ensurePoPriceColumns(db);
      const heads = (await db.query(`
          SELECT t.id, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status, t.description, t.currency_code,
                 t.exchange_rate::float AS exchange_rate, t.price_includes_vat, t.branch_id, t.created_by, t.approved_by,
                 ${ymdSql('t.approved_at')} AS approved_date, ${ymdSql('t.delivery_date')} AS delivery_date, ${ymdSql('t.due_date')} AS due_date,
                 t.credit_term_months, t.credit_term_days, t.vendor_id, t.vendor_code, t.vendor_name_th,
                 d.doc_code, d.doc_name_thai, d.doc_name_eng,
                 w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                 pr.doc_no AS pr_doc_no, ${ymdSql('pr.doc_date')} AS pr_doc_date,
                 v.vendor_name_en, v.tax_id AS v_tax_id, to_jsonb(v)->>'tax_branch_code' AS v_branch, to_jsonb(a) AS v_addr,
                 ct.contact_name, ct.phone, ct.mobile
            FROM po_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
            LEFT JOIN pr_transaction pr ON pr.id = t.ref_pr_id
            LEFT JOIN ap_vendor v ON v.id = t.vendor_id
            LEFT JOIN LATERAL (SELECT * FROM ap_vendor_address x WHERE x.vendor_id = t.vendor_id
                                ORDER BY (x.address_type = 'billing') DESC, x.is_default DESC, x.id LIMIT 1) a ON TRUE
            LEFT JOIN LATERAL (SELECT * FROM ap_vendor_contact c WHERE c.vendor_id = t.vendor_id
                                ORDER BY c.is_default DESC NULLS LAST, c.id LIMIT 1) ct ON TRUE
           WHERE t.id = ANY($1::int[])`, [ids])).rows;
      const lines = (await db.query(`
          SELECT dt.header_id, dt.line_no, COALESCE(NULLIF(dt.item_code, ''), it.item_code) AS item_code,
                 COALESCE(NULLIF(dt.item_name, ''), it.item_name_th) AS item_name, it.item_name_en, dt.description,
                 COALESCE(dt.qty_ordered, 0)::float AS qty, COALESCE(dt.unit_price_fc, 0)::float AS price,
                 COALESCE(dt.discount_percent, 0)::float AS discount_percent,
                 COALESCE(dt.vat_type, 'NOVAT') AS vat_type, COALESCE(dt.vat_rate, 0)::float AS vat_rate,
                 ${ymdSql('dt.delivery_date')} AS delivery_date, u.uom_code, u.uom_name_th, u.uom_name_en
            FROM po_transaction_detail dt LEFT JOIN im_uom u ON u.id = dt.uom_id LEFT JOIN im_item it ON it.id = dt.item_id
           WHERE dt.header_id = ANY($1::int[]) ORDER BY dt.header_id, dt.line_no, dt.id`, [ids])).rows;
      const branches = await loadBranches(db, heads.map(x => x.branch_id));
      const taxId = s((await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0]?.tax_id_number);
      const base = await loadBaseCurrency(db);
      const curOf = (x) => s(x.currency_code) || base;
      const currencies = await loadCurrencies(db, heads.map(curOf));
      const approvers = await loadApprovers(db, 'PO', heads.map(x => x.id));
      const names = [...new Set(heads.flatMap(x => [s(x.created_by), s(x.approved_by)]).filter(Boolean))];
      const users = new Map(names.length ? (await db.query(`SELECT user_name, first_name, last_name FROM sa_user WHERE user_name = ANY($1::text[])`, [names]))
        .rows.map(u => [u.user_name, userDisplayName(u)]) : []);
      const qtyText = (q) => Number(q).toLocaleString('en-US', { maximumFractionDigits: 4 });

      for (const x of heads) {
        const rate = curOf(x) === base ? 1 : (num(x.exchange_rate) || 1);
        const addr = thaiAddress(x.v_addr);
        const code = s(x.v_branch);
        const vTax = s(x.v_tax_id);
        const phones = [s(x.phone), s(x.mobile)].filter(Boolean).join(', ');
        const ls = lines.filter(l => l.header_id === x.id).map((l, i) => {
          const vr = l.vat_type === 'NOVAT' ? 0 : l.vat_rate;
          const incl = x.price_includes_vat === true && vr > 0;
          const a = calcLineAmounts({ qty: l.qty, price: l.price, discountPercent: l.discount_percent, vatRate: vr, priceIncludesVat: incl });
          const name = s(l.item_name), desc = s(l.description), nameEn = s(l.item_name_en) || name;
          const join = (n) => (n && desc && desc !== n ? `${n} ${desc}` : (n || desc));
          const unit = s(l.uom_name_th) || s(l.uom_code);
          return {
            line_no: i + 1, item_code: s(l.item_code), item_name: name || desc, item_name_en: nameEn || desc, description: desc,
            item_desc: join(name), item_desc_en: join(nameEn),
            qty: l.qty, unit, unit_en: s(l.uom_name_en) || s(l.uom_name_th) || s(l.uom_code),
            qty_unit: `${qtyText(l.qty)} ${unit}`.trim(), line_delivery_date: l.delivery_date || '',
            unit_price: incl ? round2(l.price * 100 / (100 + vr)) : l.price,
            discount_percent: l.discount_percent, discount_text: l.discount_percent ? `${qtyText(l.discount_percent)}%` : '',
            discount_amount: a.discount, gross_amount: a.gross, amount: a.net, vat_rate: vr, vat_amount: a.vat, line_total: round2(a.net + a.vat),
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
        // ผู้อนุมัติ: คิวอนุมัติ (doc_approval 'PO') — ไม่มีคิว = approved_by ของเอกสาร
        const ap = approvers.get(x.id) || (s(x.approved_by)
          ? { codes: [s(x.approved_by)], names: [users.get(s(x.approved_by)) || s(x.approved_by)], date: x.approved_date || '' } : null);
        out.set(`PO:${x.id}`, {
          header: {
            ...br, ...companyTaxFields(taxId, br),
            vendor_code: s(x.vendor_code), vendor_name: s(x.vendor_name_th), vendor_name_en: s(x.vendor_name_en) || s(x.vendor_name_th),
            vendor_address: addr.full, vendor_address1: addr.line1, vendor_address2: addr.line2,
            vendor_address3: phones ? `โทร. ${phones}` : '', vendor_address3_en: phones ? `Tel. ${phones}` : '',
            vendor_phones: phones, vendor_contact_name: s(x.contact_name),
            vendor_tax_id: vTax, vendor_branch_label: taxBranchTh(code), vendor_branch_label_en: taxBranchEn(code),
            vendor_tax_id_branch: [vTax, taxBranchTh(code)].filter(Boolean).join(' '),
            doc_no: s(x.doc_no), doc_date: x.doc_date,
            status_label: STATUS_TH[x.status] || s(x.status), status_label_en: STATUS_EN[x.status] || s(x.status),
            doc_type_code: s(x.doc_code), doc_type_name: s(x.doc_name_thai), doc_type_name_en: s(x.doc_name_eng) || s(x.doc_name_thai),
            description: s(x.description), delivery_date: x.delivery_date || '', due_date: x.due_date || '',
            ...creditFields(num(x.credit_term_months), num(x.credit_term_days)),
            warehouse_code: s(x.warehouse_code), warehouse_name: s(x.warehouse_name_th), warehouse_name_en: s(x.warehouse_name_en) || s(x.warehouse_name_th),
            pr_doc_no: s(x.pr_doc_no), pr_doc_date: x.pr_doc_date || '',
            prepared_by: users.get(s(x.created_by)) || s(x.created_by),
            ...approverFields(ap, ''),
            ...currencyFields(currencies, curOf(x)), currency_code: curOf(x), exchange_rate: rate,
            line_count: ls.length,
            ...totalsFields(T, curOf(x), base, L),
          },
          lines: ls,
        });
      }
      return out;
    },
  };

  // ── ใบขอซื้อ ──────────────────────────────────────────────────────────────
  const PR_PRINT = ['Approved', 'PartiallyConverted', 'FullyConverted', 'Closed'];
  const PR_STATUS_TH = { Draft: 'ร่าง', Submitted: 'รออนุมัติ', Approved: 'อนุมัติแล้ว', PartiallyConverted: 'สั่งซื้อบางส่วน', FullyConverted: 'สั่งซื้อครบแล้ว', Closed: 'ปิดแล้ว' };
  const PR_STATUS_EN = { Draft: 'Draft', Submitted: 'Pending approval', Approved: 'Approved', PartiallyConverted: 'Partially ordered', FullyConverted: 'Fully ordered', Closed: 'Closed' };
  const dimFields = [1, 2, 3, 4, 5].flatMap(i => [
    f(`dim${i}_code`, `มิติที่ ${i}: รหัส${i === 1 ? ' (ฝ่าย)' : i === 2 ? ' (แผนก)' : ''}`, `Dimension ${i} code`, 'document'),
    f(`dim${i}_name`, `มิติที่ ${i}: ชื่อ${i === 1 ? ' (ฝ่าย)' : i === 2 ? ' (แผนก)' : ''}`, `Dimension ${i} name`, 'document'),
  ]);

  const PURCHASE_REQUISITION = {
    key: 'PURCHASE_REQUISITION',
    name_th: 'ใบขอซื้อ',
    name_en: 'Purchase Requisition',
    party: 'requester',
    menu: 'PoPrintPurchaseRequisitionScreen',
    allowDraft: true,
    docTypes: [{ module: 'PO', sys_module: '51', sys_doc_types: ['05'] }],
    fields: [
      ...COMPANY_FIELDS,
      f('doc_no', 'เลขที่ใบขอซื้อ', 'PR no.', 'document'),
      f('doc_date', 'วันที่ขอซื้อ', 'PR date', 'document', 'date'),
      f('doc_type_code', 'รหัสประเภทเอกสาร', 'Doc type code', 'document'),
      f('doc_type_name', 'ชื่อประเภทเอกสาร', 'Doc type name', 'document'),
      f('doc_type_name_en', 'ชื่อประเภทเอกสาร (อังกฤษ)', 'Doc type name (EN)', 'document'),
      f('status_label', 'สถานะเอกสาร', 'Document status', 'document'),
      f('status_label_en', 'สถานะเอกสาร (อังกฤษ)', 'Document status (EN)', 'document'),
      f('description', 'หมายเหตุ', 'Remark', 'document'),
      f('requester_code', 'รหัสผู้ขอซื้อ', 'Requester code', 'document'),
      f('requester_name', 'ชื่อผู้ขอซื้อ', 'Requester name', 'document'),
      f('prepared_by', 'ผู้จัดทำ', 'Prepared by', 'document'),
      f('vendor_code', 'รหัสผู้ขายที่แนะนำ', 'Suggested vendor code', 'document'),
      f('vendor_name', 'ผู้ขายที่แนะนำ', 'Suggested vendor', 'document'),
      f('warehouse_code', 'รหัสคลัง', 'Warehouse code', 'document'),
      f('warehouse_name', 'คลัง', 'Warehouse', 'document'),
      f('warehouse_name_en', 'คลัง (อังกฤษ)', 'Warehouse (EN)', 'document'),
      f('doc_branch_code', 'รหัสสาขาของเอกสาร', 'Document branch code', 'document'),
      f('doc_branch_name', 'สาขาของเอกสาร', 'Document branch', 'document'),
      ...dimFields,
      f('approver_code', 'รหัสผู้อนุมัติ', 'Approver code', 'document'),
      f('approver_name', 'ชื่อผู้อนุมัติ', 'Approver name', 'document'),
      f('approve_date', 'วันที่อนุมัติ', 'Approval date', 'document', 'date'),
      f('draft_label', 'ร่าง (ว่างเมื่ออนุมัติแล้ว)', 'Draft label (blank when approved)', 'print'),
      f('currency_code', 'สกุลเงิน', 'Currency', 'document'),
      f('total_amount', 'มูลค่าประมาณการรวม', 'Estimated total', 'total', 'money'),
      f('total_qty', 'จำนวนรวม', 'Total quantity', 'total', 'qty'),
      f('line_count', 'จำนวนรายการ', 'Line count', 'total', 'number'),
      ...PRINT_FIELDS,
      f('line_no', 'ลำดับ', 'No.', 'line', 'number', 'L'),
      f('item_code', 'รหัสสินค้า', 'Item code', 'line', 'text', 'L'),
      f('item_name', 'ชื่อสินค้า', 'Item name', 'line', 'text', 'L'),
      f('item_name_en', 'ชื่อสินค้า (อังกฤษ)', 'Item name (EN)', 'line', 'text', 'L'),
      f('remark', 'หมายเหตุรายบรรทัด (เช่น รหัส-ชื่อผู้ต้องการ)', 'Line remark (e.g. requester code-name)', 'line', 'text', 'L'),
      f('qty', 'จำนวน', 'Quantity', 'line', 'qty', 'L'),
      f('unit', 'หน่วย', 'Unit', 'line', 'text', 'L'),
      f('unit_en', 'หน่วย (อังกฤษ)', 'Unit (EN)', 'line', 'text', 'L'),
      f('qty_unit', 'จำนวน + หน่วย', 'Quantity + unit', 'line', 'text', 'L'),
      f('unit_price', 'ราคาต่อหน่วย (ประมาณการ)', 'Estimated unit price', 'line', 'money', 'L'),
      f('amount', 'จำนวนเงิน (ประมาณการ)', 'Estimated amount', 'line', 'money', 'L'),
      f('needed_date', 'วันที่ต้องการ', 'Needed by', 'line', 'date', 'L'),
    ],

    listDocs: async (db, opts) => {
      const st = [...PR_PRINT, ...(opts.includeDraft ? DRAFT_STATUSES : [])];
      const p = [opts.docIds, st];
      const rows = (await db.query(`
          SELECT 'PR:' || t.id AS key, 'PR' AS module, t.id, d.doc_code, d.sys_doc_type, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status,
                 u.user_name AS customer_code,
                 NULLIF(TRIM(CONCAT_WS(' ', NULLIF(u.first_name, '.'), NULLIF(u.last_name, '.'))), '') AS customer_name,
                 NULLIF(TRIM(CONCAT_WS(' ', NULLIF(u.first_name, '.'), NULLIF(u.last_name, '.'))), '') AS customer_name_en,
                 (SELECT COALESCE(SUM(x.qty_requested * COALESCE(x.estimated_unit_cost, 0)), 0) FROM pr_transaction_detail x WHERE x.header_id = t.id)::float AS total_amount,
                 t.currency_code
            FROM pr_transaction t JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN sa_user u ON u.id = t.requested_by
           WHERE t.doc_id = ANY($1::int[]) AND t.status = ANY($2::text[]) ${docCond(p, 't', 'PR', opts)}
           ORDER BY t.doc_date, t.doc_no${limitSql(opts.keys, opts.limit)}`, p)).rows;
      return (await withCurrency(db, rows)).map(r => ({ ...r, is_draft: DRAFT_STATUSES.includes(r.status) }));
    },

    loadDocs: async (db, keys) => {
      const ids = keys.filter(k => k.startsWith('PR:')).map(k => Number(k.split(':')[1])).filter(Boolean);
      const out = new Map();
      if (!ids.length) return out;
      const heads = (await db.query(`
          SELECT t.id, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status, t.description, t.currency_code, t.branch_id, t.created_by,
                 t.vendor_code, t.vendor_name_th, d.doc_code, d.doc_name_thai, d.doc_name_eng,
                 u.user_name AS req_user, u.first_name AS req_first, u.last_name AS req_last,
                 w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, b.branch_code, b.branch_name_thai,
                 v1.value_code AS d1c, v1.value_name_thai AS d1n, v2.value_code AS d2c, v2.value_name_thai AS d2n,
                 v3.value_code AS d3c, v3.value_name_thai AS d3n, v4.value_code AS d4c, v4.value_name_thai AS d4n,
                 v5.value_code AS d5c, v5.value_name_thai AS d5n
            FROM pr_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN sa_user u ON u.id = t.requested_by
            LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
            LEFT JOIN cd_branch b ON b.id = t.branch_id
            LEFT JOIN gl_dimension_value v1 ON v1.id = t.dim1_id LEFT JOIN gl_dimension_value v2 ON v2.id = t.dim2_id
            LEFT JOIN gl_dimension_value v3 ON v3.id = t.dim3_id LEFT JOIN gl_dimension_value v4 ON v4.id = t.dim4_id
            LEFT JOIN gl_dimension_value v5 ON v5.id = t.dim5_id
           WHERE t.id = ANY($1::int[])`, [ids])).rows;
      const lines = (await db.query(`
          SELECT dt.header_id, COALESCE(NULLIF(dt.item_code, ''), it.item_code) AS item_code,
                 COALESCE(NULLIF(dt.item_name, ''), it.item_name_th) AS item_name, it.item_name_en, dt.description,
                 COALESCE(dt.qty_requested, 0)::float AS qty, COALESCE(dt.estimated_unit_cost, 0)::float AS price,
                 ${ymdSql('dt.needed_by_date')} AS needed_date, u.uom_code, u.uom_name_th, u.uom_name_en
            FROM pr_transaction_detail dt LEFT JOIN im_uom u ON u.id = dt.uom_id LEFT JOIN im_item it ON it.id = dt.item_id
           WHERE dt.header_id = ANY($1::int[]) ORDER BY dt.header_id, dt.line_no, dt.id`, [ids])).rows;
      const branches = await loadBranches(db, heads.map(x => x.branch_id));
      const taxId = s((await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0]?.tax_id_number);
      const base = await loadBaseCurrency(db);
      const approvers = await loadApprovers(db, 'PR', heads.map(x => x.id));
      const names = [...new Set(heads.map(x => s(x.created_by)).filter(Boolean))];
      const users = new Map(names.length ? (await db.query(`SELECT user_name, first_name, last_name FROM sa_user WHERE user_name = ANY($1::text[])`, [names]))
        .rows.map(u => [u.user_name, userDisplayName(u)]) : []);
      const qtyText = (q) => Number(q).toLocaleString('en-US', { maximumFractionDigits: 4 });
      for (const x of heads) {
        const ls = lines.filter(l => l.header_id === x.id).map((l, i) => {
          // หมายเหตุรายบรรทัด (pr_transaction_detail.description) เช่น รหัส/ชื่อผู้ต้องการ — แยกคอลัมน์ ไม่ต่อท้ายชื่อสินค้า
          const name = s(l.item_name), nameEn = s(l.item_name_en) || name;
          const unit = s(l.uom_name_th) || s(l.uom_code);
          return {
            line_no: i + 1, item_code: s(l.item_code), item_name: name, item_name_en: nameEn, remark: s(l.description),
            qty: l.qty, unit, unit_en: s(l.uom_name_en) || s(l.uom_name_th) || s(l.uom_code), qty_unit: `${qtyText(l.qty)} ${unit}`.trim(),
            unit_price: l.price, amount: round2(l.qty * l.price), needed_date: l.needed_date || '',
          };
        });
        const br = branches.get(x.branch_id) || branches.get(0);
        const dims = {};
        for (const i of [1, 2, 3, 4, 5]) { dims[`dim${i}_code`] = s(x[`d${i}c`]); dims[`dim${i}_name`] = s(x[`d${i}n`]); }
        out.set(`PR:${x.id}`, {
          header: {
            ...br, ...companyTaxFields(taxId, br),
            doc_no: s(x.doc_no), doc_date: x.doc_date,
            status_label: PR_STATUS_TH[x.status] || s(x.status), status_label_en: PR_STATUS_EN[x.status] || s(x.status),
            doc_type_code: s(x.doc_code), doc_type_name: s(x.doc_name_thai), doc_type_name_en: s(x.doc_name_eng) || s(x.doc_name_thai),
            description: s(x.description),
            requester_code: s(x.req_user), requester_name: x.req_user ? userDisplayName({ user_name: x.req_user, first_name: x.req_first, last_name: x.req_last }) : '',
            prepared_by: users.get(s(x.created_by)) || s(x.created_by),
            vendor_code: s(x.vendor_code), vendor_name: s(x.vendor_name_th),
            warehouse_code: s(x.warehouse_code), warehouse_name: s(x.warehouse_name_th), warehouse_name_en: s(x.warehouse_name_en) || s(x.warehouse_name_th),
            doc_branch_code: s(x.branch_code), doc_branch_name: s(x.branch_name_thai),
            ...dims,
            ...approverFields(approvers.get(x.id), ''),
            currency_code: s(x.currency_code) || base,
            total_amount: round2(ls.reduce((t, l) => t + l.amount, 0)), total_qty: ls.reduce((t, l) => t + l.qty, 0), line_count: ls.length,
          },
          lines: ls,
        });
      }
      return out;
    },
  };

  return { PURCHASE_ORDER, PURCHASE_REQUISITION };
};
