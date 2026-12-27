const { httpStatus } = require('../../utils/httpStatus');
// controllers/sa/saPermToolsController.js
// หน้าสิทธิ์ของ SA แบบ B (user 2026-11-29, project_sa_remaining_screens_mock)
//   GET  /sa_user_menu/overview              ตัวเลขสิทธิ์เมนูต่อผู้ใช้ + เมนูกลุ่มที่ยังไม่ได้รับ
//   POST /sa_user_menu/:userId/pull_groups   รับสิทธิ์จากทุกกลุ่มของผู้ใช้ (รวมกับสิทธิ์เดิม)
//   GET  /sa_group_menu/overview             ตัวเลขสิทธิ์ต่อกลุ่ม + สมาชิกที่ยังไม่ได้รับ
//   POST /sa_group_menu/:groupId/push_members ส่งสิทธิ์กลุ่มให้สมาชิกทุกคน (รวมกับสิทธิ์เดิม)
// สิทธิ์ที่มีผลจริงมาจาก sa_user_menu เท่านั้น — กลุ่มเป็นแม่แบบ จึงต้องส่ง/รับสิทธิ์เอง
// "รวม" = มีอย่างใดอย่างหนึ่งก็ได้ (OR) ไม่ลดสิทธิ์รายคนที่ตั้งไว้แล้ว

const FLAGS = ['can_view', 'can_create', 'can_edit', 'can_delete', 'can_approve', 'can_print', 'can_export'];

const ensurePermCols = async (db) => {
    for (const t of ['sa_user_menu', 'sa_group_menu']) {
        await db.query(FLAGS.map((f) => `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ${f} BOOLEAN DEFAULT ${f === 'can_view' ? 'TRUE' : 'FALSE'};`).join('\n'));
    }
    await db.query('ALTER TABLE sa_menu ADD COLUMN IF NOT EXISTS requires_approval BOOLEAN DEFAULT FALSE');
};

// เมนูของกลุ่ม (รวมทุกกลุ่มของผู้ใช้) ที่ผู้ใช้ยังไม่ได้รับ: ไม่มีแถว หรือกลุ่มมีสิทธิ์ที่ผู้ใช้ไม่มี — นับเฉพาะเมนูที่ไม่ใช่ folder
// groupId = จำกัดเฉพาะกลุ่มนั้น
const missingSql = (groupFilter) => `
    WITH g AS (
        SELECT gu.user_id, gm.menu_id,
               bool_or(COALESCE(gm.can_create, false)) c, bool_or(COALESCE(gm.can_edit, false)) e,
               bool_or(COALESCE(gm.can_delete, false)) d,
               bool_or(COALESCE(gm.can_approve, false) AND COALESCE(m.requires_approval, false)) a,
               bool_or(COALESCE(gm.can_print, false)) p, bool_or(COALESCE(gm.can_export, false)) x
          FROM sa_group_user gu
          JOIN sa_group_menu gm ON gm.group_id = gu.group_id
          JOIN sa_menu m ON m.id = gm.menu_id AND m.is_active = TRUE AND m.menu_type <> 'folder'
         ${groupFilter}
         GROUP BY 1, 2)
    SELECT g.user_id, COUNT(*)::int n
      FROM g LEFT JOIN sa_user_menu um ON um.user_id = g.user_id AND um.menu_id = g.menu_id
     WHERE um.menu_id IS NULL
        OR (g.c AND NOT COALESCE(um.can_create, false)) OR (g.e AND NOT COALESCE(um.can_edit, false))
        OR (g.d AND NOT COALESCE(um.can_delete, false)) OR (g.a AND NOT COALESCE(um.can_approve, false))
        OR (g.p AND NOT COALESCE(um.can_print, false)) OR (g.x AND NOT COALESCE(um.can_export, false))
     GROUP BY 1`;

