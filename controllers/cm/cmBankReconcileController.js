// controllers/cm/cmBankReconcileController.js
// กระทบยอดเงินฝากธนาคาร: จับคู่บรรทัด Bank Statement (ยืนยันแล้ว) กับรายการเงินเข้า/ออก (cm_receipt / cm_payment)
// - หนึ่งบรรทัดจับคู่ได้หลายเอกสาร (เช่น นำฝากเช็คหลายใบรวมยอดเดียว) — ยอดรวมต้องเท่ากัน ทิศทางต้องตรงกัน
//   (ฝาก ↔ เงินเข้า, ถอน ↔ เงินออก) บัญชีเงินตราต่างประเทศเทียบยอดสกุลเงินของบัญชี
// - จับคู่แล้วเอกสารที่รอเคลียร์เปลี่ยนเป็นเคลียร์แล้ว (วันที่เคลียร์ = วันที่ใน Statement, ถ้างวด CM ของวันนั้นเปิดอยู่)
//   ยกเลิกจับคู่ → กลับเป็นรอเคลียร์เฉพาะรายการที่เคลียร์โดยการจับคู่ (user-approved 2026-12-02)
//   เคลียร์ / กลับเป็นรอเคลียร์ลงบัญชีผ่านเช็คเหมือนกดเคลียร์เอง (utils/cmCheckClearGl.js, user 2026-12-07)
// - งบกระทบยอด: ยอดตาม Statement + เงินฝากระหว่างทาง − เช็คจ่ายค้าง − ฝากที่ยังไม่บันทึก + ถอนที่ยังไม่บันทึก = ยอดตามบัญชี
// รายการก่อน/ตรงวันยกมาไม่นับ (ยอดคงเหลือฝั่ง CM เริ่มจากยอดยกมา — utils/cmBankBalance.js)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { bankBalanceLc } = require('../../utils/cmBankBalance');
const { ensureReconcileColumns, acctAmountSql } = require('../../utils/cmBankItems');
const { ensureTables: ensureStatementTables } = require('./cmBankStatementController');
const { ensureTable: ensureOpeningTable } = require('./cmBankOpeningBalanceController');
const { checkCmPeriodOpen } = require('./cmPeriodCheckHelper');
const { ensureClearGlColumns, postCheckClearGl, reverseCheckClearGl } = require('../../utils/cmCheckClearGl');
const { today } = require('../../utils/dateUtil');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const LIVE = `NOT IN ('Voided', 'Bounced')`; // รายการที่ยังมีผลกับยอดธนาคาร

const prepare = async (db) => {
    await ensureStatementTables(db);
    await ensureReconcileColumns(db);
    await ensureOpeningTable(db);
    await ensureClearGlColumns(db);
};
const userIdOf = (req) => req.headers['userid'] || null;

const accountInfo = async (db, id) => {
    const a = (await db.query(`
        SELECT id, account_code, account_name_th, account_name_en, currency_code FROM cm_bank_account WHERE id = $1`, [id])).rows[0];
    if (!a) return null;
    const base = await getBaseCurrencyCode(db);
    return { ...a, currency_code: a.currency_code || base, isBase: !a.currency_code || a.currency_code === base };
};

const openingOf = async (db, id, asOf) => (await db.query(`
    SELECT to_char(as_of_date, 'YYYY-MM-DD') AS d, opening_balance, opening_balance_fc FROM cm_bank_opening_balance
     WHERE bank_account_id = $1 AND as_of_date <= $2::date ORDER BY as_of_date DESC LIMIT 1`, [id, asOf])).rows[0] || null;

