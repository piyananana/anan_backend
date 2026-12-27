// controllers/cm/cmBankFxRevaluationController.js
// ปรับมูลค่าอัตราแลกเปลี่ยนเงินฝาก/เงินสดย่อยสกุลเงินต่างประเทศ (CM ส่วนที่ 4 — user 2026-12-02)
// วิธี (method):
//   CARRY     = ยกยอดต่อ: ครั้งถัดไปเริ่มคิดจากยอดหลังปรับครั้งนี้ (calcAccountBalance ใช้เป็นจุดตั้งต้น)
//   REVERSING = กลับรายการอัตโนมัติ: โพสต์รายการบัญชีกลับในวันที่ reversal_date (ต้นงวดถัดไป) — ยอด CM นับผลปรับ
//               เฉพาะช่วง revaluation_date ≤ วันที่ < reversal_date (utils/cmBankBalance.js) และไม่เป็นจุดตั้งต้นหลังกลับรายการ
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { today: todayYmd, ymd } = require('../../utils/dateUtil');
const { BASE_CURRENCY_CODE_SQL, getBaseCurrency, getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { headerDims, assertRequiredDims, assertRequiredBranch } = require('../../utils/glDims');

const ensureTables = async (client) => {
    await client.query(`
        CREATE TABLE IF NOT EXISTS cm_bank_fx_revaluation (
            id                    SERIAL PRIMARY KEY,
            revaluation_date      DATE          NOT NULL,
            description           TEXT,
            gl_doc_id             INTEGER,
            fx_gain_account_id    INTEGER,
            fx_loss_account_id    INTEGER,
            total_gain_loss       NUMERIC(18,4) NOT NULL DEFAULT 0,
            status                VARCHAR(20)   NOT NULL DEFAULT 'Draft',
            gl_entry_id           INTEGER,
            gl_doc_id_ref         INTEGER,
            gl_doc_no             VARCHAR(50),
            reversal_entry_id     INTEGER,
            created_by            INTEGER,
            created_at            TIMESTAMP DEFAULT NOW(),
            updated_at            TIMESTAMP DEFAULT NOW()
        )`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS cm_bank_fx_revaluation_line (
            id                 SERIAL PRIMARY KEY,
            revaluation_id     INTEGER NOT NULL REFERENCES cm_bank_fx_revaluation(id) ON DELETE CASCADE,
            bank_account_id    INTEGER,
            currency_code      VARCHAR(10) NOT NULL DEFAULT 'USD',
            gl_account_id      INTEGER,
            balance_fc         NUMERIC(18,4) NOT NULL DEFAULT 0,
            balance_lc_book    NUMERIC(18,4) NOT NULL DEFAULT 0,
            new_rate           NUMERIC(15,6) NOT NULL DEFAULT 1,
            balance_lc_new     NUMERIC(18,4) NOT NULL DEFAULT 0,
            fx_gain_loss       NUMERIC(18,4) NOT NULL DEFAULT 0,
            created_at         TIMESTAMP DEFAULT NOW()
        )`);
    // ยกเลิกแบบมีเหตุผล (sql/cm_bank_fx_revaluation_reverse_to_draft.sql) — reversal_entry_id = รายการกลับตอนยกเลิก
    await client.query(`
        ALTER TABLE cm_bank_fx_revaluation
            ADD COLUMN IF NOT EXISTS void_reason TEXT,
            ADD COLUMN IF NOT EXISTS voided_by VARCHAR(100),
            ADD COLUMN IF NOT EXISTS voided_at TIMESTAMP`);
    // มิติ (ใช้กับทุกบรรทัดของรายการบัญชีที่ตีราคา) — user-approved 2026-11-02
    await client.query(`
        ALTER TABLE cm_bank_fx_revaluation
            ADD COLUMN IF NOT EXISTS dim1_id INTEGER, ADD COLUMN IF NOT EXISTS dim2_id INTEGER,
            ADD COLUMN IF NOT EXISTS dim3_id INTEGER, ADD COLUMN IF NOT EXISTS dim4_id INTEGER,
            ADD COLUMN IF NOT EXISTS dim5_id INTEGER`);
    // วิธีกลับรายการอัตโนมัติ (2026-12-02): auto_reversal_entry_id = รายการกลับวันที่ reversal_date,
    // void_auto_reversal_entry_id = รายการกลับของรายการกลับ ตอนยกเลิก, kept_reversal_doc_no = เลขที่เดิมเมื่อถอยแล้วโพสต์ใหม่
    await client.query(`
        ALTER TABLE cm_bank_fx_revaluation
            ADD COLUMN IF NOT EXISTS method VARCHAR(10) NOT NULL DEFAULT 'CARRY',
            ADD COLUMN IF NOT EXISTS reversal_date DATE,
            ADD COLUMN IF NOT EXISTS auto_reversal_entry_id INTEGER,
            ADD COLUMN IF NOT EXISTS void_auto_reversal_entry_id INTEGER,
            ADD COLUMN IF NOT EXISTS kept_reversal_doc_no VARCHAR(50)`);
    // สาขาของบัญชีธนาคาร (sql/cm_bank_account_branch.sql) — รายการตีราคาลงบรรทัดที่สาขานี้
    await client.query(`ALTER TABLE cm_bank_account ADD COLUMN IF NOT EXISTS branch_id INT REFERENCES cd_branch(id)`);
};

// เลขที่เอกสาร GL: ตัวสร้างกลาง ข้ามเลขที่ใช้แล้ว (utils/docNumber.js, user 2026-11-29)
const generateGlDocNo = (client, glDocId, date) => require('../../utils/docNumber').generateDocNo(client, glDocId, date, null);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// ── ยอด FC + LC ตามบัญชี ณ วันที่ ─────────────────────────────────────────────
// จุดตั้งต้น = การปรับมูลค่าที่โพสต์แล้วครั้งล่าสุด (แบบยกยอดต่อ หรือแบบกลับรายการที่ยังไม่ถึงวันกลับรายการ)
// หรือยอดยกมาถ้าใหม่กว่า แล้วบวกรายการหลังจุดตั้งต้นถึงวันที่
const calcAccountBalance = async (client, accountId, asOfDate, excludeRevalId = null) => {
    let latestRevalQuery = `
        SELECT r.revaluation_date, l.balance_fc, l.balance_lc_new
        FROM cm_bank_fx_revaluation_line l
        JOIN cm_bank_fx_revaluation r ON r.id = l.revaluation_id
        WHERE l.bank_account_id = $1 AND r.status = 'Posted'
          AND r.revaluation_date <= $2
          AND (COALESCE(r.method, 'CARRY') <> 'REVERSING' OR r.reversal_date > $2::date)`;
    const qParams = [accountId, asOfDate];
    if (excludeRevalId) {
        latestRevalQuery += ` AND r.id != $3`;
        qParams.push(excludeRevalId);
    }
    latestRevalQuery += ` ORDER BY r.revaluation_date DESC, r.id DESC LIMIT 1`;
    const lastReval = await client.query(latestRevalQuery, qParams);
    // ยอดยกมา (cm_bank_opening_balance) — จุดเริ่มเมื่อไม่มีการปรับมูลค่าก่อนหน้า หรือวันยกมาหลังการปรับมูลค่าครั้งล่าสุด
    await require('./cmBankOpeningBalanceController').ensureTable(client);
    const ob = (await client.query(`
        SELECT ob.as_of_date, ob.opening_balance AS lc,
               COALESCE(ob.opening_balance_fc, CASE WHEN ba.currency_code = $3 THEN ob.opening_balance ELSE 0 END) AS fc
          FROM cm_bank_opening_balance ob JOIN cm_bank_account ba ON ba.id = ob.bank_account_id
         WHERE ob.bank_account_id = $1 AND ob.as_of_date <= $2`, [accountId, asOfDate, await getBaseCurrencyCode(client)])).rows[0];
    const lrRow = lastReval.rows[0];
    const obIsCheckpoint = ob && (!lrRow || new Date(ob.as_of_date) > new Date(lrRow.revaluation_date));
    const mov = (from) => client.query(`
        SELECT COALESCE(SUM(net_fc), 0) AS net_fc, COALESCE(SUM(net_lc), 0) AS net_lc
        FROM (
            SELECT amount_fc AS net_fc, amount_lc AS net_lc FROM cm_receipt
             WHERE bank_account_id = $1 AND status NOT IN ('Voided', 'Bounced') AND receipt_date <= $2 ${from ? 'AND receipt_date > $3' : ''}
            UNION ALL
            SELECT -amount_fc, -amount_lc FROM cm_payment
             WHERE bank_account_id = $1 AND status <> 'Voided' AND payment_date <= $2 ${from ? 'AND payment_date > $3' : ''}
        ) t`, from ? [accountId, asOfDate, from] : [accountId, asOfDate]).then(r => r.rows[0]);
    if (obIsCheckpoint) {
        const m = await mov(ob.as_of_date);
        return { balanceFc: Number(ob.fc) + Number(m.net_fc), balanceLcBook: Number(ob.lc) + Number(m.net_lc) };
    }
    if (lrRow) {
        const m = await mov(lrRow.revaluation_date);
        return { balanceFc: Number(lrRow.balance_fc) + Number(m.net_fc), balanceLcBook: Number(lrRow.balance_lc_new) + Number(m.net_lc) };
    }
    const m = await mov(null);
    return { balanceFc: Number(m.net_fc), balanceLcBook: Number(m.net_lc) };
};

// บัญชีเงินตราต่างประเทศที่ใช้งาน (ธนาคาร + เงินสดย่อย — เดิมเฉพาะธนาคาร)
const fcAccounts = (client) => client.query(`
    SELECT ba.id, ba.account_code, ba.account_name_th, ba.account_name_en, ba.currency_code, ba.gl_account_id, ba.cm_type,
           cb.short_name AS bank_short_name, ga.account_code AS gl_account_code
      FROM cm_bank_account ba
      LEFT JOIN cd_bank    cb ON cb.id = ba.bank_id
      LEFT JOIN gl_account ga ON ga.id = ba.gl_account_id
     WHERE ba.currency_code IS NOT NULL AND ba.currency_code <> '' AND ba.currency_code != ${BASE_CURRENCY_CODE_SQL}
       AND ba.is_active = TRUE
     ORDER BY ba.account_code`).then(r => r.rows);

// GET สกุลเงินที่มียอดคงเหลือ ณ วันที่ + อัตราเริ่มต้น (cd_currency.base_rate) และอัตราครั้งก่อน
const getOutstandingCurrencies = async (req, res) => {
    const { as_of_date } = req.query;
    if (!as_of_date) return res.status(400).json({ error: 'ต้องระบุ as_of_date' });
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const codes = new Set();
        for (const acc of await fcAccounts(client)) {
            const { balanceFc } = await calcAccountBalance(client, acc.id, as_of_date);
            if (Math.abs(balanceFc) >= 0.0001) codes.add(acc.currency_code);
        }
        if (codes.size === 0) return res.json([]);
        const rows = (await client.query(`
            SELECT c.currency_code, c.currency_name_th, c.currency_name_en, c.base_rate AS default_rate,
                   lr.new_rate AS last_rate, to_char(lr.revaluation_date, 'YYYY-MM-DD') AS last_date
              FROM cd_currency c
              LEFT JOIN LATERAL (
                  SELECT l.new_rate, r.revaluation_date FROM cm_bank_fx_revaluation_line l
                    JOIN cm_bank_fx_revaluation r ON r.id = l.revaluation_id
                   WHERE l.currency_code = c.currency_code AND r.status = 'Posted' AND r.revaluation_date <= $2::date
                   ORDER BY r.revaluation_date DESC, r.id DESC LIMIT 1) lr ON TRUE
             WHERE c.currency_code = ANY($1::text[]) ORDER BY c.currency_code`, [Array.from(codes), as_of_date])).rows;
        res.json(rows);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// ── คำนวณบรรทัด ─────────────────────────────────────────────────────────────
// ratesMap: { "USD": 35.8, ... } — คืน { lines, skipped } skipped = บัญชีที่มียอดแต่ปรับไม่ได้ (NO_GL / NO_RATE)
// (เดิมบัญชีที่ไม่ผูกบัญชี GL ถูกข้ามเงียบ ๆ)
const calcLines = async (client, revaluationDate, ratesMap, excludeRevalId = null) => {
    const lines = [], skipped = [];
    for (const acc of await fcAccounts(client)) {
        const { balanceFc, balanceLcBook } = await calcAccountBalance(client, acc.id, revaluationDate, excludeRevalId);
        if (Math.abs(balanceFc) < 0.0001) continue;
        const info = {
            bank_account_id: acc.id, bank_account_code: acc.account_code, bank_account_name: acc.account_name_th,
            bank_account_name_en: acc.account_name_en, bank_short_name: acc.bank_short_name, cm_type: acc.cm_type,
            gl_account_id: acc.gl_account_id, gl_account_code: acc.gl_account_code, currency_code: acc.currency_code,
            balance_fc: Math.round(balanceFc * 10000) / 10000, balance_lc_book: r2(balanceLcBook),
        };
        const newRate = parseFloat(ratesMap[acc.currency_code]);
        if (!acc.gl_account_id) { skipped.push({ ...info, reason: 'NO_GL' }); continue; }
        if (!newRate || newRate <= 0) { skipped.push({ ...info, reason: 'NO_RATE' }); continue; }
        const balanceLcNew = r2(balanceFc * newRate);
        lines.push({ ...info, new_rate: newRate, balance_lc_new: balanceLcNew, fx_gain_loss: r2(balanceLcNew - balanceLcBook) });
    }
    return { lines, skipped };
};

// รายการบัญชีของการปรับมูลค่า (กำไร: Dr ธนาคาร / Cr กำไร — ขาดทุน: Dr ขาดทุน / Cr ธนาคาร) — ใช้ทั้งโพสต์และแสดงตัวอย่าง
const buildJournal = (lines, gainAccId, lossAccId, revalDate, bankBranch = new Map()) => {
    const out = [];
    for (const l of lines) {
        const gl = Number(l.fx_gain_loss);
        if (Math.abs(gl) < 0.005) continue;
        const amt = r2(Math.abs(gl));
        const desc = `FX Reval ${l.currency_code} ${l.bank_account_code || ''} - ${ymd(revalDate)}`.replace(/\s+/g, ' ');
        const br = bankBranch.get(Number(l.bank_account_id)) ?? null;
        if (gl > 0) {
            out.push({ account_id: l.gl_account_id, branch_id: br, description: desc, debit_lc: amt, credit_lc: 0 });
            out.push({ account_id: gainAccId, branch_id: br, description: desc, debit_lc: 0, credit_lc: amt });
        } else {
            out.push({ account_id: lossAccId, branch_id: br, description: desc, debit_lc: amt, credit_lc: 0 });
            out.push({ account_id: l.gl_account_id, branch_id: br, description: desc, debit_lc: 0, credit_lc: amt });
        }
    }
    return out;
};

const withAccountNames = async (db, journal) => {
    const ids = [...new Set(journal.map(j => Number(j.account_id)).filter(Boolean))];
    const names = new Map(ids.length ? (await db.query(
        `SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [ids])).rows
        .map(r => [Number(r.id), r]) : []);
    return journal.map(j => {
        const a = names.get(Number(j.account_id));
        return { account_id: j.account_id, account_code: a?.account_code || null, account_name_th: a?.account_name_thai || null,
                 account_name_en: a?.account_name_eng || null, description: j.description, debit: j.debit_lc, credit: j.credit_lc };
    });
};

