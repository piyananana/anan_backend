// controllers/cm/cmBankFileExportController.js — สร้างไฟล์โอนจ่าย (CM ส่วนที่ 2, 2026-12-02)
//   รายการจ่าย (cm_payment) ไม่รวมที่ยกเลิก (เดิมแสดงด้วย) + กรองวิธีจ่าย + สถานะส่งออก + บัญชีรับโอนของผู้รับ
//   สร้างไฟล์: รายการที่ไม่มีเลขบัญชีผู้รับ สร้างไม่ได้ (user 2026-12-02) — บันทึกไฟล์ + รายการลง cm_bank_file_export_log/_line
//   เพื่อกรอง "ส่งออกแล้ว" กันโอนซ้ำ และดาวน์โหลดไฟล์เดิมได้
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureBankItemColumns } = require('../../utils/cmBankItems');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { renderBankFile, enrichPayments } = require('../../utils/cmBankFile');
// ล็อกไฟล์ (เฟส 3 การจ่ายชำระใหม่ 2026-12-26): ไฟล์ Active + sha256, รายการในไฟล์ Active สร้างซ้ำไม่ได้จนกว่าจะยกเลิกไฟล์
const PC = require('../../utils/apPaymentControl');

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
    await PC.ensureControlSchema(db);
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
                                WHERE l.payment_id = p.id AND g.status = 'Active' AND COALESCE(l.result_status, '') <> 'Failed') ex ON TRUE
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
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// สร้างไฟล์โอน + บันทึกประวัติ (ใช้ทั้งหน้าสร้างไฟล์โอนของ CM และศูนย์ปล่อยจ่ายของ AP) — client อยู่ในทรานแซกชันของผู้เรียก
const httpErr = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const createBankFile = async (client, { formatId, paymentIds, bankAccountId = null, runId = null, userName = null }) => {
    await ensureLog(client);
    if (!formatId) throw httpErr(400, 'ต้องเลือกรูปแบบไฟล์ธนาคาร');
    if (!paymentIds || !paymentIds.length) throw httpErr(400, 'ไม่มีรายการที่จะสร้างไฟล์');
    // รูปแบบไฟล์ตามที่บันทึกในหน้ารูปแบบ — สร้างด้วย utils/cmBankFile.js (ตัวเดียวกับตัวอย่างไฟล์ในหน้ารูปแบบ)
    const fmt = (await client.query(`SELECT * FROM cm_bank_file_format WHERE id=$1`, [formatId])).rows[0];
    if (!fmt) throw httpErr(404, 'ไม่พบรูปแบบไฟล์ธนาคาร');
    const baseCode = await getBaseCurrencyCode(client);
    const payments = await enrichPayments(client, paymentIds.map(Number), baseCode);
    const voided = payments.filter((p) => p.status === 'Voided').map((p) => p.ap_doc_no || p.id);
    if (voided.length) throw httpErr(400, `รายการยกเลิกแล้ว: ${voided.join(', ')}`);
    // ล็อกไฟล์: อยู่ในไฟล์ที่ยังใช้งาน = ส่งธนาคารไปแล้ว กันโอนซ้ำ
    const inFile = await PC.activeFileLines(client, payments.map((p) => p.id));
    if (inFile.length) {
        throw httpErr(400, `รายการอยู่ในไฟล์โอนที่สร้างแล้ว: ${[...new Set(inFile.map((l) => `${l.ap_doc_no || l.payment_id} (${l.file_name})`))].join(', ')} — ยกเลิกไฟล์เดิมก่อนถ้าต้องสร้างใหม่`, { code: 'IN_ACTIVE_FILE' });
    }
    const missing = payments.filter((p) => !String(p.payee_account_number || '').trim()).map((p) => p.ap_doc_no || p.payee_name_th || p.id);
    if (missing.length) throw httpErr(400, `ไม่มีเลขบัญชีผู้รับ: ${missing.join(', ')}`, { code: 'MISSING_ACCOUNT' });
    // บัญชีผู้ขายรออนุมัติ/อยู่ในช่วงพักโอน
    const vendorIds = payments.filter((p) => p.payee_type === 'VENDOR').map((p) => p.payee_id);
    const blocked = await PC.bankBlockedVendors(client, vendorIds);
    if (blocked.size) throw httpErr(400, [...blocked.values()].join('\n'), { code: 'BANK_CHANGE' });
    const held = await PC.holdMessages(client, { vendorIds });
    if (held.length) throw httpErr(400, held.join('\n'), { code: 'PAYMENT_HOLD' });
    // เลขบัญชีที่ใบขออนุมัติจ่ายจำไว้ ต้องยังเป็นบัญชีของผู้ขาย (บัญชีถูกเปลี่ยน/ไม่อนุมัติหลังเลือกเข้ารอบ)
    if (vendorIds.length) {
        const norm = (x) => String(x || '').replace(/[\s-]/g, '');
        const acc = (await client.query(`SELECT vendor_id, account_number FROM ap_vendor_bank_account WHERE vendor_id = ANY($1::int[])`,
            [[...new Set(vendorIds.map(Number))]])).rows;
        const stale = payments.filter((p) => p.payee_type === 'VENDOR'
            && !acc.some((a) => Number(a.vendor_id) === Number(p.payee_id) && norm(a.account_number) === norm(p.payee_account_number)));
        if (stale.length) {
            throw httpErr(400, `เลขบัญชีผู้รับไม่ตรงกับบัญชีปัจจุบันของผู้ขาย: ${stale.map((p) => p.ap_doc_no || p.payee_code).join(', ')} — ตรวจบัญชีผู้ขาย แล้วถอยใบขออนุมัติจ่ายเพื่อเลือกใบใหม่`, { code: 'STALE_ACCOUNT' });
        }
    }
    const lines = renderBankFile(fmt, payments);
    const content = lines.join('\r\n');
    const filename = `payment_export_${Date.now()}.${fmt.file_extension || 'txt'}`;
    const total = payments.reduce((s2, p) => s2 + (Number(p.amount) || 0), 0);
    const hash = PC.sha256(content);
    const log = (await client.query(`
        INSERT INTO cm_bank_file_export_log (bank_account_id, format_id, format_name, file_name, content, row_count, total_amount, created_by,
                                             status, file_hash, ap_payment_run_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Active',$9,$10) RETURNING id`,
        [bankAccountId || payments[0]?.bank_account_id || null, fmt.id, fmt.format_name, filename, content, payments.length,
         Math.round(total * 100) / 100, userName || 'system', hash, runId])).rows[0];
    for (const p of payments) {
        await client.query(`INSERT INTO cm_bank_file_export_line (log_id, payment_id) VALUES ($1,$2)`, [log.id, p.id]);
    }
    return { log_id: log.id, content, filename, format_name: fmt.format_name, row_count: payments.length, total_amount: total, file_hash: hash };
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
        const out = await createBankFile(client, { formatId: format_id, paymentIds: payment_ids, bankAccountId: bank_account_id, userName: req.headers.username });
        await client.query('COMMIT');
        res.json(out);
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message, message: err.message, code: err.code });
    } finally { client.release(); }
};

