// controllers/sa/saMasterToolsController.js
// ข้อมูลสรุปสำหรับหน้าจอ SA แบบ B ของ IM (user 2026-11-29, project_sa_master_screens_redesign)
//   GET /sa_user/usage          เข้าใช้ล่าสุด สาขา สิทธิ์ รหัสผ่าน ต่อผู้ใช้ (การ์ดแผงซ้าย)
//   GET /sa_user/:id/summary    กลุ่ม สิทธิ์เมนู/เอกสาร ผู้อนุมัติ พนักงานขาย การเข้าใช้ 10 ครั้งล่าสุด
// + ข้อความบอกเหตุผลเมื่อลบไม่ได้ + คัดลอกสิทธิ์จากผู้ใช้อื่น + ตรวจรหัสผ่านตามนโยบาย
const { httpStatus } = require('../../utils/httpStatus');
const PasswordPolicyService = require('../../services/saPasswordPolicyService');

const has = async (db, table) =>
    (await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${table}`])).rows[0].ok;
const hasCol = async (db, table, col) =>
    (await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`, [table, col])).rows.length > 0;
const countRef = async (db, table, col, id) => {
    if (!(await has(db, table)) || !(await hasCol(db, table, col))) return 0;
    return Number((await db.query(`SELECT COUNT(*) n FROM ${table} WHERE ${col} = $1`, [id])).rows[0].n);
};
const policyOf = async (db) => (await has(db, 'sa_password_policy'))
    ? (await db.query(`SELECT * FROM sa_password_policy ORDER BY id LIMIT 1`)).rows[0] || null : null;

