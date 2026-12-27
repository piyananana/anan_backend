// controllers/ap/apWhtCertificateController.js — หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ): รายการ / ออกเลขที่ / ยกเลิก (user 2026-12-13)
//   1 ใบต่อ 1 เอกสารจ่าย (ใบจ่ายชำระ AP '80' หรือรายจ่าย CM '20' ที่ Posted) — รวมทุกบรรทัดภาษีหักของเอกสารนั้น
//   ออกเลขที่: ผู้ใช้กดปุ่ม "ออกเลขที่" เอง (user 2026-12-13) — รูปแบบเลขที่ตามหน้าจอ "เลขที่อัตโนมัติหนังสือรับรองหัก ณ ที่จ่าย"
//     (ap_wht_cert_running: อักษรนำหน้า + วันที่ YY/YYYY/YYMM/YYYYMM ตามวันที่เอกสารจ่าย + ตัวคั่น + เลขลำดับ — เหมือนเลขที่ใบอนุมัติจ่าย)
//     ปิดเลขที่อัตโนมัติ = ออกทีละใบโดยพิมพ์เลขที่เอง; เลขที่ซ้ำไม่ได้ ข้ามเลขที่มีอยู่แล้ว
//   ยกเลิก: ต้องระบุเหตุผล เลขเดิมไม่นำกลับมาใช้ ออกใหม่ได้เลขถัดไป
//   พิมพ์: แบบฟอร์มพิมพ์กลาง แหล่งข้อมูล WHT_CERT (utils/printSourcesWht.js) — ยังไม่ออกเลข = ร่าง (ลายน้ำ)
const { httpStatus } = require('../../utils/httpStatus');
const fs = require('fs');
const path = require('path');
const running = require('./apWhtCertRunningController');
// ตาราง ap_wht_certificate + ap_wht_cert_running — sql/ap_wht_certificate.sql (index.js รันให้ทุกฐานข้อมูลตอนเริ่ม)
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, '..', '..', 'sql', 'ap_wht_certificate.sql'), 'utf8');
const ensured = new Set();
const ensureSchema = async (db) => {
  const key = db.options?.database || db.database || 'default';
  if (ensured.has(key)) return;
  await db.query(SCHEMA_SQL);
  if (typeof db.release !== 'function') ensured.add(key); // client ใน transaction อาจ rollback — ไม่จำ
};

