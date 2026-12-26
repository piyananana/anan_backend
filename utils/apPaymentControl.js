// utils/apPaymentControl.js — การควบคุมการจ่ายเฟส 3 (ข้อเสนอออกแบบการจ่ายใหม่, ผู้ใช้สั่งทำ 2026-12-26)
//   1) ระงับการจ่าย: รายผู้ขาย (ap_vendor.payment_hold) และรายใบตั้งหนี้ (ap_transaction.payment_hold) พร้อมเหตุผล
//   2) เปลี่ยนบัญชีรับเงินของผู้ขาย: เก็บประวัติทุกครั้ง (ap_vendor_bank_change)
//      นโยบาย bank_change_approval = ต้องอนุมัติ (ผู้อนุมัติต้องไม่ใช่ผู้แก้) และพักการโอนเข้าบัญชีใหม่ bank_change_hold_days วัน
//      ระหว่างรออนุมัติ/พัก — โอน (TRANSFER/MOBILE_BANKING) ให้ผู้ขายรายนั้นไม่ได้ ส่วนเช็ค/เงินสดจ่ายได้
//   3) ล็อกไฟล์ธนาคาร: cm_bank_file_export_log มี status Active/Cancelled + sha256 ของไฟล์
//      รายการจ่ายที่อยู่ในไฟล์ Active สร้างไฟล์ซ้ำไม่ได้ และถอย/ยกเลิกใบจ่ายชำระไม่ได้ จนกว่าจะยกเลิกไฟล์ (ระบุเหตุผล)
//   4) ผลการโอนจากธนาคาร (เฟส 4): cm_bank_file_export_line.result_status Success/Failed
//      รายการที่ธนาคารแจ้งว่าโอนไม่สำเร็จ (Failed) ไม่ล็อกอีก — สร้างไฟล์ใหม่หรือยกเลิกใบจ่ายชำระ (ใบตั้งหนี้กลับเป็นรอจ่าย) ได้
'use strict';
const crypto = require('crypto');

const httpErr = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const TRANSFER_TYPES = ['TRANSFER', 'MOBILE_BANKING'];
const isTransferType = (t) => TRANSFER_TYPES.includes(String(t || '').toUpperCase());

const ensured = new Set();
const ensureControlSchema = async (db) => {
  const dbName = db.options?.database || db.database;
  if (dbName && ensured.has(dbName)) return;
  // ตรวจก่อน — ALTER TABLE ล็อกทั้งตารางแม้คอลัมน์มีแล้ว (ถูกเรียกในทรานแซกชันของ AP ได้)
  const ready = (await db.query(`
    SELECT (SELECT COUNT(*) FROM information_schema.columns WHERE table_name IN ('ap_vendor','ap_transaction') AND column_name = 'payment_hold_at') = 2
       AND to_regclass('public.ap_vendor_bank_change') IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'cm_bank_file_export_log' AND column_name = 'ap_payment_run_id')
       AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'cm_bank_file_export_line' AND column_name = 'result_status') AS ok`)).rows[0].ok;
  if (ready) { if (dbName && typeof db.release !== 'function') ensured.add(dbName); return; }
  for (const t of ['ap_vendor', 'ap_transaction']) {
    await db.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS payment_hold BOOLEAN NOT NULL DEFAULT false`);
    await db.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS payment_hold_reason TEXT`);
    await db.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS payment_hold_by VARCHAR(100)`);
    await db.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS payment_hold_at TIMESTAMPTZ`);
  }
  await db.query(`
    CREATE TABLE IF NOT EXISTS ap_vendor_bank_change (
      id            SERIAL PRIMARY KEY,
      vendor_id     INTEGER     NOT NULL,
      old_accounts  JSONB       NOT NULL DEFAULT '[]',
      new_accounts  JSONB       NOT NULL DEFAULT '[]',
      status        VARCHAR(20) NOT NULL DEFAULT 'Logged', -- Logged (ไม่ต้องอนุมัติ) / Pending / Approved / Rejected
      hold_days     INTEGER     NOT NULL DEFAULT 0,
      effective_at  TIMESTAMPTZ,                           -- โอนเข้าบัญชีใหม่ได้ตั้งแต่เวลานี้
      changed_by    VARCHAR(100),
      changed_by_id INTEGER,
      changed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_by    VARCHAR(100),
      decided_at    TIMESTAMPTZ,
      decide_note   TEXT
    )`);
  await db.query(`CREATE INDEX IF NOT EXISTS ap_vendor_bank_change_vendor_idx ON ap_vendor_bank_change (vendor_id, id DESC)`);
  await ensureFileLock(db);
  if (dbName && typeof db.release !== 'function') ensured.add(dbName);
};

