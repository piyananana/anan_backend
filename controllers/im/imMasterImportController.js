// controllers/im/imMasterImportController.js — นำเข้าหมวดสินค้า และหน่วยนับ + อัตราแปลงมาตรฐาน (user 2027-01-02, project_import_review_2027_01)
//   ข้อมูลที่ต้องมีก่อนนำเข้าสินค้า — รูปแบบเดียวกับนำเข้าผังตำแหน่ง: template (JSON / Excel) → validate (ไม่เขียน) → confirm
//   รหัสที่มีอยู่แล้ว = ข้าม (ไม่แก้ของเดิม) และใช้เป็นหมวดแม่ / หน่วยอ้างอิงได้
//   GET  /im_master_import/:kind/template            kind = item_category | uom
//   GET  /im_master_import/:kind/template/download
//   POST /im_master_import/:kind/validate  (multipart file)
//   POST /im_master_import/:kind/confirm   { rows }
'use strict';
const XLSX = require('xlsx');
const multer = require('multer');
const { withEnSheets, isEnglishReq, labelRow, colWidths } = require('../../utils/importLabels');
const { normalizeMode, logModeChange, MODES } = require('../../utils/imAccountingMode');

const upload = multer({ storage: multer.memoryStorage() });
const YES = ['y', 'yes', 'true', '1', 'ใช่'];
const bool = (v, def) => { const s = String(v ?? '').trim().toLowerCase(); return s ? YES.includes(s) : def; };
const up = (v) => String(v ?? '').trim().toUpperCase();
const CATEGORY_TYPES = ['HEADER', 'CATEGORY'];
const UOM_DIMENSIONS = ['COUNT', 'WEIGHT', 'LENGTH', 'VOLUME', 'AREA', 'TIME'];
const SUFFIX_OK = /^$|^(YY|YYYY)(MM)?$/;
const ACC_KEYS = [
  ['inventory_account_code', 'inventory_account_id', 'บัญชีสินค้าคงเหลือ'],
  ['cogs_account_code', 'cogs_account_id', 'บัญชีต้นทุนขาย'],
  ['revenue_account_code', 'revenue_account_id', 'บัญชีรายได้'],
  ['expense_account_code', 'expense_account_id', 'บัญชีค่าใช้จ่าย'],
  ['purchases_account_code', 'purchases_account_id', 'บัญชีซื้อ (Periodic)'],
  ['variance_account_code', 'variance_account_id', 'บัญชีผลต่างต้นทุน'],
  ['wip_account_code', 'wip_account_id', 'บัญชีงานระหว่างทำ'],
];

