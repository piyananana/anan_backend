// utils/docNumber.js — ตัวสร้างเลขที่เอกสารกลางของทุกโมดูล (user 2026-11-29, SA decision 10)
//   - ใช้รูปแบบของสาขา (sa_doc_number_branch) ถ้ามี ไม่งั้นใช้ของบริษัท (sa_module_document)
//   - ข้ามเลขที่ที่มีเอกสารใช้ไปแล้ว (เช่น ตั้งเลขถัดไปย้อนหลัง หรือนำเข้าเอกสารที่มีเลขเอง) แล้วเลื่อนตัวนับไปหลังเลขที่ใช้จริง
//   - ล็อกแถวตัวนับด้วย FOR UPDATE เหมือนเดิม — ต้องเรียกภายใน transaction
'use strict';

// ตารางเอกสารที่เก็บ doc_id + doc_no (เลขซ้ำนับเฉพาะเอกสารประเภทเดียวกัน; GL ห้ามซ้ำทั้งตาราง)
const DOC_TABLES = [
    'gl_entry_header', 'ar_transaction', 'ap_transaction', 'cm_transaction', 'im_transaction',
    'mo_header', 'po_transaction', 'pr_transaction', 'quote_transaction', 'so_transaction',
];
const GLOBAL_UNIQUE = new Set(['gl_entry_header']);
const MAX_SKIP = 100000;

const _tableCache = new Map(); // ชื่อฐานข้อมูล → ตารางที่มีอยู่จริง
async function docTables(db) {
    const name = (await db.query('SELECT current_database() AS n')).rows[0].n;
    if (_tableCache.has(name)) return _tableCache.get(name);
    const r = await db.query(`
        SELECT table_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = ANY($1::text[]) AND column_name IN ('doc_id', 'doc_no')
         GROUP BY table_name HAVING COUNT(DISTINCT column_name) = 2`, [DOC_TABLES]);
    const list = r.rows.map((x) => x.table_name);
    _tableCache.set(name, list);
    return list;
}

function dateParts(date) {
    const m = typeof date === 'string' && /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
    if (m) return { y: m[1], mo: m[2], d: m[3] };
    const d = date ? new Date(date) : new Date();
    return { y: String(d.getFullYear()), mo: String(d.getMonth() + 1).padStart(2, '0'), d: String(d.getDate()).padStart(2, '0') };
}

function dateSuffix(fmt, date) {
    if (!fmt) return '';
    const { y, mo, d } = dateParts(date);
    switch (fmt) {
        case 'YY': return y.substring(2);
        case 'YYYY': return y;
        case 'YYMM': return y.substring(2) + mo;
        case 'YYYYMM': return y + mo;
        case 'YYMMDD': return y.substring(2) + mo + d; // หน้าจอมีตัวเลือกนี้ (เดิม backend ไม่รองรับ)
        case 'YYYYMMDD': return y + mo + d;
        default: return '';
    }
}

/** เลขที่เอกสารจากรูปแบบ + เลขลำดับ */
function buildDocNo(cfg, date, n) {
    let s = cfg.format_prefix || '';
    s += dateSuffix(cfg.format_suffix_date, date);
    if (cfg.format_separator) s += cfg.format_separator;
    return s + String(n).padStart(Number(cfg.running_length) || 4, '0');
}

/** รูปแบบที่ใช้จริง (สาขาก่อน แล้วบริษัท) — lock=true ล็อกแถวตัวนับ */
async function resolveConfig(db, docId, branchId = null, lock = false) {
    const fu = lock ? ' FOR UPDATE' : '';
    if (branchId) {
        const b = (await db.query(`SELECT * FROM sa_doc_number_branch WHERE doc_id = $1 AND branch_id = $2${fu}`, [docId, branchId])).rows[0];
        if (b) {
            const g = (await db.query(`SELECT * FROM sa_module_document WHERE id = $1`, [docId])).rows[0];
            if (!g) return null;
            return {
                source: 'branch', row_id: b.id, is_auto_numbering: !!g.is_auto_numbering,
                format_prefix: b.format_prefix ?? g.format_prefix ?? '',
                format_separator: b.format_separator ?? g.format_separator ?? '',
                format_suffix_date: b.format_suffix_date ?? g.format_suffix_date ?? '',
                running_length: b.running_length ?? g.running_length ?? 4,
                next_running_number: Number(b.next_running_number) || 1,
            };
        }
    }
    const g = (await db.query(`SELECT * FROM sa_module_document WHERE id = $1${fu}`, [docId])).rows[0];
    if (!g) return null;
    return {
        source: 'company', row_id: g.id, is_auto_numbering: !!g.is_auto_numbering,
        format_prefix: g.format_prefix || '', format_separator: g.format_separator || '',
        format_suffix_date: g.format_suffix_date || '', running_length: g.running_length || 4,
        next_running_number: Number(g.next_running_number) || 1,
    };
}

