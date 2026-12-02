// controllers/cm/cmBankFileExportController.js — สร้างไฟล์โอนจ่าย (CM ส่วนที่ 2, 2026-12-02)
//   รายการจ่าย (cm_payment) ไม่รวมที่ยกเลิก (เดิมแสดงด้วย) + กรองวิธีจ่าย + สถานะส่งออก + บัญชีรับโอนของผู้รับ
//   สร้างไฟล์: รายการที่ไม่มีเลขบัญชีผู้รับ สร้างไม่ได้ (user 2026-12-02) — บันทึกไฟล์ + รายการลง cm_bank_file_export_log/_line
//   เพื่อกรอง "ส่งออกแล้ว" กันโอนซ้ำ และดาวน์โหลดไฟล์เดิมได้
'use strict';
const { ensureBankItemColumns } = require('../../utils/cmBankItems');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { renderBankFile, enrichPayments } = require('../../utils/cmBankFile');

const ensureLog = async (db) => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS cm_bank_file_export_log (
            id              SERIAL PRIMARY KEY,
            bank_account_id INTEGER,
            format_id       INTEGER,
            format_name     VARCHAR(200),
            file_name       VARCHAR(200),
            content         TEXT,
            row_count       INTEGER       NOT NULL DEFAULT 0,
            total_amount    NUMERIC(18,2) NOT NULL DEFAULT 0,
            created_by      VARCHAR(100),
            created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
        )`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS cm_bank_file_export_line (
            id         SERIAL PRIMARY KEY,
            log_id     INTEGER NOT NULL REFERENCES cm_bank_file_export_log(id) ON DELETE CASCADE,
            payment_id INTEGER NOT NULL
        )`);
    await db.query(`CREATE INDEX IF NOT EXISTS cm_bank_file_export_line_payment_idx ON cm_bank_file_export_line (payment_id)`);
};

const csv = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);

