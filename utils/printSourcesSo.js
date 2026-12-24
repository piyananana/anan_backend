// แหล่งข้อมูลพิมพ์ของเอกสาร SO (2026-12-24)
//   SALES_QUOTATION  ใบเสนอราคา  SO 05 — key "QT:id" (ตาราง quote_transaction) ฟอร์มอยู่ในโมดูล SO
//                    อนุมัติแล้วขึ้นไป (Approved / แปลงบางส่วน / แปลงครบ / ปิด) ร่าง/รออนุมัติพิมพ์ได้แบบลายน้ำ "ร่าง" ไม่นับครั้ง
//   SALES_ORDER      ใบสั่งขาย    SO 10 — key "SO:id" (ตาราง so_transaction) ฟอร์มใช้ภายใน (user 2026-12-24)
//                    อนุมัติแล้วขึ้นไป (Approved / ส่งบางส่วน / ส่งครบ / ปิด) ร่าง/รออนุมัติพิมพ์ลายน้ำ "ร่าง" ไม่นับครั้ง
//                    บรรทัดมีจำนวนส่งแล้ว / ค้างส่ง (ใบส่งสินค้า IM ที่โพสต์แล้วอ้างถึงบรรทัด)
// helper ร่วมส่งมาจาก utils/printDataSources.js (หลีกเลี่ยง require วนกัน)

