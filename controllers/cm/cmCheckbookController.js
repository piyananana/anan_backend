// controllers/cm/cmCheckbookController.js
//
// DDL:
// CREATE TABLE cm_checkbook (
//     id              SERIAL PRIMARY KEY,
//     bank_account_id INT NOT NULL REFERENCES cm_bank_account(id),
//     checkbook_code  VARCHAR(50) NOT NULL,
//     start_check_no  VARCHAR(20) NOT NULL,
//     end_check_no    VARCHAR(20) NOT NULL,
//     next_check_no   VARCHAR(20),
//     received_date   DATE,
//     status          VARCHAR(20) NOT NULL DEFAULT 'Active',
//     note            TEXT,
//     created_by      VARCHAR(100),
//     created_at      TIMESTAMPTZ DEFAULT NOW(),
//     updated_at      TIMESTAMPTZ DEFAULT NOW(),
//     UNIQUE(bank_account_id, checkbook_code)
// );

const ensureTable = async (pool) => {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cm_checkbook (
            id              SERIAL PRIMARY KEY,
            bank_account_id INT NOT NULL REFERENCES cm_bank_account(id),
            checkbook_code  VARCHAR(50) NOT NULL,
            start_check_no  VARCHAR(20) NOT NULL,
            end_check_no    VARCHAR(20) NOT NULL,
            next_check_no   VARCHAR(20),
            received_date   DATE,
            status          VARCHAR(20) NOT NULL DEFAULT 'Active',
            note            TEXT,
            created_by      VARCHAR(100),
            created_at      TIMESTAMPTZ DEFAULT NOW(),
            updated_at      TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(bank_account_id, checkbook_code)
        )
    `);
};

// ─── ตรวจตอนบันทึกเล่ม (user 2026-11-28, หน้าสมุดเช็คแบบ B ข้อ 12) ─────────────────────────────
//   - เลขที่เริ่ม ≤ เลขที่สุดท้าย และเลขที่ถัดไปอยู่ในช่วง (หรือเกินเลขสุดท้าย 1 = ใช้หมด)
//   - ห้ามช่วงเลขซ้อนกับเล่มอื่นของบัญชีเดียวกัน (ไม่นับเล่มที่ยกเลิก)
//   - มีเช็คออกจากเล่มแล้ว (cm_payment ที่ไม่ยกเลิก หรือเลขถัดไปเลื่อนจากเลขที่เริ่มแล้ว) ห้ามแก้บัญชี/เลขที่เริ่ม/เลขที่สุดท้าย และห้ามลบ
const isNum = (v) => /^\d+$/.test(String(v || '').trim());
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

const validateRange = ({ start_check_no, end_check_no, next_check_no }) => {
  const st = String(start_check_no || '').trim();
  const en = String(end_check_no || '').trim();
  if (!st || !en) throw bad('กรุณาระบุเลขที่เริ่มและเลขที่สุดท้าย');
  if (isNum(st) && isNum(en)) {
    if (BigInt(st) > BigInt(en)) throw bad('เลขที่เริ่มต้องไม่มากกว่าเลขที่สุดท้าย');
    const nx = String(next_check_no || '').trim();
    if (nx) {
      if (!isNum(nx)) throw bad('เลขที่ถัดไปต้องเป็นตัวเลข');
      if (BigInt(nx) < BigInt(st) || BigInt(nx) > BigInt(en) + 1n) throw bad(`เลขที่ถัดไปต้องอยู่ระหว่าง ${st} ถึง ${en}`);
    }
  }
};

const assertNoOverlap = async (db, { id, bank_account_id, start_check_no, end_check_no }) => {
  const st = String(start_check_no || '').trim();
  const en = String(end_check_no || '').trim();
  if (!isNum(st) || !isNum(en)) return;
  const hit = (await db.query(`
      SELECT checkbook_code, start_check_no, end_check_no FROM cm_checkbook
       WHERE bank_account_id = $1 AND id IS DISTINCT FROM $2 AND status <> 'Cancelled'
         AND start_check_no ~ '^[0-9]+$' AND end_check_no ~ '^[0-9]+$'
         AND start_check_no::numeric <= $4::numeric AND end_check_no::numeric >= $3::numeric
       LIMIT 1`, [bank_account_id, id || null, st, en])).rows[0];
  if (hit) throw bad(`ช่วงเลขเช็คซ้อนกับเล่ม ${hit.checkbook_code} (${hit.start_check_no}-${hit.end_check_no}) ของบัญชีเดียวกัน`);
};

// จำนวนเช็คที่ออกจากเล่มแล้ว (ไม่นับที่ยกเลิก)
const issuedCount = async (db, book) => {
  let n = 0;
  if ((await db.query(`SELECT to_regclass('public.cm_payment') IS NOT NULL AS ok`)).rows[0].ok) {
    const hasCol = (await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'cm_payment' AND column_name = 'checkbook_id'`)).rows.length > 0;
    if (hasCol) n = Number((await db.query(`SELECT COUNT(*) n FROM cm_payment WHERE checkbook_id = $1 AND status <> 'Voided'`, [book.id])).rows[0].n);
  }
  const advanced = book.next_check_no && book.start_check_no && String(book.next_check_no).trim() !== String(book.start_check_no).trim();
  return Math.max(n, advanced ? 1 : 0);
};

