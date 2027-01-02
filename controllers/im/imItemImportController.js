// controllers/im/imItemImportController.js
const XLSX = require('xlsx');
const { withEnSheet, withEnSheets, isEnglishReq, labelRow, colWidths } = require('../../utils/importLabels');
const multer = require('multer');
const { generateNextCode } = require('./imItemRunningController');
const { generateNextCodeForCategory } = require('./imItemCategoryController');
const imUomConversion = require('./imUomConversionController');
const imItemWarehouse = require('./imItemWarehouseController');
const { ensureImPriceListTable } = require('./imPriceListController');
const { MODES: ACCOUNTING_MODES, logModeChange } = require('../../utils/imAccountingMode');
const { ensureImItemBrandTable } = require('./imItemBrandController');

const upload = multer({ storage: multer.memoryStorage() });

const ITEM_TYPES = ['STOCK', 'SERVICE', 'NON_STOCK'];
const COSTING_METHODS = ['FIFO', 'AVG', 'STANDARD', 'SPECIFIC'];
const PRICE_TYPES = ['STANDARD', 'PROMOTION'];
const YES_VALUES = ['y', 'yes', 'true', '1', 'ใช่'];

// ---------------------------------------------------------------------------
// Template sheet definitions — 1 sheet ต่อหัวข้อใน im_item_detail_widget (ยกเว้น sheet สุดท้าย "ตารางราคา" ซึ่ง
// เป็นการตั้งราคาตั้งต้นให้สินค้าที่นำเข้า ไม่ได้อยู่ใน im_item_detail_widget)
// ทุก sheet (ยกเว้น "ข้อมูลพื้นฐาน") ใช้ old_item_code เป็นคอลัมน์แรกเพื่อเชื่อม
// ข้อมูลกับสินค้าใน sheet "ข้อมูลพื้นฐาน"
// ---------------------------------------------------------------------------
const TEMPLATE_SHEETS = [
  {
    key: 'general',
    name: 'ข้อมูลพื้นฐาน',
    columns: [
      { key: 'old_item_code',       label: 'รหัสสินค้าเก่า — ใช้เชื่อมข้อมูลกับ sheet อื่น', required: true,  example: 'IA0001' },
      { key: 'item_name_th',        label: 'ชื่อสินค้า (ไทย)',                              required: true,  example: 'สินค้าตัวอย่าง' },
      { key: 'item_code',           label: 'รหัสสินค้า (ว่าง = อัตโนมัติ / รหัสเก่า)',              required: false, example: 'I001' },
      { key: 'category_code',       label: 'รหัสหมวดหมู่สินค้า',                            required: false, example: 'CAT01' },
      // ยี่ห้อ (2026-12-20) — optional: เทมเพลตรุ่นเก่าที่ไม่มีคอลัมน์นี้ยังนำเข้าได้
      { key: 'brand_code',          label: 'รหัสยี่ห้อสินค้า', label_en: 'Brand code',      required: false, example: '', optional: true },
      { key: 'item_name_en',        label: 'ชื่อสินค้า (อังกฤษ)',                           required: false, example: 'Sample Item' },
      { key: 'barcode',             label: 'บาร์โค้ด',                                      required: false, example: '' },
      { key: 'description',         label: 'คำอธิบาย',                                      required: false, example: '' },
      { key: 'item_type',           label: `ประเภทสินค้า (${ITEM_TYPES.join('/')})`, label_en: `Item type (${ITEM_TYPES.join('/')})`,        required: false, example: 'STOCK' },
      { key: 'base_uom_code',       label: 'รหัสหน่วยนับหลัก',                              required: false, example: 'PCS' },
      { key: 'costing_method',      label: `วิธีคำนวณต้นทุน (${COSTING_METHODS.join('/')})`, label_en: `Costing method (${COSTING_METHODS.join('/')})`, required: false, example: 'AVG' },
      { key: 'accounting_mode',     label: 'โหมดบัญชีสินค้า (PERPETUAL/PERIODIC, ว่าง = ตามหมวดสินค้า/คลัง/ค่าตั้งต้น)', required: false, example: '', optional: true },
      { key: 'standard_cost',       label: 'ต้นทุนมาตรฐาน',                                 required: false, example: '0' },
      { key: 'is_purchase_item',    label: 'ซื้อได้ (Y/N)',                                 required: false, example: 'Y' },
      { key: 'is_sales_item',       label: 'ขายได้ (Y/N)',                                  required: false, example: 'Y' },
      { key: 'is_manufactured',     label: 'ผลิตได้ (Y/N)',                                 required: false, example: 'N' },
      { key: 'is_lot_tracked',      label: 'ติดตาม Lot (Y/N)',                              required: false, example: 'N' },
      { key: 'is_serial_tracked',   label: 'ติดตาม Serial (Y/N)',                           required: false, example: 'N' },
      { key: 'shelf_life_days',     label: 'อายุสินค้า (วัน)',                              required: false, example: '' },
      // คุมวันหมดอายุ (เฉพาะสินค้าติดตาม Lot) — เหมือนหน้าจอสินค้า (2027-01-02)
      { key: 'is_expiry_controlled', label: 'ควบคุมวันหมดอายุ (Y/N, เฉพาะสินค้าติดตาม Lot)', required: false, example: 'N', optional: true },
      { key: 'min_remaining_shelf_days', label: 'อายุคงเหลือขั้นต่ำเมื่อส่งลูกค้า (วัน)', required: false, example: '', optional: true },
      { key: 'default_warehouse_code', label: 'รหัสคลังสินค้าตั้งต้น',                       required: false, example: 'WH01' },
      { key: 'min_stock_qty',       label: 'สต็อกขั้นต่ำ',                                  required: false, example: '0' },
      { key: 'max_stock_qty',       label: 'สต็อกสูงสุด',                                   required: false, example: '0' },
      { key: 'reorder_point',       label: 'จุดสั่งซื้อ',                                    required: false, example: '0' },
      { key: 'default_vat_type',    label: 'ประเภทภาษี VAT ตั้งต้น (ว่าง = รหัสที่สินค้าส่วนใหญ่ใช้อยู่)', required: false, example: 'VAT07' },
      { key: 'is_active',           label: 'ใช้งาน (Y/N)',                                  required: false, example: 'Y' },
    ],
  },
  {
    key: 'uom_conversions',
    name: 'หน่วยนับทางเลือก', // ชื่อ sheet คงเดิม — ไฟล์ที่ลูกค้าเตรียมไว้แล้วยังใช้ได้
    columns: [
      { key: 'old_item_code',        label: 'รหัสสินค้าเก่า — เชื่อมกับ sheet ข้อมูลพื้นฐาน', required: true,  example: 'IA0001' },
      { key: 'uom_code',              label: 'รหัสหน่วยนับ',                                   required: true,  example: 'BOX' },
      { key: 'conversion_factor',     label: 'อัตราแปลง (เทียบหน่วยหลัก)',                     required: false, example: '12' },
      { key: 'barcode',               label: 'บาร์โค้ดของหน่วยนี้',                            required: false, example: '' },
      { key: 'is_purchase_default',   label: 'หน่วยซื้อตั้งต้น (Y/N)',                        required: false, example: 'N' },
      { key: 'is_sales_default',      label: 'หน่วยขายตั้งต้น (Y/N)',                         required: false, example: 'N' },
      // เพิ่มทีหลัง (หน่วยนับหลายหน่วย) — optional ให้ไฟล์เทมเพลตรุ่นเก่ายังนำเข้าได้
      { key: 'is_production_default', label: 'หน่วยผลิตตั้งต้น (Y/N)',                        required: false, optional: true, example: 'N' },
      { key: 'is_count_default',      label: 'หน่วยตรวจนับตั้งต้น (Y/N)',                     required: false, optional: true, example: 'N' },
      { key: 'is_report_default',     label: 'หน่วยรายงานตั้งต้น (Y/N)',                      required: false, optional: true, example: 'N' },
      { key: 'allow_purchase',        label: 'ใช้ซื้อได้ (Y/N, ว่าง = Y)',                     required: false, optional: true, example: 'Y' },
      { key: 'allow_sales',           label: 'ใช้ขายได้ (Y/N, ว่าง = Y)',                      required: false, optional: true, example: 'Y' },
      { key: 'allow_production',      label: 'ใช้ผลิตได้ (Y/N, ว่าง = Y)',                     required: false, optional: true, example: 'Y' },
    ],
  },
  {
    key: 'item_warehouses',
    name: 'คลังสินค้า',
    columns: [
      { key: 'old_item_code',   label: 'รหัสสินค้าเก่า — เชื่อมกับ sheet ข้อมูลพื้นฐาน', required: true,  example: 'IA0001' },
      { key: 'warehouse_code',  label: 'รหัสคลังสินค้า',                                  required: true,  example: 'WH01' },
      { key: 'min_stock_qty',   label: 'สต็อกขั้นต่ำ (เฉพาะคลังนี้)',                    required: false, example: '0' },
      { key: 'max_stock_qty',   label: 'สต็อกสูงสุด (เฉพาะคลังนี้)',                     required: false, example: '0' },
      { key: 'reorder_point',   label: 'จุดสั่งซื้อ (เฉพาะคลังนี้)',                      required: false, example: '0' },
      { key: 'location_code',   label: 'รหัสตำแหน่งจัดเก็บตั้งต้น (ในคลังนี้)',           required: false, example: '' },
    ],
  },
  {
    key: 'gl_accounts',
    name: 'บัญชี GL',
    columns: [
      { key: 'old_item_code',          label: 'รหัสสินค้าเก่า — เชื่อมกับ sheet ข้อมูลพื้นฐาน', required: true,  example: 'IA0001' },
      { key: 'inventory_account_code', label: 'รหัสบัญชีสินค้าคงเหลือ',                          required: false, example: '1510' },
      { key: 'cogs_account_code',      label: 'รหัสบัญชีต้นทุนขาย',                              required: false, example: '5010' },
      { key: 'revenue_account_code',   label: 'รหัสบัญชีรายได้',                                 required: false, example: '4010' },
      { key: 'expense_account_code',   label: 'รหัสบัญชีค่าใช้จ่าย',                             required: false, example: '5510' },
      { key: 'purchases_account_code', label: 'รหัสบัญชีซื้อ (ใช้กับโหมด Periodic)',               required: false, example: '', optional: true },
    ],
  },
  {
    // ตั้งราคาตั้งต้นให้สินค้าที่นำเข้าใหม่ (เขียนลง im_price_list_detail ของตารางราคาที่มีอยู่แล้วในระบบ) — ไม่ได้
    // สร้างตารางราคาใหม่ sheet นี้ สร้างได้เฉพาะบรรทัดราคาของสินค้าที่อยู่ใน sheet "ข้อมูลพื้นฐาน" เดียวกันนี้เท่านั้น
    key: 'price_list',
    name: 'ตารางราคา',
    columns: [
      { key: 'old_item_code',   label: 'รหัสสินค้าเก่า — เชื่อมกับ sheet ข้อมูลพื้นฐาน',           required: true,  example: 'IA0001' },
      { key: 'price_list_code', label: 'รหัสตารางราคา (ต้องมีอยู่แล้วในระบบ)',                     required: true,  example: 'WSL1' },
      { key: 'uom_code',        label: 'รหัสหน่วยนับ (ว่าง = ใช้ได้ทุกหน่วยของสินค้า, ไม่ว่างต้องเป็นหน่วยหลักหรือหน่วยทางเลือกของสินค้านี้)', required: false, example: '' },
      { key: 'min_qty',         label: 'จำนวนขั้นต่ำ',                                             required: false, example: '0' },
      { key: 'unit_price_fc',   label: 'ราคาต่อหน่วย (รวม VAT หรือไม่ ตามที่ตั้งไว้ในตารางราคา)',                                          required: true,  example: '100' },
      { key: 'price_type',      label: `ชนิดราคา (${PRICE_TYPES.join('/')})`, label_en: `Price type (${PRICE_TYPES.join('/')})`,                      required: false, example: 'STANDARD' },
      { key: 'effective_from',  label: 'มีผลตั้งแต่ (YYYY-MM-DD)',                                 required: false, example: '' },
      { key: 'effective_to',    label: 'มีผลถึง (YYYY-MM-DD)',                                     required: false, example: '' },
    ],
  },
];

