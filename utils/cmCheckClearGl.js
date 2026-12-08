// ลงบัญชีตอนผ่านเช็ค / ยกเลิกการผ่านเช็ค (G4, user 2026-12-07 — ดู project_legacy_gl_mapping)
// เอกสารต้นทาง (AR/AP/CM) ลงบัญชีฝั่งเงินไว้ที่ "บัญชีพัก" ของวิธีชำระ (เช่น 114300 เช็ครับลงวันที่ล่วงหน้า,
// 211400 เช็คจ่ายลงวันที่ล่วงหน้า) — เมื่อเช็คผ่านจึงย้ายเข้าบัญชี GL ของบัญชีธนาคาร:
//   เงินเข้า (cm_receipt):  Dr ธนาคาร / Cr บัญชีพัก      เงินออก (cm_payment): Dr บัญชีพัก / Cr ธนาคาร
//   ยกเลิกการผ่านเช็ค: ลงรายการกลับ ณ วันที่ยกเลิก
// บัญชีพัก = posted_gl_account_id ที่บันทึกตอนสร้างรายการธนาคาร (utils/cmBankItems.js) — ว่าง หรือเท่ากับบัญชีธนาคาร
// = เอกสารต้นทางลงเข้าธนาคารโดยตรงแล้ว ไม่ต้องลงบัญชี (เปลี่ยนสถานะอย่างเดียวเหมือนเดิม)
// ประเภทเอกสาร GL ตัวเดียวทุกกรณี (user เลือก CMV) ตั้งที่ ตั้งค่าบัญชี CM > แถว CHECK_CLEAR (cm_transaction_gl_setup)
// เช็คคืนยังยกเลิกใบเสร็จ AR ตามเดิม (user 2026-12-07) — ทะเบียนเช็คลงวันที่ล่วงหน้าไม่ลงบัญชี
'use strict';
const { makeEnsureOnce } = require('./schemaOnce');
const { generateDocNo } = require('./docNumber');

const CHECK_CLEAR_CODE = 'CHECK_CLEAR';
const TABLES = { RECEIPT: 'cm_receipt', PAYMENT: 'cm_payment' };

class ClearGlError extends Error {
    constructor(code, message) { super(message); this.code = code; this.status = 400; }
}

const ensureClearGlColumns = makeEnsureOnce(
    [['cm_receipt', 'clear_gl_entry_id'], ['cm_payment', 'clear_gl_entry_id']],
    async (db) => {
        for (const t of Object.values(TABLES)) {
            await db.query(`ALTER TABLE IF EXISTS ${t} ADD COLUMN IF NOT EXISTS posted_gl_account_id INTEGER`);
            await db.query(`ALTER TABLE IF EXISTS ${t} ADD COLUMN IF NOT EXISTS clear_gl_entry_id INTEGER`);
        }
        // รายการที่ยังรอเคลียร์ก่อนมีคอลัมน์นี้: หาบัญชีที่เอกสารต้นทางลงไว้ (AR/AP = บัญชีในแถววิธีชำระ, CM = บัญชีของวิธีชำระ)
        // รายการที่เคลียร์ไปแล้วไม่เติม — ตอนนั้นยังไม่ได้ลงบัญชีผ่านเช็ค
        const fill = async (t, srcCol, payTable, acctSql) => db.query(`
            UPDATE ${t} x SET posted_gl_account_id = ${acctSql}
              FROM ${payTable} p
             WHERE x.posted_gl_account_id IS NULL AND x.status = 'Pending' AND p.header_id = x.${srcCol}
               AND p.cm_bank_account_id = x.bank_account_id AND p.payment_method_id IS NOT DISTINCT FROM x.payment_method_id
               AND ROUND(p.amount_lc, 2) = ROUND(x.amount_lc, 2)`).catch((e) => { if (e.code !== '42P01' && e.code !== '42703') throw e; });
        for (const t of Object.values(TABLES)) {
            await fill(t, 'ar_transaction_id', 'ar_transaction_payment', 'p.gl_account_id');
            await fill(t, 'ap_transaction_id', 'ap_transaction_payment', 'p.gl_account_id');
            await fill(t, 'cm_transaction_id', 'cm_transaction_payment',
                '(SELECT pm.gl_account_id FROM cm_payment_method pm WHERE pm.id = p.payment_method_id)');
        }
    });

