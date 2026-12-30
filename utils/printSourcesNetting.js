// แหล่งข้อมูลพิมพ์ หนังสือยืนยันการหักกลบลบหนี้ — NETTING_CONFIRM (user 2026-12-16, project_ar_ap_netting ข้อ 3)
//   เอกสาร 1 ใบ = ar_ap_netting 1 แถว, key = NET:<id> · ส่งให้คู่ค้าลงนามยืนยันได้ตั้งแต่ร่าง (ก่อนโพสต์) ถึงโพสต์แล้ว
//   (ไม่พิมพ์ลายน้ำ "ร่าง" — หนังสือมีไว้ให้คู่ค้ายืนยันยอดก่อนบันทึก) · ลบ/ยกเลิกแล้วพิมพ์ไม่ได้
//   สิทธิ์: ประเภทเอกสารรับชำระ AR / จ่ายชำระ AP ที่ตั้งไว้ในการตั้งค่าหักกลบ (ar_ap_netting_setup) — มีสิทธิ์อย่างใดอย่างหนึ่ง
//   บรรทัด = เอกสารที่หักกลบ ฝั่งลูกหนี้ก่อน (ยอดอยู่คอลัมน์ ar_amount) แล้วฝั่งเจ้าหนี้ (ap_amount)
//   ฝั่งเจ้าหนี้: เลขที่/วันที่เอกสาร = ใบกำกับของผู้ขาย (ให้คู่ค้าตรวจกับเอกสารของตัวเองได้ — user 2026-12-30)
//     ใบกำกับภาษี > เลขที่อ้างอิง > เลขที่ของเรา · เลขที่ของเราอยู่ที่ system_doc_no
//   แม่แบบ A4: _starterNettingConfirm ใน lib/im/utils/im_print_form_templates.dart
// helper ร่วมส่งมาจาก utils/printDataSources.js (หลีกเลี่ยง require วนกัน)

