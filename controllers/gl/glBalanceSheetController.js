// controllers/gl/glBalanceSheetController.js
// งบดุล / งบแสดงฐานะการเงิน (user 2026-12-01, project_gl_reports_kit)
//   end_balance = ณ สิ้นงวด period_to_id (หรือ period_id เดิม; ว่าง = สิ้นปี) — สะสมจากงวดยกยอดถึงงวดนั้น
//   prev_end    = ณ สิ้นปีบัญชีก่อนหน้า (ทุกงวดของปีก่อน) — null ถ้าไม่มีปีก่อน
//   กำไร(ขาดทุน)สุทธิของปี (รายได้ − ค่าใช้จ่าย สะสมถึงงวด) แสดงที่บัญชีสรุปผลกำไรขาดทุน (gl_closing_config.income_summary_account_id)
//     ถ้าไม่ได้ตั้งบัญชีนี้ จะเพิ่มแถว "กำไร(ขาดทุน)สุทธิ" ใต้ส่วนของเจ้าของ (account_id = 0) เพื่อให้งบดุลสมดุล
//   เครื่องหมายตามหมวด: ASSET = dr − cr, LIABILITY/EQUITY = cr − dr (บัญชีหักแสดงติดลบ)
const { httpStatus } = require('../../utils/httpStatus');
const { parseBranchIds, resolvePeriodRange } = require('../../utils/glReportRange');
const { ymd } = require('../../utils/dateUtil');

/** ยอดสะสม (dr − cr) ต่อบัญชี ณ สิ้นงวด toId ของปี fyId (toId ว่าง = สิ้นปี) + กำไรสุทธิสะสม */
async function balancesAsOf(client, fyId, toId, branchIds) {
  const r = await resolvePeriodRange(client, { fiscal_year_id: fyId, ...(toId ? { period_to_id: toId } : {}) }, 'ytd');
  if (!r || r.error) return null;
  const ids = [...r.begIds, ...r.prevIds, ...r.rangeIds];
  const rows = (await client.query(`
    SELECT b.account_id, a.account_type, SUM(b.debit_amount - b.credit_amount) AS net
      FROM gl_balance_accum b
      JOIN gl_dim_combination c ON c.id = b.combo_id
      JOIN gl_account a ON a.id = b.account_id
     WHERE b.period_id = ANY($1::int[])
       AND ($2::int[] IS NULL OR c.branch_id = ANY($2::int[]))
     GROUP BY b.account_id, a.account_type`, [ids, branchIds])).rows;
  const raw = {};
  let plRaw = 0;
  for (const x of rows) {
    const v = Number(x.net);
    if (x.account_type === 'REVENUE' || x.account_type === 'EXPENSE') plRaw += v;
    else raw[x.account_id] = (raw[x.account_id] || 0) + v;
  }
  return { raw, netIncome: -plRaw, to: r.to };
}

const getBalanceSheet = async (req, res) => {
  const { fiscal_year_id } = req.query;
  const branchIds = parseBranchIds(req.query);
  if (!fiscal_year_id) return res.status(400).json({ error: 'fiscal_year_id is required' });

  const client = await req.dbPool.connect();
  try {
    const toId = req.query.period_to_id || req.query.period_id || null;
    const cur = await balancesAsOf(client, fiscal_year_id, toId, branchIds);
    if (!cur) return res.status(400).json({ error: 'No periods found for this fiscal year' });

    const prevFy = (await client.query(
      `SELECT p.id, p.fy_code, p.year_end_date FROM gl_fiscal_year p, gl_fiscal_year c
        WHERE c.id = $1 AND p.year_end_date < c.year_start_date
        ORDER BY p.year_end_date DESC LIMIT 1`, [fiscal_year_id])).rows[0] || null;
    const prev = prevFy ? await balancesAsOf(client, prevFy.id, null, branchIds) : null;

    const cfg = (await client.query(`SELECT income_summary_account_id FROM gl_closing_config LIMIT 1`)).rows[0];
    const incomeSummaryId = cfg?.income_summary_account_id || null;

    const accounts = (await client.query(`
      SELECT id, account_code, account_name_thai, account_name_eng, parent_id,
             is_normal_account, account_type, normal_balance
        FROM gl_account WHERE account_type IN ('ASSET', 'LIABILITY', 'EQUITY')
       ORDER BY account_code ASC`)).rows;
    const accMap = {};
    accounts.forEach(a => { accMap[a.id] = { ...a, children: [], cur: cur.raw[a.id] || 0, prev: prev ? (prev.raw[a.id] || 0) : 0 }; });
    accounts.forEach(a => { if (a.parent_id && accMap[a.parent_id]) accMap[a.parent_id].children.push(accMap[a.id]); });

    // กำไรสุทธิของปี → บัญชีสรุปผล (เครดิต = กำไร) ก่อนรวมยอดขึ้นหัวบัญชี
    const hasSummary = incomeSummaryId && accMap[incomeSummaryId];
    if (hasSummary) {
      accMap[incomeSummaryId].cur = -cur.netIncome;
      accMap[incomeSummaryId].prev = prev ? -prev.netIncome : 0;
    }
    const roll = (n) => {
      if (n.is_normal_account) return;
      n.children.forEach(c => { roll(c); n.cur += c.cur; n.prev += c.prev; });
    };
    accounts.filter(a => !a.parent_id || !accMap[a.parent_id]).forEach(a => roll(accMap[a.id]));

    const sign = (t, v) => (Math.abs(v) < 0.0005 ? 0 : (t === 'ASSET' ? v : -v));
    const rows = accounts.map(a => {
      const d = accMap[a.id];
      const isNet = hasSummary && d.id === incomeSummaryId;
      return {
        account_id: d.id,
        account_code: d.account_code,
        account_name_thai: isNet ? 'กำไร(ขาดทุน)สุทธิ' : d.account_name_thai,
        account_name_eng: isNet ? 'Net profit (loss)' : d.account_name_eng,
        is_net_income: !!isNet,
        parent_id: d.parent_id,
        is_header: !d.is_normal_account,
        account_type: d.account_type,
        normal_balance: d.normal_balance,
        end_balance: sign(d.account_type, d.cur),
        prev_end: prev ? sign(d.account_type, d.prev) : null,
      };
    });
    if (!hasSummary) {
      rows.push({
        account_id: 0, account_code: '', account_name_thai: 'กำไร(ขาดทุน)สุทธิ (ยังไม่ได้ตั้งบัญชีสรุปผล)',
        account_name_eng: 'Net profit (loss) (no income summary account set)', is_net_income: true, parent_id: null,
        is_header: false, account_type: 'EQUITY', normal_balance: 'CR',
        end_balance: sign('EQUITY', -cur.netIncome), prev_end: prev ? sign('EQUITY', -prev.netIncome) : null,
      });
    }
    res.json({
      rows,
      net_income: cur.netIncome,
      prev_net_income: prev ? prev.netIncome : null,
      prev_fy_code: prevFy?.fy_code || null,
      as_of: cur.to?.period_end_date ? ymd(cur.to.period_end_date) : null,
      prev_as_of: prevFy?.year_end_date ? ymd(prevFy.year_end_date) : null,
      income_summary_set: !!hasSummary,
    });
  } catch (err) {
    console.error('Balance sheet error:', err);
    res.status(httpStatus(err)).json({ error: err.message });
  } finally {
    client.release();
  }
};

module.exports = { getBalanceSheet };