const BASE_SELECT = `
    SELECT r.*,
           fga.account_code    AS fx_gain_account_code,
           fga.account_name_thai AS fx_gain_account_name,
           fla.account_code    AS fx_loss_account_code,
           fla.account_name_thai AS fx_loss_account_name,
           md.doc_code         AS gl_doc_code,
           md.doc_name_thai    AS gl_doc_name,
           ar.doc_no           AS auto_reversal_doc_no,
           (SELECT COUNT(*)::int FROM cm_bank_fx_revaluation_line l WHERE l.revaluation_id = r.id) AS line_count,
           (SELECT string_agg(DISTINCT l.currency_code, ', ') FROM cm_bank_fx_revaluation_line l WHERE l.revaluation_id = r.id) AS currencies,
           (SELECT COALESCE(SUM(l.fx_gain_loss) FILTER (WHERE l.fx_gain_loss > 0), 0) FROM cm_bank_fx_revaluation_line l WHERE l.revaluation_id = r.id) AS total_gain,
           (SELECT COALESCE(SUM(l.fx_gain_loss) FILTER (WHERE l.fx_gain_loss < 0), 0) FROM cm_bank_fx_revaluation_line l WHERE l.revaluation_id = r.id) AS total_loss
    FROM cm_bank_fx_revaluation r
    LEFT JOIN gl_account fga ON fga.id = r.fx_gain_account_id
    LEFT JOIN gl_account fla ON fla.id = r.fx_loss_account_id
    LEFT JOIN sa_module_document md ON md.id = r.gl_doc_id
    LEFT JOIN gl_entry_header ar ON ar.id = r.auto_reversal_entry_id
`;