// ตารางประวัติไฟล์โอน (สร้างที่ cmBankFileExportController เดิม) + คอลัมน์ล็อก
const ensureFileLock = async (db) => {
  const ok = (await db.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'cm_bank_file_export_log'
                                               AND column_name = 'ap_payment_run_id')
                                 AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'cm_bank_file_export_line'
                                               AND column_name = 'result_status') AS ok`)).rows[0].ok;
  if (ok) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS cm_bank_file_export_log (
      id SERIAL PRIMARY KEY, bank_account_id INTEGER, format_id INTEGER, format_name VARCHAR(200), file_name VARCHAR(200),
      content TEXT, row_count INTEGER NOT NULL DEFAULT 0, total_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
      created_by VARCHAR(100), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS cm_bank_file_export_line (
      id SERIAL PRIMARY KEY, log_id INTEGER NOT NULL REFERENCES cm_bank_file_export_log(id) ON DELETE CASCADE, payment_id INTEGER NOT NULL)`);
  await db.query(`CREATE INDEX IF NOT EXISTS cm_bank_file_export_line_payment_idx ON cm_bank_file_export_line (payment_id)`);
  await db.query(`ALTER TABLE cm_bank_file_export_log ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'Active'`);
  await db.query(`ALTER TABLE cm_bank_file_export_log ADD COLUMN IF NOT EXISTS file_hash VARCHAR(64)`);
  await db.query(`ALTER TABLE cm_bank_file_export_log ADD COLUMN IF NOT EXISTS ap_payment_run_id INTEGER`);
  await db.query(`ALTER TABLE cm_bank_file_export_log ADD COLUMN IF NOT EXISTS cancel_reason TEXT`);
  await db.query(`ALTER TABLE cm_bank_file_export_log ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(100)`);
  await db.query(`ALTER TABLE cm_bank_file_export_log ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`);
  // ผลการโอนรายบรรทัด (เฟส 4)
  await db.query(`
    ALTER TABLE cm_bank_file_export_line
      ADD COLUMN IF NOT EXISTS result_status VARCHAR(20),
      ADD COLUMN IF NOT EXISTS result_date   DATE,
      ADD COLUMN IF NOT EXISTS result_ref    VARCHAR(200),
      ADD COLUMN IF NOT EXISTS result_note   TEXT,
      ADD COLUMN IF NOT EXISTS result_by     VARCHAR(100),
      ADD COLUMN IF NOT EXISTS result_at     TIMESTAMPTZ`);
};

/** เงื่อนไข SQL: บรรทัดไฟล์ (alias l) ที่ยังล็อกรายการจ่าย — ไม่นับบรรทัดที่ธนาคารแจ้งว่าโอนไม่สำเร็จ */
const lineLocks = (l = 'l') => `COALESCE(${l}.result_status, '') <> 'Failed'`;

const sha256 = (s) => crypto.createHash('sha256').update(String(s ?? ''), 'utf8').digest('hex');

