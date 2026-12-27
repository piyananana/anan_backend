// utils/vtSchema.js — โครงข้อมูลภาษีมูลค่าเพิ่มที่รายงาน VT ใช้ (user 2026-12-04, project_vt_redesign)
//
//   - vt_transaction.vat_code: รหัสอัตราภาษีของบรรทัด (cd_vat_rate.vat_code) — แยกยอดขายอัตรา 0% / ยกเว้นภาษี
//   - cd_vat_rate.is_exempt: อัตรานี้คือ "ยกเว้นภาษี" (อัตรา 0 ที่ไม่ใช่ 0%) — ตั้งค่าเริ่มต้นจากรหัสที่มีคำว่า EXEMPT
//   - cd_branch.tax_branch_no (เลขที่สาขาตาม ภ.พ.20, 5 หลัก, 00000 = สำนักงานใหญ่) + vat_branch_id (ภาษีไปรวมที่สาขา)
//   - ย้อนสร้างยอดขายอัตรา 0% / ยกเว้นภาษีของเอกสาร AR / CM ที่โพสต์ไปแล้ว (ครั้งเดียว, vt_migration)
//     เดิมตอนบันทึกเก็บเฉพาะบรรทัดที่มีเงินภาษี (ข้อ 1 ของ mock)
//
//   zeroRateCodes(client): Set ของรหัสอัตราภาษี 0 (ใช้ตอนบันทึก AR / CM)
'use strict';


// ยอดขายอัตรา 0 ของเอกสาร AR ที่โพสต์แล้ว — ยกเลิกเดือนเดียวกัน = is_voided, ข้ามเดือน = ลงรายการกลับในเดือนที่ยกเลิก
const AR_ZERO_SQL = `
    FROM ar_transaction t
    JOIN ar_transaction_detail d ON d.header_id = t.id
    JOIN sa_module_document s ON s.id = t.doc_id
    JOIN cd_vat_rate r ON r.vat_code = d.vat_type AND r.rate = 0
    LEFT JOIN ar_customer c ON c.id = t.customer_id
   WHERE t.status IN ('Posted', 'Void') AND COALESCE(s.sys_doc_type, '') <> '70'
     AND COALESCE(d.is_deferred_vat, false) = false AND COALESCE(d.subtotal_lc, 0) <> 0`;
const AR_SIGN = `(CASE WHEN s.sys_doc_type IN ('50', '55', '65') THEN -1 ELSE 1 END)`; // ลดหนี้ / คืนเงินมัดจำ = ลดยอดขาย
const AR_COLS = `'AR', 'OUTPUT_VAT', t.doc_id, t.id, d.id, t.doc_no`;
const AR_REST = `0, d.subtotal_lc * ${AR_SIGN} * SG, 0, d.subtotal_fc * ${AR_SIGN} * SG, 0, t.currency_id, COALESCE(t.exchange_rate, 1),
        t.customer_id, COALESCE(t.customer_name_th, ''), COALESCE(NULLIF(t.bill_to_tax_id, ''), c.tax_id),
        COALESCE(to_jsonb(c)->>'tax_branch_code', '00000'), 'system', d.vat_type`;

const CM_ZERO_SQL = `
    FROM cm_transaction t
    JOIN cm_transaction_detail d ON d.header_id = t.id
    JOIN sa_module_document s ON s.id = t.doc_id AND s.sys_doc_type = '10'
    JOIN cd_vat_rate r ON r.vat_code = d.vat_type AND r.rate = 0
   WHERE t.status IN ('Posted', 'Void') AND COALESCE(d.amount_lc, 0) <> 0`;
const CM_COLS = `'CM', 'OUTPUT_VAT', t.doc_id, t.id, d.id, t.doc_no`;
const CM_REST = `0, d.amount_lc * SG, 0, d.amount_fc * SG, 0, t.currency_id, COALESCE(t.exchange_rate, 1),
        CASE WHEN t.party_source = 'AR' THEN t.party_id END, COALESCE(t.counterparty_name, ''), t.party_tax_id,
        COALESCE(t.party_branch_code, '00000'), 'system', d.vat_type`;