// ยอดตามบัญชี (CM) ในสกุลเงินของบัญชี ณ สิ้นวัน
const bookBalance = async (db, acc, asOf, ob) => {
    if (acc.isBase) return bankBalanceLc(db, acc.id, asOf);
    const params = ob ? [acc.id, asOf, ob.d] : [acc.id, asOf];
    const after = (col) => (ob ? `AND ${col} > $3::date` : '');
    const q = (t, col, a) => db.query(`
        SELECT COALESCE(SUM(${acctAmountSql(a, false)}), 0) AS amt FROM ${t} ${a}
         WHERE ${a}.bank_account_id = $1 AND ${a}.status ${LIVE} AND ${a}.${col} <= $2::date ${after(`${a}.${col}`)}`, params);
    const inn = Number((await q('cm_receipt', 'receipt_date', 'r')).rows[0].amt);
    const out = Number((await q('cm_payment', 'payment_date', 'p')).rows[0].amt);
    return r2((ob ? Number(ob.opening_balance_fc ?? ob.opening_balance) || 0 : 0) + inn - out);
};

// ยอดตาม Statement ณ สิ้นวัน: Statement ยืนยันแล้วฉบับล่าสุดที่เริ่มไม่เกินวันที่
const statementBalance = async (db, accId, asOf) => {
    const s = (await db.query(`
        SELECT id, opening_balance, closing_balance,
               to_char(statement_date_from, 'YYYY-MM-DD') AS date_from, to_char(statement_date_to, 'YYYY-MM-DD') AS date_to
          FROM cm_bank_statement
         WHERE bank_account_id = $1 AND status = 'Confirmed' AND statement_date_from <= $2::date
         ORDER BY statement_date_from DESC, id DESC LIMIT 1`, [accId, asOf])).rows[0];
    if (!s) return null;
    if (s.date_to <= asOf) return { statement_id: s.id, date_from: s.date_from, date_to: s.date_to, balance: r2(s.closing_balance) };
    const mv = (await db.query(`
        SELECT COALESCE(SUM(deposit_amount - withdrawal_amount), 0) AS mv FROM cm_bank_statement_line
         WHERE statement_id = $1 AND line_date <= $2::date`, [s.id, asOf])).rows[0].mv;
    return { statement_id: s.id, date_from: s.date_from, date_to: s.date_to, balance: r2(Number(s.opening_balance) + Number(mv)) };
};

// เอกสารเงินเข้า/ออกของบัญชี — includeMatchedFrom = แสดงรายการที่จับคู่แล้วตั้งแต่วันที่นี้ด้วย (null = เฉพาะยังไม่จับคู่)
const fetchDocs = async (db, acc, asOf, obDate, includeMatchedFrom) => {
    const sel = (t, a, dateCol, docCol, partyCol, type) => `
        SELECT '${type}' AS type, ${a}.id, to_char(${a}.${dateCol}, 'YYYY-MM-DD') AS date, ${a}.${docCol} AS doc_no,
               ${a}.check_no, ${a}.${partyCol} AS party_name, ${acctAmountSql(a, acc.isBase)} AS amount,
               ${a}.status, COALESCE(${a}.is_reconciled, FALSE) AS is_reconciled, ${a}.statement_line_id,
               ${a}.source_type, ${a}.payment_method_type, to_char(${a}.clearing_date, 'YYYY-MM-DD') AS clearing_date,
               ${t === 'cm_payment' ? `${a}.ap_payment_run_id` : 'NULL::int'} AS run_id
          FROM ${t} ${a}
         WHERE ${a}.bank_account_id = $1 AND ${a}.status ${LIVE} AND ${a}.${dateCol} <= $2::date
           AND ($3::date IS NULL OR ${a}.${dateCol} > $3::date)
           AND (${a}.is_reconciled IS NOT TRUE OR ($4::date IS NOT NULL AND ${a}.reconcile_date >= $4::date))`;
    const rows = (await db.query(`
        ${sel('cm_receipt', 'r', 'receipt_date', 'ar_doc_no', 'customer_name_th', 'RECEIPT')}
        UNION ALL
        ${sel('cm_payment', 'p', 'payment_date', 'ap_doc_no', 'payee_name_th', 'PAYMENT')}
        ORDER BY date, type, id`, [acc.id, asOf, obDate, includeMatchedFrom])).rows;
    return rows.map(r => ({ ...r, amount: r2(r.amount) }));
};

