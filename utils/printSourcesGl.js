// แหล่งข้อมูลพิมพ์ ใบสำคัญ GL — GL_VOUCHER (user 2026-12-13)
//   ฟอร์มเดียวใช้กับทุกประเภทเอกสาร GL (sys_module '01'): ชื่อหัวฟอร์ม = ชื่อประเภทเอกสาร (doc_title) เช่น ใบสำคัญทั่วไป(JV) / ใบสำคัญรับ(RV)
//   เอกสาร 1 ใบ = gl_entry_header 1 แถว, key = GL:<gl_entry_header.id> · ร่าง (Draft) พิมพ์ได้แบบมีลายน้ำ "ร่าง" ไม่นับครั้ง
//   เอกสารต้นทาง (ref_doc_id = ประเภทเอกสารของโมดูล, ref_doc_no = เลขที่) → ผู้รับ/ผู้จ่ายเงิน + วิธีรับ/จ่าย (AR/AP) ส่วนเอกสาร GL ที่บันทึกเองไม่มี
//   ตัวอย่างแบบเดิม (ระบบเก่า): ครึ่ง A4 กระดาษต่อเนื่องสำเนาในตัว — แม่แบบ _starterGlVoucher ใน im_print_form_templates.dart
// helper ร่วมส่งมาจาก utils/printDataSources.js (หลีกเลี่ยง require วนกัน)

