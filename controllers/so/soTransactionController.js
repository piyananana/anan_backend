// controllers/so/soTransactionController.js — ใบสั่งขาย (Sale Order, sys_module='41')
// เอกสารข้อผูกพันกับลูกค้าเท่านั้น — ไม่แตะ GL, ไม่แตะสต็อกเลย (ต่างจาก DLN/im_transaction ทุกประการ) ผลกระทบจริง
// ต่อสต็อก/บัญชียังเกิดที่ DLN เหมือนเดิม — SO แค่เป็นข้อผูกพัน+ต้นทาง reference ให้ DLN อ้างอิงกลับมา (ดู ref_so_id/
// ref_so_detail_id ใน imTransactionController.js) มิเรอร์ poTransactionController.js ทุกประการ (sys_module='51')
// เพียงสลับ vendor->customer เท่านั้น — ยังไม่มีขั้น "ใบเสนอราคา" (Sale Quote, sys_doc_type='05') นำหน้าเหมือน PR
// นำหน้า PO ในรอบนี้ (ดู soSysDocType ใน sa_anan_module.dart ที่จองรหัสไว้แล้วสำหรับต่อยอดในอนาคต) workflow:
// Draft (แก้ไขได้) -> Submitted (คิวผู้อนุมัติของเมนู utils/docApproval.js, doc_kind 'SO' — Rejected แก้ไข+ส่งใหม่ได้
// เหมือน Draft) -> Approved (ผูกพันแล้ว, DLN อ้างอิงได้) -> PartiallyDelivered (คำนวณอัตโนมัติจาก DLN ที่อ้างอิง
// เข้ามา ไม่ใช่การกดเอง) -> Closed (กดปิดเอง เมื่อไม่มีการส่งเพิ่มแล้ว ไม่ auto-close แม้ส่งครบ 100%) กิ่ง Void แยกจาก
// Draft/Approved/PartiallyDelivered ได้ แต่บล็อกถ้ามี DLN Posted/Delivered อ้างอิงเข้ามาแล้ว
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { generateDocNo, ensureImTransactionTable } = require('../im/imTransactionController');
const { getBaseCurrencyCode, BASE_CURRENCY_CODE_SQL } = require('../../utils/baseCurrency');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { reasonOf, userIdOf, sendErr, blk } = require('../../utils/docAction');
const { ensureSalespersonTable, saveDocSalespersons, loadSalespersons } = require('../../utils/docSalesperson');
const DA = require('../../utils/docApproval');
const { ensureCreditSchema, assertCreditForPost, soDocAmount, loadCreditApprovals } = require('../../utils/creditCheck');
const { ensureSoPriceColumns, netUnitPriceSql, orderLineValues, saveOrderTotals, applyOrderSalesDiscounts, orderDiscountParams,
    saveOrderBillDiscount } = require('../../utils/vatCalc');
const { resolveOrderLineUom, soDeliveredSql } = require('../../utils/imLineUom');

// บรรทัดใบสั่งขาย: หน่วยต้องอนุญาตให้ขาย จำนวนตามทศนิยมของหน่วย — จำนวน/ราคาเก็บตามหน่วยของบรรทัด + อัตราแปลง snapshot
// บรรทัดที่ดึงจากใบเสนอราคาต้องใช้หน่วยเดียวกับใบเสนอราคา (จำนวนคงเหลือที่แปลงได้นับในหน่วยของใบเสนอราคา)
const normalizeSoLines = async (client, details) => {
    for (const d of details || []) {
        if (!d || !d.item_id) continue;
        const u = await resolveOrderLineUom(client, d.item_id, d.uom_id, d.qty_ordered, 'SALES');
        d.uom_id = u.uom_id;
        d.qty_ordered = u.qty;
        d.conversion_factor = u.factor;
    }
};
const { fetchOrderDeposits } = require('../../utils/depositRef');
const KIND = 'SO';

// พนักงานขายของใบสั่งขาย (รายชื่อ — สัดส่วนอยู่ที่ข้อมูลลูกค้า)
const ensureDocSalesperson = (db) => ensureSalespersonTable(db, 'so_transaction_salesperson', 'so_transaction', 'header_id');

