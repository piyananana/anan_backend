// middlewares/permMiddleware.js — ตรวจสิทธิ์ตามเมนู (sa_user_menu) ที่ backend
// user 2026-12-04 (project_system_review_2026_12 ข้อ 3, mock https://claude.ai/artifact/XzTvfhamAvbCxtb5jPeXkb):
//   1. GET อ่านได้ทุกคนที่ล็อกอิน ยกเว้น SENSITIVE_GET (ต้องมีสิทธิ์ดูในเมนูที่เกี่ยวข้อง / ข้อมูลของตัวเอง)
//   2. administrator ตรวจตามเมนูเหมือนผู้ใช้อื่น — developer ข้ามการตรวจ
//   3. พิมพ์/ส่งออก ตรวจที่หน้าจออย่างเดียว
//   4. API ที่ไม่มีในตารางจับคู่ = ปฏิเสธ
//   5. โหมดต่อฐานข้อมูล (sa_perm_setting): 'log' = บันทึกอย่างเดียว (ค่าเริ่มต้น), 'enforce' = ปฏิเสธจริง (403)
// ตารางจับคู่ API → หน้าจอ: config/permMap.json (สร้างด้วย scripts/genPermMap.js) + config/permRules.js
// ต้องวางหลัง authMiddleware และ register router ทุกตัวที่ mount ใต้ /api (index.js)
'use strict';
const PERM_MAP = require('../config/permMap.json');
const { EXEMPT, SENSITIVE_GET, actionOf } = require('../config/permRules');
const { makeEnsureOnce } = require('../utils/schemaOnce');

const routers = []; // [{ mount, router }]
const register = (mount, router) => routers.push({ mount, router });

// หา route ของ express ที่จะรับคำขอนี้ (ลำดับเดียวกับ express: ตัวแรกที่ตรง method + path)
const resolve = (method, path) => {
    for (const { mount, router } of routers) {
        if (!path.startsWith(mount + '/')) continue;
        const sub = path.slice(mount.length);
        for (const layer of router.stack) {
            const route = layer.route;
            if (!route || !route._handlesMethod(method)) continue;
            if (!layer.match(sub)) continue;
            return { key: `${method} ${mount}${route.path}`, routePath: route.path, params: { ...layer.params } };
        }
    }
    return null;
};

// ทุกเส้นที่ลงทะเบียน (ใช้ในหน้าตรวจตารางจับคู่)
const allRoutes = () => {
    const out = [];
    for (const { mount, router } of routers) for (const layer of router.stack) {
        const route = layer.route;
        if (!route) continue;
        for (const m of Object.keys(route.methods).filter(m => route.methods[m] && m !== '_all')) {
            const method = m.toUpperCase();
            out.push({ method, module: mount.split('/').pop(), path: route.path, key: `${method} ${mount}${route.path}` });
        }
    }
    return out;
};

