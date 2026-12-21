// เพิ่มคอลัมน์/ตารางแบบ idempotent ครั้งเดียวต่อฐานข้อมูล — จำว่าทำแล้วก็ต่อเมื่อเห็นว่าคอลัมน์มีอยู่แล้วจริง
// (commit โดย transaction ก่อนหน้า) ไม่ใช่หลังรัน ALTER ทันที: ALTER ที่รันใน transaction ของคำขอ ถ้าคำขอนั้น
// rollback คอลัมน์จะหายไปด้วย — การจำทันทีทำให้คำขอถัดไปข้ามการเพิ่มคอลัมน์แล้วพังจนกว่าจะ restart backend
// markers: [[ตาราง, คอลัมน์], ...] ที่ run สร้าง, strict = ตารางต้องมีอยู่ด้วย (false = ข้ามตารางที่ยังไม่มี)
const makeEnsureOnce = (markers, run, { strict = true } = {}) => {
    const done = new Set();
    return async (db) => {
        const key = db.options?.database || db.database || 'default';
        if (done.has(key)) return;
        // clean = transaction นี้ยังไม่ได้เขียนอะไร (autocommit หรือยังไม่แตะข้อมูล) — เห็นคอลัมน์ครบแปลว่า commit แล้วจริง
        // ถ้า transaction นี้เขียนแล้ว คอลัมน์ที่เห็นอาจเพิ่งสร้างในนี้และหายไปถ้า rollback → ไม่จำ ตรวจใหม่ครั้งหน้า
        // (เดิมจำเมื่อเรียกครั้งที่สองใน transaction เดียวกับที่สร้าง แล้ว transaction นั้น rollback = ตารางหายจนกว่าจะ restart)
        const r = (await db.query(`
            SELECT (SELECT COUNT(*) FROM unnest($1::text[], $2::text[]) AS m(tbl, col)
                     WHERE ${strict ? 'TRUE' : `to_regclass('public.' || m.tbl) IS NOT NULL`}
                       AND NOT EXISTS (SELECT 1 FROM information_schema.columns c
                                        WHERE c.table_schema = 'public' AND c.table_name = m.tbl AND c.column_name = m.col))::int AS missing,
                   txid_current_if_assigned() IS NULL AS clean`,
            [markers.map(m => m[0]), markers.map(m => m[1])])).rows[0];
        if (!r.missing) { if (r.clean) done.add(key); return; }
        await run(db);
    };
};

// เปลี่ยนชนิดคอลัมน์ตัวเลขเฉพาะเมื่อยังไม่ตรง (user 2026-12-21) — PostgreSQL ปฏิเสธ ALTER COLUMN TYPE ทุกครั้งที่มีวิวอ้างคอลัมน์
// (v_sales_line / v_purchase_line อ้าง im_transaction_detail.discount_percent) แม้ชนิดเดิมจะตรงอยู่แล้ว และเมื่อเรียกหลัง BEGIN
// error นั้นทำให้ทั้ง transaction ใช้ต่อไม่ได้ แม้จะ .catch ไว้ (เช่น บันทึกเอกสาร IM ล้มทั้งใบ) — ตรวจชนิดก่อนจึงไม่เกิด error
const setNumericType = async (db, table, col, precision, scale) => {
    const c = (await db.query(`SELECT numeric_precision, numeric_scale FROM information_schema.columns
                                WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`, [table, col])).rows[0];
    if (!c || (Number(c.numeric_precision) === precision && Number(c.numeric_scale) === scale)) return;
    await db.query(`ALTER TABLE ${table} ALTER COLUMN ${col} TYPE NUMERIC(${precision},${scale})`);
};

module.exports = { makeEnsureOnce, setNumericType };