module.exports = (h) => {
  const { f, COMPANY_FIELDS, PRINT_FIELDS, ymdSql, num, round2, s, thaiAddress, bahtText, englishAmountText, loadBranches, companyTaxFields } = h;

  const money = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const MONTH_TH = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
  const MONTH_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const longTh = (d) => { const [y, m, dd] = s(d).split('-'); return y ? `${Number(dd)} ${MONTH_TH[Number(m) - 1]} ${Number(y) + 543}` : ''; };
  const longEn = (d) => { const [y, m, dd] = s(d).split('-'); return y ? `${MONTH_EN[Number(m) - 1]} ${Number(dd)}, ${y}` : ''; };
  const taxBranchTh = (code) => (!code ? '' : code === '00000' ? 'สำนักงานใหญ่' : `สาขาที่ ${code}`);
  const taxBranchEn = (code) => (!code ? '' : code === '00000' ? 'Head Office' : `Branch ${code}`);
  const STATUS_TH = { Draft: 'ร่าง', Submitted: 'รออนุมัติ', Approved: 'อนุมัติแล้ว', Posted: 'บันทึกบัญชีแล้ว' };

  const hasTable = async (db) => (await db.query(`SELECT to_regclass('ar_ap_netting') IS NOT NULL AS ok`)).rows[0].ok;
  const setupDocIds = async (db) => {
    const r = (await db.query(`SELECT ar_doc_id, ap_doc_id FROM ar_ap_netting_setup WHERE id = 1`).catch(() => ({ rows: [] }))).rows[0];
    return [r?.ar_doc_id, r?.ap_doc_id].filter(Boolean).map(Number);
  };

  const NETTING_CONFIRM = {
    key: 'NETTING_CONFIRM',
    name_th: 'หนังสือยืนยันการหักกลบลบหนี้',
    name_en: 'AR/AP Netting Confirmation Letter',
    party: 'customer',
    menu: 'ArApNettingScreen', // ปุ่มพิมพ์อยู่ที่หน้าหักกลบ (เมนู AR หรือ AP — imPrintFormController ตรวจทั้งสอง)
    allowDraft: false,
    docTypes: [
      { module: 'AR', sys_module: '11', sys_doc_types: ['80'] },
      { module: 'AP', sys_module: '21', sys_doc_types: ['80'] },
    ],
    fields: [
      ...COMPANY_FIELDS,
      f('doc_title', 'ชื่อหนังสือ (หนังสือยืนยันการหักกลบลบหนี้)', 'Letter title', 'document'),
      f('doc_title_en', 'ชื่อหนังสือ (อังกฤษ)', 'Letter title (EN)', 'document'),
      f('doc_no', 'เลขที่หักกลบ', 'Netting no.', 'document'),
      f('doc_date', 'วันที่หักกลบ', 'Netting date', 'document', 'date'),
      f('doc_date_long', 'วันที่แบบเต็ม (16 ธันวาคม 2569)', 'Date in full (Thai)', 'document'),
      f('doc_date_long_en', 'วันที่แบบเต็ม (อังกฤษ)', 'Date in full (EN)', 'document'),
      f('status', 'สถานะ', 'Status', 'document'),
      f('description', 'คำอธิบาย', 'Description', 'document'),
      f('body_text', 'ข้อความยืนยัน (ย่อหน้าสำเร็จรูป)', 'Confirmation paragraph (ready-made)', 'document'),
      f('body_text_en', 'ข้อความยืนยัน (อังกฤษ)', 'Confirmation paragraph (EN)', 'document'),
      f('ar_receipt_no', 'เลขที่ใบเสร็จรับชำระ (เมื่อโพสต์แล้ว)', 'AR receipt no. (when posted)', 'document'),
      f('ap_payment_no', 'เลขที่ใบจ่ายชำระ (เมื่อโพสต์แล้ว)', 'AP payment no. (when posted)', 'document'),
      f('customer_code', 'รหัสลูกค้า', 'Customer code', 'party'),
      f('customer_name', 'ชื่อคู่ค้า (ชื่อลูกค้า)', 'Counterparty name (customer)', 'party'),
      f('customer_name_en', 'ชื่อคู่ค้า (อังกฤษ)', 'Counterparty name (EN)', 'party'),
      f('customer_address', 'ที่อยู่คู่ค้า', 'Counterparty address', 'party'),
      f('customer_address1', 'ที่อยู่คู่ค้า บรรทัด 1', 'Counterparty address line 1', 'party'),
      f('customer_address2', 'ที่อยู่คู่ค้า บรรทัด 2', 'Counterparty address line 2', 'party'),
      f('customer_tax_id', 'เลขผู้เสียภาษีคู่ค้า', 'Counterparty tax ID', 'party'),
      f('customer_tax_id_branch', 'เลขผู้เสียภาษี + สาขา (คู่ค้า)', 'Tax ID + branch (counterparty)', 'party'),
      f('customer_tax_id_branch_en', 'เลขผู้เสียภาษี + สาขา (คู่ค้า) อังกฤษ', 'Tax ID + branch (counterparty, EN)', 'party'),
      f('customer_contact_name', 'ผู้ติดต่อของคู่ค้า', 'Counterparty contact', 'party'),
      f('vendor_code', 'รหัสผู้ขาย (คู่ค้ารายเดียวกัน)', 'Vendor code (same counterparty)', 'party'),
      f('vendor_name', 'ชื่อผู้ขาย', 'Vendor name', 'party'),
      f('ar_total', 'รวมฝั่งลูกหนี้ (ท่านค้างชำระบริษัท)', 'AR side total (you owe us)', 'total', 'money'),
      f('ap_total', 'รวมฝั่งเจ้าหนี้ (บริษัทค้างชำระท่าน)', 'AP side total (we owe you)', 'total', 'money'),
      f('ar_count', 'จำนวนเอกสารฝั่งลูกหนี้', 'AR document count', 'total', 'number'),
      f('ap_count', 'จำนวนเอกสารฝั่งเจ้าหนี้', 'AP document count', 'total', 'number'),
      f('amount', 'ยอดหักกลบ', 'Netted amount', 'total', 'money'),
      f('amount_text', 'ยอดหักกลบ (ตัวอักษร)', 'Netted amount in words (Thai)', 'total'),
      f('amount_text_en', 'ยอดหักกลบ (ตัวอักษร อังกฤษ)', 'Netted amount in words (EN)', 'total'),
      f('prepared_by', 'ผู้จัดทำ', 'Prepared by', 'sign'),
      f('approver_name', 'ผู้อนุมัติ', 'Approved by', 'sign'),
      f('approve_date', 'วันที่อนุมัติ', 'Approval date', 'sign', 'date'),
      ...PRINT_FIELDS,
      f('line_no', 'ลำดับ', 'No.', 'line', 'number', 'L'),
      f('side', 'ฝั่ง (AR/AP)', 'Side (AR/AP)', 'line', 'text', 'L'),
      f('side_label', 'ฝั่ง (ลูกหนี้/เจ้าหนี้)', 'Side label', 'line', 'text', 'L'),
      f('side_label_en', 'ฝั่ง (อังกฤษ)', 'Side label (EN)', 'line', 'text', 'L'),
      f('ref_doc_name', 'ประเภทเอกสาร', 'Document type', 'line', 'text', 'L'),
      f('ref_doc_no', 'เลขที่เอกสาร (ฝั่งเจ้าหนี้ = ใบกำกับของผู้ขาย)', 'Document no. (AP side = vendor invoice)', 'line', 'text', 'L'),
      f('ref_doc_date', 'วันที่เอกสาร (ฝั่งเจ้าหนี้ = วันที่ใบกำกับของผู้ขาย)', 'Document date (AP side = vendor invoice date)', 'line', 'date', 'L'),
      f('system_doc_no', 'เลขที่เอกสารในระบบ (ของบริษัท)', 'Our document no.', 'line', 'text', 'L'),
      f('system_doc_date', 'วันที่เอกสารในระบบ (ของบริษัท)', 'Our document date', 'line', 'date', 'L'),
      f('due_date', 'ครบกำหนด', 'Due date', 'line', 'date', 'L'),
      f('tax_invoice_no', 'เลขที่ใบกำกับภาษี (ฝั่งเจ้าหนี้ = ของผู้ขาย)', 'Tax invoice no.', 'line', 'text', 'L'),
      f('doc_total', 'ยอดเต็มของเอกสาร', 'Document total', 'line', 'money', 'L'),
      f('net_amount', 'ยอดหักกลบ', 'Netted amount', 'line', 'money', 'L'),
      f('ar_amount', 'ยอดหักกลบฝั่งลูกหนี้ (ท่านค้างชำระบริษัท)', 'Netted — AR side', 'line', 'money', 'L'),
      f('ap_amount', 'ยอดหักกลบฝั่งเจ้าหนี้ (บริษัทค้างชำระท่าน)', 'Netted — AP side', 'line', 'money', 'L'),
    ],

    // opts: docIds, docNoFrom/To, dateFrom/To, keys, includeDraft, limit
    listDocs: async (db, opts) => {
      if (!(await hasTable(db))) return [];
      const setupIds = await setupDocIds(db);
      if (!setupIds.some(id => (opts.docIds || []).map(Number).includes(id))) return [];
      const p = [];
      const c = [`n.status IN ('Draft','Submitted','Approved','Posted')`];
      if (opts.keys) {
        p.push(opts.keys.filter(k => k.startsWith('NET:')).map(k => Number(k.split(':')[1])).filter(Boolean));
        c.push(`n.id = ANY($${p.length}::int[])`);
      }
      if (opts.docNoFrom) { p.push(opts.docNoFrom); c.push(`n.doc_no >= $${p.length}`); }
      if (opts.docNoTo) { p.push(opts.docNoTo); c.push(`n.doc_no <= $${p.length}`); }
      if (opts.dateFrom) { p.push(opts.dateFrom); c.push(`n.doc_date >= $${p.length}::date`); }
      if (opts.dateTo) { p.push(opts.dateTo); c.push(`n.doc_date <= $${p.length}::date`); }
      const rows = (await db.query(`
        SELECT n.id, n.doc_no, ${ymdSql('n.doc_date')} AS doc_date, n.status, n.amount_lc::float AS total,
               c.customer_code, c.customer_name_th, c.customer_name_en, v.vendor_code, v.vendor_name_th, v.vendor_name_en
          FROM ar_ap_netting n JOIN ar_customer c ON c.id = n.customer_id JOIN ap_vendor v ON v.id = n.vendor_id
         WHERE ${c.join(' AND ')}
         ORDER BY n.doc_date, n.doc_no${opts.keys ? '' : ` LIMIT ${Number(opts.limit) || 2001}`}`, p)).rows;
      return rows.map(r => ({
        key: `NET:${r.id}`, module: 'NET', id: r.id, doc_code: 'NET', sys_doc_type: '',
        doc_no: s(r.doc_no), doc_date: r.doc_date, status: r.status, is_draft: false,
        customer_code: s(r.customer_code), customer_name: s(r.customer_name_th), customer_name_en: s(r.customer_name_en) || s(r.customer_name_th),
        vendor_code: s(r.vendor_code), vendor_name: s(r.vendor_name_th), vendor_name_en: s(r.vendor_name_en) || s(r.vendor_name_th),
        total_amount: round2(num(r.total)), currency_code: '', is_base_currency: true,
      }));
    },

    loadDocs: async (db, keys) => {
      const out = new Map();
      const ids = keys.filter(k => k.startsWith('NET:')).map(k => Number(k.split(':')[1])).filter(Boolean);
      if (!ids.length || !(await hasTable(db))) return out;
      const heads = (await db.query(`
        SELECT n.*, ${ymdSql('n.doc_date')} AS doc_ymd, n.amount_lc::float AS amt,
               c.customer_code, c.customer_name_th, c.customer_name_en, c.tax_id, to_jsonb(c)->>'tax_branch_code' AS tax_branch_code,
               to_jsonb(a) AS addr, ct.contact_name,
               v.vendor_code, v.vendor_name_th
          FROM ar_ap_netting n
          JOIN ar_customer c ON c.id = n.customer_id
          JOIN ap_vendor v ON v.id = n.vendor_id
          LEFT JOIN LATERAL (SELECT * FROM ar_customer_address x WHERE x.customer_id = c.id
                              ORDER BY (x.address_type = 'billing') DESC, x.is_default DESC, x.id LIMIT 1) a ON TRUE
          LEFT JOIN LATERAL (SELECT * FROM ar_customer_contact x WHERE x.customer_id = c.id
                              ORDER BY x.is_default DESC NULLS LAST, x.id LIMIT 1) ct ON TRUE
         WHERE n.id = ANY($1::int[])`, [ids])).rows;
      if (!heads.length) return out;
      const lines = (await db.query(`
        SELECT l.netting_id, l.side, l.amount_lc::float AS amt,
               COALESCE(ar.doc_no, ap.doc_no) AS doc_no, ${ymdSql('COALESCE(ar.doc_date, ap.doc_date)')} AS doc_date,
               ${ymdSql('COALESCE(ar.due_date, ap.due_date)')} AS due_date,
               COALESCE(ar.total_amount_lc, ap.total_amount_lc)::float AS total,
               to_jsonb(ap)->>'tax_invoice_no' AS tax_invoice_no, to_jsonb(ap)->>'ref_no' AS ap_ref_no,
               ${ymdSql("(to_jsonb(ap)->>'tax_invoice_date')::date")} AS tax_invoice_date,
               COALESCE(ad.doc_name_thai, pd.doc_name_thai) AS doc_name
          FROM ar_ap_netting_line l
          LEFT JOIN ar_transaction ar ON l.side = 'AR' AND ar.id = l.transaction_id
          LEFT JOIN ap_transaction ap ON l.side = 'AP' AND ap.id = l.transaction_id
          LEFT JOIN sa_module_document ad ON ad.id = ar.doc_id
          LEFT JOIN sa_module_document pd ON pd.id = ap.doc_id
         WHERE l.netting_id = ANY($1::int[])
         ORDER BY l.netting_id, (l.side = 'AP'), l.sort_order, l.id`, [ids])).rows;
      const approvals = (await db.query(`
        SELECT DISTINCT ON (record_id) record_id, approver_user_name, ${ymdSql('approved_at')} AS approved_at
          FROM doc_approval WHERE doc_kind = 'ARAP_NET' AND record_id = ANY($1::int[]) AND status = 'Approved'
         ORDER BY record_id, sequence_no DESC, approved_at DESC`, [ids]).catch(() => ({ rows: [] }))).rows;
      const company = (await db.query(`SELECT thai_name, english_name, tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0] || {};
      const branches = await loadBranches(db, heads.map(x => x.branch_id).filter(Boolean));
      const ho = branches.get(0) || {};

      for (const hd of heads) {
        const br = branches.get(hd.branch_id) || ho;
        const ls = lines.filter(l => l.netting_id === hd.id);
        const arTotal = round2(ls.filter(l => l.side === 'AR').reduce((t, l) => t + num(l.amt), 0));
        const apTotal = round2(ls.filter(l => l.side === 'AP').reduce((t, l) => t + num(l.amt), 0));
        const amt = round2(num(hd.amt));
        const addr = thaiAddress(hd.addr);
        const code = s(hd.tax_branch_code);
        // ลูกค้าจากระบบเก่าบางรายเลข 0 นำหน้าหาย (12 หลัก) — หนังสือส่งคู่ค้าพิมพ์ให้ครบ 13 หลัก
        const taxId = /^\d{12}$/.test(s(hd.tax_id)) ? `0${s(hd.tax_id)}` : s(hd.tax_id);
        const us = s(company.thai_name), usEn = s(company.english_name) || us;
        const them = s(hd.customer_name_th), themEn = s(hd.customer_name_en) || them;
        const ap = approvals.find(a => a.record_id === hd.id);
        out.set(`NET:${hd.id}`, {
          header: {
            ...br, ...companyTaxFields(s(company.tax_id_number), br),
            doc_title: 'หนังสือยืนยันการหักกลบลบหนี้', doc_title_en: 'Confirmation of Debt Offset',
            doc_no: s(hd.doc_no), doc_date: hd.doc_ymd, doc_date_long: longTh(hd.doc_ymd), doc_date_long_en: longEn(hd.doc_ymd),
            status: STATUS_TH[hd.status] || s(hd.status), description: s(hd.description),
            body_text: `ตามที่ ${us} และ ${them} มีหนี้สินที่ต้องชำระต่อกัน ทั้งสองฝ่ายตกลงนำหนี้ดังรายการข้างล่างนี้มาหักกลบลบกัน`
              + ` เป็นจำนวนเงิน ${money(amt)} บาท (${bahtText(amt)}) ณ วันที่ ${longTh(hd.doc_ymd)}`
              + ` โดยถือว่าหนี้ตามรายการดังกล่าวได้รับชำระแล้วเท่ากับจำนวนที่หักกลบ หากยอดไม่ถูกต้องโปรดแจ้งกลับภายใน 7 วัน`,
            body_text_en: `${usEn} and ${themEn} owe each other the amounts listed below. Both parties agree to offset them`
              + ` in the amount of ${money(amt)} Baht (${englishAmountText(amt, 'THB')}) as of ${longEn(hd.doc_ymd)};`
              + ` the listed debts are treated as settled by the offset amount. Please notify us within 7 days if the amounts are incorrect.`,
            ar_receipt_no: s(hd.ar_doc_no), ap_payment_no: s(hd.ap_doc_no),
            customer_code: s(hd.customer_code), customer_name: them, customer_name_en: themEn,
            customer_address: addr.full, customer_address1: addr.line1, customer_address2: addr.line2,
            customer_tax_id: taxId,
            customer_tax_id_branch: [taxId, taxBranchTh(code)].filter(Boolean).join(' '),
            customer_tax_id_branch_en: [taxId, taxBranchEn(code)].filter(Boolean).join(' '),
            customer_contact_name: s(hd.contact_name),
            vendor_code: s(hd.vendor_code), vendor_name: s(hd.vendor_name_th),
            ar_total: arTotal, ap_total: apTotal,
            ar_count: ls.filter(l => l.side === 'AR').length, ap_count: ls.filter(l => l.side === 'AP').length,
            amount: amt, amount_text: bahtText(amt), amount_text_en: englishAmountText(amt, 'THB'),
            prepared_by: s(hd.created_by), approver_name: s(ap?.approver_user_name), approve_date: ap?.approved_at || '',
          },
          lines: ls.map((l, i) => ({
            line_no: i + 1, side: l.side,
            side_label: l.side === 'AR' ? 'ลูกหนี้ (ท่านค้างชำระบริษัท)' : 'เจ้าหนี้ (บริษัทค้างชำระท่าน)',
            side_label_en: l.side === 'AR' ? 'Receivable (you owe us)' : 'Payable (we owe you)',
            ref_doc_name: s(l.doc_name),
            ref_doc_no: l.side === 'AP' ? (s(l.tax_invoice_no) || s(l.ap_ref_no) || s(l.doc_no)) : s(l.doc_no),
            ref_doc_date: (l.side === 'AP' && s(l.tax_invoice_no) && l.tax_invoice_date) || l.doc_date || '',
            system_doc_no: s(l.doc_no), system_doc_date: l.doc_date || '', due_date: l.due_date || '',
            tax_invoice_no: s(l.tax_invoice_no), doc_total: round2(num(l.total)), net_amount: round2(num(l.amt)),
            ar_amount: l.side === 'AR' ? round2(num(l.amt)) : '', ap_amount: l.side === 'AP' ? round2(num(l.amt)) : '',
          })),
        });
      }
      return out;
    },
  };

  return { NETTING_CONFIRM };
};