// บัญชีพัก + บัญชีธนาคารของรายการ — null เมื่อไม่ต้องลงบัญชี
const clearAccounts = async (client, row) => {
    const held = row.posted_gl_account_id ? Number(row.posted_gl_account_id) : null;
    if (!held || !row.bank_account_id) return null;
    const ba = (await client.query(`SELECT gl_account_id, branch_id, account_code FROM cm_bank_account WHERE id = $1`,
        [row.bank_account_id])).rows[0];
    const bankGl = ba?.gl_account_id ? Number(ba.gl_account_id) : null;
    if (bankGl === held) return null;
    if (!bankGl) throw new ClearGlError('BANK_NO_GL', `บัญชีธนาคาร ${ba?.account_code || ''} ยังไม่ได้ผูกบัญชี GL`);
    return { held, bankGl, bankBranch: ba.branch_id ?? null };
};

const clearGlDocId = async (client) => {
    const r = (await client.query(`SELECT gl_doc_id FROM cm_transaction_gl_setup WHERE doc_code = $1`, [CHECK_CLEAR_CODE])
        .catch((e) => { if (e.code === '42P01') return { rows: [] }; throw e; })).rows[0];
    if (!r?.gl_doc_id) throw new ClearGlError('NO_CLEAR_DOC',
        'ยังไม่ได้ตั้งประเภทเอกสาร GL สำหรับผ่านเช็ค (CM > ตั้งค่าบัญชี > ผ่านเช็ค / ยกเลิกผ่านเช็ค)');
    return Number(r.gl_doc_id);
};

const openGlPeriodId = async (client, date) => {
    const p = (await client.query(`
        SELECT id, gl_status, COALESCE(cm_status, 'OPEN') AS cm_status FROM gl_posting_period
         WHERE $1::date BETWEEN period_start_date AND period_end_date ORDER BY period_start_date DESC LIMIT 1`, [date])).rows[0];
    if (!p) throw new ClearGlError('NO_PERIOD', `ไม่พบงวดบัญชีสำหรับวันที่ ${date}`);
    if (p.gl_status !== 'OPEN' || p.cm_status !== 'OPEN') throw new ClearGlError('PERIOD_CLOSED', `งวดบัญชี (GL/CM) ของวันที่ ${date} ปิดแล้ว`);
    return p.id;
};

