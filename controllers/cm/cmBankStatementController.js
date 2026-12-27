// controllers/cm/cmBankStatementController.js
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ymd } = require('../../utils/dateUtil');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { ensureReconcileColumns } = require('../../utils/cmBankItems');

const ensureTables = async (client) => {
    await client.query(`
        CREATE TABLE IF NOT EXISTS cm_bank_statement (
            id                  SERIAL PRIMARY KEY,
            bank_account_id     INTEGER       REFERENCES cm_bank_account(id),
            statement_date_from DATE          NOT NULL,
            statement_date_to   DATE          NOT NULL,
            opening_balance     NUMERIC(18,4) NOT NULL DEFAULT 0,
            closing_balance     NUMERIC(18,4) NOT NULL DEFAULT 0,
            currency_code       VARCHAR(10)   NOT NULL DEFAULT 'THB',
            status              VARCHAR(20)   NOT NULL DEFAULT 'Draft',
            file_name           VARCHAR(200),
            notes               TEXT,
            created_by          INTEGER,
            created_at          TIMESTAMP DEFAULT NOW(),
            updated_at          TIMESTAMP DEFAULT NOW()
        )`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS cm_bank_statement_line (
            id                  SERIAL PRIMARY KEY,
            statement_id        INTEGER       NOT NULL REFERENCES cm_bank_statement(id) ON DELETE CASCADE,
            line_date           DATE          NOT NULL,
            description         TEXT,
            withdrawal_amount   NUMERIC(18,4) NOT NULL DEFAULT 0,
            deposit_amount      NUMERIC(18,4) NOT NULL DEFAULT 0,
            balance             NUMERIC(18,4) NOT NULL DEFAULT 0,
            reference           VARCHAR(200),
            is_reconciled       BOOLEAN       NOT NULL DEFAULT FALSE,
            reconcile_date      DATE,
            cm_record_type      VARCHAR(20),
            cm_record_id        INTEGER,
            created_at          TIMESTAMP DEFAULT NOW()
        )`);
    // ธุรกรรม CM ร่างที่สร้างจากบรรทัดนี้ด้วยปุ่ม "บันทึกค่าธรรมเนียม" ในหน้ากระทบยอด (กันสร้างซ้ำ)
    await client.query(`ALTER TABLE cm_bank_statement_line ADD COLUMN IF NOT EXISTS fee_cm_transaction_id INTEGER`);
};

// ยอดรวมจากบรรทัด: จำนวนรายการ, กระทบยอดแล้ว, ฝาก, ถอน — ผลต่าง = ยกมา + ฝาก − ถอน − ยอดปิด (ต้องเป็น 0 จึงยืนยันได้)
const BASE_SELECT = `
    SELECT s.*,
           ba.account_code    AS bank_account_code,
           ba.account_name_th AS bank_account_name,
           ba.account_name_en AS bank_account_name_en,
           ba.currency_code   AS account_currency_code,
           cb.bank_name_thai  AS bank_name,
           cb.short_name      AS bank_short_name,
           ls.line_count, ls.reconciled_count, ls.total_deposit, ls.total_withdrawal,
           ROUND(s.opening_balance + ls.total_deposit - ls.total_withdrawal - s.closing_balance, 2) AS difference
    FROM cm_bank_statement s
    LEFT JOIN cm_bank_account ba ON ba.id = s.bank_account_id
    LEFT JOIN cd_bank         cb ON cb.id = ba.bank_id
    LEFT JOIN LATERAL (
        SELECT COUNT(*)::int                                   AS line_count,
               COUNT(*) FILTER (WHERE l.is_reconciled)::int    AS reconciled_count,
               COALESCE(SUM(l.deposit_amount), 0)              AS total_deposit,
               COALESCE(SUM(l.withdrawal_amount), 0)           AS total_withdrawal
          FROM cm_bank_statement_line l WHERE l.statement_id = s.id) ls ON TRUE
`;

// Bank Statement ไม่มีรายการบัญชี — ใช้จับคู่กระทบยอดกับรายการรับ/จ่ายผ่านธนาคาร (เฉพาะสถานะ Confirmed)
// - ยืนยัน: ต้องมีรายการ, ยกมา + ฝาก − ถอน = ยอดปิด และช่วงวันที่ไม่ซ้อนกับ Statement อื่นที่ยืนยันแล้วของบัญชีเดียวกัน
//   (ยอดยกมาไม่ตรงกับยอดปิดของ Statement ก่อนหน้า = เตือนเท่านั้น)
// - ถอยเป็นร่าง (Confirmed → Draft) / ยกเลิก (Confirmed → Voided): ต้องไม่มีบรรทัดที่กระทบยอดแล้ว
//   ไม่เช่นนั้นรายการรับ/จ่ายจะยังกระทบยอดอยู่กับ Statement ที่ใช้ไม่ได้แล้ว
// - ลบ: เฉพาะร่าง เก็บไว้ด้วยสถานะ Deleted (ไม่แสดงในรายการ เว้นแต่เลือกสถานะ Deleted)
// ทุกการกระทำต้องมีเหตุผล บันทึกที่ sa_document_reverse_log
const STMT_INFO_SQL = `
    SELECT s.id, s.status, s.bank_account_id, s.statement_date_from, s.statement_date_to, ba.account_code,
           s.opening_balance, s.closing_balance,
           (SELECT COUNT(*)::int FROM cm_bank_statement_line l WHERE l.statement_id = s.id) AS line_count,
           (SELECT COUNT(*)::int FROM cm_bank_statement_line l
             WHERE l.statement_id = s.id AND l.is_reconciled = TRUE) AS reconciled_count,
           (SELECT ROUND(s.opening_balance + COALESCE(SUM(l.deposit_amount - l.withdrawal_amount), 0) - s.closing_balance, 2)
              FROM cm_bank_statement_line l WHERE l.statement_id = s.id) AS difference,
           (SELECT string_agg(to_char(o.statement_date_from, 'DD/MM/YYYY') || '-' || to_char(o.statement_date_to, 'DD/MM/YYYY'), ', ')
              FROM cm_bank_statement o
             WHERE o.bank_account_id = s.bank_account_id AND o.id <> s.id AND o.status = 'Confirmed'
               AND o.statement_date_from <= s.statement_date_to AND o.statement_date_to >= s.statement_date_from) AS overlaps
      FROM cm_bank_statement s
      LEFT JOIN cm_bank_account ba ON ba.id = s.bank_account_id
     WHERE s.id = $1`;

const getReverseBlock = (r) => {
    if (r.status !== 'Confirmed') return { code: 'NOT_CONFIRMED' };
    if (r.reconciled_count > 0) return { code: 'RECONCILED', ref: String(r.reconciled_count) };
    return null;
};
const getVoidBlock = getReverseBlock;
const getDeleteBlock = (r) => {
    if (r.status !== 'Draft') return { code: 'NOT_DRAFT' };
    if (r.reconciled_count > 0) return { code: 'RECONCILED', ref: String(r.reconciled_count) };
    return null;
};
const getConfirmBlock = (r) => {
    if (r.status !== 'Draft') return { code: 'NOT_DRAFT_CONFIRM' };
    if (!r.line_count) return { code: 'NO_LINES' };
    if (Math.abs(Number(r.difference) || 0) >= 0.005) return { code: 'DIFFERENCE', ref: Number(r.difference).toFixed(2) };
    if (r.overlaps) return { code: 'OVERLAP', ref: r.overlaps };
    return null;
};

const BLOCK_MESSAGES = {
    NOT_CONFIRMED:     'ทำได้เฉพาะ Statement ที่ยืนยันแล้ว (ร่างให้ลบแทน)',
    NOT_DRAFT:         'ลบได้เฉพาะร่าง (ที่ยืนยันแล้วให้ถอยเป็นร่างก่อน)',
    NOT_DRAFT_CONFIRM: 'ยืนยันได้เฉพาะร่าง',
    RECONCILED:        'มีรายการที่กระทบยอดแล้ว กรุณายกเลิกการกระทบยอดก่อน',
    NO_LINES:          'Statement ยังไม่มีรายการ',
    DIFFERENCE:        'ยอดยกมา + ฝาก − ถอน ไม่เท่ากับยอดปิด ผลต่าง',
    OVERLAP:           'ช่วงวันที่ซ้อนกับ Statement ที่ยืนยันแล้ว',
};
const blockError = (res, b) => res.status(400).json({
    error: BLOCK_MESSAGES[b.code] + (b.ref ? ` (${b.ref})` : ''), code: b.code, ref: b.ref || null });

const stmtDocNo = (r) => `${r.account_code || ''} ${ymd(r.statement_date_from)}~${ymd(r.statement_date_to)}`.trim();
const reasonOf = (req) => (req.body?.reason || '').trim();
const userIdOf = (req) => req.headers['userid'] || null;

// เปลี่ยนสถานะพร้อมตรวจเงื่อนไข + บันทึกประวัติ (ใช้ร่วม ถอย / ยกเลิก / ลบ)
const changeStatus = async (req, res, { getBlock, toStatus, logStatus }) => {
    const { id } = req.params;
    const reason = reasonOf(req);
    if (!reason) return res.status(400).json({ error: 'กรุณาระบุเหตุผล' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureTables(client);
        await client.query(`SELECT id FROM cm_bank_statement WHERE id = $1 FOR UPDATE`, [id]);
        const info = (await client.query(STMT_INFO_SQL, [id])).rows[0];
        if (!info) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Not found' }); }
        const b = getBlock(info);
        if (b) { await client.query('ROLLBACK'); return blockError(res, b); }
        await client.query(`UPDATE cm_bank_statement SET status = $1, updated_at = NOW() WHERE id = $2`, [toStatus, id]);
        await logReverse(client, {
            sysModule: '81', tableName: 'cm_bank_statement', recordId: Number(id), docNo: stmtDocNo(info),
            fromStatus: info.status, toStatus: logStatus, reason, userId: userIdOf(req),
        });
        await client.query('COMMIT');
        res.json(await fetchById(client, id));
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

// Statement ที่ยืนยันแล้วก่อนหน้า (ของบัญชีเดียวกัน สิ้นสุดก่อนวันเริ่ม) — ยอดปิดควรเท่ากับยอดยกมาของฉบับนี้
const prevStatement = async (db, bankAccountId, dateFrom, excludeId = null) => (await db.query(`
    SELECT id, to_char(statement_date_to, 'YYYY-MM-DD') AS statement_date_to, closing_balance
      FROM cm_bank_statement
     WHERE bank_account_id = $1 AND status = 'Confirmed' AND statement_date_to < $2::date
       AND ($3::int IS NULL OR id <> $3)
     ORDER BY statement_date_to DESC, id DESC LIMIT 1`, [bankAccountId, dateFrom, excludeId])).rows[0] || null;

const fetchById = async (db, id) => {
    const row = (await db.query(`${BASE_SELECT} WHERE s.id = $1`, [id])).rows[0];
    if (!row) return null;
    const info = (await db.query(STMT_INFO_SQL, [id])).rows[0];
    const prev = row.bank_account_id ? await prevStatement(db, row.bank_account_id, ymd(row.statement_date_from), Number(id)) : null;
    const cb = getConfirmBlock(info);
    return {
        ...row,
        overlaps: info.overlaps || null,
        prev_statement_id: prev?.id || null,
        prev_statement_date_to: prev?.statement_date_to || null,
        prev_closing_balance: prev ? prev.closing_balance : null,
        reverse_block: getReverseBlock(info)?.code || null,
        void_block: getVoidBlock(info)?.code || null,
        delete_block: getDeleteBlock(info)?.code || null,
        confirm_block: cb?.code || null,
        confirm_block_ref: cb?.ref || null,
        reverse_history: await getReverseHistory(db, 'cm_bank_statement', Number(id)),
    };
};

// GET list
const fetchRows = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const { bank_account_id, status, date_from, date_to } = req.query;
        let where = 'WHERE 1=1';
        const params = [];
        let pi = 1;
        if (bank_account_id)             { where += ` AND s.bank_account_id = $${pi++}`;    params.push(bank_account_id); }
        if (status && status !== 'All')  { where += ` AND s.status = $${pi++}`;             params.push(status); }
        else                             { where += ` AND s.status <> 'Deleted'`; }
        if (date_from)                   { where += ` AND s.statement_date_to >= $${pi++}`; params.push(date_from); }
        if (date_to)                     { where += ` AND s.statement_date_from <= $${pi++}`; params.push(date_to); }
        const result = await client.query(
            `${BASE_SELECT} ${where} ORDER BY s.statement_date_from DESC, s.id DESC`, params);
        res.json(result.rows);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// GET one
const fetchRow = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const row = await fetchById(client, req.params.id);
        if (!row) return res.status(404).json({ error: 'Not found' });
        res.json(row);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// GET lines for a statement — matched_docs = เอกสารที่จับคู่กับบรรทัดนี้ (หนึ่งบรรทัดจับคู่ได้หลายเอกสาร)
const fetchLines = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        await ensureReconcileColumns(client);
        const result = await client.query(`
            SELECT l.*,
                   ft.doc_no AS fee_doc_no, ft.status AS fee_doc_status,
                   COALESCE((SELECT json_agg(m ORDER BY m.date, m.id) FROM (
                       SELECT 'RECEIPT' AS type, r.id, r.receipt_date AS date, r.ar_doc_no AS doc_no, r.check_no
                         FROM cm_receipt r WHERE r.statement_line_id = l.id
                       UNION ALL
                       SELECT 'PAYMENT', p.id, p.payment_date, p.ap_doc_no, p.check_no
                         FROM cm_payment p WHERE p.statement_line_id = l.id) m), '[]'::json) AS matched_docs
              FROM cm_bank_statement_line l
              LEFT JOIN cm_transaction ft ON ft.id = l.fee_cm_transaction_id
             WHERE l.statement_id = $1 ORDER BY l.line_date, l.id`,
            [req.params.id]).catch(async (e) => {
                if (e.code !== '42P01') throw e; // ฐานข้อมูลที่ยังไม่มี cm_transaction
                return client.query(`SELECT l.*, '[]'::json AS matched_docs FROM cm_bank_statement_line l
                                      WHERE l.statement_id = $1 ORDER BY l.line_date, l.id`, [req.params.id]);
            });
        res.json(result.rows);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// POST create statement header
const createRow = async (req, res) => {
    const body = req.body;
    const userName = req.headers['username'] || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureTables(client);
        const userRes = await client.query(
            `SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`, [userName]);
        const createdBy = userRes.rows[0]?.id || null;
        const acc = body.bank_account_id
            ? (await client.query(`SELECT currency_code FROM cm_bank_account WHERE id = $1`, [body.bank_account_id])).rows[0] : null;
        const result = await client.query(`
            INSERT INTO cm_bank_statement
                (bank_account_id, statement_date_from, statement_date_to,
                 opening_balance, closing_balance, currency_code, file_name, notes, created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            RETURNING id`,
            [
                body.bank_account_id || null,
                body.statement_date_from,
                body.statement_date_to,
                body.opening_balance || 0,
                body.closing_balance || 0,
                acc?.currency_code || body.currency_code || await getBaseCurrencyCode(client),
                body.file_name      || null,
                body.notes          || null,
                createdBy,
            ]);
        await client.query('COMMIT');
        res.status(201).json(await fetchById(client, result.rows[0].id));
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

// PUT update header (Draft only)
const updateRow = async (req, res) => {
    const { id } = req.params;
    const body = req.body;
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const result = await client.query(`
            UPDATE cm_bank_statement
            SET statement_date_from = $1, statement_date_to = $2,
                opening_balance     = $3, closing_balance   = $4,
                notes               = $5, updated_at        = NOW()
            WHERE id = $6 AND status = 'Draft'
            RETURNING id`,
            [
                body.statement_date_from, body.statement_date_to,
                body.opening_balance || 0, body.closing_balance || 0,
                body.notes || null, id,
            ]);
        if (result.rows.length === 0)
            return res.status(400).json({ error: 'ไม่สามารถแก้ไขได้ หรือสถานะไม่ใช่ Draft' });
        res.json(await fetchById(client, id));
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// PUT confirm: Draft → Confirmed (ตรวจผลต่าง/ช่วงวันที่ซ้อน — เดิมยืนยันได้เสมอ)
const confirmRow = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureTables(client);
        // ล็อก Statement ทุกฉบับของบัญชีนี้ — กันสองฉบับที่ช่วงวันที่ซ้อนกันถูกยืนยันพร้อมกัน
        await client.query(`
            SELECT id FROM cm_bank_statement
             WHERE bank_account_id = (SELECT bank_account_id FROM cm_bank_statement WHERE id = $1) FOR UPDATE`, [id]);
        const info = (await client.query(STMT_INFO_SQL, [id])).rows[0];
        if (!info) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Not found' }); }
        const b = getConfirmBlock(info);
        if (b) { await client.query('ROLLBACK'); return blockError(res, b); }
        await client.query(`UPDATE cm_bank_statement SET status = 'Confirmed', updated_at = NOW() WHERE id = $1`, [id]);
        await client.query('COMMIT');
        res.json(await fetchById(client, id));
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

// PUT reverse: Confirmed → Draft
const reverseRow = (req, res) => changeStatus(req, res, { getBlock: getReverseBlock, toStatus: 'Draft', logStatus: 'Draft' });

// PUT void: Confirmed → Voided
const voidRow = (req, res) => changeStatus(req, res, { getBlock: getVoidBlock, toStatus: 'Voided', logStatus: 'Void' });

// DELETE: ร่างเท่านั้น — เก็บไว้ด้วยสถานะ Deleted พร้อมบรรทัดรายการ
const deleteRow = (req, res) => changeStatus(req, res, { getBlock: getDeleteBlock, toStatus: 'Deleted', logStatus: 'Deleted' });

// POST add one line (ร่างเท่านั้น — ที่ยืนยันแล้วให้ถอยเป็นร่างก่อน)
const addLine = async (req, res) => {
    const { id } = req.params;
    const body = req.body;
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const sRes = await client.query(`SELECT status FROM cm_bank_statement WHERE id = $1`, [id]);
        if (sRes.rows.length === 0) return res.status(404).json({ error: 'Statement not found' });
        if (sRes.rows[0].status !== 'Draft')
            return res.status(400).json({ error: 'เพิ่มรายการได้เฉพาะ Statement ที่เป็นร่าง' });
        const result = await client.query(`
            INSERT INTO cm_bank_statement_line
                (statement_id, line_date, description, withdrawal_amount, deposit_amount, balance, reference)
            VALUES ($1,$2,$3,$4,$5,$6,$7)
            RETURNING *`,
            [
                id,
                body.line_date,
                body.description       || null,
                body.withdrawal_amount || 0,
                body.deposit_amount    || 0,
                body.balance           || 0,
                body.reference         || null,
            ]);
        res.status(201).json(result.rows[0]);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// PUT update one line (statement must be Draft)
const updateLine = async (req, res) => {
    const { lineId } = req.params;
    const body = req.body;
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const result = await client.query(`
            UPDATE cm_bank_statement_line l
            SET line_date         = $1, description       = $2,
                withdrawal_amount = $3, deposit_amount    = $4,
                balance           = $5, reference         = $6
            FROM cm_bank_statement s
            WHERE l.id = $7 AND l.statement_id = s.id AND s.status = 'Draft'
            RETURNING l.*`,
            [
                body.line_date,
                body.description       || null,
                body.withdrawal_amount || 0,
                body.deposit_amount    || 0,
                body.balance           || 0,
                body.reference         || null,
                lineId,
            ]);
        if (result.rows.length === 0)
            return res.status(400).json({ error: 'ไม่สามารถแก้ไขได้ หรือ Statement ไม่ใช่ Draft' });
        res.json(result.rows[0]);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// DELETE one line (statement must be Draft)
const deleteLine = async (req, res) => {
    const { lineId } = req.params;
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const result = await client.query(`
            DELETE FROM cm_bank_statement_line l
            USING cm_bank_statement s
            WHERE l.id = $1 AND l.statement_id = s.id AND s.status = 'Draft'
            RETURNING l.id`, [lineId]);
        if (result.rows.length === 0)
            return res.status(400).json({ error: 'ลบได้เฉพาะ Draft เท่านั้น' });
        res.json({ message: 'Deleted' });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

module.exports = {
    fetchRows, fetchRow, fetchLines,
    createRow, updateRow, confirmRow, reverseRow, voidRow, deleteRow,
    addLine, updateLine, deleteLine,
    ensureTables, prevStatement,
};
