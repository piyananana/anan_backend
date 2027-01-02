// controllers/ap/apVendorBalanceImportController.js
const XLSX = require('xlsx');
const { withEnSheet, withEnSheets, isEnglishReq, labelRow, colWidths } = require('../../utils/importLabels');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const multer = require('multer');
const { templateDimColumns, loadDimLookup, parseRowDims } = require('../../utils/importDims');

const upload = multer({ storage: multer.memoryStorage() });

// AP doc types that increase a vendor's outstanding balance (bills/invoices)
// 10 ตั้งหนี้ / 50 เพิ่มหนี้ — 35/55 (ใบแจ้งหนี้ที่อ้างถึง) ความหมายยังไม่ตรงกันทั้งระบบ จึงยังไม่รับเป็นยอดยกมา (user 2027-01-02)
const AP_BILL_DOC_TYPES = ['10', '50'];

const TEMPLATE_SHEET = {
  key: 'balance',
  name: 'ยอดเจ้าหนี้คงเหลือ',
  columns: [
    { key: 'vendor_code',    label: 'รหัสเจ้าหนี้',                               required: true,  example: 'V0001' },
    { key: 'doc_code',       label: 'รหัสประเภทเอกสารที่ใช้ตั้งยอด (ดูรายการที่ใช้ได้ด้านล่าง)', required: true,  example: 'PI' },
    { key: 'doc_no',         label: 'เลขที่เอกสาร (ไม่เกิน 30 ตัวอักษร)',         required: true,  example: 'PI-2025-001234' },
    { key: 'doc_date',       label: 'วันที่เอกสาร (YYYY-MM-DD)',                   required: true,  example: '2025-12-15' },
    { key: 'due_date',       label: 'วันครบกำหนด (ว่าง = คำนวณจากเครดิตของเจ้าหนี้)', required: false, example: '2026-01-14' },
    { key: 'currency_code',  label: 'สกุลเงิน (ว่าง = สกุลเงินหลัก)',                      required: false, example: 'THB' },
    { key: 'exchange_rate',  label: 'อัตราแลกเปลี่ยน (สกุลเงินหลัก = 1 / สกุลเงินต่างประเทศ บังคับ)',                 required: false, example: '1' },
    { key: 'amount',         label: 'ยอดคงเหลือ',                                 required: true,  example: '50000' },
    { key: 'description',    label: 'คำอธิบาย/หมายเหตุ',                          required: false, example: 'ยอดยกมาจากระบบเดิม' },
    // เลขที่/วันที่ใบกำกับภาษีของผู้ขาย + เลขที่อ้างอิง — ใบแจ้งโอนเงินแสดงเลขที่ใบกำกับของผู้ขาย (2027-01-02)
    { key: 'tax_invoice_no', label: 'เลขที่ใบกำกับภาษีของผู้ขาย (ว่าง = ใช้เลขที่เอกสาร)', required: false, example: '', optional: true },
    { key: 'tax_invoice_date', label: 'วันที่ใบกำกับภาษีของผู้ขาย (YYYY-MM-DD, ว่าง = วันที่เอกสาร)', required: false, example: '', optional: true },
    { key: 'ref_no',         label: 'เลขที่อ้างอิง', required: false, example: '', optional: true },
    { key: 'branch_code',    label: 'รหัสสาขา (ว่าง = ไม่ระบุ)',                   required: false, example: '', optional: true },
  ],
};

// GET /ap_vendor_balance/import/template
// เทมเพลตจริง = คอลัมน์คงที่ + คอลัมน์มิติตามประเภทมิติที่เปิดใช้
const sheetDef = async (db) => ({ ...TEMPLATE_SHEET, columns: [...TEMPLATE_SHEET.columns, ...await templateDimColumns(db)] });

