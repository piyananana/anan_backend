// controllers/im/imItemController.js
'use strict';

const { ensureImItemCategoryTable, generateNextCodeForCategory } = require('./imItemCategoryController');
const { listItemUoms } = require('../../utils/uom');
const { ensureImUomTable } = require('./imUomController');
const { ensureImWarehouseTable } = require('./imWarehouseController');
const { generateNextCode } = require('./imItemRunningController');
const imUomConversion = require('./imUomConversionController');
const imItemWarehouse = require('./imItemWarehouseController');
const { normalizeMode, logModeChange } = require('../../utils/imAccountingMode');
const { ensureImItemBrandTable } = require('./imItemBrandController');

const ITEM_TYPES = ['STOCK', 'SERVICE', 'NON_STOCK'];
const COSTING_METHODS = ['FIFO', 'AVG', 'STANDARD', 'SPECIFIC'];

const ensureImItemTable = async (client) => {
    // im_item.category_id/base_uom_id/default_warehouse_id reference these tables, so they must exist first
    await ensureImItemCategoryTable(client);
    await ensureImUomTable(client);
    await ensureImWarehouseTable(client);
    await client.query(`
        CREATE TABLE IF NOT EXISTS im_item (
            id                    SERIAL PRIMARY KEY,
            item_code             VARCHAR(30)  NOT NULL UNIQUE,
            old_item_code         VARCHAR(30),
            barcode               VARCHAR(50),
            item_name_th          VARCHAR(200) NOT NULL,
            item_name_en          VARCHAR(200),
            description           TEXT,
            category_id           INTEGER REFERENCES im_item_category(id),
            item_type             VARCHAR(10)  NOT NULL DEFAULT 'STOCK',
            base_uom_id           INTEGER REFERENCES im_uom(id),
            costing_method        VARCHAR(10)  NOT NULL DEFAULT 'AVG',
            standard_cost         NUMERIC(18,4) NOT NULL DEFAULT 0,
            is_purchase_item      BOOLEAN      NOT NULL DEFAULT true,
            is_sales_item         BOOLEAN      NOT NULL DEFAULT true,
            is_manufactured       BOOLEAN      NOT NULL DEFAULT false,
            is_lot_tracked        BOOLEAN      NOT NULL DEFAULT false,
            is_serial_tracked     BOOLEAN      NOT NULL DEFAULT false,
            shelf_life_days       INTEGER,
            default_warehouse_id  INTEGER REFERENCES im_warehouse(id),
            min_stock_qty         NUMERIC(20,6) NOT NULL DEFAULT 0,
            max_stock_qty         NUMERIC(20,6) NOT NULL DEFAULT 0,
            reorder_point         NUMERIC(18,4) NOT NULL DEFAULT 0,
            default_vat_type      VARCHAR(10)  NOT NULL DEFAULT 'VAT7',
            inventory_account_id  INTEGER REFERENCES gl_account(id),
            cogs_account_id       INTEGER REFERENCES gl_account(id),
            revenue_account_id    INTEGER REFERENCES gl_account(id),
            expense_account_id    INTEGER REFERENCES gl_account(id),
            dim1_id INTEGER, dim2_id INTEGER, dim3_id INTEGER, dim4_id INTEGER, dim5_id INTEGER,
            is_active             BOOLEAN      NOT NULL DEFAULT true,
            created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
            updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
            created_by            VARCHAR(100),
            updated_by            VARCHAR(100)
        )
    `);
    await client.query(`ALTER TABLE im_item ADD COLUMN IF NOT EXISTS old_item_code VARCHAR(30)`).catch(() => {});
    await client.query(`ALTER TABLE im_item ADD COLUMN IF NOT EXISTS is_code_auto_generated BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    // โหมดบัญชีสินค้าของสินค้า (NULL = ตามหมวดสินค้า → คลัง → ค่าเริ่มต้น) + บัญชีซื้อสินค้าสำหรับ Periodic — ดู utils/imAccountingMode.js
    await client.query(`ALTER TABLE im_item ADD COLUMN IF NOT EXISTS accounting_mode VARCHAR(10)`).catch(() => {});
    await client.query(`ALTER TABLE im_item ADD COLUMN IF NOT EXISTS purchases_account_id INTEGER REFERENCES gl_account(id)`).catch(() => {});
    // ยี่ห้อสินค้า (2026-12-20) — im_item_brand + im_item.brand_id
    await ensureImItemBrandTable(client);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_item_category ON im_item(category_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_item_barcode  ON im_item(barcode)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_item_old_code ON im_item(old_item_code)`);
    await imUomConversion.ensureImUomConversionTable(client);
    await imUomConversion.attachItemFk(client);
    await imItemWarehouse.ensureImItemWarehouseTable(client);
    await imItemWarehouse.attachItemFk(client);
    // idempotent migration: attach FKs for tables created before im_uom/im_warehouse existed
    await client.query(`
        DO $$ BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'im_item_base_uom_id_fkey'
            ) THEN
                ALTER TABLE im_item ADD CONSTRAINT im_item_base_uom_id_fkey FOREIGN KEY (base_uom_id) REFERENCES im_uom(id);
            END IF;
        END $$;
    `).catch(() => {});
    await client.query(`
        DO $$ BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'im_item_default_warehouse_id_fkey'
            ) THEN
                ALTER TABLE im_item ADD CONSTRAINT im_item_default_warehouse_id_fkey FOREIGN KEY (default_warehouse_id) REFERENCES im_warehouse(id);
            END IF;
        END $$;
    `).catch(() => {});
};