// รวมสิทธิ์ของกลุ่ม (groupIds ว่าง = ทุกกลุ่มของผู้ใช้) เข้ากับสิทธิ์รายคน — ใช้ตอนเพิ่มสมาชิก / ส่งสิทธิ์ / รับสิทธิ์
const mergeGroupsIntoUser = async (client, userId, groupIds = null) => {
    await ensurePermCols(client);
    const params = [userId];
    let where = `gm.group_id IN (SELECT group_id FROM sa_group_user WHERE user_id = $1)`;
    if (groupIds && groupIds.length) {
        params.push(groupIds);
        where = `gm.group_id = ANY($2::uuid[])`;
    }
    await client.query(`
        INSERT INTO sa_user_menu (user_id, menu_id, ${FLAGS.join(', ')})
        SELECT $1, gm.menu_id, ${FLAGS.map((f) => `bool_or(COALESCE(gm.${f}, ${f === 'can_view'}))`).join(', ')}
          FROM sa_group_menu gm JOIN sa_menu m ON m.id = gm.menu_id AND m.is_active = TRUE
         WHERE ${where}
         GROUP BY gm.menu_id
        ON CONFLICT (user_id, menu_id) DO UPDATE SET
            ${FLAGS.map((f) => `${f} = COALESCE(sa_user_menu.${f}, false) OR COALESCE(EXCLUDED.${f}, false)`).join(',\n            ')}`, params);
    // สิทธิ์ "อนุมัติ" ให้ได้เฉพาะเมนูที่มีขั้นตอนอนุมัติ (เหมือน updateUserMenu)
    await client.query(`UPDATE sa_user_menu um SET can_approve = false FROM sa_menu m
                         WHERE um.user_id = $1 AND m.id = um.menu_id AND um.can_approve AND NOT COALESCE(m.requires_approval, false)`, [userId]);
};