const KINDS = {
  item_category: {
    titleTh: 'หมวดสินค้า', file: 'im_item_category_template.xlsx',
    sheets: [{
      key: 'categories', name: 'หมวดสินค้า',
      columns: [
        { key: 'category_code', label: 'รหัสหมวด', required: true, example: 'C01' },
        { key: 'parent_code', label: 'รหัสหมวดแม่ (ว่าง = ระดับบนสุด, ต้องเป็นชนิด HEADER)', required: false, example: 'H1' },
        { key: 'category_type', label: `ชนิด (${CATEGORY_TYPES.join('/')}; HEADER = หัวกลุ่ม, CATEGORY = หมวดที่ใช้กับสินค้า)`, required: true, example: 'CATEGORY' },
        { key: 'category_name_th', label: 'ชื่อหมวด (ไทย)', required: true, example: 'วัตถุดิบ' },
        { key: 'category_name_en', label: 'ชื่อหมวด (อังกฤษ)', required: false, example: 'Raw materials' },
        { key: 'accounting_mode', label: `โหมดบัญชีสินค้า (${MODES.join('/')}, ว่าง = ตามคลัง/ค่าตั้งต้น)`, required: false, example: '' },
        ...ACC_KEYS.map(([k, , th]) => ({ key: k, label: `รหัส${th} (เฉพาะชนิด CATEGORY)`, required: false, example: '' })),
        { key: 'is_auto_number', label: 'รันรหัสสินค้าอัตโนมัติตามหมวด (Y/N, ว่าง = N)', required: false, example: 'N' },
        { key: 'running_prefix', label: 'คำนำหน้ารหัสสินค้า (ว่าง = ITEM)', required: false, example: 'RM' },
        { key: 'running_separator', label: 'ตัวคั่น (ว่าง = -)', required: false, example: '-' },
        { key: 'running_suffix_date', label: 'ส่วนวันที่ (ว่าง / YY / YYMM / YYYY / YYYYMM)', required: false, example: '' },
        { key: 'running_length', label: 'จำนวนหลักเลขรัน (ว่าง = 4)', required: false, example: '4' },
        { key: 'is_active', label: 'ใช้งาน (Y/N, ว่าง = Y)', required: false, example: 'Y' },
      ],
    }],
  },
  uom: {
    titleTh: 'หน่วยนับ', file: 'im_uom_template.xlsx',
    sheets: [
      {
        key: 'uoms', name: 'หน่วยนับ',
        columns: [
          { key: 'uom_code', label: 'รหัสหน่วยนับ', required: true, example: 'BOX' },
          { key: 'uom_name_th', label: 'ชื่อหน่วย (ไทย)', required: true, example: 'กล่อง' },
          { key: 'uom_name_en', label: 'ชื่อหน่วย (อังกฤษ)', required: false, example: 'Box' },
          { key: 'uom_dimension', label: `ประเภทหน่วย (${UOM_DIMENSIONS.join('/')}, ว่าง = COUNT)`, required: false, example: 'COUNT' },
          { key: 'decimal_places', label: 'ทศนิยมของจำนวน (0-6, ว่าง = 0)', required: false, example: '0' },
          { key: 'is_active', label: 'ใช้งาน (Y/N, ว่าง = Y)', required: false, example: 'Y' },
        ],
      },
      {
        key: 'conversions', name: 'อัตราแปลงมาตรฐาน',
        columns: [
          { key: 'from_uom_code', label: 'จากหน่วย', required: true, example: 'DOZ' },
          { key: 'to_uom_code', label: 'เป็นหน่วย', required: true, example: 'PCS' },
          { key: 'conversion_factor', label: '1 จากหน่วย = กี่ เป็นหน่วย (มากกว่า 0)', required: true, example: '12' },
        ],
      },
    ],
  },
};

const kindOf = (req, res) => {
  const k = KINDS[req.params.kind];
  if (!k) res.status(404).json({ message: `ไม่รู้จักชนิดการนำเข้า "${req.params.kind}"` });
  return k;
};
const sheetsOf = (kind) => withEnSheets(`im_master_${kind}`, KINDS[kind].sheets);

// อ่าน sheet: แถวแรก = header (key), ข้ามแถวคำอธิบาย (ขึ้นต้นด้วย "(") และแถวว่าง
const readSheet = (wb, def, required) => {
  const ws = wb.Sheets[def.name] || (required && wb.Sheets[wb.SheetNames[0]]);
  if (!ws) return { present: false, rows: [] };
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  if (!aoa.length) return { present: false, rows: [] };
  const headers = aoa[0].map(h => String(h || '').trim());
  const missing = def.columns.filter(c => c.required && !headers.includes(c.key)).map(c => c.key);
  if (missing.length) throw Object.assign(new Error(`Sheet "${def.name}" ไม่ตรงตามเทมเพลต ขาดคอลัมน์: ${missing.join(', ')}`), { status: 400 });
  const idx = {}; headers.forEach((h, i) => { idx[h] = i; });
  const rows = [];
  for (let i = 1; i < aoa.length; i++) {
    const r = aoa[i];
    const get = (k) => (idx[k] === undefined ? '' : String(r[idx[k]] ?? '').trim());
    const first = String(r[0] ?? '').trim();
    if (first.startsWith('(') || r.every(c => String(c ?? '').trim() === '')) continue;
    rows.push({ rowNum: i + 1, get });
  }
  return { present: true, rows };
};

