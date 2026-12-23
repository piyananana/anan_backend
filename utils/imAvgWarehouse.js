// ต้นทุนเฉลี่ย (AVG) ระดับสินค้า × คลัง (ระยะ C1 ของงานต้นทุนสินค้า, user 2026-12-23)
// ตำแหน่งจัดเก็บ/ล็อตยังแยกจำนวนใน im_stock_balance เหมือนเดิม แต่ทุกแถวของสินค้าเดียวกันในคลังเดียวกันถือ avg_unit_cost เดียว
// = มูลค่ารวมของคลัง / จำนวนรวมของคลัง — ย้ายตำแหน่งในคลังเดียวกันจึงไม่เปลี่ยนต้นทุน และจ่ายออกจากตำแหน่งไหนก็ได้ต้นทุนเท่ากัน
// FIFO / SPECIFIC ยังคิดจากชั้นต้นทุนรายตำแหน่ง/ล็อต · STANDARD ทุกแถว = ต้นทุนมาตรฐานอยู่แล้ว

const MIGRATION_KEY = 'C1_AVG_WH';

// จำนวน/มูลค่ารวมของสินค้า × คลัง (แถวที่มีจำนวน > 0) — lock = FOR UPDATE ทุกแถวของคลังนั้น
const warehouseAvg = async (client, itemId, warehouseId, { lock = false } = {}) => {
    const rows = (await client.query(
        `SELECT id, qty_on_hand, avg_unit_cost FROM im_stock_balance WHERE item_id = $1 AND warehouse_id = $2 ORDER BY id${lock ? ' FOR UPDATE' : ''}`,
        [itemId, warehouseId])).rows;
    let qty = 0, value = 0;
    for (const r of rows) {
        const q = Number(r.qty_on_hand) || 0;
        if (q > 0) { qty += q; value += q * (Number(r.avg_unit_cost) || 0); }
    }
    return { qty, value, avg: qty > 0.0000005 ? value / qty : null, rows };
};

// ตั้งต้นทุนเฉลี่ยของทุกแถวในคลัง (รวมแถวจำนวน 0 — รับเข้าครั้งหน้าเริ่มจากต้นทุนของคลัง)
// avg ไม่ส่ง = คิดจากมูลค่ารวม / จำนวนรวม; คลังไม่มีจำนวนคงเหลือเลยและไม่ส่ง avg = ไม่แตะ
const setWarehouseAvg = async (client, itemId, warehouseId, avg = null) => {
    let a = avg;
    if (a == null) a = (await warehouseAvg(client, itemId, warehouseId)).avg;
    if (a == null) return null;
    await client.query(
        `UPDATE im_stock_balance SET avg_unit_cost = $3, updated_at = NOW()
          WHERE item_id = $1 AND warehouse_id = $2 AND avg_unit_cost IS DISTINCT FROM $3::numeric`,
        [itemId, warehouseId, a]);
    return a;
};

// เรียกหลังเขียนยอดคงเหลือของสินค้า AVG ด้วยวิธีที่คิดรายแถว (ยอดยกมา ฯลฯ) — สินค้าวิธีอื่นไม่ทำอะไร
const syncIfAvg = async (client, itemId, warehouseId, costingMethod = null) => {
    let cm = costingMethod;
    if (!cm) cm = (await client.query(`SELECT costing_method FROM im_item WHERE id = $1`, [itemId])).rows[0]?.costing_method;
    if (cm !== 'AVG') return null;
    return setWarehouseAvg(client, itemId, warehouseId);
};

// ย้ายข้อมูลครั้งเดียวต่อฐานข้อมูล (เรียกตอนเริ่ม backend จาก index.js): ทุกสินค้า AVG × คลังที่แถวมีต้นทุนต่างกัน
// → ตั้งทุกแถวเป็นค่าเฉลี่ยถ่วงน้ำหนักของคลัง มูลค่ารวมของคลังเท่าเดิม (ต่างได้เพียงเศษทศนิยมตำแหน่งที่ 4) จึงไม่ลงบัญชี
// เก็บค่าก่อน/หลังทุกแถวใน im_avg_wh_migration_log ไว้ตรวจ · ทำแล้วจดใน im_costing_migration ไม่ทำซ้ำ
const migrateAvgToWarehouse = async (pool) => {
    const t = (await pool.query(`SELECT to_regclass('public.im_stock_balance') AS b, to_regclass('public.im_item') AS i`)).rows[0];
    if (!t.b || !t.i) return null;
    await pool.query(`CREATE TABLE IF NOT EXISTS im_costing_migration (
        key VARCHAR(40) PRIMARY KEY, done_at TIMESTAMP NOT NULL DEFAULT NOW(), groups_changed INTEGER, rows_changed INTEGER, note TEXT)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS im_avg_wh_migration_log (
        id SERIAL PRIMARY KEY, balance_id INTEGER, item_id INTEGER, warehouse_id INTEGER, location_id INTEGER, lot_no VARCHAR(100),
        qty NUMERIC(18,6), avg_before NUMERIC(18,4), avg_after NUMERIC(18,4), migrated_at TIMESTAMP NOT NULL DEFAULT NOW())`);
    if ((await pool.query(`SELECT 1 FROM im_costing_migration WHERE key = $1`, [MIGRATION_KEY])).rows.length) return null;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`LOCK TABLE im_stock_balance IN SHARE ROW EXCLUSIVE MODE`);
        if ((await client.query(`SELECT 1 FROM im_costing_migration WHERE key = $1`, [MIGRATION_KEY])).rows.length) {
            await client.query('ROLLBACK');
            return null;
        }
        const groups = (await client.query(`
            SELECT b.item_id, b.warehouse_id,
                   SUM(b.qty_on_hand * b.avg_unit_cost) FILTER (WHERE b.qty_on_hand > 0) / NULLIF(SUM(b.qty_on_hand) FILTER (WHERE b.qty_on_hand > 0), 0) AS avg
              FROM im_stock_balance b JOIN im_item i ON i.id = b.item_id
             WHERE i.costing_method = 'AVG'
             GROUP BY b.item_id, b.warehouse_id
            HAVING COUNT(DISTINCT b.avg_unit_cost) > 1
               AND SUM(b.qty_on_hand) FILTER (WHERE b.qty_on_hand > 0) > 0`)).rows;
        let rowsChanged = 0;
        for (const g of groups) {
            const avg = Math.round(Number(g.avg) * 10000) / 10000;
            const r = await client.query(`
                INSERT INTO im_avg_wh_migration_log (balance_id, item_id, warehouse_id, location_id, lot_no, qty, avg_before, avg_after)
                SELECT id, item_id, warehouse_id, location_id, lot_no, qty_on_hand, avg_unit_cost, $3
                  FROM im_stock_balance WHERE item_id = $1 AND warehouse_id = $2 AND avg_unit_cost IS DISTINCT FROM $3::numeric`,
                [g.item_id, g.warehouse_id, avg]);
            rowsChanged += r.rowCount;
            await setWarehouseAvg(client, g.item_id, g.warehouse_id, avg);
        }
        await client.query(`INSERT INTO im_costing_migration (key, groups_changed, rows_changed, note) VALUES ($1,$2,$3,$4)`,
            [MIGRATION_KEY, groups.length, rowsChanged, 'AVG cost per item x warehouse (one cost for all locations/lots)']);
        await client.query('COMMIT');
        return { groups: groups.length, rows: rowsChanged };
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
    }
};

module.exports = { warehouseAvg, setWarehouseAvg, syncIfAvg, migrateAvgToWarehouse, MIGRATION_KEY };
