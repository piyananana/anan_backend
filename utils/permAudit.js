// utils/permAudit.js — บันทึกการเปลี่ยนแปลงสิทธิ์ (sa_perm_change_log) ด้วย trigger ในฐานข้อมูล
// user 2026-12-06 (project_user_access_review_report ข้อ 2): ผู้ตรวจสอบต้องเห็นว่าใครเปลี่ยนสิทธิ์อะไร เมื่อไร ค่าก่อน/หลัง
//   - trigger แถวต่อแถวบนตารางสิทธิ์/ผู้ใช้/กลุ่ม/สายอนุมัติ/นโยบายรหัสผ่าน/กฎแบ่งแยกหน้าที่ เริ่มเก็บตั้งแต่ติดตั้ง
//   - ผู้เปลี่ยน = ค่า anan.user_id / anan.user_name ของ connection — middleware ด้านล่างตั้งให้ทุกคำขอเขียนของ SA
//     แก้ตรงในฐานข้อมูล (ไม่ผ่านแอป) ไม่มีผู้เปลี่ยน — รายงานแสดง "แก้ในฐานข้อมูลโดยตรง" พร้อมชื่อ db user
//   - หน้าจอบันทึกสิทธิ์แบบ "ลบทั้งหมดแล้วใส่ใหม่" ใน transaction เดียว: trigger หักล้าง DELETE+INSERT ของแถวเดียวกัน
//     (ค่าเท่าเดิม = ไม่บันทึก, ค่าเปลี่ยน = รวมเป็น UPDATE แถวเดียว) จึงเหลือเฉพาะรายการที่เปลี่ยนจริง
//   - ไม่เก็บ password_hash / signature_image — เปลี่ยนรหัสผ่านบันทึกเป็น password_changed: true
'use strict';
const { makeEnsureOnce } = require('./schemaOnce');

// ตาราง → คีย์ของแถว (ใช้หักล้าง DELETE+INSERT) + คอลัมน์ผู้ใช้/กลุ่มที่ถูกเปลี่ยน
const AUDITED = {
    sa_user_menu: { key: ['user_id', 'menu_id'], user: 'user_id' },
    sa_group_menu: { key: ['group_id', 'menu_id'], group: 'group_id' },
    sa_group_user: { key: ['group_id', 'user_id'], user: 'user_id', group: 'group_id' },
    sa_user_document: { key: ['user_id', 'doc_id'], user: 'user_id' },
    sa_user_branch: { key: ['user_id', 'branch_id'], user: 'user_id' },
    sa_user: { key: ['id'], user: 'id' },
    sa_group: { key: ['id'], group: 'id' },
    sa_module_approver: { key: ['id'], user: 'approver_user_id' },
    sa_password_policy: { key: ['id'] },
    sa_sod_rule: { key: ['id'] },
};

const SOD_SEED = [
    ['SOD-01', 'เพิ่ม/แก้ไขผู้ขาย กับ บันทึกธุรกรรมเจ้าหนี้', 'Maintain vendors vs record AP transactions', 'ApVendorScreen', 'create,edit', 'ApTransactionScreen', 'create'],
    ['SOD-02', 'เพิ่ม/แก้ไขลูกค้า กับ บันทึกธุรกรรมลูกหนี้', 'Maintain customers vs record AR transactions', 'ArCustomerScreen', 'create,edit', 'ArTransactionScreen', 'create'],
    ['SOD-03', 'รับสินค้า กับ บันทึกธุรกรรมเจ้าหนี้', 'Receive goods vs record AP transactions', 'ImTransactionScreen', 'create', 'ApTransactionScreen', 'create'],
    ['SOD-04', 'บันทึกรายการเงินสด/ธนาคาร กับ กระทบยอดธนาคาร', 'Record cash/bank transactions vs bank reconciliation', 'CmTransactionScreen', 'create', 'CmBankReconcileScreen', 'create'],
    ['SOD-05', 'บันทึกบัญชีแยกประเภท กับ ปิด/เปิดงวดบัญชี', 'Post GL entries vs close/open periods', 'GlEntryScreen', 'create', 'PeriodScreen', 'create,edit'],
];

