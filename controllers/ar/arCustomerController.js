// controllers/ar/arCustomerController.js
const { generateNextCode } = require('./arCustomerRunningController');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { generateNextCodeForGroup } = require('./arCustomerGroupController');
// price_list_id แยกจาก customer_group_id (นโยบายบัญชี/เครดิต) โดยสิ้นเชิง — คือรหัสตารางราคา (im_price_list) ที่
// ลูกค้ารายนี้ใช้ ลูกค้าแต่ละรายใช้ได้รหัสเดียวเท่านั้น (ดู resolveItemPrice ใน imPriceListController.js) — ไม่ใช่
// price_group_id (im_price_group เป็นแค่หมวดหมู่ของตารางราคา ไม่ใช่สิ่งที่ลูกค้าผูกตรง)
const { ensureImPriceListTable } = require('../im/imPriceListController');
const { normalizeTaxBranch } = require('../../utils/taxBranch');
const { ensureSalespersonTable, normalizeSalespersons, replaceSalespersons, loadSalespersons } = require('../../utils/docSalesperson');
const { ensureCustomerVendorLink, suggestVendors } = require('../../utils/partyLink');

// ผู้ขายที่ผูกกับลูกค้า (หักกลบลบหนี้) — แก้เฉพาะเมื่อ body ส่ง vendor_id มา (import ลูกค้าไม่ส่ง → คงค่าเดิม)
const saveVendorLink = async (client, customerId, body) => {
  if (!Object.prototype.hasOwnProperty.call(body, 'vendor_id')) return;
  await client.query(`UPDATE ar_customer SET vendor_id = $1 WHERE id = $2`, [body.vendor_id || null, customerId]);
};

// พนักงานขายหลายคนต่อลูกค้า + สัดส่วน % / จำนวนเงิน (กรอกที่นี่ที่เดียว — เอกสารขายเก็บแค่รายชื่อ) — ar_customer.salesperson_id = คนหลัก (sync ให้หน้าจอ/รายงานเดิม)
const ensureCustomerSalesperson = (db) =>
  ensureSalespersonTable(db, 'ar_customer_salesperson', 'ar_customer', 'customer_id');

// body.salespersons (ใหม่) หรือ salesperson_id เดี่ยว (client เก่า / import)
const salespersonRowsOf = (body) => Array.isArray(body.salespersons)
  ? normalizeSalespersons(body.salespersons, true)
  : normalizeSalespersons(body.salesperson_id ? [{ salesperson_id: body.salesperson_id, is_primary: true }] : [], true);

// รหัสสาขาตามทะเบียน VAT (5 หลัก, 00000 = สำนักงานใหญ่) — 1 สาขา = 1 รหัสลูกค้า
const ensureTaxBranchColumn = (db) =>
  db.query(`ALTER TABLE ar_customer ADD COLUMN IF NOT EXISTS tax_branch_code VARCHAR(5)`).catch(() => {});