const getTemplate = async (req, res) => {
  try {
    const docTypesR = await req.dbPool.query(
      `SELECT doc_code, doc_name_thai, doc_name_eng, sys_doc_type FROM sa_module_document
       WHERE sys_module = '21' AND sys_doc_type = ANY($1) AND is_active = true AND is_doc_type = true
       ORDER BY doc_code`,
      [AP_BILL_DOC_TYPES]
    );
    // รหัสอ้างอิงที่ใช้ได้ (แผงซ้ายของหน้าจอนำเข้า)
    const [brR, curR] = await Promise.all([
      req.dbPool.query(`SELECT branch_code AS code, branch_name_thai AS name_th, branch_name_eng AS name_en FROM cd_branch WHERE is_active = true ORDER BY branch_code`),
      req.dbPool.query(`SELECT currency_code AS code, currency_name_th AS name_th, currency_name_en AS name_en FROM cd_currency WHERE is_active = true ORDER BY currency_code`),
    ]);
    res.json({ sheet: withEnSheet('ap_vendor_balance', await sheetDef(req.dbPool)), docTypes: docTypesR.rows, branches: brR.rows, currencies: curR.rows });
  } catch (err) {
    console.error('getTemplate error:', err);
    res.status(500).json({ message: 'เกิดข้อผิดพลาด: ' + err.message });
  }
};

// GET /ap_vendor_balance/import/template/download
const downloadTemplate = async (req, res) => {
  const def = withEnSheet('ap_vendor_balance', await sheetDef(req.dbPool));
  const en = isEnglishReq(req);
  const headers = def.columns.map(c => c.key);
  const labels  = labelRow(def.columns, en);
  const ws = XLSX.utils.aoa_to_sheet([headers, labels]);
  ws['!cols'] = colWidths(def.columns, en);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, TEMPLATE_SHEET.name);
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  res.setHeader('Content-Disposition', 'attachment; filename="ap_vendor_balance_template.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
class ImportTemplateError extends Error {}

const trunc = (val, max) => (val && val.length > max ? val.substring(0, max) : val) || null;

const buildCodeMap = (rows, codeField) => {
  const map = {};
  for (const row of rows) map[String(row[codeField]).toUpperCase()] = row;
  return map;
};

const readSheet = (workbook) => {
  let sheet = workbook.Sheets[TEMPLATE_SHEET.name];
  if (!sheet) sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) return { present: false, colIdx: {}, rows: [] };

  const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (aoa.length === 0) return { present: false, colIdx: {}, rows: [] };

  const headers = aoa[0].map(h => String(h || '').trim());
  // คอลัมน์ optional = เพิ่มเข้าเทมเพลตทีหลัง — ไฟล์เทมเพลตรุ่นเก่าที่ไม่มีคอลัมน์นี้ยังนำเข้าได้ (ถือว่าว่าง)
  const expectedKeys = TEMPLATE_SHEET.columns.filter(c => !c.optional).map(c => c.key);
  const missing = expectedKeys.filter(k => !headers.includes(k));
  if (missing.length > 0) {
    throw new ImportTemplateError(`Sheet "${TEMPLATE_SHEET.name}" ไม่ตรงตามเทมเพลต ขาดคอลัมน์: ${missing.join(', ')}`);
  }
  const colIdx = {};
  headers.forEach((h, i) => { colIdx[h] = i; });
  return { present: true, colIdx, rows: aoa.slice(1) };
};

// Excel date cell -> 'YYYY-MM-DD' (handles SheetJS's off-by-seconds dates and serial numbers)
const { excelDate: parseDateCell } = require('../../utils/dateUtil');

const addMonthsDays = (dateStr, months, days) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, (m - 1) + (months || 0), d + (days || 0));
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
};

