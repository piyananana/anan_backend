// controllers/ar/arCustomerBalanceImportController.js
const XLSX = require('xlsx');
const { withEnSheet, withEnSheets, isEnglishReq, labelRow, colWidths } = require('../../utils/importLabels');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const multer = require('multer');
const { templateDimColumns, loadDimLookup, parseRowDims } = require('../../utils/importDims');
const { ensureSalespersonTable, saveDocSalespersons } = require('../../utils/docSalesperson');

const upload = multer({ storage: multer.memoryStorage() });

// ประเภทที่ตั้งยอดยกมาได้: เพิ่มยอดค้าง 10/30/35 + ยอดฝั่งเครดิตของลูกค้า (user 2027-01-02) — ใบลดหนี้คงค้าง 50 (หักในใบรับชำระ)
// และเงินมัดจำคงค้าง 60 (หักในใบแจ้งหนี้/ใบรับชำระ; บัญชีมัดจำของประเภทเอกสาร ไม่ใช้บัญชีลูกหนี้)
const DR_DOC_TYPES = ['10', '30', '35', '50', '60'];
const CREDIT_TYPES = ['50', '60'];

// ---------------------------------------------------------------------------
// Template definition — 1 sheet, 1 row = 1 เอกสารค้างชำระ (sub-ledger only)
// ---------------------------------------------------------------------------
const TEMPLATE_SHEET = {
  key: 'balance',
  name: 'ยอดลูกหนี้คงเหลือ',
  columns: [
    { key: 'customer_code', label: 'รหัสลูกหนี้', required: true, example: 'C0001' },
    { key: 'doc_code', label: 'รหัสประเภทเอกสารที่ใช้ตั้งยอด (ดูรายการที่ใช้ได้ด้านล่าง)', required: true, example: 'INV' },
    { key: 'doc_no', label: 'เลขที่เอกสาร (ไม่เกิน 30 ตัวอักษร)', required: true, example: 'INV-2025-001234' },
    { key: 'doc_date', label: 'วันที่เอกสาร (YYYY-MM-DD)', required: true, example: '2025-12-15' },
    { key: 'due_date', label: 'วันครบกำหนด (ว่าง = คำนวณจากเครดิตของลูกหนี้)', required: false, example: '2026-01-14' },
    { key: 'currency_code', label: 'สกุลเงิน (ว่าง = สกุลเงินหลัก)', required: false, example: 'THB' },
    { key: 'exchange_rate', label: 'อัตราแลกเปลี่ยน (สกุลเงินหลัก = 1 / สกุลเงินต่างประเทศ บังคับ)', required: false, example: '1' },
    { key: 'amount', label: 'ยอดคงเหลือ (ใบลดหนี้/มัดจำ ใส่เป็นบวก)', required: true, example: '50000' },
    { key: 'vat_amount', label: 'ภาษีมูลค่าเพิ่มที่รวมอยู่ในยอดคงเหลือ (ว่าง = ไม่ทราบ; มัดจำที่ออกใบกำกับแล้วควรระบุ)', required: false, example: '', optional: true },
    { key: 'description', label: 'คำอธิบาย/หมายเหตุ', required: false, example: 'ยอดยกมาจากระบบเดิม' },
    { key: 'billing_date', label: 'วันวางบิล (YYYY-MM-DD, ว่าง = ยังไม่วางบิล)', required: false, example: '', optional: true },
    { key: 'expected_payment_date', label: 'วันคาดว่าจะได้รับชำระ (YYYY-MM-DD)', required: false, example: '', optional: true },
    { key: 'branch_code', label: 'รหัสสาขา (ว่าง = ไม่ระบุ)', required: false, example: '', optional: true },
    { key: 'salesperson_code', label: 'รหัสพนักงานขาย (หลายคนคั่นด้วย , คนแรก = คนหลัก, ว่าง = ไม่ระบุ)', required: false, example: 'SP001', optional: true },
  ],
};

// GET /ar_customer_balance/import/template
// เทมเพลตจริง = คอลัมน์คงที่ + คอลัมน์มิติตามประเภทมิติที่เปิดใช้
const sheetDef = async (db) => ({ ...TEMPLATE_SHEET, columns: [...TEMPLATE_SHEET.columns, ...await templateDimColumns(db)] });