// GET list
const fetchRows = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const { status, date_from, date_to } = req.query;
        let where = 'WHERE 1=1';
        const params = [];
        let pi = 1;
        if (status && status !== 'All') { where += ` AND r.status = $${pi++}`; params.push(status); }
        else where += ` AND r.status <> 'Deleted'`;
        if (date_from)                  { where += ` AND r.revaluation_date >= $${pi++}`; params.push(date_from); }
        if (date_to)                    { where += ` AND r.revaluation_date <= $${pi++}`; params.push(date_to); }
        const result = await client.query(
            `${BASE_SELECT} ${where} ORDER BY r.revaluation_date DESC, r.id DESC`, params);
        res.json(result.rows);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// GET one + lines + journal (ตัวอย่างสำหรับร่าง / รายการจริงเมื่อโพสต์แล้ว) + บัญชีที่ปรับไม่ได้ (ร่าง)
const fetchRow = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const rRes = await client.query(`${BASE_SELECT} WHERE r.id = $1`, [req.params.id]);
        if (rRes.rows.length === 0) return res.status(404).json({ error: 'Not found' });
        const row = rRes.rows[0];
        const lRes = await client.query(`
            SELECT l.*, ba.account_code AS bank_account_code, ba.account_name_th AS bank_account_name,
                   ba.account_name_en AS bank_account_name_en, ba.cm_type,
                   cb.short_name AS bank_short_name, ga.account_code AS gl_account_code
            FROM cm_bank_fx_revaluation_line l
            LEFT JOIN cm_bank_account ba ON ba.id = l.bank_account_id
            LEFT JOIN cd_bank         cb ON cb.id = ba.bank_id
            LEFT JOIN gl_account      ga ON ga.id = l.gl_account_id
            WHERE l.revaluation_id = $1
            ORDER BY ba.account_code, l.id`,
            [req.params.id]);
        row.lines = lRes.rows;
        if (row.gl_entry_id) {
            row.journal = (await client.query(`
                SELECT d.account_id, d.description, d.debit_lc AS debit, d.credit_lc AS credit, a.account_code,
                       a.account_name_thai AS account_name_th, a.account_name_eng AS account_name_en, b.branch_code
                  FROM gl_entry_detail d LEFT JOIN gl_account a ON a.id = d.account_id LEFT JOIN cd_branch b ON b.id = d.branch_id
                 WHERE d.header_id = $1 ORDER BY d.line_no`, [row.gl_entry_id])).rows;
        } else {
            row.journal = await withAccountNames(client, buildJournal(row.lines, row.fx_gain_account_id, row.fx_loss_account_id, row.revaluation_date));
        }
        if (row.status === 'Draft') {
            const rates = Object.fromEntries(row.lines.map(l => [l.currency_code, Number(l.new_rate)]));
            row.skipped = (await calcLines(client, ymd(row.revaluation_date), rates, Number(row.id))).skipped;
        } else row.skipped = [];
        Object.assign(row, await computeRevalBlocks(client, req.params.id));
        row.reverse_history = await getReverseHistory(client, 'cm_bank_fx_revaluation', req.params.id);
        res.json(row);
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

