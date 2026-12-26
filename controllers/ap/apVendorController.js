// controllers/ap/apVendorController.js
const { generateNextCode } = require('./apVendorRunningController');
const { generateNextCodeForGroup } = require('./apVendorGroupController');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
// price_list_id แยกจาก vendor_group_id (นโยบายบัญชี/เครดิต) โดยสิ้นเชิง — คือรหัสตารางราคา (im_price_list) ที่
// ผู้ขายรายนี้ใช้ ผู้ขายแต่ละรายใช้ได้รหัสเดียวเท่านั้น (ดู resolveItemPrice ใน imPriceListController.js) มิเรอร์
// ar_customer price_list_id ทุกประการ
const { ensureImPriceListTable } = require('../im/imPriceListController');
const { normalizeTaxBranch } = require('../../utils/taxBranch');
// เฟส 3 การจ่ายชำระใหม่: เก็บประวัติ/ขออนุมัติการเปลี่ยนบัญชีรับเงิน (utils/apPaymentControl.js)
const PC = require('../../utils/apPaymentControl');
const { loadPaymentPolicy } = require('../../utils/apPaymentPolicy');

// รหัสสาขาตามทะเบียน VAT (5 หลัก, 00000 = สำนักงานใหญ่) — 1 สาขา = 1 รหัสผู้ขาย (มิเรอร์ ar_customer)
const ensureTaxBranchColumn = (db) => db.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS tax_branch_code VARCHAR(5)`).catch(() => {});

const fetchRowById = async (pool, id) => {
  // เพิ่ม column แบบ idempotent
  await pool.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS vendor_type  VARCHAR(20)`).catch(() => {});
  await pool.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS credit_limit NUMERIC(18,4) NOT NULL DEFAULT 0`).catch(() => {});
  await pool.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS payment_method_id INTEGER`).catch(() => {});
  await pool.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS is_code_auto_generated BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
  await ensureImPriceListTable(pool);
  await pool.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS price_list_id INTEGER REFERENCES im_price_list(id)`).catch(() => {});
  await pool.query(`ALTER TABLE ap_vendor DROP COLUMN IF EXISTS price_group_id`).catch(() => {});
  await ensureTaxBranchColumn(pool);
  const [mainResult, addresses, contacts, banks] = await Promise.all([
    pool.query(`
      SELECT
        v.*,
        vg.group_code      AS vendor_group_code,
        vg.group_name_thai AS vendor_group_name,
        cbt.business_type_code,
        cbt.business_type_name_thai,
        ga.account_code    AS ap_account_code,
        ga.account_name_thai AS ap_account_name_thai,
        vg.ap_account_id   AS group_ap_account_id,
        gag.account_code   AS group_ap_account_code,
        gag.account_name_thai AS group_ap_account_name_thai,
        pm.method_code     AS payment_method_code,
        pm.method_name_th  AS payment_method_name_thai,
        pm.method_name_en  AS payment_method_name_eng,
        ipl.price_list_code,
        ipl.price_list_name
      FROM ap_vendor v
      LEFT JOIN ap_vendor_group    vg  ON v.vendor_group_id  = vg.id
      LEFT JOIN cd_business_type cbt ON v.business_type_id = cbt.id
      LEFT JOIN gl_account       ga  ON v.ap_account_id    = ga.id
      LEFT JOIN gl_account       gag ON vg.ap_account_id   = gag.id
      LEFT JOIN cm_payment_method pm ON v.payment_method_id = pm.id
      LEFT JOIN im_price_list   ipl ON v.price_list_id     = ipl.id
      WHERE v.id = $1`, [id]),
    pool.query(`SELECT * FROM ap_vendor_address      WHERE vendor_id=$1 ORDER BY id`, [id]),
    pool.query(`SELECT * FROM ap_vendor_contact      WHERE vendor_id=$1 ORDER BY id`, [id]),
    pool.query(`SELECT * FROM ap_vendor_bank_account WHERE vendor_id=$1 ORDER BY id`, [id]),
  ]);
  if (mainResult.rows.length === 0) return null;
  const row = mainResult.rows[0];
  return {
    ...row,
    credit_limit:  Number(row.credit_limit || 0),
    addresses:     addresses.rows,
    contacts:      contacts.rows,
    bank_accounts: banks.rows,
    // การเปลี่ยนบัญชีรับเงินล่าสุดที่ยังมีผล (รออนุมัติ / อยู่ในช่วงพักโอน)
    bank_change: await PC.ensureControlSchema(pool).then(() => pool.query(
      `SELECT id, status, effective_at, changed_by, changed_at FROM ap_vendor_bank_change
        WHERE vendor_id=$1 AND (status='Pending' OR (status='Approved' AND effective_at > NOW())) ORDER BY id DESC LIMIT 1`, [id]))
      .then((r) => r.rows[0] || null).catch(() => null),
  };
};

// GET /ap_vendor?search=xxx
const fetchRows = async (req, res) => {
  const { search } = req.query;
  try {
    await req.dbPool.query(
      `ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS credit_limit NUMERIC(18,4) NOT NULL DEFAULT 0`
    ).catch(() => {});
    await req.dbPool.query(
      `ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS payment_method_id INTEGER`
    ).catch(() => {});
    await req.dbPool.query(
      `ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS is_code_auto_generated BOOLEAN NOT NULL DEFAULT false`
    ).catch(() => {});
    await ensureImPriceListTable(req.dbPool);
    await req.dbPool.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS price_list_id INTEGER REFERENCES im_price_list(id)`).catch(() => {});
    await req.dbPool.query(`ALTER TABLE ap_vendor DROP COLUMN IF EXISTS price_group_id`).catch(() => {});
    await ensureTaxBranchColumn(req.dbPool);
    let query = `
      SELECT
        v.id, v.vendor_code, v.old_vendor_code, v.vendor_name_th, v.vendor_name_en,
        v.tax_id, v.tax_branch_code, v.credit_term_months, v.credit_term_days, v.credit_limit,
        v.currency_code, v.is_active, v.vendor_type, v.is_code_auto_generated,
        v.vendor_group_id,   vg.group_code AS vendor_group_code, vg.group_name_thai AS vendor_group_name,
        v.price_list_id,     ipl.price_list_code, ipl.price_list_name,
        v.business_type_id,  cbt.business_type_code, cbt.business_type_name_thai,
        v.ap_account_id,     ga.account_code  AS ap_account_code,
                             ga.account_name_thai AS ap_account_name_thai,
        vg.ap_account_id AS group_ap_account_id, gag.account_code AS group_ap_account_code,
                             gag.account_name_thai AS group_ap_account_name_thai,
        v.payment_method_id, pm.method_code   AS payment_method_code,
                             pm.method_name_th AS payment_method_name_thai,
                             pm.method_name_en AS payment_method_name_eng
      FROM ap_vendor v
      LEFT JOIN ap_vendor_group    vg  ON v.vendor_group_id  = vg.id
      LEFT JOIN im_price_list     ipl  ON v.price_list_id    = ipl.id
      LEFT JOIN cd_business_type cbt ON v.business_type_id = cbt.id
      LEFT JOIN gl_account       ga  ON v.ap_account_id    = ga.id
      LEFT JOIN gl_account       gag ON vg.ap_account_id   = gag.id
      LEFT JOIN cm_payment_method pm ON v.payment_method_id = pm.id
      WHERE 1=1`;
    const params = [];
    if (search) {
      params.push(`%${search.toUpperCase()}%`);
      query += ` AND (UPPER(v.vendor_code) LIKE $1 OR UPPER(COALESCE(v.old_vendor_code,'')) LIKE $1
                      OR UPPER(v.vendor_name_th) LIKE $1 OR UPPER(COALESCE(v.vendor_name_en,'')) LIKE $1
                      OR UPPER(COALESCE(v.tax_id,'')) LIKE $1)`;
    }
    query += ` ORDER BY v.vendor_code ASC`;
    const result = await req.dbPool.query(query, params);
    res.status(200).json(result.rows.map(r => ({
      ...r,
      credit_limit: Number(r.credit_limit || 0),
    })));
  } catch (error) {
    console.error('Error fetching ap vendors:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// GET /ap_vendor/active
const fetchActiveRows = async (req, res) => {
  try {
    const result = await req.dbPool.query(
      `SELECT id, vendor_code, vendor_name_th, vendor_name_en, tax_id,
              currency_code, credit_term_months, credit_term_days, ap_account_id
       FROM ap_vendor WHERE is_active=TRUE ORDER BY vendor_code ASC`
    );
    res.status(200).json(result.rows);
  } catch (error) {
    console.error('Error fetching active ap vendors:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// GET /ap_vendor/:id
const fetchRow = async (req, res) => {
  const { id } = req.params;
  try {
    const data = await fetchRowById(req.dbPool, id);
    if (!data) return res.status(404).json({ message: 'Not found.' });
    res.status(200).json(data);
  } catch (error) {
    console.error('Error fetching ap vendor:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

const insertRelated = async (client, vid, addresses, contacts, bank_accounts) => {
  for (const addr of (addresses || [])) {
    await client.query(
      `INSERT INTO ap_vendor_address
         (vendor_id, address_type, address_no, address_building_village, address_alley,
          address_road, address_sub_district, address_district, address_province,
          address_country, address_zip_code, is_default)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [vid, addr.address_type || 'billing',
       addr.address_no || null, addr.address_building_village || null,
       addr.address_alley || null, addr.address_road || null,
       addr.address_sub_district || null, addr.address_district || null,
       addr.address_province || null, addr.address_country || 'Thailand',
       addr.address_zip_code || null, addr.is_default || false]
    );
  }
  for (const c of (contacts || [])) {
    await client.query(
      `INSERT INTO ap_vendor_contact
         (vendor_id, contact_name, position, phone, mobile, email, is_default)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [vid, c.contact_name, c.position || null, c.phone || null,
       c.mobile || null, c.email || null, c.is_default || false]
    );
  }
  for (const b of (bank_accounts || [])) {
    await client.query(
      `INSERT INTO ap_vendor_bank_account
         (vendor_id, bank_name, branch_name, account_number, account_name, account_type, is_default)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [vid, b.bank_name || null, b.branch_name || null, b.account_number || null,
       b.account_name || null, b.account_type || 'current', b.is_default || false]
    );
  }
};

// POST /ap_vendor
const addRow = async (req, res) => {
  const {
    vendor_code, old_vendor_code, vendor_name_th, vendor_name_en, tax_id, tax_branch_code,
    vendor_group_id, price_list_id,
    business_type_id,
    vendor_type,
    credit_term_months, credit_term_days, credit_limit,
    currency_code, is_active, remark,
    ap_account_id,
    payment_method_id,
    addresses, contacts, bank_accounts,
  } = req.body;
  const userName = req.headers.username;
  const branch = normalizeTaxBranch(tax_branch_code);
  if (branch.error) return res.status(400).json({ message: branch.error });
  await ensureTaxBranchColumn(req.dbPool);
  const client = await req.dbPool.connect();
  try {
    await client.query('BEGIN');
    // idempotent migration
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS credit_limit NUMERIC(18,4) NOT NULL DEFAULT 0`).catch(() => {});
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS payment_method_id INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS is_code_auto_generated BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    await ensureImPriceListTable(client);
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS price_list_id INTEGER REFERENCES im_price_list(id)`).catch(() => {});
    await client.query(`ALTER TABLE ap_vendor DROP COLUMN IF EXISTS price_group_id`).catch(() => {});
    const codeWasProvided = !!(vendor_code && vendor_code.trim() !== '');
    let finalCode = codeWasProvided ? vendor_code.trim().toUpperCase() : null;
    if (!finalCode) {
      // กลุ่มที่ออกรหัสเองใช้รูปแบบของกลุ่มก่อน (แบบเดียวกับ AR และการนำเข้าผู้ขาย, 2026-11-28)
      if (req.body.vendor_group_id) finalCode = await generateNextCodeForGroup(client, req.body.vendor_group_id);
      if (!finalCode) finalCode = await generateNextCode(client);
    }
    if (!finalCode) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'กรุณาระบุรหัสเจ้าหนี้ หรือเปิดใช้งานรหัสอัตโนมัติในการตั้งค่า' });
    }
    const isCodeAutoGenerated = !codeWasProvided;
    const result = await client.query(
      `INSERT INTO ap_vendor
         (vendor_code, old_vendor_code, vendor_name_th, vendor_name_en, tax_id,
          vendor_group_id, price_list_id,
          business_type_id,
          vendor_type,
          credit_term_months, credit_term_days, credit_limit,
          currency_code, is_active, remark,
          ap_account_id,
          payment_method_id,
          is_code_auto_generated,
          created_by, updated_by, tax_branch_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$19,$20)
       RETURNING id`,
      [
        finalCode, old_vendor_code || null,
        vendor_name_th, vendor_name_en || null,
        tax_id || null,
        vendor_group_id || null, price_list_id || null,
        business_type_id || null,
        vendor_type || null,
        credit_term_months ?? 0, credit_term_days ?? 30, credit_limit ?? 0,
        currency_code || await getBaseCurrencyCode(client),
        is_active !== undefined ? is_active : true,
        remark || null,
        ap_account_id ?? null,
        payment_method_id ?? null,
        isCodeAutoGenerated,
        userName, branch.value,
      ]
    );
    const vid = result.rows[0].id;
    await insertRelated(client, vid, addresses, contacts, bank_accounts);
    await client.query('COMMIT');
    const full = await fetchRowById(req.dbPool, vid);
    res.status(201).json(full);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error adding ap vendor:', error);
    if (error.code === '23505') return res.status(409).json({ message: 'รหัสเจ้าหนี้นี้มีอยู่แล้ว' });
    res.status(500).json({ message: 'Internal server error' });
  } finally {
    client.release();
  }
};

// PUT /ap_vendor/:id
const updateRow = async (req, res) => {
  const { id } = req.params;
  const {
    vendor_code, old_vendor_code, vendor_name_th, vendor_name_en, tax_id, tax_branch_code,
    vendor_group_id, price_list_id,
    business_type_id,
    vendor_type,
    credit_term_months, credit_term_days, credit_limit,
    currency_code, is_active, remark,
    ap_account_id,
    payment_method_id,
    addresses, contacts, bank_accounts,
  } = req.body;
  const userName = req.headers.username;
  const branch = normalizeTaxBranch(tax_branch_code);
  if (branch.error) return res.status(400).json({ message: branch.error });
  await ensureTaxBranchColumn(req.dbPool);
  const client = await req.dbPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS payment_method_id INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS is_code_auto_generated BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    await ensureImPriceListTable(client);
    await client.query(`ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS price_list_id INTEGER REFERENCES im_price_list(id)`).catch(() => {});
    await client.query(`ALTER TABLE ap_vendor DROP COLUMN IF EXISTS price_group_id`).catch(() => {});

    const currentResult = await client.query(
      `SELECT vendor_group_id, is_code_auto_generated FROM ap_vendor WHERE id = $1`, [id]
    );
    if (currentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Not found.' });
    }
    const current = currentResult.rows[0];
    const newGroupId = vendor_group_id || null;
    const currentGroupId = current.vendor_group_id || null;
    if (current.is_code_auto_generated) {
      if (newGroupId !== currentGroupId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'ไม่สามารถเปลี่ยนกลุ่มผู้ขายได้ เนื่องจากรหัสเจ้าหนี้นี้ถูกออกโดยอัตโนมัติตอนสร้างข้อมูล' });
      }
    } else if (newGroupId !== null && newGroupId !== currentGroupId) {
      const groupResult = await client.query(`SELECT is_auto_number FROM ap_vendor_group WHERE id = $1`, [newGroupId]);
      if (groupResult.rows.length > 0 && groupResult.rows[0].is_auto_number) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'ไม่สามารถเปลี่ยนไปยังกลุ่มที่ตั้งค่ารหัสอัตโนมัติได้ เนื่องจากรหัสเจ้าหนี้นี้ป้อนเอง' });
      }
    }

    const result = await client.query(
      `UPDATE ap_vendor SET
         vendor_code         = $1,  old_vendor_code     = $2,
         vendor_name_th      = $3,  vendor_name_en      = $4,
         tax_id              = $5,
         vendor_group_id     = $6,  price_list_id       = $7,
         business_type_id    = $8,
         vendor_type         = $9,
         credit_term_months  = $10, credit_term_days    = $11,
         credit_limit        = $12,
         currency_code       = $13, is_active           = $14,
         remark              = $15,
         ap_account_id       = $16,
         payment_method_id   = $17,
         updated_by          = $18, updated_at          = NOW(),
         tax_branch_code     = $20
       WHERE id = $19
       RETURNING id`,
      [
        vendor_code.toUpperCase(), old_vendor_code || null,
        vendor_name_th, vendor_name_en || null,
        tax_id || null,
        vendor_group_id || null, price_list_id || null,
        business_type_id || null,
        vendor_type || null,
        credit_term_months ?? 0, credit_term_days ?? 30,
        credit_limit ?? 0,
        currency_code || await getBaseCurrencyCode(client), is_active,
        remark || null,
        ap_account_id ?? null,
        payment_method_id ?? null,
        userName, id, branch.value,
      ]
    );
    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Not found.' });
    }
    await client.query(`DELETE FROM ap_vendor_address      WHERE vendor_id=$1`, [id]);
    await client.query(`DELETE FROM ap_vendor_contact      WHERE vendor_id=$1`, [id]);
    const oldBanks = (await client.query(`SELECT * FROM ap_vendor_bank_account WHERE vendor_id=$1 ORDER BY id`, [id])).rows;
    await client.query(`DELETE FROM ap_vendor_bank_account WHERE vendor_id=$1`, [id]);
    await insertRelated(client, id, addresses, contacts, bank_accounts);
    const bankChange = await PC.recordBankChange(client, Number(id), oldBanks, bank_accounts || [], {
      userName, userId: Number(req.headers['userid']) || null, policy: await loadPaymentPolicy(client),
    });
    await client.query('COMMIT');
    const full = await fetchRowById(req.dbPool, id);
    if (bankChange?.status === 'Pending') {
      full.message = 'บันทึกแล้ว — บัญชีรับเงินที่เปลี่ยนต้องรออนุมัติที่เมนู "ศูนย์ปล่อยจ่าย" ระหว่างนี้โอนเงินให้ผู้ขายรายนี้ไม่ได้';
    }
    res.status(200).json(full);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error updating ap vendor:', error);
    if (error.code === '23505') return res.status(409).json({ message: 'รหัสเจ้าหนี้นี้มีอยู่แล้ว' });
    res.status(500).json({ message: 'Internal server error' });
  } finally {
    client.release();
  }
};

// DELETE /ap_vendor/:id
const deleteRow = async (req, res) => {
  const { id } = req.params;
  const client = await req.dbPool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(`DELETE FROM ap_vendor WHERE id=$1 RETURNING id`, [id]);
    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Not found.' });
    }
    await client.query('COMMIT');
    res.status(204).send();
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error deleting ap vendor:', err);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
};

module.exports = { fetchRows, fetchActiveRows, fetchRow, addRow, updateRow, deleteRow, insertRelated };