// สาขา/มิติของบรรทัดบัญชีพักในรายการบัญชีต้นทาง (ให้ตรงกับที่ตั้งไว้ตอนลงบัญชีพัก)
const sourceLineDims = async (client, glEntryId, accountId) => {
    if (!glEntryId) return null;
    return (await client.query(`
        SELECT branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, business_unit_id, project_id
          FROM gl_entry_detail WHERE header_id = $1 AND account_id = $2 ORDER BY line_no LIMIT 1`, [glEntryId, accountId])).rows[0] || null;
};

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// ลงบัญชีผ่านเช็ค — คืน gl_entry_id (null = ไม่ต้องลงบัญชี) และเก็บไว้ที่ clear_gl_entry_id
const postCheckClearGl = async (client, kind, row, clearDate, userId) => {
    await ensureClearGlColumns(client);
    const acc = await clearAccounts(client, row);
    if (!acc) return null;
    const docId = await clearGlDocId(client);
    const periodId = await openGlPeriodId(client, clearDate);
    const cur = (await client.query(`SELECT id, base_currency_flag FROM cd_currency WHERE currency_code = $1`, [row.currency_code])).rows[0]
        || (await client.query(`SELECT id, base_currency_flag FROM cd_currency WHERE base_currency_flag = true LIMIT 1`)).rows[0];
    const lc = r2(row.amount_lc);
    const fc = cur?.base_currency_flag || !Number(row.amount_fc) ? lc : r2(row.amount_fc);
    const rate = cur?.base_currency_flag ? 1 : (Number(row.exchange_rate) || 1);
    const isIn = kind === 'RECEIPT';
    const ref = row.check_no || (isIn ? row.ar_doc_no : row.ap_doc_no) || '';
    const party = isIn ? row.customer_name_th : row.payee_name_th;
    const desc = `${isIn ? 'ผ่านเช็ครับ' : 'ผ่านเช็คจ่าย'} ${ref}${party ? ` ${party}` : ''}`.trim();
    const d = await sourceLineDims(client, row.gl_entry_id, acc.held);
    const branch = d?.branch_id ?? acc.bankBranch;
    const docNo = await generateDocNo(client, docId, clearDate, null) || `CLR-${kind[0]}${row.id}`;
    const glId = (await client.query(`
        INSERT INTO gl_entry_header
            (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description, currency_id, exchange_rate, status,
             total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc, created_by, branch_id)
        VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,'Posted',$9,$9,$10,$10,$11,$12) RETURNING id`,
        [docId, docNo, clearDate, periodId, isIn ? row.ar_doc_no : row.ap_doc_no, desc, cur?.id || 1, rate, lc, fc,
         Number(userId) > 0 ? Number(userId) : null, branch])).rows[0].id;
    const lines = isIn
        ? [[acc.bankGl, lc, 0, fc, 0], [acc.held, 0, lc, 0, fc]]
        : [[acc.held, lc, 0, fc, 0], [acc.bankGl, 0, lc, 0, fc]];
    let n = 1;
    for (const [account, dl, cl, df, cf] of lines) {
        await client.query(`
            INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
                                         branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, business_unit_id, project_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
            [glId, n++, account, desc, dl, cl, df, cf, branch,
             d?.dim1_id ?? null, d?.dim2_id ?? null, d?.dim3_id ?? null, d?.dim4_id ?? null, d?.dim5_id ?? null,
             d?.business_unit_id ?? null, d?.project_id ?? null]);
    }
    await client.query(`UPDATE ${TABLES[kind]} SET clear_gl_entry_id = $1 WHERE id = $2`, [glId, row.id]);
    return glId;
};

// ยกเลิกการผ่านเช็ค — ลงรายการกลับของรายการผ่านเช็ค ณ วันที่ยกเลิก (ประเภทเอกสารเดียวกัน)
const reverseCheckClearGl = async (client, kind, row, date, userId, reason) => {
    await ensureClearGlColumns(client);
    if (!row.clear_gl_entry_id) return null;
    const orig = (await client.query(`SELECT * FROM gl_entry_header WHERE id = $1`, [row.clear_gl_entry_id])).rows[0];
    if (!orig) { await client.query(`UPDATE ${TABLES[kind]} SET clear_gl_entry_id = NULL WHERE id = $1`, [row.id]); return null; }
    const periodId = await openGlPeriodId(client, date);
    const docNo = await generateDocNo(client, orig.doc_id, date, null) || `CLC-${orig.doc_no}`;
    const desc = `ยกเลิก${kind === 'RECEIPT' ? 'ผ่านเช็ครับ' : 'ผ่านเช็คจ่าย'} ${orig.doc_no}${reason ? `: ${reason}` : ''}`;
    const id = (await client.query(`
        INSERT INTO gl_entry_header
            (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, ref_doc_no, description, currency_id, exchange_rate, status,
             total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc, created_by, branch_id)
        VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,'Posted',$10,$11,$12,$13,$14,$15) RETURNING id`,
        [orig.doc_id, docNo, date, periodId, orig.ref_no, orig.doc_no, desc, orig.currency_id, orig.exchange_rate,
         orig.total_credit_lc, orig.total_debit_lc, orig.total_credit_fc, orig.total_debit_fc,
         Number(userId) > 0 ? Number(userId) : null, orig.branch_id])).rows[0].id;
    await client.query(`
        INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
                                     branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, business_unit_id, project_id)
        SELECT $1, line_no, account_id, 'ยกเลิก: ' || COALESCE(description, ''), credit_lc, debit_lc, credit_fc, debit_fc,
               branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, business_unit_id, project_id
          FROM gl_entry_detail WHERE header_id = $2 ORDER BY line_no`, [id, orig.id]);
    await client.query(`UPDATE ${TABLES[kind]} SET clear_gl_entry_id = NULL WHERE id = $1`, [row.id]);
    return id;
};

// ยอดเช็คที่ยังพักอยู่ (เข้าธนาคารฝั่ง CM แล้วแต่ฝั่ง GL ยังอยู่ในบัญชีพัก) ณ วันที่ — ใช้กระทบยอดธนาคารกับ GL
const checksInTransitLc = async (db, bankAccountId, date) => {
    await ensureClearGlColumns(db);
    const sum = async (t, dateCol, sign) => sign * Number((await db.query(`
        SELECT COALESCE(SUM(x.amount_lc), 0) AS amt FROM ${t} x JOIN cm_bank_account ba ON ba.id = x.bank_account_id
         WHERE x.bank_account_id = $1 AND x.${dateCol} <= $2::date AND x.status NOT IN ('Voided', 'Bounced')
           AND x.posted_gl_account_id IS NOT NULL AND x.posted_gl_account_id IS DISTINCT FROM ba.gl_account_id
           AND (x.status = 'Pending' OR (x.clear_gl_entry_id IS NOT NULL AND x.clearing_date > $2::date))`,
        [bankAccountId, date])).rows[0].amt);
    return r2(await sum('cm_receipt', 'receipt_date', 1) + await sum('cm_payment', 'payment_date', -1));
};

module.exports = {
    CHECK_CLEAR_CODE, ClearGlError, ensureClearGlColumns, postCheckClearGl, reverseCheckClearGl, checksInTransitLc,
};
