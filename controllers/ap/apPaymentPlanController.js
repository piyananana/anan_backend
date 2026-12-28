// controllers/ap/apPaymentPlanController.js — เฟส 4 การจ่ายชำระใหม่ (ผู้ใช้สั่งทำ 2026-12-26)
//   ปฏิทินรอบการจ่าย (ApPaymentScheduleScreen): ตั้งรอบประจำ + ข้อเสนอจ่ายอัตโนมัติ → สร้างใบขออนุมัติจ่ายฉบับร่าง
//   แผนการจ่ายและเงินสด (ApCashPlanScreen): ยอดต้องจ่าย/คาดว่าจะรับ รายสัปดาห์ เทียบยอดเงินในบัญชี
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const SC = require('../../utils/apPaymentSchedule');
const PC = require('../../utils/apPaymentControl');
const RD = require('../../utils/apRunDeduction');
const { OPEN, openRefSelect } = require('../../utils/apPayGuard');
const { bankBalanceLc } = require('../../utils/cmBankBalance');
const { today } = require('../../utils/dateUtil');
const runCtl = require('./apPaymentRunController');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const uname = (req) => req.headers['username'] || null;
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const fail = (res, err, label) => {
  if (!err.status) console.error(`ap plan ${label}:`, err);
  res.status(httpStatus(err)).json({ message: err.message || 'Internal server error' });
};
const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

// ---------- ปฏิทินรอบการจ่าย ----------
const SCHEDULE_SELECT = `
  SELECT s.*, pm.method_name_th AS payment_method_name, pm.method_name_en AS payment_method_name_en, pm.method_type,
         ba.account_code AS bank_account_code, ba.account_name_th AS bank_account_name, ba.account_name_en AS bank_account_name_en,
         f.format_name AS bank_file_format_name, cpc.config_name AS check_print_config_name
    FROM ap_payment_schedule s
    LEFT JOIN cm_payment_method pm ON pm.id = s.payment_method_id
    LEFT JOIN cm_bank_account ba ON ba.id = s.cm_bank_account_id
    LEFT JOIN cm_bank_file_format f ON f.id = s.bank_file_format_id
    LEFT JOIN cm_check_print_config cpc ON cpc.id = s.check_print_config_id`;

// GET /ap_payment_plan/schedules?count=6 — รอบทั้งหมด + วันจ่ายถัดไป + ใบขออนุมัติจ่ายที่สร้างจากรอบนั้นแล้ว
const fetchSchedules = async (req, res) => {
  const db = req.dbPool;
  try {
    await SC.ensureScheduleSchema(db);
    const count = Math.min(Math.max(parseInt(req.query.count, 10) || 6, 1), 24);
    const from = today();
    const rows = (await db.query(`${SCHEDULE_SELECT} ORDER BY s.is_active DESC, s.schedule_name, s.id`)).rows;
    // ใบที่สร้างจากรอบ (ยังไม่ยกเลิก/ลบ) — ตั้งแต่ 60 วันก่อน
    const runs = (await db.query(`
      SELECT r.id, r.run_number, r.schedule_id, to_char(r.payment_date, 'YYYY-MM-DD') AS payment_date, r.status,
             r.total_amount_lc::float AS total_amount_lc
        FROM ap_payment_run r
       WHERE r.schedule_id IS NOT NULL AND r.status NOT IN ('Void', 'Deleted')
         AND r.payment_date >= $1::date - 60
       ORDER BY r.payment_date, r.id`, [from])).rows;
    for (const s of rows) {
      s.description_th = SC.describe(s, false);
      s.description_en = SC.describe(s, true);
      const mine = runs.filter((r) => r.schedule_id === s.id);
      const dates = s.is_active ? SC.nextDates(s, from, count) : [];
      s.upcoming = dates.map((d) => ({ pay_date: d, runs: mine.filter((r) => r.payment_date === d) }));
      // รอบที่เลยมาแล้วแต่ยังไม่จบ (ร่าง/รออนุมัติ/อนุมัติ)
      s.open_runs = mine.filter((r) => r.payment_date < from && ['Draft', 'Submitted', 'Approved'].includes(r.status));
    }
    res.json(rows);
  } catch (err) { fail(res, err, 'schedules'); }
};

