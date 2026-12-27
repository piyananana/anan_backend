// controllers/cm/cmBankOpeningBalanceController.js
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');

const ensureTable = async (client) => {
    await client.query(`
        CREATE TABLE IF NOT EXISTS cm_bank_opening_balance (
            id              SERIAL PRIMARY KEY,
            bank_account_id INT UNIQUE NOT NULL REFERENCES cm_bank_account(id),
            as_of_date      DATE NOT NULL,
            opening_balance NUMERIC(18,4) NOT NULL DEFAULT 0,
            notes           TEXT,
            created_by      VARCHAR(100),
            created_at      TIMESTAMPTZ DEFAULT NOW(),
            updated_at      TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    // opening_balance = ยอดสกุลเงินหลัก (ทุกรายงานยอดธนาคารใช้), opening_balance_fc = ยอดสกุลเงินของบัญชี —
    // การปรับมูลค่าอัตราแลกเปลี่ยนของบัญชีเงินตราต่างประเทศเริ่มจากยอดนี้ (บัญชีสกุลเงินหลักเท่ากันเสมอ)
    await client.query(`ALTER TABLE cm_bank_opening_balance ADD COLUMN IF NOT EXISTS opening_balance_fc NUMERIC(18,4)`);
    // ประวัติการสร้าง/แก้/ลบยอดยกมา (แก้/ลบต้องมีเหตุผล)
    await client.query(`
        CREATE TABLE IF NOT EXISTS cm_bank_opening_balance_log (
            id                 SERIAL PRIMARY KEY,
            bank_account_id    INT NOT NULL,
            action             VARCHAR(10) NOT NULL,
            old_as_of_date     DATE,
            old_balance        NUMERIC(18,4),
            old_balance_fc     NUMERIC(18,4),
            new_as_of_date     DATE,
            new_balance        NUMERIC(18,4),
            new_balance_fc     NUMERIC(18,4),
            reason             TEXT,
            user_name          VARCHAR(100),
            created_at         TIMESTAMPTZ DEFAULT NOW()
        )`);
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const exists = async (db, t) => (await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`])).rows[0].ok;

// ยอด GL ณ สิ้นวัน = รายการที่ผ่านแล้วในงวดของปีบัญชีที่วันที่นั้นอยู่ (รวมงวดยกยอด) — เหมือนรายงานกระทบยอดธนาคารกับ GL
const glBalanceAt = async (db, glAccountId, date) => {
    if (!glAccountId) return null;
    const r = await db.query(`
        SELECT COALESCE(SUM(l.debit_lc - l.credit_lc), 0) AS bal
          FROM gl_entry_detail l
          JOIN gl_entry_header h ON h.id = l.header_id
          JOIN gl_posting_period p ON p.id = h.period_id
         WHERE l.account_id = $1 AND h.status = 'Posted' AND h.doc_date <= $2::date
           AND p.fiscal_year_id = (SELECT fiscal_year_id FROM gl_posting_period
                                    WHERE $2::date BETWEEN period_start_date AND period_end_date ORDER BY id LIMIT 1)`,
        [glAccountId, date]);
    return r2(r.rows[0].bal);
};

// รายการเงินเข้า/ออกที่ลงวันที่ก่อนหรือตรงวันยกมา — ยอดคงเหลือฝั่ง CM ไม่นับ (utils/cmBankBalance.js) จึงต้องเตือน
const itemsBefore = async (db, bankAccountId, date, { list = false } = {}) => {
    const hasR = await exists(db, 'cm_receipt'), hasP = await exists(db, 'cm_payment');
    if (!hasR && !hasP) return list ? [] : { count: 0, amount: 0 };
    const parts = [];
    if (hasR) parts.push(`SELECT 'RECEIPT' AS type, id, to_char(receipt_date, 'YYYY-MM-DD') AS date, ar_doc_no AS doc_no, check_no,
                                 source_type, customer_name_th AS party_name, amount_lc AS amount, status
                            FROM cm_receipt WHERE bank_account_id = $1 AND status NOT IN ('Voided', 'Bounced') AND receipt_date <= $2::date`);
    if (hasP) parts.push(`SELECT 'PAYMENT', id, to_char(payment_date, 'YYYY-MM-DD'), ap_doc_no, check_no,
                                 source_type, payee_name_th, -amount_lc, status
                            FROM cm_payment WHERE bank_account_id = $1 AND status NOT IN ('Voided', 'Bounced') AND payment_date <= $2::date`);
    const sql = parts.join(' UNION ALL ');
    if (list) return (await db.query(`${sql} ORDER BY 3 DESC, 2 DESC LIMIT 500`, [bankAccountId, date])).rows
        .map(r => ({ ...r, amount: r2(r.amount) }));
    const r = (await db.query(`SELECT COUNT(*)::int AS count, COALESCE(SUM(amount), 0) AS amount FROM (${sql}) x`, [bankAccountId, date])).rows[0];
    return { count: r.count, amount: r2(r.amount) };
};

