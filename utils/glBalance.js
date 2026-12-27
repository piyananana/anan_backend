// utils/glBalance.js — ตรวจรายการบัญชี (gl_entry_header/detail) ให้ เดบิต = เครดิต ก่อน COMMIT
// ใช้ทุกจุดที่บันทึก GL (สมุดรายวัน, AR, AP, CM, IM, MO ...) เพื่อไม่ให้งบทดลองเสียจากข้อมูลที่ส่งมาผิด
// เรียกหลัง insert รายละเอียดครบแล้ว บน client/transaction เดียวกัน — ไม่สมดุล = throw (status 400) แล้วผู้เรียก ROLLBACK
'use strict';

const TOLERANCE = 0.005; // ยอมเศษจากทศนิยมเกิน 2 ตำแหน่งเท่านั้น

class GlUnbalancedError extends Error {
  constructor(message, info) {
    super(message);
    this.name = 'GlUnbalancedError';
    this.status = 400;
    this.code = 'GL_UNBALANCED';
    this.info = info;
  }
}

const fmt = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// headerId: gl_entry_header.id — label: ข้อความนำหน้า (เช่น เลขที่เอกสาร) ใส่ในข้อความ error
async function assertGlBalanced(client, headerId, label = '') {
  if (!headerId) return;
  const r = await client.query(
    `SELECT COALESCE(SUM(debit_lc), 0)::float8 AS dr, COALESCE(SUM(credit_lc), 0)::float8 AS cr, COUNT(*)::int AS n
       FROM gl_entry_detail WHERE header_id = $1`, [headerId]);
  const { dr, cr, n } = r.rows[0];
  if (n === 0) return; // ไม่มีบรรทัด = ไม่มีผลต่อบัญชี
  const diff = Math.round((dr - cr) * 100) / 100;
  if (Math.abs(dr - cr) > TOLERANCE) {
    throw new GlUnbalancedError(
      `${label ? label + ': ' : ''}รายการบัญชีไม่สมดุล เดบิต ${fmt(dr)} เครดิต ${fmt(cr)} ต่างกัน ${fmt(diff)} — ตรวจยอดเอกสารหรือการตั้งค่าบัญชีแล้วลองใหม่`,
      { headerId, debit: dr, credit: cr, diff });
  }
}

// ตรวจชุดบรรทัดก่อนบันทึก (ใช้กับข้อมูลที่ส่งมาจากหน้าจอ) — คีย์ debit_lc / credit_lc
function assertLinesBalanced(lines, label = '') {
  let dr = 0, cr = 0;
  for (const l of lines || []) { dr += Number(l.debit_lc) || 0; cr += Number(l.credit_lc) || 0; }
  if (Math.abs(dr - cr) > TOLERANCE) {
    throw new GlUnbalancedError(
      `${label ? label + ': ' : ''}รายการบัญชีไม่สมดุล เดบิต ${fmt(dr)} เครดิต ${fmt(cr)} ต่างกัน ${fmt(Math.round((dr - cr) * 100) / 100)}`,
      { debit: dr, credit: cr });
  }
}

module.exports = { assertGlBalanced, assertLinesBalanced, GlUnbalancedError, TOLERANCE };