// หาคู่บรรทัดราคาของสินค้าเดียวกันที่ price_list_id/uom_id/price_type/min_qty เดียวกันแต่ช่วงวันที่มีผลคาบเกี่ยวกัน —
// มิเรอร์ตรรกะเดียวกับ findOverlappingPair ใน imPriceListController.js (ที่นั่นกลุ่มตาม item_id เพราะ details ทั้ง
// ชุดอยู่ใน price_list เดียวกันแน่ๆ ส่วนที่นี่ item ถูก fix ไว้แล้วจาก sheet เดียวกัน จึงกลุ่มตาม price_list_id แทน)
const rangesOverlap = (aFrom, aTo, bFrom, bTo) => {
  const aStart = aFrom || '0001-01-01', aEnd = aTo || '9999-12-31';
  const bStart = bFrom || '0001-01-01', bEnd = bTo || '9999-12-31';
  return aStart <= bEnd && bStart <= aEnd;
};
const findPriceLineOverlap = (lines) => {
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i], b = lines[j];
      if (a.price_list_id === b.price_list_id && a.price_type === b.price_type &&
          Number(a.min_qty) === Number(b.min_qty) && (a.uom_id || null) === (b.uom_id || null)) {
        if (rangesOverlap(a.effective_from, a.effective_to, b.effective_from, b.effective_to)) return [a, b];
      }
    }
  }
  return null;
};

// GET /im_item/import/template
const getTemplate = async (req, res) => {
  // การตั้งค่ารหัสอัตโนมัติ + รหัสอ้างอิงที่ใช้ได้ (IM ส่วนที่ 3, 2026-12-03 — บัญชีเฉพาะบัญชีลงรายการ)
  let autoNumbering = false, autoGroupCodes = [], running = null;
  const refs = {};
  if (req.dbPool) {
    const q = (sql) => req.dbPool.query(sql).then(r => r.rows).catch(() => []);
    await ensureImItemBrandTable(req.dbPool).catch(() => {});
    const [runningR, groupsR, cats, uoms, whs, vats, pls, accs, brands] = await Promise.all([
      q(`SELECT * FROM im_item_running LIMIT 1`),
      q(`SELECT category_code AS code FROM im_item_category WHERE is_active = true AND is_auto_number = true AND category_type = 'CATEGORY' ORDER BY category_code`),
      q(`SELECT category_code AS code, category_name_th AS name_th, category_name_en AS name_en FROM im_item_category WHERE is_active = true AND category_type = 'CATEGORY' ORDER BY 1`),
      q(`SELECT uom_code AS code, uom_name_th AS name_th, uom_name_en AS name_en FROM im_uom WHERE is_active = true ORDER BY 1`),
      q(`SELECT warehouse_code AS code, warehouse_name_th AS name_th, warehouse_name_en AS name_en FROM im_warehouse WHERE is_active = true ORDER BY 1`),
      q(`SELECT DISTINCT vat_code AS code, vat_name_th AS name_th, vat_name_en AS name_en FROM cd_vat_rate WHERE is_active = true ORDER BY 1`),
      q(`SELECT price_list_code AS code, price_list_name AS name_th, price_list_name_en AS name_en FROM im_price_list WHERE is_active = true ORDER BY 1`),
      q(`SELECT account_code AS code, account_name_thai AS name_th, account_name_eng AS name_en FROM gl_account WHERE is_active = true AND is_normal_account = true ORDER BY 1`),
      q(`SELECT brand_code AS code, brand_name_th AS name_th, brand_name_en AS name_en FROM im_item_brand WHERE is_active = true ORDER BY 1`),
    ]);
    running = runningR[0] || null;
    autoNumbering = !!running?.is_auto_numbering;
    autoGroupCodes = groupsR.map(r => r.code);
    Object.assign(refs, { categories: cats, brands, uoms, warehouses: whs, vat_codes: vats, price_lists: pls, accounts: accs });
  }
  res.json({ sheets: withEnSheets('im_item', TEMPLATE_SHEETS), auto_numbering: autoNumbering, auto_group_codes: autoGroupCodes, running, refs });
};

