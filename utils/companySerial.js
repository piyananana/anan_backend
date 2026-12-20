// utils/companySerial.js — หมายเลขเครื่อง (serial) ของบริษัท = สัญญาบำรุงรักษาที่ผู้ให้บริการ ANAN ลงลายเซ็น
// user 2026-12-20 (project_company_serial_ma): ระบบคำนวณวันหมดอายุสัญญาจากหมายเลขเครื่อง แก้วันที่เองไม่ได้
//   รูปแบบ: "ANAN1-" + Crockford base32 ของ [payload 13 ไบต์ | ลายเซ็น Ed25519 64 ไบต์] คั่นกลุ่มละ 5 ตัว
//   payload: version(1) | เลขผู้เสียภาษี uint48(6) | วันเริ่ม(2) | วันสิ้นสุด(2) | ครั้งที่ออก(2)
//            วัน = จำนวนวันนับจาก 2000-01-01 (uint16) · ลายเซ็นครอบ "ANAN1" + payload
//   กุญแจลับอยู่ที่เครื่องผู้พัฒนาเท่านั้น (scripts/genSerial.js) — ที่นี่มีแค่กุญแจสาธารณะไว้ตรวจ
'use strict';
const crypto = require('crypto');

const PREFIX = 'ANAN1';
const VERSION = 1;
const PAYLOAD_LEN = 13;
const SIG_LEN = 64;
// กุญแจสาธารณะ Ed25519 (SPKI DER, base64) — คู่กับกุญแจลับของผู้ให้บริการ ANAN
const PUBLIC_KEY_B64 = 'MCowBQYDK2VwAyEAaBOqPgsV5Ri+vaRHIpXKr0LGJBpWpXysc/mPM1vP+Gg=';

const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const EPOCH = Date.UTC(2000, 0, 1);
const DAY = 86400000;

const b32encode = (buf) => {
    let bits = 0, val = 0, out = '';
    for (const b of buf) {
        val = (val << 8) | b; bits += 8;
        while (bits >= 5) { out += ALPHA[(val >>> (bits - 5)) & 31]; bits -= 5; }
        val &= (1 << bits) - 1;
    }
    if (bits > 0) out += ALPHA[(val << (5 - bits)) & 31];
    return out;
};
const b32decode = (str, nBytes) => {
    let bits = 0, val = 0;
    const out = [];
    for (const ch of str) {
        const i = ALPHA.indexOf(ch);
        if (i < 0) return null;
        val = (val << 5) | i; bits += 5;
        if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
        val &= (1 << bits) - 1;
    }
    return out.length === nBytes ? Buffer.from(out) : null;
};

const dayNum = (ymd) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
    if (!m) throw new Error(`วันที่ไม่ถูกต้อง: ${ymd} (ใช้รูปแบบ YYYY-MM-DD)`);
    const n = Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - EPOCH) / DAY);
    if (n < 0 || n > 65535) throw new Error(`วันที่อยู่นอกช่วงที่รองรับ: ${ymd}`);
    return n;
};
const ymdOf = (n) => new Date(EPOCH + n * DAY).toISOString().slice(0, 10);
const taxDigits = (t) => String(t || '').replace(/\D/g, '');

/** ตัดช่องว่าง/ขีด แปลงตัวที่สับสนง่าย (O→0, I/L→1) — คืน body ไม่รวม prefix หรือ null */
const bodyOf = (serial) => {
    let s = String(serial || '').toUpperCase().replace(/[\s-]/g, '');
    if (!s.startsWith(PREFIX)) return null;
    s = s.slice(PREFIX.length).replace(/O/g, '0').replace(/[IL]/g, '1');
    return s;
};

/** หมายเลขเครื่องรูปแบบมาตรฐาน (คั่นกลุ่มละ 5) — ใช้เก็บลงฐานข้อมูลและเทียบว่าเปลี่ยนหรือไม่ */
const normalizeSerial = (serial) => {
    const b = bodyOf(serial);
    if (b == null) return String(serial || '').trim();
    return `${PREFIX}-${b.match(/.{1,5}/g)?.join('-') ?? ''}`;
};

/** ดูว่าเป็นหมายเลขเครื่องแบบใหม่หรือไม่ (ข้อความอิสระเดิมก่อนมีระบบนี้ = ไม่ใช่) */
const looksLikeSerial = (serial) => bodyOf(serial) != null;

/**
 * ตรวจหมายเลขเครื่อง
 * @returns {{status:'verified'|'mismatch'|'invalid', taxId?, startDate?, endDate?, issueNo?}}
 *   mismatch = ลายเซ็นถูกต้องแต่ออกให้เลขผู้เสียภาษีอื่น · invalid = รูปแบบผิด/ลายเซ็นไม่ตรง
 */
const verifySerial = (serial, companyTaxId, publicKeyB64 = PUBLIC_KEY_B64) => {
    const body = bodyOf(serial);
    if (body == null) return { status: 'invalid' };
    const raw = b32decode(body, PAYLOAD_LEN + SIG_LEN);
    if (!raw) return { status: 'invalid' };
    const payload = raw.subarray(0, PAYLOAD_LEN), sig = raw.subarray(PAYLOAD_LEN);
    if (payload[0] !== VERSION) return { status: 'invalid' };
    let ok = false;
    try {
        const key = crypto.createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' });
        ok = crypto.verify(null, Buffer.concat([Buffer.from(PREFIX), payload]), key, sig);
    } catch (_) { ok = false; }
    if (!ok) return { status: 'invalid' };
    const taxId = String(payload.readUIntBE(1, 6)).padStart(13, '0');
    const start = payload.readUInt16BE(7), end = payload.readUInt16BE(9);
    const info = { taxId, startDate: ymdOf(start), endDate: ymdOf(end), issueNo: payload.readUInt16BE(11) };
    return { status: taxId === taxDigits(companyTaxId) ? 'verified' : 'mismatch', ...info };
};

/** ออกหมายเลขเครื่อง — ใช้ใน scripts/genSerial.js เท่านั้น (ต้องมีกุญแจลับ) */
const issueSerial = ({ taxId, startDate, endDate, issueNo }, privateKey) => {
    const t = taxDigits(taxId);
    if (t.length !== 13) throw new Error('เลขผู้เสียภาษีต้องมี 13 หลัก');
    const s = dayNum(startDate), e = dayNum(endDate);
    if (e < s) throw new Error('วันสิ้นสุดต้องไม่ก่อนวันเริ่ม');
    const n = parseInt(issueNo, 10);
    if (!(n >= 1 && n <= 65535)) throw new Error('ครั้งที่ออกต้องเป็น 1–65535');
    const payload = Buffer.alloc(PAYLOAD_LEN);
    payload[0] = VERSION;
    payload.writeUIntBE(Number(t), 1, 6);
    payload.writeUInt16BE(s, 7);
    payload.writeUInt16BE(e, 9);
    payload.writeUInt16BE(n, 11);
    const sig = crypto.sign(null, Buffer.concat([Buffer.from(PREFIX), payload]), privateKey);
    return normalizeSerial(PREFIX + b32encode(Buffer.concat([payload, sig])));
};

module.exports = { verifySerial, issueSerial, normalizeSerial, looksLikeSerial, PUBLIC_KEY_B64 };
