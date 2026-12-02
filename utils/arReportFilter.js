// utils/arReportFilter.js — ตัวกรองลูกค้ามาตรฐานของรายงาน AR (user 2026-12-01, project_ar_redesign_parts)
//   ใช้ร่วมกันทุกรายงาน: ช่วงรหัสลูกค้า · กลุ่มลูกค้า (หลายกลุ่ม) · พนักงานขาย · หลายสาขา · หลายสกุลเงิน
//   query: customer_code_from, customer_code_to, customer_group_id (CSV), salesperson_id,
//          branch_ids (CSV; branch_id เดิมยังใช้ได้), currency_codes (CSV; currency_code เดิมยังใช้ได้)
const { arDocSalespersonSql, ensureArDocSalesperson } = require('./docSalesperson');
const { ymd } = require('./dateUtil');

const ints = (v) => String(v ?? '').split(',').map(s => parseInt(s.trim(), 10)).filter(n => !Number.isNaN(n));
const strs = (v) => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);

/**
 * เพิ่มเงื่อนไขลงใน params แล้วคืนรายการ SQL (ต่อด้วย AND)
 * @param q        req.query
 * @param params   อาร์เรย์พารามิเตอร์ของ query (ถูก push เพิ่ม)
 * @param opt.t    alias ของเอกสาร (ar_transaction) — null = รายงานระดับลูกค้า (ไม่มีสาขา/พนักงานขายของเอกสาร)
 * @param opt.c    alias ของลูกค้า (ar_customer)
 * @param opt.code คอลัมน์รหัสลูกค้า (ค่าตั้งต้น t.customer_code หรือ c.customer_code)
 * @param opt.salesperson 'doc' = พนักงานขายของเอกสาร, 'customer' = ของลูกค้า
 * @param opt.currency คอลัมน์สกุลเงิน (null = ไม่กรอง)
 * @param opt.branch   คอลัมน์สาขา (null = ไม่กรอง)
 */
function arReportFilters(q, params, opt = {}) {
  const t = opt.t === undefined ? 't' : opt.t;
  const c = opt.c || 'c';
  const code = opt.code || (t ? `${t}.customer_code` : `${c}.customer_code`);
  const branchCol = opt.branch === undefined ? (t ? `${t}.branch_id` : null) : opt.branch;
  const curCol = opt.currency === undefined ? (t ? `${t}.currency_code` : `${c}.currency_code`) : opt.currency;
  const sp = opt.salesperson || (t ? 'doc' : 'customer');
  const out = [];

  const branches = ints(q.branch_ids ?? q.branch_id);
  if (branchCol && branches.length) {
    params.push(branches);
    out.push(`${branchCol} = ANY($${params.length}::int[])`);
  }
  const groups = ints(q.customer_group_id);
  if (groups.length) {
    params.push(groups);
    out.push(`${c}.customer_group_id = ANY($${params.length}::int[])`);
  }
  if (q.salesperson_id) {
    params.push(parseInt(q.salesperson_id, 10));
    // พนักงานขายของเอกสาร (ไม่ใช่ของลูกค้า) — ใบรับชำระ/ลดหนี้นับตามใบขายที่ตัด
    out.push(sp === 'doc' && t ? arDocSalespersonSql(t, `$${params.length}`) : `${c}.salesperson_id = $${params.length}`);
  }
  if (q.customer_code_from) {
    params.push(q.customer_code_from);
    out.push(`${code} >= $${params.length}`);
  }
  if (q.customer_code_to) {
    params.push(q.customer_code_to);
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

// GET /ar_report/pending_drafts?date_from&date_to (หรือ as_of_date) + ตัวกรองมาตรฐาน
//   เอกสาร AR ที่ยังเป็นร่างในช่วง — ไม่อยู่ในยอดของรายงาน (หน้าจอแสดงเป็นตัวเลขเตือน)
const getPendingDrafts = async (req, res) => {
  try {
    await ensureArDocSalesperson(req.dbPool);
    const q = req.query;
    const params = [];
    const where = [`t.status = 'Draft'`, `d.sys_module = '11'`];
    if (q.date_from) { params.push(q.date_from); where.push(`t.doc_date >= $${params.length}::date`); }
    const to = q.date_to || q.as_of_date;
    if (to) { params.push(to); where.push(`t.doc_date <= $${params.length}::date`); }
    where.push(...arReportFilters(q, params));
    const r = await req.dbPool.query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(t.total_amount_lc), 0)::float8 AS amount,
             MIN(t.doc_date) AS first_date
        FROM ar_transaction t
        JOIN sa_module_document d ON d.id = t.doc_id
        LEFT JOIN ar_customer c ON c.id = t.customer_id
       WHERE ${where.join(' AND ')}`, params);
    const row = r.rows[0];
    res.json({ count: row.count, amount: row.amount, first_date: row.first_date ? ymd(row.first_date) : null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

module.exports = { arReportFilters, andJoin, getPendingDrafts, ints, strs };
