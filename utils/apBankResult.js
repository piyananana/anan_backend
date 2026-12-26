// utils/apBankResult.js — นำเข้าผลการโอนจากธนาคาร (เฟส 4 การจ่ายชำระใหม่, ผู้ใช้สั่งทำ 2026-12-26)
//   ผลรายบรรทัดของไฟล์โอน (cm_bank_file_export_line.result_*):
//     Success = ธนาคารโอนสำเร็จ → เคลียร์รายการจ่าย CM (Pending → Cleared ณ วันที่ผล + ลงบัญชีผ่านเช็คถ้าต้องลง)
//     Failed  = โอนไม่สำเร็จ → บรรทัดไม่ล็อกอีก (สร้างไฟล์ใหม่ได้) หรือ "คืนเป็นรอจ่าย" = ยกเลิกใบจ่ายชำระ AP
//               ใบตั้งหนี้ได้ยอดคงค้างคืนและเข้ารอบการจ่ายถัดไปได้
//   จับคู่แถวในไฟล์ผลของธนาคารกับบรรทัดไฟล์โอน: เลขที่อ้างอิงตรงกับเลขที่ใบจ่ายชำระ ก่อน
//     แล้วจึงเลขบัญชีผู้รับ + ยอดเงิน (ต้องตรงบรรทัดเดียว) — จับคู่ไม่ได้แสดงให้ผู้ใช้เลือกเอง
'use strict';
const PC = require('./apPaymentControl');
const { enrichPayments } = require('./cmBankFile');
const { getBaseCurrencyCode } = require('./baseCurrency');
const { checkCmPeriodOpen } = require('../controllers/cm/cmPeriodCheckHelper');
const { ensureClearGlColumns, postCheckClearGl } = require('./cmCheckClearGl');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const digits = (s) => String(s || '').replace(/\D/g, '');
const STATUSES = ['Success', 'Failed'];

/** บรรทัดของไฟล์โอน + รายการจ่าย + บัญชีผู้รับ (ตัวเดียวกับในไฟล์) */
const loadFileLines = async (db, logId) => {
  await PC.ensureFileLock(db);
  const rows = (await db.query(`
    SELECT l.id AS line_id, l.payment_id, l.result_status, to_char(l.result_date, 'YYYY-MM-DD') AS result_date,
           l.result_ref, l.result_note, l.result_by, l.result_at,
           p.ap_doc_no, p.ap_transaction_id, p.payee_code, p.payee_name_th, p.amount_lc::float AS amount_lc,
           p.status AS payment_status, COALESCE(p.is_reconciled, false) AS is_reconciled,
           to_char(p.clearing_date, 'YYYY-MM-DD') AS clearing_date,
           t.status AS ap_status, t.doc_no AS ap_txn_doc_no,
           (SELECT COUNT(*)::int FROM cm_bank_file_export_line l2 JOIN cm_bank_file_export_log g2 ON g2.id = l2.log_id
             WHERE l2.payment_id = l.payment_id AND l2.log_id <> l.log_id AND g2.status = 'Active'
               AND ${PC.lineLocks('l2')}) AS in_other_file
      FROM cm_bank_file_export_line l
      LEFT JOIN cm_payment p ON p.id = l.payment_id
      LEFT JOIN ap_transaction t ON t.id = p.ap_transaction_id
     WHERE l.log_id = $1
     ORDER BY l.id`, [logId])).rows;
  if (rows.length) {
    const en = new Map((await enrichPayments(db, rows.map((r) => r.payment_id), await getBaseCurrencyCode(db))).map((p) => [p.id, p]));
    for (const r of rows) {
      const p = en.get(r.payment_id) || {};
      r.payee_account_number = p.payee_account_number || null;
      r.payee_bank_name = p.payee_bank_name || null;
    }
  }
  return rows;
};

/**
 * จับคู่แถวผลจากธนาคาร { ref, account, amount, ok, note, date } กับบรรทัดไฟล์
 * คืน [{ index, line_id|null, status, by: 'REF'|'ACCOUNT'|null, ...แถว }]
 */