const refsOf = async (db, kind) => {
  if (kind === 'item_category') {
    const cats = (await db.query(`SELECT c.id, c.category_code AS code, c.category_name_th AS name_th, c.category_name_en AS name_en, c.category_type AS type,
        p.category_code AS parent_code FROM im_item_category c LEFT JOIN im_item_category p ON p.id = c.parent_id ORDER BY c.category_code`)).rows;
    const accounts = (await db.query(`SELECT account_code AS code, account_name_thai AS name_th, account_name_eng AS name_en FROM gl_account
        WHERE is_active AND is_normal_account ORDER BY account_code`)).rows;
    return { categories: cats, accounts };
  }
  const uoms = (await db.query(`SELECT uom_code AS code, uom_name_th AS name_th, uom_name_en AS name_en, uom_dimension AS dimension, decimal_places FROM im_uom ORDER BY uom_code`)).rows;
  const conv = (await db.query(`SELECT f.uom_code AS from_code, t.uom_code AS to_code, c.conversion_factor::float AS factor
      FROM im_uom_standard_conversion c JOIN im_uom f ON f.id = c.from_uom_id JOIN im_uom t ON t.id = c.to_uom_id ORDER BY 1, 2`)).rows;
  return { uoms, conversions: conv };
};

const getTemplate = async (req, res) => {
  const k = kindOf(req, res); if (!k) return;
  try { res.json({ kind: req.params.kind, sheets: sheetsOf(req.params.kind), refs: await refsOf(req.dbPool, req.params.kind) }); }
  catch (e) { res.status(500).json({ message: e.message }); }
};

