// controllers/sa/saPermController.js — หน้าตรวจตารางจับคู่สิทธิ์ API (developer เท่านั้น)
// user 2026-12-04 (project_system_review_2026_12 ข้อ 3 / คำตอบข้อ 6)
//   GET /perm/overview   โหมด + สรุปต่อโมดูล + ทุกเส้นที่ตรวจ (เขียนข้อมูล + GET อ่อนไหว) พร้อมหน้าจอที่จับคู่
//   GET /perm/denials    การปฏิเสธล่าสุด (?days=7&limit=300&reason=NO_PERM|UNMAPPED)
//   PUT /perm/setting    { mode: 'log' | 'enforce' }
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const PERM_MAP = require('../../config/permMap.json');
const { EXEMPT, SENSITIVE_GET, actionOf, UNUSED } = require('../../config/permRules');
const { allRoutes, ensurePermSchema, getMode, clearDb } = require('../../middlewares/permMiddleware');

const statusOf = (key) => (EXEMPT.has(key) ? 'exempt' : PERM_MAP[key] ? 'mapped' : UNUSED.has(key) ? 'unused' : 'unmapped');

const getOverview = async (req, res) => {
    try {
        const db = req.header('X-Database-Name');
        await ensurePermSchema(req.dbPool);
        const mode = await getMode(req.dbPool, db);
        const menus = new Map((await req.dbPool.query(
            `SELECT DISTINCT ON (target_path) target_path, menu_name, menu_name_en FROM sa_menu
              WHERE is_active AND target_path IS NOT NULL ORDER BY target_path, id`)).rows
            .map(r => [r.target_path, { th: r.menu_name, en: r.menu_name_en || r.menu_name }]));
        const routes = allRoutes()
            .filter(r => r.method !== 'GET' || SENSITIVE_GET[r.key])
            .map(r => ({
                ...r,
                action: actionOf(r.method, r.path),
                status: statusOf(r.key),
                sensitive: r.method === 'GET',
                screens: (PERM_MAP[r.key] || []).map(t => ({ target: t, name: menus.get(t)?.th || null, name_en: menus.get(t)?.en || null })),
            }));
        const den = (await req.dbPool.query(`
            SELECT split_part(route_key, '/', 3) AS module, COUNT(*)::int AS n
              FROM sa_perm_denial_log WHERE created_at > NOW() - INTERVAL '7 days' GROUP BY 1`)).rows;
        const denBy = new Map(den.map(d => [d.module, d.n]));
        const modules = [...new Set(routes.map(r => r.module))].map(m => {
            const w = routes.filter(r => r.module === m && !r.sensitive);
            const c = (s) => w.filter(r => r.status === s).length;
            return { module: m, writes: w.length, mapped: c('mapped'), exempt: c('exempt'), unused: c('unused'), unmapped: c('unmapped'),
                     sensitive: routes.filter(r => r.module === m && r.sensitive).length, denials7: denBy.get(m) || 0 };
        });
        res.json({ mode, modules, routes });
    } catch (err) {
        console.error('perm overview error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const getDenials = async (req, res) => {
    try {
        await ensurePermSchema(req.dbPool);
        const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 365);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 300, 1), 2000);
        const reason = ['NO_PERM', 'UNMAPPED'].includes(req.query.reason) ? req.query.reason : null;
        const rows = (await req.dbPool.query(`
            SELECT id, created_at, user_id, username, method, path, route_key, action, reason, mode, screens
              FROM sa_perm_denial_log
             WHERE created_at > NOW() - ($1 || ' days')::interval AND ($2::text IS NULL OR reason = $2)
             ORDER BY created_at DESC LIMIT $3`, [String(days), reason, limit])).rows;
        res.json(rows);
    } catch (err) {
        console.error('perm denials error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const updateSetting = async (req, res) => {
    const mode = req.body?.mode;
    if (!['log', 'enforce'].includes(mode)) return res.status(400).json({ message: 'mode ต้องเป็น log หรือ enforce' });
    try {
        await ensurePermSchema(req.dbPool);
        await req.dbPool.query(`
            INSERT INTO sa_perm_setting (id, mode, updated_at, updated_by) VALUES (1, $1, NOW(), $2)
            ON CONFLICT (id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
            [mode, req.authUser?.userName || null]);
        clearDb(req.header('X-Database-Name'));
        res.json({ mode });
    } catch (err) {
        console.error('perm setting error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { getOverview, getDenials, updateSetting };