// PUT /cm_bank_file_export/logs/:id/cancel { reason } — ยกเลิกไฟล์ (ปลดล็อกให้ถอยใบจ่าย/สร้างไฟล์ใหม่ได้)
const cancelLog = async (req, res) => {
    try {
        await PC.cancelFile(req.dbPool, req.params.id, req.body?.reason, req.headers.username);
        res.json({ message: 'ยกเลิกไฟล์แล้ว' });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message, message: err.message }); }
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
            SELECT g.id, g.bank_account_id, g.format_name, g.file_name, g.row_count, g.total_amount, g.created_by, g.created_at,
                   g.status, g.file_hash, g.cancel_reason, g.cancelled_by, g.cancelled_at, g.ap_payment_run_id
              FROM cm_bank_file_export_log g ${where}
             ORDER BY g.created_at DESC, g.id DESC LIMIT 200`, params);
        res.json(r.rows);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// GET /cm_bank_file_export/logs/:id — เนื้อไฟล์เดิม (ดาวน์โหลดซ้ำ)
const getLog = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureLog(client);
        const r = (await client.query(`SELECT * FROM cm_bank_file_export_log WHERE id = $1`, [req.params.id])).rows[0];
        if (!r) return res.status(404).json({ error: 'Not found' });
        r.hash_ok = !r.file_hash || PC.sha256(r.content) === r.file_hash; // เนื้อไฟล์ถูกแก้ในฐานข้อมูลหรือไม่
        res.json(r);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

module.exports = { getPayments, generateFile, getLogs, getLog, ensureLog, createBankFile, cancelLog };