// ฐานข้อมูลที่ยังไม่เคยใช้ธุรกรรม CM ไม่มีตาราง cm_transaction
const hasCmTx = async (db) => (await db.query(`SELECT to_regclass('public.cm_transaction') IS NOT NULL AS ok`)).rows[0].ok;

const fetchLines = async (db, accId, asOf, obDate, includeMatchedFrom, withTx) => (await db.query(`
    SELECT l.id, l.statement_id, to_char(l.line_date, 'YYYY-MM-DD') AS line_date, l.description, l.reference,
           l.withdrawal_amount, l.deposit_amount, l.balance, l.is_reconciled, l.fee_cm_transaction_id,
           ${withTx ? 'ft.doc_no' : 'NULL'} AS fee_doc_no, ${withTx ? 'ft.status' : 'NULL'} AS fee_doc_status,
           COALESCE((SELECT json_agg(m ORDER BY m.date, m.id) FROM (
               SELECT 'RECEIPT' AS type, r.id, to_char(r.receipt_date, 'YYYY-MM-DD') AS date, r.ar_doc_no AS doc_no, r.check_no
                 FROM cm_receipt r WHERE r.statement_line_id = l.id
               UNION ALL
               SELECT 'PAYMENT', p.id, to_char(p.payment_date, 'YYYY-MM-DD'), p.ap_doc_no, p.check_no
                 FROM cm_payment p WHERE p.statement_line_id = l.id) m), '[]'::json) AS matched_docs
      FROM cm_bank_statement_line l
      JOIN cm_bank_statement s ON s.id = l.statement_id
      ${withTx ? 'LEFT JOIN cm_transaction ft ON ft.id = l.fee_cm_transaction_id' : ''}
     WHERE s.bank_account_id = $1 AND s.status = 'Confirmed' AND l.line_date <= $2::date
       AND ($3::date IS NULL OR l.line_date > $3::date)
       AND (l.is_reconciled IS NOT TRUE OR ($4::date IS NOT NULL AND l.line_date >= $4::date))
     ORDER BY l.line_date, l.id`, [accId, asOf, obDate, includeMatchedFrom])).rows
    .map(l => ({ ...l, withdrawal_amount: r2(l.withdrawal_amount), deposit_amount: r2(l.deposit_amount), balance: r2(l.balance) }));

const dayDiff = (a, b) => Math.abs((Date.parse(a) - Date.parse(b)) / 86400000);
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// แนะนำคู่: ยอดเท่ากัน ทิศทางเดียวกัน วันที่ห่างไม่เกิน days — เลขเช็ค/เลขที่เอกสารอยู่ในคำอธิบาย/เลขอ้างอิงได้ก่อน
// แต่ละเอกสารถูกแนะนำได้ครั้งเดียว
const suggest = (lines, docs, days, useRef) => {
    const used = new Set();
    const out = [];
    for (const l of lines.filter(x => !x.is_reconciled)) {
        const isDep = l.deposit_amount > 0;
        const amt = isDep ? l.deposit_amount : l.withdrawal_amount;
        const text = norm(`${l.description} ${l.reference}`);
        const cands = docs.filter(d => !d.is_reconciled && !used.has(`${d.type}${d.id}`)
            && d.type === (isDep ? 'RECEIPT' : 'PAYMENT') && Math.abs(d.amount - amt) < 0.005
            && dayDiff(d.date, l.line_date) <= days);
        if (!cands.length) continue;
        const refHit = (d) => useRef && [d.check_no, d.doc_no].some(k => norm(k).length >= 4 && text.includes(norm(k)));
        cands.sort((a, b) => (refHit(b) - refHit(a)) || (dayDiff(a.date, l.line_date) - dayDiff(b.date, l.line_date)) || (a.id - b.id));
        const d = cands[0];
        used.add(`${d.type}${d.id}`);
        out.push({ statement_line_id: l.id, docs: [{ type: d.type, id: d.id }], by_ref: !!refHit(d) });
    }
    // รอบที่ 2: ใบขออนุมัติจ่าย AP ที่โอนผ่านไฟล์ธนาคาร ธนาคารตัดยอดก้อนเดียวทั้งรอบ — รายการจ่ายที่ไม่ใช่เช็คของรอบเดียวกัน
    // รวมยอดเท่ารายการถอนในบรรทัดเดียว -> แนะนำจับคู่ทั้งกลุ่ม (เฟส 2 การจ่ายชำระใหม่ 2026-12-25; เช็คแยกรายใบเพราะขึ้นเงินคนละวัน)
    const matched = new Set(out.map(o => o.statement_line_id));
    for (const l of lines.filter(x => !x.is_reconciled && !matched.has(x.id) && x.withdrawal_amount > 0)) {
        const byRun = new Map();
        for (const d of docs) {
            if (d.type !== 'PAYMENT' || !d.run_id || d.is_reconciled || used.has(`${d.type}${d.id}`)) continue;
            if (String(d.payment_method_type || '').toUpperCase() === 'CHECK' || dayDiff(d.date, l.line_date) > days) continue;
            if (!byRun.has(d.run_id)) byRun.set(d.run_id, []);
            byRun.get(d.run_id).push(d);
        }
        for (const group of byRun.values()) {
            if (group.length < 2) continue;
            const sum = Math.round(group.reduce((t, d) => t + d.amount, 0) * 100) / 100;
            if (Math.abs(sum - l.withdrawal_amount) >= 0.005) continue;
            for (const d of group) used.add(`${d.type}${d.id}`);
            out.push({ statement_line_id: l.id, docs: group.map(d => ({ type: d.type, id: d.id })), by_ref: false, by_run: true });
            break;
        }
    }
    return out;
};

