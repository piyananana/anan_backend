// controllers/ap/apWhtFilingController.js — ยื่นแบบ ภ.ง.ด.3 / ภ.ง.ด.53 ต่อกรมสรรพากร (user 2026-12-13)
//   1) สร้างแบบยื่น (ปกติ / เพิ่มเติมครั้งที่ n) จากรายการภาษีของเดือนที่ยังไม่ได้ยื่น — เก็บภาพข้อมูล ณ วันสร้าง
//   2) ส่งออกแฟ้มข้อความตาม "รูปแบบข้อมูล (Format กลาง) V2.0" ของกรมสรรพากร (16/06/2568) สำหรับ e-Filing / RD Prep
//      UTF-8 · คั่นด้วย | · ขึ้นบรรทัด CR/LF · แถวแรก H ตามด้วย D (1 ลำดับ = ผู้มีเงินได้ 1 ราย ไม่เกิน 3 ประเภทเงินได้)
//      ชื่อแฟ้ม TAX_TYPE_NID_BRANCH_YYYY(พ.ศ.)_MM_FORMTYPE_ครั้งที่ส่ง.txt
//   3) บันทึกผลการยื่น: วันที่ยื่น เลขอ้างอิง เลขที่/วันที่ใบเสร็จรับเงินของกรมสรรพากร ยอดชำระ เงินเพิ่ม เบี้ยปรับ
//   4) ตรวจความตรงกัน: รายการที่ยื่นแล้วแต่เอกสารถูกแก้/ถอยเป็นร่างภายหลัง (ไม่มีแล้ว หรือยอดไม่ตรง) → แจ้งเตือน
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { queryWhtLines } = require('./apWhtReportController');
const { ensureWhtCertSchema } = require('./apWhtCertificateController');

