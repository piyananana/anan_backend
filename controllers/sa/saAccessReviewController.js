// controllers/sa/saAccessReviewController.js — รายงานทบทวนสิทธิ์ผู้ใช้สำหรับผู้ตรวจสอบระบบ
// user 2026-12-06 (project_user_access_review_report, mock https://claude.ai/artifact/PrAvvdChZNPEcKD2f82Hor)
//   GET    /access_review            ข้อมูลทั้งหมดของรายงาน (ผู้ใช้ สิทธิ์ เอกสาร สาขา กลุ่ม สายอนุมัติ กฎ SoD นโยบายรหัสผ่าน)
//   GET    /access_review/changes    ประวัติการเปลี่ยนแปลงสิทธิ์ (?from=YYYY-MM-DD&to=YYYY-MM-DD)
//   POST   /access_review/sod_rule   เพิ่มกฎแบ่งแยกหน้าที่ · PUT /:id แก้ไข (รวมการควบคุมชดเชย) · DELETE /:id ลบ
// ระดับที่เห็น (user สั่ง ข้อ 5): developer = developer+administrator+user, administrator = administrator+user, อื่น = user
// คำนวณข้อสังเกต (ไม่เข้าใช้ รหัสผ่านเกินอายุ ขัด SoD สิทธิ์นอกกลุ่ม) ที่หน้าจอ — backend ส่งข้อมูลดิบที่กรองระดับแล้ว
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensurePermAudit } = require('../../utils/permAudit');

const VISIBLE = {
    developer: ['developer', 'administrator', 'user'],
    administrator: ['administrator', 'user'],
};
const viewerTypes = async (db, userId) => {
    const t = (await db.query('SELECT user_type FROM sa_user WHERE id = $1', [userId])).rows[0]?.user_type || 'user';
    return { type: t, types: VISIBLE[t] || ['user'] };
};
const ACTIONS = ['create', 'edit', 'delete', 'approve'];
const cleanActions = (s) => String(s || '').split(',').map((x) => x.trim()).filter((x) => ACTIONS.includes(x)).join(',');