const monthStart = (d) => `${d.slice(0, 7)}-01`;

// GET /cm_reconcile/items?bank_account_id&as_of_date&show=unmatched|all&days=3&use_ref=1
const fetchItems = async (req, res) => {
    const { bank_account_id, as_of_date } = req.query;
    if (!bank_account_id || !as_of_date) return res.status(400).json({ error: 'ต้องระบุ bank_account_id และ as_of_date' });
    const asOf = String(as_of_date).slice(0, 10);
    const days = Math.max(0, Number(req.query.days ?? 3) || 0);
    const useRef = req.query.use_ref !== '0';
    const client = await req.dbPool.connect();
    try {
        await prepare(client);
        const acc = await accountInfo(client, bank_account_id);
        if (!acc) return res.status(404).json({ error: 'ไม่พบบัญชีธนาคาร' });
        const ob = await openingOf(client, acc.id, asOf);
        const matchedFrom = req.query.show === 'all' ? monthStart(asOf) : null;
        const lines = await fetchLines(client, acc.id, asOf, ob?.d || null, matchedFrom, await hasCmTx(client));
        const docs = await fetchDocs(client, acc, asOf, ob?.d || null, matchedFrom);
        const stmt = await statementBalance(client, acc.id, asOf);
        const book = await bookBalance(client, acc, asOf, ob);
        const open = (arr) => arr.filter(x => !x.is_reconciled);
        const dit = r2(open(docs).filter(d => d.type === 'RECEIPT').reduce((t, d) => t + d.amount, 0));
        const outst = r2(open(docs).filter(d => d.type === 'PAYMENT').reduce((t, d) => t + d.amount, 0));
        const unrecDep = r2(open(lines).reduce((t, l) => t + l.deposit_amount, 0));
        const unrecWd = r2(open(lines).reduce((t, l) => t + l.withdrawal_amount, 0));
        const explained = stmt ? r2(stmt.balance + dit - outst - unrecDep + unrecWd) : null;
        res.json({
            account: { id: acc.id, account_code: acc.account_code, account_name_th: acc.account_name_th,
                       account_name_en: acc.account_name_en, currency_code: acc.currency_code, is_base: acc.isBase },
            as_of_date: asOf, opening_date: ob?.d || null,
            statement: stmt, book_balance: book,
            lines, docs,
            suggestions: suggest(lines, docs, days, useRef),
            recon: {
                statement_balance: stmt ? stmt.balance : null,
                deposits_in_transit: dit, outstanding_payments: outst,
                unrecorded_deposits: unrecDep, unrecorded_withdrawals: unrecWd,
                explained_book: explained, book_balance: book,
                difference: explained === null ? null : r2(book - explained),
            },
        });
    } catch (err) { res.status(httpStatus(err)).json({ error: err.message }); }
    finally { client.release(); }
};