module.exports = (h) => {
  const { f, COMPANY_FIELDS, PRINT_FIELDS, ymdSql, num, round2, s, bahtText, englishAmountText, loadBranches, companyTaxFields } = h;

  const MONTH_TH = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
  const MONTH_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const money = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dmyy = (d) => { const [y, m, dd] = s(d).split('-'); return y ? `${dd}/${m}/${y.substring(2)}` : ''; };
  // ชื่อหัวฟอร์ม: ใส่ (รหัส) ต่อท้ายถ้าชื่อยังไม่มี
  const titleOf = (name, code) => {
    const n = s(name), c = s(code);
    if (!c || n.includes(`(${c})`)) return n || c;
    return `${n}(${c})`;
  };
  const PAY_TH = { CASH: 'เงินสด', CHECK: 'เช็ค', TRANSFER: 'เงินโอน', MOBILE_BANKING: 'เงินโอน', QR_CODE: 'QR', CREDIT_CARD: 'บัตรเครดิต', DEBIT_CARD: 'บัตรเดบิต' };
  const PAY_EN = { CASH: 'Cash', CHECK: 'Cheque', TRANSFER: 'Transfer', MOBILE_BANKING: 'Transfer', QR_CODE: 'QR', CREDIT_CARD: 'Credit card', DEBIT_CARD: 'Debit card' };

  const GL_VOUCHER = {
    key: 'GL_VOUCHER',
    name_th: 'ใบสำคัญ GL (ใบสำคัญทั่วไป/รับ/จ่าย/ทุกประเภท)',
    name_en: 'GL Voucher (journal/receipt/payment, all types)',
    party: 'other',
    menu: 'GlPrintVoucherScreen',
    allowDraft: true,
    docTypes: [{ module: 'GL', sys_module: '01', sys_doc_types: ['10', '20', '30', '40', '50', '70', '81', '82', '83', '84'] }],
    fields: [
      ...COMPANY_FIELDS,
      f('doc_title', 'ชื่อหัวฟอร์ม = ชื่อประเภทเอกสาร(รหัส)', 'Form title = doc type name(code)', 'document'),
      f('doc_title_en', 'ชื่อหัวฟอร์ม (อังกฤษ)', 'Form title (EN)', 'document'),
      f('doc_type_name', 'ชื่อประเภทเอกสาร', 'Doc type name', 'document'),
      f('doc_type_name_en', 'ชื่อประเภทเอกสาร (อังกฤษ)', 'Doc type name (EN)', 'document'),
      f('doc_code', 'รหัสประเภทเอกสาร', 'Doc type code', 'document'),
      f('doc_no', 'เลขที่ใบสำคัญ', 'Voucher no.', 'document'),
      f('doc_date', 'วันที่ใบสำคัญ', 'Voucher date', 'document', 'date'),
      f('doc_no_label', 'คำว่า "เลขที่" + ชื่อเอกสาร เช่น เลขที่ใบสำคัญรับ', '"No." label with doc name', 'document'),
      f('doc_date_label', 'คำว่า "วันที่" + ชื่อเอกสาร', '"Date" label with doc name', 'document'),
      f('status', 'สถานะ', 'Status', 'document'),
      f('fiscal_year', 'ปีบัญชี (ค.ศ.)', 'Fiscal year (A.D.)', 'document'),
      f('fiscal_year_be', 'ปีบัญชี (พ.ศ.)', 'Fiscal year (B.E.)', 'document'),
      f('period_name', 'งวดบัญชี (ชื่อเดือน)', 'Period name', 'document'),
      f('period_name_en', 'งวดบัญชี (อังกฤษ)', 'Period name (EN)', 'document'),
      f('period_no', 'งวดที่', 'Period no.', 'document'),
      f('description', 'หมายเหตุ / คำอธิบายใบสำคัญ', 'Remark / description', 'document'),
      f('ref_no', 'เลขที่อ้างอิง (หัวเอกสาร)', 'Reference no.', 'document'),
      f('source_doc_name', 'ชื่อเอกสารต้นทาง เช่น ใบเสร็จรับเงิน', 'Source document name', 'source'),
      f('source_doc_name_en', 'ชื่อเอกสารต้นทาง (อังกฤษ)', 'Source document name (EN)', 'source'),
      f('source_doc_code', 'รหัสประเภทเอกสารต้นทาง', 'Source doc type code', 'source'),
      f('ref_doc_no', 'เลขที่เอกสารต้นทาง', 'Source document no.', 'source'),
      f('ref_doc_date', 'วันที่เอกสารต้นทาง', 'Source document date', 'source', 'date'),
      f('source_module', 'โมดูลต้นทาง (AR/AP/CM/IM)', 'Source module', 'source'),
      f('party_label', 'คำนำผู้รับ/จ่ายเงิน (ได้รับเงินจาก / จ่ายให้ / ลูกค้า / ผู้ขาย)', 'Party label (received from / paid to)', 'source'),
      f('party_label_en', 'คำนำผู้รับ/จ่ายเงิน (อังกฤษ)', 'Party label (EN)', 'source'),
      f('party_code', 'รหัสลูกค้า/ผู้ขาย/คู่ค้า', 'Party code', 'source'),
      f('party_name', 'ชื่อลูกค้า/ผู้ขาย/คู่ค้า', 'Party name', 'source'),
      f('party_name_en', 'ชื่อลูกค้า/ผู้ขาย/คู่ค้า (อังกฤษ)', 'Party name (EN)', 'source'),
      f('pay_kind_label', 'คำว่า รับเป็น / จ่ายเป็น (ว่างเมื่อไม่มีการรับจ่าย)', '"Received as" / "Paid as" (blank if none)', 'payment'),
      f('cash_mark', 'เงินสด = X', 'Cash = X', 'payment'),
      f('check_mark', 'เช็ค = X', 'Cheque = X', 'payment'),
      f('transfer_mark', 'เงินโอน = X', 'Transfer = X', 'payment'),
      f('other_mark', 'อื่นๆ (บัตร/วิธีอื่น) = X', 'Other = X', 'payment'),
      f('cash_amount', 'ยอดเงินสด', 'Cash amount', 'payment', 'money'),
      f('check_amount', 'ยอดเช็ค', 'Cheque amount', 'payment', 'money'),
      f('transfer_amount', 'ยอดเงินโอน', 'Transfer amount', 'payment', 'money'),
      f('check_bank', 'ธนาคาร (เช็คใบแรก/บัญชีที่โอน)', 'Bank (first cheque / transfer)', 'payment'),
      f('check_branch', 'สาขาธนาคาร', 'Bank branch', 'payment'),
      f('check_no', 'เช็คเลขที่ (หลายใบคั่นด้วย ,)', 'Cheque no.', 'payment'),
      f('check_date', 'วันที่เช็ค', 'Cheque date', 'payment', 'date'),
      f('pay_line', 'สรุปวิธีรับ/จ่ายเงิน 1 บรรทัด', 'Payment summary (one line)', 'payment'),
      f('pay_line_en', 'สรุปวิธีรับ/จ่ายเงิน (อังกฤษ)', 'Payment summary (EN)', 'payment'),
      f('total_debit', 'รวมเดบิต', 'Total debit', 'total', 'money'),
      f('total_credit', 'รวมเครดิต', 'Total credit', 'total', 'money'),
      f('amount_text', 'ยอดรวม (ตัวอักษร)', 'Total in words (Thai)', 'total'),
      f('amount_text_en', 'ยอดรวม (ตัวอักษร อังกฤษ)', 'Total in words (EN)', 'total'),
      f('line_count', 'จำนวนรายการ', 'Line count', 'total', 'number'),
      f('prepared_by', 'ผู้จัดทำ (ผู้บันทึก)', 'Prepared by', 'sign'),
      f('posted_by', 'ผู้ผ่านรายการ', 'Posted by', 'sign'),
      ...PRINT_FIELDS,
      f('line_no', 'ลำดับ', 'No.', 'line', 'number', 'L'),
      f('account_code', 'รหัสบัญชี', 'Account code', 'line', 'text', 'L'),
      f('account_name', 'ชื่อบัญชี', 'Account name', 'line', 'text', 'L'),
      f('account_name_en', 'ชื่อบัญชี (อังกฤษ)', 'Account name (EN)', 'line', 'text', 'L'),
      f('line_desc', 'คำอธิบายรายการ', 'Line description', 'line', 'text', 'L'),
      f('detail', 'รายละเอียด = ชื่อบัญชี (+ คำอธิบายรายการถ้าต่างจากหมายเหตุ)', 'Detail = account name (+ line description)', 'line', 'text', 'L'),
      f('line_ref_no', 'เลขที่อ้างอิง (= เอกสารต้นทาง)', 'Ref no. (= source doc)', 'line', 'text', 'L'),
      f('line_ref_date', 'วันที่อ้างอิง', 'Ref date', 'line', 'date', 'L'),
      f('line_branch_code', 'สาขา (รหัส)', 'Branch code', 'line', 'text', 'L'),
      f('line_branch_name', 'สาขา (ชื่อ)', 'Branch name', 'line', 'text', 'L'),
      ...[1, 2, 3, 4, 5].flatMap(n => [
        f(`dim${n}_code`, `มิติที่ ${n} (รหัส)`, `Dimension ${n} code`, 'line', 'text', 'L'),
        f(`dim${n}_name`, `มิติที่ ${n} (ชื่อ)`, `Dimension ${n} name`, 'line', 'text', 'L'),
      ]),
      f('debit', 'เดบิต', 'Debit', 'line', 'money', 'L'),
      f('credit', 'เครดิต', 'Credit', 'line', 'money', 'L'),
      f('debit_fc', 'เดบิต (สกุลเงินเอกสาร)', 'Debit (doc currency)', 'line', 'money', 'L'),
      f('credit_fc', 'เครดิต (สกุลเงินเอกสาร)', 'Credit (doc currency)', 'line', 'money', 'L'),
    ],

    // opts: docIds, docNoFrom/To, dateFrom/To, keys, includeDraft, limit
    listDocs: async (db, opts) => {
      const p = [opts.docIds];
      const c = [`h.doc_id = ANY($1::int[])`, `COALESCE(h.status, '') NOT IN ('Void', 'Voided', 'Cancelled', 'Deleted')`];
      if (opts.keys) {
        p.push(opts.keys.filter(k => k.startsWith('GL:')).map(k => Number(k.split(':')[1])).filter(Boolean));
        c.push(`h.id = ANY($${p.length}::int[])`);
      }
      if (opts.docNoFrom) { p.push(opts.docNoFrom); c.push(`h.doc_no >= $${p.length}`); }
      if (opts.docNoTo) { p.push(opts.docNoTo); c.push(`h.doc_no <= $${p.length}`); }
      if (opts.dateFrom) { p.push(opts.dateFrom); c.push(`h.doc_date >= $${p.length}::date`); }
      if (opts.dateTo) { p.push(opts.dateTo); c.push(`h.doc_date <= $${p.length}::date`); }
      if (!opts.includeDraft) c.push(`h.status = 'Posted'`);
      const rows = (await db.query(`
        SELECT h.id, h.doc_no, ${ymdSql('h.doc_date')} AS doc_date, h.status, d.doc_code, d.sys_doc_type,
               h.description, h.ref_doc_no, h.total_debit_lc::float AS total
          FROM gl_entry_header h JOIN sa_module_document d ON d.id = h.doc_id
         WHERE ${c.join(' AND ')}
         ORDER BY h.doc_date, h.doc_no${opts.keys ? '' : ` LIMIT ${Number(opts.limit) || 2001}`}`, p)).rows;
      return rows.map(r => ({
        key: `GL:${r.id}`, module: 'GL', id: r.id, doc_code: r.doc_code, sys_doc_type: r.sys_doc_type,
        doc_no: s(r.doc_no), doc_date: r.doc_date, status: r.status, is_draft: r.status !== 'Posted',
        // หน้าจอพิมพ์แสดงคอลัมน์คู่ค้า: ใช้คำอธิบาย/เอกสารต้นทางแทน
        vendor_code: s(r.ref_doc_no), vendor_name: s(r.description), vendor_name_en: s(r.description),
        customer_code: s(r.ref_doc_no), customer_name: s(r.description), customer_name_en: s(r.description),
        total_amount: round2(num(r.total)), currency_code: '', is_base_currency: true,
      }));
    },

    loadDocs: async (db, keys) => {
      const out = new Map();
      const ids = keys.filter(k => k.startsWith('GL:')).map(k => Number(k.split(':')[1])).filter(Boolean);
      if (!ids.length) return out;
      const heads = (await db.query(`
        SELECT h.id, h.doc_no, ${ymdSql('h.doc_date')} AS doc_date, h.status, h.description, h.ref_no, h.ref_doc_id, h.ref_doc_no,
               ${ymdSql('h.ref_doc_date')} AS ref_doc_date, h.branch_id, h.total_debit_lc::float AS tot_dr, h.total_credit_lc::float AS tot_cr,
               d.doc_code, d.doc_name_thai, d.doc_name_eng,
               sd.doc_code AS src_code, sd.doc_name_thai AS src_name, sd.doc_name_eng AS src_name_en, sd.sys_module AS src_module, sd.sys_doc_type AS src_type,
               pp.period_number, pp.period_name, ${ymdSql('pp.period_end_date')} AS period_end, ${ymdSql('pp.period_start_date')} AS period_start,
               fy.fy_code, ${ymdSql('fy.year_end_date')} AS fy_end,
               cu.user_name AS created_name, pu.user_name AS posted_name
          FROM gl_entry_header h
          JOIN sa_module_document d ON d.id = h.doc_id
          LEFT JOIN sa_module_document sd ON sd.id = h.ref_doc_id
          LEFT JOIN gl_posting_period pp ON pp.id = h.period_id
          LEFT JOIN gl_fiscal_year fy ON fy.id = pp.fiscal_year_id
          LEFT JOIN sa_user cu ON cu.id = h.created_by
          LEFT JOIN sa_user pu ON pu.id = h.posted_by
         WHERE h.id = ANY($1::int[])`, [ids])).rows;
      if (!heads.length) return out;
      const lines = (await db.query(`
        SELECT l.header_id, l.line_no, a.account_code, a.account_name_thai, a.account_name_eng, l.description,
               l.debit_lc::float AS dr, l.credit_lc::float AS cr, l.debit_fc::float AS dr_fc, l.credit_fc::float AS cr_fc,
               b.branch_code, b.branch_name_thai,
               v1.value_code AS d1c, v1.value_name_thai AS d1n, v2.value_code AS d2c, v2.value_name_thai AS d2n,
               v3.value_code AS d3c, v3.value_name_thai AS d3n, v4.value_code AS d4c, v4.value_name_thai AS d4n,
               v5.value_code AS d5c, v5.value_name_thai AS d5n
          FROM gl_entry_detail l
          JOIN gl_account a ON a.id = l.account_id
          LEFT JOIN cd_branch b ON b.id = l.branch_id
          LEFT JOIN gl_dimension_value v1 ON v1.id = l.dim1_id LEFT JOIN gl_dimension_value v2 ON v2.id = l.dim2_id
          LEFT JOIN gl_dimension_value v3 ON v3.id = l.dim3_id LEFT JOIN gl_dimension_value v4 ON v4.id = l.dim4_id
          LEFT JOIN gl_dimension_value v5 ON v5.id = l.dim5_id
         WHERE l.header_id = ANY($1::int[])
         ORDER BY l.header_id, l.line_no, l.id`, [ids])).rows;
      const branches = await loadBranches(db, heads.map(x => x.branch_id).filter(Boolean));
      const ho = (await loadBranches(db, [])).get(0) || {};
      const companyTaxId = s((await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0]?.tax_id_number);

      for (const hd of heads) {
        const src = await loadSource(db, hd);
        const br = branches.get(hd.branch_id) || ho;
        const ls = lines.filter(l => l.header_id === hd.id);
        const totDr = round2(num(hd.tot_dr) || ls.reduce((t, l) => t + num(l.dr), 0));
        const totCr = round2(num(hd.tot_cr) || ls.reduce((t, l) => t + num(l.cr), 0));
        const pe = s(hd.period_end) || s(hd.doc_date);
        const month = Number(pe.split('-')[1]) || 0;
        // fy_code อาจเป็น พ.ศ. (2569) หรือ ค.ศ. (2026) — ไม่ใช่ตัวเลข 4 หลัก = ใช้ปีของวันสิ้นปีบัญชี
        const fyNum = /^\d{4}$/.test(s(hd.fy_code)) ? Number(hd.fy_code) : Number(s(hd.fy_end).substring(0, 4) || s(hd.doc_date).substring(0, 4));
        const fyCe = fyNum ? String(fyNum > 2400 ? fyNum - 543 : fyNum) : '';
        const title = titleOf(hd.doc_name_thai, hd.doc_code);
        const desc = s(hd.description);
        out.set(`GL:${hd.id}`, {
          header: {
            ...br, ...companyTaxFields(companyTaxId, br),
            doc_title: title, doc_title_en: titleOf(hd.doc_name_eng || hd.doc_name_thai, hd.doc_code),
            doc_type_name: s(hd.doc_name_thai), doc_type_name_en: s(hd.doc_name_eng) || s(hd.doc_name_thai), doc_code: s(hd.doc_code),
            doc_no: s(hd.doc_no), doc_date: hd.doc_date, status: s(hd.status),
            doc_no_label: `เลขที่${s(hd.doc_name_thai).replace(/\s*\(.*\)\s*$/, '')}`,
            doc_date_label: `วันที่${s(hd.doc_name_thai).replace(/\s*\(.*\)\s*$/, '')}`,
            fiscal_year: fyCe, fiscal_year_be: fyCe ? String(Number(fyCe) + 543) : '',
            period_name: s(hd.period_name) || (month ? MONTH_TH[month - 1] : ''), period_name_en: month ? MONTH_EN[month - 1] : '',
            period_no: hd.period_number ?? '',
            description: desc, ref_no: s(hd.ref_no),
            source_doc_name: s(hd.src_name), source_doc_name_en: s(hd.src_name_en) || s(hd.src_name), source_doc_code: s(hd.src_code),
            ref_doc_no: s(hd.ref_doc_no), ref_doc_date: hd.ref_doc_no ? hd.ref_doc_date || '' : '',
            ...src,
            total_debit: totDr, total_credit: totCr,
            amount_text: bahtText(totDr), amount_text_en: englishAmountText(totDr, 'THB'), line_count: ls.length,
            prepared_by: s(hd.created_name), posted_by: s(hd.posted_name),
          },
          lines: ls.map((l, i) => {
            const ld = s(l.description);
            const name = s(l.account_name_thai);
            const o = {
              line_no: i + 1, account_code: s(l.account_code), account_name: name, account_name_en: s(l.account_name_eng) || name,
              line_desc: ld, detail: ld && ld !== desc && ld !== name ? `${name} - ${ld}` : name,
              line_ref_no: s(hd.ref_doc_no), line_ref_date: hd.ref_doc_no ? hd.ref_doc_date || '' : '',
              line_branch_code: s(l.branch_code), line_branch_name: s(l.branch_name_thai),
              debit: round2(num(l.dr)), credit: round2(num(l.cr)), debit_fc: round2(num(l.dr_fc)), credit_fc: round2(num(l.cr_fc)),
            };
            for (const n of [1, 2, 3, 4, 5]) { o[`dim${n}_code`] = s(l[`d${n}c`]); o[`dim${n}_name`] = s(l[`d${n}n`]); }
            return o;
          }),
        });
      }
      return out;
    },
  };

  // ผู้รับ/จ่ายเงิน + วิธีรับ/จ่ายจากเอกสารต้นทาง (ไม่มีต้นทาง = ว่างทั้งหมด)
  const EMPTY = {
    source_module: '', party_label: '', party_label_en: '', party_code: '', party_name: '', party_name_en: '',
    pay_kind_label: '', cash_mark: '', check_mark: '', transfer_mark: '', other_mark: '', cash_amount: '', check_amount: '', transfer_amount: '',
    check_bank: '', check_branch: '', check_no: '', check_date: '', pay_line: '', pay_line_en: '',
  };
  const loadSource = async (db, hd) => {
    const mod = { '11': 'AR', '21': 'AP', '81': 'CM', '31': 'IM' }[s(hd.src_module)];
    if (!mod || !s(hd.ref_doc_no)) return { ...EMPTY };
    const o = { ...EMPTY, source_module: mod };
    let pays = [];
    if (mod === 'AR') {
      const t = (await db.query(`
        SELECT t.id, t.customer_code, COALESCE(NULLIF(t.bill_to_name, ''), c.customer_name_th, t.customer_name_th) AS name,
               COALESCE(NULLIF(t.bill_to_name, ''), NULLIF(c.customer_name_en, ''), c.customer_name_th, t.customer_name_th) AS name_en
          FROM ar_transaction t LEFT JOIN ar_customer c ON c.id = t.customer_id
         WHERE t.doc_id = $1 AND t.doc_no = $2 LIMIT 1`, [hd.ref_doc_id, hd.ref_doc_no])).rows[0];
      if (t) {
        Object.assign(o, { party_code: s(t.customer_code), party_name: s(t.name), party_name_en: s(t.name_en) });
        pays = (await db.query(`SELECT payment_method_type, payment_method_name, amount_lc::float AS amt, ref_no, ${ymdSql('payment_date')} AS pay_date,
                                       drawer_bank_name, drawer_bank_branch FROM ar_transaction_payment WHERE header_id = $1 ORDER BY line_no, id`, [t.id])).rows;
      }
      Object.assign(o, pays.length ? { party_label: 'ได้รับเงินจาก', party_label_en: 'Received from' } : { party_label: 'ลูกค้า', party_label_en: 'Customer' });
    } else if (mod === 'AP') {
      const t = (await db.query(`
        SELECT t.id, v.vendor_code, COALESCE(NULLIF(to_jsonb(t)->>'bill_to_name', ''), v.vendor_name_th) AS name,
               COALESCE(NULLIF(to_jsonb(t)->>'bill_to_name', ''), NULLIF(v.vendor_name_en, ''), v.vendor_name_th) AS name_en
          FROM ap_transaction t LEFT JOIN ap_vendor v ON v.id = t.vendor_id
         WHERE t.doc_id = $1 AND t.doc_no = $2 LIMIT 1`, [hd.ref_doc_id, hd.ref_doc_no])).rows[0];
      if (t) {
        Object.assign(o, { party_code: s(t.vendor_code), party_name: s(t.name), party_name_en: s(t.name_en) });
        const hasPay = (await db.query(`SELECT to_regclass('public.ap_transaction_payment') IS NOT NULL AS ok`)).rows[0].ok;
        if (hasPay) {
          pays = (await db.query(`SELECT payment_method_type, payment_method_name, amount_lc::float AS amt, ref_no, ${ymdSql('payment_date')} AS pay_date,
                                         drawer_bank_name, drawer_bank_branch FROM ap_transaction_payment WHERE header_id = $1 ORDER BY line_no, id`, [t.id])).rows;
        }
      }
      Object.assign(o, pays.length ? { party_label: 'จ่ายให้', party_label_en: 'Paid to' } : { party_label: 'ผู้ขาย', party_label_en: 'Vendor' });
    } else if (mod === 'CM') {
      const t = (await db.query(`SELECT party_code, counterparty_name FROM cm_transaction WHERE doc_id = $1 AND doc_no = $2 LIMIT 1`,
        [hd.ref_doc_id, hd.ref_doc_no])).rows[0];
      const type = s(hd.src_type);
      const lbl = ['10', '90'].includes(type) ? ['ได้รับเงินจาก', 'Received from'] : ['20', '70'].includes(type) ? ['จ่ายให้', 'Paid to'] : ['', ''];
      if (t && s(t.counterparty_name) && lbl[0]) {
        Object.assign(o, { party_label: lbl[0], party_label_en: lbl[1], party_code: s(t.party_code), party_name: s(t.counterparty_name), party_name_en: s(t.counterparty_name) });
      }
    } else if (mod === 'IM') {
      const t = (await db.query(`SELECT customer_code, customer_name_th, vendor_code, vendor_name_th, bill_to_name FROM im_transaction WHERE doc_id = $1 AND doc_no = $2 LIMIT 1`,
        [hd.ref_doc_id, hd.ref_doc_no])).rows[0];
      if (t && (s(t.customer_name_th) || s(t.bill_to_name))) {
        const n = s(t.bill_to_name) || s(t.customer_name_th);
        Object.assign(o, { party_label: 'ลูกค้า', party_label_en: 'Customer', party_code: s(t.customer_code), party_name: n, party_name_en: n });
      } else if (t && s(t.vendor_name_th)) {
        Object.assign(o, { party_label: 'ผู้ขาย', party_label_en: 'Vendor', party_code: s(t.vendor_code), party_name: s(t.vendor_name_th), party_name_en: s(t.vendor_name_th) });
      }
    }
    if (!pays.length) return o;

    const sum = (types) => round2(pays.filter(x => types.includes(x.payment_method_type)).reduce((t, x) => t + num(x.amt), 0));
    const cash = sum(['CASH']), check = sum(['CHECK']), transfer = sum(['TRANSFER', 'MOBILE_BANKING', 'QR_CODE']);
    const other = round2(pays.reduce((t, x) => t + num(x.amt), 0) - cash - check - transfer);
    const checks = pays.filter(x => x.payment_method_type === 'CHECK');
    const bankOf = checks[0] || pays.find(x => s(x.drawer_bank_name));
    const line = (map, no, dated) => pays.map(x => {
      const k = map[x.payment_method_type] || s(x.payment_method_name) || x.payment_method_type;
      const ref = x.payment_method_type === 'CHECK'
        ? [s(x.drawer_bank_name), s(x.drawer_bank_branch), s(x.ref_no) && `${no} ${s(x.ref_no)}`, x.pay_date && `${dated} ${dmyy(x.pay_date)}`].filter(Boolean).join(' ')
        : s(x.ref_no);
      return [k, ref, money(x.amt)].filter(Boolean).join(' ');
    }).join(', ');
    return {
      ...o,
      pay_kind_label: o.source_module === 'AP' ? 'จ่ายเป็น' : 'รับเป็น',
      cash_mark: cash ? 'X' : '', check_mark: check ? 'X' : '', transfer_mark: transfer ? 'X' : '', other_mark: other > 0.004 ? 'X' : '',
      cash_amount: cash || '', check_amount: check || '', transfer_amount: transfer || '',
      check_bank: s(bankOf?.drawer_bank_name), check_branch: s(bankOf?.drawer_bank_branch),
      check_no: checks.map(x => s(x.ref_no)).filter(Boolean).join(', '), check_date: checks[0]?.pay_date || '',
      pay_line: line(PAY_TH, 'เลขที่', 'ลว.'), pay_line_en: line(PAY_EN, 'No.', 'dated'),
    };
  };

  return { GL_VOUCHER };
};
