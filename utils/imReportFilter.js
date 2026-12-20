// utils/imReportFilter.js — ตัวกรองมาตรฐานของรายงาน IM (user 2026-12-02, project_im_redesign_parts ส่วนที่ 1)
//   ใช้ร่วมกันทุกรายงาน (แบบเดียวกับ utils/arReportFilter.js / cmReportFilter.js)
//   query สินค้า: item_code_from, item_code_to, item_ids (CSV), category_ids (CSV — รวมกลุ่มย่อยทั้งหมด),
//                item_types (CSV: STOCK, SERVICE, NON_STOCK), costing_methods (CSV: FIFO, AVG, SPECIFIC, STANDARD)
//   query คลัง/สาขา: warehouse_ids (CSV), branch_ids (CSV) — รายงานสต็อกใช้สาขาของคลัง, รายงานเอกสารใช้สาขาของเอกสาร
//   IM_STOCK_MOVES: รายการเคลื่อนไหวสต็อกที่มีผล (เอกสาร IM + ฝั่งปลายทางของการโอน + ยอดยกมาที่นำเข้า)
//   — แก้ 2026-12-02: ยอดยกมาที่นำเข้า (im_opening_balance_batch_detail) ไม่สร้างเอกสาร IM จึงหายจากรายงาน ณ วันที่ทุกตัว
const { ymd } = require('./dateUtil');
const { IM_EFFECTIVE_TX, IM_EFFECTIVE_DOC_NO } = require('../controllers/im/imEffectiveTxSql');

const ints = (v) => String(v ?? '').split(',').map(s => parseInt(s.trim(), 10)).filter(n => !Number.isNaN(n));
const strs = (v) => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);
const ITEM_TYPES = ['STOCK', 'SERVICE', 'NON_STOCK'];
const COSTING = ['FIFO', 'AVG', 'SPECIFIC', 'STANDARD'];

/** เงื่อนไขของสินค้า (alias it) — คืนรายการ SQL (ต่อด้วย AND) */
function imItemFilters(q, params, it = 'it') {
  const out = [];
  if (q.item_code_from) { params.push(q.item_code_from); out.push(`${it}.item_code >= $${params.length}`); }
  if (q.item_code_to) { params.push(q.item_code_to); out.push(`${it}.item_code <= $${params.length}`); }
  const ids = ints(q.item_ids ?? q.item_id);
  if (ids.length) { params.push(ids); out.push(`${it}.id = ANY($${params.length}::int[])`); }
  const cats = ints(q.category_ids ?? q.category_id);
  if (cats.length) {
    params.push(cats);
    out.push(`${it}.category_id IN (
        WITH RECURSIVE c AS (SELECT id FROM im_item_category WHERE id = ANY($${params.length}::int[])
                             UNION SELECT x.id FROM im_item_category x JOIN c ON x.parent_id = c.id)
        SELECT id FROM c)`);
  }
  const types = strs(q.item_types).map(s => s.toUpperCase()).filter(s => ITEM_TYPES.includes(s));
  if (types.length) { params.push(types); out.push(`${it}.item_type = ANY($${params.length}::text[])`); }
  const cm = strs(q.costing_methods ?? q.costing_method).map(s => s.toUpperCase()).filter(s => COSTING.includes(s));
  if (cm.length) { params.push(cm); out.push(`${it}.costing_method = ANY($${params.length}::text[])`); }
  // ยี่ห้อ (2026-12-20): brand_ids CSV — 0 = สินค้าที่ไม่ได้ระบุยี่ห้อ (ผู้เรียกต้อง ensureImItemBrandTable ก่อน)
  const brands = ints(q.brand_ids ?? q.brand_id);
  if (brands.length) {
    params.push(brands.filter(n => n > 0));
    out.push(brands.includes(0)
      ? `(${it}.brand_id = ANY($${params.length}::int[]) OR ${it}.brand_id IS NULL)`
      : `${it}.brand_id = ANY($${params.length}::int[])`);
  }
  return out;
}

/** เงื่อนไขคลัง + สาขาของคลัง (col = คอลัมน์รหัสคลัง) */
function imWarehouseFilters(q, params, col) {
  const out = [];
  const wh = ints(q.warehouse_ids ?? q.warehouse_id);
  if (wh.length) { params.push(wh); out.push(`${col} = ANY($${params.length}::int[])`); }
  const br = ints(q.branch_ids ?? q.branch_id);
  if (br.length) { params.push(br); out.push(`${col} IN (SELECT id FROM im_warehouse WHERE branch_id = ANY($${params.length}::int[]))`); }
  return out;
}

/** เงื่อนไขสาขาของเอกสาร (รายงานเอกสาร) */
function imDocBranchFilter(q, params, t = 't') {
  const br = ints(q.branch_ids ?? q.branch_id);
  if (!br.length) return [];
  params.push(br);
  return [`${t}.branch_id = ANY($${params.length}::int[])`];
}

