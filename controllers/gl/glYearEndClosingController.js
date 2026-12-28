// controllers/gl/glYearEndClosingController.js
// Year-end closing: 6-step wizard

// ─── Helpers ─────────────────────────────────────────────────────────────────
const { httpStatus } = require('../../utils/httpStatus');
const { logReverse } = require('../../utils/reverseLog');

// เลขที่เอกสาร: ตัวสร้างกลาง ข้ามเลขที่ใช้แล้ว (utils/docNumber.js, user 2026-11-29)
const generateDocNo = (client, docId, date, branchId = null) => require('../../utils/docNumber').generateDocNo(client, docId, date, branchId);

// Insert a GL entry bypassing OPEN check (closing entries go into any period)
// gl_balance_accum is maintained by DB triggers on gl_entry_header/gl_entry_detail
// สาขา + มิติ (user-approved 2026-11-18): ขั้น 3/4/5 แยกยอดต่อชุด (สาขาของบรรทัด ว่าง = ของหัวรายการ + มิติ 1-5 ของบรรทัด)
// และลงบรรทัดที่ชุดนั้น — ยอดสะสมรายสาขา/มิติของบัญชีรายได้/ค่าใช้จ่ายปิดเป็นศูนย์ กำไรสะสมและยอดยกมามีสาขา/มิติครบ
// (ตัวอย่างในหน้าจอสรุปต่อบัญชี × สาขา) ถ้าทุกบรรทัดสาขาเดียวกัน หัวรายการได้สาขานั้นด้วย
const COMBO_KEYS = ['branch_id', 'dim1_id', 'dim2_id', 'dim3_id', 'dim4_id', 'dim5_id'];
const comboOf = (row) => Object.fromEntries(COMBO_KEYS.map(k => [k, row[k] ?? null]));
const comboKey = (row) => COMBO_KEYS.map(k => row[k] ?? '').join('|');
const createClosingEntry = async (client, { docId, docNo, docDate, periodId, description, details, createdBy }) => {
  const totalDebit  = details.reduce((s, d) => s + (Number(d.debit_lc)  || 0), 0);
  const totalCredit = details.reduce((s, d) => s + (Number(d.credit_lc) || 0), 0);
  const branchSet = new Set(details.map(d => d.branch_id ?? null));
  const headerBranch = branchSet.size === 1 ? [...branchSet][0] : null;

  const headerRes = await client.query(`
    INSERT INTO gl_entry_header
      (doc_id, doc_no, doc_date, posting_date, period_id, description,
       currency_id, exchange_rate, status,
       total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc, created_by, branch_id)
    VALUES ($1,$2,$3,$3,$4,$5, 1,1,'Posted', $6,$7,$6,$7,$8,$9)
    RETURNING id
  `, [docId, docNo, docDate, periodId, description, totalDebit, totalCredit, createdBy || 1, headerBranch]);
  const headerId = headerRes.rows[0].id;

  let lineNo = 1;
  for (const d of details) {
    await client.query(`
      INSERT INTO gl_entry_detail
        (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
         branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id)
      VALUES ($1,$2,$3,$4,$5,$6,$5,$6, $7,$8,$9,$10,$11,$12)
    `, [headerId, lineNo++, d.account_id, d.description || description, d.debit_lc || 0, d.credit_lc || 0,
        d.branch_id ?? null, d.dim1_id ?? null, d.dim2_id ?? null, d.dim3_id ?? null, d.dim4_id ?? null, d.dim5_id ?? null]);
  }

  return headerId;
};

// ─── Endpoints ────────────────────────────────────────────────────────────────

// หน้าจอปิดบัญชีแบบใหม่ (user 2026-12-01, project_gl_rest_screens_mock):
//   เลขที่เอกสารของขั้น 3/4/5 + กำไรสุทธิของปี (ไม่นับรายการปิดบัญชี) ส่งไปพร้อมข้อมูลการปิด
const CLOSING_EXTRA_SQL = `
  SELECT y.*,
         h3.doc_no AS step3_doc_no, to_char(h3.doc_date, 'YYYY-MM-DD') AS step3_doc_date, h3.total_debit_lc AS step3_total,
         h4.doc_no AS step4_doc_no, to_char(h4.doc_date, 'YYYY-MM-DD') AS step4_doc_date, h4.total_debit_lc AS step4_total,
         h5.doc_no AS step5_doc_no, to_char(h5.doc_date, 'YYYY-MM-DD') AS step5_doc_date, h5.total_debit_lc AS step5_total,
         nf.fy_code AS next_fy_code
    FROM gl_year_end_closing y
    LEFT JOIN gl_entry_header h3 ON h3.id = y.step3_entry_id
    LEFT JOIN gl_entry_header h4 ON h4.id = y.step4_entry_id
    LEFT JOIN gl_entry_header h5 ON h5.id = y.step5_entry_id
    LEFT JOIN gl_fiscal_year nf ON nf.id = y.next_fiscal_year_id`;

