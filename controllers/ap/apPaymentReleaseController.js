// controllers/ap/apPaymentReleaseController.js — ศูนย์ปล่อยจ่าย (ApPaymentReleaseScreen) เฟส 3 การจ่ายชำระใหม่ 2026-12-26
//   รอปล่อยจ่าย (ใบขออนุมัติจ่ายที่อนุมัติแล้ว) / ไฟล์โอนที่ต้องสร้าง / เช็ครอพิมพ์ / ไฟล์โอนที่สร้างแล้ว (ล็อก, รอธนาคาร)
//   บัญชีผู้ขายรออนุมัติ / ระงับการจ่าย
//   เฟส 4: ผลการโอนจากธนาคาร (นำเข้าไฟล์ผล / บันทึกเอง) — utils/apBankResult.js
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const PC = require('../../utils/apPaymentControl');
const { loadPaymentPolicy, releaseBlockReason, isCreator } = require('../../utils/apPaymentPolicy');
const { ensureBankItemColumns } = require('../../utils/cmBankItems');
const runCtl = require('./apPaymentRunController');
const fileCtl = require('../cm/cmBankFileExportController');
const BR = require('../../utils/apBankResult');
const { today } = require('../../utils/dateUtil');

const uid = (req) => Number(req.headers['userid']) || null;
const uname = (req) => req.headers['username'] || null;
const fail = (res, err, label) => {
  if (!err.status) console.error(`ap release ${label}:`, err);
  res.status(httpStatus(err)).json({ message: err.message || 'Internal server error', code: err.code });
};

// ผู้ปล่อยจ่ายเท่านั้นที่สร้าง/ยกเลิกไฟล์โอนได้ เมื่อนโยบายกำหนดให้มีผู้ปล่อยจ่ายแยก
const assertReleaser = async (db, req) => {
  const p = await loadPaymentPolicy(db);
  if (p.require_releaser && !p.releasers.some((r) => Number(r.user_id) === uid(req))) {
    throw PC.httpErr(403, 'นโยบายการจ่ายกำหนดให้ผู้ปล่อยจ่ายเท่านั้นที่สร้าง/ยกเลิกไฟล์โอนได้');
  }
};

// รายการจ่ายโอน (cm_payment) ของรอบที่ยังไม่อยู่ในไฟล์ Active
const PENDING_TRANSFER_SQL = `
  SELECT p.id, p.ap_payment_run_id AS run_id, p.amount_lc::float AS amount_lc, p.bank_account_id
    FROM cm_payment p
   WHERE p.ap_payment_run_id IS NOT NULL AND p.status <> 'Voided'
     AND UPPER(COALESCE(p.payment_method_type, '')) IN ('TRANSFER', 'MOBILE_BANKING')
     AND NOT EXISTS (SELECT 1 FROM cm_bank_file_export_line l JOIN cm_bank_file_export_log g ON g.id = l.log_id
                      WHERE l.payment_id = p.id AND g.status = 'Active' AND ${PC.lineLocks('l')})`;

