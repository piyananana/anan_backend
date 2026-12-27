// controllers/sa/saMenuHelpNoteController.js — แท็บ "หมายเหตุบริษัท" ในแผงคู่มือหน้าจอ (ปุ่ม ? บน AppBar)
// user 2026-12-05 (project_lot_serial_help_design ข้อ 8ค): เนื้อหาคู่มือหลักอยู่ในแอป (assets/help) ทุกบริษัทเห็นเหมือนกัน
// ส่วนหมายเหตุของบริษัท (ระเบียบภายใน ฯลฯ) เก็บในฐานข้อมูลของบริษัทนั้น ต่อหน้าจอ (target_path)
// อ่านได้ทุกคนที่ล็อกอิน · เขียนได้เฉพาะผู้มีสิทธิ์ "แก้ไข" ในเมนูที่ชี้หน้าจอนั้น (developer ได้เสมอ)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { makeEnsureOnce } = require('../../utils/schemaOnce');
const { loadUser } = require('../../middlewares/permMiddleware');

const ensureTable = makeEnsureOnce([['sa_menu_help_note', 'note_en']], (db) => db.query(`
    CREATE TABLE IF NOT EXISTS sa_menu_help_note (
        target_path  VARCHAR(100) PRIMARY KEY,
        note_th      TEXT NOT NULL DEFAULT '',
        note_en      TEXT NOT NULL DEFAULT '',
        updated_by   VARCHAR(100),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`));

const TARGET_RE = /^[A-Za-z][A-Za-z0-9_]{0,99}$/;

const canEdit = async (req, target) => {
    if (!req.authUser) return false;
    const u = await loadUser(req.dbPool, req.header('X-Database-Name'), req.authUser.id);
    if (u.type === 'developer') return true;
    // หน้าแรก (HomeScreen) ไม่ใช่เมนู ไม่มีใครมีสิทธิ์แก้ไข — ให้ผู้ดูแลระบบแก้หมายเหตุได้ (user 2026-12-08)
    if (target === 'HomeScreen') return u.type === 'administrator';
    return !!u.perms.get(target)?.edit;
};

// GET /api/sa/sa_menu_help_note/:target → { note_th, note_en, updated_by, updated_at, can_edit }
const getNote = async (req, res) => {
    const target = req.params.target;
    if (!TARGET_RE.test(target)) return res.status(400).json({ message: 'รหัสหน้าจอไม่ถูกต้อง', message_en: 'Invalid screen code' });
    try {
        await ensureTable(req.dbPool);
        const row = (await req.dbPool.query(
            `SELECT note_th, note_en, updated_by, updated_at FROM sa_menu_help_note WHERE target_path = $1`, [target])).rows[0];
        res.json({ note_th: row?.note_th || '', note_en: row?.note_en || '', updated_by: row?.updated_by || null,
            updated_at: row?.updated_at || null, can_edit: await canEdit(req, target) });
    } catch (err) {
        console.error('getNote error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// PUT /api/sa/sa_menu_help_note/:target { note_th, note_en } — ข้อความว่างทั้งคู่ = ลบหมายเหตุ
const saveNote = async (req, res) => {
    const target = req.params.target;
    if (!TARGET_RE.test(target)) return res.status(400).json({ message: 'รหัสหน้าจอไม่ถูกต้อง', message_en: 'Invalid screen code' });
    const th = String(req.body?.note_th ?? '').trim();
    const en = String(req.body?.note_en ?? '').trim();
    if (th.length > 20000 || en.length > 20000) {
        return res.status(400).json({ message: 'หมายเหตุยาวเกิน 20,000 ตัวอักษร', message_en: 'Note is longer than 20,000 characters' });
    }
    try {
        await ensureTable(req.dbPool);
        if (!(await canEdit(req, target))) {
            return res.status(403).json({ code: 'PERM_DENIED', message: 'ไม่มีสิทธิ์แก้ไขในเมนูนี้ จึงแก้หมายเหตุคู่มือไม่ได้',
                message_en: 'You need edit permission on this menu to change its help note' });
        }
        const by = req.authUser.userName || String(req.authUser.id);
        if (!th && !en) {
            await req.dbPool.query(`DELETE FROM sa_menu_help_note WHERE target_path = $1`, [target]);
            return res.json({ note_th: '', note_en: '', updated_by: null, updated_at: null, can_edit: true });
        }
        const row = (await req.dbPool.query(`
            INSERT INTO sa_menu_help_note (target_path, note_th, note_en, updated_by, updated_at)
            VALUES ($1, $2, $3, $4, NOW())
            ON CONFLICT (target_path) DO UPDATE SET note_th = EXCLUDED.note_th, note_en = EXCLUDED.note_en,
                updated_by = EXCLUDED.updated_by, updated_at = NOW()
            RETURNING note_th, note_en, updated_by, updated_at`, [target, th, en, by])).rows[0];
        res.json({ ...row, can_edit: true });
    } catch (err) {
        console.error('saveNote error:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { getNote, saveNote };
