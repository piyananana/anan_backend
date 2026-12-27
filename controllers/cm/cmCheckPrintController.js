// controllers/cm/cmCheckPrintController.js — พิมพ์เช็คจ่าย (CM ส่วนที่ 2, 2026-12-02)
//   รายการเช็คจ่าย (cm_payment ที่มีเลขเช็ค) ไม่รวมที่ยกเลิกแล้ว (เดิมเลือก "ทั้งหมด" แล้วพิมพ์เช็คที่ยกเลิกได้)
//   + ประวัติการพิมพ์ (cm_check_print_log) — พิมพ์ซ้ำต้องมีเหตุผล
//   + in_checkbook: เลขเช็คอยู่ในช่วงของสมุดเช็คของบัญชีนั้นหรือไม่ (ไม่มีสมุดเช็คเลย = ไม่ตรวจ)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureBankItemColumns } = require('../../utils/cmBankItems');

const ensureLog = async (db) => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS cm_check_print_log (
            id              SERIAL PRIMARY KEY,
            payment_id      INTEGER      NOT NULL,
            bank_account_id INTEGER,
            check_no        VARCHAR(50),
            is_reprint      BOOLEAN      NOT NULL DEFAULT FALSE,
            reason          TEXT,
            printed_by      VARCHAR(100),
            printed_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
        )`);
    await db.query(`CREATE INDEX IF NOT EXISTS cm_check_print_log_payment_idx ON cm_check_print_log (payment_id)`);
};

const csv = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);

// GET /cm_check_print/checks?bank_account_id&date_from&date_to&statuses=Pending,Cleared&printed=yes|no
const getChecks = async (req, res) => {
    const { bank_account_id, date_from, date_to, printed } = req.query;
    if (!bank_account_id) return res.status(400).json({ error: 'ต้องระบุ bank_account_id' });
    const client = await req.dbPool.connect();
    try {
        await ensureBankItemColumns(client); // สร้าง cm_payment ในฐานข้อมูลที่ยังไม่เคยใช้ CM
        await ensureLog(client);
        const hasBook = (await client.query(`SELECT to_regclass('public.cm_checkbook') IS NOT NULL AS ok`)).rows[0].ok;
        const params = [bank_account_id];
        const wheres = [`p.bank_account_id=$1`, `p.check_no IS NOT NULL`, `p.check_no<>''`, `p.status<>'Voided'`];
        if (date_from) { params.push(date_from); wheres.push(`p.payment_date>=$${params.length}`); }
        if (date_to)   { params.push(date_to);   wheres.push(`p.payment_date<=$${params.length}`); }
        const st = csv(req.query.statuses || req.query.status).filter((s) => s !== 'All' && s !== 'Voided');
        if (st.length) { params.push(st); wheres.push(`p.status = ANY($${params.length}::text[])`); }
        if (printed === 'yes') wheres.push(`lg.cnt > 0`);
        if (printed === 'no') wheres.push(`COALESCE(lg.cnt, 0) = 0`);
        const inBook = hasBook
            ? `CASE WHEN NOT EXISTS (SELECT 1 FROM cm_checkbook k WHERE k.bank_account_id = p.bank_account_id) THEN TRUE
                    ELSE EXISTS (SELECT 1 FROM cm_checkbook k WHERE k.bank_account_id = p.bank_account_id
                                  AND p.check_no ~ '^[0-9]+$' AND k.start_check_no ~ '^[0-9]+$' AND k.end_check_no ~ '^[0-9]+$'
                                  AND p.check_no::numeric BETWEEN k.start_check_no::numeric AND k.end_check_no::numeric) END`
            : 'TRUE';
        const r = await client.query(`
            SELECT p.id, p.ap_doc_no, p.payment_date, p.payee_name_th,
                   p.check_no, p.check_date, p.amount_lc, p.amount_fc, p.currency_code, p.status,
                   ba.account_code AS bank_account_code, ba.account_name_th AS bank_account_name,
                   cb.short_name   AS bank_short_name, cb.bank_name_thai AS bank_name,
                   COALESCE(lg.cnt, 0)::int AS print_count, lg.last_at AS last_printed_at, lg.last_by AS last_printed_by,
                   ${inBook} AS in_checkbook
            FROM cm_payment p
            LEFT JOIN cm_bank_account ba ON ba.id = p.bank_account_id
            LEFT JOIN cd_bank         cb ON cb.id = ba.bank_id
            LEFT JOIN LATERAL (SELECT COUNT(*) AS cnt, MAX(printed_at) AS last_at,
                                      (ARRAY_AGG(printed_by ORDER BY printed_at DESC))[1] AS last_by
                                 FROM cm_check_print_log l WHERE l.payment_id = p.id) lg ON TRUE
            WHERE ${wheres.join(' AND ')}
            ORDER BY COALESCE(p.check_date, p.payment_date), p.check_no`, params);
        res.json(r.rows);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// POST /cm_check_print/log { payment_ids, reason } — บันทึกว่าพิมพ์แล้ว; มีใบที่เคยพิมพ์ = พิมพ์ซ้ำ ต้องมีเหตุผล
const logPrint = async (req, res) => {
    const ids = (Array.isArray(req.body?.payment_ids) ? req.body.payment_ids : []).map(Number).filter((x) => x > 0);
    const reason = String(req.body?.reason || '').trim();
    if (!ids.length) return res.status(400).json({ error: 'ต้องระบุ payment_ids' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureLog(client);
        const rows = (await client.query(`
            SELECT p.id, p.check_no, p.bank_account_id, p.status,
                   EXISTS (SELECT 1 FROM cm_check_print_log l WHERE l.payment_id = p.id) AS printed
              FROM cm_payment p WHERE p.id = ANY($1::int[])`, [ids])).rows;
        const voided = rows.filter((r) => r.status === 'Voided').map((r) => r.check_no);
        if (voided.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: `เช็คยกเลิกแล้ว พิมพ์ไม่ได้: ${voided.join(', ')}` }); }
        if (rows.some((r) => r.printed) && !reason) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'พิมพ์ซ้ำต้องระบุเหตุผล', code: 'REASON_REQUIRED' });
        }
        const by = req.headers.username || 'system';
        for (const r of rows) {
            await client.query(`
                INSERT INTO cm_check_print_log (payment_id, bank_account_id, check_no, is_reprint, reason, printed_by)
                VALUES ($1,$2,$3,$4,$5,$6)`, [r.id, r.bank_account_id, r.check_no, r.printed, r.printed ? reason : null, by]);
        }
        await client.query('COMMIT');
        res.json({ count: rows.length, reprint: rows.filter((r) => r.printed).length });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

// GET /cm_check_print/log?bank_account_id&date_from&date_to — ประวัติการพิมพ์ (วันที่พิมพ์)
const getPrintLog = async (req, res) => {
    const { bank_account_id, date_from, date_to } = req.query;
    const client = await req.dbPool.connect();
    try {
        await ensureLog(client);
        const params = [];
        const wheres = [];
        if (bank_account_id) { params.push(bank_account_id); wheres.push(`l.bank_account_id=$${params.length}`); }
        if (date_from) { params.push(date_from); wheres.push(`l.printed_at::date>=$${params.length}`); }
        if (date_to)   { params.push(date_to);   wheres.push(`l.printed_at::date<=$${params.length}`); }
        const r = await client.query(`
            SELECT l.id, l.payment_id, l.check_no, l.is_reprint, l.reason, l.printed_by, l.printed_at,
                   p.ap_doc_no, p.payee_name_th, p.amount_lc, p.check_date
              FROM cm_check_print_log l LEFT JOIN cm_payment p ON p.id = l.payment_id
             ${wheres.length ? 'WHERE ' + wheres.join(' AND ') : ''}
             ORDER BY l.printed_at DESC, l.id DESC LIMIT 500`, params);
        res.json(r.rows);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// Returns print config for a bank account (default config first)
const getPrintConfig = async (req, res) => {
    const { bank_account_id } = req.params;
    const client = await req.dbPool.connect();
    try {
        const r = await client.query(`
            SELECT * FROM cm_check_print_config
            WHERE bank_account_id=$1
            ORDER BY is_default DESC, config_name`,
            [bank_account_id]);
        res.json(r.rows);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

module.exports = { getChecks, getPrintConfig, logPrint, getPrintLog };
