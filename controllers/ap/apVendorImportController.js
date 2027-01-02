// controllers/ap/apVendorImportController.js
const XLSX = require('xlsx');
const { withEnSheet, withEnSheets, isEnglishReq, labelRow, colWidths } = require('../../utils/importLabels');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const multer = require('multer');
const { generateNextCode } = require('./apVendorRunningController');
const { generateNextCodeForGroup } = require('./apVendorGroupController');
const { insertRelated } = require('./apVendorController');
const { normalizeTaxBranch } = require('../../utils/taxBranch');

const upload = multer({ storage: multer.memoryStorage() });

// ---------------------------------------------------------------------------
// Template sheet definitions — 1 sheet ต่อหัวข้อใน ap_vendor_detail_widget
// ทุก sheet (ยกเว้น "ข้อมูลพื้นฐาน") ใช้ old_vendor_code เป็นคอลัมน์แรกเพื่อเชื่อม
// ข้อมูลกับเจ้าหนี้ใน sheet "ข้อมูลพื้นฐาน"
// ---------------------------------------------------------------------------
const TEMPLATE_SHEETS = [
  {
    key: 'general',
    name: 'ข้อมูลพื้นฐาน',
    columns: [
      { key: 'old_vendor_code',    label: 'รหัสเก่าเจ้าหนี้ — ใช้เชื่อมข้อมูลกับ sheet อื่น',    required: true,  example: 'VA0001' },
      { key: 'vendor_name_th',     label: 'ชื่อเจ้าหนี้ (ไทย)',                                   required: true,  example: 'บริษัท XYZ จำกัด' },
      { key: 'vendor_code',        label: 'รหัสเจ้าหนี้ (ว่าง = อัตโนมัติ / รหัสเก่า)',                  required: false, example: 'V001' },
      { key: 'vendor_group_code',  label: 'รหัสกลุ่มเจ้าหนี้',                                   required: false, example: 'LOCAL' },
      { key: 'vendor_name_en',     label: 'ชื่อเจ้าหนี้ (อังกฤษ)',                                required: false, example: 'XYZ Co., Ltd.' },
      { key: 'tax_id',             label: 'เลขประจำตัวผู้เสียภาษี',                               required: false, example: '0105555012345' },
      { key: 'tax_branch_code',    label: 'รหัสสาขา (00000 = สำนักงานใหญ่)',                      required: false, example: '00000', optional: true },
      { key: 'business_type_code', label: 'รหัสประเภทธุรกิจ',                                     required: false, example: 'TRADE' },
      { key: 'vendor_type',        label: 'ประเภทผู้ขาย (individual/juristic)',                    required: false, example: 'juristic' },
      { key: 'credit_term_months', label: 'เครดิต (เดือน) (ว่าง = ตามกลุ่ม)',                                        required: false, example: '0' },
      { key: 'credit_term_days',   label: 'เครดิต (วัน) (ว่าง = ตามกลุ่ม)',                                          required: false, example: '30' },
      { key: 'credit_limit',       label: 'วงเงินเครดิต',                                         required: false, example: '0' },
      { key: 'currency_code',      label: 'สกุลเงิน (ว่าง = ตามกลุ่ม / สกุลเงินหลัก)',                                             required: false, example: 'THB' },
      { key: 'price_list_code',    label: 'รหัสตารางราคาซื้อ (ว่าง = ตารางราคาตั้งต้น)',                                 required: false, example: '', optional: true },
      { key: 'is_active',          label: 'ใช้งาน (Y/N)',                                         required: false, example: 'Y' },
      { key: 'remark',             label: 'หมายเหตุ',                                              required: false, example: '' },
    ],
  },
  {
    key: 'addresses',
    name: 'ที่อยู่',
    columns: [
      { key: 'old_vendor_code',           label: 'รหัสเก่าเจ้าหนี้ — เชื่อมกับ sheet ข้อมูลพื้นฐาน', required: true,  example: 'VA0001' },
      { key: 'address_type',             label: 'ประเภทที่อยู่ (billing/shipping)',                      required: false, example: 'billing' },
      { key: 'address_no',               label: 'บ้านเลขที่',         required: false, example: '123' },
      { key: 'address_building_village', label: 'อาคาร/หมู่บ้าน',     required: false, example: '' },
      { key: 'address_alley',            label: 'ซอย',                required: false, example: '' },
      { key: 'address_road',             label: 'ถนน',                required: false, example: '' },
      { key: 'address_sub_district',     label: 'ตำบล/แขวง',          required: false, example: '' },
      { key: 'address_district',         label: 'อำเภอ/เขต',          required: false, example: '' },
      { key: 'address_province',         label: 'จังหวัด',             required: false, example: '' },
      { key: 'address_zip_code',         label: 'รหัสไปรษณีย์',        required: false, example: '' },
      { key: 'address_country',          label: 'ประเทศ',              required: false, example: 'Thailand' },
      { key: 'is_default',               label: 'ที่อยู่หลัก (Y/N)',  required: false, example: 'Y' },
    ],
  },
  {
    key: 'contacts',
    name: 'ผู้ติดต่อ',
    columns: [
      { key: 'old_vendor_code', label: 'รหัสเก่าเจ้าหนี้ — เชื่อมกับ sheet ข้อมูลพื้นฐาน', required: true,  example: 'VA0001' },
      { key: 'contact_name',   label: 'ชื่อผู้ติดต่อ',      required: true,  example: 'คุณสมชาย' },
      { key: 'position',       label: 'ตำแหน่ง',             required: false, example: '' },
      { key: 'phone',          label: 'โทรศัพท์',            required: false, example: '02-123-4567' },
      { key: 'mobile',         label: 'มือถือ',              required: false, example: '081-234-5678' },
      { key: 'email',          label: 'อีเมล',               required: false, example: '' },
      { key: 'is_default',     label: 'ผู้ติดต่อหลัก (Y/N)', required: false, example: 'Y' },
    ],
  },
  {
    key: 'bank_accounts',
    name: 'บัญชีธนาคาร',
    columns: [
      { key: 'old_vendor_code',  label: 'รหัสเก่าเจ้าหนี้ — เชื่อมกับ sheet ข้อมูลพื้นฐาน', required: true,  example: 'VA0001' },
      { key: 'bank_name',       label: 'ธนาคาร',                         required: false, example: 'กสิกรไทย' },
      { key: 'branch_name',     label: 'สาขา',                           required: false, example: '' },
      { key: 'account_number',  label: 'เลขที่บัญชี',                    required: false, example: '' },
      { key: 'account_name',    label: 'ชื่อบัญชี',                      required: false, example: '' },
      { key: 'account_type',    label: 'ประเภทบัญชี (current/savings)',  required: false, example: 'current' },
      { key: 'is_default',      label: 'บัญชีหลัก (Y/N)',                required: false, example: 'Y' },
    ],
  },
  {
    key: 'ap_account',
    name: 'บัญชีเจ้าหนี้ (GL)',
    columns: [
      { key: 'old_vendor_code',      label: 'รหัสเก่าเจ้าหนี้ — เชื่อมกับ sheet ข้อมูลพื้นฐาน', required: true,  example: 'VA0001' },
      { key: 'ap_account_code',     label: 'รหัสบัญชีเจ้าหนี้ (บัญชีคุมยอด)',                     required: false, example: '2100' },
      { key: 'payment_method_code', label: 'รหัสประเภทการชำระหลัก',                              required: false, example: 'TRANSFER' },
    ],
  },
];