const MATCH_MESSAGES = {
    LINE_NOT_FOUND:     'ไม่พบบรรทัด Statement',
    STMT_NOT_CONFIRMED: 'จับคู่ได้เฉพาะ Statement ที่ยืนยันแล้ว',
    LINE_RECONCILED:    'บรรทัด Statement นี้จับคู่แล้ว',
    NO_DOCS:            'กรุณาเลือกเอกสารอย่างน้อย 1 รายการ',
    DOC_NOT_FOUND:      'ไม่พบเอกสาร',
    DOC_REPEATED:       'เลือกเอกสารซ้ำ',
    DOC_OTHER_ACCOUNT:  'เอกสารไม่ใช่ของบัญชีธนาคารเดียวกับ Statement',
    DOC_VOIDED:         'เอกสารถูกยกเลิกหรือเป็นเช็คคืนแล้ว',
    DOC_RECONCILED:     'เอกสารนี้จับคู่กับ Statement แล้ว',
    DIRECTION:          'ทิศทางไม่ตรงกัน (ฝากต้องคู่กับเงินเข้า ถอนต้องคู่กับเงินออก)',
    AMOUNT_MISMATCH:    'ยอดรวมของเอกสารไม่เท่ากับยอดในบรรทัด Statement',
};
class MatchError extends Error {
    constructor(code, ref) { super(MATCH_MESSAGES[code] + (ref ? ` (${ref})` : '')); this.code = code; this.ref = ref || null; }
}

const TABLE = { RECEIPT: 'cm_receipt', PAYMENT: 'cm_payment' };
const DOC_COL = { RECEIPT: 'ar_doc_no', PAYMENT: 'ap_doc_no' };

// จับคู่หนึ่งบรรทัด (อยู่ใน transaction ของผู้เรียก) — คืนจำนวนเอกสารที่เคลียร์อัตโนมัติ / ที่เคลียร์ไม่ได้เพราะงวดปิด
const matchOne = async (client, lineId, docs, periodCache, userId) => {
    const l = (await client.query(`
        SELECT l.*, to_char(l.line_date, 'YYYY-MM-DD') AS d, s.status AS stmt_status, s.bank_account_id
          FROM cm_bank_statement_line l JOIN cm_bank_statement s ON s.id = l.statement_id
         WHERE l.id = $1 FOR UPDATE OF l`, [lineId])).rows[0];
    if (!l) throw new MatchError('LINE_NOT_FOUND', String(lineId));
    if (l.stmt_status !== 'Confirmed') throw new MatchError('STMT_NOT_CONFIRMED');
    if (l.is_reconciled) throw new MatchError('LINE_RECONCILED', l.d);
    if (!Array.isArray(docs) || !docs.length) throw new MatchError('NO_DOCS');
    const acc = await accountInfo(client, l.bank_account_id);
    const isDep = Number(l.deposit_amount) > 0;
    const lineAmt = r2(isDep ? l.deposit_amount : l.withdrawal_amount);
    const seen = new Set();
    const rows = [];
    for (const x of docs) {
        const type = String(x.type || '').toUpperCase();
        if (!TABLE[type]) throw new MatchError('DOC_NOT_FOUND');
        const key = `${type}${x.id}`;
        if (seen.has(key)) throw new MatchError('DOC_REPEATED');
        seen.add(key);
        const d = (await client.query(`
            SELECT t.*, t.${DOC_COL[type]} AS doc_no, ${acctAmountSql('t', acc.isBase)} AS amount
              FROM ${TABLE[type]} t WHERE t.id = $1 FOR UPDATE`, [x.id])).rows[0];
        if (!d) throw new MatchError('DOC_NOT_FOUND', `${type} ${x.id}`);
        const ref = d.check_no || d.doc_no || String(d.id);
        if (Number(d.bank_account_id) !== Number(l.bank_account_id)) throw new MatchError('DOC_OTHER_ACCOUNT', ref);
        if (['Voided', 'Bounced'].includes(d.status)) throw new MatchError('DOC_VOIDED', ref);
        if (d.is_reconciled) throw new MatchError('DOC_RECONCILED', ref);
        if ((type === 'RECEIPT') !== isDep) throw new MatchError('DIRECTION', ref);
        rows.push({ type, ...d, amount: r2(d.amount) });
    }
    const total = r2(rows.reduce((t, d) => t + d.amount, 0));
    if (Math.abs(total - lineAmt) >= 0.005) throw new MatchError('AMOUNT_MISMATCH', `${total.toFixed(2)} / ${lineAmt.toFixed(2)}`);

    await client.query(`
        UPDATE cm_bank_statement_line SET is_reconciled = TRUE, reconcile_date = line_date,
               cm_record_type = $2, cm_record_id = $3 WHERE id = $1`, [l.id, rows[0].type, rows[0].id]);
    if (!(l.d in periodCache)) periodCache[l.d] = (await checkCmPeriodOpen(client, l.d)).allowed;
    let cleared = 0, notCleared = 0;
    for (const d of rows) {
        const clear = d.status === 'Pending' && periodCache[l.d];
        if (d.status === 'Pending' && !clear) notCleared++;
        if (clear) cleared++;
        await client.query(`
            UPDATE ${TABLE[d.type]} SET is_reconciled = TRUE, reconcile_date = $2::date, statement_line_id = $3,
                   ${clear ? `status = 'Cleared', clearing_date = $2::date, clearing_note = $4, cleared_by_reconcile = TRUE,` : ''}
                   updated_at = NOW()
             WHERE id = $1`, clear ? [d.id, l.d, l.id, 'กระทบยอด Bank Statement'] : [d.id, l.d, l.id]);
        if (clear) await postCheckClearGl(client, d.type, d, l.d, userId);
    }
    return { cleared, notCleared };
};

