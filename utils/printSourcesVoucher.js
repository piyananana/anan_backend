// ใบสำคัญจ่าย / ใบสำคัญรับ ของเอกสาร AP / CM (ชุดพิมพ์ D5 — user 2026-12-30, project_print_set)
//   ใบสำคัญจ่าย (PAYMENT_VOUCHER เดิมของ IM '14') ขยายให้: AP 60 จ่ายมัดจำ, AP 80 จ่ายชำระ, CM 20/25 รายจ่าย, CM 30/40 เงินสดย่อย
//   ใบสำคัญรับ (RECEIPT_VOUCHER ใหม่): CM 10/15 รายรับ, AP 65 รับคืนเงินมัดจำ
//   key = AP:<ap_transaction.id> / CM:<cm_transaction.id>
//   บรรทัด: AP 80 = ใบตั้งหนี้ที่ตัดชำระ (ap_transaction_apply), AP 60/65 = รายการในเอกสาร (ไม่มี = รายการที่ตัด),
//           CM = รายการบัญชีในเอกสาร (cm_transaction_detail)
//   ยอดจ่าย/รับสุทธิ = รวมรายการจ่าย/รับเงินของเอกสาร (ไม่มี = ยอดรวม - ภาษีหัก ณ ที่จ่าย)
// helper ร่วมส่งมาจาก utils/printDataSources.js (หลีกเลี่ยง require วนกัน)
'use strict';