const s = (v) => (v == null ? '' : String(v)).trim();
const r2 = (n) => Math.round((Number(n) || 0) * 100 + Number.EPSILON * 100) / 100;
const money = (n) => r2(n).toFixed(2);
const ymd = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.substring(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
// ววดดปปปป (พ.ศ.)
const dmyBe = (d) => {
  const t = ymd(d);
  if (!t) return '00000000';
  const [y, m, dd] = t.split('-');
  return `${dd}${m}${Number(y) + 543}`;
};
// คอลัมน์ DATE ส่งเป็น 'YYYY-MM-DD' (ไม่ผ่าน toISOString ที่เลื่อนวัน)
const fixDates = (r) => (r ? { ...r, filed_date: ymd(r.filed_date), rd_receipt_date: ymd(r.rd_receipt_date), paid_date: r.paid_date === undefined ? undefined : ymd(r.paid_date) } : r);
const digits = (v) => s(v).replace(/\D/g, '');
const pnd = (v) => (v === 'pnd3' ? 'pnd3' : 'pnd53');
const formTitle = (f, ft) => `${f === 'pnd3' ? 'ภ.ง.ด.3' : 'ภ.ง.ด.53'} ${ft ? `ยื่นเพิ่มเติมครั้งที่ ${ft}` : 'ยื่นปกติ'}`;

// ข้อกำหนดข้อ 10: ห้ามอักขระพิเศษ * + / \ ! $ % # & @ , ' " (และ | ซึ่งเป็นตัวคั่น)
//   เลขที่บ้าน/หมู่/ซอย คง "/" ไว้ (เช่น 99/1) — ตัดออกจะทำให้ที่อยู่ผิด
const clean = (v, max, keepSlash = false) => {
  let t = s(v).replace(/[\r\n\t]+/g, ' ');
  t = t.replace(keepSlash ? /[*+\\!$%#&@,'"|“”‘’]/g : /[*+/\\!$%#&@,'"|“”‘’]/g, ' ');
  t = t.replace(/\s{2,}/g, ' ').trim();
  return max ? t.substring(0, max) : t;
};

// ── แยกคำนำหน้า / ชื่อ / นามสกุล ──
const JURISTIC_TITLES = ['ห้างหุ้นส่วนสามัญนิติบุคคล', 'ห้างหุ้นส่วนจำกัด', 'ห้างหุ้นส่วนสามัญ', 'บริษัทมหาชนจำกัด', 'บริษัทจำกัด', 'บริษัท',
  'กิจการร่วมค้า', 'มูลนิธิ', 'สมาคม', 'สหกรณ์', 'คณะบุคคล', 'ห้างหุ้นส่วน', 'หจก.', 'หสน.', 'หสม.', 'บจก.', 'บมจ.', 'ร้าน'];
const PERSON_TITLES = ['นางสาว', 'เด็กชาย', 'เด็กหญิง', 'น.ส.', 'ด.ช.', 'ด.ญ.', 'นาง', 'นาย', 'ดร.', 'Mrs.', 'Miss', 'Mr.', 'Ms.'];
const splitName = (name, individual) => {
  const n = s(name).replace(/\s{2,}/g, ' ');
  const titles = individual ? PERSON_TITLES : JURISTIC_TITLES;
  let title = '', rest = n;
  for (const t of titles) {
    if (n.startsWith(t)) { title = t; rest = n.substring(t.length).trim(); break; }
  }
  if (!individual) return { title: title || '-', first: rest || n, last: '' };
  const sp = rest.indexOf(' ');
  return { title: title || '-', first: sp < 0 ? rest : rest.substring(0, sp), last: sp < 0 ? '' : rest.substring(sp + 1).trim() };
};

// ── ที่อยู่ข้อความเดียว (รายจ่าย CM / ซื้อเงินสด) → แยกส่วนแบบพอประมาณ ──
const parseAddress = (text) => {
  const t = s(text).replace(/\s*\r?\n\s*/g, ' ');
  const a = {};
  if (!t) return a;
  const pick = (re) => { const m = t.match(re); return m ? m[1].trim() : ''; };
  a.postal = pick(/(\d{5})(?!.*\d{5})/);
  a.province = /กรุงเทพ|กทม/.test(t) ? 'กรุงเทพมหานคร' : pick(/(?:จังหวัด|จ\.)\s*([^\s\d]+)/);
  a.amphur = pick(/(?:อำเภอ|อ\.|เขต)\s*([^\s\d]+)/);
  a.tambon = pick(/(?:ตำบล|ต\.|แขวง)\s*([^\s\d]+)/);
  a.street = pick(/(?:ถนน|ถ\.)\s*([^\s]+)/);
  a.soi = pick(/(?:ซอย|ซ\.)\s*([^\s]+)/);
  a.moo = pick(/(?:หมู่ที่|หมู่|ม\.)\s*(\d+)/);
  a.add_no = pick(/^(?:เลขที่\s*)?([\d][\d/-]*)/);
  if (!a.add_no && !a.amphur && !a.province) a.village = t; // แยกไม่ได้ → เก็บทั้งข้อความไว้ที่หมู่บ้าน/อาคาร
  return a;
};
const addrOf = (r) => {
  if (r.address_building_village || r.address_alley || r.address_road || r.address_sub_district || r.address_district || r.address_province || r.address_zip_code) {
    const no = s(r.address_no);
    const moo = no.match(/(?:หมู่ที่|หมู่|ม\.)\s*(\d+)/);
    return {
      add_no: no.replace(/(?:หมู่ที่|หมู่|ม\.)\s*\d+/, '').trim(), moo: moo ? moo[1] : '',
      village: s(r.address_building_village), soi: s(r.address_alley).replace(/^(?:ซอย|ซ\.)\s*/, ''),
      street: s(r.address_road).replace(/^(?:ถนน|ถ\.)\s*/, ''),
      tambon: s(r.address_sub_district).replace(/^(?:ตำบล|ต\.|แขวง)\s*/, ''),
      amphur: s(r.address_district).replace(/^(?:อำเภอ|อ\.|เขต)\s*/, ''),
      province: s(r.address_province).replace(/^(?:จังหวัด|จ\.)\s*/, ''), postal: digits(r.address_zip_code).substring(0, 5),
    };
  }
  return parseAddress(r.address_no);
};
const addrText = (a) => [a.build, a.room && `ห้อง ${a.room}`, a.floor && `ชั้น ${a.floor}`, a.village, a.add_no && `เลขที่ ${a.add_no}`, a.moo && `หมู่ ${a.moo}`,
  a.soi && `ซอย ${a.soi}`, a.street && `ถนน ${a.street}`, a.tambon, a.amphur, a.province, a.postal].filter(Boolean).join(' ');

// เงื่อนไขการหักภาษี (แฟ้ม): 1 หัก ณ ที่จ่าย 2 ออกให้ตลอดไป 3 ออกให้ครั้งเดียว ← ผู้จ่ายเงินในหนังสือ 50 ทวิ (1 ครั้งเดียว 2 ตลอดไป 3 หัก ณ ที่จ่าย)
const payConOf = (payerOption) => ({ 1: 3, 2: 2 }[Number(payerOption)] || 1);

const lineKey = (source, id) => `${source}:${id}`;

// รายการภาษีปัจจุบันของเดือน + แบบ
const currentLines = async (db, month, year, form, includeCm) => {
  const rows = await queryWhtLines(db, { month, year, pnd_form: form, include_cm: includeCm ? 'true' : 'false' });
  return rows.map(r => ({ ...r, source: r.source || 'AP', header_id: r.header_id }));
};

// ── จัดกลุ่มเป็นแถว D: ผู้มีเงินได้เดียวกัน รวมรายการที่ วันที่/อัตรา/ประเภท/เงื่อนไข เดียวกัน แล้วแบ่งทีละ 3 ──
const buildRecords = (lines) => {
  const byPayee = new Map();
  for (const l of lines) {
    const k = `${digits(l.tax_id)}|${s(l.payee_name)}`;
    if (!byPayee.has(k)) byPayee.set(k, { first: l, items: new Map() });
    const g = byPayee.get(k);
    const ik = `${ymd(l.paid_date)}|${r2(l.wht_rate)}|${s(l.income_type)}|${l.pay_con}`;
    const it = g.items.get(ik) || { paid_date: ymd(l.paid_date), rate: r2(l.wht_rate), income_type: s(l.income_type), pay_con: l.pay_con || 1, amount: 0, tax: 0, doc_nos: [] };
    it.amount = r2(it.amount + Number(l.base_amount));
    it.tax = r2(it.tax + Number(l.tax_amount));
    if (l.doc_no && !it.doc_nos.includes(l.doc_no)) it.doc_nos.push(l.doc_no);
    g.items.set(ik, it);
  }
  const groups = [...byPayee.values()].sort((a, b) => s(a.first.payee_code).localeCompare(s(b.first.payee_code)) || s(a.first.payee_name).localeCompare(s(b.first.payee_name)));
  const out = [];
  for (const g of groups) {
    const items = [...g.items.values()].sort((a, b) => s(a.paid_date).localeCompare(s(b.paid_date)));
    for (let i = 0; i < items.length; i += 3) {
      const f = g.first;
      out.push({
        seq: out.length + 1, payee_code: s(f.payee_code), payee_name: s(f.payee_name), tax_id: digits(f.tax_id), payee_branch: s(f.payee_branch),
        title: s(f.title_name), first: s(f.first_name), last: s(f.last_name), addr: f.addr || {}, address: addrText(f.addr || {}),
        items: items.slice(i, i + 3),
      });
    }
  }
  return out;
};

// ── ตรวจข้อมูลก่อนส่ง ──
const validate = (filing, records) => {
  const w = [];
  if (digits(filing.nid).length !== 13) w.push({ th: 'เลขประจำตัวผู้เสียภาษีของบริษัทไม่ครบ 13 หลัก (ตั้งที่ข้อมูลบริษัท)', en: 'Company tax ID is not 13 digits (set it in Company)' });
  if (!s(filing.rd_user_id)) w.push({ th: 'ยังไม่ได้ระบุรหัสลงทะเบียน / รหัสผู้ใช้ e-Filing', en: 'RD registration / e-Filing user ID is empty' });
  for (const r of records) {
    const who = `${r.seq}. ${r.payee_name}`;
    if (r.tax_id.length !== 13) w.push({ th: `${who}: เลขประจำตัวผู้เสียภาษีไม่ครบ 13 หลัก`, en: `${who}: tax ID is not 13 digits` });
    if (filing.pnd_form === 'pnd3' && (!r.addr.amphur || !r.addr.province || !/^\d{5}$/.test(s(r.addr.postal)))) {
      w.push({ th: `${who}: ภ.ง.ด.3 ต้องมีอำเภอ/เขต จังหวัด และรหัสไปรษณีย์ 5 หลัก`, en: `${who}: PND 3 needs district, province and 5-digit postcode` });
    }
    for (const it of r.items) if (!it.income_type) w.push({ th: `${who}: ไม่มีประเภทเงินได้`, en: `${who}: income type is empty` });
  }
  return w;
};

// ── สร้างแฟ้มข้อความ ──
const buildFile = (f, records) => {
  const isP3 = f.pnd_form === 'pnd3';
  const nid = digits(f.nid);
  const br = (digits(f.branch_no) || '0').padStart(6, '0').slice(-6);
  const bool = (b) => (b ? '1' : '0');
  const totAmt = records.reduce((a, r) => a + r.items.reduce((x, i) => x + i.amount, 0), 0);
  const totTax = records.reduce((a, r) => a + r.items.reduce((x, i) => x + i.tax, 0), 0);
  const H = ['H', clean(f.sender_id, 4) || '0000', nid, br, String(f.sender_role || 1), isP3 ? 'PND3' : 'PND53', nid, br, clean(f.dept_name, 80),
    bool(f.section1), bool(f.section2), bool(f.section3), bool(f.lto), String(f.tax_month).padStart(2, '0'), String(Number(f.tax_year) + 543),
    clean(f.branch_type, 1), String(f.form_type || 0).padStart(2, '0'), String(records.length), money(totAmt), money(totTax), money(f.surcharge),
    money(r2(totTax) + r2(f.surcharge)), money(0), clean(f.rd_user_id, 20), String(f.form_flag || 2)];
  const lines = [H.join('|')];
  for (const r of records) {
    const it = [0, 1, 2].map(i => r.items[i]);
    const itemCols = it.flatMap(x => (x
      ? [dmyBe(x.paid_date), money(x.rate), money(x.amount), money(x.tax), clean(x.income_type, 100), String(x.pay_con || 1)]
      : ['00000000', '0.00', '0.00', '0.00', '', '']));
    const a = r.addr || {};
    lines.push(['D', String(r.seq), br, r.tax_id, '0000000000', clean(r.title, 100) || '-', clean(r.first, 100), clean(r.last, 80), ...itemCols,
      clean(a.build, 40), clean(a.room, 20, true), clean(a.floor, 20), clean(a.village, 100), clean(a.add_no, 20, true), clean(a.moo, 20, true),
      clean(a.soi, 100, true), clean(a.street, 100), clean(a.tambon, 50), clean(a.amphur, 50), clean(a.province, 50), digits(a.postal).substring(0, 5)].join('|'));
  }
  const name = `${isP3 ? 'PND3' : 'PND53'}_${nid}_${br}_${Number(f.tax_year) + 543}_${String(f.tax_month).padStart(2, '0')}_${String(f.form_type || 0).padStart(2, '0')}_00.txt`;
  return { file_name: name, content: lines.join('\r\n') + '\r\n' };
};

const companyNid = async (db) => digits((await db.query(`SELECT tax_id_number FROM sa_company ORDER BY is_active DESC NULLS LAST, id LIMIT 1`)).rows[0]?.tax_id_number);

const filingLines = async (db, id) => (await db.query(`SELECT * FROM ap_wht_filing_line WHERE filing_id = $1 ORDER BY payee_code, paid_date, id`, [id])).rows;

// ── GET /ap_wht_filing?month&year&pnd_form&include_cm ──
const listFilings = async (req, res) => {
  const month = parseInt(req.query.month, 10), year = parseInt(req.query.year, 10), form = pnd(req.query.pnd_form);
  if (!month || !year) return res.status(400).json({ message: 'กรุณาระบุเดือนและปี', message_en: 'Month and year are required' });
  const db = req.dbPool;
  try {
    await ensureWhtCertSchema(db);
    const filings = (await db.query(`
      SELECT f.*, (SELECT COUNT(*) FROM ap_wht_filing_line l WHERE l.filing_id = f.id)::int AS lines_now
        FROM ap_wht_filing f WHERE f.tax_year = $1 AND f.tax_month = $2 AND f.pnd_form = $3
       ORDER BY f.form_type, f.id`, [year, month, form])).rows;
    const cur = await currentLines(db, month, year, form, req.query.include_cm !== 'false');
    const filedRows = (await db.query(`
      SELECT l.*, f.form_type, f.status AS filing_status, f.rd_receipt_no FROM ap_wht_filing_line l JOIN ap_wht_filing f ON f.id = l.filing_id
       WHERE f.tax_year = $1 AND f.tax_month = $2 AND f.pnd_form = $3 AND f.status <> 'Cancelled'`, [year, month, form])).rows;
    // รายการที่ยื่นแล้วในเดือน/แบบอื่น (เช่นเอกสารถูกแก้วันที่) ก็ถือว่ายื่นแล้ว
    const allFiled = new Set((await db.query(`SELECT source, wht_line_id FROM ap_wht_filing_line`)).rows.map(r => lineKey(r.source, r.wht_line_id)));
    const curMap = new Map(cur.map(r => [lineKey(r.source, r.id), r]));
    const pending = cur.filter(r => !allFiled.has(lineKey(r.source, r.id))).map(r => ({
      source: r.source, wht_line_id: r.id, header_id: r.header_id, doc_no: r.payment_doc_no, paid_date: ymd(r.payment_date),
      payee_code: r.vendor_code, payee_name: r.vendor_name_th, tax_id: r.tax_id, wht_rate: r.wht_rate, base_amount: r.base_amount_lc, tax_amount: r.wht_amount_lc,
      income_type: r.wht_type || r.description || '',
    }));
    // ยื่นแล้วแต่ข้อมูลปัจจุบันไม่ตรง (เอกสารถอยเป็นร่าง/ยกเลิก/แก้ยอด)
    const changed = [];
    for (const l of filedRows) {
      const c = curMap.get(lineKey(l.source, l.wht_line_id));
      if (!c) changed.push({ ...l, reason: 'missing' });
      else if (r2(c.base_amount_lc) !== r2(l.base_amount) || r2(c.wht_amount_lc) !== r2(l.tax_amount)) {
        changed.push({ ...l, reason: 'amount', base_now: r2(c.base_amount_lc), tax_now: r2(c.wht_amount_lc) });
      }
    }
    // ค่าเริ่มต้นของหน้าจอสร้างแบบ = ค่าจากการยื่นครั้งล่าสุด (แบบเดียวกัน)
    const last = (await db.query(`SELECT * FROM ap_wht_filing WHERE pnd_form = $1 AND status <> 'Cancelled' ORDER BY id DESC LIMIT 1`, [form])).rows[0];
    const active = filings.filter(f => f.status !== 'Cancelled');
    res.json({
      filings: filings.map(fixDates), pending, changed: changed.map(fixDates),
      next_form_type: active.length ? Math.max(...active.map(f => f.form_type)) + 1 : 0,
      company_nid: await companyNid(db),
      defaults: {
        branch_no: last?.branch_no || '000000', sender_id: last?.sender_id || '0000', sender_role: last?.sender_role || 1, dept_name: last?.dept_name || '',
        section1: last ? last.section1 : true, section2: last ? last.section2 : false, section3: last ? last.section3 : false,
        lto: last?.lto || false, branch_type: last?.branch_type || '', rd_user_id: last?.rd_user_id || '', form_flag: last?.form_flag || 2,
      },
    });
  } catch (e) {
    console.error('listFilings:', e);
    res.status(httpStatus(e)).json({ message: e.message });
  }
};

// ── GET /ap_wht_filing/:id ── หัว + แถว D (ใช้พิมพ์ใบแนบ) + คำเตือน
const getFiling = async (req, res) => {
  const db = req.dbPool;
  try {
    await ensureWhtCertSchema(db);
    const f = (await db.query(`SELECT * FROM ap_wht_filing WHERE id = $1`, [req.params.id])).rows[0];
    if (!f) return res.status(404).json({ message: 'ไม่พบแบบที่ยื่น', message_en: 'Filing not found' });
    const lines = await filingLines(db, f.id);
    const records = buildRecords(lines);
    const nid = await companyNid(db);
    res.json({ filing: fixDates({ ...f, nid }), lines: lines.map(fixDates), records, warnings: validate({ ...f, nid }, records) });
  } catch (e) {
    console.error('getFiling:', e);
    res.status(httpStatus(e)).json({ message: e.message });
  }
};

// ── POST /ap_wht_filing ── สร้างแบบยื่นจากรายการที่ยังไม่ได้ยื่น
const createFiling = async (req, res) => {
  const b = req.body || {};
  const month = parseInt(b.month, 10), year = parseInt(b.year, 10), form = pnd(b.pnd_form);
  if (!month || !year) return res.status(400).json({ message: 'กรุณาระบุเดือนและปี', message_en: 'Month and year are required' });
  const user = req.headers['username'] || 'system';
  const includeCm = b.include_cm !== false;
  const branchNo = (digits(b.branch_no) || '0').padStart(6, '0').slice(-6);
  const client = await req.dbPool.connect();
  try {
    await ensureWhtCertSchema(client);
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('ap_wht_filing'), $1)`, [year * 100 + month]);
    const cur = await currentLines(client, month, year, form, includeCm);
    const filed = new Set((await client.query(`SELECT source, wht_line_id FROM ap_wht_filing_line`)).rows.map(r => lineKey(r.source, r.wht_line_id)));
    const todo = cur.filter(r => !filed.has(lineKey(r.source, r.id)));
    if (!todo.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'ไม่มีรายการภาษีที่ยังไม่ได้ยื่นในเดือนนี้', message_en: 'No unfiled withholding tax lines in this month' });
    }
    const ft = (await client.query(`SELECT COALESCE(MAX(form_type) + 1, 0) AS n FROM ap_wht_filing
       WHERE tax_year = $1 AND tax_month = $2 AND pnd_form = $3 AND branch_no = $4 AND status <> 'Cancelled'`, [year, month, form, branchNo])).rows[0].n;
    if (ft > 99) throw Object.assign(new Error('ยื่นเพิ่มเติมได้ไม่เกิน 99 ครั้ง'), { status: 400 });
    // เงื่อนไขการหักจากหนังสือรับรอง 50 ทวิ (ถ้าออกแล้ว)
    const certs = new Map((await client.query(`SELECT source, header_id, payer_option FROM ap_wht_certificate WHERE cancelled_at IS NULL`)).rows
      .map(c => [`${c.source}:${c.header_id}`, c.payer_option]));
    const f = (await client.query(`
      INSERT INTO ap_wht_filing (tax_year, tax_month, pnd_form, branch_no, form_type, sender_id, sender_role, dept_name, section1, section2, section3,
             lto, branch_type, rd_user_id, form_flag, include_cm, surcharge, note, created_by, updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$19) RETURNING *`,
      [year, month, form, branchNo, ft, (digits(b.sender_id) || '0000').substring(0, 4), [1, 2, 3, 4].includes(+b.sender_role) ? +b.sender_role : 1,
        s(b.dept_name).substring(0, 80) || null, b.section1 !== false, b.section2 === true, b.section3 === true, b.lto === true,
        ['V', 'S'].includes(b.branch_type) ? b.branch_type : '', s(b.rd_user_id).substring(0, 20) || null, +b.form_flag === 1 ? 1 : 2, includeCm,
        r2(b.surcharge), s(b.note) || null, user])).rows[0];
    for (const r of todo) {
      const nm = splitName(r.vendor_name_th, form === 'pnd3');
      await client.query(`
        INSERT INTO ap_wht_filing_line (filing_id, source, wht_line_id, header_id, doc_no, paid_date, payee_code, payee_name, tax_id, payee_branch,
               title_name, first_name, last_name, addr, wht_rate, base_amount, tax_amount, income_type, pay_con)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [f.id, r.source, r.id, r.header_id, r.payment_doc_no, ymd(r.payment_date), r.vendor_code, r.vendor_name_th, digits(r.tax_id), s(r.tax_branch_code) || null,
          nm.title, nm.first, nm.last, JSON.stringify(addrOf(r)), r2(r.wht_rate), r2(r.base_amount_lc), r2(r.wht_amount_lc),
          s(r.wht_type || r.description || 'ค่าบริการ').substring(0, 100), payConOf(certs.get(`${r.source}:${r.header_id}`))]);
    }
    const records = buildRecords(await filingLines(client, f.id));
    await client.query(`UPDATE ap_wht_filing SET total_count = $2, line_count = $3, total_amount = $4, total_tax = $5 WHERE id = $1`,
      [f.id, records.length, todo.length, r2(todo.reduce((a, r) => a + Number(r.base_amount_lc), 0)), r2(todo.reduce((a, r) => a + Number(r.wht_amount_lc), 0))]);
    await client.query('COMMIT');
    res.json({ id: f.id, form_type: ft, title: formTitle(form, ft), line_count: todo.length, total_count: records.length });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '23505') return res.status(409).json({ message: 'มีผู้อื่นสร้างแบบยื่นของเดือนนี้พร้อมกัน - กรุณาโหลดใหม่', message_en: 'Another user created a filing at the same time - reload' });
    console.error('createFiling:', e);
    res.status(httpStatus(e)).json({ message: e.message });
  } finally {
    client.release();
  }
};

