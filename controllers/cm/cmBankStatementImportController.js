// controllers/cm/cmBankStatementImportController.js
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ymd } = require('../../utils/dateUtil');
const { ensureTables, prevStatement } = require('./cmBankStatementController');

// รูปแบบไฟล์ที่ใช้ล่าสุดของแต่ละบัญชี (แถวหัว/ท้าย, รูปแบบวันที่, คอลัมน์) — settings เป็น JSON ที่หน้าจอกำหนดเอง
const ensureProfileTable = async (db) => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS cm_bank_statement_import_profile (
            id              SERIAL PRIMARY KEY,
            bank_account_id INTEGER UNIQUE NOT NULL REFERENCES cm_bank_account(id),
            settings        JSONB NOT NULL DEFAULT '{}'::jsonb,
            updated_by      VARCHAR(100),
            updated_at      TIMESTAMP DEFAULT NOW()
        )`);
};

const saveProfile = (db, bankAccountId, settings, userName) => db.query(`
    INSERT INTO cm_bank_statement_import_profile (bank_account_id, settings, updated_by)
    VALUES ($1, $2::jsonb, $3)
    ON CONFLICT (bank_account_id) DO UPDATE SET settings = EXCLUDED.settings, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [bankAccountId, JSON.stringify(settings || {}), userName || null]);

// GET /cm_bank_statement_import/profile/:bank_account_id
const getProfile = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureProfileTable(client);
        const r = (await client.query(`
            SELECT settings, updated_by, updated_at FROM cm_bank_statement_import_profile WHERE bank_account_id = $1`,
            [req.params.bank_account_id])).rows[0];
        res.json(r || null);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const dupKey = (date, wd, dep, ref) => `${date}|${r2(wd).toFixed(2)}|${r2(dep).toFixed(2)}|${String(ref || '').trim().toUpperCase()}`;