// GET /ap_payment_release/summary
const fetchSummary = async (req, res) => {
  const db = req.dbPool;
  try {
    await ensureBankItemColumns(db);
    await PC.ensureControlSchema(db);
    const policy = await loadPaymentPolicy(db);
    const userId = uid(req); const userName = uname(req);

    // 1) รอปล่อยจ่าย
    const runs = (await db.query(`
      SELECT r.id, r.run_number, r.run_date, r.payment_date, r.created_by, r.description,
             pm.method_name_th AS method_name, pm.method_type,
             ba.account_code AS bank_account_code, ba.account_name_th AS bank_account_name,
             (SELECT COUNT(DISTINCT d.vendor_id)::int FROM ap_payment_run_detail d WHERE d.run_id = r.id) AS vendor_count,
             (SELECT string_agg(a.approver_user_name, ', ' ORDER BY a.sequence_no) FROM doc_approval a
               WHERE a.doc_kind = 'AP_PAYRUN' AND a.record_id = r.id AND a.status = 'Approved') AS approved_by
        FROM ap_payment_run r
        LEFT JOIN cm_payment_method pm ON pm.id = r.payment_method_id
        LEFT JOIN cm_bank_account ba ON ba.id = r.cm_bank_account_id
       WHERE r.status = 'Approved'
       ORDER BY COALESCE(r.payment_date, r.run_date), r.id`)).rows;
    const RD = require('../../utils/apRunDeduction');
    for (const r of runs) {
      r.net_amount_lc = (await RD.runTotals(db, r.id)).net;
      r.release_block = await releaseBlockReason(db, r, userId, userName, policy);
      try { await runCtl.assertRunPayable(db, r); r.payable_block = null; } catch (e) { r.payable_block = e.message; }
      try {
        const full = (await db.query(`SELECT * FROM ap_payment_run WHERE id=$1`, [r.id])).rows[0];
        if (full.payment_method_id && !full.cm_bank_account_id) {
          const m = (await db.query(`SELECT method_type FROM cm_payment_method WHERE id=$1`, [full.payment_method_id])).rows[0];
          if (m && ['TRANSFER', 'CHECK', 'MOBILE_BANKING'].includes(String(m.method_type || '').toUpperCase())) {
            r.payable_block = [r.payable_block, 'ยังไม่ได้เลือก "จ่ายจากบัญชีธนาคาร"'].filter(Boolean).join('\n');
          }
        }
      } catch (_) { /* ignore */ }
    }

    // 2) ไฟล์โอนที่ต้องสร้าง (ต่อรอบ)
    const files_to_create = (await db.query(`
      SELECT x.run_id, r.run_number, r.payment_date, r.bank_file_format_id AS format_id, f.format_name,
             ba.account_code AS bank_account_code, ba.account_name_th AS bank_account_name,
             COUNT(*)::int AS row_count, SUM(x.amount_lc)::float AS total_amount, array_agg(x.id ORDER BY x.id) AS payment_ids
        FROM (${PENDING_TRANSFER_SQL}) x
        JOIN ap_payment_run r ON r.id = x.run_id
        LEFT JOIN cm_bank_file_format f ON f.id = r.bank_file_format_id
        LEFT JOIN cm_bank_account ba ON ba.id = x.bank_account_id
       GROUP BY x.run_id, r.run_number, r.payment_date, r.bank_file_format_id, f.format_name, ba.account_code, ba.account_name_th
       ORDER BY r.payment_date, r.run_number`)).rows;

    // 3) เช็คจากเจ้าหนี้ที่ยังไม่เคยพิมพ์
    const hasPrintLog = (await db.query(`SELECT to_regclass('public.cm_check_print_log') IS NOT NULL AS ok`)).rows[0].ok;
    const cheques = (await db.query(`
      SELECT p.id, p.ap_doc_no, p.payment_date, p.check_no, p.check_date, p.payee_code, p.payee_name_th,
             p.amount_lc::float AS amount_lc, r.run_number, ba.account_code AS bank_account_code
        FROM cm_payment p
        LEFT JOIN ap_payment_run r ON r.id = p.ap_payment_run_id
        LEFT JOIN cm_bank_account ba ON ba.id = p.bank_account_id
       WHERE p.ap_transaction_id IS NOT NULL AND p.status <> 'Voided'
         AND UPPER(COALESCE(p.payment_method_type, '')) = 'CHECK'
         AND COALESCE(p.is_reconciled, false) = false
         ${hasPrintLog ? 'AND NOT EXISTS (SELECT 1 FROM cm_check_print_log l WHERE l.payment_id = p.id)' : ''}
       ORDER BY COALESCE(p.check_date, p.payment_date), p.check_no NULLS LAST
       LIMIT 300`)).rows;

    // 4) ไฟล์โอนที่สร้างแล้ว (90 วัน) + ความคืบหน้าการกระทบยอด
    const files = (await db.query(`
      SELECT g.id, g.file_name, g.format_name, g.row_count, g.total_amount::float AS total_amount, g.created_by, g.created_at,
             g.status, g.file_hash, g.cancel_reason, g.cancelled_by, g.cancelled_at, r.run_number,
             ba.account_code AS bank_account_code,
             (SELECT COUNT(*)::int FROM cm_bank_file_export_line l JOIN cm_payment p ON p.id = l.payment_id
               WHERE l.log_id = g.id AND (COALESCE(p.is_reconciled, false) OR p.status = 'Cleared')) AS cleared_count,
             (SELECT COUNT(*)::int FROM cm_bank_file_export_line l WHERE l.log_id = g.id AND l.result_status = 'Success') AS success_count,
             (SELECT COUNT(*)::int FROM cm_bank_file_export_line l WHERE l.log_id = g.id AND l.result_status = 'Failed') AS failed_count,
             (SELECT COUNT(*)::int FROM cm_bank_file_export_line l JOIN cm_payment p ON p.id = l.payment_id
               WHERE l.log_id = g.id AND l.result_status = 'Failed' AND p.status <> 'Voided'
                 AND NOT EXISTS (SELECT 1 FROM cm_bank_file_export_line l2 JOIN cm_bank_file_export_log g2 ON g2.id = l2.log_id
                                  WHERE l2.payment_id = l.payment_id AND l2.id <> l.id AND g2.status = 'Active'
                                    AND ${PC.lineLocks('l2')})) AS failed_open_count
        FROM cm_bank_file_export_log g
        LEFT JOIN ap_payment_run r ON r.id = g.ap_payment_run_id
        LEFT JOIN cm_bank_account ba ON ba.id = g.bank_account_id
       WHERE g.created_at >= NOW() - INTERVAL '90 days'
       ORDER BY g.created_at DESC, g.id DESC LIMIT 200`)).rows;

    // 5) การเปลี่ยนบัญชีผู้ขาย: รออนุมัติ / อยู่ในช่วงพัก / ล่าสุด 30 วัน
    const bank_changes = (await db.query(`
      SELECT c.*, v.vendor_code, v.vendor_name_th, v.vendor_name_en
        FROM ap_vendor_bank_change c JOIN ap_vendor v ON v.id = c.vendor_id
       WHERE c.status = 'Pending' OR (c.status = 'Approved' AND c.effective_at > NOW())
          OR c.changed_at >= NOW() - INTERVAL '30 days'
       ORDER BY (c.status = 'Pending') DESC, c.id DESC LIMIT 200`)).rows
      .map((c) => ({ ...c, is_self: isCreator(c.changed_by_id ?? c.changed_by, userId, userName) || (c.changed_by && c.changed_by === userName),
                     in_hold: c.status === 'Approved' && c.effective_at && new Date(c.effective_at) > new Date() }));

    // 6) ระงับการจ่าย
    const hold_vendors = (await db.query(`
      SELECT v.id, v.vendor_code, v.vendor_name_th, v.vendor_name_en, v.payment_hold_reason, v.payment_hold_by, v.payment_hold_at,
             (SELECT COALESCE(SUM(t.balance_amount_lc), 0)::float FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
               WHERE t.vendor_id = v.id AND t.status = 'Posted' AND d.sys_doc_type IN ('10','50','55') AND t.balance_amount_lc > 0.005) AS open_amount
        FROM ap_vendor v WHERE v.payment_hold ORDER BY v.vendor_code`)).rows;
    const hold_invoices = (await db.query(`
      SELECT t.id, t.doc_no, t.doc_date, t.due_date, t.ref_no, t.balance_amount_lc::float AS balance_amount_lc,
             t.payment_hold_reason, t.payment_hold_by, t.payment_hold_at, v.vendor_code, v.vendor_name_th, v.vendor_name_en
        FROM ap_transaction t JOIN ap_vendor v ON v.id = t.vendor_id
       WHERE t.payment_hold AND t.status = 'Posted' ORDER BY t.due_date NULLS LAST, t.doc_no`)).rows;

    res.json({
      policy: {
        control_level: policy.control_level, require_releaser: policy.require_releaser,
        bank_change_approval: policy.bank_change_approval, bank_change_hold_days: policy.bank_change_hold_days,
        releasers: policy.releasers,
        is_releaser: policy.releasers.some((r) => Number(r.user_id) === userId),
      },
      runs, files_to_create, cheques, files, bank_changes, hold_vendors, hold_invoices,
    });
  } catch (err) { fail(res, err, 'summary'); }
};