// GET /im_item/import/template/download
const downloadTemplate = (req, res) => {
  const wb = XLSX.utils.book_new();
  const en = isEnglishReq(req);
  for (const sheet of withEnSheets('im_item', TEMPLATE_SHEETS)) {
    const headers = sheet.columns.map(c => c.key);
    const labels  = labelRow(sheet.columns, en);
    const ws = XLSX.utils.aoa_to_sheet([headers, labels]);
    ws['!cols'] = colWidths(sheet.columns, en);
    XLSX.utils.book_append_sheet(wb, ws, sheet.name);
  }
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="im_item_template.xlsx"');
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

// แปลงเซลล์วันที่ (Date object จาก cellDates:true หรือ string 'YYYY-MM-DD'/'DD/MM/YYYY') -> 'YYYY-MM-DD' หรือ null
// Excel date cell -> 'YYYY-MM-DD' (handles SheetJS's off-by-seconds dates and serial numbers)
const { excelDate: parseDateCell } = require('../../utils/dateUtil');

// ---------------------------------------------------------------------------
// POST /im_item/import/validate  (multipart file)
// ---------------------------------------------------------------------------
// รหัสที่จะได้จริงของรายการที่ออกรหัสอัตโนมัติ (ตัวอย่างบนหน้าจอ — ตอนนำเข้าออกรหัสจริงตามลำดับเดียวกัน)
//   หมวดที่ออกรหัสเอง > รหัสอัตโนมัติของระบบ ข้ามรหัสที่มีอยู่แล้วและรหัสที่ไฟล์ใช้
const planCodes = async (db, rows) => {
  const need = rows.filter(r => !r.item_code);
  for (const r of rows) r.planned_code = r.item_code || null;
  if (!need.length) return;
  const used = new Set((await db.query(`SELECT UPPER(item_code) AS c FROM im_item`)).rows.map(x => x.c));
  for (const r of rows) if (r.item_code) used.add(String(r.item_code).toUpperCase());
  const glob = (await db.query(`SELECT * FROM im_item_running ORDER BY id LIMIT 1`).catch(() => ({ rows: [] }))).rows[0];
  const cats = new Map((await db.query(`SELECT * FROM im_item_category WHERE is_auto_number = true`).catch(() => ({ rows: [] }))).rows.map(c => [c.id, c]));
  const { formatCategoryCode } = require('./imItemCategoryController');
  const { formatItemCode } = require('./imItemRunningController');
  const nextNum = new Map();
  for (const r of need) {
    const cat = r.category_id ? cats.get(r.category_id) : null;
    let code = null;
    if (cat) {
      let n = nextNum.get('c' + cat.id) ?? (Number(cat.running_next_number) || 1);
      for (let k = 0; k < 10000; k++, n++) {
        const c = formatCategoryCode({ ...cat, running_next_number: n });
        if (!used.has(c.toUpperCase())) { code = c; break; }
      }
      nextNum.set('c' + cat.id, n + 1);
      r.planned_source = 'CATEGORY';
    } else if (glob && glob.is_auto_numbering) {
      let n = nextNum.get('g') ?? (Number(glob.next_running_number) || 1);
      for (let k = 0; k < 10000; k++, n++) {
        const c = formatItemCode(glob, n);
        if (!used.has(c.toUpperCase())) { code = c; break; }
      }
      nextNum.set('g', n + 1);
      r.planned_source = 'AUTO';
    }
    if (code) { used.add(code.toUpperCase()); r.planned_code = code; }
  }
};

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
      const [generalDef, uomConvDef, itemWhDef, glAccountDef, priceListDef] = TEMPLATE_SHEETS;

      const general = readSheet(workbook, generalDef, { required: true });
      if (!general.present || general.rows.length === 0) {
        return res.status(400).json({
          message: `ไม่พบข้อมูลใน sheet "${generalDef.name}" (ต้องมีแถว header และข้อมูลอย่างน้อย 1 แถว)`,
        });
      }
      const uomConversions = readSheet(workbook, uomConvDef);
      const itemWarehouses = readSheet(workbook, itemWhDef);
      const glAccounts     = readSheet(workbook, glAccountDef);
      const priceListRows  = readSheet(workbook, priceListDef);

      // Pre-fetch lookup tables
      await ensureImItemBrandTable(req.dbPool);
      const brandsR = await req.dbPool.query(`SELECT id, brand_code FROM im_item_brand WHERE is_active = true`);
      const brandMap = buildCodeMap(brandsR.rows, 'brand_code');
      const [categoriesR, uomsR, warehousesR, locationsR, accountsR, runningR, vatRatesR, priceListsR] = await Promise.all([
        req.dbPool.query(`SELECT id, category_code, is_auto_number FROM im_item_category WHERE is_active = true AND category_type = 'CATEGORY'`),
        req.dbPool.query(`SELECT id, uom_code FROM im_uom WHERE is_active = true`),
        req.dbPool.query(`SELECT id, warehouse_code FROM im_warehouse WHERE is_active = true`),
        req.dbPool.query(`SELECT id, warehouse_id, location_code FROM im_location WHERE is_active = true`),
        req.dbPool.query(`SELECT id, account_code, is_normal_account FROM gl_account WHERE is_active = true`),
        req.dbPool.query(`SELECT is_auto_numbering FROM im_item_running LIMIT 1`),
        // ค่าตั้งต้นเมื่อเว้นว่าง = รหัสที่สินค้าส่วนใหญ่ใช้อยู่ แล้วจึงเป็นอัตราสูงสุดที่ไม่ใช่ยกเว้น (เดิมหยิบรหัสแรกที่เจอ = EXEMPT — 2027-01-02)
        req.dbPool.query(`SELECT v.vat_code, (SELECT COUNT(*) FROM im_item i WHERE i.default_vat_type = v.vat_code)::int AS used
                            FROM cd_vat_rate v WHERE v.is_active = true
                           ORDER BY used DESC, COALESCE((to_jsonb(v)->>'is_exempt')::boolean, false), v.rate DESC NULLS LAST, v.vat_code`),
        req.dbPool.query(`SELECT id, price_list_code FROM im_price_list WHERE is_active = true`),
      ]);
      const categoryMap  = buildCodeMap(categoriesR.rows, 'category_code');
      const uomMap        = buildCodeMap(uomsR.rows, 'uom_code');
      const warehouseMap  = buildCodeMap(warehousesR.rows, 'warehouse_code');
      const accountMap    = buildCodeMap(accountsR.rows, 'account_code');
      const priceListMap  = buildCodeMap(priceListsR.rows, 'price_list_code');
      const vatCodeSet    = new Set(vatRatesR.rows.map(r => String(r.vat_code).toUpperCase()));
      const firstActiveVatCode = vatRatesR.rows.length > 0 ? String(vatRatesR.rows[0].vat_code).toUpperCase() : null;
      const locationMap   = {};
      for (const l of locationsR.rows) {
        locationMap[`${l.warehouse_id}|${String(l.location_code).toUpperCase()}`] = l;
      }
      const globalAutoNumber = runningR.rows.length > 0 && runningR.rows[0].is_auto_numbering;

      const errors = [];
      const items  = new Map();
      // รหัสที่มีอยู่แล้วในระบบ (ทั้งรหัสสินค้าและรหัสสินค้าเก่า) — แจ้งซ้ำตั้งแต่ตอนตรวจสอบ ไม่ปล่อยให้ข้ามตอนยืนยัน
      const fileOldCodes = [], fileNewCodes = [];
      for (const row of general.rows) {
        const o = String(row[general.colIdx['old_item_code']] ?? '').trim().toUpperCase();
        const n = String(row[general.colIdx['item_code']] ?? '').trim().toUpperCase();
        if (o) { fileOldCodes.push(o); fileNewCodes.push(o); }
        if (n) fileNewCodes.push(n);
      }
      const [existNewR, existOldR] = await Promise.all([
        req.dbPool.query(`SELECT UPPER(item_code) AS c, item_code, item_name_th, item_name_en FROM im_item WHERE UPPER(item_code) = ANY($1::text[])`, [fileNewCodes]),
        req.dbPool.query(`SELECT UPPER(old_item_code) AS c, item_code, item_name_th, item_name_en FROM im_item WHERE UPPER(old_item_code) = ANY($1::text[])`, [fileOldCodes]),
      ]);
      // รหัสที่มีอยู่แล้ว = ข้าม (แท็บ "มีอยู่แล้ว") ไม่ใช่ข้อผิดพลาด (IM ส่วนที่ 3 ข้อ 2, 2026-12-03 — แบบเดียวกับ AR/AP)
      const existingNewCodes = new Map(existNewR.rows.map(r => [r.c, r]));
      const existingOldCodes = new Map(existOldR.rows.map(r => [r.c, r]));
      const existing = [];
      const newCodeRows = new Map(); // รหัสสินค้าใหม่ (ตัวพิมพ์ใหญ่) -> แถวแรกที่ใช้ — กันรหัสซ้ำกันเองในไฟล์
      const order  = [];

      // ── Sheet 1: ข้อมูลพื้นฐาน ────────────────────────────────────────────
      for (let i = 0; i < general.rows.length; i++) {
        const row    = general.rows[i];
        const rowNum = general.rowNums[i];
        const get    = (key) => String(row[general.colIdx[key]] ?? '').trim();

        const oldCode  = get('old_item_code');
        const nameTh   = get('item_name_th');
        let itemCode = get('item_code');
        const categoryCode = get('category_code').toUpperCase();
        if (!oldCode && !nameTh && !itemCode && !categoryCode) continue;

        const rowErrors = [];

        if (!oldCode) {
          rowErrors.push({ column: 'old_item_code', message: 'จำเป็นต้องระบุรหัสสินค้าเก่า (ใช้เป็นตัวเชื่อมข้อมูลกับ sheet อื่น)' });
          errors.push({ row: rowNum, itemCode: itemCode || '(อัตโนมัติ)', errors: rowErrors });
          continue;
        }
        if (items.has(oldCode)) {
          rowErrors.push({ column: 'old_item_code', message: `รหัสสินค้าเก่า "${oldCode}" ซ้ำกับแถวก่อนหน้าใน sheet "${generalDef.name}"` });
          errors.push({ row: rowNum, itemCode: itemCode || '(อัตโนมัติ)', errors: rowErrors });
          continue;
        }
        if (!nameTh) {
          rowErrors.push({ column: 'item_name_th', message: 'จำเป็นต้องระบุชื่อสินค้า (ไทย)' });
        }

        let resolvedCategory = null;
        if (categoryCode) {
          resolvedCategory = categoryMap[categoryCode] || null;
          if (!resolvedCategory) rowErrors.push({ column: 'category_code', message: `ไม่พบหมวดหมู่สินค้า "${categoryCode}"` });
        }
        const brandCode = get('brand_code').toUpperCase();
        const resolvedBrand = brandCode ? brandMap[brandCode] || null : null;
        if (brandCode && !resolvedBrand) rowErrors.push({ column: 'brand_code', message: `ไม่พบยี่ห้อสินค้า "${brandCode}" (หรือหยุดใช้งาน)` });

        // รหัสสินค้าเก่าซ้ำกับที่มีอยู่ในระบบ
        let existsAs = null;
        if (existingOldCodes.has(oldCode.toUpperCase())) {
          const x = existingOldCodes.get(oldCode.toUpperCase());
          existsAs = { by: 'old_item_code', item_code: x.item_code, item_name_th: x.item_name_th, item_name_en: x.item_name_en };
        }

        // ไม่ระบุรหัสสินค้า และไม่มีรหัสอัตโนมัติ (ทั้งกลุ่ม/หมวดและระบบ) → ใช้รหัสสินค้าเก่าเป็นรหัสสินค้าใหม่
        const itemCodeFromOld = !itemCode && !(resolvedCategory?.is_auto_number ?? false) && !globalAutoNumber;
        if (itemCodeFromOld) itemCode = oldCode;

        if (!itemCode) {
          const categoryAuto = resolvedCategory?.is_auto_number ?? false;
          if (!categoryAuto && !globalAutoNumber) {
            rowErrors.push({ column: 'item_code', message: 'จำเป็นต้องระบุรหัสสินค้า (หมวดหมู่และระบบไม่ได้เปิดรหัสอัตโนมัติ)' });
          }
        } else if (itemCode.length > 30) {
          rowErrors.push({ column: itemCodeFromOld ? 'old_item_code' : 'item_code', message: itemCodeFromOld
            ? `รหัสสินค้าเก่า "${itemCode}" ยาวเกิน 30 ตัวอักษร ใช้เป็นรหัสสินค้าใหม่ไม่ได้ — กรุณาระบุรหัสสินค้า`
            : 'รหัสสินค้าต้องไม่เกิน 30 ตัวอักษร' });
        }
        if (itemCode) {
          const upper = itemCode.toUpperCase();
          if (existingNewCodes.has(upper) && !existsAs) {
            const x = existingNewCodes.get(upper);
            existsAs = { by: 'item_code', item_code: x.item_code, item_name_th: x.item_name_th, item_name_en: x.item_name_en };
          }
          if (newCodeRows.has(upper)) {
            rowErrors.push({ column: itemCodeFromOld ? 'old_item_code' : 'item_code', message: `รหัสสินค้า "${upper}" ซ้ำกับแถว ${newCodeRows.get(upper)} ในไฟล์` });
          } else {
            newCodeRows.set(upper, rowNum);
          }
        }

        const itemTypeRaw = get('item_type').toUpperCase();
        const itemType = itemTypeRaw || 'STOCK';
        if (itemTypeRaw && !ITEM_TYPES.includes(itemTypeRaw)) {
          rowErrors.push({ column: 'item_type', message: `ประเภทสินค้าต้องเป็นหนึ่งใน ${ITEM_TYPES.join(', ')}` });
        }

        const costingMethodRaw = get('costing_method').toUpperCase();
        const costingMethod = costingMethodRaw || 'AVG';
        if (costingMethodRaw && !COSTING_METHODS.includes(costingMethodRaw)) {
          rowErrors.push({ column: 'costing_method', message: `วิธีคำนวณต้นทุนต้องเป็นหนึ่งใน ${COSTING_METHODS.join(', ')}` });
        }

        // โหมดบัญชีของสินค้า (โหมดบัญชีแบบผสม) — ว่าง = ตามหมวดสินค้า → คลัง → ค่าตั้งต้น
        const accountingModeRaw = get('accounting_mode').toUpperCase();
        if (accountingModeRaw && !ACCOUNTING_MODES.includes(accountingModeRaw)) {
          rowErrors.push({ column: 'accounting_mode', message: `โหมดบัญชีต้องเป็นหนึ่งใน ${ACCOUNTING_MODES.join(', ')} หรือว่าง` });
        }

        const baseUomCode = get('base_uom_code').toUpperCase();
        let resolvedBaseUom = null;
        if (baseUomCode) {
          resolvedBaseUom = uomMap[baseUomCode] || null;
          if (!resolvedBaseUom) rowErrors.push({ column: 'base_uom_code', message: `ไม่พบหน่วยนับ "${baseUomCode}"` });
        }

        const defaultWarehouseCode = get('default_warehouse_code').toUpperCase();
        let resolvedDefaultWarehouse = null;
        if (defaultWarehouseCode) {
          resolvedDefaultWarehouse = warehouseMap[defaultWarehouseCode] || null;
          if (!resolvedDefaultWarehouse) rowErrors.push({ column: 'default_warehouse_code', message: `ไม่พบคลังสินค้า "${defaultWarehouseCode}"` });
        }

        const numField = (key, label, defaultVal) => {
          const str = get(key);
          if (!str) return defaultVal;
          const n = Number(str);
          if (isNaN(n) || n < 0) {
            rowErrors.push({ column: key, message: `${label} ต้องเป็นตัวเลขไม่ติดลบ` });
            return defaultVal;
          }
          return n;
        };
        const standardCost  = numField('standard_cost', 'ต้นทุนมาตรฐาน', 0);
        const minStockQty   = numField('min_stock_qty', 'สต็อกขั้นต่ำ', 0);
        const maxStockQty   = numField('max_stock_qty', 'สต็อกสูงสุด', 0);
        const reorderPoint  = numField('reorder_point', 'จุดสั่งซื้อ', 0);
        const shelfLifeStr  = get('shelf_life_days');
        let shelfLifeDays = null;
        if (shelfLifeStr) {
          const n = parseInt(shelfLifeStr, 10);
          if (isNaN(n) || n < 0) rowErrors.push({ column: 'shelf_life_days', message: 'อายุสินค้าต้องเป็นตัวเลขไม่ติดลบ' });
          else shelfLifeDays = n;
        }

        const isActiveStr = get('is_active');

        // ประเภทภาษี VAT ตั้งต้น — validate กับ cd_vat_rate จริงเหมือน category/uom/warehouse/account code อื่นๆ
        // เว้นว่างได้ = ใช้รหัสแรกที่เปิดใช้งานจริงใน cd_vat_rate เป็นค่า default (ไม่ hardcode 'VAT7' ตายตัว เพราะ
        // แต่ละบริษัทตั้งรหัส VAT ของตัวเองไม่เหมือนกัน — 'VAT7' อาจไม่มีอยู่จริงในระบบนี้เลยก็ได้) แต่ถ้ากรอกมาแล้ว
        // ไม่พบใน cd_vat_rate ต้อง error ชัดเจนเหมือนฟีลด์ lookup อื่น
        const defaultVatTypeRaw = get('default_vat_type').toUpperCase();
        const defaultVatType = defaultVatTypeRaw || firstActiveVatCode;
        if (defaultVatTypeRaw && !vatCodeSet.has(defaultVatTypeRaw)) {
          rowErrors.push({ column: 'default_vat_type', message: `ไม่พบประเภทภาษี VAT "${defaultVatTypeRaw}"` });
        } else if (!defaultVatTypeRaw && !firstActiveVatCode) {
          rowErrors.push({ column: 'default_vat_type', message: 'ยังไม่มีประเภทภาษี VAT ที่เปิดใช้งานในระบบ กรุณาตั้งค่าที่หน้าจอ VAT ก่อน' });
        }

        const item = {
          __rowNum: rowNum,
          __rowErrors: rowErrors,
          __existing: existsAs,
          item_code:              itemCode ? itemCode.toUpperCase() : null,
          category_code:          categoryCode || null,
          category_id:            resolvedCategory?.id || null,
          brand_code:             brandCode || null,
          brand_id:               resolvedBrand?.id || null,
          old_item_code:          oldCode || null,
          item_name_th:           nameTh,
          item_name_en:           get('item_name_en') || null,
          barcode:                get('barcode') || null,
          description:            get('description') || null,
          item_type:              itemType,
          base_uom_code:          baseUomCode || null,
          base_uom_id:            resolvedBaseUom?.id || null,
          costing_method:         costingMethod,
          accounting_mode:        ACCOUNTING_MODES.includes(accountingModeRaw) ? accountingModeRaw : null,
          standard_cost:          standardCost,
          shelf_life_days:        shelfLifeDays,
          default_warehouse_code: defaultWarehouseCode || null,
          default_warehouse_id:   resolvedDefaultWarehouse?.id || null,
          min_stock_qty:          minStockQty,
          max_stock_qty:          maxStockQty,
          reorder_point:          reorderPoint,
          default_vat_type:       defaultVatType,
          is_active:              isActiveStr ? parseBool(isActiveStr) : true,
          inventory_account_code: null, inventory_account_id: null,
          cogs_account_code:      null, cogs_account_id:      null,
          revenue_account_code:   null, revenue_account_id:   null,
          expense_account_code:   null, expense_account_id:   null,
          purchases_account_code: null, purchases_account_id: null,
          uom_conversions:        [],
          item_warehouses:        [],
          price_lines:            [],
        };
        item.is_purchase_item  = get('is_purchase_item')  ? parseBool(get('is_purchase_item'))  : true;
        item.is_sales_item     = get('is_sales_item')     ? parseBool(get('is_sales_item'))     : true;
        item.is_manufactured   = parseBool(get('is_manufactured'));
        item.is_lot_tracked    = parseBool(get('is_lot_tracked'));
        item.is_expiry_controlled = parseBool(get('is_expiry_controlled'));
        {
          const s = get('min_remaining_shelf_days');
          item.min_remaining_shelf_days = s ? Number(s) : null;
          if (s && (!Number.isInteger(Number(s)) || Number(s) < 0)) item.__rowErrors.push({ column: 'min_remaining_shelf_days', message: 'อายุคงเหลือขั้นต่ำต้องเป็นจำนวนเต็มไม่ติดลบ' });
          if ((item.is_expiry_controlled || s) && !item.is_lot_tracked) item.__rowErrors.push({ column: 'is_expiry_controlled', message: 'ควบคุมวันหมดอายุได้เฉพาะสินค้าที่ติดตาม Lot' });
        }
        // ค่าที่ยาวเกินช่องในฐานข้อมูล — แจ้งแทนการตัดทิ้งเงียบ ๆ (2027-01-02)
        for (const [k, max, th] of [['old_item_code', 30, 'รหัสสินค้าเก่า'], ['barcode', 50, 'บาร์โค้ด'], ['item_name_th', 200, 'ชื่อสินค้า (ไทย)'], ['item_name_en', 200, 'ชื่อสินค้า (อังกฤษ)']]) {
          if (String(get(k) || '').length > max) item.__rowErrors.push({ column: k, message: `${th}ยาวเกิน ${max} ตัวอักษร` });
        }
        // costing_method='SPECIFIC' (ต้นทุนเฉพาะเจาะจงตาม serial) ต้องติดตาม serial เสมอ
        item.is_serial_tracked = costingMethod === 'SPECIFIC' ? true : parseBool(get('is_serial_tracked'));

        items.set(oldCode, item);
        order.push(oldCode);
      }

      // helper: หา item จากรหัสเก่า ถ้าไม่พบให้บันทึก standalone error
      const findItem = (sheetDef, row, colIdx, rowNum) => {
        const oldItemCode = String(row[colIdx['old_item_code']] ?? '').trim();
        if (!oldItemCode) return null;
        const item = items.get(oldItemCode);
        if (!item) {
          errors.push({
            row: rowNum,
            itemCode: oldItemCode,
            errors: [{ column: sheetDef.name, message: `ไม่พบรหัสสินค้าเก่า "${oldItemCode}" ใน sheet "${generalDef.name}"` }],
          });
          return null;
        }
        return { item, oldItemCode };
      };

      // ── Sheet 2: หน่วยนับทางเลือก ────────────────────────────────────────
      for (let i = 0; i < uomConversions.rows.length; i++) {
        const row    = uomConversions.rows[i];
        const rowNum = uomConversions.rowNums[i];
        const found  = findItem(uomConvDef, row, uomConversions.colIdx, rowNum);
        if (!found) continue;
        const { item } = found;
        const get = (key) => String(row[uomConversions.colIdx[key]] ?? '').trim();

        const uomCode = get('uom_code').toUpperCase();
        if (!uomCode) {
          item.__rowErrors.push({ column: `${uomConvDef.name}: uom_code`, message: 'จำเป็นต้องระบุรหัสหน่วยนับ' });
          continue;
        }
        const uom = uomMap[uomCode];
        if (!uom) {
          item.__rowErrors.push({ column: `${uomConvDef.name}: uom_code`, message: `ไม่พบหน่วยนับ "${uomCode}"` });
          continue;
        }

        let conversionFactor = 1;
        const factorStr = get('conversion_factor');
        if (factorStr) {
          const n = Number(factorStr);
          if (isNaN(n) || n <= 0) {
            item.__rowErrors.push({ column: `${uomConvDef.name}: conversion_factor`, message: 'อัตราแปลงต้องเป็นตัวเลขมากกว่า 0' });
          } else {
            conversionFactor = n;
          }
        }

        item.uom_conversions.push({
          uom_id:               uom.id,
          uom_code:             uomCode,
          conversion_factor:    conversionFactor,
          barcode:               get('barcode') || null,
          is_purchase_default:   parseBool(get('is_purchase_default')),
          is_sales_default:      parseBool(get('is_sales_default')),
          is_production_default: parseBool(get('is_production_default')),
          is_count_default:      parseBool(get('is_count_default')),
          is_report_default:     parseBool(get('is_report_default')),
          allow_purchase:        get('allow_purchase') === '' ? true : parseBool(get('allow_purchase')),
          allow_sales:           get('allow_sales') === '' ? true : parseBool(get('allow_sales')),
          allow_production:      get('allow_production') === '' ? true : parseBool(get('allow_production')),
        });
      }

      // ── Sheet 3: คลังสินค้า ──────────────────────────────────────────────
      for (let i = 0; i < itemWarehouses.rows.length; i++) {
        const row    = itemWarehouses.rows[i];
        const rowNum = itemWarehouses.rowNums[i];
        const found  = findItem(itemWhDef, row, itemWarehouses.colIdx, rowNum);
        if (!found) continue;
        const { item } = found;
        const get = (key) => String(row[itemWarehouses.colIdx[key]] ?? '').trim();

        const warehouseCode = get('warehouse_code').toUpperCase();
        if (!warehouseCode) {
          item.__rowErrors.push({ column: `${itemWhDef.name}: warehouse_code`, message: 'จำเป็นต้องระบุรหัสคลังสินค้า' });
          continue;
        }
        const warehouse = warehouseMap[warehouseCode];
        if (!warehouse) {
          item.__rowErrors.push({ column: `${itemWhDef.name}: warehouse_code`, message: `ไม่พบคลังสินค้า "${warehouseCode}"` });
          continue;
        }

        const numField = (key, label) => {
          const str = get(key);
          if (!str) return 0;
          const n = Number(str);
          if (isNaN(n) || n < 0) {
            item.__rowErrors.push({ column: `${itemWhDef.name}: ${key}`, message: `${label} ต้องเป็นตัวเลขไม่ติดลบ` });
            return 0;
          }
          return n;
        };

        let defaultLocationId = null;
        const locationCode = get('location_code').toUpperCase();
        if (locationCode) {
          const loc = locationMap[`${warehouse.id}|${locationCode}`];
          if (!loc) {
            item.__rowErrors.push({ column: `${itemWhDef.name}: location_code`, message: `ไม่พบรหัสตำแหน่ง "${locationCode}" ในคลัง "${warehouseCode}"` });
          } else {
            defaultLocationId = loc.id;
          }
        }

        item.item_warehouses.push({
          warehouse_id:        warehouse.id,
          warehouse_code:      warehouseCode,
          min_stock_qty:       numField('min_stock_qty', 'สต็อกขั้นต่ำ'),
          max_stock_qty:       numField('max_stock_qty', 'สต็อกสูงสุด'),
          reorder_point:       numField('reorder_point', 'จุดสั่งซื้อ'),
          default_location_id: defaultLocationId,
          location_code:       defaultLocationId ? locationCode : null,
        });
      }

      // ── Sheet 4: บัญชี GL ────────────────────────────────────────────────
      for (let i = 0; i < glAccounts.rows.length; i++) {
        const row    = glAccounts.rows[i];
        const rowNum = glAccounts.rowNums[i];
        const found  = findItem(glAccountDef, row, glAccounts.colIdx, rowNum);
        if (!found) continue;
        const { item } = found;
        const get = (key) => String(row[glAccounts.colIdx[key]] ?? '').trim();

        const resolveAccount = (key, targetCodeField, targetIdField) => {
          const code = get(key).toUpperCase();
          if (!code) return;
          const acc = accountMap[code];
          if (!acc) {
            item.__rowErrors.push({ column: `${glAccountDef.name}: ${key}`, message: `ไม่พบรหัสบัญชี "${code}"` });
          } else if (!acc.is_normal_account) {
            item.__rowErrors.push({ column: `${glAccountDef.name}: ${key}`, message: `บัญชี "${code}" เป็นบัญชีหัว ลงรายการไม่ได้ — ใช้บัญชีย่อย` });
          } else {
            item[targetCodeField] = code;
            item[targetIdField]   = acc.id;
          }
        };
        resolveAccount('inventory_account_code', 'inventory_account_code', 'inventory_account_id');
        resolveAccount('cogs_account_code',      'cogs_account_code',      'cogs_account_id');
        resolveAccount('revenue_account_code',   'revenue_account_code',   'revenue_account_id');
        resolveAccount('expense_account_code',   'expense_account_code',   'expense_account_id');
        resolveAccount('purchases_account_code', 'purchases_account_code', 'purchases_account_id');
      }

      // ── Sheet 5: ตารางราคา (ตั้งราคาตั้งต้นให้สินค้าที่นำเข้าใหม่ ไม่ได้สร้างตารางราคาใหม่) ─────────────
      for (let i = 0; i < priceListRows.rows.length; i++) {
        const row    = priceListRows.rows[i];
        const rowNum = priceListRows.rowNums[i];
        const found  = findItem(priceListDef, row, priceListRows.colIdx, rowNum);
        if (!found) continue;
        const { item } = found;
        const get = (key) => String(row[priceListRows.colIdx[key]] ?? '').trim();

        const priceListCode = get('price_list_code').toUpperCase();
        if (!priceListCode) {
          item.__rowErrors.push({ column: `${priceListDef.name}: price_list_code`, message: 'จำเป็นต้องระบุรหัสตารางราคา' });
          continue;
        }
        const priceListRow = priceListMap[priceListCode];
        if (!priceListRow) {
          item.__rowErrors.push({ column: `${priceListDef.name}: price_list_code`, message: `ไม่พบตารางราคา "${priceListCode}"` });
          continue;
        }

        // หน่วยนับของบรรทัดราคา ถ้าระบุมาต้องเป็นหน่วยหลักหรือหนึ่งในหน่วยทางเลือกของสินค้านี้เท่านั้น (มิเรอร์การ
        // จำกัดตัวเลือกหน่วยนับในฟอร์มเพิ่ม/แก้ไขบรรทัดราคาของหน้าจอตารางราคา — ดู im_price_list_detail_widget.dart)
        let uomId = null;
        const uomCode = get('uom_code').toUpperCase();
        if (uomCode) {
          const uom = uomMap[uomCode];
          if (!uom) {
            item.__rowErrors.push({ column: `${priceListDef.name}: uom_code`, message: `ไม่พบหน่วยนับ "${uomCode}"` });
          } else if (uomCode !== item.base_uom_code && !item.uom_conversions.some(c => c.uom_id === uom.id)) {
            item.__rowErrors.push({ column: `${priceListDef.name}: uom_code`, message: `หน่วยนับ "${uomCode}" ไม่ใช่หน่วยหลักหรือหน่วยทางเลือกของสินค้านี้` });
          } else {
            uomId = uom.id;
          }
        }

        let minQty = 0;
        const minQtyStr = get('min_qty');
        if (minQtyStr) {
          const n = Number(minQtyStr);
          if (isNaN(n) || n < 0) item.__rowErrors.push({ column: `${priceListDef.name}: min_qty`, message: 'จำนวนขั้นต่ำต้องเป็นตัวเลขไม่ติดลบ' });
          else minQty = n;
        }

        let unitPriceFc = 0;
        const priceStr = get('unit_price_fc');
        if (!priceStr) {
          item.__rowErrors.push({ column: `${priceListDef.name}: unit_price_fc`, message: 'จำเป็นต้องระบุราคาต่อหน่วย' });
        } else {
          const n = Number(priceStr);
          if (isNaN(n) || n < 0) item.__rowErrors.push({ column: `${priceListDef.name}: unit_price_fc`, message: 'ราคาต่อหน่วยต้องเป็นตัวเลขไม่ติดลบ' });
          else unitPriceFc = n;
        }

        const priceTypeRaw = get('price_type').toUpperCase();
        const priceType = priceTypeRaw || 'STANDARD';
        if (priceTypeRaw && !PRICE_TYPES.includes(priceTypeRaw)) {
          item.__rowErrors.push({ column: `${priceListDef.name}: price_type`, message: `ชนิดราคาต้องเป็นหนึ่งใน ${PRICE_TYPES.join(', ')}` });
        }

        // วันที่มีผล — อ่านจากเซลล์ดิบ (ไม่ผ่าน get() ที่ String()-ify ทิ้งรูปแบบ Date object ของ Excel ไปแล้ว)
        let effectiveFrom = null, effectiveTo = null;
        const fromRaw = row[priceListRows.colIdx['effective_from']];
        const toRaw   = row[priceListRows.colIdx['effective_to']];
        if (String(fromRaw ?? '').trim()) {
          effectiveFrom = parseDateCell(fromRaw);
          if (!effectiveFrom) item.__rowErrors.push({ column: `${priceListDef.name}: effective_from`, message: 'รูปแบบวันที่ไม่ถูกต้อง' });
        }
        if (String(toRaw ?? '').trim()) {
          effectiveTo = parseDateCell(toRaw);
          if (!effectiveTo) item.__rowErrors.push({ column: `${priceListDef.name}: effective_to`, message: 'รูปแบบวันที่ไม่ถูกต้อง' });
        }
        if (effectiveFrom && effectiveTo && effectiveFrom > effectiveTo) {
          item.__rowErrors.push({ column: `${priceListDef.name}: effective_to`, message: 'วันที่มีผลถึงต้องไม่น้อยกว่าวันที่มีผลตั้งแต่' });
        }

        item.price_lines.push({
          price_list_id:   priceListRow.id,
          price_list_code: priceListCode,
          uom_id:           uomId,
          uom_code:         uomCode || null,
          min_qty:          minQty,
          unit_price_fc:    unitPriceFc,
          price_type:       priceType,
          effective_from:   effectiveFrom,
          effective_to:     effectiveTo,
        });
      }

      // ── ตรวจหน่วยนับ/คลังแบบเดียวกับตอนบันทึก (imUomConversionController.validateForItem) — เดิมผ่านขั้นตรวจแล้วไปล้มตอนนำเข้า (2027-01-02) ──
      {
        const DEF = [['is_purchase_default', 'allow_purchase', 'หน่วยซื้อตั้งต้น'], ['is_sales_default', 'allow_sales', 'หน่วยขายตั้งต้น'],
          ['is_production_default', 'allow_production', 'หน่วยผลิตตั้งต้น'], ['is_count_default', null, 'หน่วยตรวจนับตั้งต้น'], ['is_report_default', null, 'หน่วยรายงานตั้งต้น']];
        const fileBarcodes = new Map(); // barcode → old_item_code (ทั้งไฟล์)
        const allBarcodes = [];
        for (const code of order) {
          const it = items.get(code);
          for (const b of [it.barcode, ...it.uom_conversions.map(c => c.barcode)].filter(Boolean)) allBarcodes.push(String(b).trim());
        }
        const dbBarcodes = new Map();
        if (allBarcodes.length) {
          for (const r of (await req.dbPool.query(`
              SELECT x.barcode, i.item_code FROM (SELECT barcode, id AS item_id FROM im_item WHERE barcode = ANY($1::text[])
                UNION ALL SELECT barcode, item_id FROM im_uom_conversion WHERE barcode = ANY($1::text[])) x JOIN im_item i ON i.id = x.item_id`,
            [allBarcodes])).rows) dbBarcodes.set(r.barcode, r.item_code);
        }
        const sheetU = `${uomConvDef.name}`;
        for (const code of order) {
          const it = items.get(code);
          const seenU = new Set();
          for (const c of it.uom_conversions) {
            if (it.base_uom_id && c.uom_id === it.base_uom_id) it.__rowErrors.push({ column: `${sheetU}: uom_code`, message: `หน่วย ${c.uom_code} เป็นหน่วยหลักของสินค้าอยู่แล้ว ไม่ต้องเพิ่มเป็นหน่วยแปลง` });
            if (seenU.has(c.uom_id)) it.__rowErrors.push({ column: `${sheetU}: uom_code`, message: `หน่วย ${c.uom_code} ซ้ำในรายการหน่วยของสินค้า` });
            seenU.add(c.uom_id);
          }
          for (const [flag, allow, th] of DEF) {
            const marked = it.uom_conversions.filter(c => c[flag] === true);
            if (marked.length > 1) it.__rowErrors.push({ column: sheetU, message: `${th}ตั้งได้หน่วยเดียว (${marked.map(c => c.uom_code).join(', ')})` });
            for (const c of marked) if (allow && c[allow] === false) it.__rowErrors.push({ column: sheetU, message: `หน่วย ${c.uom_code} ไม่ได้อนุญาตให้ใช้ในงานนี้ ตั้งเป็น${th}ไม่ได้` });
          }
          const own = [it.barcode, ...it.uom_conversions.map(c => c.barcode)].filter(Boolean).map(b => String(b).trim());
          const dupOwn = own.find((b, i) => own.indexOf(b) !== i);
          if (dupOwn) it.__rowErrors.push({ column: 'barcode', message: `barcode ${dupOwn} ซ้ำกันในสินค้านี้` });
          for (const b of new Set(own)) {
            if (fileBarcodes.has(b) && fileBarcodes.get(b) !== code) it.__rowErrors.push({ column: 'barcode', message: `barcode ${b} ซ้ำกับสินค้า ${fileBarcodes.get(b)} ในไฟล์` });
            else fileBarcodes.set(b, code);
            if (dbBarcodes.has(b) && !it.__existing) it.__rowErrors.push({ column: 'barcode', message: `barcode ${b} ซ้ำกับสินค้า ${dbBarcodes.get(b)} ในระบบ` });
          }
          const seenW = new Set();
          for (const w of it.item_warehouses) {
            if (seenW.has(w.warehouse_id)) it.__rowErrors.push({ column: `${itemWhDef.name}: warehouse_code`, message: `คลัง ${w.warehouse_code} ซ้ำในสินค้านี้` });
            seenW.add(w.warehouse_id);
          }
        }
      }

      // ── สรุปผล ────────────────────────────────────────────────────────────
      const validatedRows = [];
      for (const code of order) {
        const item = items.get(code);
        if (item.price_lines.length > 1) {
          const pair = findPriceLineOverlap(item.price_lines);
          if (pair) {
            item.__rowErrors.push({
              column: priceListDef.name,
              message: `ตารางราคา "${pair[0].price_list_code}" มีสองบรรทัดราคา (จำนวนขั้นต่ำ ${pair[0].min_qty}) ที่ช่วงวันที่มีผลคาบเกี่ยวกัน`,
            });
          }
        }
        if (item.__existing) {
          existing.push({ row: item.__rowNum, old_item_code: item.old_item_code, item_code: item.item_code, item_name_th: item.item_name_th, ...{ exists: item.__existing } });
          continue;
        }
        if (item.__rowErrors.length > 0) {
          errors.push({ row: item.__rowNum, itemCode: item.old_item_code || item.item_code || '(อัตโนมัติ)', errors: item.__rowErrors });
        } else {
          delete item.__rowNum;
          delete item.__rowErrors;
          delete item.__existing;
          validatedRows.push(item);
        }
      }
      await planCodes(req.dbPool, validatedRows);

      res.json({
        totalRows: validatedRows.length + errors.length,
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
// POST /im_item/import/confirm  (JSON body { rows: [...] })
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
    await client.query('BEGIN');
    await client.query(`ALTER TABLE im_item ADD COLUMN IF NOT EXISTS is_code_auto_generated BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    await ensureImPriceListTable(client);
    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      const savepointName = `sp_row_${idx}`;
      await client.query(`SAVEPOINT ${savepointName}`);
      try {
        // รหัสเก่ามีอยู่แล้ว (มีผู้นำเข้าระหว่างตรวจกับยืนยัน) = ข้าม
        if (r.old_item_code && (await client.query(`SELECT 1 FROM im_item WHERE UPPER(old_item_code) = UPPER($1) LIMIT 1`, [r.old_item_code])).rows.length) {
          skipped++;
          await client.query(`RELEASE SAVEPOINT ${savepointName}`);
          continue;
        }
        // resolve รหัสสินค้า: ถ้าว่าง → ลองหมวดหมู่ → ลอง global
        const codeWasProvided = !!r.item_code;
        let finalCode = codeWasProvided ? r.item_code : null;
        if (!finalCode) {
          if (r.category_id) {
            finalCode = await generateNextCodeForCategory(client, r.category_id);
          }
          if (!finalCode) {
            finalCode = await generateNextCode(client);
          }
          if (!finalCode) {
            importErrors.push({ item_code: r.item_name_th, message: 'ไม่มีรหัสอัตโนมัติ — กรุณาระบุรหัสสินค้า' });
            await client.query(`RELEASE SAVEPOINT ${savepointName}`);
            continue;
          }
        }
        const isCodeAutoGenerated = !codeWasProvided;

        const result = await client.query(
          `INSERT INTO im_item
             (item_code, old_item_code, barcode, item_name_th, item_name_en, description, category_id,
              item_type, base_uom_id, costing_method, standard_cost,
              is_purchase_item, is_sales_item, is_manufactured, is_lot_tracked, is_serial_tracked,
              shelf_life_days, default_warehouse_id,
              min_stock_qty, max_stock_qty, reorder_point, default_vat_type,
              inventory_account_id, cogs_account_id, revenue_account_id, expense_account_id,
              is_active, is_code_auto_generated, created_by, updated_by, accounting_mode, purchases_account_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$29,$30,$31)
           ON CONFLICT (item_code) DO NOTHING
           RETURNING id`,
          [
            trunc(finalCode, 30), trunc(r.old_item_code, 30),
            trunc(r.barcode, 50), trunc(r.item_name_th, 200), trunc(r.item_name_en, 200), r.description || null,
            r.category_id || null,
            r.item_type || 'STOCK', r.base_uom_id || null, r.costing_method || 'AVG', r.standard_cost ?? 0,
            r.is_purchase_item ?? true, r.is_sales_item ?? true, r.is_manufactured ?? false,
            r.is_lot_tracked ?? false, r.is_serial_tracked ?? false,
            r.shelf_life_days || null, r.default_warehouse_id || null,
            r.min_stock_qty ?? 0, r.max_stock_qty ?? 0, r.reorder_point ?? 0, trunc(r.default_vat_type, 10) || null,
            r.inventory_account_id || null, r.cogs_account_id || null, r.revenue_account_id || null, r.expense_account_id || null,
            r.is_active !== undefined ? r.is_active : true,
            isCodeAutoGenerated,
            userName,
            r.accounting_mode || null, r.purchases_account_id || null,
          ]
        );
        if (result.rows.length && r.accounting_mode) {
          await logModeChange(client, { level: 'ITEM', refId: result.rows[0].id, oldMode: null, newMode: r.accounting_mode, changedBy: userName });
        }

        if (result.rows.length === 0) {
          skipped++;
          await client.query(`RELEASE SAVEPOINT ${savepointName}`);
          continue;
        }

        const newId = result.rows[0].id;
        if (r.brand_id) await client.query(`UPDATE im_item SET brand_id = $2 WHERE id = $1`, [newId, r.brand_id]);
        await imUomConversion.replaceForItem(client, newId, r.uom_conversions);
        // คุมวันหมดอายุ / อายุคงเหลือขั้นต่ำ (เฉพาะสินค้าติดตาม Lot) — ฟังก์ชันเดียวกับหน้าจอสินค้า
        await require('./imItemController').saveLotControl(client, newId, r);
        await imItemWarehouse.replaceForItem(client, newId, r.item_warehouses);

        for (const line of (r.price_lines || [])) {
          await client.query(
            `INSERT INTO im_price_list_detail
                (price_list_id, item_id, uom_id, min_qty, unit_price_fc, price_type, effective_from, effective_to, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`,
            [line.price_list_id, newId, line.uom_id || null, line.min_qty ?? 0, line.unit_price_fc ?? 0,
             line.price_type || 'STANDARD', line.effective_from || null, line.effective_to || null, userName]
          );
        }

        await client.query(`RELEASE SAVEPOINT ${savepointName}`);
        imported++;
      } catch (rowErr) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
        await client.query(`RELEASE SAVEPOINT ${savepointName}`);
        importErrors.push({ item_code: r.item_code || r.item_name_th, message: rowErr.message });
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
