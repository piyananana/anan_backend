// utils/poInspection.js — ผลการตรวจรับสินค้าตอนรับของ (user 2026-12-21 รายงานวิเคราะห์การจัดซื้อ ระยะ 3 ขั้นที่ 3)
//
// ใช้กับใบรับสินค้าจากผู้ขายเท่านั้น: sys_doc_type '10' GR/IR, '11' รับ+ตั้งหนี้, '12' รับรอตั้งหนี้, '14' ซื้อเงินสด
//   (ไม่รวม '13' รับฝากขาย — ไม่ใช่การซื้อ) ประเภทอื่นล้างค่าเป็นว่างเสมอ
// หัวเอกสาร im_transaction:
//   inspection_result  NULL = ยังไม่ได้ตรวจ · 'pass' ผ่าน · 'partial' ผ่านบางส่วน · 'fail' ไม่ผ่าน
//   inspection_note / inspected_by / inspected_date (ว่าง = ใช้ผู้บันทึก / วันที่เอกสาร)
// บรรทัด im_transaction_detail:
//   rejected_qty       จำนวนที่ตรวจไม่ผ่านและปฏิเสธไม่รับ (หน่วยของบรรทัด) — "ไม่ได้รับเข้า" ไม่กระทบสต็อก/ต้นทุน/GL
//                      จำนวนรับของบรรทัด = จำนวนที่ผ่านและรับเข้าจริง (ของที่รับเข้าแล้วค่อยพบปัญหา ใช้ใบส่งคืน '15' พร้อมเหตุผล)
//   rejected_qty_base  = rejected_qty × conversion_factor ของบรรทัด (หน่วยหลัก สำหรับรายงาน)
//   reject_reason_id   เหตุผลจากตารางเหตุผลการส่งคืน (po_return_reason) — ว่างได้ หน้าจอบังคับเลือกเมื่อมีจำนวนไม่ผ่าน
// ผลรวมของเอกสาร: มีบรรทัดไม่ผ่านแต่เลือก "ผ่าน" หรือไม่ได้เลือก → บันทึกเป็น 'partial' (ไม่ให้นับเป็นผ่านทั้งที่มีของถูกปฏิเสธ)
// บันทึกได้ทั้งตอนบันทึกเอกสาร และหลัง Post ผ่าน PUT /im/im_transaction/:id/inspection (ไม่แตะสต็อก/GL — ตรวจทีหลังได้)
'use strict';
const { makeEnsureOnce } = require('./schemaOnce');
const { ensurePoReturnReasonSchema } = require('./poReturnReason');

const INSPECT_TYPES = ['10', '11', '12', '14'];
const RESULTS = ['pass', 'partial', 'fail'];

const ensurePoInspectionSchema = makeEnsureOnce(
    [['im_transaction', 'inspection_result'], ['im_transaction_detail', 'reject_reason_id']],
    async (db) => {
        await ensurePoReturnReasonSchema(db);
        await db.query(`ALTER TABLE IF EXISTS im_transaction
            ADD COLUMN IF NOT EXISTS inspection_result VARCHAR(10),
            ADD COLUMN IF NOT EXISTS inspection_note TEXT,
            ADD COLUMN IF NOT EXISTS inspected_by VARCHAR(100),
            ADD COLUMN IF NOT EXISTS inspected_date DATE`);
        await db.query(`ALTER TABLE IF EXISTS im_transaction_detail
            ADD COLUMN IF NOT EXISTS rejected_qty NUMERIC(18,4) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS rejected_qty_base NUMERIC(20,6) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS reject_reason_id INTEGER REFERENCES po_return_reason(id)`);
    });

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 10000) / 10000 : 0; };
const intOrNull = (v) => { const n = parseInt(v, 10); return n > 0 ? n : null; };
const text = (v, max) => { const s = `${v ?? ''}`.trim(); return s ? s.slice(0, max) : null; };
const err = (msg) => Object.assign(new Error(msg), { status: 400 });

/** ผลของเอกสาร — มีจำนวนไม่ผ่านแต่ผล "ผ่าน"/ว่าง → ผ่านบางส่วน */
const resultOf = (h, anyRejected) => {
    let r = RESULTS.includes(h?.inspection_result) ? h.inspection_result : null;
    if (anyRejected && (r === null || r === 'pass')) r = 'partial';
    return r;
};

const isInspectType = async (client, headerId) => {
    const r = await client.query(`SELECT d.sys_doc_type FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1`, [headerId]);
    return INSPECT_TYPES.includes(`${r.rows[0]?.sys_doc_type ?? ''}`);
};