module.exports = (h) => {
  const {
    f, COMPANY_FIELDS, PRINT_FIELDS, ymdSql, num, round2, s, calcLineAmounts,
    loadBranches, companyTaxFields, userDisplayName, loadCurrencies, loadBaseCurrency, currencyFields,
    totalsFields, headerVatRate, docCond, limitSql, withCurrency, loadApprovers, approverFields,
    loadCustomers, customerFields, loadSalespersonNames,
  } = h;

  const PRINT_STATUSES = ['Approved', 'PartiallyConverted', 'FullyConverted', 'Closed'];
  const DRAFT_STATUSES = ['Draft', 'Submitted'];
  const STATUS_TH = { Draft: 'ร่าง', Submitted: 'รออนุมัติ', Approved: 'อนุมัติแล้ว', PartiallyConverted: 'แปลงเป็นใบสั่งขายบางส่วน', FullyConverted: 'แปลงเป็นใบสั่งขายครบแล้ว', Closed: 'ปิดแล้ว' };
  const STATUS_EN = { Draft: 'Draft', Submitted: 'Pending approval', Approved: 'Approved', PartiallyConverted: 'Partially converted', FullyConverted: 'Fully converted', Closed: 'Closed' };

  const creditTh = (months, days) => (months || days ? `เครดิต${months ? ` ${months} เดือน` : ''}${days ? ` ${days} วัน` : ''}` : 'เงินสด');
  const creditEn = (months, days) => (months || days
    ? `Credit${months ? ` ${months} month${months === 1 ? '' : 's'}` : ''}${days ? ` ${days} day${days === 1 ? '' : 's'}` : ''}` : 'Cash');
  const qtyText = (q) => Number(q).toLocaleString('en-US', { maximumFractionDigits: 4 });

  const SALES_QUOTATION = {
    key: 'SALES_QUOTATION',
    name_th: 'ใบเสนอราคา',
    name_en: 'Sales Quotation',
    party: 'customer',
    menu: 'SoPrintQuotationScreen',
    allowDraft: true,
    docTypes: [{ module: 'SO', sys_module: '41', sys_doc_types: ['05'] }],
    fields: [
      ...COMPANY_FIELDS,
      f('customer_code', 'รหัสลูกค้า', 'Customer code', 'customer'),
      f('customer_name', 'ชื่อลูกค้า', 'Customer name', 'customer'),
      f('customer_name_en', 'ชื่อลูกค้า (อังกฤษ)', 'Customer name (EN)', 'customer'),
      f('customer_address', 'ที่อยู่ลูกค้า', 'Customer address', 'customer'),
      f('customer_address1', 'ที่อยู่ลูกค้า บรรทัด 1', 'Customer address line 1', 'customer'),
      f('customer_address2', 'ที่อยู่ลูกค้า บรรทัด 2', 'Customer address line 2', 'customer'),
      f('customer_address3', 'ที่อยู่ลูกค้า บรรทัด 3 (โทร. โทรศัพท์, มือถือ)', 'Customer address line 3 (Tel.)', 'customer'),
      f('customer_address3_en', 'ที่อยู่ลูกค้า บรรทัด 3 (Tel.) อังกฤษ', 'Customer address line 3 (Tel., EN)', 'customer'),
      f('customer_phone', 'โทรศัพท์ลูกค้า', 'Customer phone', 'customer'),
      f('customer_mobile', 'มือถือลูกค้า', 'Customer mobile', 'customer'),
      f('customer_phones', 'โทรศัพท์ + มือถือลูกค้า', 'Customer phone + mobile', 'customer'),
      f('customer_contact_name', 'ชื่อผู้ติดต่อ (ลูกค้า)', 'Customer contact name', 'customer'),
      f('customer_tax_id', 'เลขประจำตัวผู้เสียภาษีลูกค้า', 'Customer tax ID', 'customer'),
      f('customer_branch_label', 'สำนักงานใหญ่/สาขาที่ xxxxx (ลูกค้า)', 'Head office/Branch xxxxx (customer)', 'customer'),
      f('customer_branch_label_en', 'สำนักงานใหญ่/สาขาที่ (ลูกค้า) อังกฤษ', 'Head office/Branch (customer, EN)', 'customer'),
      f('customer_tax_id_branch', 'เลขผู้เสียภาษี + สาขา (ลูกค้า)', 'Tax ID + branch (customer)', 'customer'),
      f('attention_to', 'เรียน (Attention)', 'Attention', 'customer'),
      f('cc_to', 'CC', 'CC', 'customer'),
      f('customer_ref', 'อ้างถึง (อ้างอิงของลูกค้า / Your Ref.)', 'Your ref.', 'customer'),
      f('doc_no', 'เลขที่ใบเสนอราคา (Our Ref.)', 'Quotation no. (Our ref.)', 'document'),
      f('doc_date', 'วันที่ใบเสนอราคา', 'Quotation date', 'document', 'date'),
      f('valid_until_date', 'กำหนดยืนราคา (ใช้ได้ถึงวันที่)', 'Validity (valid until)', 'document', 'date'),
      f('delivery_term', 'กำหนดวันส่งของ', 'Delivery date / term', 'document'),
      f('delivery_place', 'สถานที่ส่งของ', 'Delivery place', 'document'),
      f('payment_term', 'กำหนดการชำระเงิน (ว่าง = ตามเครดิตลูกค้า)', 'Payment term (blank = customer credit term)', 'document'),
      f('payment_term_en', 'กำหนดการชำระเงิน (อังกฤษ)', 'Payment term (EN)', 'document'),
      f('doc_type_code', 'รหัสประเภทเอกสาร', 'Doc type code', 'document'),
      f('doc_type_name', 'ชื่อประเภทเอกสาร', 'Doc type name', 'document'),
      f('doc_type_name_en', 'ชื่อประเภทเอกสาร (อังกฤษ)', 'Doc type name (EN)', 'document'),
      f('status_label', 'สถานะเอกสาร', 'Document status', 'document'),
      f('status_label_en', 'สถานะเอกสาร (อังกฤษ)', 'Document status (EN)', 'document'),
      f('description', 'เงื่อนไข / หมายเหตุ (คำอธิบายเอกสาร)', 'Condition / remark (document description)', 'document'),
      f('salespersons', 'พนักงานขาย', 'Salespersons', 'document'),
      f('salespersons_en', 'พนักงานขาย (อังกฤษ)', 'Salespersons (EN)', 'document'),
      f('salesperson_codes', 'รหัสพนักงานขาย', 'Salesperson codes', 'document'),
      f('prepared_by', 'ผู้จัดทำ (ผู้เสนอราคา)', 'Prepared by', 'document'),
      f('approver_code', 'รหัสผู้อนุมัติ', 'Approver code', 'document'),
      f('approver_name', 'ชื่อผู้อนุมัติ', 'Approver name', 'document'),
      f('approve_date', 'วันที่อนุมัติ', 'Approval date', 'document', 'date'),
      f('draft_label', 'ร่าง (ว่างเมื่ออนุมัติแล้ว)', 'Draft label (blank when approved)', 'print'),
      f('currency_code', 'สกุลเงิน', 'Currency', 'document'),
      f('currency_name', 'ชื่อสกุลเงิน', 'Currency name', 'document'),
      f('currency_name_en', 'ชื่อสกุลเงิน (อังกฤษ)', 'Currency name (EN)', 'document'),
      f('exchange_rate', 'อัตราแลกเปลี่ยน', 'Exchange rate', 'document', 'number'),
      f('subtotal', 'รวมเงิน (ก่อนส่วนลด)', 'Subtotal (before discount)', 'total', 'money'),
      f('discount_amount', 'ส่วนลด', 'Discount', 'total', 'money'),
      f('before_vat', 'ยอดรวมสินค้า (หลังส่วนลด ก่อนภาษี)', 'Sub total (after discount, before VAT)', 'total', 'money'),
      f('vat_rate', 'อัตราภาษี (%)', 'VAT rate (%)', 'total', 'number'),
      f('vat_amount', 'ภาษีมูลค่าเพิ่ม', 'VAT amount', 'total', 'money'),
      f('total_amount', 'ยอดรวมทั้งสิ้น', 'Grand total', 'total', 'money'),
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
      f('unit_price', 'ราคาต่อหน่วย', 'Unit price', 'line', 'money', 'L'),
      f('discount_percent', 'ส่วนลด %', 'Discount %', 'line', 'number', 'L'),
      f('discount_text', 'ส่วนลด (เช่น 5% หรือ 10+5%)', 'Discount (e.g. 5% or 10+5%)', 'line', 'text', 'L'),
      f('discount_amount', 'ส่วนลด (จำนวนเงิน)', 'Discount amount', 'line', 'money', 'L'),
      f('amount', 'ราคารวม (หลังส่วนลด ก่อนภาษี)', 'Amount (after discount, before VAT)', 'line', 'money', 'L'),
      f('vat_rate', 'อัตราภาษี (%)', 'VAT rate (%)', 'line', 'number', 'L'),
      f('vat_amount', 'ภาษี', 'VAT', 'line', 'money', 'L'),
      f('line_total', 'จำนวนเงินรวมภาษี', 'Amount incl. VAT', 'line', 'money', 'L'),
    ],

    listDocs: async (db, opts) => {
      if (!(await db.query(`SELECT to_regclass('quote_transaction') IS NOT NULL AS ok`)).rows[0].ok) return [];
      const st = [...PRINT_STATUSES, ...(opts.includeDraft ? DRAFT_STATUSES : [])];
      const p = [opts.docIds, st];
      const rows = (await db.query(`
          SELECT 'QT:' || t.id AS key, 'QT' AS module, t.id, d.doc_code, d.sys_doc_type, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status,
                 t.customer_code, t.customer_name_th AS customer_name,
                 COALESCE(NULLIF(c.customer_name_en, ''), t.customer_name_th) AS customer_name_en,
                 (COALESCE(t.total_value_lc, 0) + COALESCE(t.vat_amount_lc, 0))::float / COALESCE(NULLIF(t.exchange_rate, 0), 1)::float AS total_amount,
                 t.currency_code
            FROM quote_transaction t JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN ar_customer c ON c.id = t.customer_id
           WHERE t.doc_id = ANY($1::int[]) AND t.status = ANY($2::text[]) ${docCond(p, 't', 'QT', opts)}
           ORDER BY t.doc_date, t.doc_no${limitSql(opts.keys, opts.limit)}`, p)).rows;
      return (await withCurrency(db, rows)).map(r => ({ ...r, is_draft: DRAFT_STATUSES.includes(r.status) }));
    },

    loadDocs: async (db, keys) => {
      const ids = keys.filter(k => k.startsWith('QT:')).map(k => Number(k.split(':')[1])).filter(Boolean);
      const out = new Map();
      if (!ids.length) return out;
      // ช่องสำหรับพิมพ์ (attention_to ฯลฯ) อ่านผ่าน to_jsonb — ฐานข้อมูลที่ยังไม่เคยเปิดหน้าใบเสนอราคาหลังอัปเดตก็พิมพ์ได้
      const heads = (await db.query(`
          SELECT t.id, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, ${ymdSql('t.valid_until_date')} AS valid_until_date, t.status,
                 t.description, t.currency_code, t.exchange_rate::float AS exchange_rate, t.price_includes_vat, t.branch_id,
                 t.created_by, t.customer_id, t.customer_code, t.customer_name_th,
                 to_jsonb(t)->>'attention_to' AS attention_to, to_jsonb(t)->>'cc_to' AS cc_to, to_jsonb(t)->>'customer_ref' AS customer_ref,
                 to_jsonb(t)->>'delivery_term' AS delivery_term, to_jsonb(t)->>'delivery_place' AS delivery_place,
                 to_jsonb(t)->>'payment_term' AS payment_term,
                 c.credit_term_months, c.credit_term_days,
                 u.user_name AS prep_user, u.first_name AS prep_first, u.last_name AS prep_last,
                 d.doc_code, d.doc_name_thai, d.doc_name_eng
            FROM quote_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN ar_customer c ON c.id = t.customer_id
            LEFT JOIN sa_user u ON u.id = t.prepared_by
           WHERE t.id = ANY($1::int[])`, [ids])).rows;
      const lines = (await db.query(`
          SELECT dt.header_id, dt.line_no, COALESCE(NULLIF(dt.item_code, ''), it.item_code) AS item_code,
                 COALESCE(NULLIF(dt.item_name, ''), it.item_name_th) AS item_name, it.item_name_en, dt.description,
                 COALESCE(dt.qty_quoted, 0)::float AS qty, COALESCE(dt.unit_price_fc, 0)::float AS price,
                 COALESCE(dt.discount_percent, 0)::float AS discount_percent, dt.discount_text, dt.discount_amount::float AS disc_amount,
                 COALESCE(dt.vat_type, 'NOVAT') AS vat_type, COALESCE(dt.vat_rate, 0)::float AS vat_rate,
                 u.uom_code, u.uom_name_th, u.uom_name_en
            FROM quote_transaction_detail dt LEFT JOIN im_uom u ON u.id = dt.uom_id LEFT JOIN im_item it ON it.id = dt.item_id
           WHERE dt.header_id = ANY($1::int[]) ORDER BY dt.header_id, dt.line_no, dt.id`, [ids])).rows;
      const branches = await loadBranches(db, heads.map(x => x.branch_id));
      const taxId = s((await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0]?.tax_id_number);
      const base = await loadBaseCurrency(db);
      const curOf = (x) => s(x.currency_code) || base;
      const currencies = await loadCurrencies(db, heads.map(curOf));
      const approvers = await loadApprovers(db, 'QUOTE', heads.map(x => x.id));
      const customers = await loadCustomers(db, heads.map(x => x.customer_id));
      const sps = await loadSalespersonNames(db, 'quote_transaction_salesperson', ids);
      const creators = [...new Set(heads.map(x => s(x.created_by)).filter(Boolean))];
      const users = new Map(creators.length ? (await db.query(`SELECT user_name, first_name, last_name FROM sa_user WHERE user_name = ANY($1::text[])`, [creators]))
        .rows.map(u => [u.user_name, userDisplayName(u)]) : []);

      for (const x of heads) {
        const rate = curOf(x) === base ? 1 : (num(x.exchange_rate) || 1);
        const ls = lines.filter(l => l.header_id === x.id).map((l, i) => {
          const vr = l.vat_type === 'NOVAT' ? 0 : l.vat_rate;
          const incl = x.price_includes_vat === true && vr > 0;
          // ส่วนลดที่บันทึก (ส่วนลดรายการ + ส่วนลดท้ายบิลที่ปันเข้า) — ใบเก่าที่ไม่มีใช้ % ส่วนลด
          const a = calcLineAmounts({ qty: l.qty, price: l.price, discountPercent: l.discount_percent, discountAmount: l.disc_amount,
            vatRate: vr, priceIncludesVat: incl });
          const name = s(l.item_name), desc = s(l.description), nameEn = s(l.item_name_en) || name;
          const join = (n) => (n && desc && desc !== n ? `${n} ${desc}` : (n || desc));
          const unit = s(l.uom_name_th) || s(l.uom_code);
          const discText = s(l.discount_text) || (l.discount_percent ? `${qtyText(l.discount_percent)}%` : '');
          return {
            line_no: i + 1, item_code: s(l.item_code), item_name: name || desc, item_name_en: nameEn || desc, description: desc,
            item_desc: join(name), item_desc_en: join(nameEn),
            qty: l.qty, unit, unit_en: s(l.uom_name_en) || s(l.uom_name_th) || s(l.uom_code), qty_unit: `${qtyText(l.qty)} ${unit}`.trim(),
            unit_price: incl ? round2(l.price * 100 / (100 + vr)) : l.price,
            discount_percent: l.discount_percent, discount_text: discText,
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
        const sp = sps.get(x.id);
        const months = num(x.credit_term_months), days = num(x.credit_term_days);
        const pay = s(x.payment_term);
        const prep = x.prep_user ? userDisplayName({ user_name: x.prep_user, first_name: x.prep_first, last_name: x.prep_last }) : '';
        out.set(`QT:${x.id}`, {
          header: {
            ...br, ...companyTaxFields(taxId, br),
            ...customerFields(customers.get(x.customer_id), { customer_code: x.customer_code, customer_name_th: x.customer_name_th }),
            attention_to: s(x.attention_to), cc_to: s(x.cc_to), customer_ref: s(x.customer_ref),
            doc_no: s(x.doc_no), doc_date: x.doc_date, valid_until_date: x.valid_until_date || '',
            delivery_term: s(x.delivery_term), delivery_place: s(x.delivery_place),
            payment_term: pay || (x.customer_id ? creditTh(months, days) : ''),
            payment_term_en: pay || (x.customer_id ? creditEn(months, days) : ''),
            status_label: STATUS_TH[x.status] || s(x.status), status_label_en: STATUS_EN[x.status] || s(x.status),
            doc_type_code: s(x.doc_code), doc_type_name: s(x.doc_name_thai), doc_type_name_en: s(x.doc_name_eng) || s(x.doc_name_thai),
            description: s(x.description),
            salespersons: s(sp?.th), salespersons_en: s(sp?.en), salesperson_codes: s(sp?.codes),
            prepared_by: prep || users.get(s(x.created_by)) || s(x.created_by),
            ...approverFields(approvers.get(x.id) || null, ''),
            draft_label: DRAFT_STATUSES.includes(x.status) ? 'ร่าง' : '',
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

  // ── ใบสั่งขาย ────────────────────────────────────────────────────────────
  const SO_PRINT = ['Approved', 'PartiallyDelivered', 'FullyDelivered', 'Closed'];
  const SO_ST_TH = { Draft: 'ร่าง', Submitted: 'รออนุมัติ', Approved: 'อนุมัติแล้ว', PartiallyDelivered: 'ส่งสินค้าบางส่วน', FullyDelivered: 'ส่งสินค้าครบแล้ว', Closed: 'ปิดแล้ว' };
  const SO_ST_EN = { Draft: 'Draft', Submitted: 'Pending approval', Approved: 'Approved', PartiallyDelivered: 'Partially delivered', FullyDelivered: 'Fully delivered', Closed: 'Closed' };
  const CREDIT_TH = { Pending: 'รออนุมัติเกินวงเงิน', Approved: 'อนุมัติเกินวงเงินแล้ว', Rejected: 'ไม่อนุมัติเกินวงเงิน' };
  const CREDIT_EN = { Pending: 'Over-limit pending', Approved: 'Over-limit approved', Rejected: 'Over-limit rejected' };
  const QT_ONLY = new Set(['attention_to', 'cc_to', 'customer_ref', 'doc_no', 'doc_date', 'valid_until_date', 'delivery_term', 'delivery_place',
    'payment_term', 'payment_term_en', 'prepared_by', 'draft_label', 'status_label', 'status_label_en']);

  const SALES_ORDER = {
    key: 'SALES_ORDER',
    name_th: 'ใบสั่งขาย',
    name_en: 'Sales Order',
    party: 'customer',
    menu: 'SoPrintSalesOrderScreen',
    allowDraft: true,
    docTypes: [{ module: 'SO', sys_module: '41', sys_doc_types: ['10'] }],
    fields: [
      ...SALES_QUOTATION.fields.filter(x => x.group !== 'line' && !QT_ONLY.has(x.key)),
      f('doc_no', 'เลขที่ใบสั่งขาย', 'Sales order no.', 'document'),
      f('doc_date', 'วันที่ใบสั่งขาย', 'Sales order date', 'document', 'date'),
      f('customer_po_no', 'เลขที่ใบสั่งซื้อลูกค้า (PO)', 'Customer PO no.', 'document'),
      f('customer_po_date', 'วันที่ใบสั่งซื้อลูกค้า', 'Customer PO date', 'document', 'date'),
      f('quote_doc_no', 'ใบเสนอราคาที่อ้างถึง', 'Quotation no.', 'document'),
      f('quote_doc_date', 'วันที่ใบเสนอราคา', 'Quotation date', 'document', 'date'),
      f('due_date', 'วันครบกำหนดชำระ', 'Due date', 'document', 'date'),
      f('credit_term', 'เงื่อนไขการชำระ (เครดิต x วัน / เงินสด)', 'Credit term', 'document'),
      f('credit_term_en', 'เงื่อนไขการชำระ (อังกฤษ)', 'Credit term (EN)', 'document'),
      f('warehouse_code', 'รหัสคลังต้นทาง', 'Warehouse code', 'document'),
      f('warehouse_name', 'คลังต้นทาง', 'Warehouse', 'document'),
      f('warehouse_name_en', 'คลังต้นทาง (อังกฤษ)', 'Warehouse (EN)', 'document'),
      f('credit_status_label', 'สถานะวงเงินเครดิต (ว่าง = ไม่เกินวงเงิน)', 'Credit status (blank = within limit)', 'document'),
      f('credit_status_label_en', 'สถานะวงเงินเครดิต (อังกฤษ)', 'Credit status (EN)', 'document'),
      f('status_label', 'สถานะเอกสาร', 'Document status', 'document'),
      f('status_label_en', 'สถานะเอกสาร (อังกฤษ)', 'Document status (EN)', 'document'),
      f('prepared_by', 'ผู้จัดทำ (ผู้บันทึกเอกสาร)', 'Prepared by (document creator)', 'document'),
      f('draft_label', 'ร่าง (ว่างเมื่ออนุมัติแล้ว)', 'Draft label (blank when approved)', 'print'),
      f('total_delivered_qty', 'จำนวนส่งแล้วรวม', 'Total delivered quantity', 'total', 'qty'),
      f('total_outstanding_qty', 'จำนวนค้างส่งรวม', 'Total outstanding quantity', 'total', 'qty'),
      ...SALES_QUOTATION.fields.filter(x => x.group === 'line'),
      f('qty_delivered', 'จำนวนส่งแล้ว', 'Delivered qty', 'line', 'qty', 'L'),
      f('qty_outstanding', 'จำนวนค้างส่ง', 'Outstanding qty', 'line', 'qty', 'L'),
    ],

    listDocs: async (db, opts) => {
      const st = [...SO_PRINT, ...(opts.includeDraft ? DRAFT_STATUSES : [])];
      const p = [opts.docIds, st];
      const rows = (await db.query(`
          SELECT 'SO:' || t.id AS key, 'SO' AS module, t.id, d.doc_code, d.sys_doc_type, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status,
                 t.customer_code, t.customer_name_th AS customer_name,
                 COALESCE(NULLIF(c.customer_name_en, ''), t.customer_name_th) AS customer_name_en,
                 COALESCE(t.total_amount_lc, COALESCE(t.total_value_lc, 0) + COALESCE(t.vat_amount_lc, 0))::float / COALESCE(NULLIF(t.exchange_rate, 0), 1)::float AS total_amount,
                 t.currency_code
            FROM so_transaction t JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN ar_customer c ON c.id = t.customer_id
           WHERE t.doc_id = ANY($1::int[]) AND t.status = ANY($2::text[]) ${docCond(p, 't', 'SO', opts)}
           ORDER BY t.doc_date, t.doc_no${limitSql(opts.keys, opts.limit)}`, p)).rows;
      return (await withCurrency(db, rows)).map(r => ({ ...r, is_draft: DRAFT_STATUSES.includes(r.status) }));
    },

    loadDocs: async (db, keys) => {
      const ids = keys.filter(k => k.startsWith('SO:')).map(k => Number(k.split(':')[1])).filter(Boolean);
      const out = new Map();
      if (!ids.length) return out;
      const heads = (await db.query(`
          SELECT t.id, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, ${ymdSql('t.due_date')} AS due_date, t.status, t.credit_status,
                 t.description, t.currency_code, t.exchange_rate::float AS exchange_rate, t.price_includes_vat, t.branch_id,
                 t.created_by, t.customer_id, t.customer_code, t.customer_name_th, t.customer_po_no, ${ymdSql('t.customer_po_date')} AS customer_po_date,
                 t.credit_term_months, t.credit_term_days,
                 w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                 q.doc_no AS quote_doc_no, ${ymdSql('q.doc_date')} AS quote_doc_date,
                 d.doc_code, d.doc_name_thai, d.doc_name_eng
            FROM so_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
            LEFT JOIN quote_transaction q ON q.id = t.ref_quote_id
           WHERE t.id = ANY($1::int[])`, [ids])).rows;
      // ส่งแล้ว = ใบส่งสินค้า IM ที่โพสต์แล้วอ้างถึงบรรทัด (หน่วยของบรรทัดใบสั่งขาย — สูตรเดียวกับรายงานค้างส่ง)
      const lines = (await db.query(`
          SELECT dt.header_id, dt.line_no, COALESCE(NULLIF(dt.item_code, ''), it.item_code) AS item_code,
                 COALESCE(NULLIF(dt.item_name, ''), it.item_name_th) AS item_name, it.item_name_en, dt.description,
                 COALESCE(dt.qty_ordered, 0)::float AS qty, COALESCE(dt.unit_price_fc, 0)::float AS price,
                 COALESCE(dt.discount_percent, 0)::float AS discount_percent, dt.discount_text, dt.discount_amount::float AS disc_amount,
                 COALESCE(dt.vat_type, 'NOVAT') AS vat_type, COALESCE(dt.vat_rate, 0)::float AS vat_rate,
                 u.uom_code, u.uom_name_th, u.uom_name_en,
                 COALESCE((SELECT SUM(CASE WHEN imd.uom_qty IS NOT NULL AND imd.uom_id IS NOT DISTINCT FROM dt.uom_id THEN ABS(imd.uom_qty)
                                           ELSE ABS(imd.qty) / NULLIF(dt.conversion_factor, 0) END)
                             FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
                            WHERE imd.ref_so_detail_id = dt.id AND imt.status IN ('Posted', 'Delivered')), 0)::float AS delivered
            FROM so_transaction_detail dt LEFT JOIN im_uom u ON u.id = dt.uom_id LEFT JOIN im_item it ON it.id = dt.item_id
           WHERE dt.header_id = ANY($1::int[]) ORDER BY dt.header_id, dt.line_no, dt.id`, [ids])).rows;
      const branches = await loadBranches(db, heads.map(x => x.branch_id));
      const taxId = s((await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0]?.tax_id_number);
      const base = await loadBaseCurrency(db);
      const curOf = (x) => s(x.currency_code) || base;
      const currencies = await loadCurrencies(db, heads.map(curOf));
      const approvers = await loadApprovers(db, 'SO', heads.map(x => x.id));
      const customers = await loadCustomers(db, heads.map(x => x.customer_id));
      const sps = await loadSalespersonNames(db, 'so_transaction_salesperson', ids);
      const creators = [...new Set(heads.map(x => s(x.created_by)).filter(Boolean))];
      const users = new Map(creators.length ? (await db.query(`SELECT user_name, first_name, last_name FROM sa_user WHERE user_name = ANY($1::text[])`, [creators]))
        .rows.map(u => [u.user_name, userDisplayName(u)]) : []);

      for (const x of heads) {
        const rate = curOf(x) === base ? 1 : (num(x.exchange_rate) || 1);
        const ls = lines.filter(l => l.header_id === x.id).map((l, i) => {
          const vr = l.vat_type === 'NOVAT' ? 0 : l.vat_rate;
          const incl = x.price_includes_vat === true && vr > 0;
          const a = calcLineAmounts({ qty: l.qty, price: l.price, discountPercent: l.discount_percent, discountAmount: l.disc_amount,
            vatRate: vr, priceIncludesVat: incl });
          const name = s(l.item_name), desc = s(l.description), nameEn = s(l.item_name_en) || name;
          const join = (n) => (n && desc && desc !== n ? `${n} ${desc}` : (n || desc));
          const unit = s(l.uom_name_th) || s(l.uom_code);
          const discText = s(l.discount_text) || (l.discount_percent ? `${qtyText(l.discount_percent)}%` : '');
          const delivered = Math.round(num(l.delivered) * 10000) / 10000;
          return {
            line_no: i + 1, item_code: s(l.item_code), item_name: name || desc, item_name_en: nameEn || desc, description: desc,
            item_desc: join(name), item_desc_en: join(nameEn),
            qty: l.qty, unit, unit_en: s(l.uom_name_en) || s(l.uom_name_th) || s(l.uom_code), qty_unit: `${qtyText(l.qty)} ${unit}`.trim(),
            qty_delivered: delivered, qty_outstanding: Math.max(Math.round((l.qty - delivered) * 10000) / 10000, 0),
            unit_price: incl ? round2(l.price * 100 / (100 + vr)) : l.price,
            discount_percent: l.discount_percent, discount_text: discText,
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
        const sp = sps.get(x.id);
        const cust = customers.get(x.customer_id);
        // เครดิตของใบสั่งขาย — ใบที่ไม่ได้บันทึกเครดิตแต่มีวันครบกำหนด ใช้จำนวนวันจากวันที่เอกสารถึงวันครบกำหนด
        let months = num(x.credit_term_months), days = num(x.credit_term_days);
        if (!months && !days && x.due_date && x.doc_date) days = Math.max(Math.round((Date.parse(x.due_date) - Date.parse(x.doc_date)) / 86400000), 0);
        out.set(`SO:${x.id}`, {
          header: {
            ...br, ...companyTaxFields(taxId, br),
            ...customerFields(cust, { customer_code: x.customer_code, customer_name_th: x.customer_name_th }),
            doc_no: s(x.doc_no), doc_date: x.doc_date, due_date: x.due_date || '',
            customer_po_no: s(x.customer_po_no), customer_po_date: x.customer_po_date || '',
            quote_doc_no: s(x.quote_doc_no), quote_doc_date: x.quote_doc_date || '',
            credit_term: creditTh(months, days), credit_term_en: creditEn(months, days),
            warehouse_code: s(x.warehouse_code), warehouse_name: s(x.warehouse_name_th), warehouse_name_en: s(x.warehouse_name_en) || s(x.warehouse_name_th),
            credit_status_label: CREDIT_TH[x.credit_status] || '', credit_status_label_en: CREDIT_EN[x.credit_status] || '',
            status_label: SO_ST_TH[x.status] || s(x.status), status_label_en: SO_ST_EN[x.status] || s(x.status),
            doc_type_code: s(x.doc_code), doc_type_name: s(x.doc_name_thai), doc_type_name_en: s(x.doc_name_eng) || s(x.doc_name_thai),
            description: s(x.description),
            salespersons: s(sp?.th), salespersons_en: s(sp?.en), salesperson_codes: s(sp?.codes),
            prepared_by: users.get(s(x.created_by)) || s(x.created_by),
            ...approverFields(approvers.get(x.id) || null, ''),
            draft_label: DRAFT_STATUSES.includes(x.status) ? 'ร่าง' : '',
            ...currencyFields(currencies, curOf(x)), currency_code: curOf(x), exchange_rate: rate,
            line_count: ls.length,
            ...totalsFields(T, curOf(x), base, L),
            total_delivered_qty: ls.reduce((t, l) => t + l.qty_delivered, 0),
            total_outstanding_qty: ls.reduce((t, l) => t + l.qty_outstanding, 0),
          },
          lines: ls,
        });
      }
      return out;
    },
  };

  return { SALES_QUOTATION, SALES_ORDER };
};