// POST /cm_reconcile/match  { matches: [{ statement_line_id, docs: [{ type: 'RECEIPT'|'PAYMENT', id }] }] }
// ทั้งชุดสำเร็จหรือไม่บันทึกเลย (ใช้ทั้งจับคู่ทีละรายการและ "จับคู่ตามที่แนะนำ")
const match = async (req, res) => {
    const matches = Array.isArray(req.body?.matches) ? req.body.matches : [];
    if (!matches.length) return res.status(400).json({ error: 'ไม่มีรายการที่จะจับคู่' });
    const client = await req.dbPool.connect();
    try {
        await prepare(client);
        await client.query('BEGIN');
        const cache = {};
        let cleared = 0, notCleared = 0;
        for (const m of matches) {
            const r = await matchOne(client, m.statement_line_id, m.docs, cache, userIdOf(req));
            cleared += r.cleared; notCleared += r.notCleared;
        }
        await client.query('COMMIT');
        res.json({ success: true, matched: matches.length, cleared, not_cleared: notCleared });
    } catch (err) {
        await client.query('ROLLBACK');
        if (err instanceof MatchError) return res.status(400).json({ error: err.message, code: err.code, ref: err.ref });
        res.status(httpStatus(err)).json({ error: err.message, code: err.code || null });
    } finally { client.release(); }
};

