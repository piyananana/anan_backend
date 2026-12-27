// controllers/gl/glIncomeStatementController.js
// งบกำไรขาดทุน (user 2026-12-01, project_gl_reports_kit)
//   คอลัมน์: cur = งวดที่เลือก (ตั้งแต่..ถึง), ytd = ต้นปีถึงงวด "ถึง",
//            prev_cur / prev_ytd = ปีบัญชีก่อนหน้า ช่วงงวดลำดับเดียวกัน (null ถ้าไม่มีปีก่อน)
//   ไม่นับรายการปิดบัญชีสิ้นปี (gl_year_end_closing.step3_entry_id) — ไม่อย่างนั้นทั้งปีหลังปิดบัญชีจะเป็นศูนย์
//   เครื่องหมายตามหมวด: REVENUE = cr − dr, EXPENSE = dr − cr (บัญชีหักรายได้แสดงติดลบ)
//   พารามิเตอร์เดิม period_id = ต้นปีถึงงวดนั้น
const { httpStatus } = require('../../utils/httpStatus');
const { parseBranchIds, resolvePeriodRange } = require('../../utils/glReportRange');

const getIncomeStatement = async (req, res) => {
  const { fiscal_year_id } = req.query;
  const branchIds = parseBranchIds(req.query);
  if (!fiscal_year_id) return res.status(400).json({ error: 'fiscal_year_id is required' });

  const client = await req.dbPool.connect();
  try {
    const r = await resolvePeriodRange(client, req.query, 'ytd');
    if (!r) return res.status(400).json({ error: 'No periods found for this fiscal year' });
    if (r.error) return res.status(400).json({ error: r.error });
    const fi = r.normal.findIndex(p => p.id === r.from?.id);
    const ti = r.normal.findIndex(p => p.id === r.to?.id);
    const bucket = {}; // period_id → ['cur','ytd',...]
    const add = (ids, b) => ids.forEach(id => { (bucket[id] = bucket[id] || []).push(b); });
    add(r.rangeIds, 'cur');
    add(r.normal.slice(0, ti + 1).map(p => p.id), 'ytd');

    // ปีบัญชีก่อนหน้า: ปีล่าสุดที่สิ้นสุดก่อนปีนี้เริ่ม — เทียบงวดตามลำดับ
    const prevFy = (await client.query(
      `SELECT p.id, p.fy_code FROM gl_fiscal_year p, gl_fiscal_year c
        WHERE c.id = $1 AND p.year_end_date < c.year_start_date
        ORDER BY p.year_end_date DESC LIMIT 1`, [fiscal_year_id])).rows[0] || null;
    if (prevFy) {
      const pr = await resolvePeriodRange(client, { fiscal_year_id: prevFy.id }, 'ytd');
      if (pr && !pr.error) {
        add(pr.normal.slice(fi, ti + 1).map(p => p.id), 'prev_cur');
        add(pr.normal.slice(0, ti + 1).map(p => p.id), 'prev_ytd');
      }
    }
    const periodIds = Object.keys(bucket).map(Number);

    const accounts = (await client.query(`
      SELECT id, account_code, account_name_thai, account_name_eng, parent_id,
             is_normal_account, account_type, normal_balance
        FROM gl_account WHERE account_type IN ('REVENUE', 'EXPENSE')
       ORDER BY account_code ASC`)).rows;
    if (!accounts.length) return res.json({ rows: [], prev_fy_code: prevFy?.fy_code || null });

    const bal = (await client.query(`
      SELECT b.account_id, b.period_id, SUM(b.debit_amount) AS dr, SUM(b.credit_amount) AS cr
        FROM gl_balance_accum b
        JOIN gl_dim_combination c ON c.id = b.combo_id
        JOIN gl_account a ON a.id = b.account_id AND a.account_type IN ('REVENUE', 'EXPENSE')
       WHERE b.period_id = ANY($1::int[])
         AND ($2::int[] IS NULL OR c.branch_id = ANY($2::int[]))
       GROUP BY b.account_id, b.period_id`, [periodIds, branchIds])).rows;
    // รายการปิดบัญชีสิ้นปี (ล้างรายได้/ค่าใช้จ่าย) — หักออก
    const closing = (await client.query(`
      SELECT d.account_id, h.period_id, SUM(d.debit_lc) AS dr, SUM(d.credit_lc) AS cr
        FROM gl_year_end_closing y
        JOIN gl_entry_header h ON h.id = y.step3_entry_id AND h.status = 'Posted'
        JOIN gl_entry_detail d ON d.header_id = h.id
       WHERE h.period_id = ANY($1::int[])
         AND ($2::int[] IS NULL OR COALESCE(d.branch_id, h.branch_id) = ANY($2::int[]))
       GROUP BY d.account_id, h.period_id`, [periodIds, branchIds])).rows;

    const keys = ['cur', 'ytd', 'prev_cur', 'prev_ytd'];
    const accMap = {};
    accounts.forEach(a => { accMap[a.id] = { ...a, children: [], net: { cur: 0, ytd: 0, prev_cur: 0, prev_ytd: 0 } }; });
    accounts.forEach(a => { if (a.parent_id && accMap[a.parent_id]) accMap[a.parent_id].children.push(accMap[a.id]); });
    const put = (row, sign) => {
      const a = accMap[row.account_id];
      if (!a) return;
      const v = sign * (Number(row.dr) - Number(row.cr));
      for (const b of bucket[row.period_id] || []) a.net[b] += v;
    };
    bal.forEach(x => put(x, 1));
    closing.forEach(x => put(x, -1));

    // หัวบัญชี = ยอดของตัวเอง (ถ้ามีลงตรง ซึ่งไม่ควรเกิด) + บัญชีย่อย
    const roll = (n) => {
      if (n.is_normal_account) return;
      n.children.forEach(c => { roll(c); keys.forEach(k => { n.net[k] += c.net[k]; }); });
    };
    accounts.filter(a => !a.parent_id || !accMap[a.parent_id]).forEach(a => roll(accMap[a.id]));

    const rows = accounts.map(a => {
      const d = accMap[a.id];
      const s = d.account_type === 'REVENUE' ? -1 : 1;
      const v = {};
      keys.forEach(k => { v[k] = Math.abs(d.net[k]) < 0.0005 ? 0 : s * d.net[k]; });
      return {
        account_id: d.id,
        account_code: d.account_code,
        account_name_thai: d.account_name_thai,
        account_name_eng: d.account_name_eng,
        parent_id: d.parent_id,
        is_header: !d.is_normal_account,
        account_type: d.account_type,
        normal_balance: d.normal_balance,
        cur: v.cur,
        ytd: v.ytd,
        prev_cur: prevFy ? v.prev_cur : null,
        prev_ytd: prevFy ? v.prev_ytd : null,
        end_balance: v.ytd, // เดิม
      };
    });
    res.json({ rows, prev_fy_code: prevFy?.fy_code || null });
  } catch (err) {
    console.error('Income statement error:', err);
    res.status(httpStatus(err)).json({ error: err.message });
  } finally {
    client.release();
  }
};

module.exports = { getIncomeStatement };