const keyExpr = (cols) => cols.map((c) => `COALESCE(r->>'${c}','')`).join(` || ':' || `);
const caseFor = (field) => Object.entries(AUDITED)
    .map(([t, d]) => (field === 'key' ? `WHEN '${t}' THEN ${keyExpr(d.key)}` : d[field] ? `WHEN '${t}' THEN r->>'${d[field]}'` : ''))
    .filter(Boolean).join(' ');

const ensurePermAudit = makeEnsureOnce([['sa_perm_change_log', 'row_key'], ['sa_sod_rule', 'control_note']], async (db) => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS sa_perm_change_log (
            id BIGSERIAL PRIMARY KEY,
            changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            txid BIGINT NOT NULL DEFAULT txid_current(),
            changed_by INTEGER,
            changed_by_name VARCHAR(100),
            db_user VARCHAR(100) DEFAULT current_user,
            table_name VARCHAR(60) NOT NULL,
            action VARCHAR(10) NOT NULL,
            row_key VARCHAR(200) NOT NULL,
            user_id INTEGER,
            group_id VARCHAR(64),
            old_data JSONB,
            new_data JSONB
        );
        CREATE INDEX IF NOT EXISTS sa_perm_change_log_at_idx ON sa_perm_change_log (changed_at);
        CREATE INDEX IF NOT EXISTS sa_perm_change_log_tx_idx ON sa_perm_change_log (txid, table_name, row_key);

        CREATE TABLE IF NOT EXISTS sa_sod_rule (
            id SERIAL PRIMARY KEY,
            code VARCHAR(20) NOT NULL UNIQUE,
            name_th VARCHAR(200) NOT NULL,
            name_en VARCHAR(200),
            a_target VARCHAR(100) NOT NULL,
            a_actions VARCHAR(60) NOT NULL DEFAULT 'create',
            b_target VARCHAR(100) NOT NULL,
            b_actions VARCHAR(60) NOT NULL DEFAULT 'create',
            control_note TEXT,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ DEFAULT now(),
            updated_at TIMESTAMPTZ DEFAULT now(),
            updated_by INTEGER
        );

    `);
    // กฎเริ่มต้นใส่ก่อนติดตั้ง trigger — ไม่ให้ขึ้นในประวัติเป็น "แก้ในฐานข้อมูลโดยตรง"
    if (!(await db.query('SELECT 1 FROM sa_sod_rule LIMIT 1')).rows.length) {
        for (const [i, s] of SOD_SEED.entries()) {
            await db.query(`INSERT INTO sa_sod_rule (code, name_th, name_en, a_target, a_actions, b_target, b_actions, sort_order)
                            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (code) DO NOTHING`, [...s, (i + 1) * 10]);
        }
    }
    await db.query(`
        CREATE OR REPLACE FUNCTION sa_perm_audit_fn() RETURNS trigger AS $fn$
        DECLARE
            strip TEXT[] := ARRAY['created_at','updated_at','created_by','updated_by','password_hash','signature_image'];
            o JSONB; n JSONB; r JSONB; k TEXT; prev RECORD;
            by_id INTEGER := NULLIF(current_setting('anan.user_id', true), '')::INTEGER;
            by_name TEXT := NULLIF(current_setting('anan.user_name', true), '');
        BEGIN
            IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD) - strip; END IF;
            IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW) - strip; END IF;
            IF TG_TABLE_NAME = 'sa_user_branch' THEN o := o - 'id'; n := n - 'id'; END IF; -- id ใหม่ทุกครั้งที่บันทึกแบบลบแล้วใส่ใหม่
            -- ผ่าน jsonb (plpgsql ไม่ลัดวงจร AND — อ้าง OLD.password_hash ตรงๆ พังในตารางอื่น)
            IF TG_TABLE_NAME = 'sa_user' AND TG_OP = 'UPDATE' THEN
                IF to_jsonb(OLD)->>'password_hash' IS DISTINCT FROM to_jsonb(NEW)->>'password_hash' THEN
                    n := n || '{"password_changed": true}'::jsonb;
                END IF;
            END IF;
            IF TG_OP = 'UPDATE' AND o = n THEN RETURN NULL; END IF;
            r := COALESCE(n, o);
            k := CASE TG_TABLE_NAME ${caseFor('key')} ELSE COALESCE(r->>'id', '') END;
            IF TG_OP = 'INSERT' THEN
                SELECT id, old_data INTO prev FROM sa_perm_change_log
                 WHERE txid = txid_current() AND table_name = TG_TABLE_NAME AND row_key = k AND action = 'DELETE'
                 ORDER BY id DESC LIMIT 1;
                IF FOUND THEN
                    IF prev.old_data = n THEN
                        DELETE FROM sa_perm_change_log WHERE id = prev.id;
                    ELSE
                        UPDATE sa_perm_change_log SET action = 'UPDATE', new_data = n WHERE id = prev.id;
                    END IF;
                    RETURN NULL;
                END IF;
            END IF;
            INSERT INTO sa_perm_change_log (changed_by, changed_by_name, table_name, action, row_key, user_id, group_id, old_data, new_data)
            VALUES (by_id, by_name, TG_TABLE_NAME, TG_OP, k,
                    NULLIF(CASE TG_TABLE_NAME ${caseFor('user')} ELSE NULL END, '')::INTEGER,
                    CASE TG_TABLE_NAME ${caseFor('group')} ELSE NULL END,
                    o, n);
            RETURN NULL;
        END
        $fn$ LANGUAGE plpgsql;
    `);
    for (const t of Object.keys(AUDITED)) {
        if (!(await db.query(`SELECT to_regclass('public.' || $1) IS NOT NULL ok`, [t])).rows[0].ok) continue;
        await db.query(`DROP TRIGGER IF EXISTS ${t}_perm_audit ON ${t};
                        CREATE TRIGGER ${t}_perm_audit AFTER INSERT OR UPDATE OR DELETE ON ${t}
                        FOR EACH ROW EXECUTE FUNCTION sa_perm_audit_fn();`);
    }
});

// คำขอเขียนที่อาจเปลี่ยนสิทธิ์ — ตั้งผู้เปลี่ยนให้ connection ที่ controller ใช้
const AUDIT_RE = /^\/api\/sa\/(sa_user_menu|sa_group_menu|sa_group_user|sa_group|sa_user|sa_user_document|sa_user_branch|sa_module_approver|sa_password_policy|access_review|auth\/change_password)(\/|$)/;

// ห่อ pool: ทุก connection ที่ยืมไปมี anan.user_id / anan.user_name ของผู้ใช้จาก token และล้างค่าก่อนคืน pool
const wrapPool = (pool, user) => {
    const setUser = (c, id, name) => c.query(`SELECT set_config('anan.user_id', $1, false), set_config('anan.user_name', $2, false)`, [id, name]);
    const connect = async () => {
        const c = await pool.connect();
        try {
            await setUser(c, String(user.id), user.userName || '');
        } catch (e) {
            c.release(e);
            throw e;
        }
        const release = c.release;
        let done = false;
        c.release = (err) => {
            if (done) return;
            done = true;
            c.release = release;
            if (err) return release.call(c, err);
            // ล้างไม่ได้ (เช่น transaction ค้างผิดพลาด) = ทิ้ง connection นี้ ไม่ให้ค่าผู้ใช้ติดไปคำขอถัดไป
            setUser(c, '', '').then(() => release.call(c), (e) => release.call(c, e));
        };
        return c;
    };
    const query = async (...args) => {
        const c = await connect();
        try {
            return await c.query(...args);
        } finally {
            c.release();
        }
    };
    return new Proxy(pool, {
        get(t, p) {
            if (p === 'connect') return connect;
            if (p === 'query') return query;
            const v = t[p];
            return typeof v === 'function' ? v.bind(t) : v;
        },
    });
};

const permAuditMiddleware = async (req, res, next) => {
    if (req.method === 'GET' || !req.authUser || !req.dbPool || !AUDIT_RE.test(req.path)) return next();
    try {
        await ensurePermAudit(req.dbPool);
    } catch (e) {
        console.error('permAudit schema error:', e.message);
    }
    req.dbPool = wrapPool(req.dbPool, req.authUser);
    next();
};

module.exports = { ensurePermAudit, permAuditMiddleware, wrapPool, AUDITED, AUDIT_RE };