const scheduleBody = async (db, b) => {
  const name = String(b.schedule_name || '').trim();
  if (!name) throw httpErr(400, 'กรุณาระบุชื่อรอบการจ่าย');
  const frequency = b.frequency === 'MONTHLY' ? 'MONTHLY' : 'WEEKLY';
  const days = SC.parseDays(frequency, b.days);
  if (!days.length) throw httpErr(400, frequency === 'MONTHLY' ? 'กรุณาระบุวันที่ของเดือน (1-31)' : 'กรุณาเลือกวันในสัปดาห์');
  const weekend = ['BEFORE', 'AFTER', 'NONE'].includes(b.weekend_rule) ? b.weekend_rule : 'BEFORE';
  const lead = parseInt(b.lead_days, 10) || 0;
  if (lead < 0 || lead > 90) throw httpErr(400, 'จำนวนวันล่วงหน้าต้องอยู่ระหว่าง 0-90');
  const methodId = Number(b.payment_method_id) || null;
  if (!methodId) throw httpErr(400, 'กรุณาเลือกประเภทการชำระ');
  const m = (await db.query(`SELECT method_type FROM cm_payment_method WHERE id=$1`, [methodId])).rows[0];
  if (!m) throw httpErr(400, 'ไม่พบประเภทการชำระ');
  const bankId = Number(b.cm_bank_account_id) || null;
  if (['TRANSFER', 'CHECK', 'MOBILE_BANKING'].includes(String(m.method_type || '').toUpperCase()) && !bankId) {
    throw httpErr(400, 'ประเภทการชำระนี้จ่ายผ่านธนาคาร กรุณาเลือกบัญชีที่จ่าย');
  }
  return [name, frequency, days.join(','), weekend, lead, methodId, bankId,
    Number(b.bank_file_format_id) || null, Number(b.check_print_config_id) || null,
    b.vendor_method_only !== false, b.is_active !== false];
};

// POST /ap_payment_plan/schedules
const createSchedule = async (req, res) => {
  try {
    await SC.ensureScheduleSchema(req.dbPool);
    const v = await scheduleBody(req.dbPool, req.body || {});
    const r = await req.dbPool.query(`
      INSERT INTO ap_payment_schedule (schedule_name, frequency, days, weekend_rule, lead_days, payment_method_id, cm_bank_account_id,
                                       bank_file_format_id, check_print_config_id, vendor_method_only, is_active, created_by, updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12) RETURNING id`, [...v, uname(req)]);
    res.status(201).json({ id: r.rows[0].id, message: 'บันทึกรอบการจ่ายแล้ว' });
  } catch (err) { fail(res, err, 'create schedule'); }
};

// PUT /ap_payment_plan/schedules/:id
const updateSchedule = async (req, res) => {
  try {
    await SC.ensureScheduleSchema(req.dbPool);
    const v = await scheduleBody(req.dbPool, req.body || {});
    const r = await req.dbPool.query(`
      UPDATE ap_payment_schedule SET schedule_name=$1, frequency=$2, days=$3, weekend_rule=$4, lead_days=$5, payment_method_id=$6,
             cm_bank_account_id=$7, bank_file_format_id=$8, check_print_config_id=$9, vendor_method_only=$10, is_active=$11,
             updated_by=$12, updated_at=NOW()
       WHERE id=$13`, [...v, uname(req), req.params.id]);
    if (!r.rowCount) return res.status(404).json({ message: 'Not found' });
    res.json({ message: 'บันทึกรอบการจ่ายแล้ว' });
  } catch (err) { fail(res, err, 'update schedule'); }
};

