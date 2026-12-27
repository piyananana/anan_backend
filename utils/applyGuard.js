// utils/applyGuard.js — ตรวจรายการตัดชำระ/หักมัดจำ/หักใบลดหนี้ (ar_transaction_apply / ap_transaction_apply) ของเอกสารหนึ่งใบ
// เรียกหลัง insert แถว apply และคำนวณยอดคงค้างของเอกสารที่ถูกอ้างถึงแล้ว (recalcInvoiceBalances / adjustInvoiceBalances)
// บน transaction เดียวกัน — ผิดกฎ = throw (status 400) แล้วผู้เรียก ROLLBACK
//   1) ยอดตัดต้องไม่ติดลบ
//   2) เอกสารที่อ้างถึงต้องเป็นของลูกค้า/ผู้ขายรายเดียวกัน และยังไม่ยกเลิก/ลบ
//   3) ตัดชำระ/หักมัดจำ/หักใบลดหนี้แล้ว ยอดคงค้างของเอกสารที่ถูกอ้างถึงต้องไม่ติดลบ (ตัดเกินยอด)
//   4) ใบแจ้งหนี้/ใบตั้งหนี้ที่หักมัดจำเอง ('inv_advance') ยอดคงค้างของตัวเองต้องไม่ติดลบ (หักมัดจำเกินยอดเอกสาร)
// ใช้ได้ทั้งร่างและ Post เพราะร่างจองยอดคงค้างไว้แล้ว (ยอดจ่ายนับร่างด้วย)
'use strict';

const TOL = 0.01;
// ประเภท apply ที่ไม่ลดยอดคงค้างของเอกสารที่อ้างถึง (ใบวางบิล / ใบแจ้งชำระ / ใบเพิ่มหนี้อ้างใบแจ้งหนี้)
const NON_REDUCING = ['dn_ref', 'bc_invoice', 'bc_advance', 'bc_cn', 'ra_invoice'];

class ApplyGuardError extends Error {
  constructor(message, code) { super(message); this.name = 'ApplyGuardError'; this.status = 400; this.code = code; }
}

const fmt = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const KIND_LABEL = { invoice: 'ตัดชำระ', advance: 'หักเงินมัดจำ', inv_advance: 'หักเงินมัดจำ', advance_refund: 'รับคืนเงินมัดจำ', cn: 'หักใบลดหนี้' };

// mod: 'ar' | 'ap'
async function assertApplies(client, mod, transactionId) {
  if (!['ar', 'ap'].includes(mod) || !transactionId) return;
  const T = `${mod}_transaction`;
  const party = mod === 'ar' ? 'customer_id' : 'vendor_id';
  const partyLabel = mod === 'ar' ? 'ลูกค้า' : 'ผู้ขาย';
  const rows = (await client.query(`
      SELECT a.apply_type, a.applied_amount_fc::float8 AS amt_fc, a.applied_amount_lc::float8 AS amt_lc,
             tg.id AS target_id, tg.doc_no AS target_no, tg.status AS target_status, tg.${party} AS target_party,
             tg.balance_amount_lc::float8 AS target_bal, src.${party} AS src_party
        FROM ${T}_apply a
        JOIN ${T} tg  ON tg.id  = a.applied_to_id
        JOIN ${T} src ON src.id = a.transaction_id
       WHERE a.transaction_id = $1`, [transactionId])).rows;

  const errs = [];
  const seen = new Set();
  for (const r of rows) {
    const type = r.apply_type || 'invoice';
    if (r.amt_fc < -TOL || r.amt_lc < -TOL) errs.push(`${r.target_no}: ยอดที่ตัดต้องไม่ติดลบ`);
    if (r.src_party != null && Number(r.target_party) !== Number(r.src_party)) errs.push(`${r.target_no} เป็นเอกสารของ${partyLabel}รายอื่น`);
    if (['Void', 'Deleted'].includes(r.target_status)) errs.push(`${r.target_no} ถูกยกเลิก/ลบแล้ว`);
    if (!NON_REDUCING.includes(type) && r.target_bal < -TOL && !seen.has(r.target_id)) {
      seen.add(r.target_id);
      errs.push(`${KIND_LABEL[type] || 'ตัดยอด'}เกินยอดคงค้างของ ${r.target_no} (เกิน ${fmt(-r.target_bal)})`);
    }
  }
  // ใบที่หักมัดจำเอง: ยอดคงค้างของตัวเองต้องไม่ติดลบ
  if (rows.some(r => r.apply_type === 'inv_advance')) {
    const self = (await client.query(`SELECT doc_no, balance_amount_lc::float8 AS bal FROM ${T} WHERE id = $1`, [transactionId])).rows[0];
    if (self && self.bal < -TOL) errs.push(`ยอดหักเงินมัดจำเกินยอดของเอกสาร${self.doc_no ? ' ' + self.doc_no : ''} (เกิน ${fmt(-self.bal)})`);
  }
  // ใบรับคืน/คืนมัดจำ ('65'): ต้องอ้างใบมัดจำด้วย 'advance_refund' เท่านั้น และยอดเอกสาร = ยอดที่คืน = ยอดรับ/จ่ายเงิน
  const src = (await client.query(
    `SELECT t.doc_no, t.total_amount_lc::float8 AS total, d.sys_doc_type,
            (SELECT COALESCE(SUM(p.amount_lc), 0)::float8 FROM ${T}_payment p WHERE p.header_id = t.id) AS paid
       FROM ${T} t JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1`, [transactionId]).catch(() => ({ rows: [] }))).rows[0];
  if (src && src.sys_doc_type === '65') {
    const bad = rows.filter(r => r.apply_type !== 'advance_refund');
    if (bad.length) errs.push(`ใบ${mod === 'ar' ? 'คืน' : 'รับคืน'}เงินมัดจำอ้างใบมัดจำได้เฉพาะแบบคืนมัดจำ (พบ ${[...new Set(bad.map(r => r.apply_type))].join(', ')})`);
    const refund = rows.filter(r => r.apply_type === 'advance_refund').reduce((s, r) => s + r.amt_lc, 0);
    if (!rows.length) errs.push('ต้องเลือกใบมัดจำที่คืน');
    else if (Math.abs(refund - src.total) > TOL) errs.push(`ยอดเอกสาร ${fmt(src.total)} ไม่เท่ากับยอดมัดจำที่คืน ${fmt(refund)}`);
    if (src.paid > 0 && Math.abs(src.paid - src.total) > TOL) errs.push(`ยอดช่องทางรับ/จ่ายเงิน ${fmt(src.paid)} ไม่เท่ากับยอดเอกสาร ${fmt(src.total)}`);
  }
  if (errs.length) throw new ApplyGuardError([...new Set(errs)].join('\n'), 'APPLY_INVALID');
}

module.exports = { assertApplies, ApplyGuardError, NON_REDUCING };