// POST preview (no DB save) — { lines, skipped, journal }
const previewLines = async (req, res) => {
    const { revaluation_date, rates, fx_gain_account_id, fx_loss_account_id, exclude_id } = req.body;
    if (!revaluation_date || !rates)
        return res.status(400).json({ error: 'ต้องระบุ revaluation_date และ rates' });
    const client = await req.dbPool.connect();
    try {
        await ensureTables(client);
        const r = await calcLines(client, revaluation_date, rates, exclude_id ? Number(exclude_id) : null);
        const journal = await withAccountNames(client, buildJournal(r.lines, fx_gain_account_id || null, fx_loss_account_id || null, revaluation_date));
        res.json({ ...r, journal });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

const validateMethod = (body) => {
    const method = body.method === 'REVERSING' ? 'REVERSING' : 'CARRY';
    if (method === 'REVERSING') {
        if (!body.reversal_date) return { error: 'กรุณาระบุวันที่กลับรายการ' };
        if (ymd(body.reversal_date) <= ymd(body.revaluation_date)) return { error: 'วันที่กลับรายการต้องอยู่หลังวันที่ปรับมูลค่า' };
    }
    return { method, reversalDate: method === 'REVERSING' ? body.reversal_date : null };
};

const saveLines = async (client, revalId, lines) => {
    await client.query(`DELETE FROM cm_bank_fx_revaluation_line WHERE revaluation_id = $1`, [revalId]);
    let total = 0;
    for (const l of lines) {
        await client.query(`
            INSERT INTO cm_bank_fx_revaluation_line
                (revaluation_id, bank_account_id, currency_code, gl_account_id,
                 balance_fc, balance_lc_book, new_rate, balance_lc_new, fx_gain_loss)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [revalId, l.bank_account_id, l.currency_code, l.gl_account_id,
             l.balance_fc, l.balance_lc_book, l.new_rate, l.balance_lc_new, l.fx_gain_loss]);
        total += l.fx_gain_loss;
    }
    await client.query(`UPDATE cm_bank_fx_revaluation SET total_gain_loss=$1 WHERE id=$2`, [r2(total), revalId]);
};

// POST create (Draft) with lines
const createRow = async (req, res) => {
    const body = req.body;
    const m = validateMethod(body);
    if (m.error) return res.status(400).json({ error: m.error });
    const userName = req.headers['username'] || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureTables(client);
        const userRes = await client.query(`SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`, [userName]);
        const { lines } = await calcLines(client, body.revaluation_date, body.rates || {});
        if (lines.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'ไม่พบบัญชีเงินตราต่างประเทศที่มียอดคงเหลือและปรับมูลค่าได้ (ผูกบัญชี GL และระบุอัตราแล้ว)' });
        }
        const hRes = await client.query(`
            INSERT INTO cm_bank_fx_revaluation
                (revaluation_date, description, gl_doc_id, fx_gain_account_id, fx_loss_account_id,
                 total_gain_loss, status, created_by, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, method, reversal_date)
            VALUES ($1,$2,$3,$4,$5,0,'Draft',$6,$7,$8,$9,$10,$11,$12,$13)
            RETURNING id`,
            [body.revaluation_date, body.description || null, body.gl_doc_id || null,
             body.fx_gain_account_id || null, body.fx_loss_account_id || null, userRes.rows[0]?.id || null,
             ...headerDims(body), m.method, m.reversalDate]);
        const revalId = hRes.rows[0].id;
        await saveLines(client, revalId, lines);
        await client.query('COMMIT');
        const result = await client.query(`${BASE_SELECT} WHERE r.id = $1`, [revalId]);
        res.status(201).json(result.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

// PUT update header + recalculate lines (Draft only)
const updateRow = async (req, res) => {
    const { id } = req.params;
    const body    = req.body;
    const m = validateMethod(body);
    if (m.error) return res.status(400).json({ error: m.error });
    const client  = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureTables(client);
        const chk = await client.query(`SELECT status FROM cm_bank_fx_revaluation WHERE id=$1 FOR UPDATE`, [id]);
        if (!chk.rows.length || chk.rows[0].status !== 'Draft') {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'แก้ไขได้เฉพาะ Draft' });
        }
        const { lines } = await calcLines(client, body.revaluation_date, body.rates || {}, parseInt(id));
        if (lines.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'ไม่พบบัญชีเงินตราต่างประเทศที่มียอดคงเหลือและปรับมูลค่าได้' });
        }
        await client.query(`
            UPDATE cm_bank_fx_revaluation
            SET revaluation_date     = $1, description          = $2,
                gl_doc_id            = $3, fx_gain_account_id   = $4,
                fx_loss_account_id   = $5, updated_at           = NOW(),
                dim1_id = $7, dim2_id = $8, dim3_id = $9, dim4_id = $10, dim5_id = $11,
                method = $12, reversal_date = $13
            WHERE id = $6`,
            [body.revaluation_date, body.description || null,
             body.gl_doc_id || null, body.fx_gain_account_id || null,
             body.fx_loss_account_id || null, id, ...headerDims(body), m.method, m.reversalDate]);
        await saveLines(client, id, lines);
        await client.query('COMMIT');
        const result = await client.query(`${BASE_SELECT} WHERE r.id = $1`, [id]);
        res.json(result.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

// ===== ถอยเป็นร่าง / ยกเลิก / ลบ =====
// - ถอย (Posted → Draft): งวด GL + CM ของวันที่ปรับมูลค่า (และวันที่กลับรายการ) ยังเปิด และไม่มีการปรับมูลค่าครั้งถัดไป
//   ที่โพสต์แล้วของบัญชีเดียวกัน — ลบรายการบัญชี เก็บเลขที่ไว้ใช้ซ้ำ
// - ยกเลิก (Voided): ลงรายการกลับในวันที่ยกเลิก (รายการกลับอัตโนมัติถูกกลับในวันที่ max(วันกลับรายการ, วันนี้))
// - ลบ: เฉพาะร่าง เก็บไว้ด้วยสถานะ Deleted
// ทุกการกระทำต้องมีเหตุผล และบันทึกที่ sa_document_reverse_log
const REVAL_BLOCK_MESSAGES = {
    NOT_REVERSIBLE: 'ถอยได้เฉพาะรายการที่โพสต์แล้ว',
    NOT_POSTED:     'ยกเลิกได้เฉพาะรายการที่โพสต์แล้ว (ร่างให้ลบแทน)',
    NOT_DRAFT:      'รายการที่โพสต์แล้วลบไม่ได้ กรุณาถอยเป็นร่างก่อน',
    PERIOD_CLOSED:  'งวดบัญชีของรายการนี้ปิดแล้ว ถอยไม่ได้',
    LATER_REVAL:    'มีการปรับมูลค่าครั้งถัดไปของบัญชีธนาคารเดียวกันที่โพสต์แล้ว (ใช้ยอดหลังปรับมูลค่าครั้งนี้เป็นจุดตั้งต้น)',
    VOIDED:         'รายการนี้ถูกยกเลิกหรือลบแล้ว',
};
const packBlock = (code, ref) => code
    ? { code, ref: ref || null, message: REVAL_BLOCK_MESSAGES[code] + (ref ? ` (${ref})` : '') } : null;

const REVAL_INFO_SQL = `
    SELECT r.id, r.status, p.gl_status, COALESCE(p.cm_status, 'OPEN') AS cm_status,
           r.auto_reversal_entry_id, rp.gl_status AS rev_gl_status, COALESCE(rp.cm_status, 'OPEN') AS rev_cm_status,
           (SELECT string_agg(DISTINCT COALESCE(n.gl_doc_no, to_char(n.revaluation_date, 'DD/MM/YYYY')), ', ')
              FROM cm_bank_fx_revaluation n
              JOIN cm_bank_fx_revaluation_line nl ON nl.revaluation_id = n.id
             WHERE n.id <> r.id AND n.status = 'Posted'
               AND (n.revaluation_date > r.revaluation_date OR (n.revaluation_date = r.revaluation_date AND n.id > r.id))
               AND (COALESCE(r.method, 'CARRY') <> 'REVERSING' OR n.revaluation_date < r.reversal_date)
               AND nl.bank_account_id IN (SELECT bank_account_id FROM cm_bank_fx_revaluation_line WHERE revaluation_id = r.id)) AS later_revals
      FROM cm_bank_fx_revaluation r
      LEFT JOIN gl_posting_period p ON r.revaluation_date BETWEEN p.period_start_date AND p.period_end_date
      LEFT JOIN gl_posting_period rp ON r.reversal_date BETWEEN rp.period_start_date AND rp.period_end_date
     WHERE r.id = $1`;

const computeRevalBlocks = async (db, id) => {
    const r = (await db.query(REVAL_INFO_SQL, [id])).rows[0];
    if (!r) return {};
    if (['Voided', 'Deleted'].includes(r.status)) {
        const v = packBlock('VOIDED');
        return { reverse_block: v, void_block: v, delete_block: v };
    }
    if (r.status !== 'Posted') {
        return { reverse_block: packBlock('NOT_REVERSIBLE'), void_block: packBlock('NOT_POSTED'), delete_block: null };
    }
    const later = r.later_revals ? packBlock('LATER_REVAL', r.later_revals) : null;
    const closed = r.gl_status !== 'OPEN' || r.cm_status !== 'OPEN'
        || (r.auto_reversal_entry_id && (r.rev_gl_status !== 'OPEN' || r.rev_cm_status !== 'OPEN'));
    const reverse = closed ? packBlock('PERIOD_CLOSED') : later;
    return { reverse_block: reverse, void_block: later, delete_block: packBlock('NOT_DRAFT') };
};

const reasonOf = (req) => (req.body?.reason || '').trim();
const userIdOf = (req) => req.headers['userid'] || null;
// gl_entry_header.created_by เป็นรหัสผู้ใช้ (int)
const glUserOf = (req) => { const v = Number(req.headers['userid']); return Number.isFinite(v) && v > 0 ? v : null; };
const openPeriodId = async (client, date) => (await client.query(`
    SELECT id FROM gl_posting_period
     WHERE $1::date BETWEEN period_start_date AND period_end_date
       AND gl_status = 'OPEN' AND COALESCE(cm_status, 'OPEN') = 'OPEN' LIMIT 1`, [date])).rows[0]?.id || null;

// รายการกลับของรายการบัญชี (สลับเดบิต/เครดิต) — ใช้ทั้งกลับรายการอัตโนมัติและยกเลิก
const insertReversingEntry = async (client, origId, { docNo, date, periodId, description, refNo, userId, linePrefix }) => {
    const orig = (await client.query(`SELECT * FROM gl_entry_header WHERE id=$1`, [origId])).rows[0];
    const id = (await client.query(`
        INSERT INTO gl_entry_header
            (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description, currency_id, exchange_rate, status,
             total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc, created_by, branch_id)
        VALUES ($1,$2,$3,$3,$4,$5,$6,$7,1,'Posted',$8,$9,$8,$9,$10,$11) RETURNING id`,
        [orig.doc_id, docNo, date, periodId, refNo || orig.doc_no, description,
         orig.currency_id, orig.total_credit_lc, orig.total_debit_lc, userId, orig.branch_id])).rows[0].id;
    await client.query(`
        INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
                                     dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, branch_id)
        SELECT $1, line_no, account_id, $3 || COALESCE(description, ''), credit_lc, debit_lc, credit_lc, debit_lc,
               dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, branch_id
          FROM gl_entry_detail WHERE header_id = $2 ORDER BY line_no`, [id, origId, linePrefix]);
    return id;
};

// PUT post: Draft → Posted, create GL entry (+ รายการกลับอัตโนมัติสำหรับวิธีกลับรายการ)
const postRow = async (req, res) => {
    const { id }   = req.params;
    const client   = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureTables(client);
        const reval = (await client.query(`SELECT * FROM cm_bank_fx_revaluation WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        const fail = async (code, error) => { await client.query('ROLLBACK'); return res.status(code).json({ error }); };
        if (!reval) return fail(404, 'Not found');
        if (reval.status !== 'Draft') return fail(400, 'สถานะต้องเป็น Draft จึงจะ Post GL ได้');
        if (!reval.fx_gain_account_id || !reval.fx_loss_account_id) return fail(400, 'ต้องระบุบัญชีกำไรและขาดทุนจากอัตราแลกเปลี่ยนก่อน Post GL');
        if (!reval.gl_doc_id) return fail(400, 'ต้องระบุประเภทเอกสาร GL ก่อน Post');
        const isRev = reval.method === 'REVERSING';
        if (isRev && (!reval.reversal_date || ymd(reval.reversal_date) <= ymd(reval.revaluation_date))) {
            return fail(400, 'วันที่กลับรายการต้องอยู่หลังวันที่ปรับมูลค่า');
        }

        const lRes = await client.query(`
            SELECT l.*, ba.account_code AS bank_account_code FROM cm_bank_fx_revaluation_line l
              LEFT JOIN cm_bank_account ba ON ba.id = l.bank_account_id WHERE l.revaluation_id = $1`, [id]);
        const lines = lRes.rows.filter(l => Math.abs(parseFloat(l.fx_gain_loss)) >= 0.005);
        if (lines.length === 0) return fail(400, 'ไม่มีรายการที่มีกำไร/ขาดทุนจากอัตราแลกเปลี่ยนให้ Post');

        const periodId = await openPeriodId(client, reval.revaluation_date);
        if (!periodId) return fail(400, `งวดบัญชี/งวด CM ของวันที่ ${ymd(reval.revaluation_date)} ยังไม่เปิด โพสต์ไม่ได้`);
        const revPeriodId = isRev ? await openPeriodId(client, reval.reversal_date) : null;
        if (isRev && !revPeriodId) return fail(400, `งวดบัญชี/งวด CM ของวันที่กลับรายการ ${ymd(reval.reversal_date)} ยังไม่เปิด โพสต์ไม่ได้`);

        // เลขที่ — ถอยแล้วโพสต์ใหม่ใช้เลขเดิม
        const glDocNo = reval.gl_doc_no || await generateGlDocNo(client, reval.gl_doc_id, reval.revaluation_date) || `FXRV-${id}`;
        const currencyId = (await getBaseCurrency(client)).id;

        // สาขา (วิธี 1, user-approved 2026-11-18): ทั้งคู่บรรทัดใช้สาขาของบัญชีธนาคาร ณ ตอนโพสต์
        const bankIds = [...new Set(lines.map(l => Number(l.bank_account_id)).filter(Boolean))];
        const bankBranch = new Map(bankIds.length
            ? (await client.query(`SELECT id, branch_id FROM cm_bank_account WHERE id = ANY($1::int[])`, [bankIds])).rows
                .map(r => [Number(r.id), r.branch_id ?? null])
            : []);
        const glDetails = buildJournal(lines, reval.fx_gain_account_id, reval.fx_loss_account_id, reval.revaluation_date, bankBranch);
        const hDims = headerDims(reval);
        await assertRequiredDims(client, glDetails, hDims);
        await assertRequiredBranch(client, glDetails, null);
        const branchSet = new Set(glDetails.map(d => d.branch_id ?? null));
        const headerBranch = branchSet.size === 1 ? [...branchSet][0] : null;
        const totalDebitLc  = r2(glDetails.reduce((s, d) => s + d.debit_lc, 0));
        const totalCreditLc = r2(glDetails.reduce((s, d) => s + d.credit_lc, 0));

        const glEntryId = (await client.query(`
            INSERT INTO gl_entry_header
                (doc_id, doc_no, doc_date, posting_date, period_id,
                 description, currency_id, exchange_rate, status,
                 total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc, created_by, branch_id)
            VALUES ($1,$2,$3,$3,$4,$5,$6,1,'Posted',$7,$8,$7,$8,$9,$10)
            RETURNING id`,
            [reval.gl_doc_id, glDocNo, reval.revaluation_date, periodId,
             reval.description || `FX Revaluation ${ymd(reval.revaluation_date)}`,
             currencyId, totalDebitLc, totalCreditLc, glUserOf(req), headerBranch])).rows[0].id;
        let lineNo = 1;
        for (const d of glDetails) {
            await client.query(`
                INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
                                             dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, branch_id)
                VALUES ($1,$2,$3,$4,$5,$6,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [glEntryId, lineNo++, d.account_id, d.description, d.debit_lc, d.credit_lc, ...hDims, d.branch_id ?? null]);
        }

        let autoRevId = null, revDocNo = null;
        if (isRev) {
            revDocNo = reval.kept_reversal_doc_no || await generateGlDocNo(client, reval.gl_doc_id, reval.reversal_date) || `FXRV-R-${id}`;
            autoRevId = await insertReversingEntry(client, glEntryId, {
                docNo: revDocNo, date: reval.reversal_date, periodId: revPeriodId, refNo: glDocNo,
                description: `กลับรายการ FX Revaluation ${ymd(reval.revaluation_date)}`, userId: glUserOf(req), linePrefix: 'กลับรายการ: ',
            });
        }

        await client.query(`
            UPDATE cm_bank_fx_revaluation
            SET status = 'Posted', gl_entry_id = $1, gl_doc_no = $2, gl_doc_id_ref = $3,
                auto_reversal_entry_id = $4, kept_reversal_doc_no = COALESCE($5, kept_reversal_doc_no), updated_at = NOW()
            WHERE id = $6`,
            [glEntryId, glDocNo, reval.gl_doc_id || null, autoRevId, revDocNo, id]);

        await client.query('COMMIT');
        const result = await client.query(`${BASE_SELECT} WHERE r.id = $1`, [id]);
        res.json({ ...result.rows[0], message: `Post GL สำเร็จ (${glDocNo}${revDocNo ? `, กลับรายการ ${revDocNo}` : ''})` });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

// ดำเนินการกับรายการปรับมูลค่าใน transaction เดียว: fn คืน { status, message, code, ref } เมื่อทำไม่ได้
const runAction = async (req, res, label, fn) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureTables(client);
        const reval = (await client.query(`SELECT * FROM cm_bank_fx_revaluation WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!reval) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Not found' }); }
        const err = await fn(client, reval, reasonOf(req));
        if (err) {
            await client.query('ROLLBACK');
            return res.status(err.status || 400).json({ error: err.message, message: err.message, code: err.code || null, ref: err.ref || null });
        }
        await client.query('COMMIT');
        const result = await client.query(`${BASE_SELECT} WHERE r.id=$1`, [id]);
        res.json(result.rows[0]);
    } catch (e) {
        await client.query('ROLLBACK');
        console.error(`cm bank fx ${label} error:`, e);
        res.status(httpStatus(e)).json({ error: e.message });
    } finally { client.release(); }
};
const blockErr = (b) => ({ message: b.message, code: b.code, ref: b.ref });
const revalLabel = (reval) => reval.gl_doc_no || `FX Reval ${ymd(reval.revaluation_date)}`;

// PUT reverse { reason }: Posted → Draft — ลบรายการบัญชีทั้งสอง เก็บเลขที่ไว้ใช้ตอนโพสต์ใหม่
const reverseRow = (req, res) => runAction(req, res, 'reverse', async (client, reval, reason) => {
    if (!reason) return { message: 'กรุณาระบุเหตุผลการถอยเอกสาร' };
    const b = (await computeRevalBlocks(client, reval.id)).reverse_block;
    if (b) return blockErr(b);
    const keptRev = reval.auto_reversal_entry_id
        ? (await client.query(`SELECT doc_no FROM gl_entry_header WHERE id=$1`, [reval.auto_reversal_entry_id])).rows[0]?.doc_no : null;
    await client.query(`
        UPDATE cm_bank_fx_revaluation SET status='Draft', gl_entry_id=NULL, auto_reversal_entry_id=NULL,
               kept_reversal_doc_no = COALESCE($2, kept_reversal_doc_no), updated_at=NOW() WHERE id=$1`, [reval.id, keptRev || null]);
    for (const glId of [reval.auto_reversal_entry_id, reval.gl_entry_id]) {
        if (glId) await client.query(`DELETE FROM gl_entry_header WHERE id=$1`, [glId]);
    }
    await logReverse(client, {
        sysModule: '81', tableName: 'cm_bank_fx_revaluation', recordId: Number(reval.id), docNo: revalLabel(reval),
        fromStatus: 'Posted', toStatus: 'Draft', reason, userId: userIdOf(req),
    });
    return null;
});

// PUT void { reason }: ลงรายการกลับวันนี้ (+ กลับรายการกลับอัตโนมัติ ณ max(วันกลับรายการ, วันนี้))
const voidRow = (req, res) => runAction(req, res, 'void', async (client, reval, reason) => {
    if (!reason) return { message: 'กรุณาระบุเหตุผลการยกเลิก' };
    const b = (await computeRevalBlocks(client, reval.id)).void_block;
    if (b) return blockErr(b);

    const today = todayYmd();
    const periodId = await openPeriodId(client, today);
    if (!periodId) return { message: `ไม่พบงวดบัญชี (GL/CM) ที่เปิดอยู่ สำหรับวันที่ยกเลิก ${today}`, code: 'PERIOD_CLOSED' };
    const desc = `[ยกเลิก FX Reval ${ymd(reval.revaluation_date)}] ${reason}`;
    const docIdOf = async (glId) => (await client.query(`SELECT doc_id FROM gl_entry_header WHERE id=$1`, [glId])).rows[0]?.doc_id;

    let rvEntryId = null, rv2 = null;
    if (reval.gl_entry_id) {
        const docId = await docIdOf(reval.gl_entry_id);
        rvEntryId = await insertReversingEntry(client, reval.gl_entry_id, {
            docNo: (docId && await generateGlDocNo(client, docId, today)) || `RVSL-${reval.gl_doc_no || reval.id}`,
            date: today, periodId, refNo: reval.gl_doc_no, description: desc, userId: glUserOf(req), linePrefix: 'ยกเลิก: ',
        });
    }
    if (reval.auto_reversal_entry_id) {
        const d2 = ymd(reval.reversal_date) > today ? ymd(reval.reversal_date) : today;
        const p2 = await openPeriodId(client, d2);
        if (!p2) return { message: `ไม่พบงวดบัญชี (GL/CM) ที่เปิดอยู่ สำหรับวันที่ ${d2}`, code: 'PERIOD_CLOSED' };
        const docId = await docIdOf(reval.auto_reversal_entry_id);
        rv2 = await insertReversingEntry(client, reval.auto_reversal_entry_id, {
            docNo: (docId && await generateGlDocNo(client, docId, d2)) || `RVSL-R-${reval.id}`,
            date: d2, periodId: p2, description: desc, userId: glUserOf(req), linePrefix: 'ยกเลิก: ',
        });
    }
    await client.query(`
        UPDATE cm_bank_fx_revaluation
           SET status = 'Voided', reversal_entry_id = $1, void_auto_reversal_entry_id = $2, void_reason = $3,
               voided_by = $4, voided_at = NOW(), updated_at = NOW()
         WHERE id = $5`, [rvEntryId, rv2, reason, req.headers['username'] || null, reval.id]);
    await logReverse(client, {
        sysModule: '81', tableName: 'cm_bank_fx_revaluation', recordId: Number(reval.id), docNo: revalLabel(reval),
        fromStatus: 'Posted', toStatus: 'Void', reason, userId: userIdOf(req),
    });
    return null;
});

// DELETE { reason } (Draft only): เก็บไว้ด้วยสถานะ Deleted
const deleteRow = (req, res) => runAction(req, res, 'delete', async (client, reval, reason) => {
    if (!reason) return { message: 'กรุณาระบุเหตุผลการลบเอกสาร' };
    const b = (await computeRevalBlocks(client, reval.id)).delete_block;
    if (b) return blockErr(b);
    await client.query(`UPDATE cm_bank_fx_revaluation SET status='Deleted', updated_at=NOW() WHERE id=$1`, [reval.id]);
    await logReverse(client, {
        sysModule: '81', tableName: 'cm_bank_fx_revaluation', recordId: Number(reval.id), docNo: revalLabel(reval),
        fromStatus: 'Draft', toStatus: 'Deleted', reason, userId: userIdOf(req),
    });
    return null;
});

module.exports = {
    fetchRows, fetchRow, previewLines, createRow, updateRow, postRow, reverseRow, voidRow, deleteRow,
    ensureTables, getOutstandingCurrencies, computeRevalBlocks, calcAccountBalance,
};