const fetchRowById = async (pool, id) => {
  await ensureImPriceListTable(pool);
  await pool.query(`ALTER TABLE ar_customer ADD COLUMN IF NOT EXISTS price_list_id INTEGER REFERENCES im_price_list(id)`).catch(() => {});
  // price_group_id รุ่นก่อนหน้า (ผูกกับ im_price_group ตรงๆ) ไม่มีข้อมูลจริงเลยตอนที่แก้ (เช็คแล้ว) แทนที่ด้วย
  // price_list_id ข้างบนนี้ทั้งหมด — ลบคอลัมน์เก่าทิ้งได้ปลอดภัย
  await pool.query(`ALTER TABLE ar_customer DROP COLUMN IF EXISTS price_group_id`).catch(() => {});
  await ensureTaxBranchColumn(pool);
  await ensureCustomerSalesperson(pool);
  await ensureCustomerVendorLink(pool);
  const [mainResult, addresses, contacts, banks, billingConds, paymentConds, salespersons] =
    await Promise.all([
      pool.query(`
        SELECT
          c.*,
          cbt.business_type_code,
          cbt.business_type_name_thai,
          acg.group_code        AS customer_group_code,
          acg.group_name_thai   AS customer_group_name,
          t.territory_code      AS sales_territory_code,
          t.territory_name_thai AS sales_territory_name_thai,
          sp.salesperson_code,
          sp.salesperson_name_thai,
          sp.salesperson_name_eng,
          bc.collector_code      AS billing_collector_code,
          bc.collector_name_thai AS billing_collector_name_thai,
          cc.collector_code      AS collection_collector_code,
          cc.collector_name_thai AS collection_collector_name_thai,
          ga.account_code        AS ar_account_code,
          ga.account_name_thai   AS ar_account_name_thai,
          acg.gl_account_id AS group_ar_account_id,
          gacg.account_code AS group_ar_account_code,
          gacg.account_name_thai AS group_ar_account_name_thai,
          ipl.price_list_code,
          ipl.price_list_name,
          lv.vendor_code    AS linked_vendor_code,
          lv.vendor_name_th AS linked_vendor_name_th,
          lv.vendor_name_en AS linked_vendor_name_en
        FROM ar_customer c
        LEFT JOIN cd_business_type    cbt ON c.business_type_id       = cbt.id
        LEFT JOIN ar_customer_group   acg ON c.customer_group_id      = acg.id
        LEFT JOIN cd_sales_territory  t   ON c.sales_territory_id     = t.id
        LEFT JOIN cd_salesperson      sp  ON c.salesperson_id          = sp.id
        LEFT JOIN ar_collector        bc  ON c.billing_collector_id    = bc.id
        LEFT JOIN ar_collector        cc  ON c.collection_collector_id = cc.id
        LEFT JOIN gl_account          ga  ON c.ar_account_id           = ga.id
        LEFT JOIN gl_account           gacg ON gacg.id = acg.gl_account_id
        LEFT JOIN im_price_list       ipl ON c.price_list_id          = ipl.id
        LEFT JOIN ap_vendor           lv  ON c.vendor_id               = lv.id
        WHERE c.id = $1`, [id]),
      pool.query(`SELECT * FROM ar_customer_address      WHERE customer_id=$1 ORDER BY id`, [id]),
      pool.query(`SELECT * FROM ar_customer_contact      WHERE customer_id=$1 ORDER BY id`, [id]),
      pool.query(`SELECT * FROM ar_customer_bank_account WHERE customer_id=$1 ORDER BY id`, [id]),
      pool.query(`SELECT * FROM ar_customer_billing_condition  WHERE customer_id=$1 ORDER BY sort_order, id`, [id]),
      pool.query(`SELECT * FROM ar_customer_payment_condition  WHERE customer_id=$1 ORDER BY sort_order, id`, [id]),
      loadSalespersons(pool, 'ar_customer_salesperson', 'customer_id', id),
    ]);
  if (mainResult.rows.length === 0) return null;
  return {
    ...mainResult.rows[0],
    addresses:          addresses.rows,
    contacts:           contacts.rows,
    bank_accounts:      banks.rows,
    billing_conditions: billingConds.rows,
    payment_conditions: paymentConds.rows,
    // ยังไม่ได้รัน sql/ar_customer_salesperson.sql → แสดงพนักงานขายเดิม (คนเดียว) เป็นคนหลัก กันบันทึกทับจนหาย
    salespersons: salespersons.length || !mainResult.rows[0].salesperson_id ? salespersons : [{
      salesperson_id: mainResult.rows[0].salesperson_id, line_no: 1, is_primary: true,
      share_percent: null, share_amount: null,
      salesperson_code: mainResult.rows[0].salesperson_code,
      salesperson_name_thai: mainResult.rows[0].salesperson_name_thai,
      salesperson_name_eng: mainResult.rows[0].salesperson_name_eng,
    }],
  };
};

