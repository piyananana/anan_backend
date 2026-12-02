// utils/apReportFilter.js — ตัวกรองผู้ขายมาตรฐานของรายงาน AP (user 2026-12-02, project_ap_redesign_parts ส่วนที่ 1)
//   ใช้ร่วมกันทุกรายงาน (แบบเดียวกับ utils/arReportFilter.js): ช่วงรหัสผู้ขาย · กลุ่มผู้ขาย (หลายกลุ่ม)
//   · ประเภทผู้ขาย (juristic/individual) · หลายสาขา · หลายสกุลเงิน
//   query: vendor_code_from, vendor_code_to, vendor_group_id (CSV), vendor_types (CSV),
//          branch_ids (CSV; branch_id เดิมยังใช้ได้), currency_codes (CSV; currency_code เดิมยังใช้ได้)
const { ymd } = require('./dateUtil');

const ints = (v) => String(v ?? '').split(',').map(s => parseInt(s.trim(), 10)).filter(n => !Number.isNaN(n));
const strs = (v) => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);

/**
 * เพิ่มเงื่อนไขลงใน params แล้วคืนรายการ SQL (ต่อด้วย AND)
 * @param q        req.query
 * @param params   อาร์เรย์พารามิเตอร์ของ query (ถูก push เพิ่ม)
 * @param opt.t    alias ของเอกสาร (ap_transaction) — null = รายงานระดับผู้ขาย (ไม่มีสาขาของเอกสาร)
 * @param opt.v    alias ของผู้ขาย (ap_vendor)
 * @param opt.code คอลัมน์รหัสผู้ขาย (ค่าตั้งต้น v.vendor_code)
 * @param opt.currency คอลัมน์สกุลเงิน (null = ไม่กรอง)
 * @param opt.branch   คอลัมน์สาขา (null = ไม่กรอง)
 */
function apReportFilters(q, params, opt = {}) {
  const t = opt.t === undefined ? 't' : opt.t;
  const v = opt.v || 'v';
  const code = opt.code || `${v}.vendor_code`;
  const branchCol = opt.branch === undefined ? (t ? `${t}.branch_id` : null) : opt.branch;
  const curCol = opt.currency === undefined ? (t ? `${t}.currency_code` : `${v}.currency_code`) : opt.currency;
  const out = [];

  const branches = ints(q.branch_ids ?? q.branch_id);
  if (branchCol && branches.length) {
    params.push(branches);
    out.push(`${branchCol} = ANY($${params.length}::int[])`);
  }
  const groups = ints(q.vendor_group_id);
  if (groups.length) {
    params.push(groups);
    out.push(`${v}.vendor_group_id = ANY($${params.length}::int[])`);
  }
  const types = strs(q.vendor_types).filter(x => x === 'juristic' || x === 'individual');
  if (types.length === 1) {
    // ผู้ขายที่ไม่ระบุประเภท นับเป็นนิติบุคคล (แบบเดียวกับรายงานภาษีหัก ณ ที่จ่าย)
    out.push(types[0] === 'individual' ? `${v}.vendor_type = 'individual'` : `COALESCE(${v}.vendor_type, 'juristic') <> 'individual'`);
  }
  if (q.vendor_code_from) {
    params.push(q.vendor_code_from);
    out.push(`${code} >= $${params.length}`);
  }
  if (q.vendor_code_to) {
    params.push(q.vendor_code_to);
    out.push(`${code} <= $${params.length}`);
  }
  const cur = strs(q.currency_codes ?? q.currency_code);
  if (curCol && cur.length) {
    params.push(cur);
    out.push(`${curCol} = ANY($${params.length}::text[])`);
  }
  return out;
}

const andJoin = (list) => (list.length ? 'AND ' + list.join('\n  AND ') : '');

// GET /ap_report/pending_drafts?date_from&date_to (หรือ as_of_date) + ตัวกรองมาตรฐาน
//   เอกสาร AP ที่ยังเป็นร่างในช่วง — ไม่อยู่ในยอดของรายงาน (หน้าจอแสดงเป็นตัวเลขเตือน)
const getPendingDrafts = async (req, res) => {
  try {
    const q = req.query;
    const params = [];
    const where = [`t.status = 'Draft'`, `d.sys_module = '21'`];
    if (q.date_from) { params.push(q.date_from); where.push(`t.doc_date >= $${params.length}::date`); }
    const to = q.date_to || q.as_of_date;
    if (to) { params.push(to); where.push(`t.doc_date <= $${params.length}::date`); }
    where.push(...apReportFilters(q, params));
    const r = await req.dbPool.query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(t.total_amount_lc), 0)::float8 AS amount,
             MIN(t.doc_date) AS first_date
        FROM ap_transaction t
        JOIN sa_module_document d ON d.id = t.doc_id
        LEFT JOIN ap_vendor v ON v.id = t.vendor_id
       WHERE ${where.join(' AND ')}`, params);
    const row = r.rows[0];
    res.json({ count: row.count, amount: row.amount, first_date: row.first_date ? ymd(row.first_date) : null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

module.exports = { apReportFilters, andJoin, getPendingDrafts, ints, strs };