const ADDRESS_TYPES = ['billing', 'shipping', 'billing note', 'payment', 'other']; // ตรงกับหน้าจอผู้ขาย (2027-01-02)
const ACCOUNT_TYPES = ['current', 'savings'];
const VENDOR_TYPES = ['individual', 'juristic'];
const YES_VALUES = ['y', 'yes', 'true', '1', 'ใช่'];

// GET /ap_vendor/import/template
const getTemplate = async (req, res) => {
  // การตั้งค่ารหัสอัตโนมัติ — หน้าจอใช้แสดงคำเตือนว่ารหัสเจ้าหนี้ใหม่มาจากไหน
  let autoNumbering = false, autoGroupCodes = [], running = null, refs = {};
  if (req.dbPool) {
    // รหัสอ้างอิงที่ใช้ได้ (แผงซ้ายของหน้าจอนำเข้า) + รูปแบบรหัสอัตโนมัติ
    const q = (sql) => req.dbPool.query(sql).then(r => r.rows).catch(() => []);
    const [grp, bt, pm, acc, cur, pl, run] = await Promise.all([
      q(`SELECT group_code AS code, group_name_thai AS name_th, group_name_eng AS name_en FROM ap_vendor_group WHERE is_active = true ORDER BY group_code`),
      q(`SELECT business_type_code AS code, business_type_name_thai AS name_th, business_type_name_eng AS name_en FROM cd_business_type WHERE is_active = true ORDER BY 1`),
      q(`SELECT method_code AS code, method_name_th AS name_th, method_name_en AS name_en FROM cm_payment_method WHERE is_active = true ORDER BY 1`),
      q(`SELECT account_code AS code, account_name_thai AS name_th, account_name_eng AS name_en FROM gl_account
          WHERE is_active = true AND is_control_account = true AND is_normal_account = true ORDER BY 1`),
      q(`SELECT currency_code AS code, currency_name_th AS name_th, currency_name_en AS name_en FROM cd_currency WHERE is_active = true ORDER BY 1`),
      q(`SELECT price_list_code AS code, price_list_name AS name_th, price_list_name_en AS name_en FROM im_price_list WHERE is_active = true AND list_type = 'PURCHASE' ORDER BY 1`),
      q(`SELECT is_auto_numbering, format_prefix, format_separator, format_suffix_date, running_length, next_running_number FROM ap_vendor_running ORDER BY id LIMIT 1`),
    ]);
    refs = { groups: grp, business_types: bt, payment_methods: pm, ap_accounts: acc, currencies: cur, price_lists: pl,
             vendor_types: [{ code: 'juristic', name_th: 'นิติบุคคล', name_en: 'Juristic person' }, { code: 'individual', name_th: 'บุคคลธรรมดา', name_en: 'Individual' }] };
    running = run[0] || null;
    const [runningR, groupsR] = await Promise.all([
      req.dbPool.query(`SELECT is_auto_numbering FROM ap_vendor_running LIMIT 1`).catch(() => ({ rows: [] })),
      req.dbPool.query(`SELECT group_code AS code FROM ap_vendor_group WHERE is_active = true AND is_auto_number = true ORDER BY group_code`).catch(() => ({ rows: [] })),
    ]);
    autoNumbering = !!runningR.rows[0]?.is_auto_numbering;
    autoGroupCodes = groupsR.rows.map(r => r.code);
  }
  res.json({ sheets: withEnSheets('ap_vendor', TEMPLATE_SHEETS), auto_numbering: autoNumbering, auto_group_codes: autoGroupCodes, running, refs });
};