const matchRows = (lines, rows) => {
  const used = new Set();
  const out = [];
  const docKeys = lines.map((l) => ({ l, key: norm(l.ap_doc_no) }));
  for (const [index, row] of (rows || []).entries()) {
    const ref = norm(row.ref);
    const acc = digits(row.account);
    const amt = row.amount === null || row.amount === undefined || row.amount === '' ? null : r2(row.amount);
    let hit = null; let by = null;
    if (ref) {
      const c = docKeys.filter(({ l, key }) => key && !used.has(l.line_id) && (ref === key || ref.includes(key) || (ref.length >= 6 && key.includes(ref))));
      if (c.length === 1) { hit = c[0].l; by = 'REF'; }
    }
    if (!hit && acc && amt !== null) {
      const c = lines.filter((l) => !used.has(l.line_id) && digits(l.payee_account_number) === acc && Math.abs(r2(l.amount_lc) - amt) < 0.005);
      if (c.length === 1) { hit = c[0]; by = 'ACCOUNT'; }
    }
    if (hit) used.add(hit.line_id);
    out.push({
      index, line_id: hit ? hit.line_id : null, by,
      status: row.ok ? 'Success' : 'Failed',
      ref: row.ref || null, account: row.account || null, amount: amt, note: row.note || null, date: row.date || null,
      amount_mismatch: !!(hit && amt !== null && Math.abs(r2(hit.amount_lc) - amt) >= 0.005),
    });
  }
  return out;
};

/**
 * บันทึกผล (ใน transaction ของผู้เรียก) items: [{ line_id, status, date, ref, note }]
 * คืน { success, failed, cleared }
 */