const getTemplate = async (req, res) => {
  try {
    const docTypesR = await req.dbPool.query(
      `SELECT doc_code, doc_name_thai, doc_name_eng, sys_doc_type FROM sa_module_document
       WHERE sys_module = '11' AND sys_doc_type = ANY($1) AND is_active = true AND is_doc_type = true
       ORDER BY doc_code`,
      [DR_DOC_TYPES]
    );
    // รหัสอ้างอิงที่ใช้ได้ (แผงซ้ายของหน้าจอนำเข้า)
    const [brR, curR, spR] = await Promise.all([
      req.dbPool.query(`SELECT branch_code AS code, branch_name_thai AS name_th, branch_name_eng AS name_en FROM cd_branch WHERE is_active = true ORDER BY branch_code`),
      req.dbPool.query(`SELECT currency_code AS code, currency_name_th AS name_th, currency_name_en AS name_en FROM cd_currency WHERE is_active = true ORDER BY currency_code`),
      req.dbPool.query(`SELECT salesperson_code AS code, salesperson_name_thai AS name_th, salesperson_name_eng AS name_en FROM cd_salesperson WHERE is_active = true ORDER BY salesperson_code`),
    ]);
    res.json({ sheet: withEnSheet('ar_customer_balance', await sheetDef(req.dbPool)), docTypes: docTypesR.rows,
               branches: brR.rows, currencies: curR.rows, salespersons: spR.rows });
  } catch (err) {
    console.error('getTemplate error:', err);
    res.status(500).json({ message: 'เกิดข้อผิดพลาด: ' + err.message });
  }
};

// GET /ar_customer_balance/import/template/download — ส่งไฟล์ xlsx เทมเพลต
const downloadTemplate = async (req, res) => {
  const def = withEnSheet('ar_customer_balance', await sheetDef(req.dbPool));
  const en = isEnglishReq(req);
  const headers = def.columns.map(c => c.key);
  const labels = labelRow(def.columns, en);
  const ws = XLSX.utils.aoa_to_sheet([headers, labels]);
  ws['!cols'] = colWidths(def.columns, en);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, TEMPLATE_SHEET.name);
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  res.setHeader('Content-Disposition', 'attachment; filename="ar_customer_balance_template.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
class ImportTemplateError extends Error {}

const trunc = (val, max) => (val && val.length > max ? val.substring(0, max) : val) || null;

const YES_VALUES = ['y', 'yes', 'true', '1', 'ใช่'];
const parseBool = (val) => YES_VALUES.includes(String(val ?? '').trim().toLowerCase());

// อ่าน sheet เดียวตามชื่อใน TEMPLATE_SHEET แล้วตรวจ header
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

// แปลงเซลล์วันที่ -> 'YYYY-MM-DD' หรือ null ถ้าว่าง/อ่านไม่ได้
// Excel date cell -> 'YYYY-MM-DD' (handles SheetJS's off-by-seconds dates and serial numbers)
const { excelDate: parseDateCell } = require('../../utils/dateUtil');

// บวกเดือน/วันเข้ากับวันที่ 'YYYY-MM-DD' -> 'YYYY-MM-DD'
const addMonthsDays = (dateStr, months, days) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, (m - 1) + (months || 0), d + (days || 0));
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
};

const buildCodeMap = (rows, codeField) => {
  const map = {};
  for (const row of rows) map[String(row[codeField]).toUpperCase()] = row;
  return map;
};

