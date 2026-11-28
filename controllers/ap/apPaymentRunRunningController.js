// controllers/ap/apPaymentRunRunningController.js

const ensureTable = async (pool) => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ap_payment_run_running (
        id                  SERIAL PRIMARY KEY,
        is_auto_numbering   BOOLEAN DEFAULT TRUE,
        format_prefix       VARCHAR(20) DEFAULT 'PR',
        format_separator    VARCHAR(5)  DEFAULT '-',
        format_suffix_date  VARCHAR(10) DEFAULT 'YYYYMM',
        running_length      INTEGER DEFAULT 4,
        next_running_number INTEGER DEFAULT 1,
        created_at          TIMESTAMPTZ DEFAULT NOW(),
        updated_at          TIMESTAMPTZ DEFAULT NOW(),
        created_by          VARCHAR(100),
        updated_by          VARCHAR(100)
    )
  `);
};

const formatRunNumber = (config) => {
  let code = config.format_prefix || '';
  if (config.format_suffix_date) {
    const now = new Date();
    const year  = now.getFullYear().toString();
    const month = (now.getMonth() + 1).toString().padStart(2, '0');
    const day   = now.getDate().toString().padStart(2, '0');
    switch (config.format_suffix_date) {
      case 'YY':     code += year.substring(2); break;
      case 'YYYY':   code += year; break;
      case 'YYMM':   code += year.substring(2) + month; break;
      case 'YYYYMM': code += year + month; break;
      case 'YYMMDD': code += year.substring(2) + month + day; break;
    }
  }
  if (config.format_separator) code += config.format_separator;
  code += Number(config.next_running_number).toString().padStart(config.running_length, '0');
  return code;
};
const fmtAt = (config) => (no) => formatRunNumber({ ...config, next_running_number: no });

// เลขที่ใบสั่งจ่ายที่มีอยู่แล้ว → ข้ามไปเลขถัดไป (user 2026-11-28) — คืน { code, no } ของเลขแรกที่ยังไม่มีใบสั่งจ่ายใช้
const firstFreeRun = async (db, fmt, startNo) => {
  let no = Number(startNo) || 1;
  for (let i = 0; i < 10000; i++, no++) {
    const code = fmt(no);
    const r = await db.query('SELECT 1 FROM ap_payment_run WHERE run_number = $1 LIMIT 1', [code]);
    if (!r.rows.length) return { code, no };
  }
  throw new Error('ไม่พบเลขที่ใบสั่งจ่ายว่างภายใน 10,000 เลขถัดไป — ตรวจสอบการตั้งค่าเลขที่อัตโนมัติ');
};

// GET /ap_payment_run_running
const fetchConfig = async (req, res) => {
  try {
    await ensureTable(req.dbPool);
    const result = await req.dbPool.query(
      `SELECT * FROM ap_payment_run_running ORDER BY id LIMIT 1`
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'No config found' });
    }
    res.status(200).json(result.rows[0]);
  } catch (error) {
    console.error('Error fetching ap_payment_run_running:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// GET /ap_payment_run_running/preview_code
const previewCode = async (req, res) => {
  try {
    await ensureTable(req.dbPool);
    const result = await req.dbPool.query(
      `SELECT * FROM ap_payment_run_running ORDER BY id LIMIT 1`
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'No config found' });
    }
    const config = result.rows[0];
    if (!config.is_auto_numbering) {
      return res.status(400).json({ message: 'Auto-numbering is not enabled' });
    }
    const next = [];
    let no = Number(config.next_running_number) || 1;
    for (let i = 0; i < 3; i++) {
      const f = await firstFreeRun(req.dbPool, fmtAt(config), no);
      next.push(f.code);
      no = f.no + 1;
    }
    res.status(200).json({ run_number: next[0], next_codes: next });
  } catch (error) {
    console.error('Error previewing run number:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// POST /ap_payment_run_running (upsert)
const saveConfig = async (req, res) => {
  const {
    is_auto_numbering, format_prefix, format_separator,
    format_suffix_date, running_length, next_running_number,
  } = req.body;
  const userName = req.headers['username'] || 'system';
  try {
    await ensureTable(req.dbPool);
    const existing = await req.dbPool.query(`SELECT id FROM ap_payment_run_running LIMIT 1`);
    let result;
    if (existing.rows.length === 0) {
      result = await req.dbPool.query(
        `INSERT INTO ap_payment_run_running
           (is_auto_numbering, format_prefix, format_separator,
            format_suffix_date, running_length, next_running_number,
            created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
         RETURNING *`,
        [is_auto_numbering, format_prefix, format_separator,
         format_suffix_date, running_length, next_running_number, userName]
      );
    } else {
      result = await req.dbPool.query(
        `UPDATE ap_payment_run_running SET
           is_auto_numbering   = $1,  format_prefix       = $2,
           format_separator    = $3,  format_suffix_date  = $4,
           running_length      = $5,  next_running_number = $6,
           updated_by = $7, updated_at = NOW()
         WHERE id = $8
         RETURNING *`,
        [is_auto_numbering, format_prefix, format_separator,
         format_suffix_date, running_length, next_running_number,
         userName, existing.rows[0].id]
      );
    }
    res.status(200).json(result.rows[0]);
  } catch (error) {
    console.error('Error saving ap_payment_run_running:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// สำหรับใช้ภายใน apPaymentRunController (atomic increment ภายใน transaction)
// client ต้องเป็น connection เดียวกับที่เปิด BEGIN ไว้แล้ว
const generateNextRunNumber = async (client) => {
  await ensureTable(client);
  const result = await client.query(
    `SELECT * FROM ap_payment_run_running ORDER BY id LIMIT 1 FOR UPDATE`
  );
  if (result.rows.length === 0 || !result.rows[0].is_auto_numbering) return null;
  const config = result.rows[0];
  const { code, no } = await firstFreeRun(client, fmtAt(config), config.next_running_number);
  await client.query(
    `UPDATE ap_payment_run_running SET next_running_number = $2 WHERE id = $1`,
    [config.id, no + 1]
  );
  return code;
};

// GET /ap_payment_run_running/summary?prefix=&separator=&suffix_date=&length=&next=  (หน้าจอแบบ B, 2026-11-28)
// ตามรูปแบบที่กำลังแก้: 4 เลขที่จะออกจริง (ข้ามเลขที่มีใบสั่งจ่ายแล้ว), เลขถัดไปชนใบเดิมหรือไม่,
// เลขที่ล่าสุดที่ออก, ใบสั่งจ่ายเดือนนี้, ใบที่ยังไม่จ่าย (ร่าง/รออนุมัติ/อนุมัติแล้ว) และ 5 ใบล่าสุด
const getSummary = async (req, res) => {
  try {
    await ensureTable(req.dbPool);
    const saved = (await req.dbPool.query(`SELECT * FROM ap_payment_run_running ORDER BY id LIMIT 1`)).rows[0] || {};
    const q = req.query;
    const config = {
      format_prefix: q.prefix !== undefined ? String(q.prefix).toUpperCase() : (saved.format_prefix ?? 'PR'),
      format_separator: q.separator !== undefined ? String(q.separator) : (saved.format_separator ?? '-'),
      format_suffix_date: q.suffix_date !== undefined ? String(q.suffix_date) : (saved.format_suffix_date ?? ''),
      running_length: Math.min(10, Math.max(1, Number(q.length ?? saved.running_length ?? 4) || 4)),
      next_running_number: Math.max(1, Number(q.next ?? saved.next_running_number ?? 1) || 1),
    };
    const next = config.next_running_number;
    const nextCode = formatRunNumber(config);
    let collision = null;
    const hit = (await req.dbPool.query(
      `SELECT run_number, run_date::text AS run_date, status FROM ap_payment_run WHERE run_number = $1 LIMIT 1`, [nextCode])).rows[0];
    if (hit) {
      const f = await firstFreeRun(req.dbPool, fmtAt(config), next);
      collision = { code: nextCode, ...hit, next_free: f.no };
    }
    const nextCodes = [];
    let n = collision ? collision.next_free : next;
    while (nextCodes.length < 4) {
      const f = await firstFreeRun(req.dbPool, fmtAt(config), n);
      nextCodes.push(f.code);
      n = f.no + 1;
    }
    const recent = (await req.dbPool.query(`
      SELECT r.id, r.run_number, r.run_date::text AS run_date, r.payment_date::text AS payment_date, r.status,
             COALESCE(r.total_amount_lc, 0)::float AS total_amount_lc,
             (SELECT COUNT(DISTINCT d.vendor_id) FROM ap_payment_run_detail d WHERE d.run_id = r.id)::int AS vendor_count
        FROM ap_payment_run r WHERE r.status <> 'Deleted'
       ORDER BY r.created_at DESC NULLS LAST, r.id DESC LIMIT 5`)).rows;
    const stats = (await req.dbPool.query(`
      SELECT COUNT(*) FILTER (WHERE date_trunc('month', run_date) = date_trunc('month', CURRENT_DATE))::int AS month_count,
             COALESCE(SUM(total_amount_lc) FILTER (WHERE date_trunc('month', run_date) = date_trunc('month', CURRENT_DATE)), 0)::float AS month_amount,
             COUNT(*) FILTER (WHERE status = 'Draft')::int AS draft_count,
             COUNT(*) FILTER (WHERE status = 'Submitted')::int AS submitted_count,
             COUNT(*) FILTER (WHERE status = 'Approved')::int AS approved_count
        FROM ap_payment_run WHERE status NOT IN ('Deleted', 'Void')`)).rows[0];
    res.status(200).json({ next_codes: nextCodes, collision, last_issued: recent[0] || null, recent, ...stats });
  } catch (error) {
    console.error('Error fetching ap_payment_run_running summary:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

module.exports = { fetchConfig, saveConfig, previewCode, generateNextRunNumber, getSummary };