// GET /ap_payment_release/doc_types — ประเภทเอกสารจ่ายชำระ (AP '80') สำหรับปล่อยจ่าย
const fetchDocTypes = async (req, res) => {
  try {
    const rows = (await req.dbPool.query(`
      SELECT d.id, d.doc_code, d.doc_name_thai, d.doc_name_eng
        FROM sa_module_document d
       WHERE d.sys_module = '21' AND d.sys_doc_type = '80' AND COALESCE(d.is_doc_type, true) AND COALESCE(d.is_active, true)
       ORDER BY d.doc_code`)).rows;
    res.json(rows);
  } catch (err) { fail(res, err, 'doc types'); }
};

// POST /ap_payment_release/runs/:id/release { doc_id, post } — ปล่อยจ่าย = ส่งชำระ (ตรวจผู้ปล่อยจ่ายใน finalizeRun)
const releaseRun = (req, res) => runCtl.finalizeRun(req, res);

// POST /ap_payment_release/runs/:id/bank_file { format_id? } — สร้างไฟล์โอนของรอบ (รายการที่ยังไม่อยู่ในไฟล์) แล้วล็อก
const createRunFile = async (req, res) => {
  const client = await req.dbPool.connect();
  let began = false;
  try {
    await ensureBankItemColumns(client);
    await PC.ensureControlSchema(req.dbPool);
    await assertReleaser(client, req);
    await client.query('BEGIN'); began = true;
    const run = (await client.query(`SELECT * FROM ap_payment_run WHERE id=$1`, [req.params.id])).rows[0];
    if (!run) throw PC.httpErr(404, 'Not found');
    const pend = (await client.query(`SELECT * FROM (${PENDING_TRANSFER_SQL}) x WHERE x.run_id = $1 ORDER BY x.id`, [run.id])).rows;
    if (!pend.length) throw PC.httpErr(400, 'รอบนี้ไม่มีรายการโอนที่รอสร้างไฟล์');
    const formatId = Number(req.body?.format_id) || run.bank_file_format_id;
    if (!formatId) throw PC.httpErr(400, 'ใบขออนุมัติจ่ายนี้ยังไม่ได้เลือกรูปแบบไฟล์ธนาคาร');
    const out = await fileCtl.createBankFile(client, {
      formatId, paymentIds: pend.map((p) => p.id), bankAccountId: run.cm_bank_account_id || pend[0].bank_account_id,
      runId: run.id, userName: uname(req),
    });
    await client.query('COMMIT');
    res.json(out);
  } catch (err) {
    if (began) await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'bank file');
  } finally { client.release(); }
};

