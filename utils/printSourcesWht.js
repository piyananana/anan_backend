// แหล่งข้อมูลพิมพ์ หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ) — WHT_CERT (user 2026-12-13)
//   1 ใบต่อ 1 เอกสารจ่าย: ใบจ่ายชำระ AP (sys 21 / 80) หรือรายจ่าย CM (sys 81 / 20) ที่ Posted และมีภาษีหัก
//   ออกเลขที่แล้ว  key = WHT:<ap_wht_certificate.id>  — นับครั้งที่พิมพ์ต่อหนังสือ (ยกเลิกแล้วออกใหม่ = เริ่มนับใหม่)
//   ยังไม่ออกเลข   key = WAP:<ap_transaction.id> / WCM:<cm_transaction.id> — is_draft: ลายน้ำ "ร่าง" ไม่นับครั้ง
//   แถวในแบบฟอร์มจากประเภทเงินได้: 40(1)-40(4) = แถว 1-4, อื่นๆ/ไม่ระบุ = แถว 5 (คำสั่งกรมสรรพากรตามมาตรา 3 เตรส)
//   ออกเลขที่/ยกเลิก: controllers/ap/apWhtCertificateController.js · หน้าจอพิมพ์: ApWhtCertificateScreen
// helper ร่วมส่งมาจาก utils/printDataSources.js (หลีกเลี่ยง require วนกัน)

