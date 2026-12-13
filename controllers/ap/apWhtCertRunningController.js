// controllers/ap/apWhtCertRunningController.js — เลขที่อัตโนมัติหนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ) (user 2026-12-13)
//   รูปแบบเดียวกับเลขที่ใบอนุมัติจ่าย (ap_payment_run_running): อักษรนำหน้า + ส่วนวันที่ (YY/YYYY/YYMM/YYYYMM/YYMMDD) + ตัวคั่น + เลขรัน
//   ส่วนวันที่ใช้วันที่หนังสือ (= วันที่เอกสารจ่าย) ไม่ใช่วันที่ออกเลข · เลขรันเดินต่อเนื่อง ไม่เริ่มใหม่ตามงวด · ข้ามเลขที่มีอยู่แล้ว
//   ตัวนับขยับเมื่อกด "ออกเลขที่" (apWhtCertificateController.issueCertificates)

// ตารางสร้างจาก sql/ap_wht_certificate.sql (ใช้ร่วมกับ apWhtCertificateController — index.js รันตอนเริ่ม)
const ensureTable = (db) => require('./apWhtCertificateController').ensureWhtCertSchema(db);

const DEFAULTS = { is_auto_numbering: true, format_prefix: 'WT', format_separator: '-', format_suffix_date: 'YYMM', running_length: 4, next_running_number: 1 };

/** เลขที่จากรูปแบบ — date = 'YYYY-MM-DD' (วันที่หนังสือ) ไม่ระบุ = วันนี้ */
const formatRunNumber = (config, date) => {
  let y, m, d;
  const mt = typeof date === 'string' && /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  if (mt) [, y, m, d] = mt;
  else {
    const now = date instanceof Date ? date : new Date();
    y = String(now.getFullYear()); m = String(now.getMonth() + 1).padStart(2, '0'); d = String(now.getDate()).padStart(2, '0');
  }
  let code = config.format_prefix || '';
  switch (config.format_suffix_date) {
    case 'YY': code += y.substring(2); break;
    case 'YYYY': code += y; break;
    case 'YYMM': code += y.substring(2) + m; break;
    case 'YYYYMM': code += y + m; break;
    case 'YYMMDD': code += y.substring(2) + m + d; break;
    default: break;
  }
  if (config.format_separator) code += config.format_separator;
  return code + String(Number(config.next_running_number) || 1).padStart(Number(config.running_length) || 4, '0');
};

// เลขแรกที่ยังไม่มีหนังสือใช้ (รวมที่ยกเลิกแล้ว — เลขที่ยกเลิกไม่นำกลับมาใช้)
const firstFree = async (db, fmt, startNo) => {
  const hasCert = (await db.query(`SELECT to_regclass('public.ap_wht_certificate') IS NOT NULL AS ok`)).rows[0].ok;
  let no = Number(startNo) || 1;
  for (let i = 0; i < 10000; i++, no++) {
    const code = fmt(no);
    if (!hasCert) return { code, no };
    const r = await db.query('SELECT 1 FROM ap_wht_certificate WHERE certificate_no = $1 LIMIT 1', [code]);
    if (!r.rows.length) return { code, no };
  }
  throw new Error('ไม่พบเลขที่หนังสือรับรองว่างภายใน 10,000 เลขถัดไป — ตรวจสอบการตั้งค่าเลขที่อัตโนมัติ');
};

const getConfig = async (db) => {
  await ensureTable(db);
  return (await db.query(`SELECT * FROM ap_wht_cert_running ORDER BY id LIMIT 1`)).rows[0] || { ...DEFAULTS };
};

// ล็อกแถวตั้งค่า (ภายใน transaction) — ยังไม่มีแถว = สร้างค่าเริ่มต้น
const lockConfig = async (client) => {
  await ensureTable(client);
  await client.query(`INSERT INTO ap_wht_cert_running (format_prefix) SELECT 'WT' WHERE NOT EXISTS (SELECT 1 FROM ap_wht_cert_running)`);
  return (await client.query(`SELECT * FROM ap_wht_cert_running ORDER BY id LIMIT 1 FOR UPDATE`)).rows[0];
};