const ensureSoTransactionTable = async (client) => {
    await client.query(`
        CREATE TABLE IF NOT EXISTS so_transaction (
            id              SERIAL PRIMARY KEY,
            doc_id          INTEGER NOT NULL REFERENCES sa_module_document(id),
            doc_no          VARCHAR(50) NOT NULL,
            doc_code        VARCHAR(10) NOT NULL,
            doc_date        DATE NOT NULL,
            customer_id     INTEGER NOT NULL REFERENCES ar_customer(id),
            customer_code   VARCHAR(50),
            customer_name_th VARCHAR(255),
            warehouse_id    INTEGER NOT NULL REFERENCES im_warehouse(id),
            currency_id     INTEGER REFERENCES cd_currency(id),
            currency_code   VARCHAR(10) DEFAULT 'THB',
            exchange_rate   NUMERIC(15,6) NOT NULL DEFAULT 1,
            due_date        DATE,
            status          VARCHAR(20) NOT NULL DEFAULT 'Draft',
            total_qty       NUMERIC(20,6) NOT NULL DEFAULT 0,
            total_value_lc  NUMERIC(18,4) NOT NULL DEFAULT 0,
            description     TEXT,
            dim1_id INTEGER, dim2_id INTEGER, dim3_id INTEGER, dim4_id INTEGER, dim5_id INTEGER,
            branch_id       INTEGER REFERENCES cd_branch(id),
            approved_at     TIMESTAMPTZ,
            approved_by     VARCHAR(100),
            created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            created_by      VARCHAR(100),
            updated_by      VARCHAR(100)
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_so_transaction_date     ON so_transaction(doc_date)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_so_transaction_status   ON so_transaction(status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_so_transaction_customer ON so_transaction(customer_id)`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS so_transaction_detail (
            id             SERIAL PRIMARY KEY,
            header_id      INTEGER NOT NULL REFERENCES so_transaction(id) ON DELETE CASCADE,
            line_no        INTEGER NOT NULL,
            item_id        INTEGER NOT NULL REFERENCES im_item(id),
            item_code      VARCHAR(30),
            item_name      VARCHAR(200),
            uom_id         INTEGER REFERENCES im_uom(id),
            qty_ordered    NUMERIC(20,6) NOT NULL,
            unit_price_fc  NUMERIC(18,4) NOT NULL DEFAULT 0,
            total_value_lc NUMERIC(18,4) NOT NULL DEFAULT 0,
            description    TEXT
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_so_transaction_detail_header ON so_transaction_detail(header_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_so_transaction_detail_item   ON so_transaction_detail(item_id)`);
    // ยกเลิกแบบมีเหตุผล (sql/so_transaction_reverse_to_draft.sql)
    await client.query(`
        ALTER TABLE so_transaction
            ADD COLUMN IF NOT EXISTS void_reason TEXT,
            ADD COLUMN IF NOT EXISTS voided_by   VARCHAR(100),
            ADD COLUMN IF NOT EXISTS voided_at   TIMESTAMPTZ`);
    // คิวผู้อนุมัติ (utils/docApproval.js)
    await client.query(`
        ALTER TABLE so_transaction
            ADD COLUMN IF NOT EXISTS approval_mode VARCHAR(10) DEFAULT 'ALL',
            ADD COLUMN IF NOT EXISTS submitted_at  TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS submitted_by  VARCHAR(100)`);
    // เลขที่/วันที่ใบสั่งซื้อของลูกค้า — ส่งต่อไปใบส่งสินค้า (IM) และใบแจ้งหนี้ (AR), พิมพ์ในแบบฟอร์ม
    await client.query(`
        ALTER TABLE so_transaction
            ADD COLUMN IF NOT EXISTS customer_po_no   VARCHAR(50),
            ADD COLUMN IF NOT EXISTS customer_po_date DATE`);
    // ราคารวม VAT / ส่วนลด % / VAT ต่อบรรทัด (user-approved 2026-10-31) — total_value_lc = หลังส่วนลด ก่อน VAT
    await ensureSoPriceColumns(client);
    // ระยะเครดิต (เดือน/วัน) ของใบสั่งขาย — ค่าเริ่มต้นจากลูกค้า แก้ได้ (แบบ AR/PO); ใบส่งสินค้าที่ดึงรายการใช้ค่านี้
    await client.query(`ALTER TABLE so_transaction ADD COLUMN IF NOT EXISTS credit_term_months INTEGER, ADD COLUMN IF NOT EXISTS credit_term_days INTEGER`);
};
// ระยะเครดิต: จำนวนเต็มไม่ติดลบ, ว่าง = null
const termInt = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
};
const saveSoCreditTerm = (client, id, header) => client.query(
    `UPDATE so_transaction SET credit_term_months=$1, credit_term_days=$2 WHERE id=$3`,
    [termInt(header.credit_term_months), termInt(header.credit_term_days), id]);

// บันทึกบรรทัด/ยอดรวม: helper ร่วมของใบสั่งใน utils/vatCalc.js (ใบเสนอราคาใช้ร่วม, qty = จำนวน)
const soLineValues = orderLineValues;
const saveSoTotals = (client, headerId, totalQty, amts, table = 'so_transaction') => saveOrderTotals(client, table, headerId, totalQty, amts);

// --- Fetch helpers ---
const fetchRowById = async (pool, id) => {
    // ต้องมี im_transaction_detail.ref_so_detail_id อยู่ก่อนเสมอ (คำนวณ qty_delivered ด้านล่าง) แม้ยังไม่มี endpoint
    // ฝั่ง IM ถูกเรียกเลยก็ตาม — เรียกทางเดียว (so ensure im ได้ แต่ im ensure so ต้องไม่เรียกกลับมาที่นี่ ป้องกัน
    // recursion) ดู ensureImTransactionTable ที่เรียก ensureSoTransactionTable ด้านเดียวสำหรับสร้างตาราง
    await ensureImTransactionTable(pool);
    // lazy require — เลี่ยง circular require ตอน module load (soQuoteTransactionController.js เอง require
    // soTransactionController.js ที่ระดับบนสุดของไฟล์อยู่แล้วสำหรับ ensureSoTransactionTable) — join ด้านล่างต้องมี
    // ตาราง quote_transaction อยู่ก่อนเสมอแม้ยังไม่มี endpoint ฝั่ง Quote ถูกเรียกเลยก็ตาม
    await require('./soQuoteTransactionController').ensureQuoteTransactionTable(pool);
    const hRes = await pool.query(`
        SELECT t.*,
               d.doc_code AS d_doc_code, d.doc_name_thai, d.doc_name_eng, d.is_auto_numbering,
               c.customer_code AS c_customer_code, c.customer_name_th AS c_customer_name_th,
               w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
               b.branch_code, b.branch_name_thai,
               qt.doc_no AS ref_quote_doc_no
        FROM so_transaction t
        JOIN sa_module_document d  ON d.id = t.doc_id
        LEFT JOIN ar_customer c    ON c.id = t.customer_id
        LEFT JOIN im_warehouse w   ON w.id = t.warehouse_id
        LEFT JOIN cd_branch b      ON b.id = t.branch_id
        LEFT JOIN quote_transaction qt ON qt.id = t.ref_quote_id
        WHERE t.id = $1`, [id]);
    if (hRes.rows.length === 0) return null;
    const dRes = await pool.query(`
        SELECT dt.*, u.uom_code, u.uom_name_th, u.uom_name_en,
               ${soDeliveredSql('dt')} AS qty_delivered,
               qh.id AS ref_quote_id, qh.doc_no AS ref_quote_doc_no
        FROM so_transaction_detail dt
        LEFT JOIN im_uom u ON u.id = dt.uom_id
        LEFT JOIN quote_transaction_detail qd ON qd.id = dt.ref_quote_detail_id
        LEFT JOIN quote_transaction qh ON qh.id = qd.header_id
        WHERE dt.header_id = $1 ORDER BY dt.line_no`, [id]);
    await ensureDocSalesperson(pool);
    const salespersons = await loadSalespersons(pool, 'so_transaction_salesperson', 'header_id', id);
    await DA.ensureDocApprovalSchema(pool);
    await ensureCreditSchema(pool);
    return {
        ...hRes.rows[0], details: dRes.rows, salespersons, approvals: await DA.loadApprovals(pool, KIND, Number(id)),
        credit_approvals: await loadCreditApprovals(pool, 'SO', Number(id)),
        // ใบมัดจำลูกค้า (AR 60) ที่อ้างอิงใบสั่งขายนี้ — เตือนตอนปิดถ้ายังมียอดคงเหลือ
        deposits: await fetchOrderDeposits(pool, 'ar', Number(id)),
    };
};

// --- GET list ---
const fetchRows = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureSoTransactionTable(client);
        const { status, customer_id, date_from, date_to, search, include_deleted } = req.query;
        let query = `
            SELECT t.id, t.doc_no, t.doc_date, t.status, t.customer_id, t.customer_code, t.customer_name_th,
                   cx.customer_name_en, to_jsonb(t)->>'customer_po_no' AS customer_po_no,
                   t.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                   t.total_qty, t.total_value_lc, t.total_amount_lc, t.due_date, t.description,
                   d.doc_code, d.doc_name_thai, d.doc_name_eng
            FROM so_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN im_warehouse w  ON w.id = t.warehouse_id
            LEFT JOIN ar_customer cx  ON cx.id = t.customer_id
            WHERE 1=1`;
        const params = [];
        let pi = 1;
        // include_deleted=1: ทุกสถานะรวมที่ลบแล้ว (หน้ารายการกรองสถานะเอง เลือกได้หลายสถานะ)
        if (status)      { params.push(status);      query += ` AND t.status = ${pi++}`; }
        else if (!['1', 'true'].includes(String(include_deleted || ''))) query += ` AND t.status <> 'Deleted'`; // ใบที่ลบแล้วแสดงเฉพาะเมื่อเลือกสถานะ Deleted
        if (customer_id) { params.push(customer_id);  query += ` AND t.customer_id = $${pi++}`; }
        if (date_from)   { params.push(date_from);    query += ` AND t.doc_date >= $${pi++}`; }
        if (date_to)     { params.push(date_to);      query += ` AND t.doc_date <= $${pi++}`; }
        if (search) {
            params.push(`%${search.toUpperCase()}%`);
            query += ` AND (UPPER(t.doc_no) LIKE $${pi} OR UPPER(COALESCE(t.customer_name_th,'')) LIKE $${pi})`;
            pi++;
        }
        query += ` ORDER BY t.doc_date DESC, t.id DESC`;
        const result = await client.query(query, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching so_transaction list:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// --- GET one ---
const fetchRow = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureSoTransactionTable(client);
        const data = await fetchRowById(req.dbPool, req.params.id);
        if (!data) return res.status(404).json({ message: 'Not found.' });
        Object.assign(data, await computeBlocks(client, req.params.id));
        data.reverse_history = await getReverseHistory(client, 'so_transaction', req.params.id);
        res.status(200).json(data);
    } catch (error) {
        console.error('Error fetching so_transaction row:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// --- 1. Create (always Draft — Approve is a separate explicit action) ---
const createTransaction = async (req, res) => {
    const { header, details } = req.body;
    await ensureDocSalesperson(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureSoTransactionTable(client);
        await require('./soQuoteTransactionController').ensureQuoteTransactionTable(client); // ต้องมี ref_quote_id/ref_quote_detail_id อยู่ก่อนเสมอ

        if (!header.customer_id) throw new Error('กรุณาระบุลูกค้า');
        if (!header.warehouse_id) throw new Error('กรุณาระบุคลังต้นทาง');
        if (!details || details.length === 0) throw new Error('ต้องมีรายการสั่งขายอย่างน้อย 1 รายการ');

        const customerRes = await client.query(`SELECT customer_code, customer_name_th FROM ar_customer WHERE id=$1`, [header.customer_id]);
        if (customerRes.rows.length === 0) throw new Error('ไม่พบลูกค้าที่ระบุ');
        const customer = customerRes.rows[0];

        const docTypeRes = await client.query(`SELECT doc_code FROM sa_module_document WHERE id=$1`, [header.doc_id]);
        if (docTypeRes.rows.length === 0) throw new Error('ไม่พบประเภทเอกสาร');
        const docCode = docTypeRes.rows[0].doc_code;

        let docNo = header.doc_no;
        if (!docNo || docNo === 'AUTO') {
            docNo = await generateDocNo(client, header.doc_id, header.doc_date, header.branch_id || null);
            if (!docNo) throw new Error('Auto numbering failed or manual doc_no required');
        }

        const hRes = await client.query(`
            INSERT INTO so_transaction
            (doc_id, doc_no, doc_code, doc_date, customer_id, customer_code, customer_name_th, warehouse_id,
             currency_id, currency_code, exchange_rate, due_date, description, ref_quote_id,
             dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, branch_id, created_by, updated_by, customer_po_no, customer_po_date, price_includes_vat)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$21,$22,$23,$24)
            RETURNING id
        `, [
            header.doc_id, docNo, docCode, header.doc_date, header.customer_id, customer.customer_code, customer.customer_name_th,
            header.warehouse_id, header.currency_id || null, header.currency_code || await getBaseCurrencyCode(client), header.exchange_rate || 1,
            header.due_date || null, header.description || null, header.ref_quote_id || null,
            header.dim1_id || null, header.dim2_id || null, header.dim3_id || null, header.dim4_id || null, header.dim5_id || null,
            header.branch_id || null, header.created_by || null,
            (header.customer_po_no || '').trim() || null, header.customer_po_date || null, header.price_includes_vat === true,
        ]);
        const headerId = hRes.rows[0].id;
        await saveSoCreditTerm(client, headerId, header);
        await normalizeSoLines(client, details);
        // ส่วนลดขั้นบันได + เงินของรายการ + ท้ายบิล (% และเงินสด) ปันเข้ารายการ — ยอดบรรทัดคิดจาก discount_amount
        applyOrderSalesDiscounts(header, details, d => d.qty_ordered);
        await saveOrderBillDiscount(client, 'so_transaction', headerId, header);

        // อ้างอิงบรรทัดใบเสนอราคา (ถ้ามี) — ตรวจคงเหลือที่แปลงได้ก่อนบันทึกทุกบรรทัด แล้วรีเฟรชสถานะ Quote ต้นทาง
        // ทั้งหมดที่ถูกอ้างอิงหลังบันทึกครบ — มิเรอร์ poTransactionController.js:createTransaction ทุกประการ
        const { validateQuoteConvertibleQty, refreshQuoteStatus } = require('./soQuoteTransactionController');
        const { copyAttachmentsToEntity } = require('../sa/saAttachmentController');
        const dbName = req.header('X-Database-Name');
        const affectedQuoteIds = new Set();
        let lineNo = 1, totalQty = 0;
        const amts = [];
        for (const d of details) {
            const qty = Number(d.qty_ordered) || 0;
            const price = Number(d.unit_price_fc) || 0;
            const { vatType, vatRate, discountPercent, amt } = soLineValues(d, header);
            totalQty += qty;
            amts.push(amt);
            if (d.ref_quote_detail_id) {
                const { quoteTransactionId } = await validateQuoteConvertibleQty(client, { refQuoteDetailId: d.ref_quote_detail_id, requestedQty: qty, uomId: d.uom_id });
                affectedQuoteIds.add(quoteTransactionId);
            }
            const newDetailRes = await client.query(`
                INSERT INTO so_transaction_detail
                (header_id, line_no, item_id, item_code, item_name, uom_id, qty_ordered, unit_price_fc, total_value_lc, description, ref_quote_detail_id,
                 discount_percent, vat_type, vat_rate, discount_text, line_discount_amount, bill_discount_amount, discount_amount, conversion_factor)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
                RETURNING id
            `, [headerId, lineNo++, d.item_id, d.item_code || null, d.item_name || null, d.uom_id || null,
                qty, price, amt.netLc, d.description || null, d.ref_quote_detail_id || null, discountPercent, vatType, vatRate,
                ...orderDiscountParams(d), d.conversion_factor ?? 1]);
            if (d.ref_quote_detail_id) {
                await copyAttachmentsToEntity(client, {
                    dbName, sourceModule: 'quote_transaction_detail', sourceEntityId: d.ref_quote_detail_id,
                    targetModule: 'so_transaction_detail', targetEntityId: newDetailRes.rows[0].id,
                    uploadedBy: header.created_by || null,
                });
            }
        }
        await saveSoTotals(client, headerId, totalQty, amts);
        await saveDocSalespersons(client, 'so_transaction_salesperson', 'header_id', headerId, req.body.salespersons);
        for (const quoteId of affectedQuoteIds) { await refreshQuoteStatus(client, quoteId); }

        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, headerId);
        res.status(201).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error creating so_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// --- 2. Update (Draft only — full header+lines replace, mirrors po_transaction's updateTransaction) ---
const updateTransaction = async (req, res) => {
    const { id } = req.params;
    const { header, details } = req.body;
    await ensureDocSalesperson(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await require('./soQuoteTransactionController').ensureQuoteTransactionTable(client);
        await ensureCreditSchema(client);
        const existing = await client.query(`SELECT status, credit_status FROM so_transaction WHERE id=$1`, [id]);
        if (existing.rows.length === 0) throw new Error('Not found');
        if (!['Draft', 'Rejected'].includes(existing.rows[0].status)) throw new Error('แก้ไขได้เฉพาะเอกสาร Draft หรือ Rejected เท่านั้น');
        if (existing.rows[0].credit_status === 'Pending') throw new Error('เอกสารนี้อยู่ระหว่างรออนุมัติเกินวงเงินเครดิต แก้ไขไม่ได้ — ถอนคำขอก่อน');

        if (!header.customer_id) throw new Error('กรุณาระบุลูกค้า');
        if (!header.warehouse_id) throw new Error('กรุณาระบุคลังต้นทาง');
        if (!details || details.length === 0) throw new Error('ต้องมีรายการสั่งขายอย่างน้อย 1 รายการ');

        const customerRes = await client.query(`SELECT customer_code, customer_name_th FROM ar_customer WHERE id=$1`, [header.customer_id]);
        if (customerRes.rows.length === 0) throw new Error('ไม่พบลูกค้าที่ระบุ');
        const customer = customerRes.rows[0];

        await client.query(`
            UPDATE so_transaction SET
                doc_date=$1, customer_id=$2, customer_code=$3, customer_name_th=$4, warehouse_id=$5,
                currency_id=$6, currency_code=$7, exchange_rate=$8, due_date=$9, description=$10,
                dim1_id=$11, dim2_id=$12, dim3_id=$13, dim4_id=$14, dim5_id=$15, branch_id=$16,
                updated_by=$17, updated_at=NOW(), customer_po_no=$19, customer_po_date=$20, price_includes_vat=$21, ref_quote_id=$22
            WHERE id=$18
        `, [
            header.doc_date, header.customer_id, customer.customer_code, customer.customer_name_th, header.warehouse_id,
            header.currency_id || null, header.currency_code || await getBaseCurrencyCode(client), header.exchange_rate || 1,
            header.due_date || null, header.description || null,
            header.dim1_id || null, header.dim2_id || null, header.dim3_id || null, header.dim4_id || null, header.dim5_id || null,
            header.branch_id || null, header.updated_by || null, id,
            (header.customer_po_no || '').trim() || null, header.customer_po_date || null, header.price_includes_vat === true, header.ref_quote_id || null,
        ]);
        await saveSoCreditTerm(client, id, header);

        await normalizeSoLines(client, details);
        applyOrderSalesDiscounts(header, details, d => d.qty_ordered);
        await saveOrderBillDiscount(client, 'so_transaction', id, header);

        const { validateQuoteConvertibleQty, refreshQuoteStatus } = require('./soQuoteTransactionController');
        const affectedQuoteIds = new Set();
        const oldQuoteLines = await client.query(`SELECT DISTINCT qtd.header_id FROM so_transaction_detail sod
            JOIN quote_transaction_detail qtd ON qtd.id = sod.ref_quote_detail_id WHERE sod.header_id=$1`, [id]);
        for (const r of oldQuoteLines.rows) affectedQuoteIds.add(r.header_id);

        // แก้ไขบรรทัดแบบ diff (UPDATE ของเดิม / INSERT ใหม่ / DELETE ที่ถูกลบ) แทนการ DELETE ทั้งหมดแล้ว INSERT ใหม่
        // ทุกครั้ง — มิเรอร์ po_transaction_detail ทุกประการ (ดู comment เดียวกันที่นั่น)
        const { copyAttachmentsToEntity, deleteAttachmentsForEntities } = require('../sa/saAttachmentController');
        const dbName = req.header('X-Database-Name');

        const existingIdsRes = await client.query(`SELECT id FROM so_transaction_detail WHERE header_id=$1`, [id]);
        const existingIds = new Set(existingIdsRes.rows.map(r => r.id));
        const incomingIds = new Set(details.filter(d => d.id).map(d => d.id));
        const removedIds = [...existingIds].filter(x => !incomingIds.has(x));

        if (removedIds.length > 0) {
            await deleteAttachmentsForEntities(client, 'so_transaction_detail', removedIds);
            await client.query(`DELETE FROM so_transaction_detail WHERE id = ANY($1::int[])`, [removedIds]);
        }

        let lineNo = 1, totalQty = 0;
        const amts = [];
        for (const d of details) {
            const qty = Number(d.qty_ordered) || 0;
            const price = Number(d.unit_price_fc) || 0;
            const { vatType, vatRate, discountPercent, amt } = soLineValues(d, header);
            const value = amt.netLc;
            totalQty += qty;
            amts.push(amt);
            if (d.ref_quote_detail_id) {
                const { quoteTransactionId } = await validateQuoteConvertibleQty(client, { refQuoteDetailId: d.ref_quote_detail_id, requestedQty: qty, uomId: d.uom_id });
                affectedQuoteIds.add(quoteTransactionId);
            }
            if (d.id && existingIds.has(d.id)) {
                await client.query(`
                    UPDATE so_transaction_detail SET
                        line_no=$1, item_id=$2, item_code=$3, item_name=$4, uom_id=$5, qty_ordered=$6,
                        unit_price_fc=$7, total_value_lc=$8, description=$9, ref_quote_detail_id=$10,
                        discount_percent=$12, vat_type=$13, vat_rate=$14,
                        discount_text=$15, line_discount_amount=$16, bill_discount_amount=$17, discount_amount=$18, conversion_factor=$19
                    WHERE id=$11
                `, [lineNo++, d.item_id, d.item_code || null, d.item_name || null, d.uom_id || null,
                    qty, price, value, d.description || null, d.ref_quote_detail_id || null, d.id, discountPercent, vatType, vatRate,
                    ...orderDiscountParams(d), d.conversion_factor ?? 1]);
            } else {
                const newDetailRes = await client.query(`
                    INSERT INTO so_transaction_detail
                    (header_id, line_no, item_id, item_code, item_name, uom_id, qty_ordered, unit_price_fc, total_value_lc, description, ref_quote_detail_id,
                     discount_percent, vat_type, vat_rate, discount_text, line_discount_amount, bill_discount_amount, discount_amount, conversion_factor)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
                    RETURNING id
                `, [id, lineNo++, d.item_id, d.item_code || null, d.item_name || null, d.uom_id || null,
                    qty, price, value, d.description || null, d.ref_quote_detail_id || null, discountPercent, vatType, vatRate,
                    ...orderDiscountParams(d), d.conversion_factor ?? 1]);
                if (d.ref_quote_detail_id) {
                    await copyAttachmentsToEntity(client, {
                        dbName, sourceModule: 'quote_transaction_detail', sourceEntityId: d.ref_quote_detail_id,
                        targetModule: 'so_transaction_detail', targetEntityId: newDetailRes.rows[0].id,
                        uploadedBy: header.updated_by || null,
                    });
                }
            }
        }
        await saveSoTotals(client, id, totalQty, amts);
        await saveDocSalespersons(client, 'so_transaction_salesperson', 'header_id', id, req.body.salespersons);
        for (const quoteId of affectedQuoteIds) { await refreshQuoteStatus(client, quoteId); }

        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, id);
        res.status(200).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error updating so_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// --- 3. ส่งอนุมัติ / อนุมัติ / ปฏิเสธ (คิวผู้อนุมัติของเมนู — utils/docApproval.js) ---
// งานในคิวที่ล็อกแถวแล้ว: work(client, t, ctx) — error มี status ใช้เป็นรหัสตอบกลับ
const approvalAction = (label, work) => async (req, res) => {
    const { id } = req.params;
    const ctx = {
        userId: Number(req.headers.userid) || null, userName: req.headers.username || null,
        menuId: req.body?.menu_id, remarks: req.body?.remarks,
    };
    await DA.ensureDocApprovalSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureSoTransactionTable(client);
        const t = (await client.query(`SELECT * FROM so_transaction WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!t) throw DA.httpErr(404, 'Not found');
        await work(client, t, ctx);
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error(`Error ${label} so_transaction:`, error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

const markApproved = (client, id, userName) => client.query(`
    UPDATE so_transaction SET status='Approved', approved_at=NOW(), approved_by=$1, updated_by=$1, updated_at=NOW()
     WHERE id=$2`, [userName, id]);

// Draft/Rejected -> Submitted (ไม่มีผู้อนุมัติ + เมนูตั้ง "ให้ผ่าน" -> Approved ทันที)
const submitTransaction = approvalAction('submitting', async (client, t, { menuId, userName }) => {
    if (!['Draft', 'Rejected'].includes(t.status)) throw DA.httpErr(400, 'ส่งอนุมัติได้เฉพาะเอกสาร Draft หรือ Rejected เท่านั้น');
    // วงเงินเครดิตลูกค้า (user-approved 2026-10-30): เกินวงเงินและยังไม่ได้รับอนุมัติที่ครอบคลุมยอดนี้ = ส่งอนุมัติไม่ได้
    // ต้องขออนุมัติเกินวงเงินก่อน (utils/creditCheck.js — กลไกเดียวกับใบแจ้งหนี้/ใบส่งสินค้า)
    await ensureCreditSchema(client);
    const lines = (await client.query(`SELECT qty_ordered, unit_price_fc, discount_percent, discount_amount, vat_type, vat_rate
        FROM so_transaction_detail WHERE header_id=$1`, [t.id])).rows;
    await assertCreditForPost(client, { customerId: t.customer_id, amount: soDocAmount(lines, t.exchange_rate, t.price_includes_vat), row: t, actionTh: 'ส่งอนุมัติ' });
    const q = await DA.buildQueue(client, { kind: KIND, recordId: t.id, menuId, docCode: t.doc_code });
    await client.query(`
        UPDATE so_transaction SET status='Submitted', approval_mode=$1, submitted_at=NOW(), submitted_by=$2,
               updated_by=$2, updated_at=NOW() WHERE id=$3`, [q.mode, userName, t.id]);
    if (q.count === 0) await markApproved(client, t.id, userName);
});

// Submitted -> Approved เมื่ออนุมัติครบ (หรือคนใดคนหนึ่งถ้า ANY)
const approveTransaction = approvalAction('approving', async (client, t, { userId, userName, remarks }) => {
    if (t.status !== 'Submitted') throw DA.httpErr(400, 'อนุมัติได้เฉพาะเอกสารที่ส่งอนุมัติแล้ว (Submitted) เท่านั้น');
    const done = await DA.approveStep(client, { kind: KIND, recordId: t.id, userId, mode: t.approval_mode, remarks });
    if (done) await markApproved(client, t.id, userName);
});

// Submitted -> Rejected (แก้ไขแล้วส่งใหม่ได้)
const rejectTransaction = approvalAction('rejecting', async (client, t, { userId, userName, remarks }) => {
    if (t.status !== 'Submitted') throw DA.httpErr(400, 'ปฏิเสธได้เฉพาะเอกสารที่ส่งอนุมัติแล้ว (Submitted) เท่านั้น');
    await DA.rejectStep(client, { kind: KIND, recordId: t.id, userId, remarks });
    await client.query(`UPDATE so_transaction SET status='Rejected', updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, t.id]);
});

// GET /so_transaction/my_pending — ใบสั่งขายที่ถึงคิวผู้ใช้นี้อนุมัติ (กระดิ่งหน้า Home)
const fetchMyPending = async (req, res) => {
    const userId = Number(req.headers.userid);
    if (!userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    try {
        await DA.ensureDocApprovalSchema(req.dbPool);
        const client = await req.dbPool.connect();
        try { await ensureSoTransactionTable(client); } finally { client.release(); }
        const r = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.customer_name_th, t.description, t.total_value_lc, t.submitted_by
              FROM so_transaction t
             WHERE t.status = 'Submitted' AND ${DA.myTurnSql('t', '$1', '$2')}
             ORDER BY t.doc_date DESC, t.id DESC`, [KIND, userId]);
        res.status(200).json(r.rows);
    } catch (error) {
        console.error('Error fetching so_transaction my_pending:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- Close (Approved/PartiallyDelivered/FullyDelivered -> Closed — ไม่ต้องส่งครบ) ---
// ปรับ 2026-12-04 (project_so_redesign ข้อ 7-8, มิเรอร์ PO closePoInTx):
//   - ใบที่ยังค้างส่งต้องใส่เหตุผล (ส่งครบไม่ต้อง) — บันทึกใน sa_document_reverse_log (to_status 'Closed') ทุกครั้ง
//   - ใบที่มีใบส่งสินค้าร่าง/รออนุมัติอ้างอิงอยู่ ปิดไม่ได้ (ปิดแล้วใบส่งร่างนั้นจะโพสต์ไม่ได้)
//   - มัดจำคงเหลือที่ยังไม่ได้หัก: เตือนแต่ปิดได้ (คืน/ตัดใบมัดจำเองภายหลัง) — คืน deposit_balance_lc/deposit_docs ในผล
const draftDlnDocsOf = async (client, id) => (await client.query(`
    SELECT string_agg(DISTINCT imt.doc_no, ', ') AS docs
      FROM im_transaction_detail imd
      JOIN im_transaction imt ON imt.id = imd.header_id
      JOIN so_transaction_detail sod ON sod.id = imd.ref_so_detail_id
     WHERE sod.header_id = $1 AND imt.status NOT IN ('Posted', 'Received', 'Delivered', 'Void', 'Deleted')`, [id])).rows[0].docs;

const soOutstandingOf = async (client, id) => (await client.query(`
    SELECT COALESCE(SUM(GREATEST(sod.qty_ordered - ${soDeliveredSql('sod')}, 0) * sod.conversion_factor), 0)::float8 AS base_qty,
           COALESCE(SUM(ROUND(GREATEST(sod.qty_ordered - ${soDeliveredSql('sod')}, 0) * ${netUnitPriceSql('sod.unit_price_fc', 'sod', 't')}, 2)), 0)::float8 AS value_fc
      FROM so_transaction_detail sod JOIN so_transaction t ON t.id = sod.header_id
     WHERE sod.header_id = $1`, [id])).rows[0];

// มัดจำคงเหลือ (ใบมัดจำ AR ที่ยังไม่ถูกหักหมด) ของใบสั่งขาย
const soDepositOpen = async (db, id) => {
    const deps = (await fetchOrderDeposits(db, 'ar', Number(id))).filter(d => Number(d.balance_amount_lc) > 0.005 && d.status !== 'Draft');
    return { deposit_balance_lc: Math.round(deps.reduce((a, d) => a + Number(d.balance_amount_lc), 0) * 100) / 100, deposit_docs: deps.map(d => d.doc_no).join(', ') || null };
};

const closeSoInTx = async (client, id, { reason, userName, userId }) => {
    const t = (await client.query(`SELECT id, doc_no, status FROM so_transaction WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!t) return { ok: false, code: 'NOT_FOUND', message: 'ไม่พบใบสั่งขาย' };
    const base = { id: t.id, doc_no: t.doc_no };
    if (!['Approved', 'PartiallyDelivered', 'FullyDelivered'].includes(t.status)) {
        return { ...base, ok: false, code: 'STATUS', message: `ปิดได้เฉพาะใบสั่งขายที่อนุมัติแล้ว/ส่งบางส่วน/ส่งครบ (สถานะปัจจุบัน ${t.status})` };
    }
    const drafts = await draftDlnDocsOf(client, id);
    if (drafts) {
        return { ...base, ok: false, code: 'DRAFT_DLN', ref: drafts, message: `มีใบส่งสินค้าร่างอ้างอิงอยู่ (${drafts}) โพสต์หรือลบใบส่งก่อนจึงปิดได้` };
    }
    const out = await soOutstandingOf(client, id);
    const hasOutstanding = Number(out.base_qty) > 0.0000001;
    const why = String(reason || '').trim();
    if (hasOutstanding && !why) {
        return { ...base, ok: false, code: 'REASON_REQUIRED', message: 'ใบสั่งขายยังค้างส่ง ต้องระบุเหตุผลการปิด', outstanding_value_fc: out.value_fc };
    }
    const dep = await soDepositOpen(client, id);
    await client.query(`UPDATE so_transaction SET status='Closed', updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, id]);
    await logReverse(client, {
        sysModule: '41', tableName: 'so_transaction', recordId: Number(id), docNo: t.doc_no,
        fromStatus: t.status, toStatus: 'Closed', reason: why || 'ส่งครบ / Fully delivered', userId,
    });
    return { ...base, ok: true, from_status: t.status, outstanding_value_fc: out.value_fc, reason: why || null, ...dep };
};

const closeTransaction = async (req, res) => {
    const { id } = req.params;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const r = await closeSoInTx(client, id, { reason: reasonOf(req), userName: req.headers.username || null, userId: userIdOf(req) });
        if (!r.ok) {
            await client.query('ROLLBACK');
            return sendErr(res, r.code === 'NOT_FOUND' ? 404 : 400, r.message, { code: r.code, ref: r.ref });
        }
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error closing so_transaction:', error);
        sendErr(res, 500, error.message || 'Internal server error');
    } finally { client.release(); }
};

// --- ถอย / ยกเลิก / ลบ: เงื่อนไข ---
// เอกสารใบส่งสินค้าที่อ้างอิง (ทุกสถานะยกเว้น Void/Deleted — รวมร่าง เพราะแก้ร่างใบสั่งขายจะสร้างบรรทัดใหม่)
const refDocsOf = async (client, id) => (await client.query(`
    SELECT string_agg(DISTINCT imt.doc_no, ', ') AS docs FROM im_transaction imt
     WHERE imt.status NOT IN ('Void', 'Deleted')
       AND (imt.ref_so_id = $1 OR EXISTS (
            SELECT 1 FROM im_transaction_detail imd JOIN so_transaction_detail d ON d.id = imd.ref_so_detail_id
             WHERE imd.header_id = imt.id AND d.header_id = $1))`, [id])).rows[0].docs;

const computeBlocks = async (client, id) => {
    const t = (await client.query(`SELECT status FROM so_transaction WHERE id = $1`, [id])).rows[0];
    if (!t) return {};
    const refs = await refDocsOf(client, id);
    const voided = blk('VOIDED', 'ใบสั่งขายนี้ถูกยกเลิกหรือลบแล้ว');
    const refBlock = refs
        ? blk('REF_DOCS', `มีใบส่งสินค้าอ้างอิงใบสั่งขายนี้ (${refs}) ต้องถอยและลบเอกสารเหล่านั้นก่อน`, refs)
        : null;
    const out = { reverse_block: null, void_block: null, delete_block: null };
    switch (t.status) {
        case 'Submitted': out.void_block = blk('NOT_APPROVED', 'ใบสั่งขายที่รออนุมัติให้ถอยเป็นร่างแล้วลบแทนการยกเลิก'); break;
        case 'Approved': out.reverse_block = refBlock; out.void_block = refBlock; break;
        case 'Closed':
            out.void_block = blk('NOT_APPROVED', 'ใบสั่งขายที่ปิดแล้วยกเลิกไม่ได้ ถอยการปิดก่อน');
            break;
        case 'PartiallyDelivered':
        case 'FullyDelivered':
            out.reverse_block = blk('REF_DOCS', `มีใบส่งสินค้าอ้างอิงแล้ว (${refs || '-'}) ถอยใบส่งสินค้าก่อน หรือปิดใบสั่งขายแทน`, refs);
            out.void_block = out.reverse_block;
            break;
        case 'Draft':
        case 'Rejected':
            out.reverse_block = blk('NOT_REVERSIBLE', 'ถอยได้เฉพาะใบสั่งขายที่ส่งอนุมัติ อนุมัติแล้ว หรือปิดแล้ว');
            out.void_block = blk('NOT_POSTED', 'ใบสั่งขายที่ยังไม่อนุมัติให้ลบแทนการยกเลิก');
            break;
        default: out.reverse_block = voided; out.void_block = voided;
    }
    if (!['Draft', 'Rejected'].includes(t.status)) {
        out.delete_block = ['Void', 'Deleted'].includes(t.status)
            ? voided : blk('NOT_DRAFT', 'ลบได้เฉพาะร่างหรือใบที่ถูกปฏิเสธ ใบที่ส่งอนุมัติแล้วต้องถอยเป็นร่างก่อน');
    }
    return out;
};

// ต้นทางที่บรรทัดของใบนี้แปลงมา — คำนวณสถานะใหม่หลังยกเลิก/ลบ (จำนวนที่แปลงแล้วไม่นับใบ Void/Deleted)
const refreshSources = async (client, id) => {
    const { refreshQuoteStatus } = require('./soQuoteTransactionController');
    const r = await client.query(`
        SELECT DISTINCT s.header_id FROM so_transaction_detail d JOIN quote_transaction_detail s ON s.id = d.ref_quote_detail_id
         WHERE d.header_id = $1`, [id]);
    for (const x of r.rows) await refreshQuoteStatus(client, x.header_id);
};

const lockedAction = async (req, res, kind, label, work) => {
    const { id } = req.params;
    const reason = reasonOf(req);
    if (!reason) return sendErr(res, 400, `กรุณาระบุเหตุผล${label}`);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureSoTransactionTable(client);
        const t = (await client.query(`SELECT * FROM so_transaction WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!t) { await client.query('ROLLBACK'); return sendErr(res, 404, 'Not found'); }
        const b = (await computeBlocks(client, id))[kind];
        if (b) { await client.query('ROLLBACK'); return sendErr(res, 400, b.message, { code: b.code, ref: b.ref }); }
        const userName = req.headers.username || null;
        const toStatus = await work(client, t, { reason, userName });
        await logReverse(client, {
            sysModule: '41', tableName: 'so_transaction', recordId: Number(id), docNo: t.doc_no,
            fromStatus: t.status, toStatus, reason, userId: userIdOf(req),
        });
        await client.query('COMMIT');
        if (toStatus === 'Deleted') return res.status(200).json({ message: 'Deleted' });
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        console.error(`Error ${kind} so_transaction:`, error);
        sendErr(res, 500, error.message || 'Internal server error');
    } finally { client.release(); }
};

// --- 5. ถอย (ต้องมีเหตุผล) ---
// Submitted / Approved -> Draft: ยังไม่มีใบส่งสินค้าอ้างอิง ผู้อนุมัติที่ยังไม่ตัดสินถูกข้าม แก้ไขแล้วส่งอนุมัติใหม่ได้ด้วยเลขที่เดิม
// Closed -> เปิดใหม่: สถานะคำนวณจากใบส่งสินค้าที่อ้างอิง (Approved / PartiallyDelivered / FullyDelivered)
const reverseTransaction = (req, res) => lockedAction(req, res, 'reverse_block', 'การถอยเอกสาร', async (client, t, { userName }) => {
    if (['Submitted', 'Approved'].includes(t.status)) {
        await DA.ensureDocApprovalSchema(client);
        await DA.skipPending(client, KIND, t.id);
        await client.query(`
            UPDATE so_transaction SET status='Draft', approved_at=NULL, approved_by=NULL, submitted_at=NULL, submitted_by=NULL,
                   updated_by=$1, updated_at=NOW()
             WHERE id=$2`, [userName, t.id]);
        return 'Draft';
    }
    await client.query(`UPDATE so_transaction SET status='Approved', updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, t.id]);
    await refreshSoStatus(client, t.id);
    return (await client.query(`SELECT status FROM so_transaction WHERE id=$1`, [t.id])).rows[0].status;
});

// --- 6. ยกเลิก (Approved เท่านั้น ต้องมีเหตุผล — บล็อกถ้ามีใบส่งสินค้าอ้างอิง) ---
const voidTransaction = (req, res) => lockedAction(req, res, 'void_block', 'การยกเลิก', async (client, t, { reason, userName }) => {
    await client.query(`
        UPDATE so_transaction SET status='Void', void_reason=$1, voided_by=$2, voided_at=NOW(), updated_by=$2, updated_at=NOW()
         WHERE id=$3`, [reason, userName, t.id]);
    await refreshSources(client, t.id);
    return 'Void';
});

// --- 7. ลบ (Draft เท่านั้น ต้องมีเหตุผล — เก็บไว้ด้วยสถานะ Deleted ตรวจสอบได้แต่นำกลับมาใช้ไม่ได้) ---
const deleteTransaction = (req, res) => lockedAction(req, res, 'delete_block', 'การลบ', async (client, t, { userName }) => {
    await client.query(`UPDATE so_transaction SET status='Deleted', updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, t.id]);
    await refreshSources(client, t.id);
    return 'Deleted';
});

// GET /so_transaction/deliverable_lines?customer_id=&search= — SO ที่ Approved/PartiallyDelivered ของลูกค้านี้
// พร้อมจำนวนคงเหลือที่ส่งได้ต่อบรรทัด ใช้โดย document picker ในหน้าจอ DLN (อ้างอิง SO) — สูตรเดียวกับ
// validateSoDeliverableQty เพื่อให้ตัวเลขที่ผู้ใช้เห็นตอนเลือกตรงกับที่ระบบจะยอมให้ Post จริง
const fetchDeliverableLines = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureSoTransactionTable(client);
        await ensureImTransactionTable(client); // ต้องมี ref_so_detail_id อยู่ก่อนเสมอ (ดู fetchRowById)
        const { customer_id, search } = req.query;
        let query = `
            SELECT t.id AS header_id, t.doc_no, t.doc_date, t.status, t.currency_code, t.exchange_rate,
                   t.customer_po_no, to_char(t.customer_po_date, 'YYYY-MM-DD') AS customer_po_date,
                   dt.id AS detail_id, dt.line_no, dt.item_id, dt.item_code, dt.item_name, dt.uom_id, dt.qty_ordered, dt.unit_price_fc,
                   dt.discount_percent, dt.vat_type, dt.vat_rate, t.price_includes_vat,
                   -- ราคาหลังส่วนลด ก่อน VAT — ใบส่งสินค้าใช้เตือนเมื่อราคาขายต่างจากใบสั่งขาย
                   ${netUnitPriceSql('dt.unit_price_fc', 'dt', 't')} AS net_unit_price_fc,
                   u.uom_code, u.uom_name_th, u.uom_name_en, dt.conversion_factor,
                   ${soDeliveredSql('dt')} AS qty_delivered
            FROM so_transaction_detail dt
            JOIN so_transaction t ON t.id = dt.header_id
            LEFT JOIN im_uom u ON u.id = dt.uom_id
            WHERE t.status IN ('Approved', 'PartiallyDelivered')`;
        const params = [];
        let pi = 1;
        if (customer_id) { params.push(customer_id); query += ` AND t.customer_id = $${pi++}`; }
        if (search) { params.push(`%${search.toUpperCase()}%`); query += ` AND UPPER(t.doc_no) LIKE $${pi++}`; }
        query += ` ORDER BY t.doc_date DESC, t.id DESC, dt.line_no`;
        const result = await client.query(query, params);
        const lines = result.rows
            .map(r => ({ ...r, qty_remaining: Number(r.qty_ordered) - Number(r.qty_delivered) }))
            .filter(r => r.qty_remaining > 0.0001);
        res.status(200).json(lines);
    } catch (error) {
        console.error('Error fetching so_transaction deliverable_lines:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// --- Cross-module helpers, called from imTransactionController.js's DLN posting path ---

// ตรวจสอบว่าจำนวนที่จะส่ง (ต่อบรรทัด DLN ที่อ้างอิง ref_so_detail_id) ไม่เกินจำนวนคงเหลือที่ส่งได้ของบรรทัด SO ต้นฉบับ
// เอกสาร SO หนึ่งบรรทัดอาจถูกส่งหลายครั้ง (คนละใบ DLN) คงเหลือคำนวณจากผลรวมการส่งที่ Posted/Delivered แล้วเท่านั้น —
// มิเรอร์ validatePoReceivableQty ใน poTransactionController.js ทุกประการ
// requestedQty = จำนวนหน่วยหลักที่ส่ง, uomId/uomQty = หน่วย/จำนวนตามหน่วยของบรรทัด IM — เทียบเป็นหน่วยของบรรทัด SO
// (หน่วยเดียวกันใช้ uomQty ตรงตัว ไม่งั้นแปลงจากหน่วยหลักด้วยอัตราของบรรทัด SO)
const validateSoDeliverableQty = async (client, { refSoDetailId, requestedQty, uomId, uomQty, customerId, currencyCode }) => {
    const origRes = await client.query(`
        SELECT sod.qty_ordered, sod.item_code, sod.header_id, so.customer_id, so.status AS so_status, so.doc_no,
               sod.uom_id, sod.conversion_factor, ${soDeliveredSql('sod')} AS delivered,
               COALESCE(so.currency_code, ${BASE_CURRENCY_CODE_SQL}) AS currency_code
        FROM so_transaction_detail sod JOIN so_transaction so ON so.id = sod.header_id
        WHERE sod.id = $1
    `, [refSoDetailId]);
    if (origRes.rows.length === 0) throw new Error('ไม่พบรายการใบสั่งขายต้นฉบับที่อ้างอิง');
    const orig = origRes.rows[0];
    if (!['Approved', 'PartiallyDelivered'].includes(orig.so_status)) {
        throw new Error(`ใบสั่งขาย ${orig.item_code} ต้องอยู่สถานะ Approved หรือ PartiallyDelivered เท่านั้นจึงจะส่งสินค้าเพิ่มได้`);
    }
    if (Number(orig.customer_id) !== Number(customerId)) {
        throw new Error('ลูกค้าของใบส่งสินค้าต้องตรงกับลูกค้าของใบสั่งขายที่อ้างอิง');
    }
    // ราคาที่ดึงจาก SO เป็นสกุลเงินของ SO — ใบส่งสินค้าต้องเป็นสกุลเงินเดียวกัน
    if (currencyCode && orig.currency_code !== currencyCode) {
        throw new Error(`สกุลเงินของใบส่งสินค้า (${currencyCode}) ต้องตรงกับใบสั่งขาย ${orig.doc_no} (${orig.currency_code})`);
    }
    // จำนวนที่ส่งแล้วนับรวมบรรทัดนี้เอง (โพสต์อยู่ในทรานแซกชันเดียวกัน — สถานะยังไม่ Posted จึงยังไม่ถูกนับ)
    const sameUnit = uomQty != null && Number(uomId || 0) === Number(orig.uom_id || 0);
    const factor = Number(orig.conversion_factor) || 1;
    const requested = sameUnit ? Math.abs(Number(uomQty)) : Math.abs(Number(requestedQty) || 0) / factor;
    const remaining = Number(orig.qty_ordered) - Number(orig.delivered);
    if (requested > remaining + 1e-6) {
        throw new Error(`จำนวนที่ส่งเกินกว่าคงเหลือที่สั่งขายของ ${orig.item_code} (คงเหลือส่งได้ ${remaining})`);
    }
    return { soTransactionId: orig.header_id };
};

// เรียกหลัง DLN Post สำเร็จ (บรรทัดที่อ้างอิง SO) ในทรานแซกชันเดียวกัน — คำนวณสถานะ SO ใหม่จากผลรวมจำนวนที่ส่งแล้ว
// เทียบกับจำนวนที่สั่งทั้งหมด ไม่แตะสถานะ Closed/Void (ถือว่าเป็นการตัดสินใจของคนแล้ว ไม่ควรถูก auto-flip กลับ) —
// มิเรอร์ refreshPoStatus ใน poTransactionController.js ทุกประการ
const refreshSoStatus = async (client, soTransactionId) => {
    const statusRes = await client.query(`SELECT status FROM so_transaction WHERE id=$1 FOR UPDATE`, [soTransactionId]);
    if (statusRes.rows.length === 0) return;
    if (!['Approved', 'PartiallyDelivered', 'FullyDelivered'].includes(statusRes.rows[0].status)) return;

    const sumRes = await client.query(`
        SELECT
            -- เทียบเป็นหน่วยหลัก (จำนวนของแต่ละบรรทัด × อัตราแปลง) เพราะบรรทัดต่างหน่วยกันรวมกันตรงๆ ไม่ได้
            COALESCE(SUM(sod.qty_ordered * sod.conversion_factor), 0) AS ordered,
            COALESCE(SUM(${soDeliveredSql('sod')} * sod.conversion_factor), 0) AS delivered
        FROM so_transaction_detail sod WHERE sod.header_id = $1
    `, [soTransactionId]);
    const { ordered, delivered } = sumRes.rows[0];
    // FullyDelivered is distinct from Approved (all qty out, but user hasn't clicked Close yet) — the UI uses this to
    // prompt "ready to close" without auto-closing (Close stays a deliberate action, mirrors po_transaction/im_stock_count)
    let newStatus = 'Approved';
    if (Number(delivered) > 0) {
        newStatus = Number(delivered) < Number(ordered) ? 'PartiallyDelivered' : 'FullyDelivered';
    }
    await client.query(`UPDATE so_transaction SET status=$1, updated_at=NOW() WHERE id=$2`, [newStatus, soTransactionId]);
};

module.exports = {
    ensureSoTransactionTable,
    fetchRows, fetchRow, fetchRowById, fetchDeliverableLines,
    createTransaction, updateTransaction, submitTransaction, approveTransaction, rejectTransaction, fetchMyPending,
    closeTransaction, closeSoInTx, soDepositOpen, voidTransaction, deleteTransaction, reverseTransaction,
    validateSoDeliverableQty, refreshSoStatus, soLineValues, saveSoTotals,
};