// ── GET /ap_wht_filing/:id/file ── แฟ้มข้อความตาม Format กลาง
const downloadFile = async (req, res) => {
  const db = req.dbPool;
  try {
    await ensureWhtCertSchema(db);
    const f = (await db.query(`SELECT * FROM ap_wht_filing WHERE id = $1`, [req.params.id])).rows[0];
    if (!f) return res.status(404).json({ message: 'ไม่พบแบบที่ยื่น', message_en: 'Filing not found' });
    if (f.status === 'Cancelled') return res.status(400).json({ message: 'แบบนี้ถูกยกเลิกแล้ว', message_en: 'This filing is cancelled' });
    const nid = await companyNid(db);
    const records = buildRecords(await filingLines(db, f.id));
    const file = buildFile({ ...f, nid }, records);
    await db.query(`UPDATE ap_wht_filing SET file_generated_at = NOW(), file_count = file_count + 1 WHERE id = $1`, [f.id]);
    res.json({ ...file, warnings: validate({ ...f, nid }, records) });
  } catch (e) {
    console.error('downloadFile:', e);
    res.status(httpStatus(e)).json({ message: e.message });
  }
};

// ── POST /ap_wht_filing/:id/receipt ── บันทึก/แก้ไขผลการยื่นและใบเสร็จของกรมสรรพากร
const saveReceipt = async (req, res) => {
  const b = req.body || {};
  const user = req.headers['username'] || 'system';
  const receiptNo = s(b.rd_receipt_no), receiptDate = ymd(b.rd_receipt_date), filedDate = ymd(b.filed_date) || receiptDate;
  if (!receiptNo || !receiptDate) {
    return res.status(400).json({ message: 'กรุณาระบุเลขที่และวันที่ใบเสร็จรับเงินของกรมสรรพากร', message_en: 'RD receipt number and date are required' });
  }
  const db = req.dbPool;
  try {
    await ensureWhtCertSchema(db);
    const f = (await db.query(`SELECT * FROM ap_wht_filing WHERE id = $1`, [req.params.id])).rows[0];
    if (!f) return res.status(404).json({ message: 'ไม่พบแบบที่ยื่น', message_en: 'Filing not found' });
    if (f.status === 'Cancelled') return res.status(400).json({ message: 'แบบนี้ถูกยกเลิกแล้ว', message_en: 'This filing is cancelled' });
    const dup = (await db.query(`SELECT id, tax_month, tax_year, pnd_form FROM ap_wht_filing WHERE rd_receipt_no = $1 AND id <> $2 AND status <> 'Cancelled' LIMIT 1`, [receiptNo, f.id])).rows[0];
    if (dup) {
      return res.status(400).json({ message: `เลขที่ใบเสร็จ ${receiptNo} ใช้กับแบบ ${formTitle(dup.pnd_form, 0)} เดือน ${dup.tax_month}/${dup.tax_year + 543} แล้ว`,
        message_en: `Receipt ${receiptNo} is already recorded on another filing (${dup.tax_month}/${dup.tax_year})` });
    }
    const surcharge = b.surcharge == null ? Number(f.surcharge) : r2(b.surcharge);
    const penalty = r2(b.penalty);
    const paid = b.paid_amount == null || b.paid_amount === '' ? r2(Number(f.total_tax) + surcharge + penalty) : r2(b.paid_amount);
    const row = (await db.query(`
      UPDATE ap_wht_filing SET status = 'Filed', filed_date = $2, rd_ref_no = $3, rd_receipt_no = $4, rd_receipt_date = $5, surcharge = $6, penalty = $7,
             paid_amount = $8, note = $9, filed_by = COALESCE(filed_by, $10), updated_by = $10, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [f.id, filedDate, s(b.rd_ref_no) || null, receiptNo, receiptDate, surcharge, penalty, paid, s(b.note) || null, user])).rows[0];
    res.json({ filing: fixDates(row), diff: r2(paid - (Number(row.total_tax) + surcharge + penalty)) });
  } catch (e) {
    console.error('saveReceipt:', e);
    res.status(httpStatus(e)).json({ message: e.message });
  }
};

// ── POST /ap_wht_filing/:id/cancel ── ยกเลิกแบบที่ยังไม่บันทึกใบเสร็จ (รายการกลับไปเป็นรอยื่น)
const cancelFiling = async (req, res) => {
  const reason = s(req.body?.reason);
  if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการยกเลิก', message_en: 'Cancel reason is required' });
  const user = req.headers['username'] || 'system';
  const client = await req.dbPool.connect();
  try {
    await ensureWhtCertSchema(client);
    await client.query('BEGIN');
    const f = (await client.query(`SELECT * FROM ap_wht_filing WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!f) throw Object.assign(new Error('ไม่พบแบบที่ยื่น'), { status: 404 });
    if (f.status === 'Cancelled') throw Object.assign(new Error('แบบนี้ถูกยกเลิกแล้ว'), { status: 400 });
    if (f.status === 'Filed') {
      throw Object.assign(new Error('แบบนี้บันทึกใบเสร็จของกรมสรรพากรแล้ว ยกเลิกไม่ได้ - หากยื่นผิดให้ยื่นเพิ่มเติม'), { status: 400, en: 'This filing already has an RD receipt and cannot be cancelled - file an additional return instead' });
    }
    const later = (await client.query(`SELECT 1 FROM ap_wht_filing WHERE tax_year = $1 AND tax_month = $2 AND pnd_form = $3 AND branch_no = $4
        AND form_type > $5 AND status <> 'Cancelled' LIMIT 1`, [f.tax_year, f.tax_month, f.pnd_form, f.branch_no, f.form_type])).rows[0];
    if (later) throw Object.assign(new Error('มีการยื่นเพิ่มเติมครั้งถัดไปแล้ว ต้องยกเลิกครั้งล่าสุดก่อน'), { status: 400, en: 'A later additional filing exists - cancel the latest one first' });
    await client.query(`DELETE FROM ap_wht_filing_line WHERE filing_id = $1`, [f.id]);
    await client.query(`UPDATE ap_wht_filing SET status = 'Cancelled', cancelled_at = NOW(), cancelled_by = $2, cancel_reason = $3, updated_at = NOW(), updated_by = $2 WHERE id = $1`,
      [f.id, user, reason]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (!e.status) console.error('cancelFiling:', e);
    res.status(httpStatus(e)).json({ message: e.message, message_en: e.en });
  } finally {
    client.release();
  }
};

module.exports = { listFilings, getFiling, createFiling, downloadFile, saveReceipt, cancelFiling, _test: { splitName, parseAddress, buildRecords, buildFile, clean } };