const BASE_SELECT = `
  SELECT
    cb.*,
    ba.account_code AS bank_account_code,
    ba.account_name_th AS bank_account_name
  FROM cm_checkbook cb
  LEFT JOIN cm_bank_account ba ON ba.id = cb.bank_account_id
`;

const fetchRows = async (req, res) => {
  try {
    await ensureTable(req.dbPool);
    const { bank_account_id } = req.query;
    let sql = `${BASE_SELECT}`;
    const params = [];
    if (bank_account_id) {
      params.push(bank_account_id);
      sql += ` WHERE cb.bank_account_id = $1`;
    }
    sql += ` ORDER BY cb.bank_account_id, cb.checkbook_code`;
    const result = await req.dbPool.query(sql, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching cm_checkbook:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const fetchRow = async (req, res) => {
  const { id } = req.params;
  try {
    await ensureTable(req.dbPool);
    const result = await req.dbPool.query(`${BASE_SELECT} WHERE cb.id = $1`, [id]);
    if (result.rows.length === 0) return res.status(404).json({ message: 'Not found.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error fetching cm_checkbook row:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const createRow = async (req, res) => {
  const {
    bank_account_id, checkbook_code,
    start_check_no, end_check_no, next_check_no,
    received_date, note
  } = req.body;
  const createdBy = req.headers.username;
  try {
    await ensureTable(req.dbPool);
    validateRange({ start_check_no, end_check_no, next_check_no: next_check_no || start_check_no });
    await assertNoOverlap(req.dbPool, { bank_account_id, start_check_no, end_check_no });
    const result = await req.dbPool.query(
      `INSERT INTO cm_checkbook
         (bank_account_id, checkbook_code, start_check_no, end_check_no,
          next_check_no, received_date, note, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      [
        bank_account_id, checkbook_code,
        start_check_no, end_check_no,
        next_check_no || start_check_no,
        received_date || null,
        note || null,
        createdBy || null
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('Error creating cm_checkbook:', err);
    if (err.code === '23505') return res.status(409).json({ error: 'รหัสสมุดเช็คนี้มีอยู่แล้วสำหรับบัญชีธนาคารนี้' });
    res.status(500).json({ error: 'Internal server error' });
  }
};

const updateRow = async (req, res) => {
  const { id } = req.params;
  const {
    bank_account_id, checkbook_code,
    start_check_no, end_check_no, next_check_no,
    received_date, status, note
  } = req.body;
  try {
    await ensureTable(req.dbPool);
    const cur = (await req.dbPool.query('SELECT * FROM cm_checkbook WHERE id = $1', [id])).rows[0];
    if (!cur) return res.status(404).json({ message: 'Not found.' });
    validateRange({ start_check_no, end_check_no, next_check_no });
    const rangeChanged = Number(bank_account_id) !== Number(cur.bank_account_id)
      || String(start_check_no || '').trim() !== String(cur.start_check_no || '').trim()
      || String(end_check_no || '').trim() !== String(cur.end_check_no || '').trim();
    if (rangeChanged && await issuedCount(req.dbPool, cur) > 0) {
      throw bad('มีเช็คออกจากเล่มนี้แล้ว แก้บัญชีธนาคาร เลขที่เริ่ม หรือเลขที่สุดท้ายไม่ได้');
    }
    if ((status || 'Active') !== 'Cancelled') await assertNoOverlap(req.dbPool, { id, bank_account_id, start_check_no, end_check_no });
    const result = await req.dbPool.query(
      `UPDATE cm_checkbook SET
         bank_account_id = $1, checkbook_code = $2,
         start_check_no = $3, end_check_no = $4,
         next_check_no = $5, received_date = $6,
         status = $7, note = $8,
         updated_at = NOW()
       WHERE id = $9
       RETURNING *`,
      [
        bank_account_id, checkbook_code,
        start_check_no, end_check_no,
        next_check_no || null,
        received_date || null,
        status || 'Active',
        note || null,
        id
      ]
    );
    if (result.rows.length === 0) return res.status(404).json({ message: 'Not found.' });
    res.json(result.rows[0]);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('Error updating cm_checkbook:', err);
    if (err.code === '23505') return res.status(409).json({ error: 'รหัสสมุดเช็คนี้มีอยู่แล้วสำหรับบัญชีธนาคารนี้' });
    res.status(500).json({ error: 'Internal server error' });
  }
};

const deleteRow = async (req, res) => {
  const { id } = req.params;
  try {
    await ensureTable(req.dbPool);
    const check = await req.dbPool.query('SELECT * FROM cm_checkbook WHERE id = $1', [id]);
    if (check.rows.length === 0) return res.status(404).json({ message: 'Not found.' });
    if (check.rows[0].status === 'Used' || await issuedCount(req.dbPool, check.rows[0]) > 0) {
      return res.status(409).json({ error: 'ไม่สามารถลบสมุดเช็คที่มีการใช้งานแล้ว' });
    }
    await req.dbPool.query('DELETE FROM cm_checkbook WHERE id = $1', [id]);
    res.status(204).send();
  } catch (err) {
    console.error('Error deleting cm_checkbook:', err);
    if (err.code === '23503') return res.status(409).json({ error: 'ไม่สามารถลบได้ เนื่องจากมีข้อมูลที่เชื่อมโยงอยู่' });
    res.status(500).json({ error: 'Internal server error' });
  }
};

module.exports = { fetchRows, fetchRow, createRow, updateRow, deleteRow, issuedCount };