// ─── ผู้ใช้ ──────────────────────────────────────────────────────────────────────
const fetchUserUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const out = new Map();
        const row = (id) => {
            if (!out.has(id)) out.set(id, { id, last_login_at: null, login_30d: 0, branch_count: 0, default_branch_code: null, menu_count: 0, doc_count: 0, group_count: 0, password_changed_at: null });
            return out.get(id);
        };
        for (const u of (await db.query(`SELECT id, password_last_changed_at FROM sa_user`)).rows) row(Number(u.id)).password_changed_at = u.password_last_changed_at;
        if (await has(db, 'sa_user_audit_log')) {
            for (const r of (await db.query(`SELECT user_id id, MAX(login_at) l, COUNT(*) FILTER (WHERE login_at >= NOW() - INTERVAL '30 days') n
                  FROM sa_user_audit_log WHERE user_id IS NOT NULL GROUP BY 1`)).rows) Object.assign(row(Number(r.id)), { last_login_at: r.l, login_30d: Number(r.n) });
        }
        if (await has(db, 'sa_user_branch')) {
            for (const r of (await db.query(`SELECT ub.user_id id, COUNT(*) n, MAX(CASE WHEN ub.is_default THEN b.branch_code END) d
                  FROM sa_user_branch ub LEFT JOIN cd_branch b ON b.id = ub.branch_id GROUP BY 1`)).rows) Object.assign(row(Number(r.id)), { branch_count: Number(r.n), default_branch_code: r.d });
        }
        for (const [t, k] of [['sa_user_menu', 'menu_count'], ['sa_user_document', 'doc_count'], ['sa_group_user', 'group_count']]) {
            if (!(await has(db, t))) continue;
            for (const r of (await db.query(`SELECT user_id id, COUNT(*) n FROM ${t} GROUP BY 1`)).rows) row(Number(r.id))[k] = Number(r.n);
        }
        const p = await policyOf(db);
        res.json({ password_expiry_days: p ? Number(p.password_expiry_days) || 0 : 0, password_notification_days: p ? Number(p.password_notification_days) || 0 : 0, users: [...out.values()] });
    } catch (err) {
        console.error('Error fetching user usage:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const fetchUserSummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const groups = (await has(db, 'sa_group_user'))
            ? (await db.query(`SELECT g.id, g.name FROM sa_group_user gu JOIN sa_group g ON g.id::text = gu.group_id::text WHERE gu.user_id = $1 ORDER BY g.name`, [id])).rows : [];
        const direct = await countRef(db, 'sa_user_menu', 'user_id', id);
        let viaGroup = 0;
        if (await has(db, 'sa_group_menu') && await has(db, 'sa_group_user')) {
            viaGroup = Number((await db.query(`
                SELECT COUNT(DISTINCT gm.menu_id) n FROM sa_group_user gu JOIN sa_group_menu gm ON gm.group_id::text = gu.group_id::text
                 WHERE gu.user_id = $1 AND gm.menu_id NOT IN (SELECT menu_id FROM sa_user_menu WHERE user_id = $1)`, [id])).rows[0].n);
        }
        const docs = (await has(db, 'sa_user_document'))
            ? (await db.query(`SELECT d.sys_module, COUNT(*) n FROM sa_user_document ud JOIN sa_module_document d ON d.id = ud.doc_id
                  WHERE ud.user_id = $1 GROUP BY 1 ORDER BY 1`, [id])).rows.map((r) => ({ sys_module: r.sys_module, count: Number(r.n) })) : [];
        const approvals = (await has(db, 'sa_module_approver'))
            ? (await db.query(`SELECT a.module_code, a.doc_category, a.doc_type, a.approval_level, a.approval_limit, a.payment_limit, a.is_active,
                       m.menu_name, m.menu_name_en
                  FROM sa_module_approver a LEFT JOIN sa_menu m ON m.id = a.menu_id
                 WHERE a.approver_user_id = $1 AND a.menu_id IS NOT NULL ORDER BY m.menu_name, a.approval_level`, [id])).rows
                .map((r) => ({ ...r, approval_limit: r.approval_limit == null ? null : Number(r.approval_limit), payment_limit: r.payment_limit == null ? null : Number(r.payment_limit) })) : [];
        const salesperson = (await hasCol(db, 'cd_salesperson', 'user_id'))
            ? (await db.query(`SELECT salesperson_code, salesperson_name_thai, salesperson_name_eng FROM cd_salesperson WHERE user_id = $1 ORDER BY salesperson_code`, [id])).rows : [];
        const logins = (await has(db, 'sa_user_audit_log'))
            ? (await db.query(`SELECT login_at, logout_at, duration_seconds, db_name, ip_address, hostname, logout_type
                  FROM sa_user_audit_log WHERE user_id = $1 ORDER BY login_at DESC LIMIT 10`, [id])).rows : [];
        const login30 = (await has(db, 'sa_user_audit_log'))
            ? Number((await db.query(`SELECT COUNT(*) n FROM sa_user_audit_log WHERE user_id = $1 AND login_at >= NOW() - INTERVAL '30 days'`, [id])).rows[0].n) : 0;
        const p = await policyOf(db);
        const u = (await db.query(`SELECT password_last_changed_at FROM sa_user WHERE id = $1`, [id])).rows[0];
        res.json({
            groups, menu_direct: direct, menu_via_group: viaGroup, docs, doc_total: docs.reduce((s, d) => s + d.count, 0),
            approvals, salesperson, logins, login_30d: login30,
            password_changed_at: u?.password_last_changed_at || null,
            password_expiry_days: p ? Number(p.password_expiry_days) || 0 : 0,
        });
    } catch (err) {
        console.error('Error fetching user summary:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// ลบผู้ใช้ไม่ได้เมื่อมีเอกสารหรือข้อมูลอ้างอิง
const userDeleteBlock = async (db, id) => {
    const parts = [];
    const gl = await countRef(db, 'gl_entry_header', 'created_by', id) + await countRef(db, 'gl_entry_header', 'posted_by', id);
    if (gl) parts.push(`รายการบัญชี ${gl.toLocaleString('en-US')} รายการ`);
    const sp = await countRef(db, 'cd_salesperson', 'user_id', id);
    if (sp) parts.push(`พนักงานขาย ${sp} รายการ`);
    const ap = await countRef(db, 'sa_module_approver', 'approver_user_id', id);
    if (ap) parts.push(`สิทธิ์อนุมัติ ${ap} รายการ`);
    for (const [t, label] of [['cd_party', 'ข้อมูลคู่ค้า'], ['cd_payment_term', 'เงื่อนไขการชำระ']]) {
        const n = await countRef(db, t, 'created_by', id) + await countRef(db, t, 'updated_by', id);
        if (n) parts.push(`${label} ${n} รายการ`);
    }
    return parts.length ? `ลบไม่ได้ เพราะมี${parts.join(', ')} อ้างถึงผู้ใช้นี้ ให้เปลี่ยนสถานะเป็นหยุดใช้แทน` : null;
};

// ก่อนลบ: ล้างสิทธิ์รายคน/กลุ่ม/สาขา ของผู้ใช้ (ไม่ใช่ข้อมูลธุรกรรม) — เดิม FK ของ sa_user_menu/sa_user_document/sa_group_user ทำให้ลบไม่ได้
const clearUserPermissions = async (client, id) => {
    for (const t of ['sa_user_menu', 'sa_user_document', 'sa_group_user']) {
        if (await has(client, t)) await client.query(`DELETE FROM ${t} WHERE user_id = $1`, [id]);
    }
};

// คัดลอกสาขา สิทธิ์เมนู สิทธิ์ประเภทเอกสาร และกลุ่ม จากผู้ใช้อื่น (สำเนาสิทธิ์เป็นผู้ใช้ใหม่)
const copyUserPermissions = async (client, fromId, toId) => {
    if (await has(client, 'sa_user_branch')) {
        await client.query(`INSERT INTO sa_user_branch (user_id, branch_id, is_default) SELECT $2, branch_id, is_default FROM sa_user_branch WHERE user_id = $1`, [fromId, toId]);
    }
    if (await has(client, 'sa_user_menu')) {
        await client.query(`INSERT INTO sa_user_menu (user_id, menu_id, can_view, can_create, can_edit, can_delete, can_approve, can_print, can_export, created_at, updated_at)
            SELECT $2, menu_id, can_view, can_create, can_edit, can_delete, can_approve, can_print, can_export, NOW(), NOW() FROM sa_user_menu WHERE user_id = $1`, [fromId, toId]);
    }
    if (await has(client, 'sa_user_document')) {
        await client.query(`INSERT INTO sa_user_document (user_id, doc_id, created_at, updated_at) SELECT $2, doc_id, NOW(), NOW() FROM sa_user_document WHERE user_id = $1`, [fromId, toId]);
    }
    if (await has(client, 'sa_group_user')) {
        await client.query(`INSERT INTO sa_group_user (group_id, user_id, created_at, updated_at) SELECT group_id, $2, NOW(), NOW() FROM sa_group_user WHERE user_id = $1`, [fromId, toId]);
    }
};

// รหัสผ่านที่ผู้ดูแลตั้งให้ ต้องผ่านนโยบายความปลอดภัยรหัสผ่าน (เดิมตรวจเฉพาะตอนผู้ใช้เปลี่ยนเอง)
const passwordPolicyError = async (db, password) => {
    if (!password) return null;
    const p = await policyOf(db);
    return p ? PasswordPolicyService.validatePasswordComplexity(password, p) : null;
};

module.exports = {
    has, hasCol, countRef,
    fetchUserUsage, fetchUserSummary, userDeleteBlock, clearUserPermissions, copyUserPermissions, passwordPolicyError,
};

// ─── กลุ่ม ───────────────────────────────────────────────────────────────────────
//   GET /sa_group/usage          จำนวนสมาชิก/สิทธิ์เมนู ต่อกลุ่ม
//   GET /sa_group/:id/summary    สมาชิก (เข้าใช้ล่าสุด) + สิทธิ์เมนูของกลุ่มแยกตามโมดูล (เมนูชั้นแรกใต้ราก)
const fetchGroupUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const out = new Map();
        const row = (id) => { if (!out.has(id)) out.set(id, { id, member_count: 0, menu_count: 0 }); return out.get(id); };
        for (const [t, k] of [['sa_group_user', 'member_count'], ['sa_group_menu', 'menu_count']]) {
            if (!(await has(db, t))) continue;
            for (const r of (await db.query(`SELECT group_id::text id, COUNT(*) n FROM ${t} GROUP BY 1`)).rows) row(String(r.id))[k] = Number(r.n);
        }
        res.json([...out.values()]);
    } catch (err) {
        console.error('Error fetching group usage:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const fetchGroupSummary = async (req, res) => {
    const id = String(req.params.id || '');
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const ids = (await db.query(`
            WITH RECURSIVE t AS (SELECT id FROM sa_group WHERE id::text = $1
                UNION ALL SELECT c.id FROM sa_group c JOIN t ON c.parent_id::text = t.id::text)
            SELECT id::text id FROM t`, [id])).rows.map((r) => r.id);
        const members = (await has(db, 'sa_group_user'))
            ? (await db.query(`
                SELECT u.id, u.user_name, u.first_name, u.last_name, u.user_type, u.status,
                       ${await has(db, 'sa_user_audit_log') ? '(SELECT MAX(login_at) FROM sa_user_audit_log a WHERE a.user_id = u.id)' : 'NULL'} AS last_login_at
                  FROM sa_group_user gu JOIN sa_user u ON u.id = gu.user_id
                 WHERE gu.group_id::text = $1 ORDER BY u.user_name`, [id])).rows : [];
        const allMembers = (await has(db, 'sa_group_user'))
            ? Number((await db.query(`SELECT COUNT(DISTINCT user_id) n FROM sa_group_user WHERE group_id::text = ANY($1::text[])`, [ids])).rows[0].n) : 0;
        // สิทธิ์เมนูของกลุ่มแยกตามโมดูล = เมนูชั้นแรกใต้ราก (เดินขึ้นจากเมนูที่ได้สิทธิ์)
        let menus = [];
        if (await has(db, 'sa_group_menu')) {
            const all = new Map((await db.query(`SELECT id, parent_id, menu_name, menu_name_en, target_path FROM sa_menu`)).rows.map((m) => [Number(m.id), m]));
            const granted = (await db.query(`SELECT menu_id FROM sa_group_menu WHERE group_id::text = $1`, [id])).rows.map((r) => Number(r.menu_id));
            const byTop = new Map();
            for (const mid of granted) {
                const leaf = all.get(mid);
                if (!leaf || !leaf.target_path) continue; // นับเฉพาะเมนูที่เปิดหน้าจอได้
                let cur = leaf; let guard = 0;
                while (cur && cur.parent_id != null && all.get(Number(cur.parent_id))?.parent_id != null && guard++ < 20) cur = all.get(Number(cur.parent_id));
                const key = cur ? Number(cur.id) : 0;
                if (!byTop.has(key)) byTop.set(key, { module_th: cur?.menu_name || '', module_en: cur?.menu_name_en || '', count: 0, th: [], en: [] });
                const x = byTop.get(key);
                x.count += 1;
                if (x.th.length < 4) { x.th.push(leaf.menu_name); x.en.push(leaf.menu_name_en || leaf.menu_name); }
            }
            menus = [...byTop.values()].sort((p, q) => q.count - p.count)
                .map((x) => ({ module_th: x.module_th, module_en: x.module_en, count: x.count, sample_th: x.th.join(' · '), sample_en: x.en.join(' · ') }));
        }
        const menuCount = (await has(db, 'sa_group_menu'))
            ? Number((await db.query(`SELECT COUNT(*) n FROM sa_group_menu WHERE group_id::text = $1`, [id])).rows[0].n) : 0;
        res.json({ sub_count: ids.length - 1, members, member_count: members.length, member_count_all: allMembers, menus, menu_count: menuCount });
    } catch (err) {
        console.error('Error fetching group summary:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const groupDeleteBlock = async (db, id) => {
    const parts = [];
    const subs = Number((await db.query(`SELECT COUNT(*) n FROM sa_group WHERE parent_id::text = $1`, [String(id)])).rows[0].n);
    if (subs) parts.push(`กลุ่มย่อย ${subs} กลุ่ม`);
    if (await has(db, 'sa_group_user')) {
        const n = Number((await db.query(`SELECT COUNT(*) n FROM sa_group_user WHERE group_id::text = $1`, [String(id)])).rows[0].n);
        if (n) parts.push(`สมาชิก ${n} คน`);
    }
    return parts.length ? `ลบไม่ได้ เพราะกลุ่มนี้มี${parts.join(' และ')} ให้ย้ายสมาชิก/ลบกลุ่มย่อยก่อน หรือหยุดใช้แทน` : null;
};

Object.assign(module.exports, { fetchGroupUsage, fetchGroupSummary, groupDeleteBlock });

// ─── องค์กร/บริษัท ────────────────────────────────────────────────────────────────
//   GET /sa_company/summary   สาขา ผู้ใช้ (เข้าใช้ใน 30 วัน) สกุลเงินหลัก
const fetchCompanySummary = async (req, res) => {
    try {
        const db = req.dbPool;
        const br = (await has(db, 'cd_branch'))
            ? (await db.query(`SELECT COUNT(*) n, COUNT(*) FILTER (WHERE is_active) a FROM cd_branch`)).rows[0] : { n: 0, a: 0 };
        const us = (await db.query(`SELECT COUNT(*) n, COUNT(*) FILTER (WHERE status = 'active') a FROM sa_user`)).rows[0];
        const recent = (await has(db, 'sa_user_audit_log'))
            ? Number((await db.query(`SELECT COUNT(DISTINCT user_id) n FROM sa_user_audit_log WHERE login_at >= NOW() - INTERVAL '30 days'`)).rows[0].n) : 0;
        const cur = (await has(db, 'cd_currency'))
            ? (await db.query(`SELECT currency_code FROM cd_currency WHERE base_currency_flag = TRUE LIMIT 1`)).rows[0] : null;
        res.json({
            branch_count: Number(br.n), active_branch_count: Number(br.a),
            user_count: Number(us.n), active_user_count: Number(us.a), login_30d_user_count: recent,
            base_currency: cur?.currency_code || null,
        });
    } catch (err) {
        console.error('Error fetching company summary:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

Object.assign(module.exports, { fetchCompanySummary });

// ─── ประเภทเอกสารและเลขที่ ─────────────────────────────────────────────────────────
//   GET  /sa_module_document/usage              ต่อประเภทเอกสาร: เอกสารปีนี้/ทั้งหมด ผู้ใช้ที่มีสิทธิ์ สาขาที่แยกเลข
//   GET  /sa_module_document/:id/summary        ตัวอย่างเลขถัดไป 3 เลข + เลขซ้ำ, เลขของทุกสาขา, ผู้ใช้ที่มีสิทธิ์, จุดที่อ้างถึง
//   POST /sa_module_document/:id/use_next_free  เลื่อนตัวนับไปเลขว่างถัดไป { branch_id? }
//   GET  /sa_doc_number_branch/overview         ทุกสาขา × ทุกประเภทเอกสารเลขอัตโนมัติ พร้อมเลขถัดไปและสถานะซ้ำ
const docNumber = require('../../utils/docNumber');

// การอ้างถึงจากตั้งค่า (ไม่ใช่เอกสาร) — ใช้บอกเหตุผลตอนลบ
const MODDOC_SETUP_REFS = [
    ['ap_gl_account_setup', 'gl_doc_id', 'ตั้งค่าบัญชี AP'], ['ar_gl_account_setup', 'gl_doc_id', 'ตั้งค่าบัญชี AR'],
    ['ar_year_end_setup', 'fx_reval_gl_doc_id', 'ตั้งค่าสิ้นปี AR'], ['ar_year_end_setup', 'allowance_gl_doc_id', 'ตั้งค่าสิ้นปี AR'],
    ['cm_transaction_gl_setup', 'gl_doc_id', 'ตั้งค่าบัญชี CM'], ['gl_closing_config', 'carry_forward_doc_id', 'ตั้งค่าปิดปี GL'],
    ['gl_closing_config', 'closing_doc_id', 'ตั้งค่าปิดปี GL'], ['im_accounting_setting', 'closing_gl_doc_id', 'ตั้งค่าบัญชี IM'],
    ['im_gl_account_setup', 'target_doc_id', 'ตั้งค่าบัญชี IM'], ['im_gl_account_setup', 'gl_doc_id', 'ตั้งค่าบัญชี IM'],
    ['im_gl_account_setup', 'receipt_target_doc_id', 'ตั้งค่าบัญชี IM'], ['mo_gl_account_setup', 'gl_doc_id', 'ตั้งค่าบัญชี MO'],
    ['ap_transaction', 'gl_doc_id', 'เอกสาร AP (ประเภท GL)'], ['ap_transaction', 'ref_doc_id', 'เอกสาร AP (อ้างอิง)'],
    ['gl_entry_header', 'ref_doc_id', 'รายการ GL (อ้างอิง)'], ['im_price_change_header', 'doc_id', 'ใบปรับราคา IM'],
];

async function moddocDocCounts(db, id = null) {
    const out = new Map();
    for (const t of await docNumber.docTables(db)) {
        const hasDate = await hasCol(db, t, 'doc_date');
        const r = await db.query(`
            SELECT doc_id, COUNT(*) n,
                   ${hasDate ? `COUNT(*) FILTER (WHERE doc_date >= date_trunc('year', CURRENT_DATE))` : '0'} y
              FROM ${t} WHERE doc_id IS NOT NULL ${id == null ? '' : 'AND doc_id = $1'} GROUP BY doc_id`, id == null ? [] : [id]);
        for (const x of r.rows) {
            const k = Number(x.doc_id);
            const o = out.get(k) || { total: 0, year: 0, tables: [] };
            o.total += Number(x.n); o.year += Number(x.y); o.tables.push(t);
            out.set(k, o);
        }
    }
    return out;
}

const fetchModuleDocUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const docs = await moddocDocCounts(db);
        const users = (await has(db, 'sa_user_document'))
            ? new Map((await db.query(`SELECT doc_id, COUNT(DISTINCT user_id) n FROM sa_user_document GROUP BY 1`)).rows.map((r) => [Number(r.doc_id), Number(r.n)])) : new Map();
        const br = (await has(db, 'sa_doc_number_branch'))
            ? new Map((await db.query(`SELECT doc_id, COUNT(*) n FROM sa_doc_number_branch GROUP BY 1`)).rows.map((r) => [Number(r.doc_id), Number(r.n)])) : new Map();
        const ids = new Set([...docs.keys(), ...users.keys(), ...br.keys()]);
        res.json([...ids].map((id) => ({
            id, doc_total: docs.get(id)?.total || 0, doc_year: docs.get(id)?.year || 0,
            user_count: users.get(id) || 0, branch_count: br.get(id) || 0,
        })));
    } catch (err) {
        console.error('Error fetching module document usage:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const fetchModuleDocSummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const date = req.query.date || null;
        const preview = await docNumber.previewDocNo(db, id, { date });
        const docs = (await moddocDocCounts(db, id)).get(id) || { total: 0, year: 0, tables: [] };
        const branches = [];
        if (await has(db, 'cd_branch') && await has(db, 'sa_doc_number_branch')) {
            const rows = (await db.query(`
                SELECT b.id branch_id, b.branch_code, b.branch_name_thai, b.branch_name_eng, b.is_active, n.id cfg_id
                  FROM cd_branch b LEFT JOIN sa_doc_number_branch n ON n.branch_id = b.id AND n.doc_id = $1
                 ORDER BY b.branch_code`, [id])).rows;
            for (const r of rows) {
                const pv = r.cfg_id ? await docNumber.previewDocNo(db, id, { date, branchId: r.branch_id, count: 1 }) : null;
                branches.push({
                    branch_id: r.branch_id, branch_code: r.branch_code, branch_name_thai: r.branch_name_thai, branch_name_eng: r.branch_name_eng,
                    is_active: r.is_active, separate: !!r.cfg_id,
                    format: pv?.format || null, next_running_number: pv?.next_running_number ?? null,
                    next_doc_no: pv ? pv.samples[0]?.doc_no : null, collision: pv ? pv.collision : false, next_free: pv?.next_free ?? null,
                });
            }
        }
        const users = (await has(db, 'sa_user_document'))
            ? (await db.query(`SELECT u.id, u.user_name, u.first_name, u.last_name, u.status FROM sa_user_document d JOIN sa_user u ON u.id = d.user_id
                                 WHERE d.doc_id = $1 GROUP BY u.id ORDER BY u.user_name`, [id])).rows : [];
        const refs = [];
        for (const [t, c, label] of MODDOC_SETUP_REFS) {
            if (!(await hasCol(db, t, c))) continue;
            const n = Number((await db.query(`SELECT COUNT(*) n FROM ${t} WHERE ${c} = $1`, [id])).rows[0].n);
            if (n) refs.push({ label, count: n });
        }
        const children = Number((await db.query(`SELECT COUNT(*) n FROM sa_module_document WHERE parent_id = $1`, [id])).rows[0].n);
        res.json({ preview, doc_total: docs.total, doc_year: docs.year, branches, users, refs, children });
    } catch (err) {
        console.error('Error fetching module document summary:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const moduleDocUseNextFree = async (req, res) => {
    const id = Number(req.params.id);
    const branchId = req.body?.branch_id ? Number(req.body.branch_id) : null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const free = await docNumber.useNextFree(client, id, branchId);
        await client.query('COMMIT');
        res.json({ next_running_number: free });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error moving to next free number:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

const docNumberBranchOverview = async (req, res) => {
    try {
        const db = req.dbPool;
        const date = req.query.date || null;
        const docs = (await db.query(`SELECT id, doc_code, doc_name_thai, doc_name_eng, sys_module, sys_doc_type FROM sa_module_document
                                       WHERE is_doc_type AND is_active AND is_auto_numbering ORDER BY sys_module, doc_code`)).rows;
        const branches = (await has(db, 'cd_branch'))
            ? (await db.query(`SELECT id, branch_code, branch_name_thai, branch_name_eng, is_active FROM cd_branch ORDER BY branch_code`)).rows : [];
        const cfg = (await has(db, 'sa_doc_number_branch')) ? (await db.query(`SELECT doc_id, branch_id FROM sa_doc_number_branch`)).rows : [];
        const sep = new Set(cfg.map((r) => `${r.doc_id}:${r.branch_id}`));
        const company = new Map();
        for (const d of docs) company.set(d.id, await docNumber.previewDocNo(db, d.id, { date, count: 1 }));
        const rows = [];
        for (const b of branches) {
            for (const d of docs) {
                const separate = sep.has(`${d.id}:${b.id}`);
                const pv = separate ? await docNumber.previewDocNo(db, d.id, { date, branchId: b.id, count: 1 }) : company.get(d.id);
                rows.push({
                    branch_id: b.id, doc_id: d.id, separate,
                    format: pv?.format || null, next_running_number: pv?.next_running_number ?? null,
                    next_doc_no: pv?.samples?.[0]?.doc_no || null, collision: !!pv?.collision, next_free: pv?.next_free ?? null,
                });
            }
        }
        res.json({ docs, branches, rows });
    } catch (err) {
        console.error('Error fetching doc number overview:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

/** เหตุผลที่ลบประเภทเอกสารไม่ได้ (null = ลบได้) */
const moduleDocDeleteBlock = async (db, id) => {
    const parts = [];
    const kids = Number((await db.query(`SELECT COUNT(*) n FROM sa_module_document WHERE parent_id = $1`, [id])).rows[0].n);
    if (kids) parts.push(`รายการย่อย ${kids} รายการ`);
    const d = (await moddocDocCounts(db, id)).get(Number(id));
    if (d?.total) parts.push(`เอกสาร ${d.total} ใบ`);
    const seen = new Set();
    for (const [t, c, label] of MODDOC_SETUP_REFS) {
        if (!(await hasCol(db, t, c))) continue;
        const n = Number((await db.query(`SELECT COUNT(*) n FROM ${t} WHERE ${c} = $1`, [id])).rows[0].n);
        if (n && !seen.has(label)) { seen.add(label); parts.push(label); }
    }
    return parts.length ? `ลบไม่ได้ เพราะมี${parts.join(', ')} อ้างถึงประเภทเอกสารนี้ ให้เปลี่ยนเป็นไม่ใช้งานแทน` : null;
};

/** เปลี่ยน sys_module/sys_doc_type ได้เฉพาะเมื่อยังไม่มีเอกสาร (decision 12) */
const moduleDocSysTypeLock = async (db, id, body) => {
    const cur = (await db.query(`SELECT sys_module, sys_doc_type FROM sa_module_document WHERE id = $1`, [id])).rows[0];
    if (!cur) return null;
    const changed = (body.sys_module != null && String(body.sys_module) !== String(cur.sys_module ?? ''))
        || (body.sys_doc_type != null && String(body.sys_doc_type) !== String(cur.sys_doc_type ?? ''));
    if (!changed) return null;
    const d = (await moddocDocCounts(db, id)).get(Number(id));
    return d?.total ? `เปลี่ยนโมดูล/ประเภทเอกสารของระบบไม่ได้ เพราะมีเอกสาร ${d.total} ใบใช้ประเภทเอกสารนี้แล้ว` : null;
};

Object.assign(module.exports, {
    fetchModuleDocUsage, fetchModuleDocSummary, moduleDocUseNextFree, docNumberBranchOverview, moduleDocDeleteBlock, moduleDocSysTypeLock,
});


// ─── เริ่มเลขที่เอกสารใหม่ (user 2026-11-29) ───────────────────────────────────────
//   GET  /sa_doc_number_branch/reset_list     ตัวนับทั้งหมด: บริษัท (ต่อประเภท) + สาขาที่แยกเลข
//   POST /sa_doc_number_branch/reset_preview  { items:[{doc_id, branch_id}], start } → เลขแรกที่จะออกจริง (ข้ามเลขที่ใช้แล้ว)
//   POST /sa_doc_number_branch/reset_many     { items, new_value } เริ่มหลายตัวนับพร้อมกัน (ผู้ดูแลระบบ/ผู้พัฒนาระบบ)
const docResetList = async (req, res) => {
    try {
        const db = req.dbPool;
        const docs = (await db.query(`SELECT id, doc_code, doc_name_thai, doc_name_eng, sys_module, sys_doc_type, next_running_number
                                       FROM sa_module_document WHERE is_doc_type AND is_active AND is_auto_numbering ORDER BY sys_module, doc_code`)).rows;
        const out = docs.map((d) => ({ doc_id: d.id, doc_code: d.doc_code, doc_name_thai: d.doc_name_thai, doc_name_eng: d.doc_name_eng,
            sys_module: d.sys_module, branch_id: null, branch_code: null, current: Number(d.next_running_number) || 1 }));
        if (await has(db, 'sa_doc_number_branch') && await has(db, 'cd_branch')) {
            const byId = new Map(docs.map((d) => [d.id, d]));
            for (const r of (await db.query(`SELECT nb.doc_id, nb.branch_id, nb.next_running_number, b.branch_code
                                              FROM sa_doc_number_branch nb JOIN cd_branch b ON b.id = nb.branch_id ORDER BY b.branch_code`)).rows) {
                const d = byId.get(r.doc_id);
                if (!d) continue;
                out.push({ doc_id: d.id, doc_code: d.doc_code, doc_name_thai: d.doc_name_thai, doc_name_eng: d.doc_name_eng,
                    sys_module: d.sys_module, branch_id: r.branch_id, branch_code: r.branch_code, current: Number(r.next_running_number) || 1 });
            }
        }
        res.json(out);
    } catch (err) {
        console.error('Error fetching doc number reset list:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const docResetPreview = async (req, res) => {
    try {
        const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 200) : [];
        const start = Math.max(1, Number(req.body.start) || 1);
        const out = [];
        for (const it of items) {
            const p = await docNumber.previewFrom(req.dbPool, Number(it.doc_id), { branchId: it.branch_id || null, start });
            out.push({ doc_id: Number(it.doc_id), branch_id: it.branch_id || null, ...(p || {}) });
        }
        res.json(out);
    } catch (err) {
        console.error('Error previewing doc number reset:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const docResetMany = async (req, res) => {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    const value = Math.max(1, parseInt(req.body.new_value, 10) || 1);
    if (!items.length) return res.status(400).json({ message: 'ไม่ได้เลือกตัวนับ' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        let n = 0;
        for (const it of items) {
            const r = it.branch_id
                ? await client.query(`UPDATE sa_doc_number_branch SET next_running_number = $1 WHERE branch_id = $2 AND doc_id = $3`, [value, it.branch_id, it.doc_id])
                : await client.query(`UPDATE sa_module_document SET next_running_number = $1 WHERE id = $2`, [value, it.doc_id]);
            n += r.rowCount;
        }
        await client.query('COMMIT');
        res.json({ updated: n, new_value: value });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Error resetting doc numbers:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    } finally {
        client.release();
    }
};

Object.assign(module.exports, { docResetList, docResetPreview, docResetMany });