const writeHeader = async (client, headerId, h, anyRejected, userName) => {
    const r = resultOf(h, anyRejected);
    await client.query(`
        UPDATE im_transaction SET inspection_result = $2::varchar, inspection_note = $3,
               inspected_by = CASE WHEN $2::varchar IS NULL THEN NULL ELSE COALESCE($4::varchar, inspected_by, $5::varchar) END,
               inspected_date = CASE WHEN $2::varchar IS NULL THEN NULL ELSE COALESCE($6::date, inspected_date, doc_date) END
         WHERE id = $1`,
        [headerId, r, text(h?.inspection_note, 1000), text(h?.inspected_by, 100), text(userName, 100), h?.inspected_date ? `${h.inspected_date}`.slice(0, 10) : null]);
};

const writeLine = (client, lineId, headerId, d) => {
    const q = num(d?.rejected_qty);
    return client.query(`
        UPDATE im_transaction_detail SET rejected_qty = $3, rejected_qty_base = ROUND($3 * COALESCE(NULLIF(conversion_factor, 0), 1), 6),
               reject_reason_id = CASE WHEN $3 > 0 THEN $4::int ELSE NULL END
         WHERE id = $1 AND header_id = $2`, [lineId, headerId, q, intOrNull(d?.reject_reason_id)]);
};

/**
 * บันทึกพร้อมเอกสาร (สร้าง/แก้ไข) — เรียกหลัง INSERT บรรทัดแล้ว บรรทัดที่ n ของ details = line_no ลำดับที่ n
 * h ไม่มี = ไม่แตะ · ประเภทที่ไม่ใช่ใบรับจากผู้ขาย = ล้างค่า
 */
const saveImInspection = async (client, headerId, h, details, userName) => {
    if (!h || !headerId) return;
    await ensurePoInspectionSchema(client);
    if (!(await isInspectType(client, headerId))) {
        await client.query(`UPDATE im_transaction SET inspection_result = NULL, inspection_note = NULL, inspected_by = NULL, inspected_date = NULL
                             WHERE id = $1 AND (inspection_result IS NOT NULL OR inspection_note IS NOT NULL)`, [headerId]);
        await client.query(`UPDATE im_transaction_detail SET rejected_qty = 0, rejected_qty_base = 0, reject_reason_id = NULL
                             WHERE header_id = $1 AND (rejected_qty <> 0 OR reject_reason_id IS NOT NULL)`, [headerId]);
        return;
    }
    const list = Array.isArray(details) ? details : [];
    const ids = (await client.query(`SELECT id FROM im_transaction_detail WHERE header_id = $1 ORDER BY line_no`, [headerId])).rows;
    for (let i = 0; i < ids.length; i++) await writeLine(client, ids[i].id, headerId, list[i]);
    await writeHeader(client, headerId, h, list.some((d) => num(d?.rejected_qty) > 0), userName);
};

/**
 * PUT /im/im_transaction/:id/inspection — บันทึกผลตรวจรับทีหลัง (เอกสาร Post แล้วก็ได้ ไม่แตะสต็อก/GL)
 * body: { inspection_result, inspection_note, inspected_by, inspected_date, lines: [{ id, rejected_qty, reject_reason_id }] }
 */
const updateInspection = async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const b = req.body || {};
    const client = await req.dbPool.connect();
    try {
        await ensurePoInspectionSchema(client);
        await client.query('BEGIN');
        const t = (await client.query(`SELECT t.status FROM im_transaction t WHERE t.id = $1 FOR UPDATE`, [id])).rows[0];
        if (!t) throw Object.assign(new Error('ไม่พบเอกสาร'), { status: 404 });
        if (['Void', 'Deleted'].includes(t.status)) throw err('เอกสารถูกยกเลิกแล้ว บันทึกผลตรวจรับไม่ได้');
        if (!(await isInspectType(client, id))) throw err('บันทึกผลตรวจรับได้เฉพาะใบรับสินค้าจากผู้ขาย');
        const lines = Array.isArray(b.lines) ? b.lines : [];
        for (const l of lines) await writeLine(client, parseInt(l?.id, 10) || 0, id, l);
        const anyRej = (await client.query(`SELECT EXISTS (SELECT 1 FROM im_transaction_detail WHERE header_id = $1 AND rejected_qty > 0) AS x`, [id])).rows[0].x;
        await writeHeader(client, id, b, anyRej, req.headers.username || req.authUser?.username);
        await client.query('COMMIT');
        const r = (await client.query(`SELECT inspection_result, inspection_note, inspected_by, to_char(inspected_date, 'YYYY-MM-DD') AS inspected_date
                                         FROM im_transaction WHERE id = $1`, [id])).rows[0];
        res.json(r);
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error('im inspection:', e);
        res.status(e.status || 500).json({ message: e.message });
    } finally { client.release(); }
};

module.exports = { INSPECT_TYPES, RESULTS, ensurePoInspectionSchema, saveImInspection, updateInspection };
