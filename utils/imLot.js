// utils/imLot.js — ทะเบียนล็อตและการควบคุมล็อตของเอกสาร IM (lot/serial ขั้นที่ 1)
// user 2026-12-05 (project_lot_serial_help_design ข้อ 2ก / 4ก / 5ก):
//   - im_lot: ข้อมูลหลักของล็อต (วันผลิต วันหมดอายุ ล็อตผู้ขาย สถานะ ปกติ/กักกัน/ระงับ) สร้างอัตโนมัติตอนรับเข้าครั้งแรก
//   - สินค้า "ควบคุมวันหมดอายุ": ล็อตใหม่ต้องมีวันหมดอายุ (กรอกเอง หรือวันผลิต + อายุสินค้า)
//   - บรรทัดที่ขยับสต็อกของสินค้าติดตามล็อตต้องระบุล็อต (ตรวจตอนบันทึกและตอน Post)
//   - ล็อตหมดอายุ/กักกัน/ระงับ: ห้ามส่งลูกค้าและเบิกเข้าผลิต (ตัดทำลาย ปรับลด คืนผู้ขาย โอน ทำได้)
//   - ใกล้หมดอายุ (เหลือน้อยกว่าวันขั้นต่ำที่ลูกค้ารับได้ของสินค้า): ส่งลูกค้าได้เมื่อผู้มีสิทธิ์อนุมัติยืนยัน
'use strict';
const { makeEnsureOnce } = require('./schemaOnce');
const { ymd, addDays } = require('./dateUtil');

const LOT_STATUSES = ['NORMAL', 'QUARANTINE', 'HOLD'];
const CUSTOMER_OUT_TYPES = ['30', '31', '32', '33'];          // ส่งสินค้าให้ลูกค้า
const RESTRICTED_OUT_TYPES = [...CUSTOMER_OUT_TYPES, '90'];   // + เบิกเข้าผลิต — ใช้ล็อตหมดอายุ/กักกันไม่ได้
const NO_LOT_CHECK_TYPES = ['85'];                            // เปลี่ยนแปลงราคา — ไม่ขยับสต็อก

const ensureLotSchemaOnce = makeEnsureOnce(
    [['im_lot', 'status'], ['im_lot_status_log', 'reason'], ['im_item', 'min_remaining_shelf_days'],
        ['im_transaction_detail', 'lot_expiry_date'], ['im_transaction', 'near_expiry_confirmed_by']],
    async (db) => {
        await db.query(`
            CREATE TABLE IF NOT EXISTS im_lot (
                id              SERIAL PRIMARY KEY,
                item_id         INT NOT NULL REFERENCES im_item(id) ON DELETE CASCADE,
                lot_no          VARCHAR(50) NOT NULL,
                mfg_date        DATE,
                expiry_date     DATE,
                vendor_lot_no   VARCHAR(50),
                status          VARCHAR(20) NOT NULL DEFAULT 'NORMAL',
                status_reason   TEXT,
                remark          TEXT,
                first_doc_no    VARCHAR(50),
                created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                created_by      VARCHAR(100),
                updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_by      VARCHAR(100),
                UNIQUE (item_id, lot_no)
            );
            CREATE INDEX IF NOT EXISTS ix_im_lot_expiry ON im_lot (expiry_date);
            CREATE TABLE IF NOT EXISTS im_lot_status_log (
                id          SERIAL PRIMARY KEY,
                lot_id      INT NOT NULL REFERENCES im_lot(id) ON DELETE CASCADE,
                old_status  VARCHAR(20),
                new_status  VARCHAR(20) NOT NULL,
                reason      TEXT NOT NULL,
                changed_by  VARCHAR(100),
                changed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS ix_im_lot_status_log_lot_id ON im_lot_status_log (lot_id);
            ALTER TABLE im_item ADD COLUMN IF NOT EXISTS is_expiry_controlled BOOLEAN NOT NULL DEFAULT FALSE;
            ALTER TABLE im_item ADD COLUMN IF NOT EXISTS min_remaining_shelf_days INTEGER;
            ALTER TABLE IF EXISTS im_transaction_detail ADD COLUMN IF NOT EXISTS lot_mfg_date DATE;
            ALTER TABLE IF EXISTS im_transaction_detail ADD COLUMN IF NOT EXISTS lot_expiry_date DATE;
            ALTER TABLE IF EXISTS im_transaction ADD COLUMN IF NOT EXISTS near_expiry_confirmed_by VARCHAR(100);
            ALTER TABLE IF EXISTS im_transaction ADD COLUMN IF NOT EXISTS near_expiry_confirmed_at TIMESTAMPTZ;
        `);
        // ล็อตที่มีอยู่แล้วในสต็อก/เอกสาร (ก่อนมีทะเบียน) — ลงทะเบียนให้ ไม่มีวันหมดอายุ
        const have = (await db.query(`SELECT t FROM unnest($1::text[]) t WHERE to_regclass('public.' || t) IS NOT NULL`,
            [['im_stock_balance', 'im_stock_layer', 'im_transaction_detail']])).rows.map((r) => r.t);
        if (have.length) {
            await db.query(`
                INSERT INTO im_lot (item_id, lot_no, created_by)
                SELECT DISTINCT x.item_id, x.lot_no, 'system' FROM (
                    ${have.map((t) => `SELECT item_id, lot_no FROM ${t} WHERE COALESCE(lot_no, '') <> ''`).join(' UNION ')}
                ) x JOIN im_item i ON i.id = x.item_id
                ON CONFLICT (item_id, lot_no) DO NOTHING`);
        }
    },
    { strict: false }, // ตาราง IM บางตัวยังไม่ถูกสร้าง (ฐานข้อมูลใหม่) — ข้ามเครื่องหมายของตารางนั้น
);