// ---------------------------------------------------------------------------
// POST /ar_customer_balance/import/validate (multipart file)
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

      // ── Pre-fetch lookup tables ────────────────────────────────────────
      const [customersR, groupsR, currenciesR, docTypesR, periodR, branchesR, salespersonsR] = await Promise.all([
        req.dbPool.query(`SELECT id, customer_code, customer_name_th, customer_name_en, ar_account_id, customer_group_id, credit_term_months, credit_term_days FROM ar_customer WHERE is_active = true`),
        req.dbPool.query(`SELECT id, gl_account_id FROM ar_customer_group`),
        req.dbPool.query(`SELECT id, currency_code FROM cd_currency WHERE is_active = true`),
        req.dbPool.query(`SELECT d.id, d.doc_code, d.sys_doc_type, s.ar_account_id AS setup_ar_account_id
                          FROM sa_module_document d LEFT JOIN ar_gl_account_setup s ON s.doc_code = d.doc_code
                         WHERE d.sys_module = '11' AND d.sys_doc_type = ANY($1) AND d.is_active = true AND d.is_doc_type = true`, [DR_DOC_TYPES]),
        req.dbPool.query(`SELECT id FROM gl_posting_period WHERE CURRENT_DATE BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' LIMIT 1`),
        req.dbPool.query(`SELECT id, branch_code FROM cd_branch WHERE is_active = true`),
        req.dbPool.query(`SELECT id, salesperson_code FROM cd_salesperson WHERE is_active = true`),
      ]);

      if (periodR.rows.length === 0) {
        return res.status(400).json({ message: 'ไม่พบงวดบัญชีที่เปิดใช้งานสำหรับวันที่ปัจจุบัน กรุณาเปิดงวดบัญชีก่อนทำการนำเข้า' });
      }

      const customerMap = buildCodeMap(customersR.rows, 'customer_code');
      const groupMap = {};
      for (const g of groupsR.rows) groupMap[g.id] = g;
      const currencyMap = buildCodeMap(currenciesR.rows, 'currency_code');
      const docTypeMap = buildCodeMap(docTypesR.rows, 'doc_code');
      const branchMap = buildCodeMap(branchesR.rows, 'branch_code');
      const salespersonMap = buildCodeMap(salespersonsR.rows, 'salesperson_code');
      // พนักงานขายของลูกค้า (ค่าตั้งต้นเมื่อไฟล์ไม่ระบุ) — customer_id → [{ salesperson_id, salesperson_code, is_primary }]
      const spByCustomer = new Map();
      for (const r of (await req.dbPool.query(`
          SELECT cs.customer_id, cs.salesperson_id, s.salesperson_code, COALESCE(cs.is_primary, FALSE) AS is_primary
            FROM ar_customer_salesperson cs JOIN cd_salesperson s ON s.id = cs.salesperson_id
           ORDER BY cs.customer_id, cs.is_primary DESC NULLS LAST, cs.id`).catch(() => ({ rows: [] }))).rows) {
        if (!spByCustomer.has(r.customer_id)) spByCustomer.set(r.customer_id, []);
        const list = spByCustomer.get(r.customer_id);
        list.push({ salesperson_id: r.salesperson_id, salesperson_code: r.salesperson_code, is_primary: list.length === 0 });
      }

      const dimLookup = await loadDimLookup(req.dbPool);
      const errors = [];
      const validatedRows = [];

      for (let i = 0; i < sheet.rows.length; i++) {
        const row = sheet.rows[i];
        const rowNum = i + 2;
        const get = (key) => {
          const v = row[sheet.colIdx[key]];
          return v === undefined || v === null ? '' : v;
        };
        const getStr = (key) => String(get(key) ?? '').trim();

        const customerCode = getStr('customer_code');
        const docCode = getStr('doc_code');
        const docNo = getStr('doc_no');
        if (!customerCode && !docCode && !docNo) continue; // skip blank row

        const rowErrors = [];

        // customer_code
        let customer = null;
        if (!customerCode) {
          rowErrors.push({ column: 'customer_code', message: 'จำเป็นต้องระบุรหัสลูกหนี้' });
        } else {
          customer = customerMap[customerCode.toUpperCase()] || null;
          if (!customer) rowErrors.push({ column: 'customer_code', message: `ไม่พบรหัสลูกหนี้ "${customerCode}"` });
        }

        // doc_code
        let docType = null;
        if (!docCode) {
          rowErrors.push({ column: 'doc_code', message: 'จำเป็นต้องระบุรหัสประเภทเอกสาร' });
        } else {
          docType = docTypeMap[docCode.toUpperCase()] || null;
          if (!docType) rowErrors.push({ column: 'doc_code', message: `ไม่พบประเภทเอกสาร "${docCode}" หรือไม่ใช่ประเภทที่ใช้ตั้งยอดลูกหนี้ได้ (ใบแจ้งหนี้ / เพิ่มหนี้ / ลดหนี้ / รับเงินมัดจำ)` });
        }

        // doc_no
        if (!docNo) {
          rowErrors.push({ column: 'doc_no', message: 'จำเป็นต้องระบุเลขที่เอกสาร' });
        } else if (docNo.length > 30) {
          rowErrors.push({ column: 'doc_no', message: 'เลขที่เอกสารต้องไม่เกิน 30 ตัวอักษร' });
        }

        // doc_date
        const docDateStr = getStr('doc_date');
        const docDate = parseDateCell(get('doc_date'));
        if (!docDateStr) {
          rowErrors.push({ column: 'doc_date', message: 'จำเป็นต้องระบุวันที่เอกสาร' });
        } else if (!docDate) {
          rowErrors.push({ column: 'doc_date', message: `วันที่เอกสาร "${docDateStr}" ไม่ถูกต้อง (รูปแบบ YYYY-MM-DD)` });
        }

        // due_date
        const dueDateStr = getStr('due_date');
        let dueDate = null;
        if (!dueDateStr) {
          if (docDate && customer) {
            dueDate = addMonthsDays(docDate, customer.credit_term_months ?? 0, customer.credit_term_days ?? 30);
          }
        } else {
          dueDate = parseDateCell(get('due_date'));
          if (!dueDate) rowErrors.push({ column: 'due_date', message: `วันครบกำหนด "${dueDateStr}" ไม่ถูกต้อง (รูปแบบ YYYY-MM-DD)` });
        }

        // currency_code
        const currencyCodeRaw = getStr('currency_code').toUpperCase();
        const currencyCode = currencyCodeRaw || await getBaseCurrencyCode(req.dbPool);
        let currencyId = null;
        const resolvedCurrency = currencyMap[currencyCode];
        if (resolvedCurrency) {
          currencyId = resolvedCurrency.id;
        } else if (currencyCodeRaw) {
          rowErrors.push({ column: 'currency_code', message: `ไม่พบสกุลเงิน "${currencyCodeRaw}"` });
        }

        // exchange_rate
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

        // amount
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

        // ar_account_id — ลูกค้า > กลุ่มลูกค้า > ประเภทเอกสาร (ลำดับเดียวกับ utils/arAccount.js)
        let arAccountId = null;
        if (customer && docType?.sys_doc_type !== '60') {
          arAccountId = customer.ar_account_id || (groupMap[customer.customer_group_id]?.gl_account_id)
              || docType?.setup_ar_account_id || null;
          if (!arAccountId) {
            rowErrors.push({ column: 'customer_code', message: `ไม่พบบัญชีลูกหนี้ (ar_account) สำหรับลูกหนี้ "${customerCode}" — กรุณาตั้งค่าที่หน้าข้อมูลลูกหนี้ กลุ่มลูกค้า หรือการตั้งค่ารหัสบัญชีของประเภทเอกสาร` });
          }
        }

        // VAT ที่รวมอยู่ในยอด (ว่าง = ไม่ทราบ → ยอดก่อน VAT = 0 หน้ารับชำระจึงไม่เสนอฐานภาษีหัก ณ ที่จ่ายจากยอดนี้)
        const vatStr = getStr('vat_amount');
        let vatAmount = null;
        if (vatStr) {
          vatAmount = parseFloat(vatStr.replace(/,/g, ''));
          if (isNaN(vatAmount) || vatAmount < 0) { rowErrors.push({ column: 'vat_amount', message: 'ภาษีมูลค่าเพิ่มต้องเป็นตัวเลขไม่ติดลบ' }); vatAmount = null; }
          else if (amount && vatAmount >= amount) { rowErrors.push({ column: 'vat_amount', message: 'ภาษีมูลค่าเพิ่มต้องน้อยกว่ายอดคงเหลือ' }); vatAmount = null; }
        }

        const description = trunc(getStr('description'), 500);

        // วันวางบิล / วันคาดว่าจะได้รับชำระ (รายงานแผนการวางบิลใช้)
        const optDate = (key, label) => {
          const s = getStr(key);
          if (!s) return null;
          const d = parseDateCell(get(key));
          if (!d) rowErrors.push({ column: key, message: `${label} "${s}" ไม่ถูกต้อง (รูปแบบ YYYY-MM-DD)` });
          return d;
        };
        const billingDate = optDate('billing_date', 'วันวางบิล');
        const expectedPaymentDate = optDate('expected_payment_date', 'วันคาดว่าจะได้รับชำระ');
        const { dims, label: dimLabel } = parseRowDims(getStr, dimLookup, rowErrors);

        // สาขา (ว่าง = ไม่ระบุ)
        const branchCode = getStr('branch_code').toUpperCase();
        let branchId = null;
        if (branchCode) {
          branchId = branchMap[branchCode]?.id || null;
          if (!branchId) rowErrors.push({ column: 'branch_code', message: `ไม่พบรหัสสาขา "${branchCode}"` });
        }

        // พนักงานขาย — หลายคนคั่นด้วย , คนแรกเป็นคนหลัก (สัดส่วนดึงจากข้อมูลลูกหนี้ตอนบันทึก เหมือนใบแจ้งหนี้)
        const spCodes = getStr('salesperson_code').split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
        const salespersons = [];
        for (const code of spCodes) {
          const sp = salespersonMap[code];
          if (!sp) rowErrors.push({ column: 'salesperson_code', message: `ไม่พบรหัสพนักงานขาย "${code}"` });
          else if (salespersons.some(x => x.salesperson_id === sp.id)) rowErrors.push({ column: 'salesperson_code', message: `รหัสพนักงานขาย "${code}" ซ้ำ` });
          else salespersons.push({ salesperson_id: sp.id, salesperson_code: code, is_primary: salespersons.length === 0 });
        }

        // ไม่ระบุพนักงานขาย = พนักงานขายของลูกค้า (เหมือนใบแจ้งหนี้ใหม่) — ใบลดหนี้/มัดจำก็ใช้กติกาเดียวกัน
        if (!spCodes.length && customer && spByCustomer.has(customer.id)) salespersons.push(...spByCustomer.get(customer.id));

        if (rowErrors.length > 0) {
          errors.push({ row: rowNum, customerCode: customerCode || '-', errors: rowErrors });
          continue;
        }

        validatedRows.push({
          __rowNum: rowNum,
          customer_id: customer.id,
          customer_code: customer.customer_code,
          customer_name_th: customer.customer_name_th,
          customer_name_en: customer.customer_name_en,
          doc_id: docType.id,
          doc_code: docCode.toUpperCase(),
          doc_no: docNo,
          doc_date: docDate,
          due_date: dueDate,
          currency_code: currencyCode,
          currency_id: currencyId,
          exchange_rate: exchangeRate,
          amount,
          vat_amount: vatAmount,
          sys_doc_type: docType.sys_doc_type,
          credit_term_months: customer.credit_term_months ?? null,
          credit_term_days: customer.credit_term_days ?? null,
          ar_account_id: arAccountId,
          description,
          billing_date: billingDate,
          expected_payment_date: expectedPaymentDate,
          ...dims,
          dim_label: dimLabel,
          branch_id: branchId,
          branch_code: branchCode || null,
          salespersons,
          salesperson_codes: spCodes.join(', ') || null,
        });
      }

      // ── เลขที่ซ้ำกันเองในไฟล์ (ลูกค้าเดียวกัน) — เดิมไม่ตรวจ แถวหลังถูกข้ามเงียบๆ ตอนนำเข้า ──
      {
        const firstRow = new Map();
        const keep = [];
        for (const r of validatedRows) {
          const key = `${r.customer_id}|${String(r.doc_no).toUpperCase()}`;
          if (firstRow.has(key)) {
            errors.push({ row: r.__rowNum, customerCode: r.customer_code,
              errors: [{ column: 'doc_no', message: `เลขที่เอกสาร "${r.doc_no}" ซ้ำกับแถว ${firstRow.get(key)} ในไฟล์` }] });
          } else {
            firstRow.set(key, r.__rowNum);
            keep.push(r);
          }
        }
        validatedRows.length = 0;
        validatedRows.push(...keep);
      }

      // ── เลขที่มีในระบบแล้ว: ข้าม (แสดงในแท็บ "มีอยู่แล้ว") ไม่ใช่ข้อผิดพลาด — นำเข้าหลายรอบได้ ──
      const existing = [];
      if (validatedRows.length > 0) {
        const customerIds = [...new Set(validatedRows.map(r => r.customer_id))];
        const existingR = await req.dbPool.query(
          `SELECT customer_id, doc_no FROM ar_transaction WHERE status != 'Void' AND customer_id = ANY($1::int[])`,
          [customerIds]
        );
        const existingSet = new Set(existingR.rows.map(r => `${r.customer_id}|${r.doc_no}`));

        const stillValid = [];
        for (const r of validatedRows) {
          const key = `${r.customer_id}|${r.doc_no}`;
          if (existingSet.has(key)) {
            existing.push({ row: r.__rowNum, customer_code: r.customer_code, customer_name_th: r.customer_name_th,
              customer_name_en: r.customer_name_en, doc_code: r.doc_code, doc_no: r.doc_no, doc_date: r.doc_date,
              currency_code: r.currency_code, amount: r.amount });
          } else {
            delete r.__rowNum;
            stillValid.push(r);
          }
        }
        validatedRows.length = 0;
        validatedRows.push(...stillValid);
      }

      // sort errors by row number for display
      errors.sort((a, b) => a.row - b.row);

      // ── กระทบยอดกับ GL ต่อบัญชีลูกหนี้ (คำเตือน): ทะเบียนลูกหนี้ปัจจุบัน + จากไฟล์ เทียบยอด GL ในปีบัญชีของวันนี้ (รวมงวดยกยอด) ──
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