// DELETE /ap_payment_plan/schedules/:id — มีใบขออนุมัติจ่ายอ้างอิงแล้วลบไม่ได้ (ปิดใช้งานแทน)
const deleteSchedule = async (req, res) => {
  try {
    await SC.ensureScheduleSchema(req.dbPool);
    const used = (await req.dbPool.query(`SELECT COUNT(*)::int AS n FROM ap_payment_run WHERE schedule_id=$1`, [req.params.id])).rows[0].n;
    if (used) return res.status(400).json({ message: `รอบนี้มีใบขออนุมัติจ่ายอ้างอิงแล้ว ${used} ใบ ลบไม่ได้ ให้ปิดใช้งานแทน` });
    const r = await req.dbPool.query(`DELETE FROM ap_payment_schedule WHERE id=$1`, [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ message: 'Not found' });
    res.json({ message: 'ลบรอบการจ่ายแล้ว' });
  } catch (err) { fail(res, err, 'delete schedule'); }
};

// GET /ap_payment_plan/options — ตัวเลือกของหน้าตั้งรอบ: ประเภทการชำระ บัญชีธนาคาร รูปแบบไฟล์โอน รูปแบบพิมพ์เช็ค
const fetchOptions = async (req, res) => {
  const db = req.dbPool;
  const q = (sql) => db.query(sql).then((r) => r.rows).catch(() => []);
  try {
    res.json({
      methods: await q(`SELECT id, method_code, method_name_th, method_name_en, method_type FROM cm_payment_method
                         WHERE COALESCE(is_active, true) AND UPPER(COALESCE(method_type, '')) <> 'OFFSET' ORDER BY method_code`),
      bank_accounts: await q(`SELECT ba.id, ba.account_code, ba.account_name_th, ba.account_name_en, ba.account_number,
                                     b.bank_name_thai AS bank_name_th, b.bank_name_eng AS bank_name_en
                                FROM cm_bank_account ba LEFT JOIN cd_bank b ON b.id = ba.bank_id
                               WHERE ba.is_active = true AND COALESCE(ba.cm_type, '') <> 'PETTY_CASH' ORDER BY ba.account_code`),
      formats: await q(`SELECT id, format_code, format_name FROM cm_bank_file_format WHERE COALESCE(is_active, true) ORDER BY format_code`),
      check_configs: await q(`SELECT id, config_name FROM cm_check_print_config ORDER BY config_name`),
    });
  } catch (err) { fail(res, err, 'options'); }
};

// ---------- ข้อเสนอจ่าย ----------
const EXCLUDE_MSG = {
  IN_RUN: 'อยู่ในใบขออนุมัติจ่าย/ชุดจ่ายอื่นแล้ว',
  VENDOR_HOLD: 'ผู้ขายถูกระงับจ่าย',
  INVOICE_HOLD: 'ใบตั้งหนี้ถูกระงับจ่าย',
  BANK_CHANGE: 'บัญชีรับเงินของผู้ขายรออนุมัติหรืออยู่ในช่วงพักโอน',
  NO_ACCOUNT: 'ผู้ขายไม่มีบัญชีรับโอน',
};