// GET /ap_payment_release/files/:id — เนื้อไฟล์ + ตรวจ hash
const fetchFile = async (req, res) => {
  try {
    await PC.ensureControlSchema(req.dbPool);
    const r = (await req.dbPool.query(`SELECT * FROM cm_bank_file_export_log WHERE id=$1`, [req.params.id])).rows[0];
    if (!r) return res.status(404).json({ message: 'Not found' });
    r.hash_ok = !r.file_hash || PC.sha256(r.content) === r.file_hash;
    res.json(r);
  } catch (err) { fail(res, err, 'file'); }
};

// PUT /ap_payment_release/files/:id/cancel { reason }
const cancelFile = async (req, res) => {
  try {
    await assertReleaser(req.dbPool, req);
    await PC.cancelFile(req.dbPool, req.params.id, req.body?.reason, uname(req));
    res.json({ message: 'ยกเลิกไฟล์แล้ว รายการในไฟล์สร้างไฟล์ใหม่หรือถอยใบจ่ายได้' });
  } catch (err) { fail(res, err, 'cancel file'); }
};

// PUT /ap_payment_release/bank_changes/:id/approve|reject { note }
const decide = (approve) => async (req, res) => {
  const client = await req.dbPool.connect();
  try {
    await PC.ensureControlSchema(req.dbPool);
    await client.query('BEGIN');
    await PC.decideBankChange(client, req.params.id, { approve, note: req.body?.note }, { userName: uname(req), userId: uid(req) });
    await client.query('COMMIT');
    res.json({ message: approve ? 'อนุมัติการเปลี่ยนบัญชีแล้ว' : 'ไม่อนุมัติ — คืนบัญชีเดิมให้ผู้ขายแล้ว' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'bank change');
  } finally { client.release(); }
};

// GET /ap_payment_release/hold_search?q= — ค้นผู้ขาย + ใบตั้งหนี้คงค้าง เพื่อระงับ/ปลดระงับ
const holdSearch = async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ vendors: [], invoices: [] });
  try {
    await PC.ensureControlSchema(req.dbPool);
    const like = `%${q.toUpperCase()}%`;
    const vendors = (await req.dbPool.query(`
      SELECT v.id, v.vendor_code, v.vendor_name_th, v.vendor_name_en, v.payment_hold, v.payment_hold_reason
        FROM ap_vendor v
       WHERE UPPER(v.vendor_code) LIKE $1 OR UPPER(v.vendor_name_th) LIKE $1 OR UPPER(COALESCE(v.vendor_name_en, '')) LIKE $1
       ORDER BY v.vendor_code LIMIT 30`, [like])).rows;
    const invoices = (await req.dbPool.query(`
      SELECT t.id, t.doc_no, t.doc_date, t.due_date, t.ref_no, t.balance_amount_lc::float AS balance_amount_lc,
             t.payment_hold, t.payment_hold_reason, v.vendor_code, v.vendor_name_th, v.vendor_name_en
        FROM ap_transaction t JOIN ap_vendor v ON v.id = t.vendor_id JOIN sa_module_document d ON d.id = t.doc_id
       WHERE t.status = 'Posted' AND d.sys_doc_type IN ('10','50','55') AND t.balance_amount_lc > 0.005
         AND (UPPER(t.doc_no) LIKE $1 OR UPPER(COALESCE(t.ref_no, '')) LIKE $1 OR UPPER(v.vendor_code) LIKE $1 OR UPPER(v.vendor_name_th) LIKE $1)
       ORDER BY t.due_date NULLS LAST, t.doc_no LIMIT 50`, [like])).rows;
    res.json({ vendors, invoices });
  } catch (err) { fail(res, err, 'hold search'); }
};

