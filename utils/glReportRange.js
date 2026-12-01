// utils/glReportRange.js — ช่วงงวดและสาขาของรายงาน GL (user 2026-12-01, project_gl_reports_kit)
//   งวดแรกของปี = งวดยกยอด (period_number ต่ำสุด) ไม่นับเป็นงวดปกติ
//   เลือกงวด ตั้งแต่–ถึง: ยอดยกมา = งวดยกยอด + งวดปกติก่อน "ตั้งแต่", ยอดในช่วง = "ตั้งแต่".."ถึง"
//   รองรับพารามิเตอร์เดิม period_id (= ตั้งแต่ต้นปีถึงงวดนั้น แบบเดิมของงบทดลองคือเฉพาะงวดนั้น — ผู้เรียกเลือกเอง)

/** อ่าน branch_ids=1,2,3 (หรือ branch_id เดิม) → int[] หรือ null = ทุกสาขา */
function parseBranchIds(q) {
  const raw = q.branch_ids != null && q.branch_ids !== '' ? String(q.branch_ids) : (q.branch_id ? String(q.branch_id) : '');
  const ids = raw.split(',').map(s => parseInt(s, 10)).filter(n => Number.isInteger(n) && n > 0);
  return ids.length ? ids : null;
}

/**
 * คืน { periods, begPeriod, normal, from, to, begIds, prevIds, rangeIds }
 *   begIds  = งวดยกยอด
 *   prevIds = งวดปกติก่อน from
 *   rangeIds = งวดปกติ from..to
 * from/to ว่าง = ทั้งปี; period_id เดิม (legacyMode 'single' = เฉพาะงวดนั้น, 'ytd' = ต้นปีถึงงวดนั้น)
 */
async function resolvePeriodRange(db, q, legacyMode = 'single') {
  const pr = await db.query(
    `SELECT id, period_number, period_name, period_start_date, period_end_date, gl_status
       FROM gl_posting_period WHERE fiscal_year_id = $1 ORDER BY period_number ASC`,
    [q.fiscal_year_id]
  );
  const periods = pr.rows;
  if (!periods.length) return null;
  const begPeriod = periods[0];
  const normal = periods.slice(1);
  let fromId = q.period_from_id ? parseInt(q.period_from_id, 10) : null;
  let toId = q.period_to_id ? parseInt(q.period_to_id, 10) : null;
  if (!fromId && !toId && q.period_id) {
    toId = parseInt(q.period_id, 10);
    if (legacyMode === 'single') fromId = toId;
  }
  let fi = fromId ? normal.findIndex(p => p.id === fromId) : 0;
  let ti = toId ? normal.findIndex(p => p.id === toId) : normal.length - 1;
  if (fi < 0 || ti < 0) return { error: 'Period not found' };
  if (fi > ti) [fi, ti] = [ti, fi];
  return {
    periods,
    begPeriod,
    normal,
    from: normal[fi] || null,
    to: normal[ti] || null,
    begIds: [begPeriod.id],
    prevIds: normal.slice(0, fi).map(p => p.id),
    rangeIds: normal.slice(fi, ti + 1).map(p => p.id),
  };
}

/** GET /gl_report/pending_drafts — รายการบัญชีที่ยังเป็นร่าง (ยังไม่ผ่านรายการ) ในช่วงงวด/สาขาที่เลือก */
async function getPendingDrafts(req, res) {
  try {
    const r = await resolvePeriodRange(req.dbPool, req.query, 'ytd');
    if (!r || r.error) return res.json({ count: 0, debit: 0 });
    const ids = req.query.include_opening === 'true' ? [...r.begIds, ...r.prevIds, ...r.rangeIds] : r.rangeIds;
    const branchIds = parseBranchIds(req.query);
    const q = await req.dbPool.query(
      `SELECT COUNT(DISTINCT h.id)::int AS count, COALESCE(SUM(d.debit_lc), 0)::float AS debit
         FROM gl_entry_header h
         LEFT JOIN gl_entry_detail d ON d.header_id = h.id
        WHERE h.status = 'Draft' AND h.period_id = ANY($1::int[])
          AND ($2::int[] IS NULL OR h.branch_id = ANY($2::int[]))`,
      [ids, branchIds]
    );
    res.json(q.rows[0]);
  } catch (err) {
    console.error('getPendingDrafts', err);
    res.status(500).json({ error: err.message });
  }
}

module.exports = { parseBranchIds, resolvePeriodRange, getPendingDrafts };