// GET /ap_vendor/import/template/download
const downloadTemplate = (req, res) => {
  const wb = XLSX.utils.book_new();
  const en = isEnglishReq(req);
  for (const sheet of withEnSheets('ap_vendor', TEMPLATE_SHEETS)) {
    const headers = sheet.columns.map(c => c.key);
    const labels  = labelRow(sheet.columns, en);
    const ws = XLSX.utils.aoa_to_sheet([headers, labels]);
    ws['!cols'] = colWidths(sheet.columns, en);
    XLSX.utils.book_append_sheet(wb, ws, sheet.name);
  }
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="ap_vendor_template.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
class ImportTemplateError extends Error {}

const readSheet = (workbook, sheetDef, { required = false } = {}) => {
  let sheet = workbook.Sheets[sheetDef.name];
  if (!sheet && required) {
    sheet = workbook.Sheets[workbook.SheetNames[0]];
  }
  if (!sheet) return { present: false, colIdx: {}, rows: [] };

  const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (aoa.length === 0) return { present: false, colIdx: {}, rows: [] };

  const headers = aoa[0].map(h => String(h || '').trim());
  // คอลัมน์ optional = เพิ่มเข้าเทมเพลตทีหลัง — ไฟล์เทมเพลตรุ่นเก่าที่ไม่มีคอลัมน์นี้ยังนำเข้าได้ (ถือว่าว่าง)
  const expectedKeys = sheetDef.columns.filter(c => !c.optional).map(c => c.key);
  const missing = expectedKeys.filter(k => !headers.includes(k));
  if (missing.length > 0) {
    throw new ImportTemplateError(`Sheet "${sheetDef.name}" ไม่ตรงตามเทมเพลต ขาดคอลัมน์: ${missing.join(', ')}`);
  }
  const colIdx = {};
  headers.forEach((h, i) => { colIdx[h] = i; });
  // กรอง description/label rows (ขึ้นต้นด้วย '(') และ blank rows ออก
  // พร้อมเก็บ Excel row number จริงเพื่อแสดงใน error message
  const keyIdx = colIdx[sheetDef.columns[0].key] ?? 0;
  const rowsWithMeta = aoa.slice(1)
    .map((row, i) => ({ row, num: i + 2 }))
    .filter(({ row }) => {
      const val = String(row[keyIdx] ?? '').trim();
      return val !== '' && !val.startsWith('(');
    });
  return {
    present: true,
    colIdx,
    rows: rowsWithMeta.map(r => r.row),
    rowNums: rowsWithMeta.map(r => r.num),
  };
};

const parseBool = (val) => YES_VALUES.includes(String(val ?? '').trim().toLowerCase());
const trunc = (val, max) => (val && val.length > max ? val.substring(0, max) : val) || null;
const buildCodeMap = (rows, codeField) => {
  const map = {};
  for (const row of rows) map[String(row[codeField]).toUpperCase()] = row;
  return map;
};

// ---------------------------------------------------------------------------
// POST /ap_vendor/import/validate  (multipart file)
// ---------------------------------------------------------------------------
const validateFile = [
  upload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ message: 'ไม่พบไฟล์' });

    let workbook;
    try {
      workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    } catch (err) {
      return res.status(500).json({ message: 'ไม่สามารถอ่านไฟล์ได้: ' + err.message });
    }

    try {
      const [generalDef, addressDef, contactDef, bankDef, apAccountDef] = TEMPLATE_SHEETS;

      const general     = readSheet(workbook, generalDef, { required: true });
      if (!general.present || general.rows.length === 0) {
        return res.status(400).json({
          message: `ไม่พบข้อมูลใน sheet "${generalDef.name}" (ต้องมีแถว header และข้อมูลอย่างน้อย 1 แถว)`,
        });
      }
      const addresses    = readSheet(workbook, addressDef);
      const contacts     = readSheet(workbook, contactDef);
      const bankAccounts = readSheet(workbook, bankDef);
      const apAccount    = readSheet(workbook, apAccountDef);

      // Pre-fetch lookup tables
      const [groupsR, businessTypesR, accountsR, currenciesR, runningR, paymentMethodsR, priceListsR] = await Promise.all([
        req.dbPool.query(`SELECT id, group_code, is_auto_number, credit_term_months, credit_term_days, currency_code FROM ap_vendor_group WHERE is_active = true`),
        req.dbPool.query(`SELECT id, business_type_code FROM cd_business_type WHERE is_active = true`),
        req.dbPool.query(`SELECT id, account_code FROM gl_account WHERE is_active = true AND is_control_account = true AND is_normal_account = true`),
        req.dbPool.query(`SELECT currency_code FROM cd_currency WHERE is_active = true`),
        req.dbPool.query(`SELECT is_auto_numbering FROM ap_vendor_running LIMIT 1`),
        req.dbPool.query(`SELECT id, method_code FROM cm_payment_method WHERE is_active = true`),
        req.dbPool.query(`SELECT id, price_list_code FROM im_price_list WHERE is_active = true AND list_type = 'PURCHASE'`).catch(() => ({ rows: [] })),
      ]);
      const priceListMap     = buildCodeMap(priceListsR.rows, 'price_list_code');
      const groupMap         = buildCodeMap(groupsR.rows, 'group_code');
      const businessTypeMap  = buildCodeMap(businessTypesR.rows, 'business_type_code');
      const accountMap       = buildCodeMap(accountsR.rows, 'account_code');
      const currencySet      = new Set(currenciesR.rows.map(r => String(r.currency_code).toUpperCase()));
      const globalAutoNumber = runningR.rows.length > 0 && runningR.rows[0].is_auto_numbering;
      const paymentMethodMap = buildCodeMap(paymentMethodsR.rows, 'method_code');

      const errors  = [];
      const vendors = new Map();
      // รหัสที่มีอยู่แล้วในระบบ (ทั้งรหัสเจ้าหนี้และรหัสเก่าเจ้าหนี้) — แจ้งซ้ำตั้งแต่ตอนตรวจสอบ ไม่ปล่อยให้ข้ามตอนยืนยัน
      const fileOldCodes = [], fileNewCodes = [];
      for (const row of general.rows) {
        const o = String(row[general.colIdx['old_vendor_code']] ?? '').trim().toUpperCase();
        const n = String(row[general.colIdx['vendor_code']] ?? '').trim().toUpperCase();
        if (o) { fileOldCodes.push(o); fileNewCodes.push(o); }
        if (n) fileNewCodes.push(n);
      }
      const [existNewR, existOldR] = await Promise.all([
        req.dbPool.query(`SELECT UPPER(vendor_code) AS c FROM ap_vendor WHERE UPPER(vendor_code) = ANY($1::text[])`, [fileNewCodes]),
        req.dbPool.query(`SELECT UPPER(old_vendor_code) AS c FROM ap_vendor WHERE UPPER(old_vendor_code) = ANY($1::text[])`, [fileOldCodes]),
      ]);
      const existingNewCodes = new Set(existNewR.rows.map(r => r.c));
      const existingOldCodes = new Set(existOldR.rows.map(r => r.c));
      const newCodeRows = new Map(); // รหัสเจ้าหนี้ใหม่ (ตัวพิมพ์ใหญ่) -> แถวแรกที่ใช้ — กันรหัสซ้ำกันเองในไฟล์
      const order   = [];

      // ── Sheet 1: ข้อมูลพื้นฐาน ────────────────────────────────────────────
      for (let i = 0; i < general.rows.length; i++) {
        const row    = general.rows[i];
        const rowNum = general.rowNums[i];
        const get    = (key) => String(row[general.colIdx[key]] ?? '').trim();

        const oldCode     = get('old_vendor_code');
        const nameTh      = get('vendor_name_th');
        let vendorCode  = get('vendor_code');
        const groupCode   = get('vendor_group_code').toUpperCase();
        if (!oldCode && !nameTh && !vendorCode && !groupCode) continue;

        const rowErrors = [];
        let existsMsg = null; // มีอยู่ในระบบแล้ว → ข้าม (แท็บ "มีอยู่แล้ว") ไม่ใช่ข้อผิดพลาด

        if (!oldCode) {
          rowErrors.push({ column: 'old_vendor_code', message: 'จำเป็นต้องระบุรหัสเก่าเจ้าหนี้ (ใช้เป็นตัวเชื่อมข้อมูลกับ sheet อื่น)' });
          errors.push({ row: rowNum, vendorCode: vendorCode || '(อัตโนมัติ)', errors: rowErrors });
          continue;
        }
        if (vendors.has(oldCode)) {
          rowErrors.push({ column: 'old_vendor_code', message: `รหัสเก่าเจ้าหนี้ "${oldCode}" ซ้ำกับแถวก่อนหน้าใน sheet "${generalDef.name}"` });
          errors.push({ row: rowNum, vendorCode: vendorCode || '(อัตโนมัติ)', errors: rowErrors });
          continue;
        }
        if (!nameTh) {
          rowErrors.push({ column: 'vendor_name_th', message: 'จำเป็นต้องระบุชื่อเจ้าหนี้ (ไทย)' });
        }

        let resolvedGroup = null;
        if (groupCode) {
          resolvedGroup = groupMap[groupCode] || null;
          if (!resolvedGroup) rowErrors.push({ column: 'vendor_group_code', message: `ไม่พบกลุ่มเจ้าหนี้ "${groupCode}"` });
        }

        // รหัสเก่าเจ้าหนี้ซ้ำกับที่มีอยู่ในระบบ
        if (existingOldCodes.has(oldCode.toUpperCase())) {
          existsMsg = `รหัสเก่าเจ้าหนี้ "${oldCode}" มีอยู่แล้วในระบบ`;
        }

        // ไม่ระบุรหัสเจ้าหนี้ และไม่มีรหัสอัตโนมัติ (ทั้งกลุ่ม/หมวดและระบบ) → ใช้รหัสเก่าเจ้าหนี้เป็นรหัสเจ้าหนี้ใหม่
        const vendorCodeFromOld = !vendorCode && !(resolvedGroup?.is_auto_number ?? false) && !globalAutoNumber;
        if (vendorCodeFromOld) vendorCode = oldCode;

        if (!vendorCode) {
          const groupAuto = resolvedGroup?.is_auto_number ?? false;
          if (!groupAuto && !globalAutoNumber) {
            rowErrors.push({ column: 'vendor_code', message: 'จำเป็นต้องระบุรหัสเจ้าหนี้ (กลุ่มและระบบไม่ได้เปิดรหัสอัตโนมัติ)' });
          }
        } else if (vendorCode.length > 20) {
          rowErrors.push({ column: vendorCodeFromOld ? 'old_vendor_code' : 'vendor_code', message: vendorCodeFromOld
            ? `รหัสเก่าเจ้าหนี้ "${vendorCode}" ยาวเกิน 20 ตัวอักษร ใช้เป็นรหัสเจ้าหนี้ใหม่ไม่ได้ — กรุณาระบุรหัสเจ้าหนี้`
            : 'รหัสเจ้าหนี้ต้องไม่เกิน 20 ตัวอักษร' });
        }
        if (vendorCode) {
          const upper = vendorCode.toUpperCase();
          if (existingNewCodes.has(upper)) {
            existsMsg = existsMsg || (vendorCodeFromOld
              ? `รหัสเก่าเจ้าหนี้ "${upper}" ตรงกับรหัสเจ้าหนี้ที่มีอยู่แล้วในระบบ`
              : `รหัสเจ้าหนี้ "${upper}" มีอยู่แล้วในระบบ`);
          }
          if (newCodeRows.has(upper)) {
            rowErrors.push({ column: vendorCodeFromOld ? 'old_vendor_code' : 'vendor_code', message: `รหัสเจ้าหนี้ "${upper}" ซ้ำกับแถว ${newCodeRows.get(upper)} ในไฟล์` });
          } else {
            newCodeRows.set(upper, rowNum);
          }
        }

        const businessTypeCode = get('business_type_code').toUpperCase();
        let resolvedBusinessType = null;
        if (businessTypeCode) {
          resolvedBusinessType = businessTypeMap[businessTypeCode] || null;
          if (!resolvedBusinessType) rowErrors.push({ column: 'business_type_code', message: `ไม่พบประเภทธุรกิจ "${businessTypeCode}"` });
        }

        const vendorTypeRaw = get('vendor_type').toLowerCase();
        if (vendorTypeRaw && !VENDOR_TYPES.includes(vendorTypeRaw)) {
          rowErrors.push({ column: 'vendor_type', message: `ประเภทผู้ขายต้องเป็นหนึ่งใน ${VENDOR_TYPES.join(', ')}` });
        }

        // ว่าง = ค่าของกลุ่มผู้ขาย (เหมือนเลือกกลุ่มที่หน้าจอ — 2027-01-02)
        const g = resolvedGroup;
        const currencyCodeRaw = get('currency_code').toUpperCase();
        const currencyCode = currencyCodeRaw || (g && g.currency_code) || await getBaseCurrencyCode(req.dbPool);
        if (currencyCodeRaw && currencySet.size > 0 && !currencySet.has(currencyCodeRaw)) {
          rowErrors.push({ column: 'currency_code', message: `ไม่พบสกุลเงิน "${currencyCodeRaw}"` });
        }


        // ตารางราคา (ถ้าระบุ ต้องเป็นตารางราคาซื้อที่ใช้งานอยู่)
        const priceListCode = get('price_list_code').toUpperCase();
        const priceList = priceListCode ? priceListMap[priceListCode] : null;
        if (priceListCode && !priceList) {
          rowErrors.push({ column: 'price_list_code', message: `ไม่พบตารางราคาซื้อ "${priceListCode}"` });
        }

        let creditTermMonths = g ? Number(g.credit_term_months) || 0 : 0;
        const creditMonthsStr = get('credit_term_months');
        if (creditMonthsStr) {
          creditTermMonths = parseInt(creditMonthsStr, 10);
          if (isNaN(creditTermMonths) || creditTermMonths < 0)
            rowErrors.push({ column: 'credit_term_months', message: 'เครดิต (เดือน) ต้องเป็นตัวเลขไม่ติดลบ' });
        }
        let creditTermDays = g && g.credit_term_days != null ? Number(g.credit_term_days) : 30;
        const creditDaysStr = get('credit_term_days');
        if (creditDaysStr) {
          creditTermDays = parseInt(creditDaysStr, 10);
          if (isNaN(creditTermDays) || creditTermDays < 0)
            rowErrors.push({ column: 'credit_term_days', message: 'เครดิต (วัน) ต้องเป็นตัวเลขไม่ติดลบ' });
        }
        let creditLimit = 0;
        const creditLimitStr = get('credit_limit');
        if (creditLimitStr) {
          creditLimit = parseFloat(creditLimitStr.replace(/,/g, '')); // "100,000" เดิมอ่านเป็น 100
          if (isNaN(creditLimit) || creditLimit < 0)
            rowErrors.push({ column: 'credit_limit', message: 'วงเงินเครดิตต้องเป็นตัวเลขไม่ติดลบ' });
        }

        // tax_branch_code (5 หลัก — Excel อาจตัดศูนย์นำหน้า เติมกลับให้)
        const taxBranch = normalizeTaxBranch(get('tax_branch_code'));
        if (taxBranch.error) rowErrors.push({ column: 'tax_branch_code', message: taxBranch.error });

        const isActiveStr = get('is_active');

        const vendor = {
          __rowNum: rowNum,
          __rowErrors: rowErrors,
          __exists: existsMsg,
          vendor_code:          vendorCode ? vendorCode.toUpperCase() : null,
          vendor_group_code:    groupCode || null,
          vendor_group_id:      resolvedGroup?.id || null,
          old_vendor_code:      oldCode || null,
          vendor_name_th:       nameTh,
          vendor_name_en:       get('vendor_name_en') || null,
          tax_id:               get('tax_id') || null,
          tax_branch_code:      taxBranch.value ?? null,
          business_type_code:   businessTypeCode || null,
          business_type_id:     resolvedBusinessType?.id || null,
          vendor_type:          vendorTypeRaw || null,
          credit_term_months:   creditTermMonths,
          credit_term_days:     creditTermDays,
          credit_limit:         creditLimit,
          currency_code:        currencyCode,
          price_list_code:      priceList ? priceListCode : null,
          price_list_id:        priceList?.id || null,
          is_active:            isActiveStr ? parseBool(isActiveStr) : true,
          remark:               get('remark') || null,
          ap_account_code:      null,
          ap_account_id:        null,
          payment_method_code:  null,
          payment_method_id:    null,
          addresses:            [],
          contacts:             [],
          bank_accounts:        [],
        };

        vendors.set(oldCode, vendor);
        order.push(oldCode);
      }

      // helper: หา vendor จากรหัสเก่า ถ้าไม่พบให้บันทึก standalone error
      const findVendor = (sheetDef, row, colIdx, rowNum) => {
        const oldVendorCode = String(row[colIdx['old_vendor_code']] ?? '').trim();
        if (!oldVendorCode) return null;
        const vendor = vendors.get(oldVendorCode);
        if (!vendor) {
          errors.push({
            row: rowNum,
            vendorCode: oldVendorCode,
            errors: [{ column: sheetDef.name, message: `ไม่พบรหัสเก่าเจ้าหนี้ "${oldVendorCode}" ใน sheet "${generalDef.name}"` }],
          });
          return null;
        }
        return { vendor, oldVendorCode };
      };

      // ── Sheet 2: ที่อยู่ ──────────────────────────────────────────────────
      for (let i = 0; i < addresses.rows.length; i++) {
        const row    = addresses.rows[i];
        const rowNum = addresses.rowNums[i];
        const found  = findVendor(addressDef, row, addresses.colIdx, rowNum);
        if (!found) continue;
        const { vendor } = found;
        const get = (key) => String(row[addresses.colIdx[key]] ?? '').trim();

        const addressTypeRaw = get('address_type').toLowerCase();
        const addressType = addressTypeRaw || 'billing';
        if (addressTypeRaw && !ADDRESS_TYPES.includes(addressTypeRaw)) {
          vendor.__rowErrors.push({ column: `${addressDef.name}: address_type`, message: `ประเภทที่อยู่ต้องเป็นหนึ่งใน ${ADDRESS_TYPES.join(', ')}` });
        }

        vendor.addresses.push({
          address_type:             addressType,
          address_no:               get('address_no') || null,
          address_building_village: get('address_building_village') || null,
          address_alley:            get('address_alley') || null,
          address_road:             get('address_road') || null,
          address_sub_district:     get('address_sub_district') || null,
          address_district:         get('address_district') || null,
          address_province:         get('address_province') || null,
          address_zip_code:         get('address_zip_code') || null,
          address_country:          get('address_country') || 'Thailand',
          is_default:               parseBool(get('is_default')),
        });
      }

      // ── Sheet 3: ผู้ติดต่อ ────────────────────────────────────────────────
      for (let i = 0; i < contacts.rows.length; i++) {
        const row    = contacts.rows[i];
        const rowNum = contacts.rowNums[i];
        const found  = findVendor(contactDef, row, contacts.colIdx, rowNum);
        if (!found) continue;
        const { vendor } = found;
        const get = (key) => String(row[contacts.colIdx[key]] ?? '').trim();

        const contactName = get('contact_name');
        if (!contactName) {
          vendor.__rowErrors.push({ column: `${contactDef.name}: contact_name`, message: 'จำเป็นต้องระบุชื่อผู้ติดต่อ' });
        }

        vendor.contacts.push({
          contact_name: contactName,
          position:     get('position') || null,
          phone:        get('phone') || null,
          mobile:       get('mobile') || null,
          email:        get('email') || null,
          is_default:   parseBool(get('is_default')),
        });
      }

      // ── Sheet 4: บัญชีธนาคาร ─────────────────────────────────────────────
      for (let i = 0; i < bankAccounts.rows.length; i++) {
        const row    = bankAccounts.rows[i];
        const rowNum = bankAccounts.rowNums[i];
        const found  = findVendor(bankDef, row, bankAccounts.colIdx, rowNum);
        if (!found) continue;
        const { vendor } = found;
        const get = (key) => String(row[bankAccounts.colIdx[key]] ?? '').trim();

        const accountTypeRaw = get('account_type').toLowerCase();
        const accountType = accountTypeRaw || 'current';
        if (accountTypeRaw && !ACCOUNT_TYPES.includes(accountTypeRaw)) {
          vendor.__rowErrors.push({ column: `${bankDef.name}: account_type`, message: `ประเภทบัญชีต้องเป็นหนึ่งใน ${ACCOUNT_TYPES.join(', ')}` });
        }

        vendor.bank_accounts.push({
          bank_name:      get('bank_name') || null,
          branch_name:    get('branch_name') || null,
          account_number: get('account_number') || null,
          account_name:   get('account_name') || null,
          account_type:   accountType,
          is_default:     parseBool(get('is_default')),
        });
      }

      // ── Sheet 5: บัญชีเจ้าหนี้ (GL) ──────────────────────────────────────
      for (let i = 0; i < apAccount.rows.length; i++) {
        const row    = apAccount.rows[i];
        const rowNum = apAccount.rowNums[i];
        const found  = findVendor(apAccountDef, row, apAccount.colIdx, rowNum);
        if (!found) continue;
        const { vendor } = found;
        const get = (key) => String(row[apAccount.colIdx[key]] ?? '').trim();

        const apAccountCode = get('ap_account_code').toUpperCase();
        if (apAccountCode) {
          const acc = accountMap[apAccountCode];
          if (!acc) vendor.__rowErrors.push({ column: `${apAccountDef.name}: ap_account_code`, message: `ไม่พบรหัสบัญชีเจ้าหนี้ "${apAccountCode}" (ต้องเป็นบัญชีคุมยอดที่ใช้งานอยู่และลงรายการได้ ไม่ใช่หัวบัญชี)` });
          else { vendor.ap_account_code = apAccountCode; vendor.ap_account_id = acc.id; }
        }

        const paymentMethodCode = get('payment_method_code').toUpperCase();
        if (paymentMethodCode) {
          const pm = paymentMethodMap[paymentMethodCode];
          if (!pm) vendor.__rowErrors.push({ column: `${apAccountDef.name}: payment_method_code`, message: `ไม่พบรหัสประเภทการชำระ "${paymentMethodCode}"` });
          else { vendor.payment_method_code = paymentMethodCode; vendor.payment_method_id = pm.id; }
        }
      }

      // ── สรุปผล ────────────────────────────────────────────────────────────
      const validatedRows = [];
      const existing = [];
      for (const code of order) {
        const vendor = vendors.get(code);
        if (vendor.__exists) {
          // มีในระบบแล้ว — ข้ามทั้งรายการ (รวมข้อมูลย่อย) ไม่เขียนทับ
          existing.push({ row: vendor.__rowNum, old_vendor_code: vendor.old_vendor_code, vendor_code: vendor.vendor_code,
            vendor_name_th: vendor.vendor_name_th, vendor_name_en: vendor.vendor_name_en, reason: vendor.__exists });
        } else if (vendor.__rowErrors.length > 0) {
          errors.push({ row: vendor.__rowNum, vendorCode: vendor.old_vendor_code || vendor.vendor_code || '(อัตโนมัติ)', errors: vendor.__rowErrors });
        } else {
          delete vendor.__rowNum;
          delete vendor.__rowErrors;
          validatedRows.push(vendor);
        }
      }

      errors.sort((a, b) => (a.row || 0) - (b.row || 0));
      res.json({
        totalRows: validatedRows.length + errors.length + existing.length,
        validRows: validatedRows.length,
        errorRows: errors.length,
        errors,
        existing,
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
// POST /ap_vendor/import/confirm  (JSON body { rows: [...] })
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
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS tax_branch_code VARCHAR(5)`).catch(() => {});
    await client.query('BEGIN');
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS payment_method_id INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS is_code_auto_generated BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS vendor_type VARCHAR(20)`).catch(() => {});
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS credit_limit NUMERIC(18,4) NOT NULL DEFAULT 0`).catch(() => {});
    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      const savepointName = `sp_row_${idx}`;
      await client.query(`SAVEPOINT ${savepointName}`);
      try {
        // resolve รหัสเจ้าหนี้: ถ้าว่าง → ลองกลุ่ม → ลอง global (เหมือน AR)
        const codeWasProvided = !!r.vendor_code;
        let finalCode = codeWasProvided ? r.vendor_code : null;
        if (!finalCode) {
          if (r.vendor_group_id) {
            finalCode = await generateNextCodeForGroup(client, r.vendor_group_id);
          }
          if (!finalCode) {
            finalCode = await generateNextCode(client);
          }
          if (!finalCode) {
            importErrors.push({ vendor_code: r.vendor_name_th, message: 'ไม่มีรหัสอัตโนมัติ — กรุณาระบุรหัสเจ้าหนี้' });
            await client.query(`RELEASE SAVEPOINT ${savepointName}`);
            continue;
          }
        }
        const isCodeAutoGenerated = !codeWasProvided;

        const result = await client.query(
          `INSERT INTO ap_vendor
             (vendor_code, old_vendor_code, vendor_name_th, vendor_name_en, tax_id,
              vendor_group_id, business_type_id, vendor_type,
              credit_term_months, credit_term_days, credit_limit,
              currency_code, is_active, remark,
              ap_account_id, payment_method_id, is_code_auto_generated,
              created_by, updated_by, tax_branch_code, price_list_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$18,$19,$20)
           ON CONFLICT (vendor_code) DO NOTHING
           RETURNING id`,
          [
            trunc(finalCode, 20), trunc(r.old_vendor_code, 50),
            trunc(r.vendor_name_th, 200), trunc(r.vendor_name_en, 200),
            trunc(r.tax_id, 20),
            r.vendor_group_id   || null,
            r.business_type_id  || null,
            r.vendor_type || null,
            r.credit_term_months ?? 0, r.credit_term_days ?? 30, r.credit_limit ?? 0,
            trunc(r.currency_code, 10) || await getBaseCurrencyCode(client),
            r.is_active !== undefined ? r.is_active : true,
            trunc(r.remark, 500),
            r.ap_account_id || null,
            r.payment_method_id || null,
            isCodeAutoGenerated,
            userName, r.tax_branch_code || null, r.price_list_id || null,
          ]
        );

        if (result.rows.length === 0) {
          skipped++;
          await client.query(`RELEASE SAVEPOINT ${savepointName}`);
          continue;
        }

        const vid = result.rows[0].id;
        await insertRelated(client, vid, r.addresses, r.contacts, r.bank_accounts);

        await client.query(`RELEASE SAVEPOINT ${savepointName}`);
        imported++;
      } catch (rowErr) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
        await client.query(`RELEASE SAVEPOINT ${savepointName}`);
        importErrors.push({ vendor_code: r.vendor_code || r.vendor_name_th, message: rowErr.message });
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