/** มีเอกสารใช้เลขนี้แล้วหรือยัง */
async function isDocNoUsed(db, docId, docNo) {
    const tables = await docTables(db);
    if (!tables.length) return false;
    const sql = tables.map((t) => GLOBAL_UNIQUE.has(t)
        ? `SELECT 1 FROM ${t} WHERE doc_no = $1`
        : `SELECT 1 FROM ${t} WHERE doc_no = $1 AND doc_id = $2`).join(' UNION ALL ');
    return (await db.query(`SELECT EXISTS (${sql}) AS u`, [docNo, docId])).rows[0].u;
}

/** เลขลำดับถัดไปที่ยังว่าง (เริ่มจาก n) */
async function nextFree(db, docId, cfg, date, n) {
    let k = Math.max(1, Number(n) || 1);
    for (let i = 0; i < MAX_SKIP; i++, k++) {
        if (!(await isDocNoUsed(db, docId, buildDocNo(cfg, date, k)))) return k;
    }
    throw new Error('ไม่พบเลขที่เอกสารว่าง — ตรวจสอบรูปแบบเลขที่ของประเภทเอกสารนี้');
}

async function setCounter(db, cfg, value) {
    const t = cfg.source === 'branch' ? 'sa_doc_number_branch' : 'sa_module_document';
    await db.query(`UPDATE ${t} SET next_running_number = $1 WHERE id = $2`, [value, cfg.row_id]);
}

/**
 * ออกเลขที่เอกสารใหม่ (ข้ามเลขที่ใช้แล้ว) แล้วเลื่อนตัวนับ — คืน null ถ้าประเภทเอกสารไม่ใช้เลขอัตโนมัติ
 * signature เดิมของทุกโมดูล: (client, docId, date, branchId)
 */
async function generateDocNo(client, docId, date, branchId = null) {
    const cfg = await resolveConfig(client, docId, branchId, true);
    if (!cfg || !cfg.is_auto_numbering) return null;
    const n = await nextFree(client, docId, cfg, date, cfg.next_running_number);
    await setCounter(client, cfg, n + 1);
    return buildDocNo(cfg, date, n);
}

/** ตัวอย่างเลขถัดไป count เลข + สถานะซ้ำ (ไม่เลื่อนตัวนับ) */
async function previewDocNo(db, docId, { date = null, branchId = null, count = 3 } = {}) {
    const cfg = await resolveConfig(db, docId, branchId, false);
    if (!cfg) return null;
    const d = date || new Date();
    const samples = [];
    for (let i = 0; i < count; i++) {
        const n = cfg.next_running_number + i;
        const no = buildDocNo(cfg, d, n);
        samples.push({ n, doc_no: no, used: await isDocNoUsed(db, docId, no) });
    }
    const free = await nextFree(db, docId, cfg, d, cfg.next_running_number);
    return {
        source: cfg.source, is_auto_numbering: cfg.is_auto_numbering,
        format: { prefix: cfg.format_prefix, separator: cfg.format_separator, suffix_date: cfg.format_suffix_date, running_length: Number(cfg.running_length) },
        next_running_number: cfg.next_running_number, samples,
        next_free: free, next_free_doc_no: buildDocNo(cfg, d, free), collision: free !== cfg.next_running_number,
    };
}

/** เลื่อนตัวนับไปเลขว่างถัดไป (ปุ่ม "ใช้เลขว่างถัดไป") */
async function useNextFree(client, docId, branchId = null, date = null) {
    const cfg = await resolveConfig(client, docId, branchId, true);
    if (!cfg) return null;
    const free = await nextFree(client, docId, cfg, date || new Date(), cfg.next_running_number);
    if (free !== cfg.next_running_number) await setCounter(client, cfg, free);
    return free;
}

/** เลขแรกที่จะออกจริงถ้าเริ่มตัวนับที่ start (ข้ามเลขที่ใช้แล้ว) — หน้าเริ่มเลขที่เอกสารใหม่ */
async function previewFrom(db, docId, { branchId = null, start = 1, date = null } = {}) {
    const cfg = await resolveConfig(db, docId, branchId, false);
    if (!cfg) return null;
    const d = date || new Date();
    const s = Math.max(1, Number(start) || 1);
    const free = await nextFree(db, docId, cfg, d, s);
    return { source: cfg.source, current: cfg.next_running_number, start: s, first_free: free, first_doc_no: buildDocNo(cfg, d, free), skipped: free - s };
}

module.exports = { generateDocNo, previewDocNo, previewFrom, useNextFree, buildDocNo, isDocNoUsed, resolveConfig, docTables, dateSuffix };