// GET — ทุกบัญชี (ธนาคาร + เงินสดย่อย) พร้อมยอดยกมา, ยอด GL ณ วันยกมา และจำนวนรายการก่อนวันยกมา
// บัญชีที่ปิดใช้งานแสดงเฉพาะที่มียอดยกมาแล้ว
const fetchRows = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureTable(client);
        const base = await getBaseCurrencyCode(client);
        const rows = (await client.query(`
            SELECT ba.id AS bank_account_id, ba.account_code AS bank_account_code,
                   ba.account_name_th AS bank_account_name, ba.account_name_en AS bank_account_name_en,
                   COALESCE(NULLIF(ba.currency_code, ''), $1) AS currency_code, ba.cm_type, ba.is_active,
                   cb.short_name AS bank_short_name, cb.bank_name_thai AS bank_name, cb.bank_name_eng AS bank_name_en,
                   ba.gl_account_id, ga.account_code AS gl_account_code,
                   ga.account_name_thai AS gl_account_name, ga.account_name_eng AS gl_account_name_en,
                   ob.id, to_char(ob.as_of_date, 'YYYY-MM-DD') AS as_of_date, ob.opening_balance, ob.opening_balance_fc,
                   ob.notes, ob.created_by, ob.created_at, ob.updated_at
              FROM cm_bank_account ba
              LEFT JOIN cm_bank_opening_balance ob ON ob.bank_account_id = ba.id
              LEFT JOIN cd_bank cb ON cb.id = ba.bank_id
              LEFT JOIN gl_account ga ON ga.id = ba.gl_account_id
             WHERE ba.is_active IS NOT FALSE OR ob.id IS NOT NULL
             ORDER BY ba.account_code`, [base])).rows;
        for (const r of rows) {
            r.has_opening = !!r.id;
            if (!r.has_opening) continue;
            r.gl_balance = await glBalanceAt(client, r.gl_account_id, r.as_of_date);
            r.gl_difference = r.gl_balance === null ? null : r2(Number(r.opening_balance) - r.gl_balance);
            const b = await itemsBefore(client, r.bank_account_id, r.as_of_date);
            r.items_before_count = b.count;
            r.items_before_amount = b.amount;
        }
        res.json(rows);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// GET /:bank_account_id/detail — รายการก่อนวันยกมา + ประวัติ