// ---------- ระงับการจ่าย ----------
/** ข้อความของผู้ขาย/ใบตั้งหนี้ที่ระงับจ่าย (ว่าง = จ่ายได้) */
const holdMessages = async (db, { vendorIds = [], invoiceIds = [] }) => {
  await ensureControlSchema(db);
  const out = [];
  const v = [...new Set(vendorIds.map(Number).filter(Boolean))];
  const i = [...new Set(invoiceIds.map(Number).filter(Boolean))];
  if (v.length) {
    for (const r of (await db.query(`SELECT vendor_code, vendor_name_th, payment_hold_reason FROM ap_vendor
                                       WHERE id = ANY($1::int[]) AND payment_hold`, [v])).rows) {
      out.push(`ผู้ขาย ${r.vendor_code} ${r.vendor_name_th || ''} ระงับการจ่าย${r.payment_hold_reason ? ` (${r.payment_hold_reason})` : ''}`);
    }
  }
  if (i.length) {
    for (const r of (await db.query(`SELECT doc_no, payment_hold_reason FROM ap_transaction
                                       WHERE id = ANY($1::int[]) AND payment_hold`, [i])).rows) {
      out.push(`ใบตั้งหนี้ ${r.doc_no} ระงับการจ่าย${r.payment_hold_reason ? ` (${r.payment_hold_reason})` : ''}`);
    }
  }
  return out;
};

const setHold = async (db, table, id, { hold, reason }, userName) => {
  await ensureControlSchema(db);
  if (hold && !String(reason || '').trim()) throw httpErr(400, 'กรุณาระบุเหตุผลที่ระงับการจ่าย');
  const r = await db.query(`
    UPDATE ${table} SET payment_hold = $1, payment_hold_reason = $2, payment_hold_by = $3, payment_hold_at = NOW()
     WHERE id = $4 RETURNING id`, [!!hold, hold ? String(reason).trim() : null, userName || null, id]);
  if (!r.rowCount) throw httpErr(404, 'Not found');
};

// ---------- บัญชีรับเงินของผู้ขาย ----------
const acctKey = (b) => [b.bank_name, b.branch_name, b.account_number, b.account_name]
  .map((x) => String(x ?? '').trim().replace(/[\s-]/g, '').toLowerCase()).join('|');
const acctList = (rows) => (rows || [])
  .filter((b) => String(b.account_number ?? '').trim())
  .map((b) => ({ bank_name: b.bank_name || null, branch_name: b.branch_name || null, account_number: b.account_number || null,
                 account_name: b.account_name || null, is_default: !!b.is_default }));
const sameAccounts = (a, b) => {
  const ka = acctList(a).map(acctKey).sort(); const kb = acctList(b).map(acctKey).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
};

/** เรียกหลังบันทึกผู้ขาย: เก็บประวัติเมื่อบัญชีเปลี่ยน — คืน record ที่สร้าง (หรือ null) */
const recordBankChange = async (db, vendorId, oldRows, newRows, { userName, userId, policy }) => {
  await ensureControlSchema(db);
  if (sameAccounts(oldRows, newRows)) return null;
  const needApprove = !!policy?.bank_change_approval && acctList(oldRows).length > 0; // ใส่บัญชีครั้งแรกไม่ต้องอนุมัติ
  const days = needApprove ? Math.max(0, parseInt(policy.bank_change_hold_days, 10) || 0) : 0;
  // คำขอที่ยังรออยู่ของผู้ขายเดิม ถูกแทนด้วยคำขอใหม่ (บัญชีเดิมของคำขอใหม่ = บัญชีเดิมของคำขอที่รอ)
  const prev = (await db.query(`SELECT id, old_accounts FROM ap_vendor_bank_change WHERE vendor_id=$1 AND status='Pending' ORDER BY id DESC LIMIT 1`, [vendorId])).rows[0];
  if (prev) {
    await db.query(`UPDATE ap_vendor_bank_change SET status='Rejected', decided_by=$1, decided_at=NOW(), decide_note='แทนด้วยการแก้ครั้งใหม่' WHERE id=$2`, [userName || null, prev.id]);
  }
  const oldAcc = prev ? prev.old_accounts : acctList(oldRows);
  return (await db.query(`
    INSERT INTO ap_vendor_bank_change (vendor_id, old_accounts, new_accounts, status, hold_days, effective_at, changed_by, changed_by_id)
    VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7, $8) RETURNING *`,
    [vendorId, JSON.stringify(oldAcc), JSON.stringify(acctList(newRows)), needApprove ? 'Pending' : 'Logged', days,
     needApprove ? null : new Date(), userName || null, userId || null])).rows[0];
};