const ITEM_SELECT = `
    SELECT i.*,
           c.category_code AS category_code, c.category_name_th AS category_name,
           br.brand_code, br.brand_name_th, br.brand_name_en,
           u.uom_code AS base_uom_code, u.uom_name_th AS base_uom_name_th, u.uom_name_en AS base_uom_name_en,
           w.warehouse_code AS default_warehouse_code, w.warehouse_name_th AS default_warehouse_name_th, w.warehouse_name_en AS default_warehouse_name_en,
           inv.account_code AS inventory_account_code, inv.account_name_thai AS inventory_account_name,
           cogs.account_code AS cogs_account_code,      cogs.account_name_thai AS cogs_account_name,
           rev.account_code AS revenue_account_code,    rev.account_name_thai AS revenue_account_name,
           exp.account_code AS expense_account_code,    exp.account_name_thai AS expense_account_name,
           pur.account_code AS purchases_account_code,  pur.account_name_thai AS purchases_account_name
    FROM im_item i
    LEFT JOIN im_item_category c ON c.id = i.category_id
    LEFT JOIN im_item_brand br ON br.id = i.brand_id
    LEFT JOIN im_uom u ON u.id = i.base_uom_id
    LEFT JOIN im_warehouse w ON w.id = i.default_warehouse_id
    LEFT JOIN gl_account inv  ON inv.id  = i.inventory_account_id
    LEFT JOIN gl_account cogs ON cogs.id = i.cogs_account_id
    LEFT JOIN gl_account rev  ON rev.id  = i.revenue_account_id
    LEFT JOIN gl_account exp  ON exp.id  = i.expense_account_id
    LEFT JOIN gl_account pur  ON pur.id  = i.purchases_account_id
`;

// costing_method='SPECIFIC' (ต้นทุนเฉพาะเจาะจงตาม serial) ต้องติดตาม serial เสมอ — บังคับให้ตรงกันเสมอ
const resolveIsSerialTracked = (costing_method, is_serial_tracked) =>
    costing_method === 'SPECIFIC' ? true : (is_serial_tracked ?? false);

const validateEnums = (item_type, costing_method) => {
    if (item_type && !ITEM_TYPES.includes(item_type)) return `item_type ต้องเป็นหนึ่งใน ${ITEM_TYPES.join(', ')}`;
    if (costing_method && !COSTING_METHODS.includes(costing_method)) return `costing_method ต้องเป็นหนึ่งใน ${COSTING_METHODS.join(', ')}`;
    return null;
};