module.exports = (h) => {
  const { f, COMPANY_FIELDS, PRINT_FIELDS, ymdSql, num, round2, s, thaiAddress, bahtText, englishAmountText, loadBranches, companyTaxFields } = h;

  const formRow = (incomeType) => {
    const t = `${incomeType ?? ''}`.replace(/\s/g, '');
    if (t === '40(1)') return 1;
    if (t === '40(2)') return 2;
    if (t === '40(3)') return 3;
    if (t.startsWith('40(4)')) return 4;
    if (t === '6' || t === 'other') return 6;
    return 5;
  };
  const ROWS = [1, 2, 3, 4, 5, 6];
  const ROW_TH = {
    1: 'เงินเดือน ค่าจ้าง ฯลฯ 40(1)', 2: 'ค่าธรรมเนียม ค่านายหน้า 40(2)', 3: 'ค่าแห่งลิขสิทธิ์ 40(3)',
    4: 'ดอกเบี้ย 40(4)(ก)', 5: 'ตามคำสั่งกรมสรรพากร ม.3 เตรส', 6: 'อื่นๆ',
  };
  const digits = (v) => s(v).replace(/\D/g, '');
  const spaced = (v) => digits(v).split('').join(' ');
  const bahtPart = (n) => (n ? Math.trunc(round2(n)).toLocaleString('en-US') : '');
  const satangPart = (n) => (n ? String(Math.round((round2(n) - Math.trunc(round2(n))) * 100)).padStart(2, '0') : '');

  const rowFields = [];
  for (const n of ROWS) {
    rowFields.push(
      f(`row${n}_desc`, `แถว ${n}: ประเภทเงินได้ที่ระบุ (${ROW_TH[n]})`, `Row ${n}: income description`, 'income'),
      f(`row${n}_date`, `แถว ${n}: วันที่จ่าย`, `Row ${n}: date paid`, 'income', 'date'),
      f(`row${n}_amount`, `แถว ${n}: จำนวนเงินที่จ่าย`, `Row ${n}: amount paid`, 'income', 'money'),
      f(`row${n}_tax`, `แถว ${n}: ภาษีที่หัก`, `Row ${n}: tax withheld`, 'income', 'money'),
      f(`row${n}_amount_baht`, `แถว ${n}: จำนวนเงิน (บาท)`, `Row ${n}: amount (baht part)`, 'income'),
      f(`row${n}_amount_satang`, `แถว ${n}: จำนวนเงิน (สตางค์)`, `Row ${n}: amount (satang)`, 'income'),
      f(`row${n}_tax_baht`, `แถว ${n}: ภาษี (บาท)`, `Row ${n}: tax (baht part)`, 'income'),
      f(`row${n}_tax_satang`, `แถว ${n}: ภาษี (สตางค์)`, `Row ${n}: tax (satang)`, 'income'),
    );
  }

  const WHT_CERT = {
    key: 'WHT_CERT',
    name_th: 'หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ)',
    name_en: 'Withholding Tax Certificate (50 Bis)',
    party: 'vendor',
    menu: 'ApWhtCertificateScreen',
    allowDraft: true, // ยังไม่ออกเลขที่ = ร่าง
    docTypes: [
      { module: 'AP', sys_module: '21', sys_doc_types: ['80'] },
      { module: 'CM', sys_module: '81', sys_doc_types: ['20'] },
    ],
    fields: [
      ...COMPANY_FIELDS,
      f('payer_tax_id', 'ผู้หักภาษี: เลขประจำตัวผู้เสียภาษี', 'Payer: tax ID', 'payer'),
      f('payer_tax_id_spaced', 'ผู้หักภาษี: เลขประจำตัวผู้เสียภาษี (เว้นวรรคทีละหลัก)', 'Payer: tax ID (digits spaced)', 'payer'),
      f('payee_code', 'ผู้ถูกหักภาษี: รหัส', 'Payee: code', 'payee'),
      f('payee_name', 'ผู้ถูกหักภาษี: ชื่อ', 'Payee: name', 'payee'),
      f('payee_name_en', 'ผู้ถูกหักภาษี: ชื่อ (อังกฤษ)', 'Payee: name (EN)', 'payee'),
      f('payee_address', 'ผู้ถูกหักภาษี: ที่อยู่', 'Payee: address', 'payee'),
      f('payee_address1', 'ผู้ถูกหักภาษี: ที่อยู่ บรรทัด 1', 'Payee: address line 1', 'payee'),
      f('payee_address2', 'ผู้ถูกหักภาษี: ที่อยู่ บรรทัด 2', 'Payee: address line 2', 'payee'),
      f('payee_tax_id', 'ผู้ถูกหักภาษี: เลขประจำตัวผู้เสียภาษี (นิติบุคคล)', 'Payee: tax ID (juristic)', 'payee'),
      f('payee_tax_id_spaced', 'ผู้ถูกหักภาษี: เลขผู้เสียภาษี (เว้นวรรคทีละหลัก)', 'Payee: tax ID (digits spaced)', 'payee'),
      f('payee_citizen_id', 'ผู้ถูกหักภาษี: เลขประจำตัวประชาชน (บุคคลธรรมดา)', 'Payee: citizen ID (individual)', 'payee'),
      f('payee_citizen_id_spaced', 'ผู้ถูกหักภาษี: เลขประจำตัวประชาชน (เว้นวรรคทีละหลัก)', 'Payee: citizen ID (digits spaced)', 'payee'),
      f('payee_branch_label', 'ผู้ถูกหักภาษี: สำนักงานใหญ่/สาขาที่', 'Payee: head office/branch', 'payee'),
      f('cert_no', 'เลขที่หนังสือรับรอง (ว่างเมื่อยังไม่ออกเลข)', 'Certificate no. (blank if not issued)', 'document'),
      f('doc_no', 'เลขที่หนังสือ / เลขที่เอกสารจ่ายเมื่อยังไม่ออกเลข', 'Certificate no. / payment no. if not issued', 'document'),
      f('cert_date', 'วันที่หนังสือรับรอง (= วันที่จ่าย)', 'Certificate date (= payment date)', 'document', 'date'),
      f('cert_day', 'วันที่ (วัน)', 'Day', 'document'),
      f('cert_month', 'วันที่ (เดือน 2 หลัก)', 'Month (2 digits)', 'document'),
      f('cert_year_be', 'ปี พ.ศ.', 'Year (B.E.)', 'document'),
      f('cert_year_ce', 'ปี ค.ศ.', 'Year (A.D.)', 'document'),
      f('cert_year_ce2', 'ปี ค.ศ. 2 หลัก', 'Year (A.D., 2 digits)', 'document'),
      f('payment_doc_no', 'เลขที่เอกสารจ่าย', 'Payment document no.', 'document'),
      f('payment_doc_date', 'วันที่เอกสารจ่าย', 'Payment document date', 'document', 'date'),
      f('pnd_form', 'แบบ (ภ.ง.ด.3 / ภ.ง.ด.53)', 'Form (PND 3 / PND 53)', 'document'),
      ...[1, 2, 3, 4, 5, 6, 7].map(n => f(`pnd${n}_mark`, `ช่องในแบบ (${n}) = X`, `Form box (${n}) = X`, 'document')),
      ...[1, 2, 3, 4].map(n => f(`payer_opt${n}_mark`, `ผู้จ่ายเงิน (${n}) = X`, `Payer option (${n}) = X`, 'document')),
      ...rowFields,
      f('total_amount', 'รวมเงินที่จ่าย', 'Total paid', 'total', 'money'),
      f('total_tax', 'รวมภาษีที่หักนำส่ง', 'Total tax withheld', 'total', 'money'),
      f('total_amount_baht', 'รวมเงินที่จ่าย (บาท)', 'Total paid (baht part)', 'total'),
      f('total_amount_satang', 'รวมเงินที่จ่าย (สตางค์)', 'Total paid (satang)', 'total'),
      f('total_tax_baht', 'รวมภาษี (บาท)', 'Total tax (baht part)', 'total'),
      f('total_tax_satang', 'รวมภาษี (สตางค์)', 'Total tax (satang)', 'total'),
      f('total_tax_text', 'รวมภาษีที่หักนำส่ง (ตัวอักษร)', 'Total tax in words (Thai)', 'total'),
      f('total_tax_text_en', 'รวมภาษีที่หักนำส่ง (ตัวอักษร อังกฤษ)', 'Total tax in words (EN)', 'total'),
      ...PRINT_FIELDS,
      f('line_no', 'ลำดับ', 'No.', 'line', 'number', 'L'),
      f('income_type', 'ประเภทเงินได้ (มาตรา)', 'Income type (section)', 'line', 'text', 'L'),
      f('wht_name', 'ประเภทภาษีหัก ณ ที่จ่าย', 'WHT type', 'line', 'text', 'L'),
      f('wht_name_en', 'ประเภทภาษีหัก ณ ที่จ่าย (อังกฤษ)', 'WHT type (EN)', 'line', 'text', 'L'),
      f('wht_rate', 'อัตราภาษี (%)', 'Tax rate (%)', 'line', 'number', 'L'),
      f('line_date', 'วันที่จ่าย', 'Date paid', 'line', 'date', 'L'),
      f('base_amount', 'จำนวนเงินที่จ่าย', 'Amount paid', 'line', 'money', 'L'),
      f('wht_amount', 'ภาษีที่หัก', 'Tax withheld', 'line', 'money', 'L'),
    ],

    // opts: docIds (ประเภทเอกสารจ่ายที่มีสิทธิ์), docNoFrom/To (เลขที่เอกสารจ่าย), dateFrom/To, keys, includeDraft, limit
    listDocs: async (db, opts) => {
      const hasCm = (await db.query(`SELECT to_regclass('public.cm_transaction_wht') IS NOT NULL AS ok`)).rows[0].ok;
      const hasCert = (await db.query(`SELECT to_regclass('public.ap_wht_certificate') IS NOT NULL AS ok`)).rows[0].ok;
      const p = [opts.docIds];
      const c = [];
      if (opts.keys) {
        const ids = (pre) => opts.keys.filter(k => k.startsWith(pre + ':')).map(k => Number(k.split(':')[1])).filter(Boolean);
        p.push(ids('WHT'), ids('WAP'), ids('WCM'));
        c.push(`((x.cert_id = ANY($2::int[])) OR (x.cert_id IS NULL AND x.src = 'AP' AND x.id = ANY($3::int[])) OR (x.cert_id IS NULL AND x.src = 'CM' AND x.id = ANY($4::int[])))`);
      }
      if (opts.docNoFrom) { p.push(opts.docNoFrom); c.push(`x.payment_doc_no >= $${p.length}`); }
      if (opts.docNoTo) { p.push(opts.docNoTo); c.push(`x.payment_doc_no <= $${p.length}`); }
      if (opts.dateFrom) { p.push(opts.dateFrom); c.push(`x.doc_date >= $${p.length}::date`); }
      if (opts.dateTo) { p.push(opts.dateTo); c.push(`x.doc_date <= $${p.length}::date`); }
      if (!opts.includeDraft) c.push('x.cert_id IS NOT NULL');
      const cert = (src) => hasCert
        ? `LEFT JOIN ap_wht_certificate c ON c.source = '${src}' AND c.header_id = t.id AND c.cancelled_at IS NULL`
        : 'LEFT JOIN (SELECT NULL::int id, NULL::varchar certificate_no) c ON FALSE';
      const rows = (await db.query(`
        SELECT * FROM (
          SELECT 'AP'::varchar AS src, t.id, c.id AS cert_id, c.certificate_no, d.doc_code, d.sys_doc_type, t.doc_no AS payment_doc_no, t.doc_date, t.status,
                 v.vendor_code AS party_code, COALESCE(NULLIF(to_jsonb(t)->>'bill_to_name', ''), v.vendor_name_th) AS party_name,
                 COALESCE(NULLIF(to_jsonb(t)->>'bill_to_name', ''), NULLIF(v.vendor_name_en, ''), v.vendor_name_th) AS party_name_en,
                 (SELECT SUM(w.wht_amount_lc) FROM ap_transaction_wht w WHERE w.header_id = t.id)::float AS total_amount
            FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id JOIN ap_vendor v ON v.id = t.vendor_id
            ${cert('AP')}
           WHERE t.doc_id = ANY($1::int[]) AND t.status = 'Posted'
             AND EXISTS (SELECT 1 FROM ap_transaction_wht w WHERE w.header_id = t.id AND w.wht_amount_lc > 0)
          ${hasCm ? `
          UNION ALL
          SELECT 'CM', t.id, c.id, c.certificate_no, d.doc_code, d.sys_doc_type, t.doc_no, t.doc_date, t.status,
                 t.party_code, t.counterparty_name, t.counterparty_name,
                 (SELECT SUM(w.wht_amount_lc) FROM cm_transaction_wht w WHERE w.header_id = t.id)::float
            FROM cm_transaction t JOIN sa_module_document d ON d.id = t.doc_id
            ${cert('CM')}
           WHERE t.doc_id = ANY($1::int[]) AND t.status = 'Posted'
             AND EXISTS (SELECT 1 FROM cm_transaction_wht w WHERE w.header_id = t.id AND w.wht_amount_lc > 0)` : ''}
        ) x
        ${c.length ? `WHERE ${c.join(' AND ')}` : ''}
        ORDER BY x.doc_date, x.payment_doc_no${opts.keys ? '' : ` LIMIT ${Number(opts.limit) || 2001}`}`, p)).rows;
      return rows.map(r => ({
        key: r.cert_id ? `WHT:${r.cert_id}` : `W${r.src}:${r.id}`, module: r.src, id: r.id,
        doc_code: r.doc_code, sys_doc_type: r.sys_doc_type,
        doc_no: s(r.certificate_no) || s(r.payment_doc_no), doc_date: r.doc_date instanceof Date
          ? `${r.doc_date.getFullYear()}-${String(r.doc_date.getMonth() + 1).padStart(2, '0')}-${String(r.doc_date.getDate()).padStart(2, '0')}` : s(r.doc_date).substring(0, 10),
        status: r.status, is_draft: !r.cert_id,
        vendor_code: s(r.party_code), vendor_name: s(r.party_name), vendor_name_en: s(r.party_name_en),
        customer_code: s(r.party_code), customer_name: s(r.party_name), customer_name_en: s(r.party_name_en),
        total_amount: round2(num(r.total_amount)), currency_code: '', is_base_currency: true,
      }));
    },

    loadDocs: async (db, keys) => {
      const out = new Map();
      const ids = (pre) => keys.filter(k => k.startsWith(pre + ':')).map(k => Number(k.split(':')[1])).filter(Boolean);
      const hasCert = (await db.query(`SELECT to_regclass('public.ap_wht_certificate') IS NOT NULL AS ok`)).rows[0].ok;
      const certs = hasCert && ids('WHT').length
        ? (await db.query(`SELECT id, source, header_id, certificate_no, ${ymdSql('cert_date')} AS cert_date, pnd_form, payer_option
                             FROM ap_wht_certificate WHERE id = ANY($1::int[])`, [ids('WHT')])).rows : [];
      // รายการที่ต้องโหลด: [key, source, header_id, cert]
      const todo = [
        ...certs.map(c => [`WHT:${c.id}`, c.source, c.header_id, c]),
        ...ids('WAP').map(id => [`WAP:${id}`, 'AP', id, null]),
        ...ids('WCM').map(id => [`WCM:${id}`, 'CM', id, null]),
      ];
      if (!todo.length) return out;
      const companyTaxId = s((await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0]?.tax_id_number);
      const hasCm = (await db.query(`SELECT to_regclass('public.cm_transaction_wht') IS NOT NULL AS ok`)).rows[0].ok;

      for (const [key, src, hid, cert] of todo) {
        let head, lines, payee;
        if (src === 'AP') {
          head = (await db.query(`
            SELECT t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, NULLIF(to_jsonb(t)->>'branch_id', '')::int AS branch_id,
                   v.vendor_code, v.vendor_name_th, v.vendor_name_en, v.tax_id, v.tax_branch_code, COALESCE(v.vendor_type, 'juristic') AS ptype,
                   NULLIF(to_jsonb(t)->>'bill_to_name', '') AS bt_name, to_jsonb(t)->>'bill_to_tax_id' AS bt_tax_id,
                   to_jsonb(t)->>'bill_to_address' AS bt_address, NULLIF(to_jsonb(t)->>'bill_to_branch', '') AS bt_branch,
                   a.address_no, a.address_building_village, a.address_alley, a.address_road, a.address_sub_district,
                   a.address_district, a.address_province, a.address_zip_code
              FROM ap_transaction t JOIN ap_vendor v ON v.id = t.vendor_id
              LEFT JOIN ap_vendor_address a ON a.vendor_id = v.id AND a.address_type = 'billing' AND a.is_default = TRUE
             WHERE t.id = $1 LIMIT 1`, [hid])).rows[0];
          if (!head) continue;
          const addr = head.bt_name ? { line1: s(head.bt_address), line2: '', full: s(head.bt_address) } : thaiAddress(head);
          payee = {
            code: s(head.vendor_code), name: s(head.bt_name || head.vendor_name_th), name_en: s(head.bt_name || head.vendor_name_en || head.vendor_name_th),
            tax_id: s(head.bt_name ? head.bt_tax_id : head.tax_id), branch: s(head.bt_name ? head.bt_branch : head.tax_branch_code), type: head.ptype, addr,
          };
          lines = (await db.query(`
            SELECT COALESCE(NULLIF(w.wht_type, ''), wt.wht_name) AS wht_name, wt.wht_name_en,
                   COALESCE(NULLIF(w.income_type, ''), wt.income_type) AS income_type, w.wht_rate::float AS wht_rate,
                   w.base_amount_lc::float AS base, w.wht_amount_lc::float AS wht
              FROM ap_transaction_wht w LEFT JOIN cd_wht_type wt ON wt.id = w.wht_type_id
             WHERE w.header_id = $1 AND w.wht_amount_lc > 0 ORDER BY w.id`, [hid])).rows;
        } else {
          if (!hasCm) continue;
          head = (await db.query(`
            SELECT doc_no, ${ymdSql('doc_date')} AS doc_date, branch_id, party_code, counterparty_name, party_tax_id, party_address,
                   COALESCE(party_type, 'juristic') AS ptype
              FROM cm_transaction WHERE id = $1`, [hid])).rows[0];
          if (!head) continue;
          payee = {
            code: s(head.party_code), name: s(head.counterparty_name), name_en: s(head.counterparty_name), tax_id: s(head.party_tax_id),
            branch: '', type: head.ptype, addr: { line1: s(head.party_address), line2: '', full: s(head.party_address) },
          };
          lines = (await db.query(`
            SELECT COALESCE(NULLIF(w.wht_type, ''), wt.wht_name) AS wht_name, wt.wht_name_en,
                   COALESCE(NULLIF(w.income_type, ''), wt.income_type) AS income_type, w.wht_rate::float AS wht_rate,
                   w.base_amount_lc::float AS base, w.wht_amount_lc::float AS wht
              FROM cm_transaction_wht w LEFT JOIN cd_wht_type wt ON wt.id = w.wht_type_id
             WHERE w.header_id = $1 AND w.wht_amount_lc > 0 ORDER BY w.id`, [hid])).rows;
        }
        const date = cert?.cert_date || head.doc_date;
        const [yy, mm, dd] = s(date).split('-');
        const individual = payee.type === 'individual';
        const pnd = cert?.pnd_form || (individual ? 'pnd3' : 'pnd53');
        const payerOpt = Number(cert?.payer_option) || 3;
        const br = (await loadBranches(db, [head.branch_id])).get(head.branch_id) || (await loadBranches(db, [])).get(0) || {};

        const rows = {};
        for (const l of lines) {
          const k = formRow(l.income_type);
          const r = rows[k] || (rows[k] = { names: [], base: 0, wht: 0 });
          if (s(l.wht_name) && !r.names.includes(s(l.wht_name))) r.names.push(s(l.wht_name));
          r.base += num(l.base);
          r.wht += num(l.wht);
        }
        const rf = {};
        for (const n of ROWS) {
          const r = rows[n];
          const base = r ? round2(r.base) : 0, wht = r ? round2(r.wht) : 0;
          Object.assign(rf, {
            [`row${n}_desc`]: r ? r.names.join(', ') : '', [`row${n}_date`]: r ? date : '',
            [`row${n}_amount`]: r ? base : '', [`row${n}_tax`]: r ? wht : '',
            [`row${n}_amount_baht`]: r ? bahtPart(base) || '0' : '', [`row${n}_amount_satang`]: r ? satangPart(base) || '00' : '',
            [`row${n}_tax_baht`]: r ? bahtPart(wht) || '0' : '', [`row${n}_tax_satang`]: r ? satangPart(wht) || '00' : '',
          });
        }
        const totBase = round2(Object.values(rows).reduce((t, r) => t + r.base, 0));
        const totWht = round2(Object.values(rows).reduce((t, r) => t + r.wht, 0));
        const taxId = individual ? '' : payee.tax_id, citizen = individual ? payee.tax_id : '';
        const branchLabel = !payee.branch ? '' : payee.branch === '00000' ? 'สำนักงานใหญ่' : `สาขาที่ ${payee.branch}`;
        out.set(key, {
          header: {
            ...br, ...companyTaxFields(companyTaxId, br),
            payer_tax_id: companyTaxId, payer_tax_id_spaced: spaced(companyTaxId),
            payee_code: payee.code, payee_name: payee.name, payee_name_en: payee.name_en,
            payee_address: payee.addr.full, payee_address1: payee.addr.line1, payee_address2: payee.addr.line2,
            payee_tax_id: taxId, payee_tax_id_spaced: spaced(taxId), payee_citizen_id: citizen, payee_citizen_id_spaced: spaced(citizen),
            payee_branch_label: branchLabel,
            cert_no: s(cert?.certificate_no), doc_no: s(cert?.certificate_no) || s(head.doc_no), cert_date: date,
            cert_day: dd || '', cert_month: mm || '', cert_year_be: yy ? String(Number(yy) + 543) : '', cert_year_ce: yy || '', cert_year_ce2: yy ? yy.substring(2) : '',
            payment_doc_no: s(head.doc_no), payment_doc_date: head.doc_date,
            pnd_form: pnd === 'pnd3' ? 'ภ.ง.ด.3' : 'ภ.ง.ด.53',
            ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map(n => [`pnd${n}_mark`, (pnd === 'pnd3' && n === 4) || (pnd === 'pnd53' && n === 7) ? 'X' : ''])),
            ...Object.fromEntries([1, 2, 3, 4].map(n => [`payer_opt${n}_mark`, payerOpt === n ? 'X' : ''])),
            ...rf,
            total_amount: totBase, total_tax: totWht,
            total_amount_baht: bahtPart(totBase) || '0', total_amount_satang: satangPart(totBase) || '00',
            total_tax_baht: bahtPart(totWht) || '0', total_tax_satang: satangPart(totWht) || '00',
            total_tax_text: bahtText(totWht), total_tax_text_en: englishAmountText(totWht, 'THB'),
          },
          lines: lines.map((l, i) => ({
            line_no: i + 1, income_type: s(l.income_type), wht_name: s(l.wht_name), wht_name_en: s(l.wht_name_en) || s(l.wht_name),
            wht_rate: num(l.wht_rate), line_date: date, base_amount: round2(num(l.base)), wht_amount: round2(num(l.wht)),
          })),
        });
      }
      return out;
    },
  };

  return { WHT_CERT, formRow };
};
