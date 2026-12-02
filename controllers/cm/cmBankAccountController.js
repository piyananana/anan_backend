const { normalizeTaxBranch } = require('../../utils/taxBranch');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
// controllers/cm/cmBankAccountController.js
//
// DDL:
// CREATE TABLE cm_bank_account (
//   id               SERIAL PRIMARY KEY,
//   account_code     VARCHAR(50) UNIQUE NOT NULL,
//   account_name_th  VARCHAR(200) NOT NULL,
//   account_name_en  VARCHAR(200),
//   bank_id          INT REFERENCES cm_bank(id),
//   account_number   VARCHAR(100),
//   account_type     VARCHAR(20) NOT NULL DEFAULT 'SAVING',  -- SAVING / CURRENT / FIXED
//   cm_type          VARCHAR(20) NOT NULL DEFAULT 'BANK',    -- BANK / PETTY_CASH
//   currency_code    VARCHAR(10) NOT NULL DEFAULT 'THB',
//   is_check_account BOOLEAN NOT NULL DEFAULT FALSE,
//   gl_account_id    INT REFERENCES gl_account(id),
//   is_active        BOOLEAN NOT NULL DEFAULT TRUE,
//   remark           TEXT,
//   created_at       TIMESTAMP NOT NULL DEFAULT NOW(),
//   updated_at       TIMESTAMP NOT NULL DEFAULT NOW(),
//   created_by       INT,
//   updated_by       INT
// );

const ensureColumns = async (pool) => {
    await pool.query(`ALTER TABLE cm_bank_account ADD COLUMN IF NOT EXISTS cm_type VARCHAR(20) NOT NULL DEFAULT 'BANK'`);
    await pool.query(`ALTER TABLE cm_bank_account ADD COLUMN IF NOT EXISTS currency_code VARCHAR(10) NOT NULL DEFAULT 'THB'`);
    await pool.query(`ALTER TABLE cm_bank_account ADD COLUMN IF NOT EXISTS is_check_account BOOLEAN NOT NULL DEFAULT FALSE`);
    // เลขประจำตัวผู้เสียภาษี/สาขาของธนาคารเจ้าของบัญชี — ผู้ขายในรายงานภาษีซื้อของค่าธรรมเนียมธนาคาร (CM 70)
    await pool.query(`ALTER TABLE cm_bank_account ADD COLUMN IF NOT EXISTS tax_id VARCHAR(20)`);
    await pool.query(`ALTER TABLE cm_bank_account ADD COLUMN IF NOT EXISTS tax_branch_code VARCHAR(5)`);
    // สาขาของบัญชีธนาคาร — ตีราคา FX ธนาคารลงรายการบัญชีที่สาขานี้ (user-approved 2026-11-18, sql/cm_bank_account_branch.sql)
    await pool.query(`ALTER TABLE cm_bank_account ADD COLUMN IF NOT EXISTS branch_id INT REFERENCES cd_branch(id)`);
    // วงเงินกองเงินสดย่อย (เฉพาะ PETTY_CASH) — แดชบอร์ด CM แสดงวงเงิน/คงเหลือ (user 2026-12-02)
    await pool.query(`ALTER TABLE cm_bank_account ADD COLUMN IF NOT EXISTS petty_cash_limit NUMERIC(18,2)`);
};

// บันทึกเลขผู้เสียภาษี/สาขา (สาขา 5 หลัก, 00000 = สำนักงานใหญ่) + สาขาของบัญชีธนาคาร (cd_branch)
const saveTaxFields = async (db, id, body) => {
  const branch = normalizeTaxBranch(body.tax_branch_code);
  if (branch.error) throw Object.assign(new Error(branch.error), { status: 400 });
  const limit = body.cm_type === 'PETTY_CASH' && Number(body.petty_cash_limit) > 0 ? Number(body.petty_cash_limit) : null;
  await db.query(`UPDATE cm_bank_account SET tax_id = $1, tax_branch_code = $2, branch_id = $3, petty_cash_limit = $5 WHERE id = $4`,
    [(body.tax_id || '').trim() || null, branch.value, Number(body.branch_id) || null, id, limit]);
};

const BASE_SELECT = `
  SELECT
    ba.*,
    ba.cm_type,
    ba.currency_code,
    ba.is_check_account,
    b.bank_code,
    b.bank_name_thai AS bank_name_th,
    b.bank_name_eng AS bank_name_en,
    b.short_name    AS bank_short_name,
    ga.account_code      AS gl_account_code,
    ga.account_name_thai AS gl_account_name,
    ga.account_name_eng  AS gl_account_name_en,
    br.branch_code, br.branch_name_thai, br.branch_name_eng
  FROM cm_bank_account ba
  LEFT JOIN cd_bank    b  ON b.id  = ba.bank_id
  LEFT JOIN gl_account ga ON ga.id = ba.gl_account_id
  LEFT JOIN cd_branch  br ON br.id = ba.branch_id
`;

