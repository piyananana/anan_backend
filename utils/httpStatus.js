// utils/httpStatus.js — HTTP status ของข้อผิดพลาดใน catch ของ controller (M2, user 2026-12-27)
// เดิม `err.status || 500` → ข้อผิดพลาดจากการตรวจสอบที่ throw new Error('ข้อความ') ไม่ได้ตั้ง status ได้ 500
// หน้าจอจึงเห็นเป็นข้อผิดพลาดของระบบ กฎ:
//   1) ตั้ง status ไว้ → ใช้ค่านั้น
//   2) ข้อผิดพลาดจาก PostgreSQL: RAISE EXCEPTION ของ trigger/ฟังก์ชัน (P0001 — กฎธุรกิจ) → 400, อื่น ๆ → 500
//   3) Error ธรรมดาที่โค้ดเรา throw พร้อมข้อความ (กฎธุรกิจ / ตรวจข้อมูล) → 400
//   4) TypeError / ReferenceError / อื่น ๆ (บั๊ก) → 500
'use strict';

const isPgError = (e) => e && typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && (e.severity || e.routine);

function httpStatus(e) {
  if (!e) return 500;
  const s = Number(e.status || e.statusCode);
  if (s >= 400 && s < 600) return s;
  if (isPgError(e)) return e.code === 'P0001' ? 400 : 500;
  if (Object.getPrototypeOf(e) === Error.prototype && e.message) return 400;
  return 500;
}

module.exports = { httpStatus, isPgError };