// ── schema ─────────────────────────────────────────────────────────────────────
const ensurePermSchema = makeEnsureOnce([['sa_perm_setting', 'mode'], ['sa_perm_denial_log', 'route_key'], ['sa_user_menu', 'can_approve']], async (db) => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS sa_perm_setting (
            id         INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
            mode       VARCHAR(10) NOT NULL DEFAULT 'log',
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_by VARCHAR(100)
        );
        CREATE TABLE IF NOT EXISTS sa_perm_denial_log (
            id         BIGSERIAL PRIMARY KEY,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            user_id    INT,
            username   VARCHAR(100),
            method     VARCHAR(10),
            path       TEXT,
            route_key  TEXT,
            action     VARCHAR(10),
            reason     VARCHAR(20),
            mode       VARCHAR(10),
            screens    TEXT
        );
        CREATE INDEX IF NOT EXISTS sa_perm_denial_log_at ON sa_perm_denial_log (created_at);
        ALTER TABLE sa_user_menu ADD COLUMN IF NOT EXISTS can_view    BOOLEAN DEFAULT TRUE;
        ALTER TABLE sa_user_menu ADD COLUMN IF NOT EXISTS can_create  BOOLEAN DEFAULT FALSE;
        ALTER TABLE sa_user_menu ADD COLUMN IF NOT EXISTS can_edit    BOOLEAN DEFAULT FALSE;
        ALTER TABLE sa_user_menu ADD COLUMN IF NOT EXISTS can_delete  BOOLEAN DEFAULT FALSE;
        ALTER TABLE sa_user_menu ADD COLUMN IF NOT EXISTS can_approve BOOLEAN DEFAULT FALSE;
        ALTER TABLE sa_menu ADD COLUMN IF NOT EXISTS is_system BOOLEAN DEFAULT FALSE;
        ALTER TABLE sa_menu ADD COLUMN IF NOT EXISTS menu_name_en TEXT DEFAULT '';
    `);
});

// ── cache (30 วินาที) — ล้างทั้งฐานข้อมูลเมื่อมีการแก้สิทธิ์/เมนู/ผู้ใช้/โหมด สำเร็จ ─────────────────
const CACHE_MS = 30 * 1000;
const userCache = new Map(); // `${db}|${userId}` → { at, type, perms: Map(target → flags) }
const modeCache = new Map(); // db → { at, mode }
const menuCache = new Map(); // db → { at, names: Map(target → { th, en }) }
const clearDb = (db) => {
    for (const k of userCache.keys()) if (k.startsWith(`${db}|`)) userCache.delete(k);
    modeCache.delete(db); menuCache.delete(db);
};
const fresh = (e) => e && Date.now() - e.at < CACHE_MS;
// เส้นที่เปลี่ยนสิทธิ์ — เขียนสำเร็จแล้วล้าง cache ของฐานข้อมูลนั้น
const PERM_WRITE_RE = /^\/api\/sa\/(sa_user_menu|sa_group_menu|sa_group_user|sa_group|sa_menu|sa_user|perm)(\/|$)/;

const loadUser = async (pool, db, userId) => {
    const k = `${db}|${userId}`;
    const c = userCache.get(k);
    if (fresh(c)) return c;
    const rows = (await pool.query(`
        SELECT u.user_type, m.target_path,
               COALESCE(um.can_view, TRUE) AS can_view, COALESCE(um.can_create, FALSE) AS can_create,
               COALESCE(um.can_edit, FALSE) AS can_edit, COALESCE(um.can_delete, FALSE) AS can_delete,
               COALESCE(um.can_approve, FALSE) AS can_approve
          FROM sa_user u
          LEFT JOIN sa_user_menu um ON um.user_id = u.id
          LEFT JOIN sa_menu m ON m.id = um.menu_id AND m.is_active = TRUE
               AND (u.user_type = 'developer' OR m.is_system IS NOT TRUE)
         WHERE u.id = $1`, [userId])).rows;
    const perms = new Map();
    for (const r of rows) {
        if (!r.target_path) continue;
        const p = perms.get(r.target_path) || { view: false, create: false, edit: false, delete: false, approve: false };
        // เมนูหลายรายการชี้หน้าจอเดียวกัน (เช่น VatReportScreen) — รวมสิทธิ์แบบ OR
        p.view ||= r.can_view; p.create ||= r.can_create; p.edit ||= r.can_edit; p.delete ||= r.can_delete; p.approve ||= r.can_approve;
        perms.set(r.target_path, p);
    }
    const v = { at: Date.now(), type: rows[0]?.user_type || null, perms };
    if (userCache.size > 5000) userCache.clear();
    userCache.set(k, v);
    return v;
};

const getMode = async (pool, db) => {
    const c = modeCache.get(db);
    if (fresh(c)) return c.mode;
    const mode = (await pool.query('SELECT mode FROM sa_perm_setting WHERE id = 1')).rows[0]?.mode === 'enforce' ? 'enforce' : 'log';
    modeCache.set(db, { at: Date.now(), mode });
    return mode;
};

const menuNames = async (pool, db) => {
    const c = menuCache.get(db);
    if (fresh(c)) return c.names;
    const names = new Map();
    for (const r of (await pool.query(`SELECT target_path, menu_name, menu_name_en FROM sa_menu
                                        WHERE is_active AND target_path IS NOT NULL ORDER BY id`)).rows) {
        if (!names.has(r.target_path)) names.set(r.target_path, { th: r.menu_name, en: r.menu_name_en || r.menu_name });
    }
    menuCache.set(db, { at: Date.now(), names });
    return names;
};

// บันทึกการปฏิเสธ — ซ้ำ (ผู้ใช้ + เส้นเดียวกัน) ภายใน 60 วินาทีบันทึกครั้งเดียว ไม่ให้ log ท่วม
const lastLogged = new Map();
const logDenial = (pool, db, d) => {
    const k = `${db}|${d.userId}|${d.key}`;
    const t = lastLogged.get(k);
    if (t && Date.now() - t < 60 * 1000) return;
    if (lastLogged.size > 5000) lastLogged.clear();
    lastLogged.set(k, Date.now());
    pool.query(`INSERT INTO sa_perm_denial_log (user_id, username, method, path, route_key, action, reason, mode, screens)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [d.userId, d.username, d.method, d.path, d.key, d.action, d.reason, d.mode, d.screens.join(',')])
        .catch(e => console.error('permMiddleware log error:', e.message));
};