/** ผู้ขายที่ยังโอนเข้าบัญชีไม่ได้ (รออนุมัติ หรืออยู่ในช่วงพัก) — Map vendor_id -> ข้อความ */
const bankBlockedVendors = async (db, vendorIds) => {
  await ensureControlSchema(db);
  const v = [...new Set((vendorIds || []).map(Number).filter(Boolean))];
  const out = new Map();
  if (!v.length) return out;
  const rows = (await db.query(`
    SELECT DISTINCT ON (c.vendor_id) c.vendor_id, c.status, c.effective_at, v.vendor_code
      FROM ap_vendor_bank_change c JOIN ap_vendor v ON v.id = c.vendor_id
     WHERE c.vendor_id = ANY($1::int[]) AND c.status IN ('Pending', 'Approved')
     ORDER BY c.vendor_id, c.id DESC`, [v])).rows;
  const fmt = (d) => new Date(d).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Bangkok' });
  for (const r of rows) {
    if (r.status === 'Pending') out.set(r.vendor_id, `ผู้ขาย ${r.vendor_code} เปลี่ยนบัญชีรับเงิน รออนุมัติ — โอนเข้าบัญชีนี้ยังไม่ได้`);
    else if (r.effective_at && new Date(r.effective_at) > new Date()) out.set(r.vendor_id, `ผู้ขาย ${r.vendor_code} เพิ่งเปลี่ยนบัญชีรับเงิน โอนได้ตั้งแต่ ${fmt(r.effective_at)}`);
  }
  return out;
};

/** ตรวจก่อนจ่าย: ระงับจ่าย + (ถ้าโอน) บัญชีผู้ขายรออนุมัติ/พัก — โยน 400 */
const assertPayable = async (db, { vendorIds = [], invoiceIds = [], transfer = false }) => {
  const msgs = await holdMessages(db, { vendorIds, invoiceIds });
  if (transfer) msgs.push(...(await bankBlockedVendors(db, vendorIds)).values());
  if (msgs.length) throw httpErr(400, msgs.join('\n'), { code: 'PAYMENT_BLOCKED' });
};

const decideBankChange = async (db, id, { approve, note }, { userName, userId }) => {
  await ensureControlSchema(db);
  const c = (await db.query(`SELECT * FROM ap_vendor_bank_change WHERE id=$1 FOR UPDATE`, [id])).rows[0];
  if (!c) throw httpErr(404, 'Not found');
  if (c.status !== 'Pending') throw httpErr(400, 'รายการนี้ไม่ได้รออนุมัติแล้ว');
  const self = (c.changed_by_id && userId && Number(c.changed_by_id) === Number(userId))
    || (c.changed_by && userName && c.changed_by === userName);
  if (self) throw httpErr(403, 'ผู้แก้บัญชีผู้ขายอนุมัติการเปลี่ยนของตัวเองไม่ได้');
  if (approve) {
    await db.query(`UPDATE ap_vendor_bank_change SET status='Approved', decided_by=$1, decided_at=NOW(), decide_note=$2,
                      effective_at = NOW() + make_interval(days => hold_days) WHERE id=$3`, [userName || null, note || null, id]);
  } else {
    if (!String(note || '').trim()) throw httpErr(400, 'กรุณาระบุเหตุผลที่ไม่อนุมัติ');
    // ไม่อนุมัติ = คืนบัญชีเดิมให้ผู้ขาย
    await db.query(`DELETE FROM ap_vendor_bank_account WHERE vendor_id=$1`, [c.vendor_id]);
    for (const b of c.old_accounts || []) {
      await db.query(`INSERT INTO ap_vendor_bank_account (vendor_id, bank_name, branch_name, account_number, account_name, account_type, is_default)
                      VALUES ($1,$2,$3,$4,$5,'current',$6)`, [c.vendor_id, b.bank_name, b.branch_name, b.account_number, b.account_name, !!b.is_default]);
    }
    await db.query(`UPDATE ap_vendor_bank_change SET status='Rejected', decided_by=$1, decided_at=NOW(), decide_note=$2 WHERE id=$3`,
      [userName || null, note, id]);
  }
};