/** กำไร(ขาดทุน)สุทธิของปี = รายได้ − ค่าใช้จ่าย จากรายการที่ผ่านแล้ว ไม่นับรายการปิดบัญชีขั้น 3 */
const netIncomeOf = async (db, fyId, excludeEntryId) => {
  const r = await db.query(`
    SELECT COALESCE(SUM(d.credit_lc - d.debit_lc), 0) AS net
      FROM gl_entry_detail d
      JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
      JOIN gl_posting_period p ON p.id = h.period_id AND p.fiscal_year_id = $1
      JOIN gl_account a ON a.id = d.account_id
     WHERE a.account_type IN ('REVENUE', 'EXPENSE')
       AND ($2::int IS NULL OR h.id <> $2)`, [fyId, excludeEntryId || null]);
  return Number(r.rows[0].net);
};

const withExtra = async (db, id) => {
  const row = (await db.query(`${CLOSING_EXTRA_SQL} WHERE y.id = $1`, [id])).rows[0];
  if (row) row.net_income = await netIncomeOf(db, row.fiscal_year_id, row.step3_entry_id);
  return row;
};

// GET /gl_year_end_closing_list — ทุกปีบัญชี + สถานะการปิด (รายการปีด้านซ้ายของหน้าจอ)
const listClosings = async (req, res) => {
  try {
    const years = (await req.dbPool.query(`
      SELECT f.id AS fiscal_year_id, f.fy_code, f.description, f.is_active,
             to_char(f.year_start_date, 'YYYY-MM-DD') AS year_start_date,
             to_char(f.year_end_date, 'YYYY-MM-DD') AS year_end_date,
             c.id AS closing_id
        FROM gl_fiscal_year f
        LEFT JOIN LATERAL (SELECT id FROM gl_year_end_closing WHERE fiscal_year_id = f.id ORDER BY id DESC LIMIT 1) c ON TRUE
       ORDER BY f.year_start_date DESC`)).rows;
    for (const y of years) {
      y.closing = y.closing_id ? await withExtra(req.dbPool, y.closing_id) : null;
    }
    res.json(years);
  } catch (err) {
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

// GET /gl_year_end_closing/:fiscalYearId  — get or init closing session
const getOrInitClosing = async (req, res) => {
  const { fiscalYearId } = req.params;
  try {
    // L1: เดิมปีที่ไม่มีอยู่ไป INSERT ชน FK ได้ 500
    if (!/^d+$/.test(String(fiscalYearId))) return res.status(400).json({ message: 'รหัสปีบัญชีไม่ถูกต้อง' });
    const fy = await req.dbPool.query(`SELECT 1 FROM gl_fiscal_year WHERE id = $1`, [fiscalYearId]);
    if (!fy.rows.length) return res.status(404).json({ message: 'ไม่พบปีบัญชี' });
    let result = await req.dbPool.query(
      `SELECT * FROM gl_year_end_closing WHERE fiscal_year_id = $1 ORDER BY id DESC LIMIT 1`,
      [fiscalYearId]
    );
    if (result.rows.length === 0) {
      result = await req.dbPool.query(
        `INSERT INTO gl_year_end_closing (fiscal_year_id) VALUES ($1) RETURNING *`,
        [fiscalYearId]
      );
    }
    res.status(200).json(await withExtra(req.dbPool, result.rows[0].id));
  } catch (err) {
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

// POST /gl_year_end_closing/:id/undo/:step — ย้อนขั้นตอน 2-5 ก่อนล็อคปี (user 2026-12-01)
//   ทำได้เมื่อขั้นถัดไปยังไม่ทำ; ขั้น 3/4/5: รายการปิดบัญชีกลับเป็นร่าง (trigger ตัดยอดสะสม) แล้วเปลี่ยนเป็น Deleted
//   เก็บไว้ตรวจสอบ + บันทึกเหตุผลใน sa_document_reverse_log
const STEP_COLS = {
  2: { ok: 'step2_adjusting_ok', next: 'step3_closing_ok' },
  3: { ok: 'step3_closing_ok', entry: 'step3_entry_id', next: 'step4_transfer_ok' },
  4: { ok: 'step4_transfer_ok', entry: 'step4_entry_id', next: 'step5_carry_forward_ok' },
  5: { ok: 'step5_carry_forward_ok', entry: 'step5_entry_id', next: 'step6_lock_ok' },
};
const undoStep = async (req, res) => {
  const { id } = req.params;
  const step = Number(req.params.step);
  const reason = (req.body?.reason || '').trim();
  const userId = req.headers['userid'] || null;
  const cols = STEP_COLS[step];
  if (!cols) return res.status(400).json({ message: 'Only steps 2-5 can be undone' });
  if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผล' });

  const client = await req.dbPool.connect();
  try {
    await client.query('BEGIN');
    const closing = (await client.query(`SELECT * FROM gl_year_end_closing WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!closing) throw new Error('Closing session not found');
    if (closing.step6_lock_ok) throw new Error('ปีบัญชีถูกล็อคแล้ว ย้อนขั้นตอนไม่ได้');
    if (!closing[cols.ok]) throw new Error(`ขั้นที่ ${step} ยังไม่ได้ทำ`);
    if (closing[cols.next]) throw new Error(`ต้องย้อนขั้นที่ ${step + 1} ก่อน`);

    if (cols.entry && closing[cols.entry]) {
      const entryId = closing[cols.entry];
      const h = (await client.query(`SELECT id, doc_no, status FROM gl_entry_header WHERE id = $1 FOR UPDATE`, [entryId])).rows[0];
      if (h && h.status !== 'Deleted') {
        await client.query(`UPDATE gl_entry_header SET status = 'Draft', posted_by = NULL, posted_at = NULL, updated_by = $2, updated_at = NOW() WHERE id = $1`, [entryId, userId]);
        await client.query(`UPDATE gl_entry_header SET status = 'Deleted', updated_by = $2, updated_at = NOW() WHERE id = $1`, [entryId, userId]);
        await logReverse(client, {
          sysModule: '01', tableName: 'gl_entry_header', recordId: entryId,
          docNo: h.doc_no, fromStatus: h.status, toStatus: 'Deleted', reason: `ย้อนขั้นปิดบัญชีสิ้นปีที่ ${step}: ${reason}`, userId,
        });
      }
    }
    const extra = cols.entry ? `, ${cols.entry} = NULL` : '';
    const nextFy = step === 5 ? ', next_fiscal_year_id = NULL' : '';
    await client.query(`UPDATE gl_year_end_closing SET ${cols.ok} = FALSE${extra}${nextFy}, updated_at = NOW() WHERE id = $1`, [id]);
    await client.query('COMMIT');
    res.json(await withExtra(req.dbPool, id));
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(400).json({ message: err.message });
  } finally {
    client.release();
  }
};

// POST /gl_year_end_closing/:id/step1  — checklist validation
const runStep1 = async (req, res) => {
  const { id } = req.params;
  const pool = req.dbPool;
  try {
    const closingRes = await pool.query(`SELECT * FROM gl_year_end_closing WHERE id = $1`, [id]);
    const closing = closingRes.rows[0];
    const fyId = closing.fiscal_year_id;

    // Check unposted entries
    const unpostedRes = await pool.query(`
      SELECT COUNT(*) AS cnt FROM gl_entry_header h
      JOIN gl_posting_period p ON p.id = h.period_id
      WHERE p.fiscal_year_id = $1 AND h.status = 'Draft'
    `, [fyId]);
    const unpostedCount = Number(unpostedRes.rows[0].cnt);

    // Check balanced periods
    const unbalancedRes = await pool.query(`
      SELECT COUNT(*) AS cnt FROM gl_entry_header h
      JOIN gl_posting_period p ON p.id = h.period_id
      WHERE p.fiscal_year_id = $1 AND h.status = 'Posted'
        AND ABS(h.total_debit_lc - h.total_credit_lc) > 0.01
    `, [fyId]);
    const unbalancedCount = Number(unbalancedRes.rows[0].cnt);

    // คำเตือน (ไม่บังคับ): งวด GL ของปีที่ยังเปิด และงวดของโมดูลอื่นที่ยังเปิด (user 2026-12-01)
    //   คอลัมน์สถานะโมดูลมีไม่ครบทุกฐาน (เช่น cm_status) จึงอ่านจาก information_schema
    const statusCols = (await pool.query(`
      SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'gl_posting_period'
         AND column_name IN ('gl_status', 'ar_status', 'ap_status', 'im_status', 'cm_status')`)).rows.map(r => r.column_name);
    const openPeriods = {};
    for (const c of statusCols) {
      const r = await pool.query(
        `SELECT period_name FROM gl_posting_period
          WHERE fiscal_year_id = $1 AND COALESCE(${c}, 'OPEN') = 'OPEN' ORDER BY period_start_date`, [fyId]);
      openPeriods[c.replace('_status', '').toUpperCase()] = r.rows.map(x => x.period_name);
    }

    const step1Result = { unposted_count: unpostedCount, unbalanced_count: unbalancedCount, open_periods: openPeriods, checked_at: new Date().toISOString() };
    const ok = unpostedCount === 0 && unbalancedCount === 0;

    await pool.query(
      `UPDATE gl_year_end_closing SET step1_checklist_ok=$1, step1_result=$2, updated_at=NOW() WHERE id=$3`,
      [ok, JSON.stringify(step1Result), id]
    );

    res.status(200).json({ ok, ...step1Result });
  } catch (err) {
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

// GET /gl_year_end_closing/:id/step3/preview  — preview closing entries (revenue/expense → income summary)
const previewStep3 = async (req, res) => {
  const { id } = req.params;
  const pool = req.dbPool;
  try {
    const closingRes = await pool.query(`SELECT * FROM gl_year_end_closing WHERE id = $1`, [id]);
    const closing = closingRes.rows[0];
    const fyId = closing.fiscal_year_id;

    const configRes = await pool.query(`SELECT * FROM gl_closing_config LIMIT 1`);
    if (configRes.rows.length === 0) return res.status(400).json({ message: 'Closing config not set' });
    const config = configRes.rows[0];

    // Net balance per account (debit positive, credit negative) for Rev/Exp accounts
    const balRes = await pool.query(`
      SELECT
        a.id          AS account_id,
        a.account_code,
        a.account_name_thai, a.account_name_eng,
        a.account_type,
        COALESCE(d.branch_id, h.branch_id) AS branch_id, br.branch_code,
        COALESCE(SUM(d.debit_lc - d.credit_lc), 0) AS net_balance
      FROM gl_account a
      JOIN gl_entry_detail d ON d.account_id = a.id
      JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
      JOIN gl_posting_period p ON p.id = h.period_id AND p.fiscal_year_id = $1
      LEFT JOIN cd_branch br ON br.id = COALESCE(d.branch_id, h.branch_id)
      WHERE a.account_type = ANY($2::text[]) OR a.account_type = ANY($3::text[])
      GROUP BY a.id, a.account_code, a.account_name_thai, a.account_name_eng, a.account_type, COALESCE(d.branch_id, h.branch_id), br.branch_code
      HAVING ABS(SUM(d.debit_lc - d.credit_lc)) > 0.001
      ORDER BY a.account_code, br.branch_code NULLS FIRST
    `, [fyId, config.revenue_account_types, config.expense_account_types]);

    res.status(200).json(balRes.rows);
  } catch (err) {
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

// POST /gl_year_end_closing/:id/step3/confirm  — create closing entry
const confirmStep3 = async (req, res) => {
  const { id } = req.params;
  const { doc_date, created_by } = req.body;
  const pool = req.dbPool;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const closingRes = await client.query(`SELECT * FROM gl_year_end_closing WHERE id = $1`, [id]);
    const closing = closingRes.rows[0];
    if (closing.step3_closing_ok) throw new Error('Step 3 already completed');
    const fyId = closing.fiscal_year_id;

    const configRes = await client.query(`SELECT * FROM gl_closing_config LIMIT 1`);
    if (configRes.rows.length === 0) throw new Error('Closing config not set');
    const config = configRes.rows[0];

    // Get last period of fiscal year for the closing entry
    const periodRes = await client.query(`
      SELECT id FROM gl_posting_period
      WHERE fiscal_year_id = $1
      ORDER BY period_end_date DESC LIMIT 1
    `, [fyId]);
    if (periodRes.rows.length === 0) throw new Error('No posting periods found');
    const closingPeriodId = periodRes.rows[0].id;

    // Calculate net balances for revenue and expense accounts
    const balRes = await client.query(`
      SELECT
        a.id AS account_id, a.account_type, COALESCE(d.branch_id, h.branch_id) AS branch_id, d.dim1_id, d.dim2_id, d.dim3_id, d.dim4_id, d.dim5_id,
        COALESCE(SUM(d.debit_lc - d.credit_lc), 0) AS net_balance
      FROM gl_account a
      JOIN gl_entry_detail d ON d.account_id = a.id
      JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
      JOIN gl_posting_period p ON p.id = h.period_id AND p.fiscal_year_id = $1
      WHERE a.account_type = ANY($2::text[]) OR a.account_type = ANY($3::text[])
      GROUP BY a.id, a.account_type, COALESCE(d.branch_id, h.branch_id), d.dim1_id, d.dim2_id, d.dim3_id, d.dim4_id, d.dim5_id
      HAVING ABS(SUM(d.debit_lc - d.credit_lc)) > 0.001
    `, [fyId, config.revenue_account_types, config.expense_account_types]);

    if (balRes.rows.length === 0) throw new Error('No revenue/expense balances to close');

    // Build entry details: reverse each (account × combo) balance to bring to zero
    const details = [];
    const summaryByCombo = new Map(); // comboKey → { combo, amt } (+ = credit to income summary)
    const r2 = (n) => Math.round(n * 100) / 100;

    for (const row of balRes.rows) {
      const net = Number(row.net_balance);
      const combo = comboOf(row);
      const k = comboKey(row);
      // To close: entry opposite of current balance
      if (net > 0) {
        // Debit balance → credit to close
        details.push({ account_id: row.account_id, ...combo, debit_lc: 0, credit_lc: net });
      } else if (net < 0) {
        // Credit balance → debit to close
        details.push({ account_id: row.account_id, ...combo, debit_lc: -net, credit_lc: 0 });
      }
      if (net !== 0) {
        if (!summaryByCombo.has(k)) summaryByCombo.set(k, { combo, amt: 0 });
        summaryByCombo.get(k).amt -= net; // debit balance → income summary gets debit, credit → credit
      }
    }

    // Income summary account receives the net of each combo
    // > 0 = net credit (profit) → credit income summary; < 0 = net debit (loss) → debit income summary
    for (const { combo, amt } of summaryByCombo.values()) {
      const v = r2(amt);
      if (v > 0) details.push({ account_id: config.income_summary_account_id, ...combo, debit_lc: 0, credit_lc: v });
      else if (v < 0) details.push({ account_id: config.income_summary_account_id, ...combo, debit_lc: -v, credit_lc: 0 });
    }

    // Generate doc no
    let docNo = 'CLOSE-AUTO';
    if (config.closing_doc_id) {
      docNo = await generateDocNo(client, config.closing_doc_id, doc_date) || docNo;
    }

    const entryId = await createClosingEntry(client, {
      docId: config.closing_doc_id || 1,
      docNo,
      docDate: doc_date,
      periodId: closingPeriodId,
      description: 'ปิดบัญชีรายได้และค่าใช้จ่าย',
      details,
      createdBy: created_by,
    });

    await client.query(
      `UPDATE gl_year_end_closing SET step3_closing_ok=TRUE, step3_entry_id=$1, updated_at=NOW() WHERE id=$2`,
      [entryId, id]
    );

    await client.query('COMMIT');
    res.status(200).json({ ok: true, entry_id: entryId, doc_no: docNo });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(httpStatus(err)).json({ message: err.message });
  } finally {
    client.release();
  }
};

// GET /gl_year_end_closing/:id/step4/preview  — preview net income transfer to retained earnings
const previewStep4 = async (req, res) => {
  const { id } = req.params;
  const pool = req.dbPool;
  try {
    const closingRes = await pool.query(`SELECT * FROM gl_year_end_closing WHERE id = $1`, [id]);
    const closing = closingRes.rows[0];
    if (!closing.step3_closing_ok) return res.status(400).json({ message: 'Complete step 3 first' });

    const configRes = await pool.query(`SELECT * FROM gl_closing_config LIMIT 1`);
    const config = configRes.rows[0];

    // Net balance of income summary account
    const balRes = await pool.query(`
      SELECT COALESCE(SUM(d.debit_lc - d.credit_lc), 0) AS net_balance
      FROM gl_entry_detail d
      JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
      JOIN gl_posting_period p ON p.id = h.period_id AND p.fiscal_year_id = $1
      WHERE d.account_id = $2
    `, [closing.fiscal_year_id, config.income_summary_account_id]);
    // แยกต่อสาขา (โอนเข้ากำไรสะสมแยกตามสาขา)
    const byBranch = (await pool.query(`
      SELECT COALESCE(d.branch_id, h.branch_id) AS branch_id, br.branch_code, SUM(d.debit_lc - d.credit_lc) AS net_balance
      FROM gl_entry_detail d
      JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
      JOIN gl_posting_period p ON p.id = h.period_id AND p.fiscal_year_id = $1
      LEFT JOIN cd_branch br ON br.id = COALESCE(d.branch_id, h.branch_id)
      WHERE d.account_id = $2
      GROUP BY 1, 2 HAVING ABS(SUM(d.debit_lc - d.credit_lc)) > 0.001 ORDER BY 2 NULLS FIRST
    `, [closing.fiscal_year_id, config.income_summary_account_id])).rows
      .map(r => ({ branch_id: r.branch_id, branch_code: r.branch_code || '', net_income: -Number(r.net_balance) }));

    // netIncome = debit - credit of income summary:
    //   < 0 = credit balance = PROFIT   → display as positive
    //   > 0 = debit  balance = LOSS     → display as negative
    const netIncome = Number(balRes.rows[0].net_balance);

    res.status(200).json({
      income_summary_account_id: config.income_summary_account_id,
      retained_earnings_account_id: config.retained_earnings_account_id,
      net_income: -netIncome,  // positive = profit, negative = loss
      by_branch: byBranch,
    });
  } catch (err) {
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

// POST /gl_year_end_closing/:id/step4/confirm  — transfer net income to retained earnings
const confirmStep4 = async (req, res) => {
  const { id } = req.params;
  const { doc_date, created_by } = req.body;
  const pool = req.dbPool;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const closingRes = await client.query(`SELECT * FROM gl_year_end_closing WHERE id = $1`, [id]);
    const closing = closingRes.rows[0];
    if (!closing.step3_closing_ok) throw new Error('Complete step 3 first');
    if (closing.step4_transfer_ok) throw new Error('Step 4 already completed');

    const configRes = await client.query(`SELECT * FROM gl_closing_config LIMIT 1`);
    const config = configRes.rows[0];

    const periodRes = await client.query(`
      SELECT id FROM gl_posting_period
      WHERE fiscal_year_id = $1
      ORDER BY period_end_date DESC LIMIT 1
    `, [closing.fiscal_year_id]);
    const closingPeriodId = periodRes.rows[0].id;

    // Net balance of income summary account (after step 3) per branch
    const balRes = await client.query(`
      SELECT COALESCE(d.branch_id, h.branch_id) AS branch_id, d.dim1_id, d.dim2_id, d.dim3_id, d.dim4_id, d.dim5_id, COALESCE(SUM(d.debit_lc - d.credit_lc), 0) AS net_balance
      FROM gl_entry_detail d
      JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
      JOIN gl_posting_period p ON p.id = h.period_id AND p.fiscal_year_id = $1
      WHERE d.account_id = $2
      GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1 NULLS FIRST, 2, 3, 4, 5, 6
    `, [closing.fiscal_year_id, config.income_summary_account_id]);

    // netIncome = SUM(debit_lc - credit_lc) of income summary account
    //   < 0 = credit balance = PROFIT  (revenue > expense)
    //   > 0 = debit  balance = LOSS    (expense > revenue)
    const netIncome = balRes.rows.reduce((s, r) => s + Number(r.net_balance), 0);
    const details = [];
    for (const r of balRes.rows) {
      const net = Number(r.net_balance);
      const combo = comboOf(r);
      if (Math.abs(net) < 0.001) continue;
      if (net < 0) {
        // Profit: income summary has credit balance → debit it to close, credit retained earnings
        details.push({ account_id: config.income_summary_account_id,    ...combo, debit_lc: -net, credit_lc: 0 });
        details.push({ account_id: config.retained_earnings_account_id, ...combo, debit_lc: 0,    credit_lc: -net });
      } else {
        // Loss: income summary has debit balance → credit it to close, debit retained earnings
        details.push({ account_id: config.income_summary_account_id,    ...combo, debit_lc: 0,   credit_lc: net });
        details.push({ account_id: config.retained_earnings_account_id, ...combo, debit_lc: net, credit_lc: 0 });
      }
    }
    if (details.length === 0) throw new Error('Net income is zero — nothing to transfer');

    let docNo = 'TRANSFER-AUTO';
    if (config.closing_doc_id) {
      docNo = await generateDocNo(client, config.closing_doc_id, doc_date) || docNo;
    }

    const entryId = await createClosingEntry(client, {
      docId: config.closing_doc_id || 1,
      docNo,
      docDate: doc_date,
      periodId: closingPeriodId,
      description: 'โอนกำไร/ขาดทุนสุทธิเข้ากำไรสะสม',
      details,
      createdBy: created_by,
    });

    await client.query(
      `UPDATE gl_year_end_closing SET step4_transfer_ok=TRUE, step4_entry_id=$1, updated_at=NOW() WHERE id=$2`,
      [entryId, id]
    );

    await client.query('COMMIT');
    res.status(200).json({ ok: true, entry_id: entryId, doc_no: docNo, net_income: -netIncome });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(httpStatus(err)).json({ message: err.message });
  } finally {
    client.release();
  }
};

// GET /gl_year_end_closing/:id/step5/preview  — preview carry-forward balances (B/S accounts)
const previewStep5 = async (req, res) => {
  const { id } = req.params;
  const pool = req.dbPool;
  try {
    const closingRes = await pool.query(`SELECT * FROM gl_year_end_closing WHERE id = $1`, [id]);
    const closing = closingRes.rows[0];
    if (!closing.step4_transfer_ok) return res.status(400).json({ message: 'Complete step 4 first' });

    const configRes = await pool.query(`SELECT * FROM gl_closing_config LIMIT 1`);
    const config = configRes.rows[0];

    const allTypes = [...config.revenue_account_types, ...config.expense_account_types];

    // Balance sheet accounts: everything that is NOT revenue/expense
    const balRes = await pool.query(`
      SELECT
        a.id AS account_id,
        a.account_code,
        a.account_name_thai, a.account_name_eng,
        a.account_type,
        COALESCE(d.branch_id, h.branch_id) AS branch_id, br.branch_code,
        COALESCE(SUM(d.debit_lc - d.credit_lc), 0) AS net_balance
      FROM gl_account a
      JOIN gl_entry_detail d ON d.account_id = a.id
      JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
      JOIN gl_posting_period p ON p.id = h.period_id AND p.fiscal_year_id = $1
      LEFT JOIN cd_branch br ON br.id = COALESCE(d.branch_id, h.branch_id)
      WHERE a.account_type != ALL($2::text[])
      GROUP BY a.id, a.account_code, a.account_name_thai, a.account_name_eng, a.account_type, COALESCE(d.branch_id, h.branch_id), br.branch_code
      HAVING ABS(SUM(d.debit_lc - d.credit_lc)) > 0.001
      ORDER BY a.account_code, br.branch_code NULLS FIRST
    `, [closing.fiscal_year_id, allTypes]);

    res.status(200).json(balRes.rows);
  } catch (err) {
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

// POST /gl_year_end_closing/:id/step5/confirm  — create carry-forward GL entry in next year period 1
const confirmStep5 = async (req, res) => {
  const { id } = req.params;
  const { doc_date, next_fiscal_year_id, created_by } = req.body;
  const pool = req.dbPool;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const closingRes = await client.query(`SELECT * FROM gl_year_end_closing WHERE id = $1`, [id]);
    const closing = closingRes.rows[0];
    if (!closing.step4_transfer_ok) throw new Error('Complete step 4 first');
    if (closing.step5_carry_forward_ok) throw new Error('Step 5 already completed');

    const configRes = await client.query(`SELECT * FROM gl_closing_config LIMIT 1`);
    const config = configRes.rows[0];
    const allTypes = [...config.revenue_account_types, ...config.expense_account_types];

    // Get period 1 of next fiscal year
    const nextPeriodRes = await client.query(`
      SELECT id FROM gl_posting_period
      WHERE fiscal_year_id = $1
      ORDER BY period_start_date ASC LIMIT 1
    `, [next_fiscal_year_id]);
    if (nextPeriodRes.rows.length === 0) throw new Error('No posting periods in next fiscal year');
    const nextPeriodId = nextPeriodRes.rows[0].id;

    // Balance sheet account ending balances
    const balRes = await client.query(`
      SELECT
        a.id AS account_id, COALESCE(d.branch_id, h.branch_id) AS branch_id, d.dim1_id, d.dim2_id, d.dim3_id, d.dim4_id, d.dim5_id,
        COALESCE(SUM(d.debit_lc - d.credit_lc), 0) AS net_balance
      FROM gl_account a
      JOIN gl_entry_detail d ON d.account_id = a.id
      JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
      JOIN gl_posting_period p ON p.id = h.period_id AND p.fiscal_year_id = $1
      WHERE a.account_type != ALL($2::text[])
      GROUP BY a.id, COALESCE(d.branch_id, h.branch_id), d.dim1_id, d.dim2_id, d.dim3_id, d.dim4_id, d.dim5_id
      HAVING ABS(SUM(d.debit_lc - d.credit_lc)) > 0.001
    `, [closing.fiscal_year_id, allTypes]);

    if (balRes.rows.length === 0) throw new Error('No balance sheet balances to carry forward');

    const details = [];
    for (const row of balRes.rows) {
      const net = Number(row.net_balance);
      if (net > 0) {
        details.push({ account_id: row.account_id, ...comboOf(row), debit_lc: net, credit_lc: 0 });
      } else if (net < 0) {
        details.push({ account_id: row.account_id, ...comboOf(row), debit_lc: 0, credit_lc: -net });
      }
    }

    let docNo = 'CARRYFORWARD-AUTO';
    if (config.carry_forward_doc_id) {
      docNo = await generateDocNo(client, config.carry_forward_doc_id, doc_date) || docNo;
    }

    const entryId = await createClosingEntry(client, {
      docId: config.carry_forward_doc_id || 1,
      docNo,
      docDate: doc_date,
      periodId: nextPeriodId,
      description: 'ยกยอดงบดุลเข้าปีบัญชีใหม่',
      details,
      createdBy: created_by,
    });

    await client.query(`
      UPDATE gl_year_end_closing
      SET step5_carry_forward_ok=TRUE, step5_entry_id=$1, next_fiscal_year_id=$2, updated_at=NOW()
      WHERE id=$3
    `, [entryId, next_fiscal_year_id, id]);

    await client.query('COMMIT');
    res.status(200).json({ ok: true, entry_id: entryId, doc_no: docNo });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(httpStatus(err)).json({ message: err.message });
  } finally {
    client.release();
  }
};

// POST /gl_year_end_closing/:id/step2/confirm  — mark adjusting entries done
const confirmStep2 = async (req, res) => {
  const { id } = req.params;
  const pool = req.dbPool;
  try {
    const closingRes = await pool.query(`SELECT * FROM gl_year_end_closing WHERE id = $1`, [id]);
    const closing = closingRes.rows[0];
    if (!closing) return res.status(404).json({ message: 'Closing session not found' });
    if (!closing.step1_checklist_ok) return res.status(400).json({ message: 'Complete step 1 first' });
    if (closing.step2_adjusting_ok) return res.status(400).json({ message: 'Step 2 already completed' });

    await pool.query(
      `UPDATE gl_year_end_closing SET step2_adjusting_ok=TRUE, updated_at=NOW() WHERE id=$1`,
      [id]
    );
    res.status(200).json({ ok: true });
  } catch (err) {
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

// POST /gl_year_end_closing/:id/step6/confirm  — lock fiscal year
const confirmStep6 = async (req, res) => {
  const { id } = req.params;
  const pool = req.dbPool;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const closingRes = await client.query(`SELECT * FROM gl_year_end_closing WHERE id = $1`, [id]);
    const closing = closingRes.rows[0];
    if (!closing.step5_carry_forward_ok) throw new Error('Complete step 5 first');
    if (closing.step6_lock_ok) throw new Error('Step 6 already completed');

    const fyId = closing.fiscal_year_id;

    // Lock all posting periods of this fiscal year (set gl_status = CLOSED)
    await client.query(`
      UPDATE gl_posting_period
      SET gl_status = 'CLOSED', updated_at = NOW()
      WHERE fiscal_year_id = $1
    `, [fyId]);

    // Mark fiscal year as inactive
    await client.query(`
      UPDATE gl_fiscal_year SET is_active = FALSE, updated_at = NOW() WHERE id = $1
    `, [fyId]);

    await client.query(`
      UPDATE gl_year_end_closing
      SET step6_lock_ok=TRUE, status='COMPLETED', updated_at=NOW()
      WHERE id=$1
    `, [id]);

    await client.query('COMMIT');
    res.status(200).json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(httpStatus(err)).json({ message: err.message });
  } finally {
    client.release();
  }
};

module.exports = {
  listClosings,
  undoStep,
  getOrInitClosing,
  runStep1,
  confirmStep2,
  previewStep3,
  confirmStep3,
  previewStep4,
  confirmStep4,
  previewStep5,
  confirmStep5,
  confirmStep6,
};
