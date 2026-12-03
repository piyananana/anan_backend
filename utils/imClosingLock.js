// utils/imClosingLock.js — งวดที่โพสต์ปิดงวดสต็อก (im_period_closing.status = 'Posted') แล้ว
// ห้ามบันทึก / ถอย / ยกเลิกเอกสาร IM ที่มีผลในงวดนั้น จนกว่าจะถอยการปิดงวด (user-approved 2026-12-03, IM ส่วน 4 ข้อ 6)
// ล็อกงวด IM (gl_posting_period.im_status) ยังเป็นอีกขั้นที่ทำแยกที่หน้างวดบัญชี
'use strict';

/** ชื่องวดที่ปิดงวดสต็อกแล้วซึ่งครอบวันที่ date — null = ไม่ติด */
const imClosedPeriodName = async (db, date) => {
    if (!date) return null;
    const ok = (await db.query(`SELECT to_regclass('public.im_period_closing') IS NOT NULL AS ok`)).rows[0].ok;
    if (!ok) return null;
    const r = await db.query(`
        SELECT p.period_name FROM im_period_closing c
          JOIN gl_posting_period p ON p.id = c.period_id
         WHERE c.status = 'Posted' AND $1::date BETWEEN p.period_start_date AND p.period_end_date
         LIMIT 1`, [date]);
    return r.rows[0]?.period_name || null;
};

const imClosedMessage = (name) =>
    `งวด ${name} โพสต์ปิดงวดสต็อกแล้ว — ถอยการปิดงวดสต็อกก่อนจึงบันทึก ถอย หรือยกเลิกเอกสาร IM ในงวดนี้ได้`;

/** โยน error (status 400, code IM_CLOSED) เมื่อวันที่อยู่ในงวดที่ปิดงวดสต็อกแล้ว */
const assertImNotClosed = async (db, date) => {
    const name = await imClosedPeriodName(db, date);
    if (name) throw Object.assign(new Error(imClosedMessage(name)), { status: 400, code: 'IM_CLOSED' });
};

module.exports = { imClosedPeriodName, imClosedMessage, assertImNotClosed };