module.exports = (h) => {
  const { f, COMPANY_FIELDS, PRINT_FIELDS, ymdSql, num, round2, s, thaiAddress, englishAmountText, amountWords, loadBranches, companyTaxFields,
    taxBranchTh, userDisplayName, loadCurrencies, loadBaseCurrency, currencyFields, docCond, limitSql, withCurrency, loadApprovers,
    approverFields, paymentFields, PAY_BANK_COLS, PAY_BANK_JOIN } = h;

  const PV_TYPES = [
    { module: 'AP', sys_module: '21', sys_doc_types: ['60', '80'] },
    { module: 'CM', sys_module: '81', sys_doc_types: ['20', '25', '30', '40'] },
  ];
  const RV_TYPES = [
    { module: 'CM', sys_module: '81', sys_doc_types: ['10', '15'] },
    { module: 'AP', sys_module: '21', sys_doc_types: ['65'] },
  ];
  const VOID = `('Void','Voided','Cancelled','Canceled','Deleted')`;
  const idsOf = (keys, m) => keys.filter(k => k.startsWith(`${m}:`)).map(k => Number(k.split(':')[1])).filter(Boolean);

  // รายการเอกสาร AP/CM ของประเภทที่กำหนด (ใช้ทั้งหน้าพิมพ์แบบกลุ่มและชุดพิมพ์)
  const listFor = (types) => async (db, opts) => {
    const out = [];
    const statusCond = opts.includeDraft ? `NOT IN ${VOID}` : `= 'Posted'`;
    for (const m of ['AP', 'CM']) {
      if (opts.keys && !opts.keys.some(k => k.startsWith(`${m}:`))) continue;
      const t = types.find(x => x.module === m);
      if (!t) continue;
      const p = [opts.docIds, t.sys_doc_types];
      const party = m === 'AP'
        ? `t.vendor_code AS customer_code, COALESCE(NULLIF(t.bill_to_name, ''), t.vendor_name_th) AS customer_name,
           COALESCE(NULLIF(t.bill_to_name, ''), NULLIF(v.vendor_name_en, ''), t.vendor_name_th) AS customer_name_en`
        : `t.party_code AS customer_code, t.counterparty_name AS customer_name, t.counterparty_name AS customer_name_en`;
      const rows = (await db.query(`
          SELECT '${m}:' || t.id AS key, '${m}' AS module, t.id, d.doc_code, d.sys_doc_type, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status,
                 t.status <> 'Posted' AS is_draft, ${party}, COALESCE(t.total_amount_fc, 0)::float AS total_amount, t.currency_code
            FROM ${m === 'AP' ? 'ap_transaction' : 'cm_transaction'} t JOIN sa_module_document d ON d.id = t.doc_id
            ${m === 'AP' ? 'LEFT JOIN ap_vendor v ON v.id = t.vendor_id' : ''}
           WHERE t.doc_id = ANY($1::int[]) AND d.sys_doc_type = ANY($2::text[]) AND t.status ${statusCond} ${docCond(p, 't', m, opts)}
           ORDER BY t.doc_date, t.doc_no${limitSql(opts.keys, opts.limit)}`, p)).rows;
      out.push(...rows);
    }
    return withCurrency(db, out);
  };

  // ข้อมูลกลางของเอกสาร: คู่ค้า / บรรทัด / ยอด / การจ่าย-รับเงิน → แปลงเป็นฟิลด์ของแต่ละฟอร์ม
  const loadCommon = async (db, keys) => {
    const out = new Map();
    const apIds = idsOf(keys, 'AP');
    const cmIds = idsOf(keys, 'CM');
    if (!apIds.length && !cmIds.length) return out;
    const heads = [];
    if (apIds.length) {
      heads.push(...(await db.query(`
          SELECT 'AP' AS m, t.id, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status, t.description, t.ref_no, t.tax_invoice_no,
                 ${ymdSql('t.tax_invoice_date')} AS tax_invoice_date, t.currency_code, t.exchange_rate::float AS rate, t.branch_id,
                 t.created_by, t.gl_doc_no, d.doc_code, d.doc_name_thai, d.doc_name_eng, d.sys_doc_type,
                 COALESCE(t.subtotal_fc, 0)::float AS subtotal, COALESCE(t.discount_amount_fc, 0)::float AS discount,
                 COALESCE(t.before_vat_fc, t.subtotal_fc, 0)::float AS before_vat, COALESCE(t.vat_amount_fc, 0)::float AS vat,
                 COALESCE(t.total_amount_fc, 0)::float AS total, COALESCE(t.total_amount_lc, 0)::float AS total_lc,
                 t.vendor_code AS p_code, t.vendor_name_th AS p_name, v.vendor_name_en AS p_name_en, v.tax_id AS p_tax_id,
                 to_jsonb(v)->>'tax_branch_code' AS p_branch, to_jsonb(a) AS p_addr,
                 t.bill_to_name, t.bill_to_address, t.bill_to_tax_id, t.bill_to_branch
            FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN ap_vendor v ON v.id = t.vendor_id
            LEFT JOIN LATERAL (SELECT * FROM ap_vendor_address x WHERE x.vendor_id = t.vendor_id
                                ORDER BY (x.address_type = 'billing') DESC, x.is_default DESC, x.id LIMIT 1) a ON TRUE
           WHERE t.id = ANY($1::int[])`, [apIds])).rows);
    }
    if (cmIds.length) {
      heads.push(...(await db.query(`
          SELECT 'CM' AS m, t.id, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status, t.description, t.ref_no, t.tax_invoice_no,
                 ${ymdSql('t.tax_invoice_date')} AS tax_invoice_date, t.currency_code, t.exchange_rate::float AS rate, t.branch_id,
                 t.created_by, t.gl_doc_no, d.doc_code, d.doc_name_thai, d.doc_name_eng, d.sys_doc_type,
                 COALESCE(NULLIF(t.subtotal_fc, 0), t.total_amount_fc - COALESCE(t.vat_amount_fc, 0), 0)::float AS subtotal, 0::float AS discount,
                 COALESCE(NULLIF(t.subtotal_fc, 0), t.total_amount_fc - COALESCE(t.vat_amount_fc, 0), 0)::float AS before_vat, COALESCE(t.vat_amount_fc, 0)::float AS vat,
                 COALESCE(t.total_amount_fc, 0)::float AS total, COALESCE(t.total_amount_lc, 0)::float AS total_lc,
                 t.party_code AS p_code, t.counterparty_name AS p_name, NULL AS p_name_en, t.party_tax_id AS p_tax_id,
                 t.party_branch_code AS p_branch, NULL::jsonb AS p_addr, t.party_address AS p_addr_text,
                 NULL AS bill_to_name, NULL AS bill_to_address, NULL AS bill_to_tax_id, NULL AS bill_to_branch,
                 ba.account_name_th AS bank_account_name, ba.account_number AS bank_account_no
            FROM cm_transaction t JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN cm_bank_account ba ON ba.id = t.bank_account_id
           WHERE t.id = ANY($1::int[])`, [cmIds])).rows);
    }
    // บรรทัด
    const lines = [];
    if (apIds.length) {
      lines.push(...(await db.query(`
          SELECT 'AP' AS m, a.transaction_id AS hid, a.id AS ord, i.doc_no AS ref_doc_no, ${ymdSql('i.doc_date')} AS ref_doc_date,
                 COALESCE(NULLIF(i.tax_invoice_no, ''), NULLIF(i.ref_no, ''), '') AS ref_no,
                 COALESCE(NULLIF(i.description, ''), d.doc_name_thai) AS description, NULL AS account_code, NULL AS account_name,
                 NULL AS account_name_en, a.applied_amount_fc::float AS amount, 0::float AS vat, a.applied_amount_fc::float AS total
            FROM ap_transaction_apply a JOIN ap_transaction i ON i.id = a.applied_to_id
            LEFT JOIN sa_module_document d ON d.id = i.doc_id
           WHERE a.transaction_id = ANY($1::int[]) AND a.apply_type IN ('invoice', 'advance_refund')
           UNION ALL
          SELECT 'AP', x.header_id, 1000000 + COALESCE(x.line_no, 0) * 1000 + x.id % 1000, NULL, NULL, NULL,
                 COALESCE(NULLIF(x.item_name, ''), x.description), g.account_code, g.account_name_thai, g.account_name_eng,
                 COALESCE(x.subtotal_fc, 0)::float, COALESCE(x.vat_amount_fc, 0)::float, COALESCE(x.total_amount_fc, 0)::float
            FROM ap_transaction_detail x LEFT JOIN gl_account g ON g.id = x.expense_account_id
           WHERE x.header_id = ANY($1::int[])
           ORDER BY 2, 3`, [apIds])).rows);
    }
    if (cmIds.length) {
      lines.push(...(await db.query(`
          SELECT 'CM' AS m, x.header_id AS hid, COALESCE(x.line_no, 0) * 100000 + x.id AS ord, NULL AS ref_doc_no, ${ymdSql('x.tax_invoice_date')} AS ref_doc_date,
                 COALESCE(x.tax_invoice_no, '') AS ref_no, x.description, g.account_code, g.account_name_thai AS account_name, g.account_name_eng AS account_name_en,
                 COALESCE(x.amount_fc, 0)::float AS amount, COALESCE(x.vat_amount_fc, 0)::float AS vat,
                 (COALESCE(x.amount_fc, 0) + COALESCE(x.vat_amount_fc, 0))::float AS total
            FROM cm_transaction_detail x LEFT JOIN gl_account g ON g.id = x.expense_account_id
           WHERE x.header_id = ANY($1::int[]) ORDER BY 2, 3`, [cmIds])).rows);
    }
    // การจ่าย/รับเงิน + ภาษีหัก ณ ที่จ่าย + เลขที่หนังสือรับรอง
    const pays = [];
    const whts = [];
    for (const [m, ids] of [['AP', apIds], ['CM', cmIds]]) {
      if (!ids.length) continue;
      const tb = m === 'AP' ? 'ap_transaction' : 'cm_transaction';
      pays.push(...(await db.query(`SELECT '${m}' AS m, p.*, ${ymdSql('p.payment_date')} AS pay_date, ${PAY_BANK_COLS}
          FROM ${tb}_payment p ${PAY_BANK_JOIN} WHERE p.header_id = ANY($1::int[]) ORDER BY p.header_id, p.line_no, p.id`, [ids])).rows);
      whts.push(...(await db.query(`SELECT '${m}' AS m, w.header_id, w.wht_amount_lc::float AS wht_amount_lc, w.wht_rate, w.description
          FROM ${tb}_wht w WHERE w.header_id = ANY($1::int[]) ORDER BY w.header_id, w.id`, [ids])).rows);
    }
    const certs = (await db.query(`SELECT to_regclass('ap_wht_certificate') IS NOT NULL AS ok`)).rows[0].ok
      ? (await db.query(`SELECT source, header_id, string_agg(certificate_no, ', ' ORDER BY id) AS nos FROM ap_wht_certificate
          WHERE cancelled_at IS NULL AND ((source = 'AP' AND header_id = ANY($1::int[])) OR (source = 'CM' AND header_id = ANY($2::int[])))
          GROUP BY 1, 2`, [apIds, cmIds])).rows : [];
    const branches = await loadBranches(db, heads.map(x => x.branch_id));
    const companyTaxId = s((await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0]?.tax_id_number);
    const apAppr = await loadApprovers(db, 'AP_TXN', apIds);
    const cmAppr = await loadApprovers(db, 'CM_TXN', cmIds);
    const base = await loadBaseCurrency(db);
    const curOf = (x) => s(x.currency_code) || base;
    const currencies = await loadCurrencies(db, heads.map(curOf));
    // created_by เก็บทั้งชื่อผู้ใช้และรหัสผู้ใช้ (id) แล้วแต่หน้าจอ
    const users = new Map();
    for (const u of (await db.query(`SELECT id, user_name, first_name, last_name FROM sa_user WHERE user_name = ANY($1::text[]) OR id::text = ANY($1::text[])`,
      [[...new Set(heads.map(x => s(x.created_by)).filter(Boolean))]])).rows) {
      users.set(u.user_name, userDisplayName(u));
      users.set(String(u.id), userDisplayName(u));
    }

    for (const x of heads) {
      const bt = s(x.bill_to_name);
      let addr;
      if (bt) {
        const [l1, ...rest] = s(x.bill_to_address).split(/\r?\n/);
        addr = { full: s(x.bill_to_address).replace(/\s*\r?\n\s*/g, ' '), line1: s(l1), line2: rest.map(s).filter(Boolean).join(' ') };
      } else if (x.p_addr) {
        addr = thaiAddress(x.p_addr);
      } else {
        const [l1, ...rest] = s(x.p_addr_text).split(/\r?\n/);
        addr = { full: s(x.p_addr_text).replace(/\s*\r?\n\s*/g, ' '), line1: s(l1), line2: rest.map(s).filter(Boolean).join(' ') };
      }
      const code = bt ? s(x.bill_to_branch) : s(x.p_branch);
      const taxId = bt ? s(x.bill_to_tax_id) : s(x.p_tax_id);
      const name = bt || s(x.p_name);
      // AP: ใบตั้งหนี้ที่ตัด (ถ้ามี) แทนรายการในเอกสาร — จ่ายมัดจำ/รับคืนมัดจำใช้รายการในเอกสาร
      let ls = lines.filter(l => l.m === x.m && l.hid === x.id);
      if (x.m === 'AP') {
        const applied = ls.filter(l => l.ref_doc_no);
        ls = x.sys_doc_type === '80' || !ls.some(l => !l.ref_doc_no) ? applied : ls.filter(l => !l.ref_doc_no);
      }
      // ไม่มีบรรทัด (เช่น เติมเงินสดย่อย) = 1 บรรทัดจากหัวเอกสาร
      if (!ls.length) {
        ls = [{ description: s(x.description) || s(x.doc_name_thai), ref_no: s(x.ref_no), amount: num(x.before_vat), vat: num(x.vat), total: num(x.total) }];
      }
      const outLines = ls.map((l, i) => {
        const acc = [s(l.account_code), s(l.account_name)].filter(Boolean).join(' ');
        const desc = s(l.description) || s(l.account_name);
        return {
          line_no: i + 1, ref_doc_no: s(l.ref_doc_no), ref_doc_date: l.ref_doc_date || '', ref_no: s(l.ref_no),
          account_code: s(l.account_code), account_name: s(l.account_name), account_name_en: s(l.account_name_en) || s(l.account_name),
          description: desc,
          // คอลัมน์แบบฟอร์มสินค้า (ฟอร์มเดิมของ IM ใช้ได้): รหัส = เลขที่อ้างอิง/รหัสบัญชี, รายการ = รายละเอียด
          item_code: s(l.ref_doc_no) || s(l.account_code), item_name: desc, item_name_en: desc,
          item_desc: [desc, s(l.ref_no) && `(${s(l.ref_no)})`].filter(Boolean).join(' ') || acc,
          qty: null, unit: '', unit_en: '', unit_price: null, discount_percent: 0, discount_amount: 0,
          amount: round2(num(l.amount)), vat_rate: 0, vat_amount: round2(num(l.vat)), line_total: round2(num(l.total)),
        };
      });
      const pp = pays.filter(p => p.m === x.m && p.header_id === x.id);
      const ww = whts.filter(w => w.m === x.m && w.header_id === x.id);
      const cert = certs.find(c => c.source === x.m && c.header_id === x.id);
      const pf = paymentFields({ pays: pp, whts: ww.map(w => ({ ...w, certificate_no: '' })), rate: x.rate });
      const total = round2(num(x.total));
      const wht = pf.wht_amount;
      // ยอดสุทธิ = รวมทุกรายการจ่าย/รับ (รวมหักกลบ/วิธีอื่น) ไม่มีรายการ = ยอดรวม - ภาษีหัก ณ ที่จ่าย
      const net = pp.length ? round2(pp.reduce((t, p) => t + num(p.amount_fc), 0)) : round2(total - wht);
      const a = (x.m === 'AP' ? apAppr : cmAppr).get(x.id);
      const br = branches.get(x.branch_id) || branches.get(0);
      out.set(`${x.m}:${x.id}`, {
        x, lines: outLines,
        party: {
          code: s(x.p_code), name, name_en: bt || s(x.p_name_en) || name, address: addr.full, address1: addr.line1, address2: addr.line2,
          tax_id: taxId, branch_label: taxBranchTh(code), tax_id_branch: [taxId, taxBranchTh(code)].filter(Boolean).join(' '),
        },
        common: {
          ...br, ...companyTaxFields(companyTaxId, br),
          doc_no: s(x.doc_no), doc_date: x.doc_date,
          doc_type_code: s(x.doc_code), doc_type_name: s(x.doc_name_thai), doc_type_name_en: s(x.doc_name_eng) || s(x.doc_name_thai),
          tax_invoice_no: s(x.tax_invoice_no) || s(x.ref_no), tax_invoice_date: x.tax_invoice_date || '',
          gl_doc_no: s(x.gl_doc_no), description: s(x.description), ref_no: s(x.ref_no),
          bank_account_name: s(x.bank_account_name), bank_account_no: s(x.bank_account_no),
          prepared_by: users.get(s(x.created_by)) || s(x.created_by),
          ...approverFields(a, ''),
          ...currencyFields(currencies, curOf(x)), currency_code: curOf(x), exchange_rate: num(x.rate) || 1,
          subtotal: round2(num(x.subtotal)), discount_amount: round2(num(x.discount)), before_vat: round2(num(x.before_vat)),
          vat_rate: 0, vat_amount: round2(num(x.vat)), total_amount: total, amount_text: amountWords(total, curOf(x)),
          base_currency_code: base, total_amount_lc: round2(num(x.total_lc)),
          line_count: outLines.length,
          ...pf,
          wht_certificate_nos: s(cert?.nos),
        },
        net, netLc: round2(net * (num(x.rate) || 1)), cur: curOf(x),
      });
    }
    return out;
  };

  // ── ใบสำคัญจ่าย AP/CM (ฟิลด์ชุดเดียวกับใบสำคัญจ่ายของ IM '14') ───────────────────────────
  const listPv = listFor(PV_TYPES);
  const loadPv = async (db, keys) => {
    const out = new Map();
    for (const [k, c] of await loadCommon(db, keys)) {
      const p = c.party;
      out.set(k, {
        header: {
          ...c.common,
          vendor_code: p.code, vendor_name: p.name, vendor_name_en: p.name_en, vendor_address: p.address,
          vendor_address1: p.address1, vendor_address2: p.address2, vendor_tax_id: p.tax_id, vendor_branch_label: p.branch_label,
          vendor_tax_id_branch: p.tax_id_branch,
          tax_invoice_kind: '', tax_invoice_kind_en: '',
          ap_invoice_no: c.lines.map(l => l.ref_doc_no).filter(Boolean).join(', '),
          payment_no: c.common.doc_no, payment_date: c.common.doc_date, warehouse_name: '', warehouse_name_en: '',
          requested_by: c.common.prepared_by, total_qty: 0, deposit_doc_nos: '', deposit_total: 0, amount_due: c.common.total_amount,
          net_paid: c.net, net_paid_text: amountWords(c.net, c.cur), net_paid_text_en: englishAmountText(c.net, c.cur), net_paid_lc: c.netLc,
        },
        lines: c.lines,
      });
    }
    return out;
  };

  // ── ใบสำคัญรับ (ใหม่) ───────────────────────────────────────────────────────────────
  const RECEIPT_VOUCHER = {
    key: 'RECEIPT_VOUCHER',
    name_th: 'ใบสำคัญรับ',
    name_en: 'Receipt Voucher',
    party: 'customer',
    menu: null,
    docTypes: RV_TYPES,
    allowDraft: true,
    fields: [
      ...COMPANY_FIELDS,
      f('payer_code', 'รหัสผู้จ่ายเงิน', 'Payer code', 'party'),
      f('payer_name', 'ชื่อผู้จ่ายเงิน', 'Payer name', 'party'),
      f('payer_name_en', 'ชื่อผู้จ่ายเงิน (อังกฤษ)', 'Payer name (EN)', 'party'),
      f('payer_address', 'ที่อยู่ผู้จ่ายเงิน', 'Payer address', 'party'),
      f('payer_address1', 'ที่อยู่ผู้จ่ายเงิน บรรทัด 1', 'Payer address line 1', 'party'),
      f('payer_address2', 'ที่อยู่ผู้จ่ายเงิน บรรทัด 2', 'Payer address line 2', 'party'),
      f('payer_tax_id', 'เลขประจำตัวผู้เสียภาษีผู้จ่ายเงิน', 'Payer tax ID', 'party'),
      f('payer_branch_label', 'สำนักงานใหญ่/สาขาที่ xxxxx (ผู้จ่ายเงิน)', 'Head office/Branch xxxxx (payer)', 'party'),
      f('payer_tax_id_branch', 'เลขผู้เสียภาษี + สาขา (ผู้จ่ายเงิน)', 'Tax ID + branch (payer)', 'party'),
      f('doc_no', 'เลขที่เอกสาร', 'Document no.', 'document'),
      f('doc_date', 'วันที่เอกสาร', 'Document date', 'document', 'date'),
      f('doc_type_code', 'รหัสประเภทเอกสาร', 'Doc type code', 'document'),
      f('doc_type_name', 'ชื่อประเภทเอกสาร', 'Doc type name', 'document'),
      f('doc_type_name_en', 'ชื่อประเภทเอกสาร (อังกฤษ)', 'Doc type name (EN)', 'document'),
      f('ref_no', 'เลขที่อ้างอิง', 'Reference no.', 'document'),
      f('tax_invoice_no', 'เลขที่ใบกำกับภาษี/ใบเสร็จ', 'Tax invoice / receipt no.', 'document'),
      f('tax_invoice_date', 'วันที่ใบกำกับภาษี', 'Tax invoice date', 'document', 'date'),
      f('gl_doc_no', 'เลขที่รายการบัญชี', 'GL voucher no.', 'document'),
      f('bank_account_name', 'บัญชีเงินฝากที่รับเงิน', 'Receiving bank account', 'document'),
      f('bank_account_no', 'เลขที่บัญชีที่รับเงิน', 'Receiving account no.', 'document'),
      f('description', 'หมายเหตุ', 'Remark', 'document'),
      f('prepared_by', 'ผู้จัดทำ', 'Prepared by', 'document'),
      f('approver_code', 'รหัสผู้อนุมัติ', 'Approver code', 'document'),
      f('approver_name', 'ชื่อผู้อนุมัติ', 'Approver name', 'document'),
      f('approve_date', 'วันที่อนุมัติ', 'Approval date', 'document', 'date'),
      f('currency_code', 'สกุลเงิน', 'Currency', 'document'),
      f('currency_name', 'ชื่อสกุลเงิน', 'Currency name', 'document'),
      f('currency_name_en', 'ชื่อสกุลเงิน (อังกฤษ)', 'Currency name (EN)', 'document'),
      f('exchange_rate', 'อัตราแลกเปลี่ยน', 'Exchange rate', 'document', 'number'),
      f('subtotal', 'รวมเงิน', 'Subtotal', 'total', 'money'),
      f('vat_amount', 'ภาษีขาย', 'Output VAT', 'total', 'money'),
      f('total_amount', 'จำนวนเงินรวมทั้งสิ้น', 'Grand total', 'total', 'money'),
      f('amount_text', 'จำนวนเงินรวมตัวอักษร', 'Grand total in words', 'total'),
      f('wht_amount', 'ภาษีถูกหัก ณ ที่จ่าย', 'Withholding tax deducted', 'total', 'money'),
      f('net_received', 'ยอดรับสุทธิ', 'Net received', 'total', 'money'),
      f('net_received_text', 'ยอดรับสุทธิตัวอักษร', 'Net received in words', 'total'),
      f('net_received_text_en', 'ยอดรับสุทธิตัวอักษร (อังกฤษ)', 'Net received in words (EN)', 'total'),
      f('base_currency_code', 'สกุลเงินหลัก', 'Base currency', 'total'),
      f('total_amount_lc', 'จำนวนเงินรวม (สกุลเงินหลัก)', 'Grand total (base currency)', 'total', 'money'),
      f('net_received_lc', 'ยอดรับสุทธิ (สกุลเงินหลัก)', 'Net received (base currency)', 'total', 'money'),
      f('line_count', 'จำนวนรายการ', 'Line count', 'total', 'number'),
      f('payment_methods', 'วิธีรับเงิน (ชื่อ + จำนวนเงิน)', 'Receipt methods (name + amount)', 'payment'),
      f('payment_methods_en', 'วิธีรับเงิน (อังกฤษ)', 'Receipt methods (EN)', 'payment'),
      f('cash_amount', 'รับเป็นเงินสด', 'Received in cash', 'payment', 'money'),
      f('check_amount', 'รับเป็นเช็ค', 'Received by cheque', 'payment', 'money'),
      f('transfer_amount', 'รับเป็นเงินโอน', 'Received by transfer', 'payment', 'money'),
      f('qr_amount', 'รับผ่าน QR/พร้อมเพย์', 'Received by QR/PromptPay', 'payment', 'money'),
      f('other_amount', 'รับวิธีอื่น', 'Received by other methods', 'payment', 'money'),
      f('cash_mark', 'เครื่องหมาย X เงินสด', 'X mark: cash', 'payment'),
      f('check_mark', 'เครื่องหมาย X เช็ค', 'X mark: cheque', 'payment'),
      f('transfer_mark', 'เครื่องหมาย X เงินโอน/QR', 'X mark: transfer/QR', 'payment'),
      f('check_details', 'รายละเอียดเช็ค (เลขที่ ธนาคาร สาขา)', 'Cheque details (no., bank, branch)', 'payment'),
      f('check_details_en', 'รายละเอียดเช็ค (อังกฤษ)', 'Cheque details (EN)', 'payment'),
      f('payment_refs', 'เลขที่อ้างอิงการรับเงิน', 'Receipt reference nos.', 'payment'),
      ...PRINT_FIELDS,
      f('line_no', 'ลำดับ', 'No.', 'line', 'number', 'L'),
      f('ref_doc_no', 'เลขที่เอกสารอ้างอิง', 'Reference doc no.', 'line', 'text', 'L'),
      f('ref_doc_date', 'วันที่เอกสารอ้างอิง', 'Reference doc date', 'line', 'date', 'L'),
      f('ref_no', 'เลขที่ใบกำกับ/อ้างอิง', 'Invoice / reference no.', 'line', 'text', 'L'),
      f('account_code', 'รหัสบัญชี', 'Account code', 'line', 'text', 'L'),
      f('account_name', 'ชื่อบัญชี', 'Account name', 'line', 'text', 'L'),
      f('account_name_en', 'ชื่อบัญชี (อังกฤษ)', 'Account name (EN)', 'line', 'text', 'L'),
      f('description', 'รายละเอียด', 'Description', 'line', 'text', 'L'),
      f('item_desc', 'รายการ', 'Item', 'line', 'text', 'L'),
      f('amount', 'จำนวนเงิน', 'Amount', 'line', 'money', 'L'),
      f('vat_amount', 'ภาษี', 'VAT', 'line', 'money', 'L'),
      f('line_total', 'จำนวนเงินรวมภาษี', 'Amount incl. VAT', 'line', 'money', 'L'),
    ],
    listDocs: listFor(RV_TYPES),
    loadDocs: async (db, keys) => {
      const out = new Map();
      for (const [k, c] of await loadCommon(db, keys)) {
        const p = c.party;
        out.set(k, {
          header: {
            ...c.common,
            payer_code: p.code, payer_name: p.name, payer_name_en: p.name_en, payer_address: p.address,
            payer_address1: p.address1, payer_address2: p.address2, payer_tax_id: p.tax_id, payer_branch_label: p.branch_label,
            payer_tax_id_branch: p.tax_id_branch,
            net_received: c.net, net_received_text: amountWords(c.net, c.cur), net_received_text_en: englishAmountText(c.net, c.cur),
            net_received_lc: c.netLc,
          },
          lines: c.lines,
        });
      }
      return out;
    },
  };

  // ฟิลด์บรรทัดเพิ่มของใบสำคัญจ่าย (ใช้ร่วมกับฟอร์มใหม่ของ AP/CM)
  const PV_EXTRA_FIELDS = [
    f('ref_no', 'เลขที่อ้างอิง', 'Reference no.', 'document'),
    f('bank_account_name', 'บัญชีเงินฝากที่จ่าย', 'Paying bank account', 'document'),
    f('bank_account_no', 'เลขที่บัญชีที่จ่าย', 'Paying account no.', 'document'),
    f('ref_doc_no', 'เลขที่เอกสารอ้างอิง', 'Reference doc no.', 'line', 'text', 'L'),
    f('ref_doc_date', 'วันที่เอกสารอ้างอิง', 'Reference doc date', 'line', 'date', 'L'),
    f('ref_no', 'เลขที่ใบกำกับ/อ้างอิง', 'Invoice / reference no.', 'line', 'text', 'L'),
    f('account_code', 'รหัสบัญชี', 'Account code', 'line', 'text', 'L'),
    f('account_name', 'ชื่อบัญชี', 'Account name', 'line', 'text', 'L'),
    f('account_name_en', 'ชื่อบัญชี (อังกฤษ)', 'Account name (EN)', 'line', 'text', 'L'),
  ];

  return { RECEIPT_VOUCHER, PV_TYPES, listPv, loadPv, PV_EXTRA_FIELDS };
};