// ยังไม่มี im_item (ฐานข้อมูลใหม่ที่ยังไม่เคยเปิดหน้าจอสินค้า) = ยังสร้างไม่ได้ และไม่จำว่าทำแล้ว
const ensureLotSchema = async (db) => {
    if (!(await db.query(`SELECT to_regclass('public.im_item') AS t`)).rows[0].t) return;
    await ensureLotSchemaOnce(db);
};

const lotError = (message, extra = {}) => Object.assign(new Error(message), { status: 400, ...extra });

/** บรรทัดที่ขยับสต็อกของสินค้าติดตามล็อตแต่ไม่มีล็อต → 400 (เรียกหลังบันทึกบรรทัด และตอน Post) */
const assertLotsOnLines = async (client, headerId, sysDocType = null) => {
    if (sysDocType == null) {
        sysDocType = (await client.query(
            `SELECT d.sys_doc_type FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1`, [headerId]
        )).rows[0]?.sys_doc_type || '';
    }
    if (NO_LOT_CHECK_TYPES.includes(sysDocType)) return;
    const bad = (await client.query(`
        SELECT DISTINCT i.item_code
          FROM im_transaction_detail d JOIN im_item i ON i.id = d.item_id
         WHERE d.header_id = $1 AND i.is_lot_tracked AND NOT COALESCE(d.is_non_stock, FALSE)
           AND COALESCE(TRIM(d.lot_no), '') = ''
           AND ABS(COALESCE(d.counted_qty, 0) - COALESCE(d.system_qty, 0)) > 0.000001
         ORDER BY i.item_code`, [headerId])).rows.map((r) => r.item_code);
    if (bad.length) {
        throw lotError(`กรุณาระบุล็อตของสินค้าที่ติดตามล็อต: ${bad.join(', ')}`, { code: 'LOT_REQUIRED' });
    }
};

/** วันผลิต/วันหมดอายุที่กรอกในบรรทัดรับเข้า (ตามลำดับบรรทัดที่ส่งมา) */
const saveLineLotDates = async (client, headerId, details) => {
    if (!Array.isArray(details) || !details.some((d) => d.lot_mfg_date || d.lot_expiry_date)) return;
    const ids = (await client.query(`SELECT id FROM im_transaction_detail WHERE header_id = $1 ORDER BY line_no`, [headerId])).rows;
    for (let i = 0; i < details.length && i < ids.length; i++) {
        const d = details[i];
        if (!d.lot_mfg_date && !d.lot_expiry_date) continue;
        await client.query(`UPDATE im_transaction_detail SET lot_mfg_date = $1, lot_expiry_date = $2 WHERE id = $3`,
            [d.lot_mfg_date ? ymd(d.lot_mfg_date) : null, d.lot_expiry_date ? ymd(d.lot_expiry_date) : null, ids[i].id]);
    }
};

