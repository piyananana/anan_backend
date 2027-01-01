// utils/paymentAccounts.js — บัญชี GL ของวิธีรับ/จ่ายชำระในเอกสาร AR/AP ใช้ค่าปัจจุบันของวิธีชำระเสมอ (user 2027-01-01)
//   แถววิธีชำระ (ar/ap_transaction_payment.gl_account_id) เก็บบัญชีของวิธีชำระ ณ ตอนบันทึกร่าง — ถ้าเปลี่ยนบัญชีของวิธีชำระภายหลัง
//   1) เปิดดูเอกสารที่ยังไม่โพสต์ → แสดงบัญชีปัจจุบัน (overlayPaymentAccounts) ผู้ใช้ตรวจตัวอย่างรายการบัญชีได้ก่อนโพสต์
//   2) ตอนโพสต์ → อัปเดตแถวให้ตรงบัญชีปัจจุบัน (syncPaymentAccounts) และลงบัญชีด้วยค่าปัจจุบัน (methodGlAccount)
//   วิธีชำระที่ไม่ได้ตั้งบัญชี = ไม่มีบัญชีของวิธีชำระ (ใช้บัญชีธนาคาร / ค่าตั้งต้นของประเภทเอกสารต่อ ตามลำดับเดิม)
//   วิธีชำระที่ถูกลบไปแล้ว = ใช้ค่าที่เก็บไว้ในแถว
//   แถวที่เลือกบัญชีธนาคารต่างจากบัญชีธนาคารของวิธีชำระ (เช่น "จ่ายจากบัญชีธนาคาร" ของชุดขออนุมัติจ่าย) = ตามบัญชีธนาคารที่เลือก
//   ไม่ใช้บัญชีของวิธีชำระ (ใช้ค่าที่เก็บไว้ในแถว ว่าง = บัญชีของบัญชีธนาคาร)
'use strict';

const CLOSED = ['Posted', 'Void', 'Voided', 'Deleted', 'Cancelled'];

// บัญชีของวิธีชำระ ณ ตอนนี้: { found, glAccountId } — found = false เมื่อไม่มีวิธีชำระนั้นแล้ว
const methodGlAccount = async (db, methodId) => {
    if (!methodId) return { found: false, glAccountId: null, bankId: null };
    const r = (await db.query(`SELECT gl_account_id, cm_bank_account_id FROM cm_payment_method WHERE id = $1`, [methodId])).rows[0];
    return r ? { found: true, glAccountId: r.gl_account_id ? Number(r.gl_account_id) : null, bankId: r.cm_bank_account_id ? Number(r.cm_bank_account_id) : null }
        : { found: false, glAccountId: null, bankId: null };
};
// แถวที่ใช้บัญชีธนาคารที่เลือกเอง (ต่างจากบัญชีธนาคารของวิธีชำระ) — ไม่ตามบัญชีของวิธีชำระ
const bankDriven = (row, methodBankId) => !!row.cm_bank_account_id && Number(row.cm_bank_account_id) !== Number(methodBankId || 0);

// บัญชีวิธีชำระของแถว: ค่าปัจจุบันของวิธีชำระ > ค่าที่เก็บไว้ (เฉพาะวิธีชำระที่ไม่มีแล้ว) — null = ให้ผู้เรียกหาต่อ (บัญชีธนาคาร ฯลฯ)
const paymentRowGlAccount = async (db, payment) => {
    const m = await methodGlAccount(db, payment.payment_method_id);
    if (m.found && !bankDriven(payment, m.bankId)) return m.glAccountId;
    return payment.gl_account_id ? Number(payment.gl_account_id) : null;
};

// เอกสารที่ยังไม่โพสต์: แทน gl_account_id (และรหัส/ชื่อบัญชีที่แนบมา) ของแถวด้วยค่าปัจจุบันของวิธีชำระ — ไม่เขียนฐานข้อมูล
const overlayPaymentAccounts = async (db, rows, status) => {
    if (!rows?.length || CLOSED.includes(status)) return rows;
    const ids = [...new Set(rows.map(r => Number(r.payment_method_id)).filter(Boolean))];
    if (!ids.length) return rows;
    const pm = new Map((await db.query(`
        SELECT m.id, m.gl_account_id, m.cm_bank_account_id, a.account_code, a.account_name_thai
          FROM cm_payment_method m LEFT JOIN gl_account a ON a.id = m.gl_account_id
         WHERE m.id = ANY($1::int[])`, [ids])).rows.map(r => [Number(r.id), r]));
    return rows.map(r => {
        const m = pm.get(Number(r.payment_method_id));
        if (!m || bankDriven(r, m.cm_bank_account_id)) return r;
        const out = { ...r, gl_account_id: m.gl_account_id };
        if ('gl_account_code' in r) out.gl_account_code = m.account_code || null;
        if ('gl_account_name' in r) out.gl_account_name = m.account_name_thai || null;
        return out;
    });
};

// ตอนโพสต์: แถววิธีชำระของเอกสารเก็บบัญชีปัจจุบันของวิธีชำระ (table = ar_transaction_payment | ap_transaction_payment)
const syncPaymentAccounts = async (client, table, headerId) => {
    if (!['ar_transaction_payment', 'ap_transaction_payment'].includes(table)) throw new Error(`bad table ${table}`);
    await client.query(`
        UPDATE ${table} p SET gl_account_id = m.gl_account_id
          FROM cm_payment_method m
         WHERE m.id = p.payment_method_id AND p.header_id = $1
           AND (p.cm_bank_account_id IS NULL OR p.cm_bank_account_id = m.cm_bank_account_id)
           AND p.gl_account_id IS DISTINCT FROM m.gl_account_id`, [headerId]);
};

module.exports = { methodGlAccount, paymentRowGlAccount, overlayPaymentAccounts, syncPaymentAccounts };
