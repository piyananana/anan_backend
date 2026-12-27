// utils/apRunDeduction.js — การหักต่อผู้ขายในใบขออนุมัติจ่าย (ap_payment_run) — เฟส 2 การจ่ายชำระใหม่ (ผู้ใช้เลือก 2026-12-25)
//   ใบขออนุมัติจ่ายทำได้ครบเท่าจ่ายทีละหลายราย + ภาษีหัก ณ ที่จ่าย + หักเงินมัดจำ (ต่อผู้ขาย)
//   kind 'WHT'     = ภาษีหัก ณ ที่จ่าย (ประเภทจาก cd_wht_type) -> ap_transaction_wht ของใบจ่ายชำระตอนส่งชำระ
//   kind 'ADVANCE' = หักเงินมัดจำจ่าย (ใบ '60' ที่ Post แล้วของผู้ขายรายเดียวกัน) -> apply_type 'advance' ของใบจ่ายชำระ
//   kind 'CN'      = หักใบลดหนี้ (ใบ '30' ที่ Post แล้วของผู้ขายรายเดียวกัน) -> apply_type 'cn' ของใบจ่ายชำระ
//                    ใช้คอลัมน์ advance_id / advance_doc_no เก็บใบลดหนี้ (= เอกสารที่หัก)
//   ยอดจ่ายสุทธิผู้ขาย = รวมยอดจ่ายใบตั้งหนี้ - หัก ณ ที่จ่าย - หักมัดจำ - หักใบลดหนี้ (ต้องไม่ติดลบ)
//   ap_payment_run.total_amount_lc = ยอดจ่ายสุทธิ (เงินออกจริง ใช้เทียบวงเงินอนุมัติจ่าย), gross_amount_lc = ก่อนหัก
//   มัดจำที่ถูกกันไว้ในใบขออนุมัติจ่ายอื่นที่ยังไม่จ่าย (ร่าง/รออนุมัติ/อนุมัติแล้ว) หักซ้ำไม่ได้
'use strict';

const { OPEN } = require('./apPayGuard');

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const ensureDeductionTable = async (db) => {
  await db.query(`
    CREATE TABLE IF NOT EXISTS ap_payment_run_deduction (
      id             SERIAL PRIMARY KEY,
      run_id         INTEGER NOT NULL REFERENCES ap_payment_run(id) ON DELETE CASCADE,
      vendor_id      INTEGER NOT NULL,
      kind           VARCHAR(10) NOT NULL CONSTRAINT ap_payment_run_deduction_kind_check CHECK (kind IN ('WHT', 'ADVANCE', 'CN')),
      wht_type_id    INTEGER,
      wht_type       VARCHAR(100),
      income_type    VARCHAR(20),
      wht_rate       NUMERIC(5,2)  NOT NULL DEFAULT 0,
      base_amount_lc NUMERIC(15,2) NOT NULL DEFAULT 0,
      advance_id     INTEGER,
      advance_doc_no VARCHAR(50),
      amount_lc      NUMERIC(15,2) NOT NULL DEFAULT 0,
      sort_order     INTEGER NOT NULL DEFAULT 0
    )`);
  await db.query(`CREATE INDEX IF NOT EXISTS ap_payment_run_deduction_run_idx ON ap_payment_run_deduction (run_id)`);
  await db.query(`ALTER TABLE ap_payment_run ADD COLUMN IF NOT EXISTS gross_amount_lc NUMERIC(15,2)`);
  // หักใบลดหนี้ (kind 'CN') — ตารางเดิมมี CHECK เฉพาะ WHT/ADVANCE
  const ck = (await db.query(`
    SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
     WHERE conrelid = 'ap_payment_run_deduction'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%kind%'`)).rows;
  if (!ck.some(c => c.def.includes("'CN'"))) {
    await db.query(`ALTER TABLE ap_payment_run_deduction DROP CONSTRAINT IF EXISTS ap_payment_run_deduction_kind_check`);
    await db.query(`ALTER TABLE ap_payment_run_deduction ADD CONSTRAINT ap_payment_run_deduction_kind_check CHECK (kind IN ('WHT', 'ADVANCE', 'CN'))`);
  }
};

const loadDeductions = async (db, runId) => {
  await ensureDeductionTable(db);
  return (await db.query(`
    SELECT id, run_id, vendor_id, kind, wht_type_id, wht_type, income_type, wht_rate::float AS wht_rate,
           base_amount_lc::float AS base_amount_lc, advance_id, advance_doc_no, amount_lc::float AS amount_lc, sort_order
      FROM ap_payment_run_deduction WHERE run_id = $1 ORDER BY vendor_id, kind DESC, sort_order, id`, [runId])).rows;
};

// ยอดมัดจำ/ใบลดหนี้ที่ใบขออนุมัติจ่ายอื่นที่ยังไม่จ่ายกันไว้ (ไม่นับใบ excludeRunId)
const reservedAdvanceSql = (advAlias, excludeParam, kind = 'ADVANCE') => `COALESCE((
    SELECT SUM(d.amount_lc) FROM ap_payment_run_deduction d JOIN ap_payment_run r ON r.id = d.run_id
     WHERE d.kind = '${kind}' AND d.advance_id = ${advAlias}.id AND r.status IN ${OPEN}
       AND r.id IS DISTINCT FROM ${excludeParam}), 0)`;