/** ใบตั้งหนี้ที่เข้าเกณฑ์ของรอบ ณ วันจ่าย — คืน { schedule, cutoff, items, excluded, bank, existing } */
const buildProposal = async (db, scheduleId, payDate) => {
  if (!Number.isInteger(scheduleId) || scheduleId <= 0) throw httpErr(400, 'กรุณาเลือกรอบการจ่าย'); // L1: เดิม NaN เข้า SQL ได้ 500
  await SC.ensureScheduleSchema(db);
  await PC.ensureControlSchema(db);
  const s = (await db.query(`${SCHEDULE_SELECT} WHERE s.id = $1`, [scheduleId])).rows[0];
  if (!s) throw httpErr(404, 'ไม่พบรอบการจ่าย');
  if (!isYmd(payDate)) throw httpErr(400, 'กรุณาระบุวันจ่าย');
  const cutoff = SC.addDays(payDate, Number(s.lead_days) || 0);
  const transfer = PC.isTransferType(s.method_type);
  const params = [cutoff];
  let methodSql = '';
  if (s.vendor_method_only && s.payment_method_id) { params.push(s.payment_method_id); methodSql = `AND (v.payment_method_id IS NULL OR v.payment_method_id = $2)`; }
  await db.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS payment_method_id INTEGER`).catch(() => {});
  const rows = (await db.query(`
    SELECT t.id AS txn_id, t.doc_no, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, to_char(t.due_date, 'YYYY-MM-DD') AS due_date,
           t.ref_no, t.total_amount_lc::float AS total_amount_lc, t.balance_amount_lc::float AS balance_amount_lc,
           t.currency_code, t.exchange_rate,
           v.id AS vendor_id, v.vendor_code, v.vendor_name_th, v.vendor_name_en,
           b.bank_name, b.branch_name AS bank_branch_name, b.account_number, b.account_name,
           ${openRefSelect('t')},
           v.payment_hold AS vendor_hold, t.payment_hold AS invoice_hold,
           (SELECT c.status FROM ap_vendor_bank_change c WHERE c.vendor_id = v.id
               AND (c.status = 'Pending' OR (c.status = 'Approved' AND c.effective_at > NOW()))
             ORDER BY c.id DESC LIMIT 1) AS bank_change_status,
           (SELECT COUNT(*)::int FROM ap_transaction a JOIN sa_module_document ad ON ad.id = a.doc_id
             WHERE a.vendor_id = v.id AND a.status = 'Posted' AND ad.sys_doc_type = '60' AND a.balance_amount_lc > 0.005) AS open_advance_count
      FROM ap_transaction t
      JOIN sa_module_document d ON d.id = t.doc_id
      JOIN ap_vendor v ON v.id = t.vendor_id
      LEFT JOIN ap_vendor_bank_account b ON b.vendor_id = t.vendor_id AND b.is_default = true
     WHERE t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND d.sys_doc_type IN ('10','50','55')
       AND COALESCE(t.due_date, t.doc_date) <= $1::date ${methodSql}
     ORDER BY v.vendor_code, COALESCE(t.due_date, t.doc_date), t.id`, params)).rows;
  const items = []; const excluded = [];
  for (const r of rows) {
    let code = null;
    if (r.in_run_no || r.in_bulk_no) code = 'IN_RUN';
    else if (r.vendor_hold) code = 'VENDOR_HOLD';
    else if (r.invoice_hold) code = 'INVOICE_HOLD';
    else if (transfer && r.bank_change_status) code = 'BANK_CHANGE';
    else if (transfer && !String(r.account_number || '').trim()) code = 'NO_ACCOUNT';
    r.overdue = (r.due_date || r.doc_date) < payDate;
    if (code) excluded.push({ ...r, reason_code: code, reason: EXCLUDE_MSG[code] + (code === 'IN_RUN' ? ` (${r.in_run_no || r.in_bulk_no})` : '') });
    else items.push(r);
  }
  // ยอดเงินในบัญชีที่จ่าย − ใบขออนุมัติจ่ายอื่นที่ยังไม่จ่ายจากบัญชีเดียวกัน
  let bank = null;
  if (s.cm_bank_account_id) {
    const balance = await bankBalanceLc(db, s.cm_bank_account_id, today());
    const open = (await db.query(`
      SELECT r.id, r.run_number, r.status FROM ap_payment_run r
       WHERE r.cm_bank_account_id = $1 AND r.status IN ${OPEN}`, [s.cm_bank_account_id])).rows;
    let committed = 0;
    for (const r of open) committed += (await RD.runTotals(db, r.id)).net;
    bank = { balance, committed: r2(committed), available: r2(balance - committed), open_runs: open.length };
  }
  const existing = (await db.query(`
    SELECT id, run_number, status FROM ap_payment_run
     WHERE schedule_id = $1 AND payment_date = $2::date AND status NOT IN ('Void', 'Deleted') ORDER BY id LIMIT 1`, [s.id, payDate])).rows[0] || null;
  const total = r2(items.reduce((t, r) => t + r.balance_amount_lc, 0));
  // ใบลดหนี้ที่ยังหักได้ของผู้ขายในข้อเสนอ (ไม่รวมที่ใบขออนุมัติจ่ายอื่นกันไว้) — สร้างใบแล้วหักให้อัตโนมัติ (เลือกปิดได้)
  const vendorIds = [...new Set(items.map((r) => r.vendor_id))];
  const creditNotes = [];
  for (const vid of vendorIds) {
    for (const c of await RD.openCreditNotes(db, vid, null)) creditNotes.push({ ...c, vendor_id: vid });
  }
  return { schedule: s, pay_date: payDate, cutoff, items, excluded, total, bank, existing, credit_notes: creditNotes };
};

// หักใบลดหนี้ต่อผู้ขาย: ใบเก่าก่อน รวมไม่เกินยอดจ่ายใบตั้งหนี้ของผู้ขาย (หน้าข้อเสนอคำนวณแบบเดียวกัน)
const creditNoteDeductions = (items, creditNotes) => {
  const out = [];
  const gross = new Map();
  for (const r of items) gross.set(r.vendor_id, r2((gross.get(r.vendor_id) || 0) + r.balance_amount_lc));
  for (const [vid, g] of gross) {
    let room = g;
    for (const c of (creditNotes || []).filter((x) => x.vendor_id === vid)) {
      if (room <= 0.005) break;
      const amt = r2(Math.min(room, c.available_lc));
      if (amt <= 0) continue;
      out.push({ vendor_id: vid, kind: 'CN', advance_id: c.id, advance_doc_no: c.doc_no, amount_lc: amt });
      room = r2(room - amt);
    }
  }
  return out;
};

// GET /ap_payment_plan/proposal?schedule_id=&pay_date=
const fetchProposal = async (req, res) => {
  try {
    res.json(await buildProposal(req.dbPool, Number(req.query.schedule_id), String(req.query.pay_date || '')));
  } catch (err) { fail(res, err, 'proposal'); }
};

// POST /ap_payment_plan/proposal { schedule_id, pay_date, txn_ids? } — สร้างใบขออนุมัติจ่ายฉบับร่างจากข้อเสนอ
// สร้างผ่าน createRun ตัวเดียวกับหน้าใบขออนุมัติจ่าย (กันจ่ายซ้ำ + เลขที่) แล้วผูก schedule_id
// ภาษีหัก ณ ที่จ่าย/มัดจำ ยังต้องใส่ในใบก่อนส่งอนุมัติ (ผู้ใช้กำหนดต่อผู้ขายในหน้าใบขออนุมัติจ่าย)
// use_credit_notes (ค่าเริ่มต้น true): หักใบลดหนี้ที่ยังหักได้ของผู้ขายให้เลย ใบเก่าก่อน ไม่เกินยอดจ่ายของผู้ขาย
const createFromProposal = async (req, res) => {
  const db = req.dbPool;
  try {
    const p = await buildProposal(db, Number(req.body?.schedule_id), String(req.body?.pay_date || ''));
    if (p.existing) throw httpErr(400, `รอบนี้ของวันที่ ${p.pay_date} สร้างใบขออนุมัติจ่ายแล้ว (${p.existing.run_number})`);
    const pick = Array.isArray(req.body?.txn_ids) ? new Set(req.body.txn_ids.map(Number)) : null;
    const items = pick ? p.items.filter((r) => pick.has(r.txn_id)) : p.items;
    if (!items.length) throw httpErr(400, 'ไม่มีใบตั้งหนี้ที่เข้าเกณฑ์ของรอบนี้');
    const s = p.schedule;
    const body = {
      run_date: today(), payment_date: p.pay_date, due_date_filter: p.cutoff,
      description: `${s.schedule_name} ${p.pay_date}`.slice(0, 200),
      payment_method_id: s.payment_method_id, cm_bank_account_id: s.cm_bank_account_id,
      bank_file_format_id: s.bank_file_format_id, check_print_config_id: s.check_print_config_id,
      lines: items.map((r) => ({
        ap_transaction_id: r.txn_id, vendor_id: r.vendor_id, vendor_code: r.vendor_code, vendor_name_th: r.vendor_name_th,
        bank_name: r.bank_name, bank_branch_name: r.bank_branch_name, account_number: r.account_number, account_name: r.account_name,
        invoice_no: r.doc_no, invoice_date: r.doc_date, due_date: r.due_date,
        invoice_amount_lc: r.total_amount_lc, payment_amount_lc: r.balance_amount_lc,
        currency_code: r.currency_code, exchange_rate: r.exchange_rate,
      })),
      deductions: req.body?.use_credit_notes === false ? [] : creditNoteDeductions(items, p.credit_notes),
    };
    let out = null; let code = 200;
    const fakeRes = { status(c) { code = c; return this; }, json(b) { out = b; return this; } };
    await runCtl.createRun({ ...req, body }, fakeRes);
    if (code >= 300) throw httpErr(code, out?.message || 'สร้างใบขออนุมัติจ่ายไม่สำเร็จ');
    await db.query(`UPDATE ap_payment_run SET schedule_id = $1 WHERE id = $2`, [s.id, out.id]);
    const vendors = new Set(items.map((r) => r.vendor_id)).size;
    res.status(201).json({
      id: out.id, run_number: out.run_number,
      message: `สร้างใบขออนุมัติจ่าย ${out.run_number} (ร่าง) ${vendors} ผู้ขาย ${items.length} ใบ`
        + (body.deductions.length ? ` หักใบลดหนี้ ${body.deductions.length} ใบ` : '')
        + ' — ใส่ภาษีหัก ณ ที่จ่าย/มัดจำ แล้วส่งอนุมัติที่หน้าข้อมูลขออนุมัติจ่าย',
    });
  } catch (err) { fail(res, err, 'create from proposal'); }
};

// ---------- แผนการจ่ายและเงินสด ----------
// GET /ap_payment_plan/cash_plan?weeks=8&account_ids=1,2&include_ar=1
//   ยอดยกมา = ยอดตามบัญชีของบัญชีธนาคารที่เลือก ณ วันนี้ (หักเช็ค/โอนที่ยังรอเคลียร์แล้ว)
//   เงินออก: ใบขออนุมัติจ่ายที่ยังไม่จ่าย (ตามวันจ่าย ยอดสุทธิ) + ใบตั้งหนี้คงค้างที่ยังไม่อยู่ในใบใด (ตามวันครบกำหนด)
//            − ใบลดหนี้เจ้าหนี้ที่ยังไม่ถูกหัก/กันไว้ (kind 'CN' ยอดติดลบ ตามวันที่เอกสาร — จะถูกหักในการจ่ายครั้งถัดไป)
//   เงินเข้า: ใบแจ้งหนี้ลูกหนี้คงค้าง (AR '10','30','35') ตามวันครบกำหนด
//   ใบที่ระงับจ่ายแสดงแยก ไม่นับในยอดคงเหลือ / คอลัมน์ "เกินกำหนด" = ครบกำหนดก่อนวันนี้ (สมมติว่าจ่าย/รับทันที)
const fetchCashPlan = async (req, res) => {
  const db = req.dbPool;
  try {
    await SC.ensureScheduleSchema(db);
    await PC.ensureControlSchema(db);
    const weeks = Math.min(Math.max(parseInt(req.query.weeks, 10) || 8, 1), 26);
    const includeAr = req.query.include_ar !== '0';
    const now = today();
    const start = SC.addDays(now, 1 - SC.isoDow(SC.dateOf(now))); // วันจันทร์ของสัปดาห์นี้
    const end = SC.addDays(start, weeks * 7 - 1);
    const buckets = [{ key: 'overdue', from: null, to: SC.addDays(now, -1) }];
    for (let i = 0; i < weeks; i++) {
      const f = SC.addDays(start, i * 7);
      buckets.push({ key: `w${i + 1}`, from: i === 0 ? now : f, to: SC.addDays(f, 6) });
    }
    const bucketOf = (d) => {
      if (!d || d < now) return 'overdue';
      if (d > end) return null;
      return `w${Math.floor((SC.dateOf(d) - SC.dateOf(start)) / (7 * 86400000)) + 1}`;
    };

    const accounts = (await db.query(`
      SELECT ba.id, ba.account_code, ba.account_name_th, ba.account_name_en, ba.account_number, ba.currency_code,
             b.bank_name_thai AS bank_name_th, b.bank_name_eng AS bank_name_en
        FROM cm_bank_account ba LEFT JOIN cd_bank b ON b.id = ba.bank_id
       WHERE ba.is_active = true AND COALESCE(ba.cm_type, '') <> 'PETTY_CASH'
       ORDER BY ba.account_code`)).rows;
    for (const a of accounts) a.balance = await bankBalanceLc(db, a.id, now);
    const pickIds = String(req.query.account_ids || '').split(',').map(Number).filter(Boolean);
    const selected = pickIds.length ? accounts.filter((a) => pickIds.includes(a.id)) : accounts;
    const opening = r2(selected.reduce((t, a) => t + a.balance, 0));

    const items = []; // { bucket, kind: RUN|AP|HOLD|AR, date, ref, party_code, party_name, amount, ... }
    // 1) ใบขออนุมัติจ่ายที่ยังไม่จ่าย
    const runs = (await db.query(`
      SELECT r.id, r.run_number, r.status, to_char(COALESCE(r.payment_date, r.run_date), 'YYYY-MM-DD') AS d, r.cm_bank_account_id,
             (SELECT COUNT(DISTINCT x.vendor_id)::int FROM ap_payment_run_detail x WHERE x.run_id = r.id) AS vendor_count
        FROM ap_payment_run r WHERE r.status IN ${OPEN}`)).rows;
    for (const r of runs) {
      if (pickIds.length && r.cm_bank_account_id && !pickIds.includes(r.cm_bank_account_id)) continue;
      const b = r.d < now ? 'w1' : bucketOf(r.d); // เลยวันจ่ายแล้วแต่ยังไม่จ่าย = จ่ายสัปดาห์นี้
      if (!b) continue;
      items.push({ bucket: b, kind: 'RUN', date: r.d, ref: r.run_number, id: r.id, status: r.status,
        party_name: `${r.vendor_count}`, amount: (await RD.runTotals(db, r.id)).net });
    }
    // 2) ใบตั้งหนี้คงค้างที่ยังไม่อยู่ในใบใด
    const ap = (await db.query(`
      SELECT t.id, t.doc_no, to_char(COALESCE(t.due_date, t.doc_date), 'YYYY-MM-DD') AS d, t.balance_amount_lc::float AS amount,
             v.vendor_code, v.vendor_name_th, v.vendor_name_en, (v.payment_hold OR t.payment_hold) AS held
        FROM ap_transaction t JOIN sa_module_document dd ON dd.id = t.doc_id JOIN ap_vendor v ON v.id = t.vendor_id
       WHERE t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND dd.sys_doc_type IN ('10','50','55')
         AND COALESCE(t.due_date, t.doc_date) <= $1::date
         AND NOT EXISTS (SELECT 1 FROM ap_payment_run_detail rd JOIN ap_payment_run r ON r.id = rd.run_id
                          WHERE rd.ap_transaction_id = t.id AND r.status IN ${OPEN})`, [end])).rows;
    for (const t of ap) {
      items.push({ bucket: bucketOf(t.d), kind: t.held ? 'HOLD' : 'AP', date: t.d, ref: t.doc_no, id: t.id,
        party_code: t.vendor_code, party_name: t.vendor_name_th, party_name_en: t.vendor_name_en, amount: t.amount });
    }
    // 2b) ใบลดหนี้เจ้าหนี้ที่ยังหักได้ (ส่วนที่ใบขออนุมัติจ่ายกันไว้นับในยอดสุทธิของใบนั้นแล้ว) — ผู้ขายระงับจ่ายไม่นับ
    await RD.ensureDeductionTable(db);
    const cns = (await db.query(`
      SELECT t.id, t.doc_no, to_char(COALESCE(t.due_date, t.doc_date), 'YYYY-MM-DD') AS d,
             ROUND(t.balance_amount_lc - ${RD.reservedAdvanceSql('t', 'NULL::int', 'CN')}, 2)::float AS amount,
             v.vendor_code, v.vendor_name_th, v.vendor_name_en, v.payment_hold AS held
        FROM ap_transaction t JOIN sa_module_document dd ON dd.id = t.doc_id JOIN ap_vendor v ON v.id = t.vendor_id
       WHERE t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND dd.sys_doc_type = '30'
         AND COALESCE(t.due_date, t.doc_date) <= $1::date`, [end])).rows;
    for (const t of cns) {
      if (t.held || t.amount <= 0.005) continue;
      items.push({ bucket: bucketOf(t.d), kind: 'CN', date: t.d, ref: t.doc_no, id: t.id,
        party_code: t.vendor_code, party_name: t.vendor_name_th, party_name_en: t.vendor_name_en, amount: -t.amount });
    }
    // 3) ลูกหนี้คงค้าง
    if (includeAr) {
      const ar = (await db.query(`
        SELECT t.id, t.doc_no, to_char(COALESCE(t.due_date, t.doc_date), 'YYYY-MM-DD') AS d, t.balance_amount_lc::float AS amount,
               c.customer_code, c.customer_name_th, c.customer_name_en
          FROM ar_transaction t JOIN sa_module_document dd ON dd.id = t.doc_id
          LEFT JOIN ar_customer c ON c.id = t.customer_id
         WHERE t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND dd.sys_doc_type IN ('10','30','35')
           AND COALESCE(t.due_date, t.doc_date) <= $1::date`, [end]).catch(() => ({ rows: [] }))).rows;
      for (const t of ar) {
        items.push({ bucket: bucketOf(t.d), kind: 'AR', date: t.d, ref: t.doc_no, id: t.id,
          party_code: t.customer_code, party_name: t.customer_name_th, party_name_en: t.customer_name_en, amount: t.amount });
      }
    }
    // สรุปต่อช่อง
    let bal = opening;
    for (const b of buckets) {
      const sum = (k) => r2(items.filter((x) => x.bucket === b.key && x.kind === k).reduce((t, x) => t + x.amount, 0));
      b.ar_in = sum('AR'); b.run_out = sum('RUN'); b.ap_out = sum('AP'); b.cn = sum('CN'); b.held = sum('HOLD'); // cn ติดลบ
      b.opening = r2(bal);
      bal = r2(bal + b.ar_in - b.run_out - b.ap_out - b.cn);
      b.closing = bal;
    }
    res.json({
      as_of: now, start, end, weeks, include_ar: includeAr, accounts, account_ids: selected.map((a) => a.id), opening, buckets,
      items: items.filter((x) => x.bucket).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
    });
  } catch (err) { fail(res, err, 'cash plan'); }
};

module.exports = {
  fetchOptions, fetchSchedules, createSchedule, updateSchedule, deleteSchedule, fetchProposal, createFromProposal, fetchCashPlan, buildProposal,
};