// PUT /cm_reconcile/statement_line/:id/unreconcile — ยกเลิกจับคู่ทั้งบรรทัด
const unreconcileStatementLine = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    try {
        await prepare(client);
        await client.query('BEGIN');
        const l = (await client.query(`SELECT * FROM cm_bank_statement_line WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!l) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Not found' }); }
        if (!l.is_reconciled) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'บรรทัดนี้ยังไม่ได้จับคู่', code: 'NOT_RECONCILED' }); }
        for (const t of ['cm_receipt', 'cm_payment']) {
            const docs = (await client.query(`
                SELECT id, status, cleared_by_reconcile, clear_gl_entry_id, to_char(clearing_date, 'YYYY-MM-DD') AS cd
                  FROM ${t} WHERE statement_line_id = $1 OR (id = $2 AND $3 = '${t === 'cm_receipt' ? 'RECEIPT' : 'PAYMENT'}')
                 FOR UPDATE`, [id, l.cm_record_id || 0, l.cm_record_type || ''])).rows;
            for (const d of docs) {
                const revert = d.status === 'Cleared' && d.cleared_by_reconcile === true;
                if (revert && d.cd) {
                    const pc = await checkCmPeriodOpen(client, d.cd);
                    if (!pc.allowed) {
                        await client.query('ROLLBACK');
                        return res.status(400).json({ error: `งวด CM ของวันที่เคลียร์ (${d.cd}) ปิดแล้ว ยกเลิกจับคู่ไม่ได้`, code: 'PERIOD_CLOSED' });
                    }
                }
                await client.query(`
                    UPDATE ${t} SET is_reconciled = FALSE, reconcile_date = NULL, statement_line_id = NULL,
                           ${revert ? `status = 'Pending', clearing_date = NULL, clearing_note = NULL,` : ''}
                           cleared_by_reconcile = FALSE, updated_at = NOW()
                     WHERE id = $1`, [d.id]);
                if (revert) await reverseCheckClearGl(client, t === 'cm_receipt' ? 'RECEIPT' : 'PAYMENT', d, today(), userIdOf(req), 'ยกเลิกจับคู่ Bank Statement');
            }
        }
        await client.query(`
            UPDATE cm_bank_statement_line SET is_reconciled = FALSE, reconcile_date = NULL,
                   cm_record_type = NULL, cm_record_id = NULL WHERE id = $1`, [id]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(httpStatus(err)).json({ error: err.message, code: err.code || null });
    } finally { client.release(); }
};

// POST /cm_reconcile/statement_line/:id/record_fee  { doc_id, charge_type?, gl_account_id? }
// บรรทัดที่ไม่มีเอกสาร (ค่าธรรมเนียม/ดอกเบี้ย): สร้างธุรกรรม CM ร่าง (70 ค่าธรรมเนียม — ถอนเท่านั้น, 90 ดอกเบี้ยรับ/จ่าย)
// ให้ผู้ใช้ตรวจแล้วผ่านรายการเองในหน้าธุรกรรม CM — Post แล้วจับคู่ได้ตามปกติ (ยอด/วันที่เดียวกัน ระบบแนะนำให้)
const recordFee = async (req, res) => {
    const { id } = req.params;
    const { doc_id, gl_account_id } = req.body || {};
    if (!doc_id) return res.status(400).json({ error: 'กรุณาเลือกประเภทเอกสาร' });
    const client = await req.dbPool.connect();
    let header;
    try {
        await prepare(client);
        const l = (await client.query(`
            SELECT l.*, to_char(l.line_date, 'YYYY-MM-DD') AS d, s.status AS stmt_status, s.bank_account_id, ft.status AS fee_status
              FROM cm_bank_statement_line l JOIN cm_bank_statement s ON s.id = l.statement_id
              LEFT JOIN cm_transaction ft ON ft.id = l.fee_cm_transaction_id
             WHERE l.id = $1`, [id]).catch(async (e) => {
                if (e.code !== '42P01') throw e;
                return client.query(`
                    SELECT l.*, to_char(l.line_date, 'YYYY-MM-DD') AS d, s.status AS stmt_status, s.bank_account_id, NULL AS fee_status
                      FROM cm_bank_statement_line l JOIN cm_bank_statement s ON s.id = l.statement_id WHERE l.id = $1`, [id]);
            })).rows[0];
        if (!l) return res.status(404).json({ error: 'ไม่พบบรรทัด Statement' });
        if (l.stmt_status !== 'Confirmed') return res.status(400).json({ error: MATCH_MESSAGES.STMT_NOT_CONFIRMED });
        if (l.is_reconciled) return res.status(400).json({ error: MATCH_MESSAGES.LINE_RECONCILED });
        if (l.fee_cm_transaction_id && !['Voided', 'Deleted'].includes(l.fee_status || 'Deleted')) {
            return res.status(400).json({ error: 'บรรทัดนี้สร้างธุรกรรม CM ไว้แล้ว', code: 'FEE_EXISTS' });
        }
        const doc = (await client.query(`SELECT id, sys_doc_type FROM sa_module_document WHERE id = $1`, [doc_id])).rows[0];
        const isDep = Number(l.deposit_amount) > 0;
        if (!doc || !['70', '90'].includes(doc.sys_doc_type)) return res.status(400).json({ error: 'ประเภทเอกสารต้องเป็นค่าธรรมเนียมธนาคาร (70) หรือดอกเบี้ย (90)' });
        if (doc.sys_doc_type === '70' && isDep) return res.status(400).json({ error: 'รายการฝากบันทึกเป็นค่าธรรมเนียมไม่ได้ (ใช้ดอกเบี้ยรับ)', code: 'DIRECTION' });
        const acc = await accountInfo(client, l.bank_account_id);
        // อัตราแลกเปลี่ยนของบัญชีเงินตราต่างประเทศ: อัตราของรายการล่าสุดของบัญชีนี้ (ผู้ใช้ตรวจ/แก้ก่อน Post)
        let rate = 1;
        if (!acc.isBase) {
            const rr = (await client.query(`
                SELECT exchange_rate FROM (
                    SELECT exchange_rate, receipt_date AS d, id FROM cm_receipt WHERE bank_account_id = $1 AND COALESCE(exchange_rate, 0) > 0
                    UNION ALL
                    SELECT exchange_rate, payment_date, id FROM cm_payment WHERE bank_account_id = $1 AND COALESCE(exchange_rate, 0) > 0) x
                 WHERE d <= $2::date ORDER BY d DESC, id DESC LIMIT 1`, [acc.id, l.d])).rows[0];
            rate = Number(rr?.exchange_rate) || 1;
        }
        const amt = r2(isDep ? l.deposit_amount : l.withdrawal_amount);
        header = {
            doc_id: doc.id, doc_no: 'AUTO', doc_date: l.d, bank_account_id: acc.id, gl_account_id: gl_account_id || null,
            charge_type: doc.sys_doc_type === '70' ? 'BANK_CHARGE' : (isDep ? 'INTEREST_INCOME' : 'INTEREST_EXPENSE'),
            currency_code: acc.currency_code, exchange_rate: rate,
            total_amount_fc: amt, total_amount_lc: r2(amt * rate),
            description: [l.description, l.reference].filter(Boolean).join(' ') || null,
            ref_no: l.reference || null, created_by: req.headers.username || null,
        };
    } catch (err) {
        return res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        // คืน connection ทุกทาง รวมถึงตอบกลับกลางทางเมื่อตรวจไม่ผ่าน (user 2026-12-05, project_system_review_round2 ข้อ 2)
        client.release();
    }

    // สร้างผ่าน createTransaction เดิม (เลขที่เอกสาร/งวด/ยอด ตามกติกาเดียวกับหน้าธุรกรรม CM)
    const { createTransaction } = require('./cmTransactionController');
    const out = { code: 200, body: null };
    const fakeRes = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
    await createTransaction({ dbPool: req.dbPool, headers: req.headers, body: { header, details: [], applies: [], payments: [], whts: [], action: 'Save' } }, fakeRes);
    if (out.code !== 201) return res.status(out.code === 200 ? 500 : out.code).json({ error: out.body?.message || out.body?.error || 'สร้างธุรกรรม CM ไม่สำเร็จ' });
    const txId = out.body?.header?.id ?? out.body?.id;
    if (txId) await req.dbPool.query(`UPDATE cm_bank_statement_line SET fee_cm_transaction_id = $1 WHERE id = $2`, [txId, id]);
    res.status(201).json({ cm_transaction_id: txId || null, doc_no: out.body?.header?.doc_no ?? out.body?.doc_no ?? null });
};

module.exports = { fetchItems, match, unreconcileStatementLine, recordFee, suggest }; // suggest: ใช้ทดสอบการแนะนำจับคู่