// ใบมัดจำจ่ายของผู้ขายที่ยังหักได้ (ยอดคงเหลือ - ที่ใบขออนุมัติจ่ายอื่นกันไว้)
const openAdvances = async (db, vendorId, excludeRunId = null) => {
  await ensureDeductionTable(db);
  return (await db.query(`
    SELECT t.id, t.doc_no, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, to_jsonb(t)->>'ref_po_doc_no' AS ref_po_doc_no,
           t.exchange_rate::float AS exchange_rate, t.balance_amount_lc::float AS balance_amount_lc,
           ROUND(t.balance_amount_lc - ${reservedAdvanceSql('t', '$2::int')}, 2)::float AS available_lc
      FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
     WHERE t.vendor_id = $1 AND t.status = 'Posted' AND d.sys_doc_type = '60'
       AND t.balance_amount_lc - ${reservedAdvanceSql('t', '$2::int')} > 0.005
     ORDER BY t.doc_date, t.id`, [vendorId, excludeRunId])).rows;
};

// ใบลดหนี้ ('30') ของผู้ขายที่ยังหักได้ (ยอดคงเหลือ - ที่ใบขออนุมัติจ่ายอื่นกันไว้)
const openCreditNotes = async (db, vendorId, excludeRunId = null) => {
  await ensureDeductionTable(db);
  return (await db.query(`
    SELECT t.id, t.doc_no, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, t.ref_no, t.description,
           t.exchange_rate::float AS exchange_rate, t.balance_amount_lc::float AS balance_amount_lc,
           ROUND(t.balance_amount_lc - ${reservedAdvanceSql('t', '$2::int', 'CN')}, 2)::float AS available_lc
      FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
     WHERE t.vendor_id = $1 AND t.status = 'Posted' AND d.sys_doc_type = '30'
       AND t.balance_amount_lc - ${reservedAdvanceSql('t', '$2::int', 'CN')} > 0.005
     ORDER BY t.doc_date, t.id`, [vendorId, excludeRunId])).rows;
};

const whtTypes = async (db) => (await db.query(`
    SELECT id, wht_code, wht_name, wht_name_en, income_type, wht_rate::float AS wht_rate
      FROM cd_wht_type WHERE is_active = true ORDER BY wht_code`).catch(() => ({ rows: [] }))).rows;