const fetchRows = async (req, res) => {
  try {
    await ensureColumns(req.dbPool);
    const result = await req.dbPool.query(`${BASE_SELECT} ORDER BY ba.account_code ASC`);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching cm_bank_account:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const fetchActiveRows = async (req, res) => {
  try {
    await ensureColumns(req.dbPool);
    const result = await req.dbPool.query(`${BASE_SELECT} WHERE ba.is_active = TRUE ORDER BY ba.account_code ASC`);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching active cm_bank_account:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const fetchRow = async (req, res) => {
  const { id } = req.params;
  try {
    await ensureColumns(req.dbPool);
    const result = await req.dbPool.query(`${BASE_SELECT} WHERE ba.id = $1`, [id]);
    if (result.rows.length === 0) return res.status(404).json({ message: 'Not found.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error fetching cm_bank_account row:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const createRow = async (req, res) => {
  const {
    account_code, account_name_th, account_name_en,
    bank_id, account_number, account_type,
    cm_type, currency_code, is_check_account,
    gl_account_id, is_active, remark
  } = req.body;
  const userId = req.headers.userid;
  const branchCheck = normalizeTaxBranch(req.body.tax_branch_code);
  if (branchCheck.error) return res.status(400).json({ error: branchCheck.error });
  try {
    await ensureColumns(req.dbPool);
    const result = await req.dbPool.query(
      `INSERT INTO cm_bank_account
         (account_code, account_name_th, account_name_en, bank_id, account_number,
          account_type, cm_type, currency_code, is_check_account,
          gl_account_id, is_active, remark, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)
       RETURNING *`,
      [
        account_code, account_name_th, account_name_en || null,
        bank_id || null, account_number || null,
        account_type || 'SAVING',
        cm_type || 'BANK', currency_code || await getBaseCurrencyCode(req.dbPool), is_check_account ?? false,
        gl_account_id || null, is_active ?? true, remark || null, userId
      ]
    );
    await saveTaxFields(req.dbPool, result.rows[0].id, req.body);
    res.status(201).json((await req.dbPool.query(`${BASE_SELECT} WHERE ba.id = $1`, [result.rows[0].id])).rows[0]);
  } catch (err) {
    console.error('Error creating cm_bank_account:', err);
    if (err.status === 400) return res.status(400).json({ error: err.message });
    if (err.code === '23505') return res.status(409).json({ error: 'รหัสบัญชีธนาคารนี้มีอยู่แล้ว' });
    res.status(500).json({ error: 'Internal server error' });
  }
};

const updateRow = async (req, res) => {
  const { id } = req.params;
  const {
    account_code, account_name_th, account_name_en,
    bank_id, account_number, account_type,
    cm_type, currency_code, is_check_account,
    gl_account_id, is_active, remark
  } = req.body;
  const userId = req.headers.userid;
  const branchCheck = normalizeTaxBranch(req.body.tax_branch_code);
  if (branchCheck.error) return res.status(400).json({ error: branchCheck.error });
  try {
    await ensureColumns(req.dbPool);
    const result = await req.dbPool.query(
      `UPDATE cm_bank_account SET
         account_code = $1, account_name_th = $2, account_name_en = $3,
         bank_id = $4, account_number = $5, account_type = $6,
         cm_type = $7, currency_code = $8, is_check_account = $9,
         gl_account_id = $10, is_active = $11, remark = $12,
         updated_at = NOW(), updated_by = $13
       WHERE id = $14
       RETURNING *`,
      [
        account_code, account_name_th, account_name_en || null,
        bank_id || null, account_number || null,
        account_type || 'SAVING',
        cm_type || 'BANK', currency_code || await getBaseCurrencyCode(req.dbPool), is_check_account ?? false,
        gl_account_id || null, is_active ?? true, remark || null, userId, id
      ]
    );
    if (result.rows.length === 0) return res.status(404).json({ message: 'Not found.' });
    await saveTaxFields(req.dbPool, id, req.body);
    res.json((await req.dbPool.query(`${BASE_SELECT} WHERE ba.id = $1`, [id])).rows[0]);
  } catch (err) {
    console.error('Error updating cm_bank_account:', err);
    if (err.status === 400) return res.status(400).json({ error: err.message });
    if (err.code === '23505') return res.status(409).json({ error: 'รหัสบัญชีธนาคารนี้มีอยู่แล้ว' });
    res.status(500).json({ error: 'Internal server error' });
  }
};

const deleteRow = async (req, res) => {
  const { id } = req.params;
  const client = await req.dbPool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('DELETE FROM cm_bank_account WHERE id = $1 RETURNING *', [id]);
    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Not found.' });
    }
    await client.query('COMMIT');
    res.status(204).send();
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error deleting cm_bank_account:', err);
    if (err.code === '23503') return res.status(409).json({ error: 'ไม่สามารถลบได้ เนื่องจากมีข้อมูลที่เชื่อมโยงอยู่' });
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
};

module.exports = { fetchRows, fetchActiveRows, fetchRow, createRow, updateRow, deleteRow, ensureColumns };