// GET /ar_customer?search=xxx
const fetchRows = async (req, res) => {
  const { search } = req.query;
  try {
    await req.dbPool.query(
      `ALTER TABLE ar_customer ADD COLUMN IF NOT EXISTS is_code_auto_generated BOOLEAN NOT NULL DEFAULT false`
    ).catch(() => {});
    await ensureImPriceListTable(req.dbPool);
    await req.dbPool.query(`ALTER TABLE ar_customer ADD COLUMN IF NOT EXISTS price_list_id INTEGER REFERENCES im_price_list(id)`).catch(() => {});
    await req.dbPool.query(`ALTER TABLE ar_customer DROP COLUMN IF EXISTS price_group_id`).catch(() => {});
    await ensureTaxBranchColumn(req.dbPool);
    await ensureCustomerVendorLink(req.dbPool);
    let query = `
      SELECT
        c.id, c.customer_code, c.old_customer_code, c.customer_name_th, c.customer_name_en,
        c.tax_id, c.tax_branch_code, c.credit_term_months, c.credit_term_days, c.credit_limit, c.discount_percent,
        c.currency_code, c.is_active, c.requires_billing, c.is_code_auto_generated,
        c.business_type_id,  cbt.business_type_code, cbt.business_type_name_thai,
        c.customer_group_id, acg.group_code AS customer_group_code,
                             acg.group_name_thai AS customer_group_name,
        c.price_list_id,     ipl.price_list_code, ipl.price_list_name,
        c.sales_territory_id, t.territory_code      AS sales_territory_code,
                              t.territory_name_thai AS sales_territory_name_thai,
        c.salesperson_id,     sp.salesperson_code,
                              sp.salesperson_name_thai,
        c.billing_collector_id,    bc.collector_code     AS billing_collector_code,
                                   bc.collector_name_thai AS billing_collector_name_thai,
        c.collection_collector_id, cc.collector_code     AS collection_collector_code,
                                   cc.collector_name_thai AS collection_collector_name_thai,
        c.ar_account_id,           ga.account_code        AS ar_account_code,
                                   ga.account_name_thai   AS ar_account_name_thai,
        acg.gl_account_id AS group_ar_account_id,
        gacg.account_code AS group_ar_account_code,
        gacg.account_name_thai AS group_ar_account_name_thai,
        c.vendor_id, lv.vendor_code AS linked_vendor_code,
        lv.vendor_name_th AS linked_vendor_name_th, lv.vendor_name_en AS linked_vendor_name_en
      FROM ar_customer c
      LEFT JOIN cd_business_type   cbt ON c.business_type_id      = cbt.id
      LEFT JOIN ar_customer_group  acg ON c.customer_group_id     = acg.id
      LEFT JOIN im_price_list      ipl ON c.price_list_id         = ipl.id
      LEFT JOIN cd_sales_territory t   ON c.sales_territory_id    = t.id
      LEFT JOIN cd_salesperson     sp  ON c.salesperson_id         = sp.id
      LEFT JOIN ar_collector        bc ON c.billing_collector_id   = bc.id
      LEFT JOIN ar_collector        cc ON c.collection_collector_id = cc.id
      LEFT JOIN gl_account          ga ON c.ar_account_id          = ga.id
      LEFT JOIN gl_account          gacg ON gacg.id = acg.gl_account_id
      LEFT JOIN ap_vendor           lv ON c.vendor_id = lv.id
      WHERE 1=1`;
    const params = [];
    if (search) {
      params.push(`%${search.toUpperCase()}%`);
      query += ` AND (UPPER(c.customer_code) LIKE $1 OR UPPER(COALESCE(c.old_customer_code,'')) LIKE $1 OR UPPER(c.customer_name_th) LIKE $1 OR UPPER(COALESCE(c.customer_name_en,'')) LIKE $1)`;
    }
    query += ` ORDER BY c.customer_code ASC`;
    const result = await req.dbPool.query(query, params);
    res.status(200).json(result.rows);
  } catch (error) {
    console.error('Error fetching ar customers:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

// GET /ar_customer/:id
const fetchRow = async (req, res) => {
  const { id } = req.params;
  try {
    const data = await fetchRowById(req.dbPool, id);
    if (!data) return res.status(404).json({ message: 'Not found.' });
    res.status(200).json(data);
  } catch (error) {
    console.error('Error fetching ar customer:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

const insertRelated = async (client, cid, addresses, contacts, bank_accounts, billing_conditions, payment_conditions) => {
  for (const addr of (addresses || [])) {
    await client.query(
      `INSERT INTO ar_customer_address
         (customer_id, address_type, address_no, address_building_village, address_alley,
          address_road, address_sub_district, address_district, address_province,
          address_country, address_zip_code, is_default)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [cid, addr.address_type || 'billing',
       addr.address_no || null, addr.address_building_village || null,
       addr.address_alley || null, addr.address_road || null,
       addr.address_sub_district || null, addr.address_district || null,
       addr.address_province || null, addr.address_country || 'Thailand',
       addr.address_zip_code || null, addr.is_default || false]
    );
  }
  for (const c of (contacts || [])) {
    await client.query(
      `INSERT INTO ar_customer_contact
         (customer_id, contact_name, position, phone, mobile, email, is_default)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [cid, c.contact_name, c.position || null, c.phone || null,
       c.mobile || null, c.email || null, c.is_default || false]
    );
  }
  for (const b of (bank_accounts || [])) {
    await client.query(
      `INSERT INTO ar_customer_bank_account
         (customer_id, bank_name, branch_name, account_number, account_name, account_type, is_default)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [cid, b.bank_name || null, b.branch_name || null, b.account_number || null,
       b.account_name || null, b.account_type || 'current', b.is_default || false]
    );
  }
  for (const bc of (billing_conditions || [])) {
    await client.query(
      `INSERT INTO ar_customer_billing_condition
         (customer_id, sort_order, bill_with_delivery,
          billing_day_of_month, billing_day_of_week, billing_week_of_month,
          billing_time_from, billing_time_to, due_from_billing_date, remark)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [cid,
       bc.sort_order ?? 1,
       bc.bill_with_delivery ?? false,
       bc.billing_day_of_month?.length ? bc.billing_day_of_month : null,
       bc.billing_day_of_week?.length  ? bc.billing_day_of_week  : null,
       bc.billing_week_of_month?.length ? bc.billing_week_of_month : null,
       bc.billing_time_from || null,
       bc.billing_time_to   || null,
       bc.due_from_billing_date ?? false,
       bc.remark || null]
    );
  }
  for (const pc of (payment_conditions || [])) {
    await client.query(
      `INSERT INTO ar_customer_payment_condition
         (customer_id, sort_order,
          payment_day_of_month, payment_day_of_week, payment_week_of_month,
          payment_time_from, payment_time_to,
          within_months_from_billing, additional_days, remark)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [cid,
       pc.sort_order ?? 1,
       pc.payment_day_of_month?.length ? pc.payment_day_of_month : null,
       pc.payment_day_of_week?.length  ? pc.payment_day_of_week  : null,
       pc.payment_week_of_month?.length ? pc.payment_week_of_month : null,
       pc.payment_time_from || null,
       pc.payment_time_to   || null,
       pc.within_months_from_billing ?? 0,
       pc.additional_days ?? 0,
       pc.remark || null]
    );
  }
};

// POST /ar_customer
const addRow = async (req, res) => {
  const {
    customer_code, old_customer_code, customer_name_th, customer_name_en, tax_id, tax_branch_code,
    business_type_id, customer_group_id, price_list_id,
    credit_term_months, credit_term_days, credit_limit, discount_percent,
    currency_code, is_active, remark,
    requires_billing,
    addresses, contacts, bank_accounts,
    billing_conditions, payment_conditions,
    ar_account_id,
    sales_territory_id, salesperson_id,
    billing_collector_id, collection_collector_id,
  } = req.body;
  const userName = req.headers.username;
  const branch = normalizeTaxBranch(tax_branch_code);
  if (branch.error) return res.status(400).json({ message: branch.error });
  const sps = salespersonRowsOf(req.body);
  if (sps.error) return res.status(400).json({ message: sps.error });
  const primarySpId = sps.rows.find(r => r.is_primary)?.salesperson_id ?? null;
  await ensureTaxBranchColumn(req.dbPool);
  await ensureCustomerSalesperson(req.dbPool);
  await ensureCustomerVendorLink(req.dbPool);
  const client = await req.dbPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`ALTER TABLE ar_customer ADD COLUMN IF NOT EXISTS is_code_auto_generated BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    await ensureImPriceListTable(client);
    await client.query(`ALTER TABLE ar_customer ADD COLUMN IF NOT EXISTS price_list_id INTEGER REFERENCES im_price_list(id)`).catch(() => {});
    await client.query(`ALTER TABLE ar_customer DROP COLUMN IF EXISTS price_group_id`).catch(() => {});
    const codeWasProvided = !!(customer_code && customer_code.trim() !== '');
    let finalCode = codeWasProvided ? customer_code.trim().toUpperCase() : null;
    if (!finalCode) {
      if (customer_group_id) {
        finalCode = await generateNextCodeForGroup(client, customer_group_id);
      }
      if (!finalCode) {
        finalCode = await generateNextCode(client);
      }
    }
    if (!finalCode) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'กรุณาระบุรหัสลูกหนี้ หรือเปิดใช้งานรหัสอัตโนมัติในการตั้งค่า' });
    }
    const isCodeAutoGenerated = !codeWasProvided;
    const result = await client.query(
      `INSERT INTO ar_customer
         (customer_code, old_customer_code, customer_name_th, customer_name_en, tax_id,
          business_type_id, customer_group_id, price_list_id,
          credit_term_months, credit_term_days, credit_limit, discount_percent,
          currency_code, is_active, remark, requires_billing,
          ar_account_id,
          sales_territory_id, salesperson_id,
          billing_collector_id, collection_collector_id,
          is_code_auto_generated,
          created_by, updated_by, tax_branch_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$23,$24)
       RETURNING id`,
      [
        finalCode, old_customer_code || null,
        customer_name_th, customer_name_en || null,
        tax_id || null,
        business_type_id || null, customer_group_id || null, price_list_id || null,
        credit_term_months ?? 0, credit_term_days ?? 30,
        credit_limit ?? 0, discount_percent ?? 0,
        currency_code || await getBaseCurrencyCode(client),
        is_active !== undefined ? is_active : true,
        remark || null,
        requires_billing ?? false,
        ar_account_id ?? null,
        sales_territory_id ?? null, primarySpId,
        billing_collector_id ?? null, collection_collector_id ?? null,
        isCodeAutoGenerated,
        userName, branch.value,
      ]
    );
    const cid = result.rows[0].id;
    await insertRelated(client, cid, addresses, contacts, bank_accounts, billing_conditions, payment_conditions);
    await replaceSalespersons(client, 'ar_customer_salesperson', 'customer_id', cid, sps.rows);
    await saveVendorLink(client, cid, req.body);
    await client.query('COMMIT');
    const full = await fetchRowById(req.dbPool, cid);
    res.status(201).json(full);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error adding ar customer:', error);
    if (error.code === '23505') return res.status(409).json({ message: 'รหัสลูกหนี้นี้มีอยู่แล้ว' });
    res.status(500).json({ message: 'Internal server error' });
  } finally {
    client.release();
  }
};

// PUT /ar_customer/:id
const updateRow = async (req, res) => {
  const { id } = req.params;
  const {
    customer_code, old_customer_code, customer_name_th, customer_name_en, tax_id, tax_branch_code,
    business_type_id, customer_group_id, price_list_id,
    credit_term_months, credit_term_days, credit_limit, discount_percent,
    currency_code, is_active, remark,
    requires_billing,
    addresses, contacts, bank_accounts,
    billing_conditions, payment_conditions,
    ar_account_id,
    sales_territory_id, salesperson_id,
    billing_collector_id, collection_collector_id,
  } = req.body;
  const userName = req.headers.username;
  const branch = normalizeTaxBranch(tax_branch_code);
  if (branch.error) return res.status(400).json({ message: branch.error });
  const sps = salespersonRowsOf(req.body);
  if (sps.error) return res.status(400).json({ message: sps.error });
  const primarySpId = sps.rows.find(r => r.is_primary)?.salesperson_id ?? null;
  await ensureTaxBranchColumn(req.dbPool);
  await ensureCustomerSalesperson(req.dbPool);
  await ensureCustomerVendorLink(req.dbPool);
  const client = await req.dbPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`ALTER TABLE ar_customer ADD COLUMN IF NOT EXISTS is_code_auto_generated BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    await ensureImPriceListTable(client);
    await client.query(`ALTER TABLE ar_customer ADD COLUMN IF NOT EXISTS price_list_id INTEGER REFERENCES im_price_list(id)`).catch(() => {});
    await client.query(`ALTER TABLE ar_customer DROP COLUMN IF EXISTS price_group_id`).catch(() => {});

    const currentResult = await client.query(
      `SELECT customer_group_id, is_code_auto_generated FROM ar_customer WHERE id = $1`, [id]
    );
    if (currentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Not found.' });
    }
    const current = currentResult.rows[0];
    const newGroupId = customer_group_id || null;
    const currentGroupId = current.customer_group_id || null;
    if (current.is_code_auto_generated) {
      if (newGroupId !== currentGroupId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'ไม่สามารถเปลี่ยนกลุ่มลูกหนี้ได้ เนื่องจากรหัสลูกหนี้นี้ถูกออกโดยอัตโนมัติตอนสร้างข้อมูล' });
      }
    } else if (newGroupId !== null && newGroupId !== currentGroupId) {
      const groupResult = await client.query(`SELECT is_auto_number FROM ar_customer_group WHERE id = $1`, [newGroupId]);
      if (groupResult.rows.length > 0 && groupResult.rows[0].is_auto_number) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'ไม่สามารถเปลี่ยนไปยังกลุ่มที่ตั้งค่ารหัสอัตโนมัติได้ เนื่องจากรหัสลูกหนี้นี้ป้อนเอง' });
      }
    }

    const result = await client.query(
      `UPDATE ar_customer SET
         customer_code      = $1,  old_customer_code  = $2,
         customer_name_th   = $3,  customer_name_en   = $4,
         tax_id             = $5,
         business_type_id   = $6,  customer_group_id  = $7,  price_list_id = $8,
         credit_term_months = $9,  credit_term_days   = $10,
         credit_limit       = $11, discount_percent   = $12,
         currency_code      = $13, is_active          = $14,
         remark             = $15, requires_billing   = $16,
         ar_account_id      = $17,
         sales_territory_id = $18, salesperson_id     = $19,
         billing_collector_id    = $20, collection_collector_id = $21,
         updated_by         = $22, updated_at         = NOW(),
         tax_branch_code    = $24
       WHERE id = $23
       RETURNING id`,
      [
        customer_code.toUpperCase(), old_customer_code || null,
        customer_name_th, customer_name_en || null,
        tax_id || null,
        business_type_id || null, customer_group_id || null, price_list_id || null,
        credit_term_months ?? 0, credit_term_days ?? 30,
        credit_limit ?? 0, discount_percent ?? 0,
        currency_code || await getBaseCurrencyCode(client), is_active,
        remark || null,
        requires_billing ?? false,
        ar_account_id ?? null,
        sales_territory_id ?? null, primarySpId,
        billing_collector_id ?? null, collection_collector_id ?? null,
        userName, id, branch.value,
      ]
    );
    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Not found.' });
    }
    await client.query(`DELETE FROM ar_customer_address           WHERE customer_id=$1`, [id]);
    await client.query(`DELETE FROM ar_customer_contact           WHERE customer_id=$1`, [id]);
    await client.query(`DELETE FROM ar_customer_bank_account      WHERE customer_id=$1`, [id]);
    await client.query(`DELETE FROM ar_customer_billing_condition WHERE customer_id=$1`, [id]);
    await client.query(`DELETE FROM ar_customer_payment_condition WHERE customer_id=$1`, [id]);
    await insertRelated(client, id, addresses, contacts, bank_accounts, billing_conditions, payment_conditions);
    await replaceSalespersons(client, 'ar_customer_salesperson', 'customer_id', id, sps.rows);
    await saveVendorLink(client, id, req.body);
    await client.query('COMMIT');
    const full = await fetchRowById(req.dbPool, id);
    res.status(200).json(full);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error updating ar customer:', error);
    if (error.code === '23505') return res.status(409).json({ message: 'รหัสลูกหนี้นี้มีอยู่แล้ว' });
    res.status(500).json({ message: 'Internal server error' });
  } finally {
    client.release();
  }
};

// DELETE /ar_customer/:id
const deleteRow = async (req, res) => {
  const { id } = req.params;
  const client = await req.dbPool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(`DELETE FROM ar_customer WHERE id=$1 RETURNING id`, [id]);
    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Not found.' });
    }
    await client.query('COMMIT');
    res.status(204).send();
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error deleting ar customer:', err);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
};

// GET /ar_customer_vendor_suggestions?tax_id=&name_th= — ผู้ขายที่น่าจะเป็นรายเดียวกับลูกค้า (เลขผู้เสียภาษี/ชื่อตรงกัน)
const fetchVendorSuggestions = async (req, res) => {
  try {
    res.status(200).json(await suggestVendors(req.dbPool, { taxId: req.query.tax_id, nameTh: req.query.name_th }));
  } catch (error) {
    console.error('Error fetching vendor suggestions:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

module.exports = { fetchRows, fetchRow, addRow, updateRow, deleteRow, insertRelated, fetchRowById, fetchVendorSuggestions };