/**
 * รับเข้าล็อต — ล็อตใหม่: ลงทะเบียน (สินค้าควบคุมวันหมดอายุต้องได้วันหมดอายุ) / ล็อตเดิม: เติมวันที่ที่ยังว่าง
 * วันที่ในบรรทัดต่างจากทะเบียน → ใช้ของทะเบียน (แก้ที่หน้าข้อมูลล็อต)
 */
// requireExpiry = false: ปรับยอดจากตรวจนับ (พบล็อตที่ไม่เคยลงทะเบียน) — ลงทะเบียนโดยไม่บังคับวันหมดอายุ แก้ภายหลังที่หน้าข้อมูลล็อต
const registerLotReceipt = async (client, { item, lotNo, mfgDate, expiryDate, docNo, userName, requireExpiry = true }) => {
    if (!lotNo) return;
    const mfg = mfgDate ? ymd(mfgDate) : null;
    let exp = expiryDate ? ymd(expiryDate) : null;
    if (!exp && mfg && Number(item.shelf_life_days) > 0) exp = addDays(mfg, Number(item.shelf_life_days));
    if (exp && mfg && exp < mfg) throw lotError(`${item.item_code} ล็อต ${lotNo}: วันหมดอายุก่อนวันผลิต`);
    const cur = (await client.query(`SELECT id, mfg_date, expiry_date FROM im_lot WHERE item_id = $1 AND lot_no = $2 FOR UPDATE`,
        [item.id, lotNo])).rows[0];
    if (!cur) {
        if (requireExpiry && item.is_expiry_controlled && !exp) {
            throw lotError(`${item.item_code} ล็อต ${lotNo} เป็นล็อตใหม่ของสินค้าที่ควบคุมวันหมดอายุ — กรุณาระบุวันหมดอายุ`
                + (Number(item.shelf_life_days) > 0 ? ' หรือวันผลิต' : ''), { code: 'LOT_EXPIRY_REQUIRED' });
        }
        await client.query(`
            INSERT INTO im_lot (item_id, lot_no, mfg_date, expiry_date, first_doc_no, created_by, updated_by)
            VALUES ($1, $2, $3, $4, $5, $6, $6)`, [item.id, lotNo, mfg, exp, docNo || null, userName || null]);
        return;
    }
    if ((!cur.mfg_date && mfg) || (!cur.expiry_date && exp)) {
        await client.query(`UPDATE im_lot SET mfg_date = COALESCE(mfg_date, $1), expiry_date = COALESCE(expiry_date, $2),
            updated_at = NOW(), updated_by = $3 WHERE id = $4`, [mfg, exp, userName || null, cur.id]);
    } else if (requireExpiry && item.is_expiry_controlled && !cur.expiry_date) {
        throw lotError(`${item.item_code} ล็อต ${lotNo} ยังไม่มีวันหมดอายุ — กรุณาระบุวันหมดอายุในบรรทัด หรือที่หน้าข้อมูลล็อต`,
            { code: 'LOT_EXPIRY_REQUIRED' });
    }
};

const STATUS_TH = { QUARANTINE: 'กักกัน', HOLD: 'ระงับใช้' };

/**
 * จ่ายออกจากล็อต — ส่งลูกค้า/เบิกเข้าผลิต ใช้ล็อตหมดอายุ/กักกัน/ระงับไม่ได้
 * ส่งลูกค้า: ล็อตที่เหลืออายุน้อยกว่า min_remaining_shelf_days ของสินค้า → ต้องยืนยัน (คืนรายการไว้ให้ผู้เรียกรวม)
 */
