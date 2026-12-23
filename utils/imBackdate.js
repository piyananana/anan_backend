// เตือนเอกสารสินค้าลงย้อนวันที่ (ระยะ C2 ขั้นที่ 1 ของงานต้นทุนสินค้า, user 2026-12-23 เลือก "เตือนแล้วให้ยืนยัน")
// วันที่เอกสารอยู่ก่อนเอกสารสินค้าที่โพสต์แล้วของสินค้า × คลังเดียวกัน → ต้นทุนจ่ายของเอกสารหลังวันนั้นคิดไปก่อนแล้ว
// และจะไม่ตรงกับลำดับวันที่ (สินค้า AVG / FIFO — STANDARD ต้นทุนคงที่, SPECIFIC ต้นทุนติดซีเรียล จึงไม่เตือน)
// ตรวจเฉพาะการโพสต์ที่ผู้ใช้กดเอง (มี lot_ctx จากคำขอ) — การโพสต์อัตโนมัติจากระบบอื่นไม่ถูกขวาง
// ยืนยันแล้วเก็บผู้ยืนยัน/เวลาไว้ที่ im_transaction (backdate_confirmed_by/at) ให้หน้าคำนวณต้นทุนใหม่ใช้ต่อ

const { makeEnsureOnce } = require('./schemaOnce');

const LIMIT = 20;

// เรียกได้ภายใน transaction ของการโพสต์: ALTER ... IF NOT EXISTS ไม่ error และทำเฉพาะฐานที่ยังไม่มีคอลัมน์ (makeEnsureOnce)
const ensureBackdateColumns = makeEnsureOnce(
    [['im_transaction', 'backdate_confirmed_by'], ['im_transaction', 'backdate_confirmed_at'], ['im_transaction', 'posted_at']],
    async (db) => {
        for (const col of ['backdate_confirmed_by VARCHAR(100)', 'backdate_confirmed_at TIMESTAMP', 'posted_at TIMESTAMP']) {
            await db.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS ${col}`);
        }
    });

// เอกสารสินค้าที่โพสต์แล้ว วันที่หลัง docDate ของสินค้า × คลังคู่เดียวกับเอกสารนี้ (เรียงตามวันที่)
// pairs: [{ itemId, warehouseId }]
const findLaterDocs = async (db, { headerId, docDate, pairs }) => {
    if (!pairs.length) return { total: 0, docs: [] };
    const rows = (await db.query(`
        WITH p AS (SELECT DISTINCT * FROM unnest($3::int[], $4::int[]) AS p(item_id, warehouse_id)),
        m AS (
            SELECT t.id, t.doc_no, t.doc_date, d.doc_code, dt.item_id, t.warehouse_id AS wh
              FROM im_transaction t
              JOIN sa_module_document d ON d.id = t.doc_id
              JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
             WHERE t.status IN ('Posted', 'Received', 'Delivered') AND t.id <> $1 AND t.doc_date > $2::date
            UNION ALL
            SELECT t.id, t.doc_no, t.doc_date, d.doc_code, dt.item_id, t.to_warehouse_id
              FROM im_transaction t
              JOIN sa_module_document d ON d.id = t.doc_id AND d.sys_doc_type = '70'
              JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
             WHERE t.status IN ('Posted', 'Received', 'Delivered') AND t.id <> $1 AND t.doc_date > $2::date AND t.to_warehouse_id IS NOT NULL
        ),
        hit AS (
            SELECT m.id, m.doc_no, m.doc_date, m.doc_code,
                   string_agg(DISTINCT i.item_code, ', ') AS item_codes, string_agg(DISTINCT w.warehouse_code, ', ') AS warehouse_codes
              FROM m
              JOIN p ON p.item_id = m.item_id AND p.warehouse_id = m.wh
              JOIN im_item i ON i.id = m.item_id AND i.costing_method IN ('AVG', 'FIFO')
              LEFT JOIN im_warehouse w ON w.id = m.wh
             GROUP BY m.id, m.doc_no, m.doc_date, m.doc_code
        )
        SELECT hit.id, hit.doc_no, to_char(hit.doc_date, 'YYYY-MM-DD') AS doc_date, hit.doc_code, hit.item_codes, hit.warehouse_codes,
               COUNT(*) OVER () AS total FROM hit ORDER BY hit.doc_date, hit.doc_no LIMIT ${LIMIT}`,
        [headerId, docDate, pairs.map(p => p.itemId), pairs.map(p => p.warehouseId)])).rows;
    return {
        total: rows.length ? Number(rows[0].total) : 0,
        docs: rows.map(r => ({ id: r.id, doc_no: r.doc_no, doc_date: r.doc_date, doc_code: r.doc_code,
            item_codes: r.item_codes, warehouse_codes: r.warehouse_codes })),
    };
};

// เรียกจาก postDetailLines ก่อนขยับสต็อก — ไม่ยืนยัน = 409 BACKDATED พร้อมรายการเอกสารที่วันที่หลังกว่า
const assertBackdateConfirmed = async (client, { headerId, header, details, sysDocType }) => {
    const ctx = header.lot_ctx;
    if (!ctx) return;
    const pairs = [];
    for (const d of details) {
        if (d.is_non_stock || !d.item_id) continue;
        if (header.warehouse_id) pairs.push({ itemId: d.item_id, warehouseId: header.warehouse_id });
        if (sysDocType === '70' && header.to_warehouse_id) pairs.push({ itemId: d.item_id, warehouseId: header.to_warehouse_id });
    }
    const later = await findLaterDocs(client, { headerId, docDate: header.doc_date, pairs });
    if (!later.total) return;
    if (ctx.confirmBackdate) {
        await client.query(`UPDATE im_transaction SET backdate_confirmed_by = $2, backdate_confirmed_at = NOW() WHERE id = $1`,
            [headerId, ctx.userName || null]);
        return;
    }
    throw Object.assign(new Error(
        `วันที่เอกสารอยู่ก่อนเอกสารสินค้าที่โพสต์แล้ว ${later.total} ใบ ของสินค้าและคลังเดียวกัน — ต้นทุนจ่ายของเอกสารเหล่านั้นคิดไปแล้วตามลำดับเดิม`),
        { status: 409, code: 'BACKDATED', later_docs: later.docs, later_total: later.total });
};

module.exports = { ensureBackdateColumns, findLaterDocs, assertBackdateConfirmed };