// ---------------------------------------------------------------------------
// POST /ap_vendor_balance/import/validate
// ---------------------------------------------------------------------------
const validateFile = [
  upload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ message: 'ไม่พบไฟล์' });

    let workbook;
    try {
      workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    } catch (err) {
      return res.status(500).json({ message: 'ไม่สามารถอ่านไฟล์ได้: ' + err.message });
    }

    try {
      const sheet = readSheet(workbook);
      if (!sheet.present || sheet.rows.length === 0) {
        return res.status(400).json({
          message: `ไม่พบข้อมูลใน sheet "${TEMPLATE_SHEET.name}" (ต้องมีแถว header และข้อมูลอย่างน้อย 1 แถว)`,
        });
      }

      const [vendorsR, groupsR, currenciesR, docTypesR, periodR, branchesR] = await Promise.all([
        req.dbPool.query(
          `SELECT id, vendor_code, vendor_name_th, vendor_name_en, ap_account_id, vendor_group_id, credit_term_months, credit_term_days
           FROM ap_vendor WHERE is_active = true`
        ),
        req.dbPool.query(`SELECT id, ap_account_id FROM ap_vendor_group`),
        req.dbPool.query(`SELECT id, currency_code FROM cd_currency WHERE is_active = true`),
        req.dbPool.query(
          `SELECT d.id, d.doc_code, d.sys_doc_type, s.ap_account_id AS setup_ap_account_id
             FROM sa_module_document d LEFT JOIN ap_gl_account_setup s ON s.doc_code = d.doc_code
            WHERE d.sys_module = '21' AND d.sys_doc_type = ANY($1) AND d.is_active = true AND d.is_doc_type = true`,
          [AP_BILL_DOC_TYPES]
        ),
        req.dbPool.query(
          `SELECT id FROM gl_posting_period
           WHERE CURRENT_DATE BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' LIMIT 1`
        ),
        req.dbPool.query(`SELECT id, branch_code FROM cd_branch WHERE is_active = true`),
      ]);

      if (periodR.rows.length === 0) {
        return res.status(400).json({ message: 'ไม่พบงวดบัญชีที่เปิดใช้งานสำหรับวันที่ปัจจุบัน กรุณาเปิดงวดบัญชีก่อนทำการนำเข้า' });
      }

      const vendorMap   = buildCodeMap(vendorsR.rows, 'vendor_code');
      const groupMap    = {};
      for (const g of groupsR.rows) groupMap[g.id] = g;
      const currencyMap = buildCodeMap(currenciesR.rows, 'currency_code');
      const docTypeMap  = buildCodeMap(docTypesR.rows, 'doc_code');
      const branchMap   = buildCodeMap(branchesR.rows, 'branch_code');

      const dimLookup = await loadDimLookup(req.dbPool);
      const errors = [];
      const validatedRows = [];

      for (let i = 0; i < sheet.rows.length; i++) {
        const row = sheet.rows[i];
        const rowNum = i + 2;
        const get    = (key) => { const v = row[sheet.colIdx[key]]; return v === undefined || v === null ? '' : v; };
        const getStr = (key) => String(get(key) ?? '').trim();

        const vendorCode = getStr('vendor_code');
        const docCode    = getStr('doc_code');
        const docNo      = getStr('doc_no');
        if (!vendorCode && !docCode && !docNo) continue;

        const rowErrors = [];

        let vendor = null;
        if (!vendorCode) {
          rowErrors.push({ column: 'vendor_code', message: 'จำเป็นต้องระบุรหัสเจ้าหนี้' });
        } else {
          vendor = vendorMap[vendorCode.toUpperCase()] || null;
          if (!vendor) rowErrors.push({ column: 'vendor_code', message: `ไม่พบรหัสเจ้าหนี้ "${vendorCode}"` });
        }

        let docType = null;
        if (!docCode) {
          rowErrors.push({ column: 'doc_code', message: 'จำเป็นต้องระบุรหัสประเภทเอกสาร' });
        } else {
          docType = docTypeMap[docCode.toUpperCase()] || null;
          if (!docType) rowErrors.push({ column: 'doc_code', message: `ไม่พบประเภทเอกสาร "${docCode}" หรือไม่ใช่ประเภทที่ใช้ตั้งยอดเจ้าหนี้ได้ (ต้องเป็น Purchase Invoice / Debit Note)` });
        }

        if (!docNo) {
          rowErrors.push({ column: 'doc_no', message: 'จำเป็นต้องระบุเลขที่เอกสาร' });
        } else if (docNo.length > 30) {
          rowErrors.push({ column: 'doc_no', message: 'เลขที่เอกสารต้องไม่เกิน 30 ตัวอักษร' });
        }

        const docDateStr = getStr('doc_date');
        const docDate    = parseDateCell(get('doc_date'));
        if (!docDateStr) {
          rowErrors.push({ column: 'doc_date', message: 'จำเป็นต้องระบุวันที่เอกสาร' });
        } else if (!docDate) {
          rowErrors.push({ column: 'doc_date', message: `วันที่เอกสาร "${docDateStr}" ไม่ถูกต้อง (รูปแบบ YYYY-MM-DD)` });
        }

        const dueDateStr = getStr('due_date');
        let dueDate = null;
        if (!dueDateStr) {
          if (docDate && vendor) {
            dueDate = addMonthsDays(docDate, vendor.credit_term_months ?? 0, vendor.credit_term_days ?? 30);
          }
        } else {
          dueDate = parseDateCell(get('due_date'));
          if (!dueDate) rowErrors.push({ column: 'due_date', message: `วันครบกำหนด "${dueDateStr}" ไม่ถูกต้อง (รูปแบบ YYYY-MM-DD)` });
        }

        const currencyCodeRaw = getStr('currency_code').toUpperCase();
        const currencyCode    = currencyCodeRaw || await getBaseCurrencyCode(req.dbPool);
        let currencyId = null;
        const resolvedCurrency = currencyMap[currencyCode];
        if (resolvedCurrency) {
          currencyId = resolvedCurrency.id;
        } else if (currencyCodeRaw) {
          rowErrors.push({ column: 'currency_code', message: `ไม่พบสกุลเงิน "${currencyCodeRaw}"` });
        }

        let exchangeRate = 1;
        const exRateStr = getStr('exchange_rate');
        if (exRateStr) {
          exchangeRate = parseFloat(exRateStr.replace(/,/g, ''));
          if (isNaN(exchangeRate) || exchangeRate <= 0) {
            rowErrors.push({ column: 'exchange_rate', message: 'อัตราแลกเปลี่ยนต้องเป็นตัวเลขมากกว่า 0' });
            exchangeRate = 1;
          }
        }
        // สกุลเงินหลัก = อัตรา 1 เสมอ / สกุลเงินต่างประเทศต้องระบุอัตรา (เดิมว่าง = 1 ยอดบาทเท่ายอดต่างประเทศ — 2027-01-02)
        {
          const baseCode = String(await getBaseCurrencyCode(req.dbPool)).toUpperCase();
          if (String(currencyCode).toUpperCase() === baseCode) {
            if (exRateStr && Math.abs(exchangeRate - 1) > 0.0000001) rowErrors.push({ column: 'exchange_rate', message: `สกุลเงินหลัก (${baseCode}) อัตราแลกเปลี่ยนต้องเป็น 1` });
            exchangeRate = 1;
          } else if (!exRateStr) {
            rowErrors.push({ column: 'exchange_rate', message: `สกุลเงิน ${currencyCode} ต้องระบุอัตราแลกเปลี่ยน` });
          }
        }

        let amount = 0;
        const amountStr = getStr('amount');
        if (!amountStr) {
          rowErrors.push({ column: 'amount', message: 'จำเป็นต้องระบุยอดคงเหลือ' });
        } else {
          amount = parseFloat(amountStr.replace(/,/g, ''));
          if (isNaN(amount) || amount <= 0) {
            rowErrors.push({ column: 'amount', message: 'ยอดคงเหลือต้องเป็นตัวเลขมากกว่า 0' });
          }
        }

        // ap_account_id — เจ้าหนี้ > กลุ่มเจ้าหนี้ > ประเภทเอกสาร (ลำดับเดียวกับ utils/apAccount.js)
        let apAccountId = null;
        if (vendor) {
          apAccountId = vendor.ap_account_id || (groupMap[vendor.vendor_group_id]?.ap_account_id)
              || docType?.setup_ap_account_id || null;
          if (!apAccountId) {
            rowErrors.push({ column: 'vendor_code', message: `ไม่พบบัญชีเจ้าหนี้ (ap_account) สำหรับเจ้าหนี้ "${vendorCode}" — กรุณาตั้งค่าที่หน้าข้อมูลเจ้าหนี้ กลุ่มเจ้าหนี้ หรือการตั้งค่ารหัสบัญชีของประเภทเอกสาร` });
          }
        }

        const description = trunc(getStr('description'), 500);
        const taxInvNo = trunc(getStr('tax_invoice_no'), 50);
        const taxInvDateStr = getStr('tax_invoice_date');
        const taxInvDate = taxInvDateStr ? parseDateCell(get('tax_invoice_date')) : null;
        if (taxInvDateStr && !taxInvDate) rowErrors.push({ column: 'tax_invoice_date', message: `วันที่ใบกำกับภาษี "${taxInvDateStr}" ไม่ถูกต้อง (รูปแบบ YYYY-MM-DD)` });
        const refNo = trunc(getStr('ref_no'), 100);
        const { dims, label: dimLabel } = parseRowDims(getStr, dimLookup, rowErrors);

        // สาขา (ว่าง = ไม่ระบุ)
        const branchCode = getStr('branch_code').toUpperCase();
        let branchId = null;
        if (branchCode) {
          branchId = branchMap[branchCode]?.id || null;
          if (!branchId) rowErrors.push({ column: 'branch_code', message: `ไม่พบรหัสสาขา "${branchCode}"` });
        }

        if (rowErrors.length > 0) {
          errors.push({ row: rowNum, vendorCode: vendorCode || '-', errors: rowErrors });
          continue;
        }

        validatedRows.push({
          __rowNum: rowNum,
          vendor_id:      vendor.id,
          vendor_code:    vendor.vendor_code,
          vendor_name_th: vendor.vendor_name_th,
          vendor_name_en: vendor.vendor_name_en,
          doc_id:         docType.id,
          doc_code:       docCode.toUpperCase(),
          doc_no:         docNo,
          doc_date:       docDate,
          due_date:       dueDate,
          currency_code:  currencyCode,
          currency_id:    currencyId,
          exchange_rate:  exchangeRate,
          amount,
          ap_account_id:  apAccountId,
          description,
          tax_invoice_no: taxInvNo || docNo,
          tax_invoice_date: taxInvDate || docDate,
          ref_no:         refNo || null,
          credit_term_months: vendor.credit_term_months ?? null,
          credit_term_days: vendor.credit_term_days ?? null,
          ...dims,
          dim_label:      dimLabel,
          branch_id:      branchId,
          branch_code:    branchCode || null,
        });
      }

      // ── เลขที่ซ้ำกันเองในไฟล์ (ผู้ขายเดียวกัน) — เดิมไม่ตรวจ แถวหลังถูกข้ามเงียบๆ ตอนนำเข้า ──
      {
        const firstRow = new Map();
        const keep = [];
        for (const r of validatedRows) {
          // เลขที่ต้องไม่ซ้ำทั้งประเภทเอกสาร (UNIQUE doc_id + doc_no) ไม่ใช่แค่ผู้ขายเดียวกัน — 2027-01-02
          const key = `${r.doc_id}|${String(r.doc_no).toUpperCase()}`;
          if (firstRow.has(key)) {
            errors.push({ row: r.__rowNum, vendorCode: r.vendor_code,
              errors: [{ column: 'doc_no', message: `เลขที่เอกสาร "${r.doc_no}" ซ้ำกับแถว ${firstRow.get(key)} ในไฟล์` }] });
          } else {
            firstRow.set(key, r.__rowNum);
            keep.push(r);
          }
        }
        validatedRows.length = 0;
        validatedRows.push(...keep);
      }

      // ── เลขที่มีในระบบแล้ว: ข้าม (แท็บ "มีอยู่แล้ว") ไม่ใช่ข้อผิดพลาด — นำเข้าหลายรอบได้ ──
      const existing = [];
      if (validatedRows.length > 0) {
        const docIds = [...new Set(validatedRows.map(r => r.doc_id))];
        const existingR = await req.dbPool.query(
          `SELECT t.doc_id, t.doc_no, t.vendor_id, t.status, t.vendor_code FROM ap_transaction t WHERE t.doc_id = ANY($1::int[])`, [docIds]);
        const byDocNo = new Map(existingR.rows.map(r => [`${r.doc_id}|${String(r.doc_no).toUpperCase()}`, r]));
        const existingSet = new Set(existingR.rows.filter(r => r.status !== 'Void').map(r => `${r.vendor_id}|${r.doc_no}`));

        const stillValid = [];
        for (const r of validatedRows) {
          const key = `${r.vendor_id}|${r.doc_no}`;
          const same = byDocNo.get(`${r.doc_id}|${String(r.doc_no).toUpperCase()}`);
          if (same && (Number(same.vendor_id) !== Number(r.vendor_id) || same.status === 'Void')) {
            errors.push({ row: r.__rowNum, vendorCode: r.vendor_code, errors: [{ column: 'doc_no',
              message: same.status === 'Void'
                ? `เลขที่เอกสาร "${r.doc_no}" เคยใช้กับเอกสารที่ยกเลิกแล้ว — ประเภทเอกสารนี้ใช้เลขที่ซ้ำไม่ได้ (เติมคำนำหน้าเพื่อแยก)`
                : `เลขที่เอกสาร "${r.doc_no}" เป็นของผู้ขาย ${same.vendor_code || same.vendor_id} แล้ว — เลขที่ต้องไม่ซ้ำทั้งประเภทเอกสาร (เติมรหัสผู้ขายนำหน้าเพื่อแยก)` }] });
            continue;
          }
          if (existingSet.has(key)) {
            existing.push({ row: r.__rowNum, vendor_code: r.vendor_code, vendor_name_th: r.vendor_name_th,
              vendor_name_en: r.vendor_name_en, doc_code: r.doc_code, doc_no: r.doc_no, doc_date: r.doc_date,
              currency_code: r.currency_code, amount: r.amount });
          } else {
            delete r.__rowNum;
            stillValid.push(r);
          }
        }
        validatedRows.length = 0;
        validatedRows.push(...stillValid);
      }

      errors.sort((a, b) => a.row - b.row);

      // ── กระทบยอดกับ GL ต่อบัญชีเจ้าหนี้ (คำเตือน): ทะเบียนเจ้าหนี้ปัจจุบัน + จากไฟล์ เทียบยอดเครดิต GL ในปีบัญชีของวันนี้ ──
      const reconcile = await reconcileWithGl(req.dbPool, validatedRows);

      res.json({
        totalRows: validatedRows.length + errors.length + existing.length,
        validRows: validatedRows.length,
        errorRows: errors.length,
        errors,
        existing,
        reconcile,
        data: validatedRows,
      });
    } catch (err) {
      if (err instanceof ImportTemplateError) {
        return res.status(400).json({ message: err.message });
      }
      console.error('Import validate error:', err);
      res.status(500).json({ message: 'เกิดข้อผิดพลาด: ' + err.message });
    }
  },
];