const checkLotIssue = async (client, { sysDocType, item, lotNo, docDate }) => {
    if (!lotNo || !RESTRICTED_OUT_TYPES.includes(sysDocType)) return null;
    const lot = (await client.query(`SELECT status, status_reason, expiry_date::text AS expiry_date FROM im_lot WHERE item_id = $1 AND lot_no = $2`,
        [item.id, lotNo])).rows[0];
    if (!lot) return null;
    const what = sysDocType === '90' ? 'เบิกเข้าผลิต' : 'ส่งให้ลูกค้า';
    if (lot.status !== 'NORMAL') {
        throw lotError(`${item.item_code} ล็อต ${lotNo} อยู่ในสถานะ${STATUS_TH[lot.status] || lot.status}${lot.status_reason ? ` (${lot.status_reason})` : ''} — ${what}ไม่ได้`,
            { code: 'LOT_BLOCKED' });
    }
    const d = ymd(docDate);
    if (lot.expiry_date && lot.expiry_date < d) {
        throw lotError(`${item.item_code} ล็อต ${lotNo} หมดอายุแล้ว (${lot.expiry_date}) — ${what}ไม่ได้`, { code: 'LOT_EXPIRED' });
    }
    const minDays = Number(item.min_remaining_shelf_days) || 0;
    if (CUSTOMER_OUT_TYPES.includes(sysDocType) && lot.expiry_date && minDays > 0) {
        const left = Math.round((new Date(`${lot.expiry_date}T00:00:00Z`) - new Date(`${d}T00:00:00Z`)) / 86400000);
        if (left < minDays) return { item_code: item.item_code, lot_no: lotNo, expiry_date: lot.expiry_date, days_left: left, min_days: minDays };
    }
    return null;
};

/** ล็อตใกล้หมดอายุที่ยังไม่ได้ยืนยัน → 409 LOT_NEAR_EXPIRY (can_confirm = ผู้ใช้มีสิทธิ์อนุมัติในเมนูเอกสารสินค้า) */
const assertNearExpiryConfirmed = async (client, { headerId, nearLots, lotCtx }) => {
    if (!nearLots.length) return;
    if (lotCtx?.confirmNearExpiry && lotCtx?.canConfirm) {
        await client.query(`UPDATE im_transaction SET near_expiry_confirmed_by = $1, near_expiry_confirmed_at = NOW() WHERE id = $2`,
            [lotCtx.userName || null, headerId]);
        return;
    }
    const list = nearLots.map((l) => `${l.item_code} ล็อต ${l.lot_no} เหลือ ${l.days_left} วัน (ขั้นต่ำ ${l.min_days})`).join(', ');
    throw Object.assign(new Error(lotCtx?.canConfirm
        ? `ล็อตใกล้หมดอายุ: ${list} — ยืนยันเพื่อส่งให้ลูกค้า`
        : `ล็อตใกล้หมดอายุ: ${list} — ต้องให้ผู้มีสิทธิ์อนุมัติในเมนูเอกสารสินค้าเป็นผู้ Post`), {
        status: 409, code: 'LOT_NEAR_EXPIRY', lots: nearLots, can_confirm: !!lotCtx?.canConfirm,
    });
};

/** สต็อกคงเหลือทุกคลังของสินค้า ≠ 0 → เปลี่ยนการติดตามล็อต/ซีเรียลไม่ได้ */
const assertTrackingChangeAllowed = async (client, itemId, before, after) => {
    const changed = (!!before.is_lot_tracked !== !!after.is_lot_tracked) || (!!before.is_serial_tracked !== !!after.is_serial_tracked);
    if (!changed) return;
    const q = (await client.query(`SELECT COALESCE(SUM(qty_on_hand), 0) AS q, COUNT(*) FILTER (WHERE qty_on_hand <> 0) AS n
        FROM im_stock_balance WHERE item_id = $1`, [itemId])).rows[0];
    if (Number(q.n) > 0) {
        throw Object.assign(new Error(`เปลี่ยนการติดตามล็อต/ซีเรียลไม่ได้ เพราะสินค้านี้ยังมียอดคงเหลือ (${Number(q.q)} หน่วยหลัก) — ทำได้เมื่อยอดเป็น 0 ทุกคลัง`),
            { status: 409, code: 'TRACKING_LOCKED' });
    }
};

module.exports = {
    LOT_STATUSES, CUSTOMER_OUT_TYPES, RESTRICTED_OUT_TYPES,
    ensureLotSchema, assertLotsOnLines, saveLineLotDates, registerLotReceipt, checkLotIssue, assertNearExpiryConfirmed,
    assertTrackingChangeAllowed,
};