const getAccessReview = async (req, res) => {
    try {
        const db = req.dbPool;
        await ensurePermAudit(db);
        const v = await viewerTypes(db, req.authUser.id);
        const users = (await db.query(`
            SELECT u.id, u.user_name, u.first_name, u.last_name, u.email, u.user_type, u.status,
                   u.created_at, u.password_last_changed_at,
                   (SELECT MAX(a.login_at) FROM sa_user_audit_log a WHERE a.user_id = u.id) AS last_login,
                   (SELECT COUNT(*)::int FROM sa_user_audit_log a WHERE a.user_id = u.id) AS login_count
              FROM sa_user u
             WHERE u.user_type = ANY($1)
             ORDER BY u.user_name`, [v.types])).rows;
        const ids = users.map((u) => u.id);
        // เมนูที่มีผล: active, ไม่ใช่ folder, เมนูระบบนับเฉพาะผู้พัฒนา (ตรงกับที่ผู้ใช้เห็นจริง)
        const rights = (await db.query(`
            SELECT um.user_id, um.menu_id,
                   COALESCE(um.can_view, TRUE) v, COALESCE(um.can_create, FALSE) c, COALESCE(um.can_edit, FALSE) e,
                   COALESCE(um.can_delete, FALSE) d, COALESCE(um.can_approve, FALSE) a,
                   COALESCE(um.can_print, FALSE) p, COALESCE(um.can_export, FALSE) x
              FROM sa_user_menu um
              JOIN sa_user u ON u.id = um.user_id
              JOIN sa_menu m ON m.id = um.menu_id AND m.is_active AND m.menu_type <> 'folder'
             WHERE um.user_id = ANY($1) AND (u.user_type = 'developer' OR m.is_system IS NOT TRUE)`, [ids])).rows;
        const menus = (await db.query(`
            WITH RECURSIVE t AS (
                SELECT id, parent_id, menu_name, COALESCE(NULLIF(menu_name_en, ''), menu_name) name_en,
                       ARRAY[]::text[] path, ARRAY[]::text[] path_en, 0 depth
                  FROM sa_menu WHERE parent_id IS NULL
                UNION ALL
                SELECT m.id, m.parent_id, m.menu_name, COALESCE(NULLIF(m.menu_name_en, ''), m.menu_name),
                       t.path || t.menu_name, t.path_en || t.name_en, t.depth + 1
                  FROM sa_menu m JOIN t ON m.parent_id = t.id
            )
            SELECT t.id, t.menu_name AS name, t.name_en, t.path[2] AS cat, t.path_en[2] AS cat_en,
                   t.path[3] AS sub, t.path_en[3] AS sub_en, m.target_path, m.is_system,
                   COALESCE(m.requires_approval, FALSE) requires_approval, m.sort_order
              FROM t JOIN sa_menu m ON m.id = t.id
             WHERE m.is_active AND m.menu_type <> 'folder' AND m.target_path IS NOT NULL`)).rows;
        const docs = (await db.query(`
            SELECT ud.user_id, d.id doc_id
              FROM sa_user_document ud JOIN sa_module_document d ON d.id = ud.doc_id
             WHERE ud.user_id = ANY($1) AND COALESCE(d.sys_doc_type, '') <> ''`, [ids])).rows;
        const docTypes = (await db.query(`
            SELECT id, doc_code, doc_name_thai AS name, COALESCE(NULLIF(doc_name_eng, ''), doc_name_thai) name_en, sys_module, sys_doc_type
              FROM sa_module_document WHERE COALESCE(sys_doc_type, '') <> '' ORDER BY sys_module, sys_doc_type, doc_code`)).rows;
        const branches = (await db.query(`
            SELECT ub.user_id, b.branch_code, ub.is_default
              FROM sa_user_branch ub JOIN cd_branch b ON b.id = ub.branch_id
             WHERE ub.user_id = ANY($1) ORDER BY b.branch_code`, [ids]).catch(() => ({ rows: [] }))).rows;
        const groups = (await db.query(`SELECT id::text, name, description, is_active, COALESCE(can_close_period, FALSE) can_close_period FROM sa_group ORDER BY name`)).rows;
        const groupUsers = (await db.query(`SELECT group_id::text, user_id FROM sa_group_user WHERE user_id = ANY($1)`, [ids])).rows;
        const groupMenus = (await db.query(`
            SELECT gm.group_id::text, gm.menu_id,
                   COALESCE(gm.can_view, TRUE) v, COALESCE(gm.can_create, FALSE) c, COALESCE(gm.can_edit, FALSE) e,
                   COALESCE(gm.can_delete, FALSE) d, COALESCE(gm.can_approve, FALSE) a,
                   COALESCE(gm.can_print, FALSE) p, COALESCE(gm.can_export, FALSE) x
              FROM sa_group_menu gm JOIN sa_menu m ON m.id = gm.menu_id AND m.is_active AND m.menu_type <> 'folder'`)).rows;
        // สายอนุมัติ: ซ่อนแถวของผู้ใช้ระดับที่มองไม่เห็น — ผู้อนุมัติที่ไม่มีในระบบแล้วแสดงเสมอ (เป็นข้อสังเกต)
        const approvers = (await db.query(`
            SELECT a.id, a.module_code, a.doc_category, a.doc_type, a.approval_level, a.approver_user_id,
                   a.approval_limit, a.payment_limit, a.menu_id, a.is_active,
                   m.menu_name, COALESCE(NULLIF(m.menu_name_en, ''), m.menu_name) menu_name_en,
                   u.user_name, u.user_type, (u.id IS NOT NULL) AS user_exists
              FROM sa_module_approver a
              LEFT JOIN sa_menu m ON m.id = a.menu_id
              LEFT JOIN sa_user u ON u.id = a.approver_user_id
             WHERE a.is_active IS NOT FALSE AND (u.id IS NULL OR u.user_type = ANY($1))
             ORDER BY m.menu_name NULLS LAST, a.module_code, a.approval_level`, [v.types]).catch(() => ({ rows: [] }))).rows;
        const sodRules = (await db.query(`SELECT * FROM sa_sod_rule ORDER BY sort_order, code`)).rows;
        const policy = (await db.query(`SELECT * FROM sa_password_policy ORDER BY id LIMIT 1`).catch(() => ({ rows: [] }))).rows[0] || null;
        const logSince = (await db.query(`SELECT MIN(changed_at) since FROM sa_perm_change_log`)).rows[0].since;
        res.json({
            viewer_type: v.type, visible_types: v.types, generated_at: new Date().toISOString(), log_since: logSince,
            users, rights, menus, docs, doc_types: docTypes, branches, groups, group_users: groupUsers, group_menus: groupMenus,
            approvers, sod_rules: sodRules, policy,
        });
    } catch (err) {
        console.error('access review error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// ประวัติการเปลี่ยนแปลง — แถวที่กระทบผู้ใช้ระดับที่มองไม่เห็นถูกซ่อน ผู้เปลี่ยนระดับที่มองไม่เห็นแสดงเป็น hidden
const getChanges = async (req, res) => {
    try {
        const db = req.dbPool;
        await ensurePermAudit(db);
        const v = await viewerTypes(db, req.authUser.id);
        const { from, to } = req.query;
        const re = /^\d{4}-\d{2}-\d{2}$/;
        if (!re.test(from || '') || !re.test(to || '')) return res.status(400).json({ message: 'from/to (YYYY-MM-DD) required' });
        const rows = (await db.query(`
            SELECT l.id, l.changed_at, l.table_name, l.action, l.row_key, l.user_id, l.group_id, l.old_data, l.new_data,
                   l.db_user, l.changed_by,
                   CASE WHEN cb.user_type = ANY($3) OR l.changed_by IS NULL THEN COALESCE(cb.user_name, l.changed_by_name) END AS changed_by_name,
                   (l.changed_by IS NOT NULL AND cb.user_type IS NOT NULL AND NOT (cb.user_type = ANY($3))) AS changed_by_hidden,
                   su.user_name AS subject_user, su.first_name AS subject_first, g.name AS subject_group
              FROM sa_perm_change_log l
              LEFT JOIN sa_user cb ON cb.id = l.changed_by
              LEFT JOIN sa_user su ON su.id = l.user_id
              LEFT JOIN sa_group g ON g.id::text = l.group_id
             WHERE l.changed_at >= $1::date AND l.changed_at < ($2::date + 1)
               AND (l.user_id IS NULL OR su.id IS NULL OR su.user_type = ANY($3))
             ORDER BY l.changed_at, l.id
             LIMIT 20000`, [from, to, v.types])).rows;
        res.json({ rows, log_since: (await db.query(`SELECT MIN(changed_at) since FROM sa_perm_change_log`)).rows[0].since });
    } catch (err) {
        console.error('access review changes error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const ruleBody = (b) => ({
    code: String(b.code || '').trim().slice(0, 20),
    name_th: String(b.name_th || '').trim(),
    name_en: String(b.name_en || '').trim() || null,
    a_target: String(b.a_target || '').trim(),
    a_actions: cleanActions(b.a_actions),
    b_target: String(b.b_target || '').trim(),
    b_actions: cleanActions(b.b_actions),
    control_note: String(b.control_note || '').trim() || null,
    is_active: b.is_active !== false,
    sort_order: Number.isFinite(+b.sort_order) ? Math.trunc(+b.sort_order) : 0,
});
const ruleError = (r) => {
    if (!r.code || !r.name_th) return 'กรุณาระบุรหัสและชื่อกฎ';
    if (!r.a_target || !r.b_target || !r.a_actions || !r.b_actions) return 'กรุณาเลือกหน้าจอและสิทธิ์ของทั้งสองงาน';
    if (r.a_target === r.b_target && r.a_actions === r.b_actions) return 'งานทั้งสองฝั่งต้องไม่เหมือนกัน';
    return null;
};

const createSodRule = async (req, res) => {
    try {
        await ensurePermAudit(req.dbPool);
        const r = ruleBody(req.body);
        const err = ruleError(r);
        if (err) return res.status(400).json({ message: err });
        const row = (await req.dbPool.query(`
            INSERT INTO sa_sod_rule (code, name_th, name_en, a_target, a_actions, b_target, b_actions, control_note, is_active, sort_order, updated_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
            [r.code, r.name_th, r.name_en, r.a_target, r.a_actions, r.b_target, r.b_actions, r.control_note, r.is_active, r.sort_order, req.authUser.id])).rows[0];
        res.status(201).json(row);
    } catch (err) {
        if (err.code === '23505') return res.status(400).json({ message: 'รหัสกฎนี้มีอยู่แล้ว' });
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const updateSodRule = async (req, res) => {
    try {
        await ensurePermAudit(req.dbPool);
        const r = ruleBody(req.body);
        const err = ruleError(r);
        if (err) return res.status(400).json({ message: err });
        const row = (await req.dbPool.query(`
            UPDATE sa_sod_rule SET code=$2, name_th=$3, name_en=$4, a_target=$5, a_actions=$6, b_target=$7, b_actions=$8,
                   control_note=$9, is_active=$10, sort_order=$11, updated_by=$12, updated_at=now()
             WHERE id=$1 RETURNING *`,
            [req.params.id, r.code, r.name_th, r.name_en, r.a_target, r.a_actions, r.b_target, r.b_actions, r.control_note, r.is_active, r.sort_order, req.authUser.id])).rows[0];
        if (!row) return res.status(404).json({ message: 'ไม่พบกฎนี้' });
        res.json(row);
    } catch (err) {
        if (err.code === '23505') return res.status(400).json({ message: 'รหัสกฎนี้มีอยู่แล้ว' });
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const deleteSodRule = async (req, res) => {
    try {
        const r = await req.dbPool.query('DELETE FROM sa_sod_rule WHERE id = $1', [req.params.id]);
        if (!r.rowCount) return res.status(404).json({ message: 'ไม่พบกฎนี้' });
        res.json({ ok: true });
    } catch (err) {
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { getAccessReview, getChanges, createSodRule, updateSodRule, deleteSodRule, viewerTypes };