// ---------------------------------------------------------------------------
// ยอดต่อบัญชีเจ้าหนี้: ในทะเบียนแล้ว (ยอดค้างตั้งหนี้/เพิ่มหนี้ − ใบลดหนี้ที่ยังไม่ตัด) + จากไฟล์ เทียบยอดเครดิตสุทธิ GL ในปีบัญชีของวันนี้
const reconcileWithGl = async (db, rows) => {
  const fileMap = new Map();
  for (const r of rows) {
    if (!r.ap_account_id) continue;
    const lc = Math.round((Number(r.amount) || 0) * (Number(r.exchange_rate) || 1) * 100) / 100;
    fileMap.set(r.ap_account_id, (fileMap.get(r.ap_account_id) || 0) + lc);
  }
  try {
    const subR = await db.query(`
      SELECT t.ap_account_id,
             SUM(CASE WHEN d.sys_doc_type IN ('30', '35') THEN -t.balance_amount_lc ELSE t.balance_amount_lc END) AS amt
        FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
       WHERE t.status IN ('Posted', 'Paid') AND t.ap_account_id IS NOT NULL
         AND d.sys_doc_type IN ('10', '50', '55', '30', '35')
       GROUP BY t.ap_account_id`);
    const subMap = new Map(subR.rows.map(x => [x.ap_account_id, Number(x.amt) || 0]));
    const ids = [...new Set([...fileMap.keys(), ...subMap.keys()])];
    if (ids.length === 0) return [];
    const [glR, accR] = await Promise.all([
      db.query(`
        SELECT d.account_id, SUM(d.credit_lc - d.debit_lc) AS amt
          FROM gl_entry_detail d
          JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
          JOIN gl_posting_period p ON p.id = h.period_id
         WHERE d.account_id = ANY($1::int[])
           AND p.fiscal_year_id = (SELECT fiscal_year_id FROM gl_posting_period
                                    WHERE CURRENT_DATE BETWEEN period_start_date AND period_end_date ORDER BY id LIMIT 1)
         GROUP BY d.account_id`, [ids]),
      db.query(`SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [ids]),
    ]);
    const glMap = new Map(glR.rows.map(x => [x.account_id, Number(x.amt) || 0]));
    return ids.map(id => {
      const a = accR.rows.find(x => x.id === id) || {};
      const existingLc = subMap.get(id) || 0, fileLc = fileMap.get(id) || 0, glLc = glMap.get(id) || 0;
      return { account_id: id, account_code: a.account_code || '', account_name_thai: a.account_name_thai || '', account_name_eng: a.account_name_eng || '',
               existing_lc: existingLc, file_lc: fileLc, after_lc: existingLc + fileLc, gl_lc: glLc, diff: existingLc + fileLc - glLc };
    }).sort((x, y) => x.account_code.localeCompare(y.account_code));
  } catch (err) {
    console.error('reconcileWithGl:', err.message);
    return [];
  }
};

// POST /ap_vendor_balance/import/confirm
// ---------------------------------------------------------------------------
const confirmImport = async (req, res) => {
  const { rows } = req.body;
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ message: 'ไม่มีข้อมูลนำเข้า' });
  }
  const userName = req.headers.username;
  const client   = await req.dbPool.connect();
  let imported = 0, skipped = 0;
  const importErrors = [];
  try {
    await client.query('BEGIN');

    const periodR = await client.query(
      `SELECT id FROM gl_posting_period
       WHERE CURRENT_DATE BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' LIMIT 1`
    );
    if (periodR.rows.length === 0) {
      throw new Error('ไม่พบงวดบัญชีที่เปิดใช้งานสำหรับวันที่ปัจจุบัน');
    }
    const periodId = periodR.rows[0].id;

    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      const savepointName = `sp_row_${idx}`;
      await client.query(`SAVEPOINT ${savepointName}`);
      try {
        const existingR = await client.query(
          `SELECT id, vendor_id, status FROM ap_transaction WHERE doc_id = $1 AND doc_no = $2 LIMIT 1`,
          [r.doc_id, r.doc_no]
        );
        if (existingR.rows.length > 0 && (Number(existingR.rows[0].vendor_id) !== Number(r.vendor_id) || existingR.rows[0].status === 'Void')) {
          throw new Error(`เลขที่เอกสาร "${r.doc_no}" ใช้ไปแล้วในประเภทเอกสารนี้ (ผู้ขายอื่น หรือเอกสารที่ยกเลิก)`);
        }
        if (existingR.rows.length > 0) {
          skipped++;
          await client.query(`RELEASE SAVEPOINT ${savepointName}`);
          continue;
        }

        const amount     = Number(r.amount) || 0;
        const exRate     = Number(r.exchange_rate) || 1;
        const amountLc   = Math.round(amount * exRate * 100) / 100;

        const ins = await client.query(
          `INSERT INTO ap_transaction
             (doc_id, doc_no, doc_date, due_date, period_id,
              vendor_id, vendor_code, vendor_name_th,
              ap_account_id, currency_id, currency_code, exchange_rate,
              subtotal_fc, discount_amount_fc, before_vat_fc, vat_amount_fc, total_amount_fc,
              subtotal_lc, discount_amount_lc, before_vat_lc, vat_amount_lc, total_amount_lc,
              paid_amount_lc, balance_amount_lc,
              description, status, created_by, updated_by,
              dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, branch_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
                   $13,0,$13,0,$13,
                   $14,0,$14,0,$14,
                   0,$14,
                   $15,'Posted',$16,$16,
                   $17,$18,$19,$20,$21,$22) RETURNING id`,
          [
            r.doc_id, trunc(r.doc_no, 30), r.doc_date, r.due_date || null, periodId,
            r.vendor_id, trunc(r.vendor_code, 20), trunc(r.vendor_name_th, 200),
            r.ap_account_id || null, r.currency_id || null, trunc(r.currency_code, 10) || await getBaseCurrencyCode(client), exRate,
            amount,
            amountLc,
            trunc(r.description, 500),
            userName,
            r.dim1_id || null, r.dim2_id || null, r.dim3_id || null, r.dim4_id || null, r.dim5_id || null,
            parseInt(r.branch_id, 10) || null,
          ]
        );
        // เลขที่/วันที่ใบกำกับของผู้ขาย + อ้างอิง + ระยะเครดิต (เหมือนใบตั้งหนี้ปกติ — 2027-01-02)
        await client.query(`
          UPDATE ap_transaction SET tax_invoice_no = $1, tax_invoice_date = $2, ref_no = $3, credit_term_months = $4, credit_term_days = $5
           WHERE id = $6`,
          [trunc(r.tax_invoice_no, 50) || trunc(r.doc_no, 30), r.tax_invoice_date || r.doc_date, trunc(r.ref_no, 100) || null,
           r.credit_term_months ?? null, r.credit_term_days ?? null, ins.rows[0].id]);

        await client.query(`RELEASE SAVEPOINT ${savepointName}`);
        imported++;
      } catch (rowErr) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
        await client.query(`RELEASE SAVEPOINT ${savepointName}`);
        importErrors.push({ vendor_code: r.vendor_code, doc_no: r.doc_no, message: rowErr.message });
      }
    }
    await client.query('COMMIT');
    res.json({ imported, skipped, errors: importErrors });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Import confirm error:', err);
    res.status(500).json({ message: 'เกิดข้อผิดพลาด: ' + err.message });
  } finally {
    client.release();
  }
};

module.exports = { getTemplate, downloadTemplate, validateFile, confirmImport };