const fetchDetail = async (req, res) => {
    const id = req.params.bank_account_id;
    const client = await req.dbPool.connect();
    try {
        await ensureTable(client);
        const ob = (await client.query(`
            SELECT to_char(as_of_date, 'YYYY-MM-DD') AS as_of_date FROM cm_bank_opening_balance WHERE bank_account_id = $1`, [id])).rows[0];
        const history = (await client.query(`
            SELECT action, to_char(old_as_of_date, 'YYYY-MM-DD') AS old_as_of_date, old_balance, old_balance_fc,
                   to_char(new_as_of_date, 'YYYY-MM-DD') AS new_as_of_date, new_balance, new_balance_fc,
                   reason, user_name, created_at
              FROM cm_bank_opening_balance_log WHERE bank_account_id = $1 ORDER BY created_at DESC, id DESC`, [id])).rows;
        res.json({
            items_before: ob ? await itemsBefore(client, id, ob.as_of_date, { list: true }) : [],
            history,
        });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

const logChange = (db, row) => db.query(`
    INSERT INTO cm_bank_opening_balance_log
        (bank_account_id, action, old_as_of_date, old_balance, old_balance_fc,
         new_as_of_date, new_balance, new_balance_fc, reason, user_name)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [row.bank_account_id, row.action, row.old?.as_of_date || null, row.old?.opening_balance ?? null, row.old?.opening_balance_fc ?? null,
     row.new?.as_of_date || null, row.new?.opening_balance ?? null, row.new?.opening_balance_fc ?? null,
     row.reason || null, row.user || null]);

// PUT — สร้าง/แก้ยอดยกมา (แก้ต้องมีเหตุผล)
const upsertRow = async (req, res) => {
    const { bank_account_id, as_of_date, opening_balance, opening_balance_fc, notes } = req.body;
    const reason = String(req.body?.reason || '').trim();
    if (!bank_account_id || !as_of_date) {
        return res.status(400).json({ error: 'ต้องระบุ bank_account_id และ as_of_date' });
    }
    const userName = req.headers.username || 'system';
    const client = await req.dbPool.connect();
    try {
        await ensureTable(client);
        await client.query('BEGIN');
        const acc = (await client.query(`SELECT currency_code FROM cm_bank_account WHERE id = $1`, [bank_account_id])).rows[0];
        if (!acc) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'ไม่พบบัญชีธนาคาร' }); }
        const isBase = !acc.currency_code || acc.currency_code === await getBaseCurrencyCode(client);
        const lc = r2(opening_balance);
        const fc = isBase ? lc : Number(opening_balance_fc);
        if (!isBase && !Number.isFinite(fc)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: `กรุณาระบุยอดยกมาเป็นสกุลเงินของบัญชี (${acc.currency_code})` });
        }
        const old = (await client.query(`
            SELECT to_char(as_of_date, 'YYYY-MM-DD') AS as_of_date, opening_balance, opening_balance_fc
              FROM cm_bank_opening_balance WHERE bank_account_id = $1 FOR UPDATE`, [bank_account_id])).rows[0];
        const changed = old && (old.as_of_date !== String(as_of_date).slice(0, 10)
            || Math.abs(Number(old.opening_balance) - lc) >= 0.005
            || Math.abs(Number(old.opening_balance_fc ?? old.opening_balance) - r2(fc)) >= 0.005);
        if (changed && !reason) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'กรุณาระบุเหตุผลการแก้ไขยอดยกมา', code: 'REASON_REQUIRED' });
        }
        const r = await client.query(`
            INSERT INTO cm_bank_opening_balance
                (bank_account_id, as_of_date, opening_balance, opening_balance_fc, notes, created_by)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (bank_account_id) DO UPDATE SET
                as_of_date         = EXCLUDED.as_of_date,
                opening_balance    = EXCLUDED.opening_balance,
                opening_balance_fc = EXCLUDED.opening_balance_fc,
                notes              = EXCLUDED.notes,
                updated_at         = NOW()
            RETURNING *`,
            [bank_account_id, as_of_date, lc, fc, notes || null, userName]);
        if (!old || changed) {
            await logChange(client, {
                bank_account_id, action: old ? 'EDIT' : 'CREATE', old,
                new: { as_of_date, opening_balance: lc, opening_balance_fc: fc }, reason: reason || null, user: userName,
            });
        }
        await client.query('COMMIT');
        res.json(r.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

// DELETE /:bank_account_id  { reason } — ต้องมีเหตุผล
const deleteRow = async (req, res) => {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'กรุณาระบุเหตุผล', code: 'REASON_REQUIRED' });
    const client = await req.dbPool.connect();
    try {
        await ensureTable(client);
        await client.query('BEGIN');
        const r = await client.query(`
            DELETE FROM cm_bank_opening_balance WHERE bank_account_id = $1
            RETURNING to_char(as_of_date, 'YYYY-MM-DD') AS as_of_date, opening_balance, opening_balance_fc`,
            [req.params.bank_account_id]);
        if (!r.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'ไม่พบข้อมูล' }); }
        await logChange(client, {
            bank_account_id: req.params.bank_account_id, action: 'DELETE', old: r.rows[0], reason,
            user: req.headers.username || 'system',
        });
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

module.exports = { fetchRows, fetchDetail, upsertRow, deleteRow, ensureTable };
