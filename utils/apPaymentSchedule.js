// utils/apPaymentSchedule.js — ปฏิทินรอบการจ่าย (เฟส 4 การจ่ายชำระใหม่, ผู้ใช้สั่งทำ 2026-12-26)
//   ap_payment_schedule: รอบประจำ เช่น ทุกวันศุกร์ / ทุกวันที่ 10 และ 25 ของเดือน
//     frequency WEEKLY: days = วันในสัปดาห์ 1-7 (จันทร์=1 ... อาทิตย์=7) คั่นด้วยจุลภาค
//     frequency MONTHLY: days = วันที่ 1-31 คั่นด้วยจุลภาค (เกินจำนวนวันของเดือน = วันสุดท้ายของเดือน)
//     weekend_rule: ตรงเสาร์/อาทิตย์ เลื่อนเป็นวันทำการก่อนหน้า (BEFORE) / ถัดไป (AFTER) / ไม่เลื่อน (NONE) — ใช้กับ MONTHLY
//     lead_days: รวมใบที่ครบกำหนดไม่เกิน วันจ่าย + N วัน (ใบเกินกำหนดรวมเสมอ)
//   ap_payment_run.schedule_id = ใบขออนุมัติจ่ายที่สร้างจากข้อเสนอของรอบนี้
'use strict';
const { makeEnsureOnce } = require('./schemaOnce');

const ensureScheduleSchema = makeEnsureOnce([['ap_payment_run', 'schedule_id'], ['ap_payment_schedule', 'weekend_rule']], async (db) => {
  await db.query(`
    CREATE TABLE IF NOT EXISTS ap_payment_schedule (
      id                    SERIAL PRIMARY KEY,
      schedule_name         VARCHAR(200) NOT NULL,
      frequency             VARCHAR(10)  NOT NULL DEFAULT 'WEEKLY',
      days                  VARCHAR(100) NOT NULL DEFAULT '5',
      weekend_rule          VARCHAR(10)  NOT NULL DEFAULT 'BEFORE',
      lead_days             INTEGER      NOT NULL DEFAULT 0,
      payment_method_id     INTEGER,
      cm_bank_account_id    INTEGER,
      bank_file_format_id   INTEGER,
      check_print_config_id INTEGER,
      vendor_method_only    BOOLEAN      NOT NULL DEFAULT true,
      is_active             BOOLEAN      NOT NULL DEFAULT true,
      created_by            VARCHAR(100),
      created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      updated_by            VARCHAR(100),
      updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    )`);
  await db.query(`ALTER TABLE ap_payment_run ADD COLUMN IF NOT EXISTS schedule_id INTEGER`);
  await db.query(`CREATE INDEX IF NOT EXISTS ap_payment_run_schedule_idx ON ap_payment_run (schedule_id, payment_date)`);
});

const pad = (n) => String(n).padStart(2, '0');
const ymdOf = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const dateOf = (s) => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const addDays = (s, n) => { const d = dateOf(s); d.setUTCDate(d.getUTCDate() + n); return ymdOf(d); };
const isoDow = (d) => ((d.getUTCDay() + 6) % 7) + 1; // จันทร์=1 ... อาทิตย์=7

/** แยก days เป็นตัวเลขที่ถูกต้องตามความถี่ */
const parseDays = (frequency, days) => {
  const max = frequency === 'MONTHLY' ? 31 : 7;
  return [...new Set(String(days || '').split(/[\s,]+/).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= max))].sort((a, b) => a - b);
};

const shiftWeekend = (d, rule) => {
  if (rule === 'NONE') return d;
  const x = new Date(d);
  while (isoDow(x) >= 6) x.setUTCDate(x.getUTCDate() + (rule === 'AFTER' ? 1 : -1));
  return x;
};

/** วันจ่ายถัดไป count วัน ตั้งแต่ from (รวม from) */
const nextDates = (s, from, count = 6) => {
  const days = parseDays(s.frequency, s.days);
  if (!days.length) return [];
  const out = new Set();
  const start = dateOf(from);
  if (s.frequency === 'MONTHLY') {
    // เริ่มเดือนก่อนหน้า เผื่อวันที่เลื่อนจากเดือนถัดไปมาก่อน (AFTER) หรือวันที่ต้นเดือนถอยมา (BEFORE)
    for (let k = -1; k < 40 && out.size < count + 4; k++) {
      const y = start.getUTCFullYear(); const m = start.getUTCMonth() + k;
      const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      for (const dd of days) {
        const d = shiftWeekend(new Date(Date.UTC(y, m, Math.min(dd, last))), s.weekend_rule || 'BEFORE');
        if (d >= start) out.add(ymdOf(d));
      }
    }
  } else {
    for (let i = 0; i < 7 * (count + 1) && out.size < count; i++) {
      const d = new Date(start); d.setUTCDate(d.getUTCDate() + i);
      if (days.includes(isoDow(d))) out.add(ymdOf(d));
    }
  }
  return [...out].sort().slice(0, count);
};

/** คำอธิบายรอบ เช่น "ทุกวันศุกร์" / "ทุกวันที่ 10, 25 ของเดือน" */
const DOW_TH = ['', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์', 'อาทิตย์'];
const DOW_EN = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const describe = (s, en = false) => {
  const days = parseDays(s.frequency, s.days);
  if (s.frequency === 'MONTHLY') return en ? `Monthly on day ${days.join(', ')}` : `ทุกวันที่ ${days.join(', ')} ของเดือน`;
  return en ? `Weekly on ${days.map((d) => DOW_EN[d]).join(', ')}` : `ทุกวัน${days.map((d) => DOW_TH[d]).join(', ')}`;
};

module.exports = { ensureScheduleSchema, parseDays, nextDates, describe, addDays, ymdOf, dateOf, isoDow };
