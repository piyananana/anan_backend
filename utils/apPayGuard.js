// utils/apPayGuard.js — กันจ่ายซ้ำระหว่างใบขออนุมัติจ่าย (ap_payment_run) กับชุดจ่ายแบบกลุ่ม (ap_bulk_payment)
// (user 2026-12-02, project_ap_redesign_parts ส่วนที่ 2)
//   ใบตั้งหนี้หนึ่งใบอยู่ได้ในเอกสารที่ "ยังไม่จ่าย" (ร่าง/รออนุมัติ/อนุมัติแล้ว) เพียงฉบับเดียว
//   เดิม: ชุดจ่ายกันซ้ำเฉพาะชุดจ่ายด้วยกัน, ใบขออนุมัติจ่ายไม่กันเลย → ใบเดียวอยู่ได้หลายฉบับ เสี่ยงจ่ายซ้ำ
'use strict';

const OPEN = `('Draft','Submitted','Approved')`;

/** ส่วน SELECT ที่บอกว่าเอกสาร (alias t) อยู่ในใบขออนุมัติจ่าย/ชุดจ่ายที่ยังไม่จ่ายฉบับใด
 *  excludeRun / excludeBatch = SQL ของ id ที่ไม่นับ (เช่น ฉบับที่กำลังแก้) หรือ 'NULL' */
function openRefSelect(t = 't', excludeRun = 'NULL', excludeBatch = 'NULL') {
  return `
    (SELECT r.run_number FROM ap_payment_run_detail rd JOIN ap_payment_run r ON r.id = rd.run_id
      WHERE rd.ap_transaction_id = ${t}.id AND r.status IN ${OPEN} AND r.id IS DISTINCT FROM ${excludeRun}
      ORDER BY r.id DESC LIMIT 1) AS in_run_no,
    (SELECT b.batch_no FROM ap_bulk_payment_detail bd JOIN ap_bulk_payment b ON b.id = bd.batch_id
      WHERE bd.ap_transaction_id = ${t}.id AND b.status IN ${OPEN} AND b.id IS DISTINCT FROM ${excludeBatch}
      ORDER BY b.id DESC LIMIT 1) AS in_bulk_no`;
}

/** ใบแรกที่ชนกับเอกสารที่ยังไม่จ่ายฉบับอื่น — คืน { doc_no, ref } หรือ null */
async function findOpenConflict(db, ids, { excludeRunId = null, excludeBatchId = null } = {}) {
  const list = [...new Set((ids || []).map(Number).filter(Boolean))];
  if (!list.length) return null;
  const r = await db.query(`
    SELECT t.doc_no, r.run_number AS ref FROM ap_payment_run_detail rd
      JOIN ap_payment_run r ON r.id = rd.run_id JOIN ap_transaction t ON t.id = rd.ap_transaction_id
     WHERE rd.ap_transaction_id = ANY($1::int[]) AND r.status IN ${OPEN} AND r.id IS DISTINCT FROM $2::int
    UNION ALL
    SELECT t.doc_no, b.batch_no FROM ap_bulk_payment_detail bd
      JOIN ap_bulk_payment b ON b.id = bd.batch_id JOIN ap_transaction t ON t.id = bd.ap_transaction_id
     WHERE bd.ap_transaction_id = ANY($1::int[]) AND b.status IN ${OPEN} AND b.id IS DISTINCT FROM $3::int
    LIMIT 1`, [list, excludeRunId, excludeBatchId]).catch(async (e) => {
      // ตารางชุดจ่ายยังไม่ถูกสร้างในฐานข้อมูลนี้ — ตรวจเฉพาะใบขออนุมัติจ่าย
      if (!/ap_bulk_payment/.test(e.message)) throw e;
      return db.query(`
        SELECT t.doc_no, r.run_number AS ref FROM ap_payment_run_detail rd
          JOIN ap_payment_run r ON r.id = rd.run_id JOIN ap_transaction t ON t.id = rd.ap_transaction_id
         WHERE rd.ap_transaction_id = ANY($1::int[]) AND r.status IN ${OPEN} AND r.id IS DISTINCT FROM $2::int LIMIT 1`,
        [list, excludeRunId]);
    });
  return r.rows[0] || null;
}

const conflictMessage = (c) => `ใบตั้งหนี้ ${c.doc_no} อยู่ใน ${c.ref} ที่ยังไม่จ่ายแล้ว — ต้องเอาออกจากฉบับนั้นก่อน`;

/** ตรวจบรรทัดใบขออนุมัติจ่าย/ชุดจ่าย: ใบตั้งหนี้ต้อง Post แล้ว, ผู้ขายตรงกับใบตั้งหนี้, ยอดจ่าย > 0 และไม่เกินยอดคงค้าง
 *  (ยอดคงค้างหักใบจ่ายชำระที่เป็นร่าง/รออนุมัติไว้แล้ว) — ผิด = throw { status: 400 } */
async function assertRunLines(db, lines) {
  const ids = [...new Set((lines || []).map(l => Number(l.ap_transaction_id)).filter(Boolean))];
  const inv = new Map();
  if (ids.length) {
    for (const r of (await db.query(
      `SELECT id, doc_no, vendor_id, status, balance_amount_lc::float8 AS bal FROM ap_transaction WHERE id = ANY($1::int[])`, [ids])).rows) inv.set(r.id, r);
  }
  const fmt = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const errs = [];
  for (const l of lines || []) {
    const t = inv.get(Number(l.ap_transaction_id));
    const label = t?.doc_no || l.invoice_no || l.ap_transaction_id;
    if (!t) { errs.push(`ไม่พบใบตั้งหนี้ ${label}`); continue; }
    if (t.status !== 'Posted') errs.push(`ใบตั้งหนี้ ${label} ยังไม่ Post`);
    if (l.vendor_id != null && Number(l.vendor_id) !== Number(t.vendor_id)) errs.push(`ใบตั้งหนี้ ${label} ไม่ใช่ของผู้ขายในบรรทัดนี้`);
    const amt = Number(l.payment_amount_lc) || 0;
    if (amt <= 0) errs.push(`ใบตั้งหนี้ ${label}: ยอดจ่ายต้องมากกว่า 0`);
    else if (amt > t.bal + 0.005) errs.push(`ใบตั้งหนี้ ${label}: ยอดจ่าย ${fmt(amt)} เกินยอดคงค้าง ${fmt(t.bal)}`);
  }
  if (errs.length) { const e = new Error(errs.join(String.fromCharCode(10))); e.status = 400; throw e; }
}

module.exports = { OPEN, openRefSelect, findOpenConflict, conflictMessage, assertRunLines };
