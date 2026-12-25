// แหล่งข้อมูลพิมพ์ ใบขออนุมัติจ่าย/แจ้งชำระเงิน (Remittance Advice) — REMITTANCE_ADVICE (user 2026-12-25)
//   เดิมเป็น PDF ตายตัวในหน้า ApRemittanceAdviceScreen (/ap_remittance_advice) — ย้ายมาเป็นแหล่งข้อมูลของระบบแบบฟอร์ม
//   เอกสาร 1 ใบ = รายการจ่าย cm_payment 1 แถว, key = CMP:<id> (ครอบคลุมเหมือนหน้าเดิม: จ่ายจาก AP / คืนเงิน AR / จ่าย CM)
//   สิทธิ์: ประเภทเอกสารต้นทางของรายการจ่าย (ใบจ่ายชำระ/จ่ายมัดจำ AP, คืนเงินลูกค้า AR, รายการจ่าย CM)
//   บรรทัด: จ่ายจาก AP = ใบตั้งหนี้ที่ตัดชำระ (ap_transaction_apply) หรือรายการในใบขออนุมัติจ่าย; อื่นๆ = เอกสารต้นทางเอง
// helper ร่วมส่งมาจาก utils/printDataSources.js (หลีกเลี่ยง require วนกัน)

module.exports = (h) => {
  const { f, COMPANY_FIELDS, PRINT_FIELDS, ymdSql, num, round2, s, thaiAddress, bahtText, englishAmountText, loadBranches, companyTaxFields, userDisplayName, loadBaseCurrency } = h;

  const taxBranchTh = (code) => (!code ? '' : code === '00000' ? 'สำนักงานใหญ่' : `สาขาที่ ${code}`);
  const taxBranchEn = (code) => (!code ? '' : code === '00000' ? 'Head Office' : `Branch ${code}`);
  const STATUS_TH = { Cleared: 'เคลียร์แล้ว', Pending: 'รอเคลียร์' };
  const STATUS_EN = { Cleared: 'Cleared', Pending: 'Pending' };
  const METHOD_TH = { TRANSFER: 'เงินโอน', CHECK: 'เช็ค', CASH: 'เงินสด' };
  const METHOD_EN = { TRANSFER: 'Transfer', CHECK: 'Cheque', CASH: 'Cash' };
  const VOID = `('Cancelled','Canceled','Voided','Void','Deleted')`;
  // ชื่อธนาคารตัด "จำกัด (มหาชน)" ท้ายชื่อ (เหมือนวิธีชำระในฟอร์มอื่น)
  const shortBank = (v) => v.replace(/\s*จำกัด\s*(\(มหาชน\))?\s*$/, '');
  const keyIds = (keys) => keys.filter(k => k.startsWith('CMP:')).map(k => Number(k.split(':')[1])).filter(Boolean);
  // ประเภทเอกสารต้นทางของรายการจ่าย
  const ORIGIN = `COALESCE(ap.doc_id, ar.doc_id, cm.doc_id)`;
  const ORIGIN_JOIN = `LEFT JOIN ap_transaction ap ON ap.id = p.ap_transaction_id
          LEFT JOIN ar_transaction ar ON ar.id = p.ar_transaction_id
          LEFT JOIN cm_transaction cm ON cm.id = p.cm_transaction_id`;

  const REMITTANCE_ADVICE = {
    key: 'REMITTANCE_ADVICE',
    name_th: 'ใบขออนุมัติจ่าย/แจ้งชำระเงิน',
    name_en: 'Remittance Advice',
    party: 'payee', // หัวคอลัมน์ "ผู้รับเงิน" (ผู้ขาย พนักงาน หรือผู้รับอื่น)
    menu: 'ApRemittanceAdviceScreen',
    allowDraft: false,
    docTypes: [
      { module: 'AP', sys_module: '21', sys_doc_types: ['60', '80'] },
      { module: 'AR', sys_module: '11', sys_doc_types: ['65'] },
      { module: 'CM', sys_module: '81', sys_doc_types: ['20', '30', '40', '50', '70'] },
    ],
    fields: [
      ...COMPANY_FIELDS,
      f('doc_no', 'เลขที่เอกสาร (ใบจ่ายชำระ/เอกสารต้นทาง)', 'Document no. (payment / source doc)', 'document'),
      f('doc_date', 'วันที่จ่าย', 'Payment date', 'document', 'date'),
      f('doc_type_code', 'รหัสประเภทเอกสารต้นทาง', 'Source doc type code', 'document'),
      f('doc_type_name', 'ชื่อประเภทเอกสารต้นทาง', 'Source doc type name', 'document'),
      f('doc_type_name_en', 'ชื่อประเภทเอกสารต้นทาง (อังกฤษ)', 'Source doc type name (EN)', 'document'),
      f('run_no', 'เลขที่ใบขออนุมัติจ่าย', 'Payment run no.', 'document'),
      f('run_date', 'วันที่ใบขออนุมัติจ่าย', 'Payment run date', 'document', 'date'),
      f('payment_method', 'วิธีจ่าย', 'Payment method', 'document'),
      f('payment_method_en', 'วิธีจ่าย (อังกฤษ)', 'Payment method (EN)', 'document'),
      f('bank_name', 'ธนาคารที่จ่าย', 'Paying bank', 'document'),
      f('bank_name_en', 'ธนาคารที่จ่าย (อังกฤษ)', 'Paying bank (EN)', 'document'),
      f('bank_account_code', 'รหัสบัญชีที่จ่าย', 'Paying account code', 'document'),
      f('bank_account_name', 'ชื่อบัญชีที่จ่าย', 'Paying account name', 'document'),
      f('bank_account_number', 'เลขที่บัญชีที่จ่าย', 'Paying account no.', 'document'),
      f('paid_from', 'จ่ายจากบัญชี (ธนาคาร รหัส เลขที่บัญชี)', 'Paid from (bank, code, account no.)', 'document'),
      f('check_no', 'เลขที่เช็ค', 'Cheque no.', 'document'),
      f('check_date', 'วันที่เช็ค', 'Cheque date', 'document', 'date'),
      f('status_label', 'สถานะรายการจ่าย (เคลียร์แล้ว/รอเคลียร์)', 'Payment status', 'document'),
      f('status_label_en', 'สถานะรายการจ่าย (อังกฤษ)', 'Payment status (EN)', 'document'),
      f('clearing_date', 'วันที่เคลียร์', 'Clearing date', 'document', 'date'),
      f('description', 'หมายเหตุ', 'Remark', 'document'),
      f('prepared_by', 'ผู้จัดทำ', 'Prepared by', 'document'),
      f('vendor_code', 'รหัสผู้รับเงิน', 'Payee code', 'vendor'),
      f('vendor_name', 'ชื่อผู้รับเงิน', 'Payee name', 'vendor'),
      f('vendor_name_en', 'ชื่อผู้รับเงิน (อังกฤษ)', 'Payee name (EN)', 'vendor'),
      f('vendor_address', 'ที่อยู่ผู้รับเงิน', 'Payee address', 'vendor'),
      f('vendor_address1', 'ที่อยู่ผู้รับเงิน บรรทัด 1', 'Payee address line 1', 'vendor'),
      f('vendor_address2', 'ที่อยู่ผู้รับเงิน บรรทัด 2', 'Payee address line 2', 'vendor'),
      f('vendor_tax_id', 'เลขผู้เสียภาษีผู้รับเงิน', 'Payee tax ID', 'vendor'),
      f('vendor_tax_id_branch', 'เลขผู้เสียภาษี + สาขา (ผู้รับเงิน)', 'Tax ID + branch (payee)', 'vendor'),
      f('vendor_tax_id_branch_en', 'เลขผู้เสียภาษี + สาขา (ผู้รับเงิน) อังกฤษ', 'Tax ID + branch (payee, EN)', 'vendor'),
      f('vendor_bank_name', 'ธนาคารรับเงินของผู้รับ', 'Payee bank', 'vendor'),
      f('vendor_bank_branch', 'สาขาธนาคารรับเงิน', 'Payee bank branch', 'vendor'),
      f('vendor_bank_account_no', 'เลขที่บัญชีรับเงิน', 'Payee account no.', 'vendor'),
      f('vendor_bank_account_name', 'ชื่อบัญชีรับเงิน', 'Payee account name', 'vendor'),
      f('vendor_bank_text', 'บัญชีรับเงิน (ธนาคาร เลขที่ ชื่อบัญชี)', 'Receiving account (bank, no., name)', 'vendor'),
      f('currency_code', 'สกุลเงิน', 'Currency', 'total'),
      f('base_currency_code', 'สกุลเงินหลัก', 'Base currency', 'total'),
      f('amount_fc', 'ยอดจ่าย (สกุลเงินเอกสาร)', 'Amount paid (doc currency)', 'total', 'money'),
      f('total_invoice_amount', 'รวมยอดใบแจ้งหนี้', 'Total invoice amount', 'total', 'money'),
      f('total_this_payment', 'รวมชำระครั้งนี้ (ก่อนหัก ณ ที่จ่าย)', 'Total this payment (before WHT)', 'total', 'money'),
      f('wht_amount', 'ภาษีหัก ณ ที่จ่าย', 'Withholding tax', 'total', 'money'),
      f('total_amount', 'ยอดชำระทั้งสิ้น', 'Total payment', 'total', 'money'),
      f('amount_text', 'ยอดชำระ (ตัวอักษร)', 'Amount in words (Thai)', 'total'),
      f('amount_text_en', 'ยอดชำระ (ตัวอักษร อังกฤษ)', 'Amount in words (EN)', 'total'),
      f('line_count', 'จำนวนรายการ', 'Line count', 'total', 'number'),
      ...PRINT_FIELDS,
      f('line_no', 'ลำดับ', 'No.', 'line', 'number', 'L'),
      f('invoice_no', 'เลขที่ใบแจ้งหนี้', 'Invoice no.', 'line', 'text', 'L'),
      f('invoice_date', 'วันที่ใบ', 'Invoice date', 'line', 'date', 'L'),
      f('due_date', 'วันครบกำหนด', 'Due date', 'line', 'date', 'L'),
      f('tax_invoice_no', 'เลขที่ใบกำกับภาษีผู้ขาย', 'Vendor tax invoice no.', 'line', 'text', 'L'),
      f('invoice_amount', 'ยอดใบแจ้งหนี้', 'Invoice amount', 'line', 'money', 'L'),
      f('this_payment', 'ชำระครั้งนี้', 'This payment', 'line', 'money', 'L'),
    ],

    // opts: docIds, docNoFrom/To, dateFrom/To, keys, limit
    listDocs: async (db, opts) => {
      const p = [(opts.docIds || []).map(Number)];
      const c = [`${ORIGIN} = ANY($1::int[])`, `COALESCE(p.status, '') NOT IN ${VOID}`];
      if (opts.keys) { p.push(keyIds(opts.keys)); c.push(`p.id = ANY($${p.length}::int[])`); }
      if (opts.docNoFrom) { p.push(opts.docNoFrom); c.push(`p.ap_doc_no >= $${p.length}`); }
      if (opts.docNoTo) { p.push(opts.docNoTo); c.push(`p.ap_doc_no <= $${p.length}`); }
      if (opts.dateFrom) { p.push(opts.dateFrom); c.push(`p.payment_date >= $${p.length}::date`); }
      if (opts.dateTo) { p.push(opts.dateTo); c.push(`p.payment_date <= $${p.length}::date`); }
      const rows = (await db.query(`
        SELECT p.id, p.ap_doc_no, ${ymdSql('p.payment_date')} AS doc_date, p.status, p.amount_lc::float AS amt, p.currency_code,
               p.payee_code, p.payee_name_th, v.vendor_name_en, d.doc_code, d.sys_doc_type
          FROM cm_payment p
          ${ORIGIN_JOIN}
          LEFT JOIN sa_module_document d ON d.id = ${ORIGIN}
          LEFT JOIN ap_vendor v ON p.payee_type = 'VENDOR' AND v.id = p.payee_id
         WHERE ${c.join(' AND ')}
         ORDER BY p.payment_date, p.ap_doc_no, p.id${opts.keys ? '' : ` LIMIT ${Number(opts.limit) || 2001}`}`, p)).rows;
      return rows.map(r => ({
        key: `CMP:${r.id}`, module: 'CMP', id: r.id, doc_code: s(r.doc_code), sys_doc_type: s(r.sys_doc_type),
        doc_no: s(r.ap_doc_no) || `#${r.id}`, doc_date: r.doc_date, status: r.status, is_draft: false,
        customer_code: s(r.payee_code), customer_name: s(r.payee_name_th), customer_name_en: s(r.vendor_name_en) || s(r.payee_name_th), // คอลัมน์คู่ค้าของหน้าพิมพ์ = ผู้รับเงิน
        total_amount: round2(num(r.amt)), currency_code: '', is_base_currency: true,
      }));
    },

    loadDocs: async (db, keys) => {
      const out = new Map();
      const ids = keyIds(keys);
      if (!ids.length) return out;
      const heads = (await db.query(`
        SELECT p.*, ${ymdSql('p.payment_date')} AS pay_ymd, ${ymdSql('p.check_date')} AS check_ymd, ${ymdSql('p.clearing_date')} AS clear_ymd,
               p.amount_lc::float AS amt, p.amount_fc::float AS amt_fc,
               ba.account_code AS ba_code, ba.account_name_th AS ba_name, ba.account_name_en AS ba_name_en, ba.account_number AS ba_no,
               cb.bank_name_thai AS bank_th, cb.bank_name_eng AS bank_en,
               pm.method_name_th, pm.method_name_en,
               d.doc_code, d.doc_name_thai, d.doc_name_eng,
               COALESCE(ap.description, ar.description, cm.description) AS src_desc,
               COALESCE(NULLIF(p.created_by::text, ''), ap.created_by::text, ar.created_by::text, cm.created_by::text) AS maker,
               r.run_number, ${ymdSql('r.run_date')} AS run_ymd,
               v.vendor_name_en, v.tax_id AS v_tax_id, v.tax_branch_code AS v_branch, to_jsonb(va) AS v_addr,
               vb.bank_name AS vb_bank, vb.branch_name AS vb_branch, vb.account_number AS vb_no, vb.account_name AS vb_name
          FROM cm_payment p
          ${ORIGIN_JOIN}
          LEFT JOIN sa_module_document d ON d.id = ${ORIGIN}
          LEFT JOIN cm_bank_account ba ON ba.id = p.bank_account_id
          LEFT JOIN cd_bank cb ON cb.id = ba.bank_id
          LEFT JOIN cm_payment_method pm ON pm.id = p.payment_method_id
          LEFT JOIN ap_payment_run r ON r.id = p.ap_payment_run_id
          LEFT JOIN ap_vendor v ON p.payee_type = 'VENDOR' AND v.id = p.payee_id
          LEFT JOIN LATERAL (SELECT * FROM ap_vendor_address x WHERE x.vendor_id = v.id
                              ORDER BY x.is_default DESC NULLS LAST, x.id LIMIT 1) va ON TRUE
          LEFT JOIN LATERAL (SELECT * FROM ap_vendor_bank_account x WHERE x.vendor_id = v.id
                              ORDER BY x.is_default DESC NULLS LAST, x.id LIMIT 1) vb ON TRUE
         WHERE p.id = ANY($1::int[])`, [ids])).rows;
      if (!heads.length) return out;

      // บรรทัด 1) ใบขออนุมัติจ่าย: รายการของผู้รับรายนี้ในใบนั้น
      const runIds = [...new Set(heads.filter(x => x.ap_payment_run_id).map(x => x.ap_payment_run_id))];
      const runLines = runIds.length ? (await db.query(`
        SELECT run_id, vendor_id, invoice_no, ${ymdSql('invoice_date')} AS inv_date, ${ymdSql('due_date')} AS due,
               invoice_amount_lc::float AS inv_amt, payment_amount_lc::float AS pay_amt
          FROM ap_payment_run_detail WHERE run_id = ANY($1::int[]) ORDER BY run_id, sort_order, id`, [runIds])).rows : [];
      // 2) ใบจ่ายชำระ AP: ใบตั้งหนี้ที่ตัดชำระ
      const apIds = [...new Set(heads.filter(x => x.ap_transaction_id).map(x => x.ap_transaction_id))];
      const applies = apIds.length ? (await db.query(`
        SELECT a.transaction_id, x.doc_no, ${ymdSql('x.doc_date')} AS inv_date, ${ymdSql('x.due_date')} AS due,
               to_jsonb(x)->>'tax_invoice_no' AS tax_invoice_no, x.total_amount_lc::float AS inv_amt, a.applied_amount_lc::float AS pay_amt
          FROM ap_transaction_apply a JOIN ap_transaction x ON x.id = a.applied_to_id
         WHERE a.transaction_id = ANY($1::int[]) ORDER BY a.transaction_id, x.doc_date, x.doc_no, a.id`, [apIds])).rows : [];
      const whts = apIds.length ? (await db.query(`SELECT header_id, SUM(wht_amount_lc)::float AS w FROM ap_transaction_wht
           WHERE header_id = ANY($1::int[]) GROUP BY header_id`, [apIds]).catch(() => ({ rows: [] }))).rows : [];
      // 3) เอกสารต้นทางเอง (AR / CM / AP ที่ไม่มีการตัดชำระ)
      const srcDocs = (await db.query(`
        SELECT p.id, COALESCE(ap.doc_no, ar.doc_no, cm.doc_no) AS doc_no,
               ${ymdSql('COALESCE(ap.doc_date, ar.doc_date, cm.doc_date)')} AS inv_date,
               ${ymdSql('COALESCE(ap.due_date, ar.due_date)')} AS due,
               COALESCE(ap.total_amount_lc, ar.total_amount_lc, cm.total_amount_lc)::float AS inv_amt
          FROM cm_payment p ${ORIGIN_JOIN} WHERE p.id = ANY($1::int[])`, [ids])).rows;

      const creators = [...new Set(heads.map(x => s(x.maker)).filter(Boolean))];
      const users = creators.length ? (await db.query(`SELECT id, user_name, first_name, last_name FROM sa_user
           WHERE user_name = ANY($1::text[]) OR id::text = ANY($1::text[])`, [creators])).rows : [];
      const userOf = (v) => { const u = users.find(x => x.user_name === v || String(x.id) === v); return u ? userDisplayName(u) : v; };
      const company = (await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0] || {};
      const branches = await loadBranches(db, []);
      const br = branches.get(0) || {};
      const base = s(await loadBaseCurrency(db)) || 'THB';

      for (const x of heads) {
        let lines;
        const rl = runLines.filter(l => l.run_id === x.ap_payment_run_id && l.vendor_id === x.payee_id);
        const al = applies.filter(l => l.transaction_id === x.ap_transaction_id);
        if (x.ap_payment_run_id && rl.length) {
          lines = rl.map(l => ({ invoice_no: s(l.invoice_no), invoice_date: l.inv_date || '', due_date: l.due || '', tax_invoice_no: '', invoice_amount: round2(num(l.inv_amt)), this_payment: round2(num(l.pay_amt)) }));
        } else if (al.length) {
          lines = al.map(l => ({ invoice_no: s(l.doc_no), invoice_date: l.inv_date || '', due_date: l.due || '', tax_invoice_no: s(l.tax_invoice_no), invoice_amount: round2(num(l.inv_amt)), this_payment: round2(num(l.pay_amt)) }));
        } else {
          const sd = srcDocs.find(d => d.id === x.id) || {};
          lines = [{ invoice_no: s(sd.doc_no) || s(x.ap_doc_no), invoice_date: sd.inv_date || x.pay_ymd || '', due_date: sd.due || '', tax_invoice_no: '',
            invoice_amount: round2(num(sd.inv_amt) || num(x.amt)), this_payment: round2(num(x.amt)) }];
        }
        lines = lines.map((l, i) => ({ line_no: i + 1, ...l }));
        const amt = round2(num(x.amt));
        const totalPay = round2(lines.reduce((t, l) => t + num(l.this_payment), 0));
        const wht = round2(num(whts.find(w => w.header_id === x.ap_transaction_id)?.w));
        const addr = x.v_addr ? thaiAddress(x.v_addr) : { full: '', line1: '', line2: '' };
        const code = s(x.v_branch);
        const taxId = s(x.v_tax_id);
        const bankTh = shortBank(s(x.bank_th)) || s(x.ba_name), bankEn = s(x.bank_en) || s(x.ba_name_en) || bankTh;
        const mType = s(x.payment_method_type).toUpperCase();
        out.set(`CMP:${x.id}`, {
          header: {
            ...br, ...companyTaxFields(s(company.tax_id_number), br),
            doc_no: s(x.ap_doc_no) || `#${x.id}`, doc_date: x.pay_ymd || '',
            doc_type_code: s(x.doc_code), doc_type_name: s(x.doc_name_thai), doc_type_name_en: s(x.doc_name_eng) || s(x.doc_name_thai),
            run_no: s(x.run_number), run_date: x.run_ymd || '',
            payment_method: s(x.method_name_th) || METHOD_TH[mType] || mType,
            payment_method_en: s(x.method_name_en) || METHOD_EN[mType] || s(x.method_name_th) || mType,
            bank_name: bankTh, bank_name_en: bankEn,
            bank_account_code: s(x.ba_code), bank_account_name: s(x.ba_name), bank_account_number: s(x.ba_no),
            paid_from: [bankTh, s(x.ba_code), s(x.ba_no)].filter(Boolean).join(' '),
            check_no: s(x.check_no), check_date: x.check_ymd || '',
            status_label: STATUS_TH[x.status] || s(x.status), status_label_en: STATUS_EN[x.status] || s(x.status), clearing_date: x.clear_ymd || '',
            description: s(x.remark) || s(x.src_desc), prepared_by: userOf(s(x.maker)),
            vendor_code: s(x.payee_code), vendor_name: s(x.payee_name_th), vendor_name_en: s(x.vendor_name_en) || s(x.payee_name_th),
            vendor_address: addr.full, vendor_address1: addr.line1, vendor_address2: addr.line2,
            vendor_tax_id: taxId,
            vendor_tax_id_branch: [taxId, taxBranchTh(code)].filter(Boolean).join(' '),
            vendor_tax_id_branch_en: [taxId, taxBranchEn(code)].filter(Boolean).join(' '),
            vendor_bank_name: s(x.vb_bank), vendor_bank_branch: s(x.vb_branch), vendor_bank_account_no: s(x.vb_no), vendor_bank_account_name: s(x.vb_name),
            vendor_bank_text: [s(x.vb_bank), s(x.vb_branch) && `สาขา${s(x.vb_branch)}`, s(x.vb_no), s(x.vb_name)].filter(Boolean).join(' '),
            currency_code: s(x.currency_code) || base, base_currency_code: base, amount_fc: round2(num(x.amt_fc) || amt),
            total_invoice_amount: round2(lines.reduce((t, l) => t + num(l.invoice_amount), 0)),
            total_this_payment: totalPay, wht_amount: wht,
            total_amount: amt, amount_text: bahtText(amt), amount_text_en: englishAmountText(amt, base),
            line_count: lines.length,
          },
          lines,
        });
      }
      return out;
    },
  };

  return { REMITTANCE_ADVICE };
};