const downloadTemplate = (req, res) => {
  const k = kindOf(req, res); if (!k) return;
  const en = isEnglishReq(req);
  const wb = XLSX.utils.book_new();
  for (const s of sheetsOf(req.params.kind)) {
    const ws = XLSX.utils.aoa_to_sheet([s.columns.map(c => c.key), labelRow(s.columns, en), s.columns.map(c => c.example ?? '')]);
    ws['!cols'] = colWidths(s.columns, en);
    XLSX.utils.book_append_sheet(wb, ws, s.name);
  }
  res.setHeader('Content-Disposition', `attachment; filename="${k.file}"`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
};

// ── หมวดสินค้า ─────────────────────────────────────────────────────────────
const validateCategories = async (db, sheet) => {
  const existing = new Map((await db.query(`SELECT id, category_code, category_type, level, is_active, category_name_th, category_name_en FROM im_item_category`)).rows
    .map(r => [up(r.category_code), r]));
  const accounts = new Map((await db.query(`SELECT id, account_code, is_active, is_normal_account FROM gl_account`)).rows.map(r => [up(r.account_code), r]));
  const errors = [], data = [], skipped = [];
  const inFile = new Map();
  for (const { rowNum, get } of sheet.rows) {
    const code = up(get('category_code'));
    if (code) inFile.set(code, (inFile.get(code) || 0) + 1);
  }
  const rows = [];
  for (const { rowNum, get } of sheet.rows) {
    const e = [];
    const code = up(get('category_code')), parent = up(get('parent_code')), type = up(get('category_type')) || 'CATEGORY';
    const nameTh = get('category_name_th');
    if (!code) e.push({ column: 'category_code', message: 'จำเป็นต้องระบุรหัสหมวด' });
    else if (code.length > 20) e.push({ column: 'category_code', message: 'รหัสหมวดยาวเกิน 20 ตัวอักษร' });
    else if (inFile.get(code) > 1) e.push({ column: 'category_code', message: `รหัสหมวด "${code}" ซ้ำกับแถวอื่นในไฟล์` });
    if (!CATEGORY_TYPES.includes(type)) e.push({ column: 'category_type', message: `ชนิดต้องเป็น ${CATEGORY_TYPES.join(' / ')}` });
    if (!nameTh) e.push({ column: 'category_name_th', message: 'จำเป็นต้องระบุชื่อหมวด (ไทย)' });
    if (parent && parent === code) e.push({ column: 'parent_code', message: 'หมวดแม่ต้องไม่ใช่ตัวเอง' });
    const modeRaw = up(get('accounting_mode'));
    if (modeRaw && !MODES.includes(modeRaw)) e.push({ column: 'accounting_mode', message: `โหมดบัญชีต้องเป็น ${MODES.join(' / ')}` });
    const accs = {};
    for (const [k, idKey, th] of ACC_KEYS) {
      const c = up(get(k));
      if (!c) { accs[idKey] = null; continue; }
      if (type === 'HEADER') { e.push({ column: k, message: `หัวกลุ่ม (HEADER) ไม่ใช้${th} — ตั้งที่หมวดชนิด CATEGORY` }); continue; }
      const a = accounts.get(c);
      if (!a) e.push({ column: k, message: `ไม่พบรหัสบัญชี "${c}"` });
      else if (!a.is_active) e.push({ column: k, message: `บัญชี "${c}" ปิดใช้งาน` });
      else if (!a.is_normal_account) e.push({ column: k, message: `บัญชี "${c}" เป็นหัวบัญชี ลงรายการไม่ได้` });
      else accs[idKey] = a.id;
    }
    if (get('running_separator').length > 5) e.push({ column: 'running_separator', message: 'ตัวคั่นยาวเกิน 5 ตัวอักษร' });
    if (get('running_prefix').length > 20) e.push({ column: 'running_prefix', message: 'คำนำหน้ายาวเกิน 20 ตัวอักษร' });
    const suffix = up(get('running_suffix_date'));
    if (!SUFFIX_OK.test(suffix)) e.push({ column: 'running_suffix_date', message: 'ส่วนวันที่ต้องว่าง หรือ YY / YYMM / YYYY / YYYYMM' });
    const lenStr = get('running_length');
    const len = lenStr ? Number(lenStr) : 4;
    if (!Number.isInteger(len) || len < 1 || len > 10) e.push({ column: 'running_length', message: 'จำนวนหลักเลขรันต้องเป็น 1-10' });
    rows.push({
      rowNum, e, code, parent: parent || null, type,
      r: {
        category_code: code, parent_code: parent || null, category_type: type, category_name_th: nameTh, category_name_en: get('category_name_en') || null,
        accounting_mode: modeRaw || null, ...accs,
        ...Object.fromEntries(ACC_KEYS.map(([k]) => [k, up(get(k)) || null])),
        is_auto_number: bool(get('is_auto_number'), false), running_prefix: get('running_prefix') || 'ITEM',
        running_separator: get('running_separator') === '' ? '-' : get('running_separator'), running_suffix_date: suffix, running_length: len,
        is_active: bool(get('is_active'), true),
      },
    });
  }
  // หมวดแม่: มีในระบบหรือในไฟล์ และต้องเป็นชนิด HEADER
  const fileByCode = new Map(rows.map(x => [x.code, x]));
  for (const x of rows) {
    if (!x.parent) continue;
    const p = fileByCode.get(x.parent), ex = existing.get(x.parent);
    const pType = p && !existing.has(x.parent) ? p.type : ex?.category_type;
    if (!p && !ex) x.e.push({ column: 'parent_code', message: `ไม่พบหมวดแม่ "${x.parent}" ในระบบหรือในไฟล์` });
    else if (pType !== 'HEADER') x.e.push({ column: 'parent_code', message: `หมวดแม่ "${x.parent}" ต้องเป็นชนิด HEADER` });
    else if (ex && ex.is_active === false) x.e.push({ column: 'parent_code', message: `หมวดแม่ "${x.parent}" ปิดใช้งาน` });
  }
  // วงวน
  const resolved = new Set(existing.keys());
  let progress = true;
  const pending = new Set(rows.filter(x => !x.e.length && !existing.has(x.code)).map(x => x.code));
  while (progress) {
    progress = false;
    for (const c of [...pending]) {
      const x = fileByCode.get(c);
      if (!x.parent || resolved.has(x.parent)) { resolved.add(c); pending.delete(c); progress = true; }
    }
  }
  for (const c of pending) fileByCode.get(c).e.push({ column: 'parent_code', message: 'การอ้างอิงหมวดแม่เป็นวงวน' });
  for (const x of rows) {
    if (x.e.length) { errors.push({ row: x.rowNum, itemCode: x.code || '-', errors: x.e }); continue; }
    const ex = existing.get(x.code);
    if (ex) skipped.push({ row: x.rowNum, code: x.code, name: ex.category_name_th, name_en: ex.category_name_en, type: ex.category_type });
    else data.push({ ...x.r, row: x.rowNum, sheet: 'categories' });
  }
  return { errors, data, existing: skipped };
};

const confirmCategories = async (client, rows, userName) => {
  let imported = 0, skipped = 0; const errs = [];
  const ids = new Map((await client.query(`SELECT id, category_code, level, category_type FROM im_item_category`)).rows.map(r => [up(r.category_code), r]));
  const todo = [...rows];
  let progress = true;
  while (todo.length && progress) {
    progress = false;
    for (let i = 0; i < todo.length; i++) {
      const r = todo[i];
      const code = up(r.category_code), parent = r.parent_code ? up(r.parent_code) : null;
      if (parent && !ids.has(parent)) continue;
      todo.splice(i--, 1); progress = true;
      if (ids.has(code)) { skipped++; continue; }
      await client.query('SAVEPOINT sp');
      try {
        const p = parent ? ids.get(parent) : null;
        if (p && p.category_type !== 'HEADER') throw new Error(`หมวดแม่ "${parent}" ต้องเป็นชนิด HEADER`);
        if (!CATEGORY_TYPES.includes(r.category_type)) throw new Error('ชนิดหมวดไม่ถูกต้อง');
        if (!String(r.category_name_th || '').trim()) throw new Error('จำเป็นต้องระบุชื่อหมวด (ไทย)');
        const accIds = ACC_KEYS.map(([, idKey]) => (r.category_type === 'CATEGORY' ? Number(r[idKey]) || null : null));
        if (accIds.some(Boolean)) {
          const ok = (await client.query(`SELECT count(*)::int n FROM gl_account WHERE id = ANY($1::int[]) AND is_active AND is_normal_account`, [accIds.filter(Boolean)])).rows[0].n;
          if (ok !== accIds.filter(Boolean).length) throw new Error('รหัสบัญชีต้องเป็นบัญชีที่ลงรายการได้และใช้งานอยู่');
        }
        const ins = (await client.query(`
          INSERT INTO im_item_category (category_code, category_name_th, category_name_en, parent_id, level, category_type,
             inventory_account_id, cogs_account_id, revenue_account_id, expense_account_id, purchases_account_id, variance_account_id, wip_account_id,
             is_active, is_auto_number, running_prefix, running_separator, running_suffix_date, running_length, running_next_number,
             created_by, updated_by, accounting_mode)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,1,$20,$20,$21) RETURNING id`,
          [code, String(r.category_name_th).trim().slice(0, 200), r.category_name_en ? String(r.category_name_en).slice(0, 200) : null,
           p ? p.id : null, p ? Number(p.level) + 1 : 1, r.category_type, ...accIds,
           r.is_active !== false, r.is_auto_number === true, String(r.running_prefix || 'ITEM').trim().slice(0, 20), r.running_separator ?? '-',
           SUFFIX_OK.test(String(r.running_suffix_date || '')) ? String(r.running_suffix_date || '') : '', Number(r.running_length) || 4,
           userName, normalizeMode(r.accounting_mode)])).rows[0];
        await logModeChange(client, { level: 'CATEGORY', refId: ins.id, oldMode: null, newMode: normalizeMode(r.accounting_mode), changedBy: userName });
        ids.set(code, { id: ins.id, level: p ? Number(p.level) + 1 : 1, category_type: r.category_type });
        await client.query('RELEASE SAVEPOINT sp');
        imported++;
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT sp'); await client.query('RELEASE SAVEPOINT sp');
        errs.push({ item_code: code, message: e.code === '23505' ? 'รหัสซ้ำกับที่มีอยู่' : e.message });
      }
    }
  }
  for (const r of todo) errs.push({ item_code: r.category_code, message: `ไม่พบหมวดแม่ "${r.parent_code}"` });
  return { imported, skipped, errors: errs };
};

// ── หน่วยนับ + อัตราแปลงมาตรฐาน ─────────────────────────────────────────────
const validateUoms = async (db, uSheet, cSheet) => {
  const existing = new Map((await db.query(`SELECT id, uom_code, uom_name_th, uom_name_en, uom_dimension FROM im_uom`)).rows.map(r => [up(r.uom_code), r]));
  const pairs = new Set((await db.query(`SELECT from_uom_id, to_uom_id FROM im_uom_standard_conversion`)).rows.map(r => `${r.from_uom_id}|${r.to_uom_id}`));
  const errors = [], data = [], skipped = [];
  const count = new Map();
  for (const { get } of uSheet.rows) { const c = up(get('uom_code')); if (c) count.set(c, (count.get(c) || 0) + 1); }
  const fileDim = new Map();
  for (const { rowNum, get } of uSheet.rows) {
    const e = [];
    const code = up(get('uom_code')), dim = up(get('uom_dimension')) || 'COUNT', decStr = get('decimal_places');
    const dec = decStr ? Number(decStr) : 0;
    if (!code) e.push({ column: 'uom_code', message: 'จำเป็นต้องระบุรหัสหน่วยนับ' });
    else if (code.length > 10) e.push({ column: 'uom_code', message: 'รหัสหน่วยนับยาวเกิน 10 ตัวอักษร' });
    else if (count.get(code) > 1) e.push({ column: 'uom_code', message: `รหัสหน่วย "${code}" ซ้ำกับแถวอื่นในไฟล์` });
    if (!get('uom_name_th')) e.push({ column: 'uom_name_th', message: 'จำเป็นต้องระบุชื่อหน่วย (ไทย)' });
    if (!UOM_DIMENSIONS.includes(dim)) e.push({ column: 'uom_dimension', message: `ประเภทหน่วยต้องเป็น ${UOM_DIMENSIONS.join(' / ')}` });
    if (!Number.isInteger(dec) || dec < 0 || dec > 6) e.push({ column: 'decimal_places', message: 'ทศนิยมต้องเป็นจำนวนเต็ม 0-6' });
    if (e.length) { errors.push({ row: rowNum, itemCode: code || '-', errors: e }); continue; }
    const ex = existing.get(code);
    if (ex) { skipped.push({ row: rowNum, code, name: ex.uom_name_th, name_en: ex.uom_name_en, type: ex.uom_dimension }); continue; }
    fileDim.set(code, dim);
    data.push({ sheet: 'uoms', row: rowNum, uom_code: code, uom_name_th: get('uom_name_th'), uom_name_en: get('uom_name_en') || null,
      uom_dimension: dim, decimal_places: dec, is_active: bool(get('is_active'), true) });
  }
  const seenPair = new Set();
  for (const { rowNum, get } of (cSheet?.rows || [])) {
    const e = [];
    const f = up(get('from_uom_code')), t = up(get('to_uom_code')), factor = Number(String(get('conversion_factor')).replace(/,/g, ''));
    const fDim = fileDim.get(f) || existing.get(f)?.uom_dimension, tDim = fileDim.get(t) || existing.get(t)?.uom_dimension;
    if (!f || !fDim) e.push({ column: 'from_uom_code', message: f ? `ไม่พบหน่วย "${f}" ในระบบหรือในไฟล์` : 'จำเป็นต้องระบุจากหน่วย' });
    if (!t || !tDim) e.push({ column: 'to_uom_code', message: t ? `ไม่พบหน่วย "${t}" ในระบบหรือในไฟล์` : 'จำเป็นต้องระบุเป็นหน่วย' });
    if (f && f === t) e.push({ column: 'to_uom_code', message: 'หน่วยต้นทางและปลายทางต้องไม่ใช่หน่วยเดียวกัน' });
    if (fDim && tDim && fDim !== tDim) e.push({ column: 'to_uom_code', message: `หน่วย ${f} และ ${t} เป็นคนละประเภท แปลงกันไม่ได้` });
    if (!Number.isFinite(factor) || factor <= 0 || factor >= 1e12) e.push({ column: 'conversion_factor', message: 'อัตราแปลงต้องมากกว่า 0' });
    const k = `${f}|${t}`;
    if (seenPair.has(k)) e.push({ column: 'from_uom_code', message: `คู่หน่วย ${f} → ${t} ซ้ำในไฟล์` });
    seenPair.add(k);
    if (e.length) { errors.push({ row: rowNum, itemCode: `${f || '-'} → ${t || '-'}`, sheet: 'conversions', errors: e }); continue; }
    const exF = existing.get(f), exT = existing.get(t);
    if (exF && exT && pairs.has(`${exF.id}|${exT.id}`)) { skipped.push({ row: rowNum, code: `${f} → ${t}`, name: '', type: 'conversion' }); continue; }
    data.push({ sheet: 'conversions', row: rowNum, from_uom_code: f, to_uom_code: t, conversion_factor: factor });
  }
  return { errors, data, existing: skipped };
};

const confirmUoms = async (client, rows, userName) => {
  let imported = 0, skipped = 0; const errs = [];
  for (const r of rows.filter(x => x.sheet === 'uoms')) {
    await client.query('SAVEPOINT sp');
    try {
      const code = up(r.uom_code);
      if ((await client.query(`SELECT 1 FROM im_uom WHERE UPPER(uom_code) = $1`, [code])).rowCount) { skipped++; await client.query('RELEASE SAVEPOINT sp'); continue; }
      if (!UOM_DIMENSIONS.includes(r.uom_dimension)) throw new Error('ประเภทหน่วยไม่ถูกต้อง');
      const dec = Number(r.decimal_places) || 0;
      if (dec < 0 || dec > 6) throw new Error('ทศนิยมต้องเป็น 0-6');
      await client.query(`INSERT INTO im_uom (uom_code, uom_name_th, uom_name_en, uom_dimension, decimal_places, is_active, created_by, updated_by)
                          VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`,
        [code, String(r.uom_name_th || '').trim().slice(0, 100), r.uom_name_en ? String(r.uom_name_en).slice(0, 100) : null, r.uom_dimension, dec, r.is_active !== false, userName]);
      await client.query('RELEASE SAVEPOINT sp');
      imported++;
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT sp'); await client.query('RELEASE SAVEPOINT sp');
      errs.push({ item_code: r.uom_code, message: e.message });
    }
  }
  const std = require('./imUomStandardConversionController');
  for (const r of rows.filter(x => x.sheet === 'conversions')) {
    await client.query('SAVEPOINT sp');
    try {
      const u = new Map((await client.query(`SELECT id, UPPER(uom_code) AS code FROM im_uom WHERE UPPER(uom_code) = ANY($1::text[])`, [[up(r.from_uom_code), up(r.to_uom_code)]])).rows.map(x => [x.code, x.id]));
      const f = u.get(up(r.from_uom_code)), t = u.get(up(r.to_uom_code)), factor = Number(r.conversion_factor);
      const err = await std.validate(client, f, t, factor);
      if (err) throw new Error(err);
      if ((await client.query(`SELECT 1 FROM im_uom_standard_conversion WHERE from_uom_id = $1 AND to_uom_id = $2`, [f, t])).rowCount) { skipped++; await client.query('RELEASE SAVEPOINT sp'); continue; }
      await client.query(`INSERT INTO im_uom_standard_conversion (from_uom_id, to_uom_id, conversion_factor, created_by, updated_by) VALUES ($1,$2,$3,$4,$4)`, [f, t, factor, userName]);
      await client.query('RELEASE SAVEPOINT sp');
      imported++;
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT sp'); await client.query('RELEASE SAVEPOINT sp');
      errs.push({ item_code: `${r.from_uom_code} → ${r.to_uom_code}`, message: e.code === '23505' ? 'คู่หน่วยนับนี้มีอัตราแปลงอยู่แล้ว' : e.message });
    }
  }
  return { imported, skipped, errors: errs };
};

const validateFile = [
  upload.single('file'),
  async (req, res) => {
    const k = kindOf(req, res); if (!k) return;
    if (!req.file) return res.status(400).json({ message: 'ไม่พบไฟล์' });
    let wb;
    try { wb = XLSX.read(req.file.buffer, { type: 'buffer' }); }
    catch (e) { return res.status(400).json({ message: 'ไม่สามารถอ่านไฟล์ได้: ' + e.message }); }
    try {
      const defs = KINDS[req.params.kind].sheets;
      const first = readSheet(wb, defs[0], true);
      if (!first.present || !first.rows.length) return res.status(400).json({ message: `ไม่พบข้อมูลใน sheet "${defs[0].name}"` });
      const out = req.params.kind === 'item_category'
        ? await validateCategories(req.dbPool, first)
        : await validateUoms(req.dbPool, first, readSheet(wb, defs[1], false));
      res.json({ ...out, totalRows: out.data.length + out.errors.length + out.existing.length });
    } catch (e) {
      res.status(e.status || 500).json({ message: e.message });
    }
  },
];

const confirmImport = async (req, res) => {
  const k = kindOf(req, res); if (!k) return;
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length) return res.status(400).json({ message: 'ไม่มีข้อมูลนำเข้า' });
  const userName = req.headers.username || null;
  const client = await req.dbPool.connect();
  try {
    await client.query('BEGIN');
    const out = req.params.kind === 'item_category' ? await confirmCategories(client, rows, userName) : await confirmUoms(client, rows, userName);
    await client.query('COMMIT');
    res.json(out);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(e.status || 500).json({ message: e.message });
  } finally { client.release(); }
};

module.exports = { getTemplate, downloadTemplate, validateFile, confirmImport };