// ตรวจไฟล์ก่อนนำเข้า (ใช้ทั้งปุ่มตรวจและตอนนำเข้าจริง):
// - INVALID: ไม่มีวันที่ / ไม่มียอด / มีทั้งฝากและถอน / ยอดติดลบ — ไม่นำเข้า
// - DUPLICATE: วันที่ + ถอน + ฝาก + เลขอ้างอิงเดียวกับบรรทัดใน Statement อื่นของบัญชีนี้ (ไม่นับที่ยกเลิก/ลบ)
//   นับตามจำนวน — ไฟล์มีสองแถวเหมือนกันแต่ระบบมีหนึ่ง จะซ้ำแค่หนึ่ง — ไม่นำเข้า
// - BALANCE: ยอดคงเหลือในไฟล์ไม่เท่ากับ ยอดก่อนหน้า + ฝาก − ถอน (เตือน แล้วนับต่อจากยอดในไฟล์) — นำเข้า
const analyze = async (db, body) => {
    const bankAccountId = Number(body.bank_account_id);
    const lines = (Array.isArray(body.lines) ? body.lines : []).map((l, i) => ({
        index: i,
        line_date: l.line_date ? String(l.line_date).slice(0, 10) : null,
        description: l.description || '',
        reference: l.reference || null,
        withdrawal_amount: r2(l.withdrawal_amount),
        deposit_amount: r2(l.deposit_amount),
        balance: num(l.balance),
    }));
    const dates = lines.map(l => l.line_date).filter(Boolean).sort();
    const dateFrom = body.date_from || dates[0] || null;
    const dateTo = body.date_to || dates[dates.length - 1] || dateFrom;

    // ยอดยกมา: ตามที่ระบุ, ไม่ระบุ = ยอดคงเหลือแถวแรก − ฝาก + ถอน
    let opening = num(body.opening_balance);
    const first = lines.find(l => l.line_date);
    if (opening === null) opening = first && first.balance !== null ? r2(first.balance - first.deposit_amount + first.withdrawal_amount) : 0;

    // บรรทัดที่มีอยู่แล้วในช่วงวันที่ของไฟล์
    const existing = new Map();
    if (dates.length) {
        const rows = (await db.query(`
            SELECT to_char(l.line_date, 'YYYY-MM-DD') AS d, l.withdrawal_amount, l.deposit_amount, l.reference,
                   s.id AS statement_id, to_char(s.statement_date_from, 'DD/MM/YYYY') || '-' || to_char(s.statement_date_to, 'DD/MM/YYYY') AS label
              FROM cm_bank_statement_line l JOIN cm_bank_statement s ON s.id = l.statement_id
             WHERE s.bank_account_id = $1 AND s.status NOT IN ('Voided', 'Deleted')
               AND l.line_date BETWEEN $2::date AND $3::date`, [bankAccountId, dates[0], dates[dates.length - 1]])).rows;
        for (const r of rows) {
            const k = dupKey(r.d, r.withdrawal_amount, r.deposit_amount, r.reference);
            if (!existing.has(k)) existing.set(k, []);
            existing.get(k).push(r);
        }
    }

    let running = opening;
    const out = [];
    for (const l of lines) {
        const res = { index: l.index, status: 'OK', expected_balance: null, message: null };
        if (!l.line_date) Object.assign(res, { status: 'INVALID', message: 'NO_DATE' });
        else if (l.withdrawal_amount < 0 || l.deposit_amount < 0) Object.assign(res, { status: 'INVALID', message: 'NEGATIVE' });
        else if (!l.withdrawal_amount && !l.deposit_amount) Object.assign(res, { status: 'INVALID', message: 'NO_AMOUNT' });
        else if (l.withdrawal_amount && l.deposit_amount) Object.assign(res, { status: 'INVALID', message: 'BOTH_AMOUNTS' });
        if (res.status !== 'INVALID') {
            running = r2(running + l.deposit_amount - l.withdrawal_amount);
            if (l.balance !== null && Math.abs(running - l.balance) >= 0.005) {
                Object.assign(res, { status: 'BALANCE', expected_balance: running });
                running = r2(l.balance);
            }
            const hits = existing.get(dupKey(l.line_date, l.withdrawal_amount, l.deposit_amount, l.reference));
            if (hits && hits.length) {
                const h = hits.shift();
                Object.assign(res, { status: 'DUPLICATE', dup_statement_id: h.statement_id, dup_statement_label: h.label });
            }
        }
        out.push(res);
    }

    const valid = lines.filter((l, i) => out[i].status !== 'INVALID');
    const lastBal = [...valid].reverse().find(l => l.balance !== null);
    const closing = valid.length && valid[valid.length - 1].balance !== null ? r2(valid[valid.length - 1].balance) : running;
    const dep = r2(valid.reduce((t, l) => t + l.deposit_amount, 0));
    const wd = r2(valid.reduce((t, l) => t + l.withdrawal_amount, 0));

    const prev = dateFrom ? await prevStatement(db, bankAccountId, dateFrom) : null;
    // Statement ฉบับแรกของบัญชี: เทียบกับยอดยกมาธนาคาร (สกุลเงินของบัญชี) + เตือนรายการก่อน/วันเดียวกับวันที่ยอดยกมา (2027-01-02)
    let cmOpening = null;
    if (!prev) {
        cmOpening = (await db.query(`
            SELECT to_char(o.as_of_date, 'YYYY-MM-DD') AS as_of_date,
                   COALESCE(o.opening_balance_fc, o.opening_balance)::float AS balance
              FROM cm_bank_opening_balance o WHERE o.bank_account_id = $1`, [bankAccountId]).catch(() => ({ rows: [] }))).rows[0] || null;
    }
    const beforeOpening = cmOpening ? valid.filter(l => ymd(l.line_date) <= cmOpening.as_of_date).length : 0;
    const overlaps = dateFrom ? (await db.query(`
        SELECT id, status, to_char(statement_date_from, 'YYYY-MM-DD') AS statement_date_from,
               to_char(statement_date_to, 'YYYY-MM-DD') AS statement_date_to
          FROM cm_bank_statement
         WHERE bank_account_id = $1 AND status IN ('Draft', 'Confirmed')
           AND statement_date_from <= $3::date AND statement_date_to >= $2::date
         ORDER BY statement_date_from`, [bankAccountId, dateFrom, dateTo])).rows : [];

    return {
        lines: out, parsed: lines,
        summary: {
            date_from: dateFrom, date_to: dateTo,
            opening_balance: r2(opening), closing_balance: closing,
            has_balance: !!lastBal,
            total_deposit: dep, total_withdrawal: wd,
            deposit_count: valid.filter(l => l.deposit_amount).length,
            withdrawal_count: valid.filter(l => l.withdrawal_amount).length,
            difference: r2(opening + dep - wd - closing),
            ok_count: out.filter(x => x.status === 'OK').length,
            duplicate_count: out.filter(x => x.status === 'DUPLICATE').length,
            balance_break_count: out.filter(x => x.status === 'BALANCE').length,
            invalid_count: out.filter(x => x.status === 'INVALID').length,
            prev_statement_id: prev?.id || null,
            prev_statement_date_to: prev?.statement_date_to || null,
            prev_closing_balance: prev ? r2(prev.closing_balance) : null,
            opening_matches_prev: prev ? Math.abs(r2(prev.closing_balance) - r2(opening)) < 0.005 : null,
            cm_opening_as_of: cmOpening?.as_of_date || null,
            cm_opening_balance: cmOpening ? r2(cmOpening.balance) : null,
            opening_matches_cm: cmOpening ? Math.abs(r2(cmOpening.balance) - r2(opening)) < 0.005 : null,
            lines_before_cm_opening: beforeOpening,
            overlaps,
        },
    };
};

const validateBody = (body) => {
    if (!body?.bank_account_id) return 'ต้องระบุ bank_account_id';
    if (!Array.isArray(body.lines) || body.lines.length === 0) return 'ต้องมีข้อมูล lines อย่างน้อย 1 รายการ';
    return null;
};