const applyResults = async (client, logId, items, { userName, userId, defaultDate }) => {
  await PC.ensureFileLock(client);
  await ensureClearGlColumns(client);
  const log = (await client.query(`SELECT * FROM cm_bank_file_export_log WHERE id=$1 FOR UPDATE`, [logId])).rows[0];
  if (!log) throw PC.httpErr(404, 'ไม่พบไฟล์โอน');
  if (log.status !== 'Active') throw PC.httpErr(400, 'ไฟล์นี้ถูกยกเลิกแล้ว บันทึกผลการโอนไม่ได้');
  if (!Array.isArray(items) || !items.length) throw PC.httpErr(400, 'ไม่มีรายการผลการโอน');
  const periodCache = {};
  let success = 0; let failed = 0; let cleared = 0;
  const seen = new Set();
  for (const it of items) {
    const status = STATUSES.find((s) => s.toUpperCase() === String(it.status || '').toUpperCase());
    if (!status) throw PC.httpErr(400, 'ผลการโอนต้องเป็น สำเร็จ หรือ ไม่สำเร็จ');
    const lineId = Number(it.line_id);
    if (seen.has(lineId)) throw PC.httpErr(400, 'มีบรรทัดซ้ำในผลการโอน');
    seen.add(lineId);
    const l = (await client.query(`
      SELECT l.*, p.id AS pid, p.status AS pstatus, p.ap_doc_no
        FROM cm_bank_file_export_line l LEFT JOIN cm_payment p ON p.id = l.payment_id
       WHERE l.id = $1 AND l.log_id = $2 FOR UPDATE OF l`, [lineId, logId])).rows[0];
    if (!l) throw PC.httpErr(400, `ไม่พบบรรทัด ${lineId} ในไฟล์นี้`);
    const ref = l.ap_doc_no || String(l.payment_id);
    const date = String(it.date || defaultDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw PC.httpErr(400, 'กรุณาระบุวันที่ของผลการโอน');
    if (l.pstatus === 'Voided') throw PC.httpErr(400, `${ref}: รายการจ่ายถูกยกเลิกแล้ว`);
    if (status === 'Success') {
      if (l.pstatus === 'Pending') {
        if (!(date in periodCache)) periodCache[date] = await checkCmPeriodOpen(client, date);
        if (!periodCache[date].allowed) throw PC.httpErr(400, `${ref}: ${periodCache[date].message}`);
        const p = (await client.query(`SELECT * FROM cm_payment WHERE id=$1 FOR UPDATE`, [l.payment_id])).rows[0];
        await client.query(`
          UPDATE cm_payment SET status = 'Cleared', clearing_date = $2::date, clearing_note = $3, updated_at = NOW()
           WHERE id = $1`, [l.payment_id, date, `ผลการโอนจากธนาคาร ${log.file_name || ''}`.trim()]);
        await postCheckClearGl(client, 'PAYMENT', p, date, userId);
        cleared++;
      }
      success++;
    } else {
      // ที่เคลียร์ไปแล้ว (ด้วยผลการโอนหรือกระทบยอด) ต้องยกเลิกการเคลียร์ใน CM ก่อน
      if (l.pstatus === 'Cleared') throw PC.httpErr(400, `${ref}: รายการจ่ายเคลียร์แล้ว — ยกเลิกการเคลียร์ใน CM ก่อนบันทึกว่าโอนไม่สำเร็จ`);
      failed++;
    }
    await client.query(`
      UPDATE cm_bank_file_export_line
         SET result_status = $2, result_date = $3::date, result_ref = $4, result_note = $5, result_by = $6, result_at = NOW()
       WHERE id = $1`, [lineId, status, date, it.ref ? String(it.ref).slice(0, 200) : null, it.note || null, userName || null]);
  }
  return { success, failed, cleared };
};

/** ล้างผลของบรรทัดที่ยังไม่เคลียร์ (บันทึกผิด) — บรรทัด Success ที่เคลียร์แล้วต้องยกเลิกการเคลียร์ใน CM ก่อน */
const clearResult = async (client, lineId) => {
  const l = (await client.query(`
    SELECT l.*, p.status AS pstatus, p.ap_doc_no, g.status AS gstatus
      FROM cm_bank_file_export_line l JOIN cm_bank_file_export_log g ON g.id = l.log_id
      LEFT JOIN cm_payment p ON p.id = l.payment_id WHERE l.id = $1 FOR UPDATE OF l`, [lineId])).rows[0];
  if (!l) throw PC.httpErr(404, 'ไม่พบบรรทัด');
  if (!l.result_status) throw PC.httpErr(400, 'บรรทัดนี้ยังไม่มีผลการโอน');
  if (l.result_status === 'Success' && l.pstatus === 'Cleared') {
    throw PC.httpErr(400, `${l.ap_doc_no || ''}: รายการจ่ายเคลียร์แล้ว — ยกเลิกการเคลียร์ใน CM ก่อน`.trim());
  }
  if (l.result_status === 'Failed' && l.gstatus === 'Active') {
    // ถ้าระหว่างนั้นถูกใส่ในไฟล์อื่นแล้ว การล้างผลจะทำให้ล็อกซ้อน
    const other = (await client.query(`
      SELECT g.file_name FROM cm_bank_file_export_line l2 JOIN cm_bank_file_export_log g ON g.id = l2.log_id
       WHERE l2.payment_id = $1 AND l2.id <> $2 AND g.status = 'Active' AND ${PC.lineLocks('l2')} LIMIT 1`, [l.payment_id, lineId])).rows[0];
    if (other) throw PC.httpErr(400, `รายการนี้อยู่ในไฟล์ ${other.file_name} แล้ว ล้างผลไม่ได้`);
    if (l.pstatus === 'Voided') throw PC.httpErr(400, 'ใบจ่ายชำระถูกยกเลิกแล้ว ล้างผลไม่ได้');
  }
  await client.query(`
    UPDATE cm_bank_file_export_line SET result_status = NULL, result_date = NULL, result_ref = NULL, result_note = NULL,
           result_by = NULL, result_at = NULL WHERE id = $1`, [lineId]);
};

/**
 * คืนเป็นรอจ่าย: ยกเลิกใบจ่ายชำระ AP ของบรรทัดที่โอนไม่สำเร็จ (ใน transaction ของผู้เรียก)
 * voidApDocument คืนยอดคงค้างให้ใบตั้งหนี้ + ยกเลิกรายการจ่าย CM ที่ยังรอเคลียร์
 */
const returnToOpen = async (client, lineId, reason, { userId, userName }) => {
  const why = String(reason || '').trim();
  if (!why) throw PC.httpErr(400, 'กรุณาระบุเหตุผล');
  const l = (await client.query(`
    SELECT l.*, p.status AS pstatus, p.ap_transaction_id, p.ap_doc_no
      FROM cm_bank_file_export_line l LEFT JOIN cm_payment p ON p.id = l.payment_id
     WHERE l.id = $1 FOR UPDATE OF l`, [lineId])).rows[0];
  if (!l) throw PC.httpErr(404, 'ไม่พบบรรทัด');
  if (l.result_status !== 'Failed') throw PC.httpErr(400, 'คืนเป็นรอจ่ายได้เฉพาะรายการที่ธนาคารแจ้งว่าโอนไม่สำเร็จ');
  if (!l.ap_transaction_id) throw PC.httpErr(400, 'รายการนี้ไม่ได้มาจากใบจ่ายชำระเจ้าหนี้');
  if (l.pstatus === 'Voided') throw PC.httpErr(400, 'ใบจ่ายชำระถูกยกเลิกไปแล้ว');
  const ap = require('../controllers/ap/apTransactionController');
  const r = await ap.voidApDocument(client, l.ap_transaction_id, { voidReason: `โอนไม่สำเร็จ: ${why}`, userId, userName });
  if (r.message) throw PC.httpErr(r.httpStatus || 400, r.message, { code: r.code });
  return { ap_doc_no: l.ap_doc_no };
};

module.exports = { loadFileLines, matchRows, applyResults, clearResult, returnToOpen };
