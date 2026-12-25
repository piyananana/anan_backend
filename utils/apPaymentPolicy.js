// utils/apPaymentPolicy.js — นโยบายการจ่ายชำระเจ้าหนี้ (ข้อเสนอออกแบบการจ่ายใหม่ เฟส 1, ผู้ใช้เลือก 2026-12-25)
// แถวเดียวต่อฐานข้อมูล (id = 1):
//   control_level           'S' เล็ก / 'M' กลาง (ค่าเริ่มต้น) / 'L' ใหญ่ — ชุดค่าเริ่มต้น ปรับรายข้อได้
//   no_approval_max_amount  ใบจ่ายชำระรายใบ (80) ยอดจ่ายสุทธิสกุลเงินหลักไม่เกินค่านี้ Post ได้โดยไม่ต้องอนุมัติ (0 = ต้องอนุมัติทุกใบ)
//   allow_self_approve      ผู้จัดทำอนุมัติเอกสารจ่ายของตัวเองได้หรือไม่ (ใบแจ้งชำระ/ใบจ่ายชำระ, ใบขออนุมัติจ่าย, จ่ายทีละหลายราย)

const httpErr = (status, message) => Object.assign(new Error(message), { status });

const PRESETS = {
  S: { no_approval_max_amount: 50000, allow_self_approve: true },
  M: { no_approval_max_amount: 0, allow_self_approve: false },
  L: { no_approval_max_amount: 0, allow_self_approve: false },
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
  if (dbName && typeof db.release !== 'function') ensured.add(dbName);
};

const loadPaymentPolicy = async (db) => {
  await ensurePolicyTable(db);
  const r = (await db.query(`SELECT control_level, no_approval_max_amount::float AS no_approval_max_amount,
                                    allow_self_approve, updated_by, updated_at FROM ap_payment_policy WHERE id = 1`)).rows[0];
  return r ? { ...DEFAULT, ...r } : { ...DEFAULT, updated_by: null, updated_at: null };
};

const savePaymentPolicy = async (db, body, userName) => {
  await ensurePolicyTable(db);
  const level = ['S', 'M', 'L'].includes(body.control_level) ? body.control_level : 'M';
  const max = Math.max(0, Math.round((Number(body.no_approval_max_amount) || 0) * 100) / 100);
  const self = body.allow_self_approve === true;
  await db.query(`
    INSERT INTO ap_payment_policy (id, control_level, no_approval_max_amount, allow_self_approve, updated_by, updated_at)
    VALUES (1, $1, $2, $3, $4, NOW())
    ON CONFLICT (id) DO UPDATE SET control_level = EXCLUDED.control_level, no_approval_max_amount = EXCLUDED.no_approval_max_amount,
      allow_self_approve = EXCLUDED.allow_self_approve, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [level, max, self, userName || null]);
  return loadPaymentPolicy(db);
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

module.exports = {
  PRESETS, DEFAULT, ensurePolicyTable, loadPaymentPolicy, savePaymentPolicy,
  underNoApprovalLimit, isCreator, selfApproveFilter, assertNotSelfApprove,
};