const saveNext = (client, id, next) => client.query(`UPDATE ap_wht_cert_running SET next_running_number = $2 WHERE id = $1`, [id, next]);

// GET /ap_wht_cert_running
const fetchConfig = async (req, res) => {
  try {
    res.status(200).json(await getConfig(req.dbPool));
  } catch (error) {
    console.error('Error fetching ap_wht_cert_running:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// POST /ap_wht_cert_running (upsert)
const saveConfig = async (req, res) => {
  const b = req.body || {};
  const userName = req.headers['username'] || 'system';
  const vals = [
    b.is_auto_numbering !== false, String(b.format_prefix ?? '').toUpperCase().substring(0, 20), String(b.format_separator ?? '').substring(0, 5),
    ['', 'YY', 'YYYY', 'YYMM', 'YYYYMM', 'YYMMDD'].includes(b.format_suffix_date) ? b.format_suffix_date : '',
    Math.min(10, Math.max(1, Number(b.running_length) || 4)), Math.max(1, Number(b.next_running_number) || 1), userName,
  ];
  try {
    await ensureTable(req.dbPool);
    const existing = await req.dbPool.query(`SELECT id FROM ap_wht_cert_running ORDER BY id LIMIT 1`);
    const result = existing.rows.length
      ? await req.dbPool.query(`
          UPDATE ap_wht_cert_running SET is_auto_numbering = $1, format_prefix = $2, format_separator = $3, format_suffix_date = $4,
                 running_length = $5, next_running_number = $6, updated_by = $7, updated_at = NOW()
           WHERE id = $8 RETURNING *`, [...vals, existing.rows[0].id])
      : await req.dbPool.query(`
          INSERT INTO ap_wht_cert_running (is_auto_numbering, format_prefix, format_separator, format_suffix_date, running_length,
                 next_running_number, created_by, updated_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *`, vals);
    res.status(200).json(result.rows[0]);
  } catch (error) {
    console.error('Error saving ap_wht_cert_running:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// GET /ap_wht_cert_running/summary?prefix=&separator=&suffix_date=&length=&next=  (รูปแบบที่กำลังแก้)
// 4 เลขที่จะออกจริง (ข้ามเลขที่มีอยู่) · เลขถัดไปชนหนังสือเดิมหรือไม่ · ล่าสุดที่ออก · สถิติ · 5 ใบล่าสุด
const getSummary = async (req, res) => {
  try {
    const saved = await getConfig(req.dbPool);
    const q = req.query;
    const config = {
      format_prefix: q.prefix !== undefined ? String(q.prefix).toUpperCase() : saved.format_prefix,
      format_separator: q.separator !== undefined ? String(q.separator) : saved.format_separator,
      format_suffix_date: q.suffix_date !== undefined ? String(q.suffix_date) : saved.format_suffix_date,
      running_length: Math.min(10, Math.max(1, Number(q.length ?? saved.running_length) || 4)),
      next_running_number: Math.max(1, Number(q.next ?? saved.next_running_number) || 1),
    };
    const fmt = (n) => formatRunNumber({ ...config, next_running_number: n });
    const hasCert = (await req.dbPool.query(`SELECT to_regclass('public.ap_wht_certificate') IS NOT NULL AS ok`)).rows[0].ok;
    const nextCode = fmt(config.next_running_number);
    let collision = null;
    if (hasCert) {
      const hit = (await req.dbPool.query(`
        SELECT certificate_no AS code, cert_date::text AS cert_date, CASE WHEN cancelled_at IS NULL THEN 'Issued' ELSE 'Cancelled' END AS status
          FROM ap_wht_certificate WHERE certificate_no = $1 LIMIT 1`, [nextCode])).rows[0];
      if (hit) collision = { ...hit, next_free: (await firstFree(req.dbPool, fmt, config.next_running_number)).no };
    }
    const nextCodes = [];
    let n = collision ? collision.next_free : config.next_running_number;
    while (nextCodes.length < 4) {
      const f = await firstFree(req.dbPool, fmt, n);
      nextCodes.push(f.code);
      n = f.no + 1;
    }
    let recent = [], stats = { month_count: 0, month_tax: 0, cancelled_count: 0, pending_count: 0 };
    if (hasCert) {
      const hasCm = (await req.dbPool.query(`SELECT to_regclass('public.cm_transaction_wht') IS NOT NULL AS ok`)).rows[0].ok;
      const tax = (alias) => `COALESCE(CASE WHEN ${alias}.source = 'AP' THEN (SELECT SUM(w.wht_amount_lc) FROM ap_transaction_wht w WHERE w.header_id = ${alias}.header_id)
                               ${hasCm ? `ELSE (SELECT SUM(w.wht_amount_lc) FROM cm_transaction_wht w WHERE w.header_id = ${alias}.header_id)` : ''} END, 0)`;
      recent = (await req.dbPool.query(`
        SELECT c.id, c.certificate_no, c.cert_date::text AS cert_date, c.source, c.issued_by,
               CASE WHEN c.cancelled_at IS NULL THEN 'Issued' ELSE 'Cancelled' END AS status,
               COALESCE(a.doc_no, ${hasCm ? 'm.doc_no' : 'NULL'}) AS doc_no,
               COALESCE(NULLIF(to_jsonb(a)->>'bill_to_name', ''), v.vendor_name_th, ${hasCm ? 'm.counterparty_name' : 'NULL'}) AS payee_name,
               COALESCE(NULLIF(v.vendor_name_en, ''), v.vendor_name_th, ${hasCm ? 'm.counterparty_name' : 'NULL'}) AS payee_name_en,
               ${tax('c')}::float AS wht_amount
          FROM ap_wht_certificate c
          LEFT JOIN ap_transaction a ON c.source = 'AP' AND a.id = c.header_id
          LEFT JOIN ap_vendor v ON v.id = a.vendor_id
          ${hasCm ? `LEFT JOIN cm_transaction m ON c.source = 'CM' AND m.id = c.header_id` : ''}
         ORDER BY c.issued_at DESC NULLS LAST, c.id DESC LIMIT 5`)).rows;
      stats = (await req.dbPool.query(`
        SELECT COUNT(*) FILTER (WHERE cancelled_at IS NULL AND date_trunc('month', cert_date) = date_trunc('month', CURRENT_DATE))::int AS month_count,
               COALESCE(SUM(${tax('c')}) FILTER (WHERE cancelled_at IS NULL AND date_trunc('month', cert_date) = date_trunc('month', CURRENT_DATE)), 0)::float AS month_tax,
               COUNT(*) FILTER (WHERE cancelled_at IS NOT NULL)::int AS cancelled_count
          FROM ap_wht_certificate c`)).rows[0];
      // เอกสารจ่ายที่มีภาษีหัก Posted แล้วแต่ยังไม่ออกเลขที่
      stats.pending_count = Number((await req.dbPool.query(`
        SELECT (SELECT COUNT(*) FROM ap_transaction t WHERE t.status = 'Posted'
                   AND EXISTS (SELECT 1 FROM ap_transaction_wht w WHERE w.header_id = t.id AND w.wht_amount_lc > 0)
                   AND NOT EXISTS (SELECT 1 FROM ap_wht_certificate c WHERE c.source = 'AP' AND c.header_id = t.id AND c.cancelled_at IS NULL))
             ${hasCm ? `+ (SELECT COUNT(*) FROM cm_transaction t JOIN sa_module_document d ON d.id = t.doc_id AND d.sys_doc_type = '20'
                   WHERE t.status = 'Posted' AND EXISTS (SELECT 1 FROM cm_transaction_wht w WHERE w.header_id = t.id AND w.wht_amount_lc > 0)
                   AND NOT EXISTS (SELECT 1 FROM ap_wht_certificate c WHERE c.source = 'CM' AND c.header_id = t.id AND c.cancelled_at IS NULL))` : ''} AS n`)).rows[0].n);
    }
    res.status(200).json({ next_codes: nextCodes, collision, last_issued: recent[0] || null, recent, ...stats });
  } catch (error) {
    console.error('Error fetching ap_wht_cert_running summary:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

module.exports = { fetchConfig, saveConfig, getSummary, getConfig, lockConfig, saveNext, firstFree, formatRunNumber };