// POST /cm_bank_statement_import/check — ตรวจอย่างเดียว ไม่บันทึก
const checkImport = async (req, res) => {
    const msg = validateBody(req.body);
    if (msg) return res.status(400).json({ error: msg });
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const a = await analyze(client, req.body);
        res.json({ summary: a.summary, lines: a.lines });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// POST /cm_bank_statement_import — สร้าง Statement ร่างจากแถวที่ผ่าน (ข้ามแถวซ้ำ/ไม่ถูกต้อง) + จำรูปแบบไฟล์ของบัญชี
// Body: { bank_account_id, date_from?, date_to?, opening_balance?, file_name?, notes?, profile?,
//         lines: [{ line_date, description, reference, withdrawal_amount, deposit_amount, balance }] }
// แถวซ้ำต่อเนื่องจากต้นไฟล์ (ไฟล์ทับช่วงของ Statement ก่อนหน้า) = เริ่ม Statement หลังแถวเหล่านั้น:
// ยอดยกมา = ยอดคงเหลือหลังแถวซ้ำสุดท้าย, วันเริ่ม = วันที่ของแถวแรกที่นำเข้า
const importStatement = async (req, res) => {
    const msg = validateBody(req.body);
    if (msg) return res.status(400).json({ error: msg });
    const body = req.body;
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureTables(client);
        await ensureProfileTable(client);
        const acc = (await client.query(`SELECT id, currency_code, is_active, cm_type FROM cm_bank_account WHERE id = $1`, [body.bank_account_id])).rows[0];
        if (!acc) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'ไม่พบบัญชีธนาคาร' }); }
        // Statement มีเฉพาะบัญชีธนาคารที่ใช้งานอยู่ (ไม่ใช่เงินสด/เงินสดย่อย) — 2027-01-02
        if (acc.is_active === false || (acc.cm_type && acc.cm_type !== 'BANK')) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: acc.is_active === false ? 'บัญชีธนาคารนี้ปิดใช้งานอยู่' : 'บัญชีนี้ไม่ใช่บัญชีธนาคาร (เงินสด/เงินสดย่อย) — นำเข้า Statement ไม่ได้' });
        }
        // กันนำเข้าไฟล์เดียวกันพร้อมกันสองครั้ง (การตรวจรายการซ้ำอ่านจากบรรทัดที่มีอยู่)
        await client.query(`SELECT id FROM cm_bank_account WHERE id = $1 FOR UPDATE`, [acc.id]);
        const a = await analyze(client, body);
        const take = a.parsed.filter((l, i) => !['DUPLICATE', 'INVALID'].includes(a.lines[i].status));
        if (!take.length) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'ไม่มีรายการที่นำเข้าได้ (ทุกแถวซ้ำกับ Statement เดิมหรือไม่ถูกต้อง)', code: 'NOTHING_TO_IMPORT' });
        }
        let opening = a.summary.opening_balance;
        let dateFrom = a.summary.date_from;
        let lead = 0;
        while (lead < a.lines.length && ['DUPLICATE', 'INVALID'].includes(a.lines[lead].status)) lead++;
        const leadDup = a.lines.slice(0, lead).filter(x => x.status === 'DUPLICATE').length;
        if (leadDup > 0) {
            for (let i = 0; i < lead; i++) {
                const l = a.parsed[i];
                if (a.lines[i].status === 'INVALID') continue;
                opening = l.balance !== null ? r2(l.balance) : r2(opening + l.deposit_amount - l.withdrawal_amount);
            }
            dateFrom = take[0].line_date;
        }
        const userRes = userName
            ? await client.query(`SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`, [userName]) : { rows: [] };
        const stmtId = (await client.query(`
            INSERT INTO cm_bank_statement
                (bank_account_id, statement_date_from, statement_date_to, opening_balance, closing_balance,
                 currency_code, file_name, notes, status, created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Draft',$9) RETURNING id`,
            [acc.id, dateFrom, a.summary.date_to, opening, a.summary.closing_balance,
             acc.currency_code || 'THB', body.file_name || null,
             body.notes || `Import ${ymd(dateFrom)} ~ ${ymd(a.summary.date_to)}`, userRes.rows[0]?.id || null])).rows[0].id;
        let run = r2(opening); // ไฟล์ไม่มีคอลัมน์ยอดคงเหลือ = เก็บยอดคงเหลือสะสม (เดิมเก็บ 0)
        for (const l of take) {
            run = l.balance !== null ? r2(l.balance) : r2(run + l.deposit_amount - l.withdrawal_amount);
            await client.query(`
                INSERT INTO cm_bank_statement_line
                    (statement_id, line_date, description, withdrawal_amount, deposit_amount, balance, reference)
                VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                [stmtId, l.line_date, l.description, l.withdrawal_amount, l.deposit_amount,
                 run, l.reference]);
        }
        if (body.profile) await saveProfile(client, acc.id, body.profile, userName);
        await client.query('COMMIT');
        res.json({
            success: true, statement_id: stmtId,
            lines_imported: take.length,
            duplicates_skipped: a.summary.duplicate_count,
            invalid_skipped: a.summary.invalid_count,
            opening_balance: opening, date_from: dateFrom,
        });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

module.exports = { importStatement, checkImport, getProfile };
