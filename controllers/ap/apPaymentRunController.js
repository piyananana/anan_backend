const { httpStatus } = require('../../utils/httpStatus');
const { openRefSelect, findOpenConflict, conflictMessage, assertRunLines } = require('../../utils/apPayGuard');
// controllers/ap/apPaymentRunController.js

const { generateNextRunNumber } = require('./apPaymentRunRunningController');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
// คิวผู้อนุมัติเก็บที่ตารางกลาง doc_approval (utils/docApproval.js, doc_kind 'AP_PAYRUN') — ตาราง ap_payment_run_approval เดิมเลิกใช้แล้ว
const DA = require('../../utils/docApproval');
const { loadPaymentPolicy, selfApproveFilter, assertNotSelfApprove, releaseBlockReason } = require('../../utils/apPaymentPolicy');
// เฟส 3: ระงับจ่าย / บัญชีผู้ขายรออนุมัติ (utils/apPaymentControl.js)
const PC = require('../../utils/apPaymentControl');
const KIND = 'AP_PAYRUN';
const apTransactionController = require('./apTransactionController');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { reasonOf, userIdOf, sendErr, blk } = require('../../utils/docAction');
// การหักต่อผู้ขาย (หัก ณ ที่จ่าย / หักมัดจำ) — เฟส 2 การจ่ายชำระใหม่ 2026-12-25
const RD = require('../../utils/apRunDeduction');

// --- Fallback auto-generate run_number PR-YYYYMMDD-NNN, used only when the
// admin has not enabled/configured auto-numbering in ap_payment_run_running ---
const generateRunNumberFallback = async (client, date) => {
    const d = new Date(date);
    const yyyy = d.getFullYear();
    const mm   = (d.getMonth() + 1).toString().padStart(2, '0');
    const dd   = d.getDate().toString().padStart(2, '0');
    const prefix = `PR-${yyyy}${mm}${dd}-`;
    const result = await client.query(
        `SELECT run_number FROM ap_payment_run WHERE run_number LIKE $1 ORDER BY run_number DESC LIMIT 1`,
        [prefix + '%']
    );
    let seq = 1;
    if (result.rows.length > 0) {
        const last = result.rows[0].run_number;
        const lastSeq = parseInt(last.substring(prefix.length), 10);
        if (!isNaN(lastSeq)) seq = lastSeq + 1;
    }
    return prefix + seq.toString().padStart(3, '0');
};

// ตั้งค่าที่ ap_payment_run_running_screen (ตั้งค่าเลขที่ใบอนุมัติจ่ายอัตโนมัติ) ก่อน
// ถ้ายังไม่ได้ตั้งค่า/ปิดใช้งานอยู่ ให้ใช้รูปแบบเดิม PR-YYYYMMDD-NNN แทน
const generateRunNumber = async (client, date) => {
    const configured = await generateNextRunNumber(client);
    if (configured) return configured;
    return generateRunNumberFallback(client, date);
};