/**
 * รายการเคลื่อนไหวสต็อกที่มีผล ถึงวันที่ $toParam (ใช้เป็น FROM (...) m)
 * คอลัมน์: txn_id, batch_id, doc_no, eff_date, doc_code, doc_name_thai, doc_name_eng, sys_doc_type,
 *          warehouse_id, location_id, item_id, qty, value, unit_cost, lot_no, serial_no, line_no, is_free, branch_id, source
 * source: 'IM' เอกสาร IM, 'TRF_IN' ฝั่งรับของการโอน, 'OPBAL' ยอดยกมาที่นำเข้า (sys_doc_type = 'OB')
 */
const IM_STOCK_MOVES = (toParam) => `(
    SELECT t.id AS txn_id, NULL::int AS batch_id, ${IM_EFFECTIVE_DOC_NO} AS doc_no, t.eff_date, d.doc_code, d.doc_name_thai, d.doc_name_eng,
           d.sys_doc_type, t.warehouse_id, dt.location_id, dt.item_id, dt.qty * t.sign AS qty, dt.total_value_lc * t.sign AS value,
           dt.unit_cost, dt.lot_no, dt.serial_no, dt.line_no, dt.is_free, t.branch_id, 'IM'::text AS source
      FROM ${IM_EFFECTIVE_TX} t
      JOIN sa_module_document d ON d.id = t.doc_id
      JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
     WHERE t.eff_date <= ${toParam}::date
    UNION ALL
    SELECT t.id, NULL::int, ${IM_EFFECTIVE_DOC_NO}, t.eff_date, d.doc_code, d.doc_name_thai, d.doc_name_eng,
           d.sys_doc_type, t.to_warehouse_id, dt.to_location_id, dt.item_id, -dt.qty * t.sign, -dt.total_value_lc * t.sign,
           dt.unit_cost, dt.lot_no, dt.serial_no, dt.line_no, dt.is_free, t.branch_id, 'TRF_IN'
      FROM ${IM_EFFECTIVE_TX} t
      JOIN sa_module_document d ON d.id = t.doc_id
      JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
     WHERE t.eff_date <= ${toParam}::date AND d.sys_doc_type = '70' AND t.to_warehouse_id IS NOT NULL
    UNION ALL
    SELECT NULL::int, b.id, 'OB-' || LPAD(b.id::text, 6, '0'), b.import_date, 'OB', 'ยอดยกมานำเข้า', 'Imported opening balance',
           'OB', od.warehouse_id, od.location_id, od.item_id, od.qty, ROUND(od.qty * od.unit_cost, 2),
           od.unit_cost, od.lot_no, od.serial_no, od.id, FALSE, w.branch_id, 'OPBAL'
      FROM im_opening_balance_batch b
      JOIN im_opening_balance_batch_detail od ON od.batch_id = b.id
      LEFT JOIN im_warehouse w ON w.id = od.warehouse_id
     WHERE b.reversed_at IS NULL AND od.replaced_by_batch_id IS NULL AND b.import_date <= ${toParam}::date
)`;

// ตารางยอดยกมาที่นำเข้าอาจยังไม่มีในฐานข้อมูลที่ไม่เคยนำเข้า — สร้างโครงว่างให้ IM_STOCK_MOVES ใช้ได้เสมอ
// แถวที่ถูกทับด้วยการตั้งยอดชุดหลัง (replaced_by_batch_id, 2026-12-03) ไม่นับ — ฐานข้อมูลเก่ายังไม่มีคอลัมน์นี้ จึงตรวจทุกครั้ง
const ensureOpeningTables = async (db) => {
  const r = (await db.query(`
    SELECT to_regclass('public.im_opening_balance_batch_detail') IS NOT NULL AS ok,
           EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'im_opening_balance_batch_detail' AND column_name = 'replaced_by_batch_id') AS col`)).rows[0];
  if (!r.ok || !r.col) await require('../controllers/im/imOpeningBalanceImportController').ensureImOpeningBalanceBatchTable(db);
};

// GET /im_report/pending_drafts?date_from&date_to (หรือ as_of_date) + branch_ids, warehouse_ids
//   เอกสาร IM ที่ยังเป็นร่างในช่วง — ไม่อยู่ในยอดของรายงาน (หน้าจอแสดงเป็นตัวเลขเตือน)
const getPendingDrafts = async (req, res) => {
  try {
    const q = req.query;
    const params = [];
    const where = [`t.status = 'Draft'`];
    if (q.date_from) { params.push(q.date_from); where.push(`t.doc_date >= $${params.length}::date`); }
    const to = q.date_to || q.as_of_date;
    if (to) { params.push(to); where.push(`t.doc_date <= $${params.length}::date`); }
    where.push(...imDocBranchFilter(q, params));
    const wh = ints(q.warehouse_ids);
    if (wh.length) { params.push(wh); where.push(`(t.warehouse_id = ANY($${params.length}::int[]) OR t.to_warehouse_id = ANY($${params.length}::int[]))`); }
    const r = await req.dbPool.query(`
      SELECT COUNT(*)::int AS count, MIN(t.doc_date) AS first_date FROM im_transaction t WHERE ${where.join(' AND ')}`, params);
    const row = r.rows[0];
    res.json({ count: row.count, amount: 0, first_date: row.first_date ? ymd(row.first_date) : null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

module.exports = { imItemFilters, imWarehouseFilters, imDocBranchFilter, IM_STOCK_MOVES, ensureOpeningTables, getPendingDrafts, ints, strs };