// ---------- ล็อกไฟล์ธนาคาร ----------
/** รายการจ่ายที่อยู่ในไฟล์โอนที่ยังใช้งาน — [{ payment_id, log_id, file_name, ap_doc_no }] */
const activeFileLines = async (db, paymentIds) => {
  await ensureFileLock(db);
  const ids = [...new Set((paymentIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return [];
  return (await db.query(`
    SELECT l.payment_id, g.id AS log_id, g.file_name, p.ap_doc_no
      FROM cm_bank_file_export_line l JOIN cm_bank_file_export_log g ON g.id = l.log_id
      LEFT JOIN cm_payment p ON p.id = l.payment_id
     WHERE l.payment_id = ANY($1::int[]) AND g.status = 'Active' AND ${lineLocks('l')}`, [ids])).rows;
};

/** SQL: ไฟล์โอน Active ที่มีรายการจ่ายของใบ AP นี้ (ใช้ใน AP_REVERSE_INFO_SQL) */
const apActiveFileSql = (t = 't') => `(SELECT string_agg(DISTINCT g.file_name, ', ')
     FROM cm_payment cp JOIN cm_bank_file_export_line l ON l.payment_id = cp.id
     JOIN cm_bank_file_export_log g ON g.id = l.log_id
    WHERE cp.ap_transaction_id = ${t}.id AND cp.status <> 'Voided' AND g.status = 'Active' AND ${lineLocks('l')})`;

const cancelFile = async (db, id, reason, userName) => {
  await ensureFileLock(db);
  if (!String(reason || '').trim()) throw httpErr(400, 'กรุณาระบุเหตุผลที่ยกเลิกไฟล์');
  // ธนาคารโอนสำเร็จแล้วบางรายการ — ยกเลิกไฟล์จะทำให้รายการนั้นสร้างไฟล์ใหม่ได้ (โอนซ้ำ)
  const ok = (await db.query(`SELECT COUNT(*)::int AS n FROM cm_bank_file_export_line WHERE log_id = $1 AND result_status = 'Success'`, [id])).rows[0].n;
  if (ok) throw httpErr(400, `ไฟล์นี้มีรายการที่ธนาคารโอนสำเร็จแล้ว ${ok} รายการ ยกเลิกไฟล์ไม่ได้ (ถ้าบันทึกผลผิด ให้ล้างผลก่อน)`, { code: 'HAS_SUCCESS' });
  const r = await db.query(`UPDATE cm_bank_file_export_log SET status='Cancelled', cancel_reason=$1, cancelled_by=$2, cancelled_at=NOW()
                             WHERE id=$3 AND status='Active' RETURNING id`, [String(reason).trim(), userName || null, id]);
  if (!r.rowCount) throw httpErr(400, 'ไม่พบไฟล์ที่ยังใช้งานอยู่');
};

module.exports = {
  httpErr, TRANSFER_TYPES, isTransferType, ensureControlSchema, ensureFileLock, sha256,
  holdMessages, setHold, recordBankChange, sameAccounts, acctList, bankBlockedVendors, assertPayable, decideBankChange,
  activeFileLines, apActiveFileSql, cancelFile, lineLocks,
};
