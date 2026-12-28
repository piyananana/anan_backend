// utils/partyLink.js
// ลูกค้าที่เป็นผู้ขายด้วย: ar_customer.vendor_id → ap_vendor (ใช้หักกลบลบหนี้ AR/AP, user 2026-12-16)
// ผู้ขาย 1 รายผูกกับลูกค้าได้หลายรหัส (ลูกค้า 1 สาขา = 1 รหัส เช่น P20006/P20007/P20008 → CO-021)

const ensureCustomerVendorLink = (db) =>
    db.query(`ALTER TABLE ar_customer ADD COLUMN IF NOT EXISTS vendor_id INTEGER REFERENCES ap_vendor(id) ON DELETE SET NULL`)
      .catch(() => {});

// เลขผู้เสียภาษีเทียบแบบตัวเลขล้วน 13 หลัก — ข้อมูลลูกค้าที่ย้ายจากระบบเก่าบางรายเลข 0 นำหน้าหาย (12 หลัก)
const taxKeySql = (col) => `NULLIF(lpad(regexp_replace(COALESCE(${col}, ''), '\\D', '', 'g'), 13, '0'), '0000000000000')`;
// ชื่อเทียบแบบตัดช่องว่างทั้งหมด ไม่สนตัวพิมพ์
const nameKeySql = (col) => `NULLIF(lower(regexp_replace(COALESCE(${col}, ''), '\\s', '', 'g')), '')`;

// ผู้ขายที่น่าจะเป็นรายเดียวกับลูกค้า (เลขผู้เสียภาษีหรือชื่อไทยตรงกัน) — match_by: 'TAX' | 'NAME' | 'TAX_NAME'
const suggestVendors = async (db, { taxId, nameTh }) => {
    const r = await db.query(`
        WITH k AS (SELECT ${taxKeySql('$1::text')} AS tk, ${nameKeySql('$2::text')} AS nk)
        SELECT v.id, v.vendor_code, v.vendor_name_th, v.vendor_name_en, v.tax_id, v.tax_branch_code,
               CASE WHEN ${taxKeySql('v.tax_id')} = k.tk AND ${nameKeySql('v.vendor_name_th')} = k.nk THEN 'TAX_NAME'
                    WHEN ${taxKeySql('v.tax_id')} = k.tk THEN 'TAX' ELSE 'NAME' END AS match_by
          FROM ap_vendor v, k
         WHERE COALESCE(v.is_active, TRUE)
           AND ((k.tk IS NOT NULL AND ${taxKeySql('v.tax_id')} = k.tk)
             OR (k.nk IS NOT NULL AND ${nameKeySql('v.vendor_name_th')} = k.nk))
         ORDER BY CASE WHEN ${taxKeySql('v.tax_id')} = k.tk THEN 0 ELSE 1 END, v.vendor_code
         LIMIT 20`, [taxId || '', nameTh || '']);
    return r.rows;
};

// ลูกค้าที่ยังไม่ผูกผู้ขาย แต่มีผู้ขายที่น่าจะเป็นรายเดียวกัน (ใช้หน้าจับคู่ทีละหลายราย)
// คำนวณคีย์ครั้งเดียวต่อแถว แล้วจับคู่ด้วย equi-join 2 ทาง (hash join) รวมด้วย UNION
// เดิม JOIN ... ON นิพจน์ regex OR นิพจน์ regex → เทียบทุกคู่ลูกค้า×ผู้ขาย ~6 วินาที (L1 2026-12-28) → ~20 ms ผลเหมือนเดิม
const unlinkedPairSuggestions = async (db) => {
    const r = await db.query(`
        WITH c AS (SELECT id, customer_code, customer_name_th, tax_id, ${taxKeySql('tax_id')} AS tk, ${nameKeySql('customer_name_th')} AS nk
                     FROM ar_customer WHERE vendor_id IS NULL AND COALESCE(is_active, TRUE)),
             v AS (SELECT id, vendor_code, vendor_name_th, tax_id, ${taxKeySql('tax_id')} AS tk, ${nameKeySql('vendor_name_th')} AS nk
                     FROM ap_vendor WHERE COALESCE(is_active, TRUE)),
             m AS (SELECT c.id AS cid, v.id AS vid FROM c JOIN v ON v.tk = c.tk
                   UNION SELECT c.id, v.id FROM c JOIN v ON v.nk = c.nk)
        SELECT c.id AS customer_id, c.customer_code, c.customer_name_th, c.tax_id AS customer_tax_id,
               v.id AS vendor_id, v.vendor_code, v.vendor_name_th, v.tax_id AS vendor_tax_id,
               CASE WHEN v.tk = c.tk AND v.nk = c.nk THEN 'TAX_NAME' WHEN v.tk = c.tk THEN 'TAX' ELSE 'NAME' END AS match_by
          FROM m JOIN c ON c.id = m.cid JOIN v ON v.id = m.vid
         ORDER BY c.customer_code, v.vendor_code`);
    return r.rows;
};

module.exports = { ensureCustomerVendorLink, suggestVendors, unlinkedPairSuggestions, taxKeySql, nameKeySql };
