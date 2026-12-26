// utils/apPaymentPolicy.js — นโยบายการจ่ายชำระเจ้าหนี้ (ข้อเสนอออกแบบการจ่ายใหม่ เฟส 1, ผู้ใช้เลือก 2026-12-25)
// แถวเดียวต่อฐานข้อมูล (id = 1):
//   control_level           'S' เล็ก / 'M' กลาง (ค่าเริ่มต้น) / 'L' ใหญ่ — ชุดค่าเริ่มต้น ปรับรายข้อได้
//   no_approval_max_amount  ใบจ่ายชำระรายใบ (80) ยอดจ่ายสุทธิสกุลเงินหลักไม่เกินค่านี้ Post ได้โดยไม่ต้องอนุมัติ (0 = ต้องอนุมัติทุกใบ)
//   allow_self_approve      ผู้จัดทำอนุมัติเอกสารจ่ายของตัวเองได้หรือไม่ (ใบแจ้งชำระ/ใบจ่ายชำระ, ใบขออนุมัติจ่าย, จ่ายทีละหลายราย)
// เฟส 3 (2026-12-26):
//   require_releaser        ส่งชำระ (ปล่อยจ่าย) ใบขออนุมัติจ่ายได้เฉพาะผู้ปล่อยจ่าย (ap_payment_releaser) ที่ไม่ใช่ผู้จัดทำ/ผู้อนุมัติของใบนั้น
//   bank_change_approval    เปลี่ยนบัญชีรับเงินของผู้ขายต้องอนุมัติ (utils/apPaymentControl.js)
//   bank_change_hold_days   หลังอนุมัติ พักการโอนเข้าบัญชีใหม่กี่วัน

const httpErr = (status, message) => Object.assign(new Error(message), { status });

const PRESETS = {
  S: { no_approval_max_amount: 50000, allow_self_approve: true, require_releaser: false, bank_change_approval: false, bank_change_hold_days: 0 },
  M: { no_approval_max_amount: 0, allow_self_approve: false, require_releaser: false, bank_change_approval: false, bank_change_hold_days: 0 },
  L: { no_approval_max_amount: 0, allow_self_approve: false, require_releaser: true, bank_change_approval: true, bank_change_hold_days: 3 },
};
const DEFAULT = { control_level: 'M', ...PRESETS.M };

const ensured = new Set();
const ensurePolicyTable = async (db) => {
  const dbName = db.options?.database || db.database;
  if (dbName && ensured.has(dbName)) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS ap_payment_policy (
      id                     INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      control_level          VARCHAR(1)    NOT NULL DEFAULT 'M',
      no_approval_max_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
      allow_self_approve     BOOLEAN       NOT NULL DEFAULT false,
      updated_by             VARCHAR(100),
      updated_at             TIMESTAMPTZ
    )`);
  await db.query(`ALTER TABLE ap_payment_policy ADD COLUMN IF NOT EXISTS require_releaser BOOLEAN NOT NULL DEFAULT false`);
  await db.query(`ALTER TABLE ap_payment_policy ADD COLUMN IF NOT EXISTS bank_change_approval BOOLEAN NOT NULL DEFAULT false`);
  await db.query(`ALTER TABLE ap_payment_policy ADD COLUMN IF NOT EXISTS bank_change_hold_days INTEGER NOT NULL DEFAULT 0`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS ap_payment_releaser (
      user_id    INTEGER PRIMARY KEY,
      user_name  VARCHAR(100),
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  if (dbName && typeof db.release !== 'function') ensured.add(dbName);
};

const loadReleasers = async (db) => (await db.query(`
    SELECT r.user_id, COALESCE(u.user_name, r.user_name) AS user_name,
           TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')) AS full_name
      FROM ap_payment_releaser r LEFT JOIN sa_user u ON u.id = r.user_id ORDER BY 2`)).rows;

const loadPaymentPolicy = async (db) => {
  await ensurePolicyTable(db);
  const r = (await db.query(`SELECT control_level, no_approval_max_amount::float AS no_approval_max_amount,
                                    allow_self_approve, require_releaser, bank_change_approval, bank_change_hold_days,
                                    updated_by, updated_at FROM ap_payment_policy WHERE id = 1`)).rows[0];
  const base = r ? { ...DEFAULT, ...r } : { ...DEFAULT, updated_by: null, updated_at: null };
  return { ...base, releasers: await loadReleasers(db) };
};

const savePaymentPolicy = async (db, body, userName) => {
  await ensurePolicyTable(db);
  const level = ['S', 'M', 'L'].includes(body.control_level) ? body.control_level : 'M';
  const max = Math.max(0, Math.round((Number(body.no_approval_max_amount) || 0) * 100) / 100);
  const self = body.allow_self_approve === true;
  const rel = body.require_releaser === true;
  const bca = body.bank_change_approval === true;
  const days = bca ? Math.min(90, Math.max(0, parseInt(body.bank_change_hold_days, 10) || 0)) : 0;
  const hasIds = Array.isArray(body.releaser_ids);
  const ids = [...new Set((hasIds ? body.releaser_ids : []).map(Number).filter(Boolean))];
  if (rel && hasIds && !ids.length) throw httpErr(400, 'เปิด "ต้องมีผู้ปล่อยจ่ายแยก" แล้ว ต้องเลือกผู้ปล่อยจ่ายอย่างน้อย 1 คน');
  await db.query(`
    INSERT INTO ap_payment_policy (id, control_level, no_approval_max_amount, allow_self_approve,
                                   require_releaser, bank_change_approval, bank_change_hold_days, updated_by, updated_at)
    VALUES (1, $1, $2, $3, $4, $5, $6, $7, NOW())
    ON CONFLICT (id) DO UPDATE SET control_level = EXCLUDED.control_level, no_approval_max_amount = EXCLUDED.no_approval_max_amount,
      allow_self_approve = EXCLUDED.allow_self_approve, require_releaser = EXCLUDED.require_releaser,
      bank_change_approval = EXCLUDED.bank_change_approval, bank_change_hold_days = EXCLUDED.bank_change_hold_days,
      updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [level, max, self, rel, bca, days, userName || null]);
  if (hasIds) {
    await db.query(`DELETE FROM ap_payment_releaser WHERE NOT (user_id = ANY($1::int[]))`, [ids]);
    for (const id of ids) {
      await db.query(`INSERT INTO ap_payment_releaser (user_id, user_name, created_by)
                      SELECT $1::int, (SELECT user_name FROM sa_user WHERE id = $1::int), $2 ON CONFLICT (user_id) DO NOTHING`,
        [id, userName || null]);
    }
  }
  const saved = await loadPaymentPolicy(db);
  if (rel && !saved.releasers.length) throw httpErr(400, 'เปิด "ต้องมีผู้ปล่อยจ่ายแยก" แล้ว ต้องเลือกผู้ปล่อยจ่ายอย่างน้อย 1 คน');
  return saved;
};