const userMenuOverview = async (req, res) => {
    try {
        const db = req.dbPool;
        await ensurePermCols(db);
        const out = new Map();
        const row = (id) => {
            if (!out.has(id)) out.set(id, { id, menus: 0, can_create: 0, can_edit: 0, can_delete: 0, can_approve: 0, approver_queues: 0, group_missing: 0, groups: [] });
            return out.get(id);
        };
        for (const r of (await db.query(`
            SELECT um.user_id, COUNT(*)::int n,
                   COUNT(*) FILTER (WHERE um.can_create)::int c, COUNT(*) FILTER (WHERE um.can_edit)::int e,
                   COUNT(*) FILTER (WHERE um.can_delete)::int d, COUNT(*) FILTER (WHERE um.can_approve)::int a
              FROM sa_user_menu um JOIN sa_menu m ON m.id = um.menu_id AND m.is_active = TRUE AND m.menu_type <> 'folder'
             GROUP BY 1`)).rows) {
            Object.assign(row(Number(r.user_id)), { menus: r.n, can_create: r.c, can_edit: r.e, can_delete: r.d, can_approve: r.a });
        }
        for (const r of (await db.query(missingSql(''))).rows) row(Number(r.user_id)).group_missing = r.n;
        for (const r of (await db.query(`SELECT gu.user_id, g.id, g.name FROM sa_group_user gu JOIN sa_group g ON g.id = gu.group_id ORDER BY g.name`)).rows) {
            row(Number(r.user_id)).groups.push({ id: String(r.id), name: r.name });
        }
        const ap = (await db.query(`SELECT to_regclass('public.sa_module_approver') IS NOT NULL ok`)).rows[0].ok;
        if (ap) {
            for (const r of (await db.query(`SELECT approver_user_id u, COUNT(*)::int n FROM sa_module_approver WHERE COALESCE(is_active, true) AND menu_id IS NOT NULL GROUP BY 1`)).rows) {
                if (r.u != null) row(Number(r.u)).approver_queues = r.n;
            }
        }
        const total = Number((await db.query(`SELECT COUNT(*) n FROM sa_menu WHERE is_active = TRUE AND menu_type <> 'folder'`)).rows[0].n);
        res.json({ total_menus: total, users: [...out.values()] });
    } catch (err) {
        console.error('Error fetching user menu overview:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const pullGroupsToUser = async (req, res) => {
    const userId = Number(req.params.userId);
    if (!userId) return res.status(400).json({ message: 'Invalid User ID' });
    const client = await req.dbPool.connect();
    try {
        await ensurePermCols(client);
        const before = (await client.query(missingSql('WHERE gu.user_id = $1'), [userId])).rows[0]?.n || 0;
        await client.query('BEGIN');
        await mergeGroupsIntoUser(client, userId);
        await client.query('COMMIT');
        res.json({ changed: before });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Error pulling group permissions:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    } finally {
        client.release();
    }
};

const groupMenuOverview = async (req, res) => {
    try {
        const db = req.dbPool;
        await ensurePermCols(db);
        const out = new Map();
        const row = (id) => {
            if (!out.has(id)) out.set(id, { id, menus: 0, can_create: 0, can_edit: 0, can_delete: 0, can_approve: 0, members: [] });
            return out.get(id);
        };
        for (const r of (await db.query(`
            SELECT gm.group_id, COUNT(*)::int n,
                   COUNT(*) FILTER (WHERE gm.can_create)::int c, COUNT(*) FILTER (WHERE gm.can_edit)::int e,
                   COUNT(*) FILTER (WHERE gm.can_delete)::int d, COUNT(*) FILTER (WHERE gm.can_approve)::int a
              FROM sa_group_menu gm JOIN sa_menu m ON m.id = gm.menu_id AND m.is_active = TRUE AND m.menu_type <> 'folder'
             GROUP BY 1`)).rows) {
            Object.assign(row(String(r.group_id)), { menus: r.n, can_create: r.c, can_edit: r.e, can_delete: r.d, can_approve: r.a });
        }
        // สมาชิกแต่ละคนยังไม่ได้รับเมนูของกลุ่มนี้กี่เมนู
        const groups = (await db.query(`SELECT DISTINCT group_id FROM sa_group_user`)).rows.map((r) => String(r.group_id));
        for (const gid of groups) {
            const miss = new Map((await db.query(missingSql('WHERE gu.group_id = $1'), [gid])).rows.map((r) => [Number(r.user_id), r.n]));
            for (const m of (await db.query(`SELECT user_id FROM sa_group_user WHERE group_id = $1`, [gid])).rows) {
                row(gid).members.push({ user_id: Number(m.user_id), missing: miss.get(Number(m.user_id)) || 0 });
            }
        }
        res.json({ groups: [...out.values()] });
    } catch (err) {
        console.error('Error fetching group menu overview:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const pushGroupToMembers = async (req, res) => {
    const groupId = req.params.groupId;
    const client = await req.dbPool.connect();
    try {
        await ensurePermCols(client);
        const members = (await client.query(`SELECT user_id FROM sa_group_user WHERE group_id = $1`, [groupId])).rows.map((r) => Number(r.user_id));
        const miss = (await client.query(missingSql('WHERE gu.group_id = $1'), [groupId])).rows;
        await client.query('BEGIN');
        for (const u of members) await mergeGroupsIntoUser(client, u, [groupId]);
        await client.query('COMMIT');
        res.json({ members: members.length, users_changed: miss.length, menus_changed: miss.reduce((s, r) => s + r.n, 0) });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Error pushing group permissions:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    } finally {
        client.release();
    }
};

module.exports = { FLAGS, ensurePermCols, mergeGroupsIntoUser, userMenuOverview, pullGroupsToUser, groupMenuOverview, pushGroupToMembers };

// ─── สิทธิ์ประเภทเอกสาร ─────────────────────────────────────────────────────────
//   GET /sa_user_document/overview  จำนวนประเภทเอกสารต่อผู้ใช้ตามโมดูล + โมดูลที่ให้สิทธิ์เอกสารแต่ไม่มีสิทธิ์เมนูธุรกรรม
//   เมนูธุรกรรมของโมดูล = sa_menu.uses_doc_type + sa_menu_doc_type.sys_module (โมดูลที่ไม่มีเมนูผูกไว้ เช่น GL ไม่เตือน)
const userDocOverview = async (req, res) => {
    try {
        const db = req.dbPool;
        const out = new Map();
        const row = (id) => {
            if (!out.has(id)) out.set(id, { id, docs: 0, by_module: {}, missing_menu_modules: [] });
            return out.get(id);
        };
        for (const r of (await db.query(`
            SELECT ud.user_id, d.sys_module, COUNT(*)::int n
              FROM sa_user_document ud JOIN sa_module_document d ON d.id = ud.doc_id
             WHERE COALESCE(d.sys_doc_type, '') <> ''
             GROUP BY 1, 2`)).rows) {
            const x = row(Number(r.user_id));
            x.docs += r.n;
            x.by_module[r.sys_module] = r.n;
        }
        const moduleMenus = {};
        const okMenuTable = (await db.query(`SELECT to_regclass('public.sa_menu_doc_type') IS NOT NULL ok`)).rows[0].ok;
        if (okMenuTable) {
            for (const r of (await db.query(`
                SELECT DISTINCT t.sys_module, m.id, m.menu_name, m.menu_name_en
                  FROM sa_menu m JOIN sa_menu_doc_type t ON t.menu_id = m.id
                 WHERE m.uses_doc_type AND m.is_active = TRUE`)).rows) {
                (moduleMenus[r.sys_module] ||= []).push({ id: r.id, name: r.menu_name, name_en: r.menu_name_en });
            }
            const userMenus = new Map();
            for (const r of (await db.query(`SELECT user_id, menu_id FROM sa_user_menu`)).rows) {
                const k = Number(r.user_id);
                if (!userMenus.has(k)) userMenus.set(k, new Set());
                userMenus.get(k).add(Number(r.menu_id));
            }
            for (const x of out.values()) {
                const mine = userMenus.get(x.id) || new Set();
                for (const mod of Object.keys(x.by_module)) {
                    const menus = moduleMenus[mod];
                    if (menus && !menus.some((m) => mine.has(Number(m.id)))) x.missing_menu_modules.push(mod);
                }
            }
        }
        const total = Number((await db.query(`SELECT COUNT(*) n FROM sa_module_document WHERE COALESCE(sys_doc_type, '') <> '' AND is_active`)).rows[0].n);
        res.json({ total_docs: total, module_menus: moduleMenus, users: [...out.values()] });
    } catch (err) {
        console.error('Error fetching user document overview:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

Object.assign(module.exports, { userDocOverview });

// ─── สิทธิ์การอนุมัติ ───────────────────────────────────────────────────────────
//   GET /sa_module_approver/overview  ต่อเมนูที่เปิดการอนุมัติ: ผู้อนุมัติ ใช้งาน ลายเซ็น ประเภทเอกสาร + คำเตือน
//   คำเตือน: ผู้อนุมัติในคิวไม่มีสิทธิ์ "อนุมัติ" ของเมนู (คิวจะถูกปรับตอนเปิดเมนูนั้นในหน้าจอ),
//            ผู้อนุมัติเป็นผู้ใช้หยุดใช้/ไม่มีในระบบ, ยังไม่มีใครมีสิทธิ์อนุมัติ
const approverOverview = async (req, res) => {
    try {
        const db = req.dbPool;
        await ensurePermCols(db);
        const menus = (await db.query(`SELECT id FROM sa_menu WHERE COALESCE(requires_approval, false) AND is_active = TRUE`)).rows.map((r) => Number(r.id));
        const out = new Map(menus.map((id) => [id, { menu_id: id, eligible: 0, approvers: 0, active: 0, signatures: 0, doc_types: 0, stale: 0, inactive_users: 0, queues: [] }]));
        for (const r of (await db.query(`SELECT menu_id, COUNT(*)::int n FROM sa_user_menu WHERE can_approve GROUP BY 1`)).rows) {
            if (out.has(Number(r.menu_id))) out.get(Number(r.menu_id)).eligible = r.n;
        }
        const hasDt = (await db.query(`SELECT to_regclass('public.sa_menu_doc_type') IS NOT NULL ok`)).rows[0].ok;
        if (hasDt) {
            for (const r of (await db.query(`SELECT menu_id, COUNT(*)::int n FROM sa_menu_doc_type GROUP BY 1`)).rows) {
                if (out.has(Number(r.menu_id))) out.get(Number(r.menu_id)).doc_types = r.n;
            }
        }
        const hasAp = (await db.query(`SELECT to_regclass('public.sa_module_approver') IS NOT NULL ok`)).rows[0].ok;
        if (hasAp) {
            for (const r of (await db.query(`
                SELECT a.menu_id, a.doc_type,
                       COUNT(*)::int n,
                       COUNT(*) FILTER (WHERE COALESCE(a.is_active, true))::int act,
                       COUNT(*) FILTER (WHERE COALESCE(a.signature_image, '') <> '')::int sig,
                       COUNT(*) FILTER (WHERE um.user_id IS NULL)::int stale,
                       COUNT(*) FILTER (WHERE u.id IS NULL OR u.status <> 'active')::int inact
                  FROM sa_module_approver a
                  LEFT JOIN sa_user u ON u.id = a.approver_user_id
                  LEFT JOIN sa_user_menu um ON um.user_id = a.approver_user_id AND um.menu_id = a.menu_id AND um.can_approve
                 WHERE a.menu_id IS NOT NULL
                 GROUP BY 1, 2`)).rows) {
                const x = out.get(Number(r.menu_id));
                if (!x) continue;
                x.queues.push({ doc_type: r.doc_type, approvers: r.n, active: r.act, stale: r.stale });
                if (r.doc_type == null) Object.assign(x, { approvers: r.n, active: r.act, signatures: r.sig });
                x.stale += r.stale;
                x.inactive_users += r.inact;
            }
        }
        // แถวแบบเดิม (module_code ไม่มี menu_id) ไม่มีโค้ดใดใช้แล้ว — แจ้งจำนวนไว้ ไม่ลบเอง
        const legacy = hasAp ? Number((await db.query(`SELECT COUNT(*) n FROM sa_module_approver WHERE menu_id IS NULL`)).rows[0].n) : 0;
        res.json({ menus: [...out.values()], legacy_rows: legacy });
    } catch (err) {
        console.error('Error fetching approver overview:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

Object.assign(module.exports, { approverOverview });