const ymd = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.substring(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const hasCmTable = async (db) => (await db.query(`SELECT to_regclass('public.cm_transaction_wht') IS NOT NULL AS ok`)).rows[0].ok;

// ประเภทเอกสารจ่ายที่ผู้ใช้มีสิทธิ์ (sa_user_document) — เหมือนแหล่งข้อมูลพิมพ์ WHT_CERT
const permittedDocIds = async (db, userId) => (await db.query(`
  SELECT m.id FROM sa_module_document m JOIN sa_user_document u ON u.doc_id = m.id
   WHERE u.user_id = $1 AND m.is_doc_type = TRUE
     AND ((m.sys_module = '21' AND m.sys_doc_type = '80') OR (m.sys_module = '81' AND m.sys_doc_type = '20'))`, [userId])).rows.map(r => r.id);

/**
 * เอกสารจ่ายที่มีภาษีหัก (รวมต่อเอกสาร) — $1 = doc_id ที่มีสิทธิ์, where: เงื่อนไขเพิ่ม (alias doc)
 */
const docsSql = (withCm, where) => `
  SELECT * FROM (
    SELECT 'AP'::varchar AS source, t.id AS header_id, t.doc_id, t.doc_no, t.doc_date, t.status,
           v.vendor_code AS payee_code,
           COALESCE(NULLIF(to_jsonb(t)->>'bill_to_name', ''), v.vendor_name_th) AS payee_name_th,
           COALESCE(NULLIF(to_jsonb(t)->>'bill_to_name', ''), v.vendor_name_en) AS payee_name_en,
           CASE WHEN NULLIF(to_jsonb(t)->>'bill_to_name', '') IS NOT NULL THEN to_jsonb(t)->>'bill_to_tax_id' ELSE v.tax_id END AS tax_id,
           COALESCE(v.vendor_type, 'juristic') AS payee_type,
           SUM(w.base_amount_lc) AS base_amount, SUM(w.wht_amount_lc) AS wht_amount
      FROM ap_transaction_wht w
      JOIN ap_transaction t ON t.id = w.header_id
      JOIN ap_vendor v ON v.id = t.vendor_id
     WHERE w.wht_amount_lc > 0
     GROUP BY t.id, v.id
    ${withCm ? `
    UNION ALL
    SELECT 'CM', t.id, t.doc_id, t.doc_no, t.doc_date, t.status, t.party_code, t.counterparty_name, t.counterparty_name, t.party_tax_id,
           COALESCE(t.party_type, 'juristic'), SUM(w.base_amount_lc), SUM(w.wht_amount_lc)
      FROM cm_transaction_wht w
      JOIN cm_transaction t ON t.id = w.header_id
      JOIN sa_module_document cd ON cd.id = t.doc_id AND cd.sys_doc_type = '20'
     WHERE w.wht_amount_lc > 0
     GROUP BY t.id` : ''}
  ) doc
  WHERE doc.doc_id = ANY($1::int[]) AND ${where}`;

// GET /ap_wht_certificate?month=&year=&pnd_form=(pnd3|pnd53)&status=(issued|pending)&code_from=&code_to=&include_cm=
const listCertificates = async (req, res) => {
  const month = parseInt(req.query.month, 10), year = parseInt(req.query.year, 10);
  if (!month || !year) return res.status(400).json({ message: 'กรุณาระบุเดือนและปี', message_en: 'Month and year are required' });
  try {
    await ensureSchema(req.dbPool);
    const withCm = req.query.include_cm !== 'false' && await hasCmTable(req.dbPool);
    const docIds = await permittedDocIds(req.dbPool, Number(req.headers.userid) || 0);
    const params = [docIds, month, year];
    const f = [`EXTRACT(MONTH FROM doc.doc_date) = $2`, `EXTRACT(YEAR FROM doc.doc_date) = $3`, `doc.status = 'Posted'`];
    if (req.query.pnd_form === 'pnd3') f.push(`doc.payee_type = 'individual'`);
    if (req.query.pnd_form === 'pnd53') f.push(`doc.payee_type <> 'individual'`);
    if (req.query.code_from) { params.push(req.query.code_from); f.push(`doc.payee_code >= $${params.length}`); }
    if (req.query.code_to) { params.push(req.query.code_to); f.push(`doc.payee_code <= $${params.length}`); }
    const hasLog = (await req.dbPool.query(`SELECT to_regclass('public.im_print_log') IS NOT NULL AS ok`)).rows[0].ok;
    const sql = `
      SELECT doc.*, c.id AS certificate_id, c.certificate_no, c.cert_date, c.issued_at, c.issued_by, c.payer_option,
             ${hasLog ? `(SELECT MAX(l.print_no) FROM im_print_log l WHERE l.doc_module = 'WHT' AND l.record_id = c.id)` : 'NULL'}::int AS print_count
        FROM (${docsSql(withCm, f.join(' AND '))}) doc
        LEFT JOIN ap_wht_certificate c ON c.source = doc.source AND c.header_id = doc.header_id AND c.cancelled_at IS NULL
       ORDER BY doc.doc_date, doc.doc_no`;
    let rows = (await req.dbPool.query(sql, params)).rows;
    if (req.query.status === 'issued') rows = rows.filter(r => r.certificate_id);
    if (req.query.status === 'pending') rows = rows.filter(r => !r.certificate_id);
    // key ของแหล่งข้อมูลพิมพ์ WHT_CERT
    rows = rows.map(r => ({ ...r, print_key: r.certificate_id ? `WHT:${r.certificate_id}` : `W${r.source}:${r.header_id}` }));

    // ใบที่ออกแล้วแต่เอกสารจ่ายไม่ Posted แล้ว (ย้อนเป็นร่าง/ยกเลิก) — แจ้งให้ยกเลิกหนังสือ
    const orphans = (await req.dbPool.query(`
      SELECT c.id AS certificate_id, c.certificate_no, c.cert_date, c.source, c.header_id,
             COALESCE(a.doc_no, m.doc_no) AS doc_no, COALESCE(a.status, m.status) AS status
        FROM ap_wht_certificate c
        LEFT JOIN ap_transaction a ON c.source = 'AP' AND a.id = c.header_id
        ${withCm ? `LEFT JOIN cm_transaction m ON c.source = 'CM' AND m.id = c.header_id` : `LEFT JOIN (SELECT NULL::int id, NULL::varchar doc_no, NULL::varchar status) m ON FALSE`}
       WHERE c.cancelled_at IS NULL
         AND EXTRACT(MONTH FROM c.cert_date) = $1 AND EXTRACT(YEAR FROM c.cert_date) = $2
         AND COALESCE(a.status, m.status, '') <> 'Posted'
       ORDER BY c.certificate_no`, [month, year])).rows;

    const cfg = await running.getConfig(req.dbPool);
    res.json({
      rows, orphans,
      auto_numbering: cfg.is_auto_numbering !== false,
      next_sample: running.formatRunNumber(cfg, `${year}-${String(month).padStart(2, '0')}-01`),
      no_doc_rights: !docIds.length,
    });
  } catch (e) {
    console.error('listCertificates:', e);
    res.status(httpStatus(e)).json({ message: e.message });
  }
};

// POST /ap_wht_certificate/issue  { items: [{source, header_id}], certificate_no?, payer_option? }
//   เลขที่อัตโนมัติ: ออกเรียงตามวันที่/เลขที่เอกสาร (ข้ามที่ออกแล้ว) · ปิดเลขที่อัตโนมัติ: 1 รายการ + certificate_no ที่พิมพ์เอง
const issueCertificates = async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const payerOption = [1, 2, 3, 4].includes(Number(req.body?.payer_option)) ? Number(req.body.payer_option) : 3;
  if (!items.length) return res.status(400).json({ message: 'กรุณาเลือกรายการ', message_en: 'Select item(s) first' });
  const userName = req.headers['username'] || null;
  const client = await req.dbPool.connect();
  try {
    await ensureSchema(client);
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('ap_wht_certificate'))`);
    const cfg = await running.lockConfig(client);
    const auto = cfg.is_auto_numbering !== false;
    const manualNo = `${req.body?.certificate_no ?? ''}`.trim();
    if (!auto && (items.length !== 1 || !manualNo)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        message: 'ปิดเลขที่อัตโนมัติอยู่ — ออกเลขที่ได้ครั้งละ 1 ใบ และต้องระบุเลขที่',
        message_en: 'Auto numbering is off - issue one certificate at a time and enter the number',
      });
    }
    const withCm = await hasCmTable(client);
    const docIds = await permittedDocIds(client, Number(req.headers.userid) || 0);
    const ap = items.filter(i => i.source === 'AP').map(i => Number(i.header_id)).filter(Boolean);
    const cm = items.filter(i => i.source === 'CM').map(i => Number(i.header_id)).filter(Boolean);
    const docs = (await client.query(`
      SELECT doc.* FROM (${docsSql(withCm, `((doc.source = 'AP' AND doc.header_id = ANY($2::int[])) OR (doc.source = 'CM' AND doc.header_id = ANY($3::int[])))`)}) doc
       WHERE NOT EXISTS (SELECT 1 FROM ap_wht_certificate c WHERE c.source = doc.source AND c.header_id = doc.header_id AND c.cancelled_at IS NULL)
       ORDER BY doc.doc_date, doc.doc_no`, [docIds, ap, cm])).rows;
    const notPosted = docs.filter(d => d.status !== 'Posted');
    if (notPosted.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        message: `เอกสารยังไม่ Posted: ${notPosted.map(d => d.doc_no).join(', ')}`,
        message_en: `Documents not posted: ${notPosted.map(d => d.doc_no).join(', ')}`,
      });
    }
    const issued = [];
    let next = Number(cfg.next_running_number) || 1;
    for (const d of docs) {
      let no;
      if (auto) {
        const f = await running.firstFree(client, (n) => running.formatRunNumber({ ...cfg, next_running_number: n }, ymd(d.doc_date)), next);
        no = f.code;
        next = f.no + 1;
      } else {
        no = manualNo.substring(0, 40);
        const ex = await client.query(`SELECT 1 FROM ap_wht_certificate WHERE certificate_no = $1`, [no]);
        if (ex.rows.length) {
          await client.query('ROLLBACK');
          return res.status(400).json({ message: `เลขที่ ${no} มีอยู่แล้ว`, message_en: `Number ${no} already exists` });
        }
      }
      const r = await client.query(`
        INSERT INTO ap_wht_certificate (source, header_id, certificate_no, cert_date, pnd_form, payer_option, issued_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, certificate_no`,
        [d.source, d.header_id, no, ymd(d.doc_date), d.payee_type === 'individual' ? 'pnd3' : 'pnd53', payerOption, userName]);
      issued.push({ ...r.rows[0], source: d.source, header_id: d.header_id, doc_no: d.doc_no });
    }
    if (auto && issued.length) await running.saveNext(client, cfg.id, next);
    await client.query('COMMIT');
    res.json({ issued });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('issueCertificates:', e);
    res.status(httpStatus(e)).json({ message: e.message });
  } finally {
    client.release();
  }
};

// POST /ap_wht_certificate/:id/cancel  { reason }
const cancelCertificate = async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const reason = `${req.body?.reason ?? ''}`.trim();
  if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการยกเลิก', message_en: 'Cancel reason is required' });
  try {
    await ensureSchema(req.dbPool);
    const r = await req.dbPool.query(`
      UPDATE ap_wht_certificate SET cancelled_at = NOW(), cancelled_by = $2, cancel_reason = $3
       WHERE id = $1 AND cancelled_at IS NULL RETURNING id, certificate_no`, [id, req.headers['username'] || null, reason]);
    if (!r.rows.length) return res.status(404).json({ message: 'ไม่พบหนังสือรับรอง หรือยกเลิกไปแล้ว', message_en: 'Certificate not found or already cancelled' });
    res.json(r.rows[0]);
  } catch (e) {
    console.error('cancelCertificate:', e);
    res.status(httpStatus(e)).json({ message: e.message });
  }
};

module.exports = { listCertificates, issueCertificates, cancelCertificate, ensureWhtCertSchema: ensureSchema };