// GET all
const fetchRows = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImItemTable(client);
        const { category_id, brand_id, item_type, is_active, keyword } = req.query;
        let where = 'WHERE 1=1';
        const params = [];
        let pi = 1;
        if (category_id) { where += ` AND i.category_id = $${pi++}`; params.push(category_id); }
        if (brand_id)    { where += ` AND i.brand_id = $${pi++}`;    params.push(brand_id); }
        if (item_type)   { where += ` AND i.item_type = $${pi++}`;   params.push(item_type); }
        if (is_active !== undefined) { where += ` AND i.is_active = $${pi++}`; params.push(is_active === 'true'); }
        if (keyword) {
            where += ` AND (i.item_code ILIKE $${pi} OR i.old_item_code ILIKE $${pi} OR i.item_name_th ILIKE $${pi} OR i.item_name_en ILIKE $${pi} OR i.barcode ILIKE $${pi})`;
            params.push(`%${keyword}%`); pi++;
        }
        // with_stock=1 (หน้าจอข้อมูลสินค้า): คงเหลือรวมทุกคลัง + ต่ำกว่าจุดสั่งซื้อ (คลังที่ตั้งจุดสั่งซื้อเองเทียบรายคลัง,
        // จุดสั่งซื้อระดับสินค้าเทียบยอดรวม) — ตารางยอด/ตั้งค่าคลังยังไม่มี (ฐานข้อมูลใหม่) = ไม่มียอด
        const withStock = ['1', 'true'].includes(String(req.query.with_stock || ''));
        let sql = `${ITEM_SELECT} ${where} ORDER BY i.item_code`;
        if (withStock) {
            const reg = async (t) => !!(await client.query(`SELECT to_regclass($1) AS t`, [`public.${t}`])).rows[0].t;
            const hasBal = await reg('im_stock_balance');
            const hasIw = await reg('im_item_warehouse');
            const bal = hasBal
                ? `SELECT item_id, warehouse_id, SUM(qty_on_hand) AS qty, SUM(total_value) AS value FROM im_stock_balance GROUP BY item_id, warehouse_id`
                : `SELECT NULL::int AS item_id, NULL::int AS warehouse_id, 0::numeric AS qty, 0::numeric AS value WHERE false`;
            const iwBelow = hasIw
                ? `EXISTS (SELECT 1 FROM im_item_warehouse iw LEFT JOIN wb ON wb.item_id = iw.item_id AND wb.warehouse_id = iw.warehouse_id
                            WHERE iw.item_id = x.id AND iw.reorder_point > 0 AND COALESCE(wb.qty, 0) < iw.reorder_point)`
                : 'false';
            sql = `WITH wb AS (${bal}),
                       tot AS (SELECT item_id, SUM(qty) AS qty, SUM(value) AS value FROM wb GROUP BY item_id)
                  SELECT x.*, COALESCE(tot.qty, 0) AS on_hand_qty, COALESCE(tot.value, 0) AS on_hand_value,
                         ((x.reorder_point > 0 AND COALESCE(tot.qty, 0) < x.reorder_point) OR ${iwBelow}) AS below_reorder
                    FROM (${ITEM_SELECT} ${where}) x
                    LEFT JOIN tot ON tot.item_id = x.id
                   ORDER BY x.item_code`;
        }
        const result = await client.query(sql, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching im_item:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// ที่ที่สินค้าถูกใช้แล้ว — มีที่ใดที่หนึ่ง = เปลี่ยนหน่วยหลักไม่ได้ (สต็อก/ต้นทุน/เอกสารเก่าคิดเป็นหน่วยหลักเดิม)
const BASE_UOM_USAGE = [
    ['im_transaction_detail',           'item_id',           'ธุรกรรมสินค้า'],
    ['im_stock_balance',                'item_id',           'ยอดคงเหลือ'],
    ['im_stock_layer',                  'item_id',           'ชั้นต้นทุน'],
    ['im_opening_balance_batch_detail', 'item_id',           'ยอดยกมา'],
    ['im_stock_count_detail',           'item_id',           'ใบตรวจนับ'],
    ['im_price_list_detail',            'item_id',           'รายการราคา'],
    ['im_price_change_detail',          'item_id',           'ใบเปลี่ยนราคา'],
    ['pr_transaction_detail',           'item_id',           'ใบขอซื้อ'],
    ['po_transaction_detail',           'item_id',           'ใบสั่งซื้อ'],
    ['quote_transaction_detail',        'item_id',           'ใบเสนอราคา'],
    ['so_transaction_detail',           'item_id',           'ใบสั่งขาย'],
    ['mo_bom_header',                   'parent_item_id',    'BOM (สินค้าผลิต)'],
    ['mo_bom_detail',                   'component_item_id', 'BOM (ส่วนประกอบ)'],
    ['mo_bom_output_detail',            'output_item_id',    'BOM (ผลพลอยได้)'],
    ['mo_component_detail',             'component_item_id', 'ใบสั่งผลิต (ส่วนประกอบ)'],
    ['mo_output_detail',                'output_item_id',    'ใบสั่งผลิต (ผลผลิต)'],
];

const findBaseUomUsage = async (client, itemId) => {
    const used = [];
    for (const [table, col, label] of BASE_UOM_USAGE) {
        const reg = await client.query(`SELECT to_regclass($1) AS reg`, [`public.${table}`]);
        if (!reg.rows[0].reg) continue;
        const r = await client.query(`SELECT 1 FROM ${table} WHERE ${col} = $1 LIMIT 1`, [itemId]);
        if (r.rows.length) used.push(label);
    }
    return used;
};

// GET /im_item/:id/uoms?purpose=PURCHASE|SALES|PRODUCTION|COUNT|REPORT — หน่วยที่เลือกได้ในบรรทัดเอกสาร
const fetchItemUoms = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImItemTable(client);
        const purpose = req.query.purpose ? String(req.query.purpose).toUpperCase() : undefined;
        res.status(200).json(await listItemUoms(client, Number(req.params.id), { purpose }));
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ message: error.message });
        console.error('Error fetching item uoms:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

const fetchRow = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    try {
        await ensureImItemTable(client);
        const result = await client.query(`${ITEM_SELECT} WHERE i.id = $1`, [id]);
        if (result.rows.length === 0) return res.status(404).json({ message: 'ไม่พบสินค้า' });
        const uomConversions = await imUomConversion.fetchByItem(client, id);
        const itemWarehouses = await imItemWarehouse.fetchByItem(client, id);
        const usedIn = await findBaseUomUsage(client, id);
        res.status(200).json({ ...result.rows[0], uom_conversions: uomConversions, item_warehouses: itemWarehouses,
            base_uom_locked: usedIn.length > 0, base_uom_used_in: usedIn });
    } catch (error) {
        console.error('Error fetching im_item row:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// ยี่ห้อ — ส่ง brand_id มาเท่านั้นจึงเปลี่ยน (ผู้เรียกเก่าที่ไม่รู้จักยี่ห้อไม่ล้างค่าเดิม); ยี่ห้อหยุดใช้เลือกใหม่ไม่ได้
const saveBrand = async (client, id, b) => {
    if (!Object.prototype.hasOwnProperty.call(b, 'brand_id')) return;
    const bid = parseInt(b.brand_id, 10) > 0 ? parseInt(b.brand_id, 10) : null;
    if (bid) {
        const r = (await client.query(`SELECT i.brand_id IS NOT DISTINCT FROM br.id AS same, br.is_active
                                         FROM im_item_brand br LEFT JOIN im_item i ON i.id = $1 WHERE br.id = $2`, [id, bid])).rows[0];
        if (!r) throw Object.assign(new Error('ไม่พบยี่ห้อสินค้าที่เลือก'), { status: 400 });
        if (!r.is_active && !r.same) throw Object.assign(new Error('ยี่ห้อที่เลือกหยุดใช้งานแล้ว'), { status: 400 });
    }
    await client.query(`UPDATE im_item SET brand_id = $2 WHERE id = $1`, [id, bid]);
};

// ควบคุมวันหมดอายุ + อายุคงเหลือขั้นต่ำเมื่อส่งลูกค้า (lot/serial ขั้นที่ 1, 2026-12-05) — ต้องติดตามล็อตด้วย
const saveLotControl = async (client, id, b) => {
    const LOT = require('../../utils/imLot');
    await LOT.ensureLotSchema(client);
    const lot = !!b.is_lot_tracked;
    const expiry = lot && b.is_expiry_controlled === true;
    const minDays = expiry && Number(b.min_remaining_shelf_days) > 0 ? Math.floor(Number(b.min_remaining_shelf_days)) : null;
    await client.query(`UPDATE im_item SET is_expiry_controlled = $1, min_remaining_shelf_days = $2 WHERE id = $3`, [expiry, minDays, id]);
};

const addRow = async (req, res) => {
    const client = await req.dbPool.connect();
    const b = req.body;
    const userName = req.headers.username || null;
    try {
        await client.query('BEGIN');
        await ensureImItemTable(client);
        const enumErr = validateEnums(b.item_type, b.costing_method);
        if (enumErr) { await client.query('ROLLBACK'); return res.status(400).json({ message: enumErr }); }

        const codeWasProvided = !!(b.item_code && b.item_code.trim() !== '');
        let finalCode = codeWasProvided ? b.item_code.trim().toUpperCase() : null;
        // ลำดับความสำคัญ: ระบุเอง -> รหัสอัตโนมัติของหมวดหมู่ (ถ้ามี) -> รหัสอัตโนมัติส่วนกลาง
        if (!finalCode && b.category_id) {
            finalCode = await generateNextCodeForCategory(client, b.category_id);
        }
        if (!finalCode) {
            finalCode = await generateNextCode(client);
        }
        if (!finalCode) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'กรุณาระบุรหัสสินค้า หรือเปิดใช้งานรหัสอัตโนมัติในการตั้งค่า' });
        }
        const isCodeAutoGenerated = !codeWasProvided;

        const result = await client.query(
            `INSERT INTO im_item
                (item_code, old_item_code, barcode, item_name_th, item_name_en, description, category_id,
                 item_type, base_uom_id, costing_method, standard_cost,
                 is_purchase_item, is_sales_item, is_manufactured, is_lot_tracked, is_serial_tracked,
                 shelf_life_days, default_warehouse_id,
                 min_stock_qty, max_stock_qty, reorder_point, default_vat_type,
                 inventory_account_id, cogs_account_id, revenue_account_id, expense_account_id,
                 dim1_id, dim2_id, dim3_id, dim4_id, dim5_id,
                 is_active, is_code_auto_generated, created_by, updated_by, accounting_mode, purchases_account_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$34,$35,$36)
             RETURNING id`,
            [
                finalCode,
                b.old_item_code || null,
                b.barcode || null,
                b.item_name_th || '', b.item_name_en || null, b.description || null, b.category_id || null,
                b.item_type || 'STOCK', b.base_uom_id || null, b.costing_method || 'AVG', b.standard_cost ?? 0,
                b.is_purchase_item ?? true, b.is_sales_item ?? true, b.is_manufactured ?? false,
                b.is_lot_tracked ?? false, resolveIsSerialTracked(b.costing_method, b.is_serial_tracked),
                b.shelf_life_days || null, b.default_warehouse_id || null,
                b.min_stock_qty ?? 0, b.max_stock_qty ?? 0, b.reorder_point ?? 0, b.default_vat_type || 'VAT7',
                b.inventory_account_id || null, b.cogs_account_id || null, b.revenue_account_id || null, b.expense_account_id || null,
                b.dim1_id || null, b.dim2_id || null, b.dim3_id || null, b.dim4_id || null, b.dim5_id || null,
                b.is_active ?? true, isCodeAutoGenerated, userName,
                normalizeMode(b.accounting_mode), b.purchases_account_id || null,
            ]
        );
        const newId = result.rows[0].id;
        await saveBrand(client, newId, b);
        await saveLotControl(client, newId, b);
        await logModeChange(client, { level: 'ITEM', refId: newId, oldMode: null, newMode: normalizeMode(b.accounting_mode), changedBy: userName });
        await imUomConversion.replaceForItem(client, newId, b.uom_conversions);
        await imItemWarehouse.replaceForItem(client, newId, b.item_warehouses);
        await client.query('COMMIT');
        const newRow = await client.query(`${ITEM_SELECT} WHERE i.id = $1`, [newId]);
        const uomConversions = await imUomConversion.fetchByItem(client, newId);
        const itemWarehouses = await imItemWarehouse.fetchByItem(client, newId);
        res.status(201).json({ ...newRow.rows[0], uom_conversions: uomConversions, item_warehouses: itemWarehouses });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.status === 400) return res.status(400).json({ message: error.message });
        if (error.code === '23505') return res.status(409).json({ message: `รหัสสินค้า '${b.item_code}' มีอยู่แล้ว` });
        console.error('Error adding im_item:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

const updateRow = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    const b = req.body;
    const userName = req.headers.username || null;
    try {
        await client.query('BEGIN');
        await ensureImItemTable(client);
        const enumErr = validateEnums(b.item_type, b.costing_method);
        if (enumErr) { await client.query('ROLLBACK'); return res.status(400).json({ message: enumErr }); }

        const currentResult = await client.query(
            `SELECT category_id, is_code_auto_generated, accounting_mode, base_uom_id, is_lot_tracked, is_serial_tracked, costing_method, standard_cost FROM im_item WHERE id = $1`, [id]
        );
        if (currentResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: 'ไม่พบสินค้า' });
        }
        const current = currentResult.rows[0];
        // เปิด/ปิดติดตามล็อต/ซีเรียลได้เฉพาะเมื่อยอดคงเหลือเป็น 0 ทุกคลัง (lot/serial ข้อ 5ก, 2026-12-05)
        try {
            await require('../../utils/imLot').assertTrackingChangeAllowed(client, id, current,
                { is_lot_tracked: b.is_lot_tracked ?? false, is_serial_tracked: resolveIsSerialTracked(b.costing_method, b.is_serial_tracked) });
        } catch (e) {
            await client.query('ROLLBACK');
            return res.status(e.status || 409).json({ message: e.message, code: e.code });
        }
        // ต้นทุน B5 (2026-12-22): สินค้าต้นทุนมาตรฐานที่มีคงเหลือ — แก้ต้นทุนมาตรฐานผ่านใบปรับต้นทุนมาตรฐาน (ตีมูลค่าคงเหลือ + ลงบัญชี)
        // เดิมแก้ที่นี่แล้วมูลค่าสต็อกเปลี่ยนเงียบ ๆ ตอนเคลื่อนไหวครั้งถัดไปโดยไม่มีรายการบัญชี
        if (current.costing_method === 'STANDARD' && (b.costing_method || 'AVG') === 'STANDARD'
            && Math.abs(Number(b.standard_cost ?? 0) - Number(current.standard_cost || 0)) >= 0.00005) {
            const q = await require('./imStdCostController').onHandQty(client, id);
            if (q > 0) {
                await client.query('ROLLBACK');
                return res.status(409).json({ code: 'STD_COST_ON_HAND', message: `สินค้านี้มีคงเหลือ ${q} หน่วย — เปลี่ยนต้นทุนมาตรฐานที่เมนู "ใบปรับต้นทุนมาตรฐาน" เพื่อตีมูลค่าคงเหลือและลงบัญชี` });
            }
        }
        // หน่วยหลักล็อกเมื่อสินค้าถูกใช้แล้ว (ข้อตัดสินใจ 2026-11-20)
        if (Number(b.base_uom_id || 0) !== Number(current.base_uom_id || 0)) {
            const usedIn = await findBaseUomUsage(client, id);
            if (usedIn.length > 0) {
                await client.query('ROLLBACK');
                return res.status(409).json({ message: `เปลี่ยนหน่วยหลักไม่ได้ เนื่องจากสินค้านี้ใช้งานแล้วใน: ${usedIn.join(', ')}` });
            }
        }
        const newCategoryId = b.category_id || null;
        const currentCategoryId = current.category_id || null;
        if (current.is_code_auto_generated) {
            if (newCategoryId !== currentCategoryId) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'ไม่สามารถเปลี่ยนหมวดหมู่สินค้าได้ เนื่องจากรหัสสินค้านี้ถูกออกโดยอัตโนมัติตอนสร้างข้อมูล' });
            }
        } else if (newCategoryId !== null && newCategoryId !== currentCategoryId) {
            const categoryResult = await client.query(`SELECT is_auto_number FROM im_item_category WHERE id = $1`, [newCategoryId]);
            if (categoryResult.rows.length > 0 && categoryResult.rows[0].is_auto_number) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: 'ไม่สามารถเปลี่ยนไปยังหมวดหมู่ที่ตั้งค่ารหัสอัตโนมัติได้ เนื่องจากรหัสสินค้านี้ป้อนเอง' });
            }
        }

        const result = await client.query(
            `UPDATE im_item SET
                old_item_code         = $1,
                barcode               = $2,
                item_name_th          = $3,
                item_name_en          = $4,
                description           = $5,
                category_id           = $6,
                item_type             = $7,
                base_uom_id           = $8,
                costing_method        = $9,
                standard_cost         = $10,
                is_purchase_item      = $11,
                is_sales_item         = $12,
                is_manufactured       = $13,
                is_lot_tracked        = $14,
                is_serial_tracked     = $15,
                shelf_life_days       = $16,
                default_warehouse_id  = $17,
                min_stock_qty         = $18,
                max_stock_qty         = $19,
                reorder_point         = $20,
                default_vat_type      = $21,
                inventory_account_id  = $22,
                cogs_account_id       = $23,
                revenue_account_id    = $24,
                expense_account_id    = $25,
                dim1_id = $26, dim2_id = $27, dim3_id = $28, dim4_id = $29, dim5_id = $30,
                is_active             = $31,
                updated_by            = $32,
                accounting_mode       = $34,
                purchases_account_id  = $35,
                updated_at            = NOW()
             WHERE id = $33
             RETURNING id`,
            [
                b.old_item_code || null,
                b.barcode || null,
                b.item_name_th || '', b.item_name_en || null, b.description || null, b.category_id || null,
                b.item_type || 'STOCK', b.base_uom_id || null, b.costing_method || 'AVG', b.standard_cost ?? 0,
                b.is_purchase_item ?? true, b.is_sales_item ?? true, b.is_manufactured ?? false,
                b.is_lot_tracked ?? false, resolveIsSerialTracked(b.costing_method, b.is_serial_tracked),
                b.shelf_life_days || null, b.default_warehouse_id || null,
                b.min_stock_qty ?? 0, b.max_stock_qty ?? 0, b.reorder_point ?? 0, b.default_vat_type || 'VAT7',
                b.inventory_account_id || null, b.cogs_account_id || null, b.revenue_account_id || null, b.expense_account_id || null,
                b.dim1_id || null, b.dim2_id || null, b.dim3_id || null, b.dim4_id || null, b.dim5_id || null,
                b.is_active ?? true, userName, id,
                normalizeMode(b.accounting_mode), b.purchases_account_id || null,
            ]
        );
        if (result.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'ไม่พบสินค้า' }); }
        await saveBrand(client, id, b);
        await saveLotControl(client, id, b);
        await logModeChange(client, { level: 'ITEM', refId: Number(id), oldMode: current.accounting_mode, newMode: normalizeMode(b.accounting_mode), changedBy: userName });
        await imUomConversion.replaceForItem(client, id, b.uom_conversions);
        await imItemWarehouse.replaceForItem(client, id, b.item_warehouses);
        await client.query('COMMIT');
        const updated = await client.query(`${ITEM_SELECT} WHERE i.id = $1`, [id]);
        const uomConversions = await imUomConversion.fetchByItem(client, id);
        const itemWarehouses = await imItemWarehouse.fetchByItem(client, id);
        const usedIn = await findBaseUomUsage(client, id);
        res.status(200).json({ ...updated.rows[0], uom_conversions: uomConversions, item_warehouses: itemWarehouses,
            base_uom_locked: usedIn.length > 0, base_uom_used_in: usedIn });
    } catch (error) {
        await client.query('ROLLBACK');
        if (error.status === 400) return res.status(400).json({ message: error.message });
        console.error('Error updating im_item:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

const deleteRow = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    try {
        await ensureImItemTable(client);
        const result = await client.query(`DELETE FROM im_item WHERE id = $1 RETURNING id`, [id]);
        if (result.rows.length === 0) return res.status(404).json({ message: 'ไม่พบสินค้า' });
        res.status(204).send();
    } catch (error) {
        if (error.code === '23503') return res.status(409).json({ message: 'ไม่สามารถลบได้ เนื่องจากมีข้อมูลอ้างอิงสินค้านี้อยู่' });
        console.error('Error deleting im_item:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

module.exports = {
    ensureImItemTable,
    ITEM_TYPES, COSTING_METHODS,
    fetchRows, fetchRow, addRow, updateRow, deleteRow,
    findBaseUomUsage, fetchItemUoms,
    saveLotControl, // นำเข้าสินค้าใช้ร่วม (imItemImportController)
};