// --- GET list ---
const fetchRows = async (req, res) => {
    const { status, date_from, date_to } = req.query;
    await ensureApPaymentRunColumns(req.dbPool);
    let query = `
        SELECT r.id, r.run_number, r.run_date, r.description,
               r.payment_date, r.payment_method_id, r.due_date_filter,
               pm.method_code AS payment_method_code, pm.method_name_th AS payment_method_name,
               r.total_amount_lc, r.status,
               f.format_code AS bank_file_format_code,
               f.format_name AS bank_file_format_name,
               cpc.config_name AS check_print_config_name,
               r.created_at, r.created_by
        FROM ap_payment_run r
        LEFT JOIN cm_bank_file_format f ON f.id = r.bank_file_format_id
        LEFT JOIN cm_payment_method pm ON pm.id = r.payment_method_id
        LEFT JOIN cm_check_print_config cpc ON cpc.id = r.check_print_config_id
        WHERE 1=1`;
    const params = [];
    let pi = 1;
    if (status && status !== 'All') { params.push(status); query += ` AND r.status = $${pi++}`; }
    else query += ` AND r.status <> 'Deleted'`; // ใบที่ลบแล้วแสดงเฉพาะเมื่อเลือกสถานะ Deleted
    if (date_from) { params.push(date_from); query += ` AND r.run_date >= $${pi++}`; }
    if (date_to)   { params.push(date_to);   query += ` AND r.run_date <= $${pi++}`; }
    query += ` ORDER BY r.run_date DESC, r.id DESC`;
    try {
        const result = await req.dbPool.query(query, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching ap_payment_run list:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- GET one with lines ---
const fetchRow = async (req, res) => {
    const { id } = req.params;
    try {
        await ensureApPaymentRunColumns(req.dbPool);
        const hRes = await req.dbPool.query(`
            SELECT r.id, r.run_number, r.run_date, r.description,
                   r.payment_date, r.payment_method_id, r.due_date_filter,
                   pm.method_code AS payment_method_code, pm.method_name_th AS payment_method_name,
                   r.bank_file_format_id, r.total_amount_lc, r.status,
                   f.format_code AS bank_file_format_code,
                   f.format_name AS bank_file_format_name,
                   r.check_print_config_id, cpc.config_name AS check_print_config_name,
                   r.created_by, r.updated_by, r.void_reason, r.cm_bank_account_id
            FROM ap_payment_run r
            LEFT JOIN cm_bank_file_format f ON f.id = r.bank_file_format_id
            LEFT JOIN cm_payment_method pm ON pm.id = r.payment_method_id
            LEFT JOIN cm_check_print_config cpc ON cpc.id = r.check_print_config_id
            WHERE r.id = $1`, [id]);
        if (hRes.rows.length === 0) return res.status(404).json({ message: 'Not found' });
        const header = hRes.rows[0];

        const lRes = await req.dbPool.query(`
            SELECT * FROM ap_payment_run_detail
            WHERE run_id = $1 ORDER BY sort_order, id`, [id]);

        await DA.ensureDocApprovalSchema(req.dbPool);
        const deductions = await RD.loadDeductions(req.dbPool, Number(id));
        const totals = await RD.runTotals(req.dbPool, Number(id));
        res.status(200).json({
            ...header, lines: lRes.rows, deductions, gross_amount_lc: totals.gross, total_amount_lc: totals.net,
            approvals: await DA.loadApprovals(req.dbPool, KIND, Number(id)),
            // ผู้ใช้นี้ปล่อยจ่าย (ส่งชำระ) ได้หรือไม่ ตามนโยบายผู้ปล่อยจ่าย
            release_block: header.status === 'Approved'
                ? await releaseBlockReason(req.dbPool, { id: Number(id), created_by: header.created_by },
                    Number(req.headers['userid']) || null, req.headers['username'] || null)
                : null,
            ...(await computeRunBlocks(req.dbPool, id)),
            reverse_history: await getReverseHistory(req.dbPool, 'ap_payment_run', id),
        });
    } catch (error) {
        console.error('Error fetching ap_payment_run:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- Helper: ensure new columns on ap_payment_run exist (idempotent) ---
const ensureApPaymentRunColumns = async (dbPool) => {
    await dbPool.query(`ALTER TABLE ap_payment_run ADD COLUMN IF NOT EXISTS cm_bank_account_id INTEGER`);
    await dbPool.query(`ALTER TABLE ap_payment_run ADD COLUMN IF NOT EXISTS payment_date DATE`);
    await dbPool.query(`ALTER TABLE ap_payment_run ADD COLUMN IF NOT EXISTS payment_method_id INTEGER`);
    await dbPool.query(`ALTER TABLE ap_payment_run ADD COLUMN IF NOT EXISTS due_date_filter DATE`);
    // รูปแบบเช็ค — ใช้เมื่อประเภทการชำระเป็น CHECK (คู่กับ bank_file_format_id ที่ใช้เมื่อเป็น TRANSFER)
    await dbPool.query(`ALTER TABLE ap_payment_run ADD COLUMN IF NOT EXISTS check_print_config_id INTEGER`);
    // ยกเลิกแบบมีเหตุผล (sql/ap_payment_run_reverse_to_draft.sql)
    await dbPool.query(`
        ALTER TABLE ap_payment_run
            ADD COLUMN IF NOT EXISTS void_reason TEXT,
            ADD COLUMN IF NOT EXISTS voided_by   VARCHAR(100),
            ADD COLUMN IF NOT EXISTS voided_at   TIMESTAMPTZ`);
};

// --- POST create (Draft) ---
const createRun = async (req, res) => {
    const {
        run_date, description, bank_file_format_id, cm_bank_account_id,
        payment_date, payment_method_id, due_date_filter, check_print_config_id,
        lines = [], deductions = [],
    } = req.body;
    const userName = req.headers['username'] || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureApPaymentRunColumns(req.dbPool);
        await RD.ensureDeductionTable(req.dbPool);
        // กันจ่ายซ้ำ: ใบเดียวกันซ้ำในฉบับ หรืออยู่ในใบขออนุมัติจ่าย/ชุดจ่ายอื่นที่ยังไม่จ่าย (2026-12-02)
        {
            const ids = lines.map(l => Number(l.ap_transaction_id)).filter(Boolean);
            if (new Set(ids).size !== ids.length) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'เลือกใบตั้งหนี้ซ้ำในใบขออนุมัติจ่ายเดียวกัน' }); }
            const c = await findOpenConflict(client, ids);
            if (c) { await client.query('ROLLBACK'); return res.status(400).json({ message: conflictMessage(c) }); }
        }
        await assertRunLines(client, lines); // ยอดจ่ายไม่เกินยอดคงค้าง / ผู้ขายตรงกับใบตั้งหนี้
        const runNumber = await generateRunNumber(client, run_date);
        const total = lines.reduce((s, l) => s + parseFloat(l.payment_amount_lc || 0), 0);
        const hRes = await client.query(`
            INSERT INTO ap_payment_run
                (run_number, run_date, description, bank_file_format_id, cm_bank_account_id,
                 payment_date, payment_method_id, due_date_filter, check_print_config_id,
                 total_amount_lc, status, created_by, updated_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Draft',$11,$11)
            RETURNING id, run_number, run_date, description, bank_file_format_id, cm_bank_account_id,
                      payment_date, payment_method_id, due_date_filter, check_print_config_id, total_amount_lc, status`,
            [runNumber, run_date, description || null, bank_file_format_id || null, cm_bank_account_id || null,
             payment_date || null, payment_method_id || null, due_date_filter || null, check_print_config_id || null,
             total, userName]);
        const runId = hRes.rows[0].id;

        for (let i = 0; i < lines.length; i++) {
            const l = lines[i];
            await client.query(`
                INSERT INTO ap_payment_run_detail
                    (run_id, ap_transaction_id, vendor_id, vendor_code, vendor_name_th,
                     bank_name, bank_branch_name, account_number, account_name,
                     invoice_no, invoice_date, due_date,
                     invoice_amount_lc, payment_amount_lc,
                     currency_code, exchange_rate, sort_order)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
                [runId, l.ap_transaction_id, l.vendor_id, l.vendor_code, l.vendor_name_th,
                 l.bank_name || null, l.bank_branch_name || null, l.account_number || null, l.account_name || null,
                 l.invoice_no, l.invoice_date || null, l.due_date || null,
                 l.invoice_amount_lc, l.payment_amount_lc,
                 l.currency_code || await getBaseCurrencyCode(client), l.exchange_rate || 1, i]);
        }
        const tot = await RD.saveDeductions(client, runId, lines, deductions);
        await client.query(`UPDATE ap_payment_run SET total_amount_lc=$1, gross_amount_lc=$2 WHERE id=$3`, [tot.net, tot.gross, runId]);
        await client.query('COMMIT');
        const full = await req.dbPool.query(`
            SELECT r.*, f.format_code AS bank_file_format_code, f.format_name AS bank_file_format_name
            FROM ap_payment_run r LEFT JOIN cm_bank_file_format f ON f.id = r.bank_file_format_id
            WHERE r.id=$1`, [runId]);
        const linesRes = await req.dbPool.query(`SELECT * FROM ap_payment_run_detail WHERE run_id=$1 ORDER BY sort_order, id`, [runId]);
        res.status(201).json({ ...full.rows[0], lines: linesRes.rows, deductions: await RD.loadDeductions(req.dbPool, runId) });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.status) return res.status(error.status).json({ message: error.message });
        console.error('Error creating ap_payment_run:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally {
        client.release();
    }
};

// --- PUT update (Draft only) ---
const updateRun = async (req, res) => {
    const { id } = req.params;
    const {
        run_date, description, bank_file_format_id, cm_bank_account_id,
        payment_date, payment_method_id, due_date_filter, check_print_config_id,
        lines = [], deductions = [],
    } = req.body;
    const userName = req.headers['username'] || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureApPaymentRunColumns(req.dbPool);
        await RD.ensureDeductionTable(req.dbPool);
        const existing = await client.query(`SELECT status FROM ap_payment_run WHERE id=$1`, [id]);
        if (existing.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        if (existing.rows[0].status !== 'Draft') { await client.query('ROLLBACK'); return res.status(400).json({ message: 'แก้ไขได้เฉพาะเอกสาร Draft เท่านั้น' }); }
        // กันจ่ายซ้ำ (ไม่นับฉบับนี้เอง) (2026-12-02)
        {
            const ids = lines.map(l => Number(l.ap_transaction_id)).filter(Boolean);
            if (new Set(ids).size !== ids.length) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'เลือกใบตั้งหนี้ซ้ำในใบขออนุมัติจ่ายเดียวกัน' }); }
            const c = await findOpenConflict(client, ids, { excludeRunId: Number(id) });
            if (c) { await client.query('ROLLBACK'); return res.status(400).json({ message: conflictMessage(c) }); }
        }
        await assertRunLines(client, lines); // ยอดจ่ายไม่เกินยอดคงค้าง / ผู้ขายตรงกับใบตั้งหนี้

        const total = lines.reduce((s, l) => s + parseFloat(l.payment_amount_lc || 0), 0);
        await client.query(`
            UPDATE ap_payment_run
               SET run_date=$1, description=$2, bank_file_format_id=$3, cm_bank_account_id=$4,
                   payment_date=$5, payment_method_id=$6, due_date_filter=$7, check_print_config_id=$11,
                   total_amount_lc=$8, updated_at=NOW(), updated_by=$9
             WHERE id=$10`,
            [run_date, description || null, bank_file_format_id || null, cm_bank_account_id || null,
             payment_date || null, payment_method_id || null, due_date_filter || null,
             total, userName, id, check_print_config_id || null]);

        await client.query(`DELETE FROM ap_payment_run_detail WHERE run_id=$1`, [id]);
        for (let i = 0; i < lines.length; i++) {
            const l = lines[i];
            await client.query(`
                INSERT INTO ap_payment_run_detail
                    (run_id, ap_transaction_id, vendor_id, vendor_code, vendor_name_th,
                     bank_name, bank_branch_name, account_number, account_name,
                     invoice_no, invoice_date, due_date,
                     invoice_amount_lc, payment_amount_lc,
                     currency_code, exchange_rate, sort_order)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
                [id, l.ap_transaction_id, l.vendor_id, l.vendor_code, l.vendor_name_th,
                 l.bank_name || null, l.bank_branch_name || null, l.account_number || null, l.account_name || null,
                 l.invoice_no, l.invoice_date || null, l.due_date || null,
                 l.invoice_amount_lc, l.payment_amount_lc,
                 l.currency_code || await getBaseCurrencyCode(client), l.exchange_rate || 1, i]);
        }
        const tot = await RD.saveDeductions(client, Number(id), lines, deductions);
        await client.query(`UPDATE ap_payment_run SET total_amount_lc=$1, gross_amount_lc=$2 WHERE id=$3`, [tot.net, tot.gross, id]);
        await client.query('COMMIT');
        const full = await req.dbPool.query(`
            SELECT r.*, f.format_code AS bank_file_format_code, f.format_name AS bank_file_format_name
            FROM ap_payment_run r LEFT JOIN cm_bank_file_format f ON f.id = r.bank_file_format_id
            WHERE r.id=$1`, [id]);
        const linesRes = await req.dbPool.query(`SELECT * FROM ap_payment_run_detail WHERE run_id=$1 ORDER BY sort_order, id`, [id]);
        res.status(200).json({ ...full.rows[0], lines: linesRes.rows, deductions: await RD.loadDeductions(req.dbPool, Number(id)) });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.status) return res.status(error.status).json({ message: error.message });
        console.error('Error updating ap_payment_run:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally {
        client.release();
    }
};

// --- ส่งอนุมัติ / อนุมัติ / ปฏิเสธ — คิวผู้อนุมัติของเมนู (ผูกกับ menu_id ของหน้าจอ Payment Run) ที่ตารางกลาง doc_approval ---
// ไม่มีผู้อนุมัติ = ตาม sa_menu.no_approver_action (ให้ผ่าน -> Approved ทันที / ไม่ให้ผ่าน -> ส่งไม่ได้)
const approvalAction = (label, okMsg, work) => async (req, res) => {
    const { id } = req.params;
    const ctx = {
        userId: Number(req.headers['userid']) || null, userName: req.headers['username'] || null,
        menuId: req.body?.menu_id, remarks: req.body?.remarks,
    };
    if (label !== 'submitting' && !ctx.userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    if (label === 'submitting' && !ctx.menuId) return res.status(400).json({ message: 'ต้องระบุ menu_id' });
    try { await req.dbPool.query(`ALTER TABLE ap_payment_run ADD COLUMN IF NOT EXISTS approval_mode VARCHAR(10) DEFAULT 'ALL'`); } catch (_) {}
    await DA.ensureDocApprovalSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const run = (await client.query(`SELECT * FROM ap_payment_run WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!run) throw DA.httpErr(404, 'Not found');
        await work(client, run, ctx);
        await client.query('COMMIT');
        res.status(200).json({ message: okMsg });
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error(`Error ${label} ap_payment_run:`, error);
        res.status(httpStatus(error)).json({ message: error.status ? error.message : 'Internal server error' });
    } finally { client.release(); }
};

const markApproved = (client, id, userName) => client.query(`
    UPDATE ap_payment_run SET status='Approved', updated_at=NOW(), updated_by=$1 WHERE id=$2`, [userName, id]);

// PUT submit (Draft → Submitted / ไม่มีผู้อนุมัติ + ให้ผ่าน → Approved)
const submitRun = approvalAction('submitting', 'ส่งอนุมัติสำเร็จ', async (client, run, { menuId, userName }) => {
    if (run.status !== 'Draft') throw DA.httpErr(400, 'ส่งอนุมัติได้เฉพาะเอกสาร Draft เท่านั้น');
    await assertRunBank(client, run);
    await assertRunPayable(client, run);
    // วงเงินอนุมัติจ่ายของผู้อนุมัติ เทียบกับยอดจ่ายสุทธิของรอบ (สกุลเงินหลัก หลังหัก ณ ที่จ่าย/มัดจำ = เงินออกจริง เหมือนใบจ่ายชำระ)
    const total = (await RD.runTotals(client, run.id)).net;
    // นโยบายการจ่ายไม่ให้อนุมัติเอง -> ตัดผู้จัดทำออกจากคิว (utils/apPaymentPolicy.js)
    const q = await DA.buildQueue(client, { kind: KIND, recordId: run.id, menuId, paymentAmount: total,
        filter: selfApproveFilter(await loadPaymentPolicy(client), run.created_by) });
    await client.query(`
        UPDATE ap_payment_run SET status='Submitted', approval_mode=$1, updated_at=NOW(), updated_by=$2 WHERE id=$3`,
        [q.mode, userName, run.id]);
    if (q.count === 0) await markApproved(client, run.id, userName);
});

// --- ถอย / ยกเลิก / ลบ: เงื่อนไข ---
// ใบจ่ายชำระ (ap_transaction) ที่ส่งชำระสร้างจากรอบนี้และยังไม่ถูกยกเลิก/ลบ — ต้องจัดการในหน้าจอ AP ก่อน
const activePaymentsOf = async (db, id) => {
    await ensureRunPaymentTable(db);
    return (await db.query(`
        SELECT string_agg(t.doc_no, ', ' ORDER BY t.id) AS docs
          FROM ap_payment_run_payment p JOIN ap_transaction t ON t.id = p.ap_transaction_id
         WHERE p.run_id = $1 AND t.status NOT IN ('Void', 'Deleted')`, [id])).rows[0].docs;
};

const computeRunBlocks = async (db, id) => {
    const r = (await db.query(`SELECT status FROM ap_payment_run WHERE id = $1`, [id])).rows[0];
    if (!r) return {};
    const pays = await activePaymentsOf(db, id);
    const payBlock = pays
        ? blk('REF_DOCS', `มีใบจ่ายชำระที่สร้างจากรอบนี้ (${pays}) ต้องถอย/ยกเลิกหรือลบในหน้าจอเจ้าหนี้ก่อน`, pays)
        : null;
    const voided = blk('VOIDED', 'ใบอนุมัติจ่ายนี้ถูกยกเลิกหรือลบแล้ว');
    const out = { reverse_block: null, void_block: null, delete_block: null };
    switch (r.status) {
        case 'Submitted': out.void_block = blk('NOT_APPROVED', 'ใบที่รออนุมัติให้ถอยเป็นร่างแล้วลบแทนการยกเลิก'); break;
        case 'Approved': out.reverse_block = payBlock; out.void_block = payBlock; break;
        case 'Completed':
            out.reverse_block = payBlock;
            out.void_block = blk('NOT_APPROVED', 'ใบที่ส่งชำระแล้วยกเลิกไม่ได้ ถอยการส่งชำระก่อน');
            break;
        case 'Draft':
            out.reverse_block = blk('NOT_REVERSIBLE', 'ถอยได้เฉพาะใบที่ส่งอนุมัติ อนุมัติแล้ว หรือส่งชำระแล้ว');
            out.void_block = blk('NOT_POSTED', 'ใบที่ยังเป็นร่างให้ลบแทนการยกเลิก');
            break;
        default: out.reverse_block = voided; out.void_block = voided;
    }
    if (r.status !== 'Draft') {
        out.delete_block = ['Void', 'Deleted'].includes(r.status)
            ? voided : blk('NOT_DRAFT', 'ลบได้เฉพาะร่าง ใบที่ส่งอนุมัติแล้วต้องถอยเป็นร่างก่อน');
    }
    return out;
};

const runAction = async (req, res, kind, label, work) => {
    const { id } = req.params;
    const reason = reasonOf(req);
    if (!reason) return sendErr(res, 400, `กรุณาระบุเหตุผล${label}`);
    const client = await req.dbPool.connect();
    try {
        await ensureApPaymentRunColumns(client);
        await client.query('BEGIN');
        const run = (await client.query(`SELECT * FROM ap_payment_run WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!run) { await client.query('ROLLBACK'); return sendErr(res, 404, 'Not found'); }
        const b = (await computeRunBlocks(client, id))[kind];
        if (b) { await client.query('ROLLBACK'); return sendErr(res, 400, b.message, { code: b.code, ref: b.ref }); }
        const userName = req.headers['username'] || null;
        const toStatus = await work(client, run, { reason, userName });
        await logReverse(client, {
            sysModule: '21', tableName: 'ap_payment_run', recordId: Number(id), docNo: run.run_number,
            fromStatus: run.status, toStatus, reason, userId: userIdOf(req),
        });
        await client.query('COMMIT');
        res.status(200).json({ message: 'OK', status: toStatus });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error(`Error ${kind} ap_payment_run:`, error);
        sendErr(res, 500, error.message || 'Internal server error');
    } finally { client.release(); }
};

// --- PUT reverse { reason } ---
// Submitted / Approved -> Draft: ผู้อนุมัติที่ยังไม่ตัดสินถูกข้าม แก้ไขแล้วส่งอนุมัติใหม่ได้
// Completed -> Approved: ใบจ่ายชำระที่สร้างไว้ถูกยกเลิก/ลบหมดแล้ว — ส่งชำระใหม่ได้
// ทั้งสองกรณีล้างการผูกใบจ่ายที่ยกเลิก/ลบแล้ว (ap_payment_run_payment) เพื่อให้ส่งชำระใหม่สร้างใบให้อีกครั้ง
const reverseRun = (req, res) => runAction(req, res, 'reverse_block', 'การถอยเอกสาร', async (client, run, { userName }) => {
    await client.query(`DELETE FROM ap_payment_run_payment WHERE run_id=$1`, [run.id]);
    if (run.status === 'Completed') {
        await client.query(`UPDATE ap_payment_run SET status='Approved', updated_at=NOW(), updated_by=$1 WHERE id=$2`, [userName, run.id]);
        return 'Approved';
    }
    await DA.ensureDocApprovalSchema(client);
    await DA.skipPending(client, KIND, run.id);
    await client.query(`UPDATE ap_payment_run SET status='Draft', updated_at=NOW(), updated_by=$1 WHERE id=$2`, [userName, run.id]);
    return 'Draft';
});

// --- PUT void { reason } (Approved เท่านั้น — ยังไม่มีใบจ่ายชำระที่ใช้งานอยู่) ---
const voidRun = (req, res) => runAction(req, res, 'void_block', 'การยกเลิก', async (client, run, { reason, userName }) => {
    await client.query(`DELETE FROM ap_payment_run_payment WHERE run_id=$1`, [run.id]);
    await client.query(`
        UPDATE ap_payment_run SET status='Void', void_reason=$1, voided_by=$2, voided_at=NOW(), updated_at=NOW(), updated_by=$2
         WHERE id=$3`, [reason, userName, run.id]);
    return 'Void';
});

// --- DELETE { reason } (Draft เท่านั้น — เก็บไว้ด้วยสถานะ Deleted ตรวจสอบได้แต่นำกลับมาใช้ไม่ได้) ---
const deleteRun = (req, res) => runAction(req, res, 'delete_block', 'การลบ', async (client, run, { userName }) => {
    await client.query(`UPDATE ap_payment_run SET status='Deleted', updated_at=NOW(), updated_by=$1 WHERE id=$2`, [userName, run.id]);
    return 'Deleted';
});

// PUT approve (Submitted → Approved เมื่ออนุมัติครบตามลำดับ หรือคนใดคนหนึ่งถ้า ANY)
const approveRun = approvalAction('approving', 'อนุมัติสำเร็จ', async (client, run, { userId, userName, remarks }) => {
    if (run.status !== 'Submitted') throw DA.httpErr(400, 'อนุมัติได้เฉพาะเอกสาร Submitted เท่านั้น');
    await assertNotSelfApprove(client, run.created_by, userId, userName);
    const done = await DA.approveStep(client, { kind: KIND, recordId: run.id, userId, mode: run.approval_mode, remarks });
    if (done) await markApproved(client, run.id, userName);
});

// PUT reject (Submitted → Draft — ปฏิเสธ = ย้อนกลับไปเป็นร่างให้ผู้ส่งแก้ไขหรือลบทิ้งเองได้)
const rejectRun = approvalAction('rejecting', 'ปฏิเสธและส่งกลับไปเป็นร่างสำเร็จ', async (client, run, { userId, userName, remarks }) => {
    if (run.status !== 'Submitted') throw DA.httpErr(400, 'ปฏิเสธได้เฉพาะเอกสาร Submitted เท่านั้น');
    await DA.rejectStep(client, { kind: KIND, recordId: run.id, userId, remarks });
    await client.query(`UPDATE ap_payment_run SET status='Draft', updated_at=NOW(), updated_by=$1 WHERE id=$2`, [userName, run.id]);
});

// --- GET runs pending current user's approval (ถึงคิวผู้ใช้นี้) ---
const fetchMyPending = async (req, res) => {
    const userId = Number(req.headers['userid']);
    if (!userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    try {
        try { await req.dbPool.query(`ALTER TABLE ap_payment_run ADD COLUMN IF NOT EXISTS approval_mode VARCHAR(10) DEFAULT 'ALL'`); } catch (_) {}
        await DA.ensureDocApprovalSchema(req.dbPool);
        const result = await req.dbPool.query(`
            SELECT r.id, r.run_number, r.run_date, r.description, r.total_amount_lc, r.status, r.created_by
            FROM ap_payment_run r
            WHERE r.status = 'Submitted' AND ${DA.myTurnSql('r', '$1', '$2')}
            ORDER BY r.run_date DESC, r.id DESC`, [KIND, userId]);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching pending approvals:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- GET open invoices for payment run picker ---
const fetchOpenInvoicesForRun = async (req, res) => {
    const { vendor_code, date_from, date_to, payment_method_id, due_date_max, ref_no, run_id } = req.query;
    const exRun = parseInt(run_id, 10) || null; // ฉบับที่กำลังแก้ — ไม่นับว่าซ้ำ
    await req.dbPool.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS payment_method_id INTEGER`).catch(() => {});
    await PC.ensureControlSchema(req.dbPool);
    let query = `
        SELECT t.id AS txn_id, t.doc_no, t.doc_date, t.due_date, t.ref_no,
               t.total_amount_lc, t.balance_amount_lc,
               t.currency_code, t.exchange_rate,
               v.id AS vendor_id, v.vendor_code, v.vendor_name_th, v.vendor_name_en,
               b.bank_name, b.branch_name AS bank_branch_name,
               b.account_number, b.account_name,
               t.branch_id, ${openRefSelect('t', exRun ? String(exRun) : 'NULL')},
               v.payment_hold AS vendor_hold, v.payment_hold_reason AS vendor_hold_reason,
               t.payment_hold AS invoice_hold, t.payment_hold_reason AS invoice_hold_reason,
               (SELECT c.status FROM ap_vendor_bank_change c WHERE c.vendor_id = v.id
                   AND (c.status = 'Pending' OR (c.status = 'Approved' AND c.effective_at > NOW()))
                 ORDER BY c.id DESC LIMIT 1) AS bank_change_status
        FROM ap_transaction t
        JOIN sa_module_document d ON d.id = t.doc_id
        JOIN ap_vendor v ON v.id = t.vendor_id
        LEFT JOIN ap_vendor_bank_account b ON b.vendor_id = t.vendor_id AND b.is_default = true
        WHERE t.status = 'Posted'
          AND t.balance_amount_lc > 0.005
          AND d.sys_doc_type IN ('10','50','55')`;
    const params = [];
    let pi = 1;
    if (vendor_code) { params.push(`%${vendor_code.toUpperCase()}%`); query += ` AND UPPER(v.vendor_code) LIKE $${pi++}`; }
    // ค้นหาด้วยเลขที่ใบกำกับสินค้าผู้ขาย — ref_no คือฟิลด์ที่ GRN Billing ('11' ใน IM) บันทึกไว้ตอนสร้างใบตั้งหนี้อัตโนมัติ
    if (ref_no)      { params.push(`%${ref_no.toUpperCase()}%`); query += ` AND UPPER(COALESCE(t.ref_no,'')) LIKE $${pi++}`; }
    if (date_from)   { params.push(date_from); query += ` AND t.doc_date >= $${pi++}`; }
    if (date_to)     { params.push(date_to);   query += ` AND t.doc_date <= $${pi++}`; }
    // ใช้กรองเจ้าหนี้ — ตัดเฉพาะเจ้าหนี้ที่ตั้ง "ประเภทการชำระหลัก" เป็นประเภทอื่น
    // ผู้ขายที่ยังไม่ได้ตั้งประเภทการชำระหลักยังแสดง (เดิมตัดทิ้ง → ใบตั้งหนี้หายจากหน้าต่างเลือก ทั้งที่รายงานกำหนดชำระมี)
    if (payment_method_id) { params.push(payment_method_id); query += ` AND (v.payment_method_id IS NULL OR v.payment_method_id = $${pi++})`; }
    // ใช้กรองใบแจ้งหนี้ที่ครบกำหนดชำระแล้ว ไม่เกินวันที่ระบุ
    if (due_date_max)      { params.push(due_date_max);      query += ` AND t.due_date <= $${pi++}`; }
    query += ` ORDER BY v.vendor_code, t.doc_date, t.id`;
    try {
        const result = await req.dbPool.query(query, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching open invoices for payment run:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- Helper: ensure the run→ap_transaction traceability table exists ---
const ensureRunPaymentTable = async (pool) => {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS ap_payment_run_payment (
            id                SERIAL PRIMARY KEY,
            run_id            INTEGER NOT NULL REFERENCES ap_payment_run(id) ON DELETE CASCADE,
            vendor_id         INTEGER NOT NULL,
            ap_transaction_id INTEGER NOT NULL REFERENCES ap_transaction(id),
            created_at        TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(run_id, vendor_id)
        )
    `);
};

// --- PUT finalize (Approved → Completed): ส่งชำระ ---
// สร้างธุรกรรมจ่ายชำระ (ap_transaction, doc type ที่เลือก) จริง 1 ใบต่อ 1 เจ้าหนี้ที่มีอยู่ในใบอนุมัติจ่าย
// โดยเรียกใช้ apTransactionController.createTransaction ตัวเดียวกับที่หน้าจอ AP Transaction ใช้
// (ไม่สร้าง GL posting แยกเองอีกต่อไป — เลิกใช้กลไก postRun/postGl เดิมทั้งหมด)
// body: { doc_id, post: true|false } — post=true จะ Post GL ทันที, false จะสร้างเป็น Draft
// รองรับการเรียกซ้ำ (idempotent): เจ้าหนี้ที่สร้างธุรกรรมสำเร็จไปแล้วในครั้งก่อนจะถูกข้าม
const finalizeRun = async (req, res) => {
    const { id } = req.params;
    const { doc_id, post } = req.body || {};
    const userName = req.headers['username'] || null;
    if (!doc_id) return res.status(400).json({ message: 'ต้องระบุประเภทเอกสาร' });
    try {
        await ensureRunPaymentTable(req.dbPool);

        const runRes = await req.dbPool.query(`SELECT * FROM ap_payment_run WHERE id=$1`, [id]);
        if (runRes.rows.length === 0) return res.status(404).json({ message: 'Not found' });
        const run = runRes.rows[0];
        if (run.status !== 'Approved') {
            return res.status(400).json({ message: 'ส่งชำระได้เฉพาะเอกสารที่อนุมัติแล้วเท่านั้น' });
        }
        try { await assertRunBank(req.dbPool, run); } catch (e) { return res.status(400).json({ message: e.message }); }
        // ผู้ปล่อยจ่าย (แยกหน้าที่) + ผู้ขาย/ใบที่ระงับจ่าย + บัญชีผู้ขายรออนุมัติ — เฟส 3
        const relBlock = await releaseBlockReason(req.dbPool, run, Number(req.headers['userid']) || null, userName);
        if (relBlock) return res.status(403).json({ message: relBlock, code: 'RELEASER' });
        try { await assertRunPayable(req.dbPool, run); } catch (e) { return res.status(400).json({ message: e.message, code: e.code }); }

        const docRes = await req.dbPool.query(`SELECT * FROM sa_module_document WHERE id=$1`, [doc_id]);
        if (docRes.rows.length === 0) return res.status(400).json({ message: 'ไม่พบประเภทเอกสารที่เลือก' });

        const linesRes = await req.dbPool.query(
            `SELECT * FROM ap_payment_run_detail WHERE run_id=$1 ORDER BY sort_order, id`, [id]);
        const lines = linesRes.rows;
        if (lines.length === 0) return res.status(400).json({ message: 'ไม่มีรายการที่จะจ่ายชำระ' });

        // การหักต่อผู้ขาย + ประเภทการชำระจริงของใบ (เดิมส่ง TRANSFER เสมอ แม้เลือกเช็ค)
        const deductions = await RD.loadDeductions(req.dbPool, Number(id));
        const method = run.payment_method_id
            ? (await req.dbPool.query(`SELECT id, method_code, method_name_th, method_type FROM cm_payment_method WHERE id=$1`, [run.payment_method_id])).rows[0]
            : null;
        const alreadyDoneRes = await req.dbPool.query(
            `SELECT vendor_id FROM ap_payment_run_payment WHERE run_id=$1`, [id]);
        const alreadyDoneVendorIds = new Set(alreadyDoneRes.rows.map(r => r.vendor_id));

        const byVendor = new Map();
        for (const l of lines) {
            if (!byVendor.has(l.vendor_id)) byVendor.set(l.vendor_id, []);
            byVendor.get(l.vendor_id).push(l);
        }

        const created = [];
        const errors = [];
        for (const [vendorId, vLines] of byVendor) {
            if (alreadyDoneVendorIds.has(vendorId)) continue; // สร้างธุรกรรมให้เจ้าหนี้รายนี้ไปแล้วในครั้งก่อน
            try {
                const vRes = await req.dbPool.query(`SELECT * FROM ap_vendor WHERE id=$1`, [vendorId]);
                const vendor = vRes.rows[0];
                if (!vendor) { errors.push({ vendor_id: vendorId, message: 'ไม่พบเจ้าหนี้' }); continue; }

                const currencyCode = vLines[0].currency_code || await getBaseCurrencyCode(req.dbPool);
                const currencyRes = await req.dbPool.query(
                    `SELECT id FROM cd_currency WHERE currency_code=$1 LIMIT 1`, [currencyCode]);
                const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
                const grossLc = r2(vLines.reduce((s, l) => s + parseFloat(l.payment_amount_lc || 0), 0));
                const vDed = deductions.filter(d => Number(d.vendor_id) === Number(vendorId));
                const whtDed = vDed.filter(d => d.kind === 'WHT');
                const advDed = vDed.filter(d => d.kind === 'ADVANCE');
                const cnDed = vDed.filter(d => d.kind === 'CN');
                // ยอดเงินออกจริง = ยอดจ่ายใบตั้งหนี้ - หัก ณ ที่จ่าย - หักมัดจำ (ใบจ่ายชำระเก็บยอดสุทธิที่ total_amount)
                const totalLc = r2(grossLc - vDed.reduce((s, d) => s + Number(d.amount_lc || 0), 0));
                const docDate = run.payment_date || run.run_date;
                // มัดจำต้องยังเหลือพอ ณ ตอนส่งชำระ (อาจถูกใช้ที่หน้าธุรกรรมเจ้าหนี้ไปหลังอนุมัติ)
                const advRates = new Map();
                for (const d of advDed) {
                    const a = (await req.dbPool.query(`SELECT doc_no, status, balance_amount_lc::float AS bal, exchange_rate::float AS rate FROM ap_transaction WHERE id=$1`, [d.advance_id])).rows[0];
                    if (!a || a.status !== 'Posted' || a.bal < Number(d.amount_lc) - 0.005) {
                        throw new Error(`ใบมัดจำ ${d.advance_doc_no || d.advance_id} คงเหลือไม่พอหัก ${Number(d.amount_lc).toLocaleString('en-US', { minimumFractionDigits: 2 })} — ถอยใบขออนุมัติจ่ายเป็นร่างแล้วแก้รายการหัก`);
                    }
                    advRates.set(d.advance_id, a.rate || 1);
                }
                // ใบลดหนี้ต้องยังเหลือพอ ณ ตอนส่งชำระ (อาจถูกหักที่หน้าธุรกรรมเจ้าหนี้ไปหลังอนุมัติ)
                for (const d of cnDed) {
                    const c = (await req.dbPool.query(`SELECT doc_no, status, balance_amount_lc::float AS bal, exchange_rate::float AS rate FROM ap_transaction WHERE id=$1`, [d.advance_id])).rows[0];
                    if (!c || c.status !== 'Posted' || c.bal < Number(d.amount_lc) - 0.005) {
                        throw new Error(`ใบลดหนี้ ${d.advance_doc_no || d.advance_id} คงเหลือไม่พอหัก ${Number(d.amount_lc).toLocaleString('en-US', { minimumFractionDigits: 2 })} — ถอยใบขออนุมัติจ่ายเป็นร่างแล้วแก้รายการหัก`);
                    }
                    advRates.set(d.advance_id, c.rate || 1);
                }

                const header = {
                    doc_id,
                    doc_no: 'AUTO',
                    doc_date: docDate,
                    vendor_id: vendorId,
                    vendor_code: vendor.vendor_code,
                    vendor_name_th: vendor.vendor_name_th,
                    ap_account_id: vendor.ap_account_id || null,
                    currency_id: currencyRes.rows[0]?.id || null,
                    currency_code: currencyCode,
                    exchange_rate: vLines[0].exchange_rate || 1,
                    subtotal_fc: totalLc, before_vat_fc: totalLc, total_amount_fc: totalLc,
                    subtotal_lc: totalLc, before_vat_lc: totalLc, total_amount_lc: totalLc,
                    ref_no: run.run_number,
                    description: run.description || `Payment for ${run.run_number}`,
                    created_by: userName,
                };
                const applies = [
                    ...vLines.map(l => ({
                        applied_to_id: l.ap_transaction_id,
                        applied_amount_lc: parseFloat(l.payment_amount_lc || 0),
                        applied_amount_fc: parseFloat(l.payment_amount_lc || 0),
                        apply_type: 'invoice',
                    })),
                    // หักเงินมัดจำ — ยอดสกุลเงินของใบมัดจำ = ยอดบาท / อัตราของใบมัดจำ
                    ...advDed.map(d => ({
                        applied_to_id: d.advance_id,
                        applied_amount_lc: Number(d.amount_lc),
                        applied_amount_fc: r2(Number(d.amount_lc) / (advRates.get(d.advance_id) || 1)),
                        apply_type: 'advance',
                    })),
                    // หักใบลดหนี้ — ยอดสกุลเงินของใบลดหนี้ = ยอดบาท / อัตราของใบลดหนี้
                    ...cnDed.map(d => ({
                        applied_to_id: d.advance_id,
                        applied_amount_lc: Number(d.amount_lc),
                        applied_amount_fc: r2(Number(d.amount_lc) / (advRates.get(d.advance_id) || 1)),
                        apply_type: 'cn',
                    })),
                ];
                const whts = whtDed.map(d => ({
                    wht_type: d.wht_type, wht_type_id: d.wht_type_id, income_type: d.income_type,
                    wht_rate: d.wht_rate, base_amount_lc: d.base_amount_lc, wht_amount_lc: d.amount_lc,
                    description: `${run.run_number}`,
                }));
                // ยอดสุทธิ 0 (หักมัดจำ/ภาษีครบ) ไม่มีเงินออก จึงไม่มีบรรทัดช่องทางจ่าย
                const payments = totalLc > 0.005 ? [{
                    payment_method_id: run.payment_method_id || null,
                    payment_method_code: method?.method_code || null,
                    payment_method_name: method?.method_name_th || null,
                    payment_method_type: method?.method_type || 'TRANSFER',
                    cm_bank_account_id: run.cm_bank_account_id || null,
                    amount_lc: totalLc, amount_fc: totalLc,
                    payment_date: docDate,
                }] : [];

                const fakeReq = {
                    body: { header, details: [], applies, payments, whts, action: post ? 'Post' : 'Draft' },
                    dbPool: req.dbPool,
                };
                let captured = null;
                const fakeRes = {
                    status(code) { this.code = code; return this; },
                    json(body) { captured = { code: this.code, body }; },
                };
                await apTransactionController.createTransaction(fakeReq, fakeRes);

                if (captured && captured.code >= 200 && captured.code < 300) {
                    created.push({ vendor_id: vendorId, ap_transaction_id: captured.body.id, doc_no: captured.body.doc_no });
                    await req.dbPool.query(
                        `INSERT INTO ap_payment_run_payment (run_id, vendor_id, ap_transaction_id) VALUES ($1,$2,$3)
                         ON CONFLICT (run_id, vendor_id) DO NOTHING`,
                        [id, vendorId, captured.body.id]);
                    await RD.tagRunBankItems(req.dbPool, captured.body.id); // Post ทันที: ผูกรายการธนาคารกับรอบ
                } else {
                    errors.push({ vendor_id: vendorId, message: captured?.body?.message || 'สร้างธุรกรรมไม่สำเร็จ' });
                }
            } catch (e) {
                errors.push({ vendor_id: vendorId, message: e.message });
            }
        }

        // ปิดใบอนุมัติจ่ายเป็น Completed เฉพาะเมื่อสร้างธุรกรรมครบทุกเจ้าหนี้แล้ว (รวมครั้งก่อนหน้าถ้ามี)
        const doneCountRes = await req.dbPool.query(
            `SELECT COUNT(DISTINCT vendor_id) FROM ap_payment_run_payment WHERE run_id=$1`, [id]);
        const doneCount = parseInt(doneCountRes.rows[0].count, 10);
        if (doneCount >= byVendor.size) {
            await req.dbPool.query(
                `UPDATE ap_payment_run SET status='Completed', updated_at=NOW(), updated_by=$1 WHERE id=$2`,
                [userName, id]);
        }

        res.status(200).json({
            message: errors.length === 0
                ? 'ส่งชำระสำเร็จ'
                : `สร้างธุรกรรมสำเร็จ ${created.length} ใบ, ล้มเหลว ${errors.length} รายการ`,
            created, errors,
        });
    } catch (error) {
        console.error('Error finalizing ap_payment_run:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    }
};

// ประเภทการชำระที่เงินออกจากบัญชีธนาคาร ต้องระบุ "จ่ายจากบัญชีธนาคาร" — ไม่งั้นไม่เกิดรายการธนาคาร (cm_payment)
// จึงกระทบยอดธนาคาร/ทะเบียนเช็คไม่ได้ และเช็คถูกปฏิเสธตอน Post (เฟส 2 การจ่ายชำระใหม่ 2026-12-25)
const BANK_METHOD_TYPES = ['TRANSFER', 'CHECK', 'MOBILE_BANKING'];
const assertRunBank = async (db, run) => {
    if (!run.payment_method_id || run.cm_bank_account_id) return;
    const m = (await db.query(`SELECT method_type FROM cm_payment_method WHERE id=$1`, [run.payment_method_id])).rows[0];
    if (m && BANK_METHOD_TYPES.includes(String(m.method_type || '').toUpperCase())) {
        throw DA.httpErr(400, 'กรุณาเลือก "จ่ายจากบัญชีธนาคาร" ก่อน (ประเภทการชำระนี้จ่ายผ่านธนาคาร)');
    }
};

// ผู้ขาย/ใบตั้งหนี้ในรอบที่ระงับจ่าย + (ถ้าโอน) ผู้ขายที่บัญชีรับเงินรออนุมัติ/อยู่ในช่วงพัก — โยน 400
const assertRunPayable = async (db, run) => {
    const lines = (await db.query(`SELECT vendor_id, ap_transaction_id FROM ap_payment_run_detail WHERE run_id=$1`, [run.id])).rows;
    const m = run.payment_method_id
        ? (await db.query(`SELECT method_type FROM cm_payment_method WHERE id=$1`, [run.payment_method_id])).rows[0] : null;
    await PC.assertPayable(db, {
        vendorIds: lines.map((l) => l.vendor_id), invoiceIds: lines.map((l) => l.ap_transaction_id),
        transfer: PC.isTransferType(m?.method_type),
    });
};

// --- GET /ap_payment_run/bank_accounts — บัญชีธนาคารที่ใช้จ่ายได้ (ไม่รวมกองเงินสดย่อย) ---
const fetchBankAccounts = async (req, res) => {
    try {
        const rows = (await req.dbPool.query(`
            SELECT ba.id, ba.account_code, ba.account_name_th, ba.account_name_en, ba.account_number, ba.currency_code,
                   b.bank_name_thai AS bank_name_th, b.bank_name_eng AS bank_name_en
              FROM cm_bank_account ba LEFT JOIN cd_bank b ON b.id = ba.bank_id
             WHERE ba.is_active = true AND COALESCE(ba.cm_type, '') <> 'PETTY_CASH'
             ORDER BY ba.account_code`)).rows;
        res.status(200).json(rows);
    } catch (error) {
        console.error('Error fetching bank accounts for payment run:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    }
};

// --- GET /ap_payment_run/deduction_options?vendor_id=&run_id= — ประเภทภาษีหัก ณ ที่จ่าย + ใบมัดจำที่ยังหักได้ของผู้ขาย ---
const fetchDeductionOptions = async (req, res) => {
    const vendorId = parseInt(req.query.vendor_id, 10);
    if (!vendorId) return res.status(400).json({ message: 'ต้องระบุ vendor_id' });
    try {
        const runId = parseInt(req.query.run_id, 10) || null;
        res.status(200).json({ wht_types: await RD.whtTypes(req.dbPool), advances: await RD.openAdvances(req.dbPool, vendorId, runId),
                                credit_notes: await RD.openCreditNotes(req.dbPool, vendorId, runId) });
    } catch (error) {
        console.error('Error fetching deduction options:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    }
};

module.exports = {
    fetchDeductionOptions,
    fetchBankAccounts,
    fetchRows,
    fetchRow,
    createRun,
    updateRun,
    submitRun,
    approveRun,
    rejectRun,
    voidRun,
    reverseRun,
    deleteRun,
    finalizeRun,
    fetchMyPending,
    fetchOpenInvoicesForRun, assertRunPayable,
};
