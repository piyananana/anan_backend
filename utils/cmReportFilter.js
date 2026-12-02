// utils/cmReportFilter.js — ตัวกรองบัญชีมาตรฐานของรายงาน CM (user 2026-12-02, project_cm_redesign_parts ส่วนที่ 1)
//   ใช้ร่วมกันทุกรายงาน (แบบเดียวกับ utils/arReportFilter.js / apReportFilter.js) — กรองที่ตัวบัญชี cm_bank_account
//   query: account_code_from, account_code_to, bank_account_ids (CSV; bank_account_id เดิมยังใช้ได้),
//          cm_types (CSV: BANK, PETTY_CASH — ว่าง = ทั้งสองประเภท; เดิมทุกรายงานเห็นเฉพาะ BANK),
//          bank_ids (CSV), branch_ids (CSV; สาขาของบัญชี), currency_codes (CSV; สกุลเงินของบัญชี)
const { ymd } = require('./dateUtil');

const ints = (v) => String(v ?? '').split(',').map(s => parseInt(s.trim(), 10)).filter(n => !Number.isNaN(n));
const strs = (v) => String(v ?? '').split(',').map(s => s.trim()).filter(Boolean);
const CM_TYPES = ['BANK', 'PETTY_CASH'];

/** เงื่อนไขของบัญชี (alias ba) — คืนรายการ SQL (ต่อด้วย AND); ใส่ ba.is_active เองที่ผู้เรียก */
function cmAccountFilters(q, params, ba = 'ba') {
  const out = [];
  const types = strs(q.cm_types).map(x => x.toUpperCase()).filter(x => CM_TYPES.includes(x));
  params.push(types.length ? types : CM_TYPES);
  out.push(`${ba}.cm_type = ANY($${params.length}::text[])`);
  const ids = ints(q.bank_account_ids ?? q.bank_account_id);
  if (ids.length) { params.push(ids); out.push(`${ba}.id = ANY($${params.length}::int[])`); }
  if (q.account_code_from) { params.push(q.account_code_from); out.push(`${ba}.account_code >= $${params.length}`); }
  if (q.account_code_to) { params.push(q.account_code_to); out.push(`${ba}.account_code <= $${params.length}`); }
  const banks = ints(q.bank_ids);
  if (banks.length) { params.push(banks); out.push(`${ba}.bank_id = ANY($${params.length}::int[])`); }
  const branches = ints(q.branch_ids ?? q.branch_id);
  if (branches.length) { params.push(branches); out.push(`${ba}.branch_id = ANY($${params.length}::int[])`); }
  const cur = strs(q.currency_codes ?? q.currency_code);
  if (cur.length) { params.push(cur); out.push(`${ba}.currency_code = ANY($${params.length}::text[])`); }
  return out;
}

/** รายชื่อบัญชีตามตัวกรอง (ใช้งานอยู่) */
async function cmFilteredAccounts(db, q, { extraWhere = '', extraCols = '', extraJoin = '' } = {}) {
  const params = [];
  const where = [`ba.is_active = TRUE`, ...cmAccountFilters(q, params)];
  if (extraWhere) where.push(extraWhere);
  const r = await db.query(`
    SELECT ba.id, ba.account_code, ba.account_name_th, ba.account_name_en, ba.currency_code, ba.cm_type, ba.branch_id,
           cb.short_name AS bank_short_name ${extraCols}
      FROM cm_bank_account ba
      LEFT JOIN cd_bank cb ON cb.id = ba.bank_id
      ${extraJoin}
     WHERE ${where.join(' AND ')}
     ORDER BY ba.account_code`, params);
  return r.rows;
}

// GET /cm_report/pending_drafts?date_from&date_to (หรือ as_of_date) + branch_ids
//   ธุรกรรม CM ที่ยังเป็นร่างในช่วง — ไม่อยู่ในยอดของรายงาน (หน้าจอแสดงเป็นตัวเลขเตือน)
const getPendingDrafts = async (req, res) => {
  try {
    const q = req.query;
    const params = [];
    const where = [`t.status = 'Draft'`];
    if (q.date_from) { params.push(q.date_from); where.push(`t.doc_date >= $${params.length}::date`); }
    const to = q.date_to || q.as_of_date;
    if (to) { params.push(to); where.push(`t.doc_date <= $${params.length}::date`); }
    const branches = ints(q.branch_ids ?? q.branch_id);
    if (branches.length) { params.push(branches); where.push(`t.branch_id = ANY($${params.length}::int[])`); }
    const r = await req.dbPool.query(`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(t.total_amount_lc), 0)::float8 AS amount, MIN(t.doc_date) AS first_date
        FROM cm_transaction t WHERE ${where.join(' AND ')}`, params);
    const row = r.rows[0];
    res.json({ count: row.count, amount: row.amount, first_date: row.first_date ? ymd(row.first_date) : null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

module.exports = { cmAccountFilters, cmFilteredAccounts, getPendingDrafts, ints, strs, CM_TYPES };
