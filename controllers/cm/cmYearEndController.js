// controllers/cm/cmYearEndController.js — ปิดสิ้นปี CM (CM ส่วนที่ 4 — user 2026-12-02)
// - ปีบัญชีจาก gl_fiscal_year (เดิมใช้ 1 ม.ค. - 31 ธ.ค. เสมอ)
// - ตรวจด้วยชุดเดียวกับตรวจสอบก่อนปิดงวด ณ วันสิ้นปี — มีข้อผิดพลาด (ERROR) ปิดปีไม่ได้ (เดิม backend ยอมให้ปิด)
// - เก็บยอดสิ้นปีทุกบัญชี (ธนาคาร + เงินสดย่อย) ยอดสกุลเงินของบัญชี ยอดบาท และยอด GL
// - การปิดปีไม่ปิดงวด CM (user 2026-12-02 ข้อ 13) — เป็นการยืนยันและเก็บยอดสิ้นปี
// - เปิดปีอีกครั้งต้องมีเหตุผล — ประวัติที่ cm_year_end_log
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { runPreCloseChecks } = require('./cmPreCloseCheckController');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const ensureTables = async (client) => {
    await client.query(`
        CREATE TABLE IF NOT EXISTS cm_year_end (
            id             SERIAL PRIMARY KEY,
            fiscal_year    INTEGER UNIQUE NOT NULL,
            close_date     DATE,
            status         VARCHAR(20) DEFAULT 'Open',
            notes          TEXT,
            closed_by      VARCHAR(100),
            bank_balances  JSONB,
            created_at     TIMESTAMP DEFAULT NOW(),
            updated_at     TIMESTAMP DEFAULT NOW()
        )
    `);
    await client.query(`ALTER TABLE cm_year_end ADD COLUMN IF NOT EXISTS fiscal_year_id INTEGER`);
    await client.query(`ALTER TABLE cm_year_end ADD COLUMN IF NOT EXISTS closed_at TIMESTAMP`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS cm_year_end_log (
            id             SERIAL PRIMARY KEY,
            fiscal_year_id INTEGER,
            fiscal_year    INTEGER,
            action         VARCHAR(10) NOT NULL,
            reason         TEXT,
            user_name      VARCHAR(100),
            created_at     TIMESTAMP DEFAULT NOW()
        )`);
};

const fiscalYearOf = async (db, id) => (await db.query(`
    SELECT fy.id, fy.fy_code, to_char(fy.year_start_date, 'YYYY-MM-DD') AS year_start_date,
           to_char(fy.year_end_date, 'YYYY-MM-DD') AS year_end_date, EXTRACT(YEAR FROM fy.year_end_date)::int AS end_year,
           (SELECT to_char(MAX(p.period_start_date), 'YYYY-MM-DD') FROM gl_posting_period p
             WHERE p.fiscal_year_id = fy.id AND p.period_start_date <= fy.year_end_date) AS last_period_start,
           (SELECT string_agg(p.period_name, ', ' ORDER BY p.period_start_date) FROM gl_posting_period p
             WHERE p.fiscal_year_id = fy.id AND COALESCE(p.cm_status, 'OPEN') = 'OPEN') AS open_cm_periods
      FROM gl_fiscal_year fy WHERE fy.id = $1`, [id])).rows[0] || null;

// แถวปิดปีของปีบัญชี (แถวเก่าผูกด้วย fiscal_year = ปีของวันสิ้นปี)
const yearEndRow = (db, fy) => db.query(`
    SELECT * FROM cm_year_end WHERE fiscal_year_id = $1 OR (fiscal_year_id IS NULL AND fiscal_year = $2)
     ORDER BY fiscal_year_id NULLS LAST LIMIT 1`, [fy.id, fy.end_year]).then(r => r.rows[0] || null);

// ยอดสิ้นปีที่จะเก็บ: จากผลตรวจ (ยอด CM บาท + GL) + ยอดสกุลเงินของบัญชี
const snapshotOf = async (db, checks, asOf) => {
    const base = await getBaseCurrencyCode(db);
    const { calcAccountBalance } = require('./cmBankFxRevaluationController');
    const out = [];
    for (const a of checks.accounts) {
        const fc = a.currency_code === base ? a.cm_balance : r2((await calcAccountBalance(db, a.bank_account_id, asOf)).balanceFc);
        out.push({ ...a, balance: a.cm_balance, balance_fc: fc });
    }
    return out;
};

// GET /cm_year_end — ปีบัญชีทั้งหมดพร้อมสถานะปิดปี CM
const fetchRows = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const rows = (await client.query(`
            SELECT fy.id AS fiscal_year_id, fy.fy_code,
                   to_char(fy.year_start_date, 'YYYY-MM-DD') AS year_start_date, to_char(fy.year_end_date, 'YYYY-MM-DD') AS year_end_date,
                   COALESCE(ye.status, 'Open') AS status, ye.id, ye.closed_by, ye.closed_at, ye.notes,
                   COALESCE(jsonb_array_length(ye.bank_balances), 0) AS account_count,
                   (SELECT COUNT(*)::int FROM gl_posting_period p WHERE p.fiscal_year_id = fy.id AND COALESCE(p.cm_status, 'OPEN') = 'OPEN') AS open_cm_periods
              FROM gl_fiscal_year fy
              LEFT JOIN LATERAL (
                  SELECT * FROM cm_year_end y
                   WHERE y.fiscal_year_id = fy.id OR (y.fiscal_year_id IS NULL AND y.fiscal_year = EXTRACT(YEAR FROM fy.year_end_date)::int)
                   ORDER BY y.fiscal_year_id NULLS LAST LIMIT 1) ye ON TRUE
             ORDER BY fy.year_start_date DESC`)).rows;
        res.json(rows);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// GET /cm_year_end/readiness?fiscal_year_id= — ผลตรวจ ณ วันสิ้นปี + ยอดที่จะเก็บ (หรือยอดที่เก็บไว้เมื่อปิดแล้ว) + ประวัติ
const checkReadiness = async (req, res) => {
    const { fiscal_year_id } = req.query;
    if (!fiscal_year_id) return res.status(400).json({ error: 'ต้องระบุ fiscal_year_id' });
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const fy = await fiscalYearOf(client, fiscal_year_id);
        if (!fy) return res.status(404).json({ error: 'ไม่พบปีบัญชี' });
        const checks = await runPreCloseChecks(client, { asOf: fy.year_end_date, periodStart: fy.last_period_start });
        const row = await yearEndRow(client, fy);
        const closed = row?.status === 'Closed';
        const history = (await client.query(`
            SELECT action, reason, user_name, created_at FROM cm_year_end_log
             WHERE fiscal_year_id = $1 OR (fiscal_year_id IS NULL AND fiscal_year = $2) ORDER BY created_at DESC, id DESC`,
            [fy.id, fy.end_year])).rows;
        res.json({
            fiscal_year: fy, checks, closed, record: row,
            balances: closed && Array.isArray(row.bank_balances) ? row.bank_balances : await snapshotOf(client, checks, fy.year_end_date),
            history,
        });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// POST /cm_year_end/close { fiscal_year_id, notes }
const closeYear = async (req, res) => {
    const { fiscal_year_id, notes } = req.body || {};
    if (!fiscal_year_id) return res.status(400).json({ error: 'ต้องระบุ fiscal_year_id' });
    const user = req.headers.username || 'system';
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureTables(client);
        const fy = await fiscalYearOf(client, fiscal_year_id);
        if (!fy) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'ไม่พบปีบัญชี' }); }
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('cm_year_end'), $1)`, [fy.id]);
        const row = await yearEndRow(client, fy);
        if (row?.status === 'Closed') { await client.query('ROLLBACK'); return res.status(400).json({ error: `ปีบัญชี ${fy.fy_code} ปิดไปแล้ว`, code: 'ALREADY_CLOSED' }); }
        const checks = await runPreCloseChecks(client, { asOf: fy.year_end_date, periodStart: fy.last_period_start });
        if (checks.has_errors) {
            await client.query('ROLLBACK');
            const errs = checks.checks.filter(c => c.severity === 'ERROR' && c.count > 0).map(c => `${c.title} (${c.count})`);
            return res.status(400).json({ error: `ยังมีข้อผิดพลาดที่ต้องแก้ก่อนปิดปี: ${errs.join(', ')}`, code: 'HAS_ERRORS' });
        }
        const balances = await snapshotOf(client, checks, fy.year_end_date);
        if (row) {
            await client.query(`
                UPDATE cm_year_end SET fiscal_year_id = $1, close_date = $2, status = 'Closed', notes = $3, closed_by = $4,
                       closed_at = NOW(), bank_balances = $5, updated_at = NOW() WHERE id = $6`,
                [fy.id, fy.year_end_date, notes || null, user, JSON.stringify(balances), row.id]);
        } else {
            await client.query(`
                INSERT INTO cm_year_end (fiscal_year, fiscal_year_id, close_date, status, notes, closed_by, closed_at, bank_balances)
                VALUES ($1, $2, $3, 'Closed', $4, $5, NOW(), $6)`,
                [fy.end_year, fy.id, fy.year_end_date, notes || null, user, JSON.stringify(balances)]);
        }
        await client.query(`INSERT INTO cm_year_end_log (fiscal_year_id, fiscal_year, action, reason, user_name) VALUES ($1,$2,'CLOSE',$3,$4)`,
            [fy.id, fy.end_year, notes || null, user]);
        await client.query('COMMIT');
        res.json({ success: true, fiscal_year_id: fy.id, account_count: balances.length });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

// PUT /cm_year_end/:id/reopen { reason } — ต้องมีเหตุผล
const reopenYear = async (req, res) => {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'กรุณาระบุเหตุผล', code: 'REASON_REQUIRED' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureTables(client);
        const r = await client.query(`UPDATE cm_year_end SET status = 'Open', updated_at = NOW() WHERE id = $1 AND status = 'Closed' RETURNING *`, [req.params.id]);
        if (!r.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'ไม่พบปีที่ปิดแล้ว' }); }
        await client.query(`INSERT INTO cm_year_end_log (fiscal_year_id, fiscal_year, action, reason, user_name) VALUES ($1,$2,'REOPEN',$3,$4)`,
            [r.rows[0].fiscal_year_id, r.rows[0].fiscal_year, reason, req.headers.username || 'system']);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

module.exports = { fetchRows, checkReadiness, closeYear, reopenYear };