// GET /cm_bank_file_export/payments?bank_account_id&date_from&date_to&methods=TRANSFER,CHECK,OTHER&exported=yes|no
const getPayments = async (req, res) => {
    const { bank_account_id, date_from, date_to, exported } = req.query;
    if (!bank_account_id) return res.status(400).json({ error: 'ต้องระบุ bank_account_id' });
    const client = await req.dbPool.connect();
    try {
        await ensureBankItemColumns(client); // สร้าง cm_payment ในฐานข้อมูลที่ยังไม่เคยใช้ CM
        await ensureLog(client);
        const params = [bank_account_id];
        const wheres = ['p.bank_account_id=$1', `p.status<>'Voided'`];
        if (date_from) { params.push(date_from); wheres.push(`p.payment_date>=$${params.length}`); }
        if (date_to)   { params.push(date_to);   wheres.push(`p.payment_date<=$${params.length}`); }
        const m = csv(req.query.methods);
        if (m.length) {
            const named = m.filter((x) => x !== 'OTHER');
            const parts = [];
            if (named.length) { params.push(named); parts.push(`COALESCE(p.payment_method_type,'') = ANY($${params.length}::text[])`); }
            if (m.includes('OTHER')) parts.push(`COALESCE(p.payment_method_type,'') NOT IN ('TRANSFER','CHECK')`);
            wheres.push(`(${parts.join(' OR ')})`);
        }
        if (exported === 'yes') wheres.push(`ex.cnt > 0`);
        if (exported === 'no') wheres.push(`COALESCE(ex.cnt, 0) = 0`);
        const rows = (await client.query(`
            SELECT p.id, p.ap_doc_no, p.payment_date, p.payment_method_type AS payment_method,
                   p.payee_code, p.payee_name_th, p.check_no, p.check_date,
                   p.amount_lc, p.amount_fc, p.currency_code, p.status,
                   ba.account_code AS bank_account_code, ba.account_name_th AS bank_account_name,
                   cb.short_name AS bank_short_name,
                   COALESCE(ex.cnt, 0)::int AS export_count, ex.last_at AS last_exported_at
            FROM cm_payment p
            LEFT JOIN cm_bank_account ba ON ba.id = p.bank_account_id
            LEFT JOIN cd_bank         cb ON cb.id = ba.bank_id
            LEFT JOIN LATERAL (SELECT COUNT(*) AS cnt, MAX(g.created_at) AS last_at
                                 FROM cm_bank_file_export_line l JOIN cm_bank_file_export_log g ON g.id = l.log_id
                                WHERE l.payment_id = p.id) ex ON TRUE
            WHERE ${wheres.join(' AND ')}
            ORDER BY p.payment_date, p.id`, params)).rows;
        // บัญชีรับโอนของผู้รับ (ตัวเดียวกับที่ใส่ในไฟล์)
        if (rows.length) {
            const baseCode = await getBaseCurrencyCode(client);
            const en = new Map((await enrichPayments(client, rows.map((r) => r.id), baseCode)).map((p) => [p.id, p]));
            for (const r of rows) {
                const p = en.get(r.id) || {};
                r.payee_account_number = p.payee_account_number || '';
                r.payee_account_name = p.payee_account_name || '';
                r.payee_bank_name = p.payee_bank_name || '';
                r.payee_bank_code = p.payee_bank_code || '';
            }
        }
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
    finally { client.release(); }
};

// POST /cm_bank_file_export/generate { format_id, payment_ids, bank_account_id }
const generateFile = async (req, res) => {
    const { format_id, payment_ids, bank_account_id } = req.body;
    if (!format_id || !payment_ids || !payment_ids.length) {
        return res.status(400).json({ error: 'ต้องระบุ format_id และ payment_ids' });
    }
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureLog(client);
        // รูปแบบไฟล์ตามที่บันทึกในหน้ารูปแบบ — สร้างด้วย utils/cmBankFile.js (ตัวเดียวกับตัวอย่างไฟล์ในหน้ารูปแบบ)
        const fmtRes = await client.query(`SELECT * FROM cm_bank_file_format WHERE id=$1`, [format_id]);
        if (!fmtRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'ไม่พบ format' }); }
        const fmt = fmtRes.rows[0];
        const baseCode = await getBaseCurrencyCode(client);
        const payments = await enrichPayments(client, payment_ids.map(Number), baseCode);
        const voided = payments.filter((p) => p.status === 'Voided').map((p) => p.ap_doc_no || p.id);
        if (voided.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: `รายการยกเลิกแล้ว: ${voided.join(', ')}` }); }
        const missing = payments.filter((p) => !String(p.payee_account_number || '').trim()).map((p) => p.ap_doc_no || p.payee_name_th || p.id);
        if (missing.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: `ไม่มีเลขบัญชีผู้รับ: ${missing.join(', ')}`, code: 'MISSING_ACCOUNT' });
        }
        const lines = renderBankFile(fmt, payments);
        const content = lines.join('\r\n');
        const filename = `payment_export_${Date.now()}.${fmt.file_extension || 'txt'}`;
        const total = payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
        const log = (await client.query(`
            INSERT INTO cm_bank_file_export_log (bank_account_id, format_id, format_name, file_name, content, row_count, total_amount, created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [bank_account_id || payments[0]?.bank_account_id || null, fmt.id, fmt.format_name, filename, content, payments.length,
             Math.round(total * 100) / 100, req.headers.username || 'system'])).rows[0];
        for (const p of payments) {
            await client.query(`INSERT INTO cm_bank_file_export_line (log_id, payment_id) VALUES ($1,$2)`, [log.id, p.id]);
        }
        await client.query('COMMIT');
        res.json({ log_id: log.id, content, filename, format_name: fmt.format_name, row_count: payments.length, total_amount: total });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally { client.release(); }
};

// GET /cm_bank_file_export/logs?bank_account_id — ประวัติไฟล์ (ไม่ส่งเนื้อไฟล์)
const getLogs = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureLog(client);
        const params = [];
        let where = '';
        if (req.query.bank_account_id) { params.push(req.query.bank_account_id); where = 'WHERE g.bank_account_id = $1'; }
        const r = await client.query(`
            SELECT g.id, g.bank_account_id, g.format_name, g.file_name, g.row_count, g.total_amount, g.created_by, g.created_at
              FROM cm_bank_file_export_log g ${where}
             ORDER BY g.created_at DESC, g.id DESC LIMIT 200`, params);
        res.json(r.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
    finally { client.release(); }
};

// GET /cm_bank_file_export/logs/:id — เนื้อไฟล์เดิม (ดาวน์โหลดซ้ำ)
const getLog = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureLog(client);
        const r = (await client.query(`SELECT * FROM cm_bank_file_export_log WHERE id = $1`, [req.params.id])).rows[0];
        if (!r) return res.status(404).json({ error: 'Not found' });
        res.json(r);
    } catch (err) { res.status(500).json({ error: err.message }); }
    finally { client.release(); }
};

module.exports = { getPayments, generateFile, getLogs, getLog, ensureLog };
