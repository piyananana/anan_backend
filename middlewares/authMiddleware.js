// middlewares/authMiddleware.js — ตรวจ JWT ทุกเส้นทาง /api (user 2026-12-04, project_system_review_2026_12)
// - ต้องมี Authorization: Bearer <token> ที่ถูกต้องและยังไม่หมดอายุ
// - token ต้องเป็น session ปัจจุบันของผู้ใช้ในฐานข้อมูลที่เรียก (sa_user_session) — token จากฐานข้อมูลอื่น
//   หรือ token ที่ถูกแทนด้วยการล็อกอินใหม่ / ออกจากระบบแล้ว ใช้ไม่ได้ (จำผลไว้ 30 วินาทีต่อ token)
// - ผู้ใช้ของคำขอมาจาก token เท่านั้น: เขียนทับ header UserId / UserName ที่หน้าจอส่งมา
//   และ created_by / updated_by ในข้อมูลที่ส่งมา (ชั้นบนสุด) เพื่อไม่ให้ปลอมเป็นผู้ใช้อื่น
// เส้นทางที่ไม่ต้องล็อกอิน: PUBLIC ด้านล่าง (ไฟล์ static / Flutter web / /public ไม่ผ่าน middleware นี้)
'use strict';
const jwt = require('jsonwebtoken');

const PUBLIC = new Set([
    'POST /api/sa/auth/login',
    'POST /api/sa/auth/login/confirm',
    'POST /api/sa/auth/check_token', // ตรวจ token เองแล้วตอบ 401 ให้หน้าจอไปหน้าล็อกอิน
    'POST /api/sa/auth/logout',      // ออกจากระบบได้แม้ token หมดอายุ
    'GET /api/sa/databases',         // รายชื่อฐานข้อมูลในหน้าล็อกอิน
    'GET /api/sa/login_branding',    // โลโก้/พื้นหลังหน้าล็อกอิน
]);

const CACHE_MS = 30 * 1000;
const sessionCache = new Map(); // `${db}|${token}` → expiry (ms)

const unauthorized = (res, code, message) => res.status(401).json({ message, code });

// session ปัจจุบันของผู้ใช้ต้องเป็น token นี้ — ฐานข้อมูลที่ยังไม่มีตาราง session (ยังไม่เคยล็อกอินด้วยระบบใหม่) ไม่ผ่าน
const sessionValid = async (pool, db, userId, token) => {
    const key = `${db}|${token}`;
    const exp = sessionCache.get(key);
    if (exp && exp > Date.now()) return true;
    const r = await pool.query('SELECT session_token FROM sa_user_session WHERE user_id = $1', [userId]);
    const ok = r.rows[0]?.session_token === token;
    if (ok) {
        if (sessionCache.size > 5000) sessionCache.clear();
        sessionCache.set(key, Date.now() + CACHE_MS);
    } else sessionCache.delete(key);
    return ok;
};

const forgetToken = (token) => {
    for (const k of sessionCache.keys()) if (k.endsWith(`|${token}`)) sessionCache.delete(k);
};

const USER_BODY_FIELDS = ['created_by', 'updated_by'];

// ค่าที่หน้าจอส่งเป็นตัวเลข = รหัสผู้ใช้, เป็นข้อความ = ชื่อผู้ใช้ (ตารางต่างกันเก็บต่างกัน)
const stampBody = (body, user) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return;
    for (const f of USER_BODY_FIELDS) {
        if (!(f in body) || body[f] == null || body[f] === '') continue;
        const v = body[f];
        body[f] = typeof v === 'number' || /^\d+$/.test(String(v)) ? (typeof v === 'number' ? user.id : String(user.id)) : user.userName;
    }
};

const authMiddleware = async (req, res, next) => {
    if (!req.path.startsWith('/api/') || req.method === 'OPTIONS') return next();
    if (PUBLIC.has(`${req.method} ${req.path.replace(/\/+$/, '')}`)) return next();

    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return unauthorized(res, 'NO_TOKEN', 'กรุณาเข้าสู่ระบบ');
    let decoded;
    try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (_) {
        return unauthorized(res, 'INVALID_TOKEN', 'การเข้าสู่ระบบหมดอายุ กรุณาเข้าสู่ระบบใหม่');
    }
    if (!decoded?.id || decoded.type === 'session_confirm') return unauthorized(res, 'INVALID_TOKEN', 'token ไม่ถูกต้อง');
    if (!req.dbPool) return unauthorized(res, 'NO_DATABASE', 'ไม่ได้ระบุฐานข้อมูล');

    const db = req.header('X-Database-Name');
    if (decoded.dbName && decoded.dbName !== db) return unauthorized(res, 'WRONG_DATABASE', 'token นี้ไม่ใช่ของฐานข้อมูลนี้');
    try {
        if (!(await sessionValid(req.dbPool, db, decoded.id, token))) {
            return unauthorized(res, 'SESSION_REPLACED', 'SESSION_REPLACED');
        }
    } catch (err) {
        console.error('authMiddleware session error:', err.message);
        return unauthorized(res, 'SESSION_ERROR', 'ตรวจสอบการเข้าสู่ระบบไม่ได้ กรุณาเข้าสู่ระบบใหม่');
    }

    const user = { id: decoded.id, userName: decoded.userName || '', userType: decoded.userType || null };
    req.authUser = user;
    req.userId = user.id;
    req.headers['userid'] = String(user.id);
    req.headers['username'] = user.userName;
    stampBody(req.body, user);
    next();
};

module.exports = { authMiddleware, forgetToken, PUBLIC, _stampBody: stampBody };