// ตรวจและบันทึกการหัก (ลบของเดิมทั้งใบแล้วใส่ใหม่) — คืน { gross, net }
const saveDeductions = async (client, runId, lines, deductions) => {
  await ensureDeductionTable(client);
  const grossBy = new Map();
  for (const l of lines) grossBy.set(Number(l.vendor_id), r2((grossBy.get(Number(l.vendor_id)) || 0) + r2(l.payment_amount_lc)));
  const dedBy = new Map();
  const rows = [];
  for (const [i, d] of (deductions || []).entries()) {
    const vendorId = Number(d.vendor_id);
    const kind = ['ADVANCE', 'WHT', 'CN'].includes(d.kind) ? d.kind : null;
    if (!kind) throw httpErr(400, 'ประเภทการหักไม่ถูกต้อง');
    if (!grossBy.has(vendorId)) throw httpErr(400, 'รายการหักต้องเป็นของผู้ขายที่มีใบตั้งหนี้ในใบขออนุมัติจ่ายนี้');
    const amount = r2(d.amount_lc);
    if (amount <= 0) continue;
    const row = { vendor_id: vendorId, kind, amount_lc: amount, sort_order: i };
    if (kind === 'WHT') {
      const rate = r2(d.wht_rate);
      if (rate < 0 || rate > 100) throw httpErr(400, 'อัตราภาษีหัก ณ ที่จ่ายต้องอยู่ระหว่าง 0-100');
      let t = null;
      if (d.wht_type_id) t = (await client.query(`SELECT id, wht_name, income_type FROM cd_wht_type WHERE id = $1`, [d.wht_type_id])).rows[0];
      Object.assign(row, {
        wht_type_id: t?.id || null, wht_type: t?.wht_name || d.wht_type || null, income_type: t?.income_type || d.income_type || null,
        wht_rate: rate, base_amount_lc: r2(d.base_amount_lc),
      });
    } else if (kind === 'CN') {
      const cn = (await client.query(`
        SELECT t.id, t.doc_no, t.vendor_id, ROUND(t.balance_amount_lc - ${reservedAdvanceSql('t', '$2::int', 'CN')}, 2)::float AS available_lc
          FROM ap_transaction t JOIN sa_module_document dd ON dd.id = t.doc_id
         WHERE t.id = $1 AND t.status = 'Posted' AND dd.sys_doc_type = '30'`, [d.advance_id, runId || null])).rows[0];
      if (!cn) throw httpErr(400, 'ไม่พบใบลดหนี้ที่ Post แล้ว');
      if (Number(cn.vendor_id) !== vendorId) throw httpErr(400, `ใบลดหนี้ ${cn.doc_no} ไม่ใช่ของผู้ขายรายนี้`);
      if (amount > cn.available_lc + 0.005) {
        throw httpErr(400, `ใบลดหนี้ ${cn.doc_no} หักได้ไม่เกิน ${cn.available_lc.toLocaleString('en-US', { minimumFractionDigits: 2 })} (ส่วนที่เหลือถูกหักหรือกันไว้ในใบขออนุมัติจ่ายอื่นแล้ว)`);
      }
      Object.assign(row, { advance_id: cn.id, advance_doc_no: cn.doc_no });
    } else {
      const adv = (await client.query(`
        SELECT t.id, t.doc_no, t.vendor_id, ROUND(t.balance_amount_lc - ${reservedAdvanceSql('t', '$2::int')}, 2)::float AS available_lc
          FROM ap_transaction t JOIN sa_module_document dd ON dd.id = t.doc_id
         WHERE t.id = $1 AND t.status = 'Posted' AND dd.sys_doc_type = '60'`, [d.advance_id, runId || null])).rows[0];
      if (!adv) throw httpErr(400, 'ไม่พบใบจ่ายเงินมัดจำที่ Post แล้ว');
      if (Number(adv.vendor_id) !== vendorId) throw httpErr(400, `ใบมัดจำ ${adv.doc_no} ไม่ใช่ของผู้ขายรายนี้`);
      if (amount > adv.available_lc + 0.005) {
        throw httpErr(400, `ใบมัดจำ ${adv.doc_no} หักได้ไม่เกิน ${adv.available_lc.toLocaleString('en-US', { minimumFractionDigits: 2 })} (ส่วนที่เหลือถูกหักหรือกันไว้ในใบขออนุมัติจ่ายอื่นแล้ว)`);
      }
      Object.assign(row, { advance_id: adv.id, advance_doc_no: adv.doc_no });
    }
    dedBy.set(vendorId, r2((dedBy.get(vendorId) || 0) + amount));
    rows.push(row);
  }
  for (const [vendorId, ded] of dedBy) {
    if (ded > (grossBy.get(vendorId) || 0) + 0.005) {
      const v = lines.find(l => Number(l.vendor_id) === vendorId);
      throw httpErr(400, `ยอดหักของผู้ขาย ${v?.vendor_code || vendorId} มากกว่ายอดจ่าย (ยอดจ่ายสุทธิติดลบ)`);
    }
  }
  if (runId) await client.query(`DELETE FROM ap_payment_run_deduction WHERE run_id = $1`, [runId]);
  for (const x of rows) {
    await client.query(`
      INSERT INTO ap_payment_run_deduction (run_id, vendor_id, kind, wht_type_id, wht_type, income_type, wht_rate, base_amount_lc,
                                            advance_id, advance_doc_no, amount_lc, sort_order)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [runId, x.vendor_id, x.kind, x.wht_type_id || null, x.wht_type || null, x.income_type || null, x.wht_rate || 0,
       x.base_amount_lc || 0, x.advance_id || null, x.advance_doc_no || null, x.amount_lc, x.sort_order]);
  }
  const gross = r2([...grossBy.values()].reduce((s, v) => s + v, 0));
  const net = r2(gross - [...dedBy.values()].reduce((s, v) => s + v, 0));
  return { gross, net };
};

// ยอดของใบจากข้อมูลที่บันทึกแล้ว { gross, net }
const runTotals = async (db, runId) => {
  await ensureDeductionTable(db);
  const r = (await db.query(`
    SELECT COALESCE((SELECT SUM(payment_amount_lc) FROM ap_payment_run_detail WHERE run_id = $1), 0)::float AS gross,
           COALESCE((SELECT SUM(amount_lc) FROM ap_payment_run_deduction WHERE run_id = $1), 0)::float AS ded`, [runId])).rows[0];
  return { gross: r2(r.gross), net: r2(r.gross - r.ded) };
};

// รายการธนาคาร (cm_payment) ของใบจ่ายชำระที่สร้างจากใบขออนุมัติจ่าย — ผูกเลขใบขออนุมัติจ่ายไว้
// ให้หน้ากระทบยอดธนาคารแนะนำจับคู่ทั้งรอบกับรายการตัดบัญชีก้อนเดียวได้ (โอนผ่านไฟล์ธนาคาร; เช็คแยกรายใบ)
const tagRunBankItems = async (db, apTransactionId) => {
  const ok = (await db.query(`SELECT to_regclass('ap_payment_run_payment') IS NOT NULL AND to_regclass('cm_payment') IS NOT NULL AS ok`)).rows[0].ok;
  if (!ok) return;
  await db.query(`
    UPDATE cm_payment p SET ap_payment_run_id = rp.run_id
      FROM ap_payment_run_payment rp
     WHERE rp.ap_transaction_id = $1 AND p.ap_transaction_id = $1 AND p.ap_payment_run_id IS DISTINCT FROM rp.run_id`, [apTransactionId]);
};

module.exports = { ensureDeductionTable, loadDeductions, openAdvances, openCreditNotes, reservedAdvanceSql, whtTypes, saveDeductions, runTotals, tagRunBankItems };