// ใบจ่ายชำระยอดไม่เกินเกณฑ์ — ไม่ต้องอนุมัติ
const underNoApprovalLimit = (policy, amount) =>
  policy.no_approval_max_amount > 0 && Math.round((Number(amount) || 0) * 100) / 100 <= policy.no_approval_max_amount;

// created_by ของเอกสารเก็บได้ทั้ง user id ('1') และชื่อผู้ใช้ ('sys01') — เทียบทั้งสองแบบ
const isCreator = (createdBy, userId, userName) => {
  const c = String(createdBy ?? '').trim();
  if (!c) return false;
  return (userId != null && c === String(userId)) || (!!userName && c === String(userName).trim());
};

const SELF_MSG = 'ผู้จัดทำอนุมัติเอกสารจ่ายของตัวเองไม่ได้ (ตามนโยบายการจ่าย) — ให้ผู้อนุมัติคนอื่นอนุมัติ หรือเปลี่ยนนโยบายที่เมนู "นโยบายการจ่าย"';
const ONLY_SELF_MSG = 'ผู้อนุมัติของเมนูนี้มีเพียงผู้จัดทำเอกสาร ซึ่งนโยบายการจ่ายไม่ให้อนุมัติเอง — เพิ่มผู้อนุมัติคนอื่น หรือเปลี่ยนนโยบายที่เมนู "นโยบายการจ่าย"';

// filter สำหรับ DA.buildQueue ตอนส่งอนุมัติ: ตัดผู้จัดทำออกจากคิวเมื่อนโยบายไม่ให้อนุมัติเอง
const selfApproveFilter = (policy, createdBy) => (all) => {
  if (policy.allow_self_approve) return all;
  const rest = all.filter((a) => !isCreator(createdBy, a.approver_user_id, a.user_name));
  if (all.length && !rest.length) throw httpErr(400, ONLY_SELF_MSG);
  return rest;
};

// ตรวจตอนอนุมัติ (เอกสารที่ส่งไว้ก่อนเปิดนโยบาย อาจมีผู้จัดทำอยู่ในคิว)
const assertNotSelfApprove = async (db, createdBy, userId, userName) => {
  const policy = await loadPaymentPolicy(db);
  if (!policy.allow_self_approve && isCreator(createdBy, userId, userName)) throw httpErr(403, SELF_MSG);
};

// ---------- ผู้ปล่อยจ่าย (เฟส 3) ----------
// เหตุที่ผู้ใช้นี้ปล่อยจ่าย (ส่งชำระ) ใบขออนุมัติจ่ายนี้ไม่ได้ — null = ได้
const releaseBlockReason = async (db, run, userId, userName, policyIn = null) => {
  const policy = policyIn || await loadPaymentPolicy(db);
  if (!policy.require_releaser) return null;
  if (!policy.releasers.some((r) => Number(r.user_id) === Number(userId))) {
    return 'นโยบายการจ่ายกำหนดให้ปล่อยจ่ายได้เฉพาะผู้ปล่อยจ่าย — ผู้ใช้นี้ไม่อยู่ในรายชื่อผู้ปล่อยจ่าย (เมนู "นโยบายการจ่าย")';
  }
  if (isCreator(run.created_by, userId, userName)) return 'ผู้จัดทำใบขออนุมัติจ่ายปล่อยจ่ายใบของตัวเองไม่ได้ (แยกหน้าที่ตามนโยบายการจ่าย)';
  const appr = (await db.query(`SELECT 1 FROM doc_approval WHERE doc_kind = 'AP_PAYRUN' AND record_id = $1 AND status = 'Approved'
                                   AND (approver_user_id = $2 OR approver_user_name = $3) LIMIT 1`,
    [run.id, Number(userId) || 0, userName || ''])).rows[0];
  if (appr) return 'ผู้อนุมัติใบขออนุมัติจ่ายนี้ปล่อยจ่ายเองไม่ได้ (แยกหน้าที่ตามนโยบายการจ่าย)';
  return null;
};

module.exports = {
  PRESETS, DEFAULT, ensurePolicyTable, loadPaymentPolicy, savePaymentPolicy,
  underNoApprovalLimit, isCreator, selfApproveFilter, assertNotSelfApprove, releaseBlockReason,
};