const INS = `INSERT INTO vt_transaction
    (module_code, vat_type, doc_id, source_header_id, source_detail_id, doc_no, doc_date, vat_rate,
     base_amount_lc, vat_amount_lc, base_amount_fc, vat_amount_fc, currency_id, exchange_rate,
     customer_id, entity_name, entity_tax_id, entity_branch_code, created_by, vat_code, is_voided)`;

const backfillZeroVat = async (client, mod) => {
    const [zero, cols, rest] = mod === 'AR' ? [AR_ZERO_SQL, AR_COLS, AR_REST] : [CM_ZERO_SQL, CM_COLS, CM_REST];
    const notYet = `AND NOT EXISTS (SELECT 1 FROM vt_transaction v WHERE v.module_code = '${mod}' AND v.source_detail_id = d.id)`;
    const sameMonth = `to_char(t.voided_at, 'YYYY-MM') = to_char(t.doc_date, 'YYYY-MM')`;
    // ยกเลิกข้ามเดือน: รายการกลับก่อน (ใช้ NOT EXISTS ของรายการเดิมเป็นเงื่อนไขเดียวกัน)
    const rev = await client.query(`${INS}
        SELECT ${cols}, t.voided_at::date, ${rest.replace(/SG/g, '-1')}, false
        ${zero} AND t.status = 'Void' AND t.voided_at IS NOT NULL AND NOT (${sameMonth}) ${notYet}`);
    const org = await client.query(`${INS}
        SELECT ${cols}, t.doc_date, ${rest.replace(/SG/g, '1')}, (t.status = 'Void' AND t.voided_at IS NOT NULL AND ${sameMonth})
        ${zero} AND NOT EXISTS (SELECT 1 FROM vt_transaction v WHERE v.module_code = '${mod}' AND v.source_detail_id = d.id AND v.doc_date = t.doc_date)`);
    return (rev.rowCount || 0) + (org.rowCount || 0);
};

const tableExists = async (client, t) => (await client.query(`SELECT to_regclass($1) AS r`, [t])).rows[0].r != null;

const MIGRATION_KEY = 'zero_vat_backfill_2026_12';
// vt_transaction จากเอกสาร AR/AP ที่ IM สร้าง (DLN/GRN ตั้งหนี้, ขายเงินสด, ฝากขาย) เคยบันทึก vat_type เป็นรหัสอัตราภาษี
// (เช่น VAT7) แทน OUTPUT_VAT / INPUT_VAT จึงไม่ขึ้นในรายงานภาษีขาย/ซื้อ — ย้ายรหัสไป vat_code แล้วแก้ vat_type
const IM_TYPE_KEY = 'im_vat_type_fix_2026_12';
// ยอดขายอัตรา 0% / ยกเว้นภาษีของใบแจ้งหนี้ที่ IM สร้าง เคยไม่ถูกบันทึก — ย้อนสร้างอีกรอบ (ข้ามบรรทัดที่มีแล้ว)
const IM_ZERO_KEY = 'im_zero_vat_backfill_2026_12';
const KEYS = [MIGRATION_KEY, IM_TYPE_KEY, IM_ZERO_KEY];
const fixImVatType = (client) => client.query(`
    UPDATE vt_transaction SET vat_code = COALESCE(vat_code, vat_type),
           vat_type = CASE module_code WHEN 'AR' THEN 'OUTPUT_VAT' ELSE 'INPUT_VAT' END
     WHERE module_code IN ('AR', 'AP') AND vat_type NOT IN ('OUTPUT_VAT', 'INPUT_VAT', 'VAT_DEFERRED')`).then((r) => r.rowCount || 0);

/** สร้างคอลัมน์/ตารางที่ต้องใช้ + ย้อนสร้างยอดขายอัตรา 0 ครั้งเดียว (ปลอดภัยเรียกซ้ำ)
 *  ไม่จำผลไว้ใน process — เรียกในรายการที่ถูก ROLLBACK ได้ (ครั้งหน้าทำใหม่) ทางลัด = ตรวจ 1 query */