// PUT /ap_payment_release/hold/vendor/:id | /hold/invoice/:id { hold, reason }
const setHold = (table) => async (req, res) => {
  try {
    await PC.setHold(req.dbPool, table, req.params.id, req.body || {}, uname(req));
    res.json({ message: req.body?.hold ? 'ระงับการจ่ายแล้ว' : 'ปลดระงับการจ่ายแล้ว' });
  } catch (err) { fail(res, err, 'hold'); }
};

// ---------- ผลการโอนจากธนาคาร (เฟส 4) ----------
const ensureResultMap = async (db) => db.query(`
  CREATE TABLE IF NOT EXISTS ap_bank_result_map (
    format_id  INTEGER PRIMARY KEY,
    mapping    JSONB NOT NULL DEFAULT '{}',
    updated_by VARCHAR(100),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);

// GET /ap_payment_release/files/:id/lines — บรรทัดของไฟล์ + ผลการโอน + การตั้งค่าคอลัมน์ไฟล์ผลที่จำไว้ของรูปแบบนี้
const fetchFileLines = async (req, res) => {
  try {
    await PC.ensureControlSchema(req.dbPool);
    await ensureResultMap(req.dbPool);
    const file = (await req.dbPool.query(`
      SELECT g.id, g.file_name, g.format_id, g.format_name, g.row_count, g.total_amount::float AS total_amount, g.status,
             g.created_by, g.created_at, r.run_number, ba.account_code AS bank_account_code, ba.account_name_th AS bank_account_name
        FROM cm_bank_file_export_log g
        LEFT JOIN ap_payment_run r ON r.id = g.ap_payment_run_id
        LEFT JOIN cm_bank_account ba ON ba.id = g.bank_account_id
       WHERE g.id = $1`, [req.params.id])).rows[0];
    if (!file) return res.status(404).json({ message: 'Not found' });
    const map = file.format_id
      ? (await req.dbPool.query(`SELECT mapping FROM ap_bank_result_map WHERE format_id = $1`, [file.format_id])).rows[0]?.mapping || null
      : null;
    res.json({ file, lines: await BR.loadFileLines(req.dbPool, file.id), result_map: map });
  } catch (err) { fail(res, err, 'file lines'); }
};

// POST /ap_payment_release/files/:id/match { rows: [{ ref, account, amount, ok, note, date }], mapping? }
// จับคู่แถวของไฟล์ผลกับบรรทัดไฟล์โอน (ยังไม่บันทึก) + จำการตั้งค่าคอลัมน์ของรูปแบบนี้
const matchResults = async (req, res) => {
  try {
    await PC.ensureControlSchema(req.dbPool);
    const file = (await req.dbPool.query(`SELECT id, format_id FROM cm_bank_file_export_log WHERE id = $1`, [req.params.id])).rows[0];
    if (!file) return res.status(404).json({ message: 'Not found' });
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (!rows.length) return res.status(400).json({ message: 'ไฟล์ผลไม่มีรายการ' });
    if (file.format_id && req.body?.mapping && typeof req.body.mapping === 'object') {
      await ensureResultMap(req.dbPool);
      await req.dbPool.query(`
        INSERT INTO ap_bank_result_map (format_id, mapping, updated_by, updated_at) VALUES ($1, $2, $3, NOW())
        ON CONFLICT (format_id) DO UPDATE SET mapping = EXCLUDED.mapping, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [file.format_id, JSON.stringify(req.body.mapping), uname(req)]);
    }
    const lines = await BR.loadFileLines(req.dbPool, file.id);
    res.json({ matches: BR.matchRows(lines, rows), lines });
  } catch (err) { fail(res, err, 'match results'); }
};

