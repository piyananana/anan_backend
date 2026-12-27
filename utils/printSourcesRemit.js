// แหล่งข้อมูลพิมพ์ ใบแจ้งการชำระเงิน (Remittance Advice) — REMITTANCE_ADVICE (user 2026-12-25)
//   เดิมเป็น PDF ตายตัวในหน้า ApRemittanceAdviceScreen (/ap_remittance_advice) — ย้ายมาเป็นแหล่งข้อมูลของระบบแบบฟอร์ม
//   เอกสาร 1 ใบ = รายการจ่าย cm_payment 1 แถว, key = CMP:<id> (ครอบคลุมเหมือนหน้าเดิม: จ่ายจาก AP / คืนเงิน AR / จ่าย CM)
//   สิทธิ์: ประเภทเอกสารต้นทางของรายการจ่าย (ใบจ่ายชำระ/จ่ายมัดจำ AP, คืนเงินลูกค้า AR, รายการจ่าย CM)
//   บรรทัด: จ่ายจาก AP = ใบตั้งหนี้ที่ตัดชำระ (ap_transaction_apply) หรือรายการในใบขออนุมัติจ่าย; อื่นๆ = เอกสารต้นทางเอง
//   จ่ายทีละหลายราย (ap_bulk_payment): cm_payment 1 แถวต่อใบตั้งหนี้ ไม่มีเอกสารต้นทาง — รวมเป็นใบแจ้ง 1 ใบต่อผู้ขายต่อชุด
//     (key = แถวแรกของผู้ขายในชุด) สิทธิ์ = มีสิทธิ์ประเภทใบจ่ายชำระ AP ('80') อย่างน้อย 1 ประเภท (เฟส 1 การจ่ายใหม่ 2026-12-25)
//   เลขที่ใบแจ้ง (notice_no) = "เลขที่ใบขออนุมัติจ่าย-ลำดับผู้ขายในใบ" / "เลขที่ชุดจ่าย-ลำดับ"; จ่ายรายใบ = เลขที่ใบจ่ายชำระ (ผู้ใช้กำหนด 2026-12-25)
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
  // จ่ายทีละหลายราย: แถว cm_payment ที่ไม่มีเอกสารต้นทาง และ gl_entry_id ตรงกับชุดจ่าย
  const NO_ORIGIN = (a) => `${a}.ap_transaction_id IS NULL AND ${a}.ar_transaction_id IS NULL AND ${a}.cm_transaction_id IS NULL`;
  const SAME_BULK_VENDOR = (a) => `${a}.gl_entry_id = p.gl_entry_id AND ${a}.payee_id IS NOT DISTINCT FROM p.payee_id AND ${NO_ORIGIN(a)}`;
  // ตาราง ap_bulk_payment สร้างตอนใช้เมนูจ่ายทีละหลายรายครั้งแรก — ฐานที่ยังไม่เคยใช้ไม่มีตารางนี้
  const originJoin = (hasBulk) => `LEFT JOIN ap_transaction ap ON ap.id = p.ap_transaction_id
          LEFT JOIN ar_transaction ar ON ar.id = p.ar_transaction_id
          LEFT JOIN cm_transaction cm ON cm.id = p.cm_transaction_id${hasBulk ? `
          LEFT JOIN ap_bulk_payment bp ON ${NO_ORIGIN('p')} AND p.gl_entry_id IS NOT NULL AND bp.gl_entry_id = p.gl_entry_id` : ''}`;
  const ORIGIN_JOIN = originJoin(false);
  // แถวแรกของผู้ขายในชุดจ่าย (ใบแจ้ง 1 ใบต่อผู้ขายต่อชุด)
  const BULK_FIRST = `p.id = (SELECT MIN(p2.id) FROM cm_payment p2 WHERE ${SAME_BULK_VENDOR('p2')})`;
  const tableExists = async (db, t) => (await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [t])).rows[0].ok;

  const REMITTANCE_ADVICE = {
    key: 'REMITTANCE_ADVICE',
    name_th: 'ใบแจ้งการชำระเงิน',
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
      f('notice_no', 'เลขที่ใบแจ้ง (เลขที่ใบขออนุมัติจ่าย-ลำดับ / เลขที่ใบจ่าย)', 'Notice no. (run no.-seq / payment no.)', 'document'),
      f('doc_no', 'เลขที่เอกสาร (ใบจ่ายชำระ/เอกสารต้นทาง/ชุดจ่าย)', 'Document no. (payment / source doc / batch)', 'document'),
      f('ref_doc_no', 'เลขที่ใบจ่ายอ้างอิง (ว่างเมื่อเท่ากับเลขที่ใบแจ้ง)', 'Payment ref. no. (blank when same as notice no.)', 'document'),
      f('doc_date', 'วันที่จ่าย', 'Payment date', 'document', 'date'),
      f('doc_type_code', 'รหัสประเภทเอกสารต้นทาง', 'Source doc type code', 'document'),
      f('doc_type_name', 'ชื่อประเภทเอกสารต้นทาง', 'Source doc type name', 'document'),
      f('doc_type_name_en', 'ชื่อประเภทเอกสารต้นทาง (อังกฤษ)', 'Source doc type name (EN)', 'document'),
      f('run_no', 'เลขที่ใบขออนุมัติจ่าย/ชุดจ่าย', 'Payment run / batch no.', 'document'),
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
      f('advance_amount', 'หักเงินมัดจำ', 'Deposit deducted', 'total', 'money'),
      f('advance_label', 'ป้าย "หัก เงินมัดจำ" (ว่างเมื่อไม่มี)', 'Label "Less deposit" (blank when none)', 'total'),
      f('advance_label_en', 'ป้าย "Less deposit" อังกฤษ (ว่างเมื่อไม่มี)', 'Label "Less deposit" EN (blank when none)', 'total'),
      f('cn_amount', 'หักใบลดหนี้ (แสดงเป็นบรรทัดติดลบแล้ว)', 'Credit notes deducted (already shown as negative lines)', 'total', 'money'),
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
      const hasBulk = await tableExists(db, 'ap_bulk_payment');
      const p = [(opts.docIds || []).map(Number)];
      // จ่ายทีละหลายราย: ผู้มีสิทธิ์ใบจ่ายชำระ AP ('80') พิมพ์ได้ — แถวแรกของผู้ขายในชุดเท่านั้น
      const bulkOk = `(bp.id IS NOT NULL AND ${BULK_FIRST} AND EXISTS (SELECT 1 FROM sa_module_document d2
                        WHERE d2.id = ANY($1::int[]) AND d2.sys_doc_type = '80'))`;
      const c = [hasBulk ? `(${ORIGIN} = ANY($1::int[]) OR ${bulkOk})` : `${ORIGIN} = ANY($1::int[])`, `COALESCE(p.status, '') NOT IN ${VOID}`];
      if (opts.keys) { p.push(keyIds(opts.keys)); c.push(`p.id = ANY($${p.length}::int[])`); }
      const NO = hasBulk ? 'COALESCE(bp.batch_no, p.ap_doc_no)' : 'p.ap_doc_no';
      if (opts.docNoFrom) { p.push(opts.docNoFrom); c.push(`${NO} >= $${p.length}`); }
      if (opts.docNoTo) { p.push(opts.docNoTo); c.push(`${NO} <= $${p.length}`); }
      if (opts.dateFrom) { p.push(opts.dateFrom); c.push(`p.payment_date >= $${p.length}::date`); }
      if (opts.dateTo) { p.push(opts.dateTo); c.push(`p.payment_date <= $${p.length}::date`); }
      const AMT = hasBulk
        ? `CASE WHEN bp.id IS NULL THEN p.amount_lc ELSE (SELECT SUM(p3.amount_lc) FROM cm_payment p3 WHERE ${SAME_BULK_VENDOR('p3')}) END`
        : 'p.amount_lc';
      const rows = (await db.query(`
        SELECT p.id, ${NO} AS ap_doc_no, ${ymdSql('p.payment_date')} AS doc_date, p.status, p.currency_code, (${AMT})::float AS amt,
               p.payee_code, p.payee_name_th, v.vendor_name_en, d.doc_code, d.sys_doc_type
          FROM cm_payment p
          ${originJoin(hasBulk)}
          LEFT JOIN sa_module_document d ON d.id = ${ORIGIN}
          LEFT JOIN ap_vendor v ON p.payee_type = 'VENDOR' AND v.id = p.payee_id
         WHERE ${c.join(' AND ')}
         ORDER BY p.payment_date, ${NO}, p.id${opts.keys ? '' : ` LIMIT ${Number(opts.limit) || 2001}`}`, p)).rows;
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
      const hasBulk = await tableExists(db, 'ap_bulk_payment');
      const hasRunPay = await tableExists(db, 'ap_payment_run_payment');
      // ใบขออนุมัติจ่ายของรายการจ่าย: คอลัมน์ ap_payment_run_id > ใบจ่ายชำระที่ "ส่งชำระ" สร้าง > เลขที่อ้างอิงของใบจ่ายชำระ
      const RUN_OF = `COALESCE(p.ap_payment_run_id,
            ${hasRunPay ? '(SELECT rp.run_id FROM ap_payment_run_payment rp WHERE rp.ap_transaction_id = p.ap_transaction_id ORDER BY rp.id LIMIT 1),' : ''}
            (SELECT rr.id FROM ap_payment_run rr WHERE ap.ref_no IS NOT NULL AND rr.run_number = ap.ref_no ORDER BY rr.id DESC LIMIT 1))`;
      const heads = (await db.query(`
        SELECT p.*, ${ymdSql('p.payment_date')} AS pay_ymd, ${ymdSql('p.check_date')} AS check_ymd, ${ymdSql('p.clearing_date')} AS clear_ymd,
               p.amount_lc::float AS amt, p.amount_fc::float AS amt_fc,
               ba.account_code AS ba_code, ba.account_name_th AS ba_name, ba.account_name_en AS ba_name_en, ba.account_number AS ba_no,
               cb.bank_name_thai AS bank_th, cb.bank_name_eng AS bank_en,
               pm.method_name_th, pm.method_name_en,
               d.doc_code, d.doc_name_thai, d.doc_name_eng,
               COALESCE(ap.description, ar.description, cm.description) AS src_desc,
               COALESCE(NULLIF(p.created_by::text, ''), ap.created_by::text, ar.created_by::text, cm.created_by::text) AS maker,
               r.id AS run_id, r.run_number, ${ymdSql('r.run_date')} AS run_ymd,
               ${hasBulk ? `bp.id AS bulk_id, bp.batch_no, ${ymdSql('bp.payment_date')} AS bulk_ymd, bp.created_by AS bulk_maker,` : 'NULL::int AS bulk_id, NULL AS batch_no, NULL AS bulk_ymd, NULL AS bulk_maker,'}
               v.vendor_name_en, v.tax_id AS v_tax_id, v.tax_branch_code AS v_branch, to_jsonb(va) AS v_addr,
               vb.bank_name AS vb_bank, vb.branch_name AS vb_branch, vb.account_number AS vb_no, vb.account_name AS vb_name
          FROM cm_payment p
          ${originJoin(hasBulk)}
          LEFT JOIN sa_module_document d ON d.id = ${ORIGIN}
          LEFT JOIN cm_bank_account ba ON ba.id = p.bank_account_id
          LEFT JOIN cd_bank cb ON cb.id = ba.bank_id
          LEFT JOIN cm_payment_method pm ON pm.id = p.payment_method_id
          LEFT JOIN ap_payment_run r ON r.id = ${RUN_OF}
          LEFT JOIN ap_vendor v ON p.payee_type = 'VENDOR' AND v.id = p.payee_id
          LEFT JOIN LATERAL (SELECT * FROM ap_vendor_address x WHERE x.vendor_id = v.id
                              ORDER BY x.is_default DESC NULLS LAST, x.id LIMIT 1) va ON TRUE
          LEFT JOIN LATERAL (SELECT * FROM ap_vendor_bank_account x WHERE x.vendor_id = v.id
                              ORDER BY x.is_default DESC NULLS LAST, x.id LIMIT 1) vb ON TRUE
         WHERE p.id = ANY($1::int[])`, [ids])).rows;
      if (!heads.length) return out;

      // บรรทัด 1) ใบขออนุมัติจ่าย: รายการของผู้รับรายนี้ในใบนั้น
      const runIds = [...new Set(heads.filter(x => x.run_id).map(x => x.run_id))];
      const runLines = runIds.length ? (await db.query(`
        SELECT run_id, vendor_id, invoice_no, ${ymdSql('invoice_date')} AS inv_date, ${ymdSql('due_date')} AS due,
               invoice_amount_lc::float AS inv_amt, payment_amount_lc::float AS pay_amt
          FROM ap_payment_run_detail WHERE run_id = ANY($1::int[]) ORDER BY run_id, sort_order, id`, [runIds])).rows : [];
      // 1b) จ่ายทีละหลายราย: ใบตั้งหนี้ของผู้ขายรายนี้ในชุด
      const bulkIds = [...new Set(heads.filter(x => x.bulk_id).map(x => x.bulk_id))];
      const bulkLines = bulkIds.length ? (await db.query(`
        SELECT bd.batch_id, x.vendor_id, x.doc_no, ${ymdSql('x.doc_date')} AS inv_date, ${ymdSql('x.due_date')} AS due,
               to_jsonb(x)->>'tax_invoice_no' AS tax_invoice_no, x.total_amount_lc::float AS inv_amt, bd.amount_lc::float AS pay_amt
          FROM ap_bulk_payment_detail bd JOIN ap_transaction x ON x.id = bd.ap_transaction_id
         WHERE bd.batch_id = ANY($1::int[]) ORDER BY bd.batch_id, bd.sort_order, bd.id`, [bulkIds])).rows : [];
      // ลำดับผู้ขายในใบขออนุมัติจ่าย/ชุดจ่าย (ตามลำดับที่ผู้ขายปรากฏครั้งแรก) -> เลขที่ใบแจ้ง "เลขที่-ลำดับ"
      const seqOf = (rows, groupKey, gid, vendorId) => {
        const order = [];
        for (const l of rows) if (l[groupKey] === gid && !order.includes(l.vendor_id)) order.push(l.vendor_id);
        const i = order.indexOf(vendorId);
        return i < 0 ? null : i + 1;
      };
      // 2) ใบจ่ายชำระ AP: ใบตั้งหนี้ที่ตัดชำระ
      const apIds = [...new Set(heads.filter(x => x.ap_transaction_id).map(x => x.ap_transaction_id))];
      const applies = apIds.length ? (await db.query(`
        SELECT a.transaction_id, x.doc_no, ${ymdSql('x.doc_date')} AS inv_date, ${ymdSql('x.due_date')} AS due,
               to_jsonb(x)->>'tax_invoice_no' AS tax_invoice_no, x.total_amount_lc::float AS inv_amt, a.applied_amount_lc::float AS pay_amt
          FROM ap_transaction_apply a JOIN ap_transaction x ON x.id = a.applied_to_id
         WHERE a.transaction_id = ANY($1::int[]) AND COALESCE(a.apply_type, 'invoice') = 'invoice'
         ORDER BY a.transaction_id, x.doc_date, x.doc_no, a.id`, [apIds])).rows : [];
      // หักเงินมัดจำในใบจ่ายชำระ (apply_type 'advance') — แสดงเป็นยอดหัก ไม่ใช่บรรทัดใบแจ้งหนี้
      const advs = apIds.length ? (await db.query(`SELECT transaction_id, SUM(applied_amount_lc)::float AS a FROM ap_transaction_apply
           WHERE transaction_id = ANY($1::int[]) AND apply_type = 'advance' GROUP BY transaction_id`, [apIds])).rows : [];
      // หักใบลดหนี้ในใบจ่ายชำระ (apply_type 'cn') — แสดงเป็นบรรทัดติดลบต่อท้ายใบแจ้งหนี้ ให้ผู้ขายเห็นว่าหักใบไหน
      const cns = apIds.length ? (await db.query(`
        SELECT a.transaction_id, x.doc_no, ${ymdSql('x.doc_date')} AS inv_date, to_jsonb(x)->>'tax_invoice_no' AS tax_invoice_no,
               x.total_amount_lc::float AS inv_amt, a.applied_amount_lc::float AS pay_amt
          FROM ap_transaction_apply a JOIN ap_transaction x ON x.id = a.applied_to_id
         WHERE a.transaction_id = ANY($1::int[]) AND a.apply_type = 'cn'
         ORDER BY a.transaction_id, x.doc_date, x.doc_no, a.id`, [apIds])).rows : [];
      const whts = apIds.length ? (await db.query(`SELECT header_id, SUM(wht_amount_lc)::float AS w FROM ap_transaction_wht
           WHERE header_id = ANY($1::int[]) GROUP BY header_id`, [apIds]).catch(() => ({ rows: [] }))).rows : [];
      // 3) เอกสารต้นทางเอง (AR / CM / AP ที่ไม่มีการตัดชำระ)
      const srcDocs = (await db.query(`
        SELECT p.id, COALESCE(ap.doc_no, ar.doc_no, cm.doc_no) AS doc_no,
               ${ymdSql('COALESCE(ap.doc_date, ar.doc_date, cm.doc_date)')} AS inv_date,
               ${ymdSql('COALESCE(ap.due_date, ar.due_date)')} AS due,
               COALESCE(ap.total_amount_lc, ar.total_amount_lc, cm.total_amount_lc)::float AS inv_amt
          FROM cm_payment p ${ORIGIN_JOIN} WHERE p.id = ANY($1::int[])`, [ids])).rows;
      const makerOf = (x) => s(x.maker) || s(x.bulk_maker);

      const creators = [...new Set(heads.map(makerOf).filter(Boolean))];
      const users = creators.length ? (await db.query(`SELECT id, user_name, first_name, last_name FROM sa_user
           WHERE user_name = ANY($1::text[]) OR id::text = ANY($1::text[])`, [creators])).rows : [];
      const userOf = (v) => { const u = users.find(x => x.user_name === v || String(x.id) === v); return u ? userDisplayName(u) : v; };
      const company = (await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0] || {};
      const branches = await loadBranches(db, []);
      const br = branches.get(0) || {};
      const base = s(await loadBaseCurrency(db)) || 'THB';

      for (const x of heads) {
        let lines;
        const rl = runLines.filter(l => l.run_id === x.run_id && l.vendor_id === x.payee_id);
        const bl = bulkLines.filter(l => l.batch_id === x.bulk_id && l.vendor_id === x.payee_id);
        const al = applies.filter(l => l.transaction_id === x.ap_transaction_id);
        if (x.bulk_id && bl.length) {
          lines = bl.map(l => ({ invoice_no: s(l.doc_no), invoice_date: l.inv_date || '', due_date: l.due || '', tax_invoice_no: s(l.tax_invoice_no), invoice_amount: round2(num(l.inv_amt)), this_payment: round2(num(l.pay_amt)) }));
        } else if (x.run_id && rl.length) {
          lines = rl.map(l => ({ invoice_no: s(l.invoice_no), invoice_date: l.inv_date || '', due_date: l.due || '', tax_invoice_no: '', invoice_amount: round2(num(l.inv_amt)), this_payment: round2(num(l.pay_amt)) }));
        } else if (al.length) {
          lines = al.map(l => ({ invoice_no: s(l.doc_no), invoice_date: l.inv_date || '', due_date: l.due || '', tax_invoice_no: s(l.tax_invoice_no), invoice_amount: round2(num(l.inv_amt)), this_payment: round2(num(l.pay_amt)) }));
        } else {
          const sd = srcDocs.find(d => d.id === x.id) || {};
          lines = [{ invoice_no: s(sd.doc_no) || s(x.ap_doc_no), invoice_date: sd.inv_date || x.pay_ymd || '', due_date: sd.due || '', tax_invoice_no: '',
            invoice_amount: round2(num(sd.inv_amt) || num(x.amt)), this_payment: round2(num(x.amt)) }];
        }
        const cl = x.ap_transaction_id ? cns.filter(l => l.transaction_id === x.ap_transaction_id) : [];
        lines = [...lines, ...cl.map(l => ({ invoice_no: s(l.doc_no), invoice_date: l.inv_date || '', due_date: '', tax_invoice_no: s(l.tax_invoice_no),
          invoice_amount: -round2(num(l.inv_amt)), this_payment: -round2(num(l.pay_amt)) }))];
        lines = lines.map((l, i) => ({ line_no: i + 1, ...l }));
        // ชุดจ่าย: ยอดของผู้ขายทั้งชุด (cm_payment แยกแถวต่อใบตั้งหนี้)
        const amt = x.bulk_id && bl.length ? round2(lines.reduce((t, l) => t + num(l.this_payment), 0)) : round2(num(x.amt));
        const runSeq = x.run_id ? seqOf(runLines, 'run_id', x.run_id, x.payee_id) : null;
        const bulkSeq = x.bulk_id ? seqOf(bulkLines, 'batch_id', x.bulk_id, x.payee_id) : null;
        const docNo = s(x.batch_no) || s(x.ap_doc_no) || `#${x.id}`;
        const noticeNo = x.run_number && runSeq ? `${s(x.run_number)}-${runSeq}`
          : x.batch_no && bulkSeq ? `${s(x.batch_no)}-${bulkSeq}` : docNo;
        const totalPay = round2(lines.reduce((t, l) => t + num(l.this_payment), 0));
        const wht = round2(num(whts.find(w => w.header_id === x.ap_transaction_id)?.w));
        const adv = round2(num(advs.find(a => a.transaction_id === x.ap_transaction_id)?.a));
        const addr = x.v_addr ? thaiAddress(x.v_addr) : { full: '', line1: '', line2: '' };
        const code = s(x.v_branch);
        const taxId = s(x.v_tax_id);
        const bankTh = shortBank(s(x.bank_th)) || s(x.ba_name), bankEn = s(x.bank_en) || s(x.ba_name_en) || bankTh;
        const mType = s(x.payment_method_type).toUpperCase();
        out.set(`CMP:${x.id}`, {
          header: {
            ...br, ...companyTaxFields(s(company.tax_id_number), br),
            notice_no: noticeNo, doc_no: docNo, ref_doc_no: noticeNo === docNo ? '' : docNo, doc_date: x.pay_ymd || '',
            doc_type_code: s(x.doc_code), doc_type_name: s(x.doc_name_thai), doc_type_name_en: s(x.doc_name_eng) || s(x.doc_name_thai),
            run_no: s(x.run_number) || s(x.batch_no), run_date: x.run_ymd || x.bulk_ymd || '',
            payment_method: s(x.method_name_th) || METHOD_TH[mType] || mType,
            payment_method_en: s(x.method_name_en) || METHOD_EN[mType] || s(x.method_name_th) || mType,
            bank_name: bankTh, bank_name_en: bankEn,
            bank_account_code: s(x.ba_code), bank_account_name: s(x.ba_name), bank_account_number: s(x.ba_no),
            paid_from: [bankTh, s(x.ba_code), s(x.ba_no)].filter(Boolean).join(' '),
            check_no: s(x.check_no), check_date: x.check_ymd || '',
            status_label: STATUS_TH[x.status] || s(x.status), status_label_en: STATUS_EN[x.status] || s(x.status), clearing_date: x.clear_ymd || '',
            description: s(x.remark) || s(x.src_desc), prepared_by: userOf(makerOf(x)),
            vendor_code: s(x.payee_code), vendor_name: s(x.payee_name_th), vendor_name_en: s(x.vendor_name_en) || s(x.payee_name_th),
            vendor_address: addr.full, vendor_address1: addr.line1, vendor_address2: addr.line2,
            vendor_tax_id: taxId,
            vendor_tax_id_branch: [taxId, taxBranchTh(code)].filter(Boolean).join(' '),
            vendor_tax_id_branch_en: [taxId, taxBranchEn(code)].filter(Boolean).join(' '),
            vendor_bank_name: s(x.vb_bank), vendor_bank_branch: s(x.vb_branch), vendor_bank_account_no: s(x.vb_no), vendor_bank_account_name: s(x.vb_name),
            vendor_bank_text: [s(x.vb_bank), s(x.vb_branch) && `สาขา${s(x.vb_branch)}`, s(x.vb_no), s(x.vb_name)].filter(Boolean).join(' '),
            currency_code: s(x.currency_code) || base, base_currency_code: base, amount_fc: round2(num(x.amt_fc) || amt),
            total_invoice_amount: round2(lines.reduce((t, l) => t + num(l.invoice_amount), 0)),
            total_this_payment: totalPay, wht_amount: wht, advance_amount: adv,
            cn_amount: round2(cl.reduce((t, l) => t + num(l.pay_amt), 0)),
            advance_label: adv ? 'หัก เงินมัดจำ (Deposit)' : '', advance_label_en: adv ? 'Less deposit' : '',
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