const ensureVtSchema = async (client) => {
    const ready = (await client.query(`
        SELECT (SELECT COUNT(*) FROM information_schema.columns
                 WHERE (table_name, column_name) IN (('vt_transaction', 'vat_code'), ('cd_vat_rate', 'is_exempt'), ('cd_branch', 'tax_branch_no'), ('cd_branch', 'vat_branch_id'))) AS cols,
               to_regclass('vt_migration') IS NOT NULL AS mig,
               to_regclass('vt_transaction') IS NOT NULL AS vt`)).rows[0];
    if (!ready.vt) return;
    if (Number(ready.cols) === 4 && ready.mig
        && (await client.query(`SELECT 1 FROM vt_migration WHERE key = ANY($1)`, [KEYS])).rows.length === KEYS.length) return;
    await client.query(`ALTER TABLE vt_transaction ADD COLUMN IF NOT EXISTS vat_code VARCHAR(10)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_vt_type_date ON vt_transaction(vat_type, doc_date)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_vt_module_detail ON vt_transaction(module_code, source_detail_id)`);
    if (await tableExists(client, 'cd_vat_rate')) {
        await client.query(`ALTER TABLE cd_vat_rate ADD COLUMN IF NOT EXISTS is_exempt BOOLEAN`);
        // ค่าเริ่มต้น: อัตรา 0 ที่รหัส/ชื่อบอกว่ายกเว้น — ตั้งครั้งเดียว (NULL = ยังไม่เคยตั้ง)
        await client.query(`UPDATE cd_vat_rate SET is_exempt = (rate = 0 AND (UPPER(vat_code) LIKE '%EXEMPT%' OR vat_name_th LIKE '%ยกเว้น%'))
                             WHERE is_exempt IS NULL`);
        await client.query(`ALTER TABLE cd_vat_rate ALTER COLUMN is_exempt SET DEFAULT false`);
    }
    if (await tableExists(client, 'cd_branch')) {
        await client.query(`ALTER TABLE cd_branch ADD COLUMN IF NOT EXISTS tax_branch_no VARCHAR(5)`);
        await client.query(`ALTER TABLE cd_branch ADD COLUMN IF NOT EXISTS vat_branch_id INTEGER`);
    }
    await client.query(`CREATE TABLE IF NOT EXISTS vt_migration (key VARCHAR(50) PRIMARY KEY, done_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), info TEXT)`);
    const k = MIGRATION_KEY;
    const has = (await client.query(`SELECT 1 FROM vt_migration WHERE key = $1`, [k])).rows.length > 0;
    if (!has) {
        let n = 0;
        if (await tableExists(client, 'ar_transaction_detail') && await tableExists(client, 'cd_vat_rate')) n += await backfillZeroVat(client, 'AR');
        if (await tableExists(client, 'cm_transaction_detail') && await tableExists(client, 'cd_vat_rate')) {
            const hasType = (await client.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'cm_transaction_detail' AND column_name = 'vat_type'`)).rows.length > 0;
            if (hasType) n += await backfillZeroVat(client, 'CM');
        }
        await client.query(`INSERT INTO vt_migration (key, info) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [k, `rows ${n}`]);
    }
    if (!(await client.query(`SELECT 1 FROM vt_migration WHERE key = $1`, [IM_TYPE_KEY])).rows.length) {
        const n = await fixImVatType(client);
        await client.query(`INSERT INTO vt_migration (key, info) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [IM_TYPE_KEY, `rows ${n}`]);
    }
    if (!(await client.query(`SELECT 1 FROM vt_migration WHERE key = $1`, [IM_ZERO_KEY])).rows.length) {
        const ok = await tableExists(client, 'ar_transaction_detail') && await tableExists(client, 'cd_vat_rate');
        const n = ok ? await backfillZeroVat(client, 'AR') : 0;
        await client.query(`INSERT INTO vt_migration (key, info) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [IM_ZERO_KEY, `rows ${n}`]);
    }
};

/** รหัสอัตราภาษีที่อัตรา = 0 (0% และยกเว้น) */
const zeroRateCodes = async (client) =>
    new Set((await client.query(`SELECT vat_code FROM cd_vat_rate WHERE rate = 0`).catch(() => ({ rows: [] }))).rows.map((r) => r.vat_code));

module.exports = { ensureVtSchema, zeroRateCodes, backfillZeroVat };