// ยอดต่อบัญชีลูกหนี้: ในทะเบียนแล้ว (ยอดค้างเอกสารเพิ่มหนี้ − ใบลดหนี้ที่ยังไม่ตัด) + จากไฟล์ เทียบยอดสุทธิ GL ในปีบัญชีของวันนี้
const reconcileWithGl = async (db, rows) => {
  const fileMap = new Map();
  for (const r of rows) {
    if (!r.ar_account_id) continue;
    const lc = Math.round((Number(r.amount) || 0) * (Number(r.exchange_rate) || 1) * 100) / 100 * (CREDIT_TYPES.includes(r.sys_doc_type) ? -1 : 1);
    fileMap.set(r.ar_account_id, (fileMap.get(r.ar_account_id) || 0) + lc);
  }
  try {
    const subR = await db.query(`
      SELECT t.ar_account_id,
             SUM(CASE WHEN d.sys_doc_type IN ('50', '55') THEN -t.balance_amount_lc ELSE t.balance_amount_lc END) AS amt
        FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
       WHERE t.status IN ('Posted', 'Paid') AND t.ar_account_id IS NOT NULL
         AND d.sys_doc_type IN ('10', '30', '35', '50', '55')
       GROUP BY t.ar_account_id`);
    const subMap = new Map(subR.rows.map(x => [x.ar_account_id, Number(x.amt) || 0]));
    const ids = [...new Set([...fileMap.keys(), ...subMap.keys()])];
    if (ids.length === 0) return [];
    const [glR, accR] = await Promise.all([
      db.query(`
        SELECT d.account_id, SUM(d.debit_lc - d.credit_lc) AS amt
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

// ---------------------------------------------------------------------------
// POST /ar_customer_balance/import/confirm (JSON body { rows: [...] })
// ---------------------------------------------------------------------------
const confirmImport = async (req, res) => {
  const { rows } = req.body;
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ message: 'ไม่มีข้อมูลนำเข้า' });
  }
  const userName = req.headers.username;
  const client = await req.dbPool.connect();
  let imported = 0, skipped = 0;
  const importErrors = [];
  try {
    await ensureSalespersonTable(req.dbPool, 'ar_transaction_salesperson', 'ar_transaction', 'header_id');
    await client.query('BEGIN');

    const periodR = await client.query(
      `SELECT id FROM gl_posting_period WHERE CURRENT_DATE BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' LIMIT 1`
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
          `SELECT id FROM ar_transaction WHERE customer_id = $1 AND doc_no = $2 AND status != 'Void' LIMIT 1`,
          [r.customer_id, r.doc_no]
        );
        if (existingR.rows.length > 0) {
          skipped++;
          await client.query(`RELEASE SAVEPOINT ${savepointName}`);
          continue;
        }

        const amount = Number(r.amount) || 0;
        const exchangeRate = Number(r.exchange_rate) || 1;
        const amountLc = Math.round(amount * exchangeRate * 100) / 100;
        // VAT ที่ระบุ: ยอดก่อน VAT = ยอด − VAT / ไม่ระบุ: ยอดก่อน VAT = 0 (ไม่ทราบ — ไม่ใช้เสนอฐานภาษีหัก ณ ที่จ่าย)
        const sysType = (await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id = $1`, [r.doc_id])).rows[0]?.sys_doc_type;
        if (!DR_DOC_TYPES.includes(sysType)) throw new Error(`ประเภทเอกสารนี้ตั้งยอดยกมาไม่ได้ (${sysType || '-'})`);
        const vatFc = r.vat_amount == null || r.vat_amount === '' ? null : Math.round(Number(r.vat_amount) * 100) / 100;
        if (vatFc != null && (vatFc < 0 || vatFc >= amount)) throw new Error('ภาษีมูลค่าเพิ่มต้องไม่ติดลบและน้อยกว่ายอดคงเหลือ');
        const vatLc = vatFc == null ? 0 : Math.round(vatFc * exchangeRate * 100) / 100;
        const beforeFc = vatFc == null ? 0 : Math.round((amount - vatFc) * 100) / 100;
        const beforeLc = vatFc == null ? 0 : Math.round((amountLc - vatLc) * 100) / 100;

        const ins = await client.query(
          `INSERT INTO ar_transaction
             (doc_id, doc_no, doc_date, due_date, period_id,
              customer_id, customer_code, customer_name_th,
              ar_account_id, currency_id, currency_code, exchange_rate,
              subtotal_fc, discount_amount_fc, before_vat_fc, vat_amount_fc, total_amount_fc,
              subtotal_lc, discount_amount_lc, before_vat_lc, vat_amount_lc, total_amount_lc,
              paid_amount_lc, balance_amount_lc,
              description, status, created_by, updated_by,
              dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, billing_date, expected_payment_date, branch_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
                   $13,0,$25,$26,$13,
                   $14,0,$27,$28,$14,
                   0,$14,
                   $15,'Posted',$16,$16,
                   $17,$18,$19,$20,$21,$22,$23,$24)
           RETURNING id`,
          [
            r.doc_id, trunc(r.doc_no, 30), r.doc_date, r.due_date || null, periodId,
            r.customer_id, trunc(r.customer_code, 20), trunc(r.customer_name_th, 200),
            r.ar_account_id || null, r.currency_id || null, trunc(r.currency_code, 10) || await getBaseCurrencyCode(client), exchangeRate,
            amount,
            amountLc,
            trunc(r.description, 500),
            userName,
            r.dim1_id || null, r.dim2_id || null, r.dim3_id || null, r.dim4_id || null, r.dim5_id || null,
            r.billing_date || null, r.expected_payment_date || null,
            parseInt(r.branch_id, 10) || null,
            beforeFc, vatFc ?? 0, beforeLc, vatLc,
          ]
        );
        const newId = ins.rows[0].id;
        // ระยะเครดิตของลูกค้าเก็บที่เอกสาร (เหมือนใบแจ้งหนี้ปกติ)
        await client.query(`UPDATE ar_transaction SET credit_term_months = $1, credit_term_days = $2 WHERE id = $3`,
          [r.credit_term_months ?? null, r.credit_term_days ?? null, newId]).catch(() => {});
        // มัดจำที่มี VAT: บรรทัดเดียวแยกฐาน/VAT — หักมัดจำในใบแจ้งหนี้จะกลับรายการภาษีขายส่วนมัดจำได้ถูก (depositParts อ่านจากบรรทัด)
        if (sysType === '60' && vatFc) {
          const rate = beforeFc ? Math.round(vatFc / beforeFc * 10000) / 100 : 0;
          const vatCode = (await client.query(`SELECT vat_code FROM cd_vat_rate WHERE is_active AND rate = $1 ORDER BY vat_code LIMIT 1`, [Math.round(rate)]).catch(() => ({ rows: [] }))).rows[0]?.vat_code || 'VAT07';
          await client.query(`
            INSERT INTO ar_transaction_detail (header_id, line_no, item_name, description, quantity, unit_price_fc, subtotal_fc, vat_type, vat_rate,
                                               vat_amount_fc, total_amount_fc, subtotal_lc, vat_amount_lc, total_amount_lc, is_deferred_vat)
            VALUES ($1, 1, 'ยอดยกมา', $2, 1, $3, $3, $4, $5, $6, $7, $8, $9, $10, FALSE)`,
            [newId, trunc(r.description, 500) || 'ยอดยกมา', beforeFc, vatCode, Math.round(rate), vatFc, amount, beforeLc, vatLc, amountLc]);
        }
        if (Array.isArray(r.salespersons) && r.salespersons.length) {
          await saveDocSalespersons(client, 'ar_transaction_salesperson', 'header_id', newId, r.salespersons);
        }

        await client.query(`RELEASE SAVEPOINT ${savepointName}`);
        imported++;
      } catch (rowErr) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
        await client.query(`RELEASE SAVEPOINT ${savepointName}`);
        importErrors.push({ customer_code: r.customer_code, doc_no: r.doc_no, message: rowErr.message });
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