// POST /ap_payment_release/files/:id/results { date, items: [{ line_id, status, date?, ref?, note? }] }
const saveResults = async (req, res) => {
  const client = await req.dbPool.connect();
  let began = false;
  try {
    await PC.ensureControlSchema(req.dbPool);
    await assertReleaser(client, req);
    await client.query('BEGIN'); began = true;
    const r = await BR.applyResults(client, req.params.id, req.body?.items, {
      userName: uname(req), userId: uid(req), defaultDate: req.body?.date || today(),
    });
    await client.query('COMMIT');
    res.json({ ...r, message: `บันทึกผลการโอนแล้ว: สำเร็จ ${r.success} (เคลียร์รายการจ่าย ${r.cleared}) ไม่สำเร็จ ${r.failed}` });
  } catch (err) {
    if (began) await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'save results');
  } finally { client.release(); }
};

// PUT /ap_payment_release/file_lines/:id/clear_result — ล้างผลที่บันทึกผิด
const clearLineResult = async (req, res) => {
  const client = await req.dbPool.connect();
  let began = false;
  try {
    await PC.ensureControlSchema(req.dbPool);
    await assertReleaser(client, req);
    await client.query('BEGIN'); began = true;
    await BR.clearResult(client, req.params.id);
    await client.query('COMMIT');
    res.json({ message: 'ล้างผลการโอนแล้ว' });
  } catch (err) {
    if (began) await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'clear result');
  } finally { client.release(); }
};

// POST /ap_payment_release/file_lines/:id/return_to_open { reason } — โอนไม่สำเร็จ → ยกเลิกใบจ่ายชำระ ใบตั้งหนี้กลับเป็นรอจ่าย
const returnLineToOpen = async (req, res) => {
  const client = await req.dbPool.connect();
  let began = false;
  try {
    await PC.ensureControlSchema(req.dbPool);
    await assertReleaser(client, req);
    await client.query('BEGIN'); began = true;
    const r = await BR.returnToOpen(client, req.params.id, req.body?.reason, { userId: uid(req), userName: uname(req) });
    await client.query('COMMIT');
    res.json({ message: `ยกเลิกใบจ่ายชำระ ${r.ap_doc_no || ''} แล้ว ใบตั้งหนี้กลับเป็นรอจ่าย เลือกเข้ารอบการจ่ายถัดไปได้` });
  } catch (err) {
    if (began) await client.query('ROLLBACK').catch(() => {});
    fail(res, err, 'return to open');
  } finally { client.release(); }
};

module.exports = {
  fetchFileLines, matchResults, saveResults, clearLineResult, returnLineToOpen,
  fetchSummary, fetchDocTypes, releaseRun, createRunFile, fetchFile, cancelFile,
  approveBankChange: decide(true), rejectBankChange: decide(false), holdSearch,
  holdVendor: setHold('ap_vendor'), holdInvoice: setHold('ap_transaction'),
};