const ACTION_LABEL = {
    view: ['ดู', 'View'], create: ['เพิ่ม', 'Create'], edit: ['แก้ไข', 'Edit'], delete: ['ลบ', 'Delete'], approve: ['อนุมัติ', 'Approve'],
};

const permMiddleware = async (req, res, next) => {
    if (!req.authUser || !req.path.startsWith('/api/')) return next(); // เส้น PUBLIC / ไม่ใช่ API
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    if (method === 'OPTIONS') return next();
    const path = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
    const r = resolve(method, path);
    if (!r) return next(); // ไม่มี route = express ตอบ 404 เอง
    if (EXEMPT.has(r.key)) return next();
    const sens = SENSITIVE_GET[r.key];
    if (method === 'GET' && !sens) return next();
    if (sens?.self && String(r.params[sens.self]) === String(req.authUser.id)) return next();

    const db = req.header('X-Database-Name');
    const pool = req.dbPool;
    try {
        await ensurePermSchema(pool);
        const u = await loadUser(pool, db, req.authUser.id);
        if (u.type === 'developer') return next();
        const action = actionOf(method, r.routePath);
        const screens = PERM_MAP[r.key] || [];
        if (screens.some(t => u.perms.get(t)?.[action])) return next();

        const mode = await getMode(pool, db);
        const reason = screens.length ? 'NO_PERM' : 'UNMAPPED';
        logDenial(pool, db, { userId: req.authUser.id, username: req.authUser.userName, method, path, key: r.key, action, reason, mode, screens });
        if (mode !== 'enforce') return next();

        // ข้อความ: เมนูที่ผู้ใช้มีแต่ขาดสิทธิ์นี้ก่อน ไม่งั้นเมนูแรกที่ใช้ API นี้
        const names = await menuNames(pool, db);
        const target = screens.find(t => u.perms.has(t)) || screens.find(t => names.has(t));
        const name = target ? names.get(target) : null;
        const [aTh, aEn] = ACTION_LABEL[action] || [action, action];
        const message = name
            ? `ไม่มีสิทธิ์${aTh}ในเมนู "${name.th}" — ติดต่อผู้ดูแลระบบเพื่อขอสิทธิ์`
            : `ไม่มีสิทธิ์ใช้งานคำสั่งนี้ — ติดต่อผู้ดูแลระบบเพื่อขอสิทธิ์`;
        const message_en = name
            ? `No ${aEn} permission on menu "${name.en}" — contact your administrator`
            : 'No permission for this action — contact your administrator';
        return res.status(403).json({ code: 'PERM_DENIED', message, message_en, error: message, action, route: r.key });
    } catch (err) {
        console.error('permMiddleware error:', err.message);
        return res.status(500).json({ code: 'PERM_ERROR', message: 'ตรวจสอบสิทธิ์ไม่สำเร็จ', message_en: 'Permission check failed' });
    } finally {
        // แก้สิทธิ์/เมนู/ผู้ใช้สำเร็จ → ล้าง cache ของฐานข้อมูลนี้
        if (method !== 'GET' && PERM_WRITE_RE.test(path)) {
            res.on('finish', () => { if (res.statusCode < 400) clearDb(db); });
        }
    }
};

module.exports = { permMiddleware, register, resolve, allRoutes, ensurePermSchema, clearDb, getMode, loadUser, _caches: { userCache, modeCache } };
