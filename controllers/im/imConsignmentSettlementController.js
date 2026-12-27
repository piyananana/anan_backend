// controllers/im/imConsignmentSettlementController.js
// Consignment Settlement — แปลงยอดขายสินค้าฝากขาย (sys_doc_type='13') ที่ขายออกไปแล้วแต่ยังไม่ตั้งหนี้ ให้เป็น
// ใบตั้งหนี้ AP จริง (ก้อนเดียวต่อผู้ฝากขาย ต่อการ settle 1 ครั้ง):
//   Dr เจ้าหนี้ฝากขาย (ต้นทุนที่ขาย) + Dr ภาษีซื้อ / Cr เจ้าหนี้การค้า
// IM ส่วน 4 (user-approved 2026-12-03):
//   - ชั้นต้นทุนจำใบรับฝากขาย (im_stock_layer.consign_receipt_id) — การโอนคลังไม่ขึ้นรอตั้งหนี้ ของที่โอนไปขายที่คลังอื่นขึ้นเมื่อขายจริง
//   - รายการที่ตัดสต็อกแบบอื่น (ตรวจนับขาด เบิกใช้ ฯลฯ) ขึ้นให้ตั้งหนี้ได้ (kind = OTHER) หน้าจอไม่ติ๊กให้
//   - VAT: เลือกประเภท VAT + เลขที่/วันที่ใบกำกับของผู้ฝากขาย ลงภาษีซื้อ (vt_transaction)
//   - คืนสินค้าให้ผู้ฝากขาย: เอกสาร IM ประเภท '16' อ้างใบรับฝากขาย ตัดเฉพาะชั้นของใบนั้น (Dr เจ้าหนี้ฝากขาย / Cr สินค้า)
const { httpStatus } = require('../../utils/httpStatus');
const { generateDocNo, insertAndPostAdjustment, insertImVtLine, STOCK_BALANCE_KEY } = require('./imTransactionController');
const { getBaseCurrency } = require('../../utils/baseCurrency');
const { resolveApAccountId } = require('../../utils/apAccount');
const { today, ymd } = require('../../utils/dateUtil');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { assertRequiredBranch } = require('../../utils/glDims');

const SALE_TYPES = ['30', '31', '32', '33'];
// ใบรับฝากขายของชั้นต้นทุน: ชั้นที่ปลายทางการโอนเก็บไว้ที่ consign_receipt_id, ชั้นของใบรับเองใช้ source_doc_id
const LAYER_RECEIPT = `COALESCE(l.consign_receipt_id, l.source_doc_id)`;

// consumption ของชั้นที่มาจากใบรับฝากขาย ที่ยังไม่ตั้งหนี้ — ไม่นับการโอนคลัง ('70') และการคืนผู้ฝากขาย ('16')
const PENDING_SELECT = `
    SELECT
        c.id AS consumption_id, c.qty, c.layer_id,
        l.unit_cost, l.lot_no, l.serial_no, rt.id AS receipt_header_id, rt.doc_no AS receipt_doc_no,
        rt.id AS receipt_txn_id, rt.doc_code AS receipt_doc_code, rt.doc_date::text AS receipt_doc_date, rt.vendor_id,
        rt.warehouse_id AS receipt_warehouse_id, rw.warehouse_code AS receipt_warehouse_code,
        rt.currency_code AS receipt_currency_code, rt.exchange_rate AS receipt_exchange_rate, rt.branch_id AS receipt_branch_id,
        v.vendor_code, v.vendor_name_th, v.vendor_name_en, v.tax_id AS vendor_tax_id,
        st.id AS sale_txn_id, st.doc_no AS sale_doc_no, st.doc_date::text AS sale_doc_date,
        sd.sys_doc_type AS sale_sys_doc_type, sd.doc_name_thai AS sale_doc_name_th, sd.doc_name_eng AS sale_doc_name_en,
        CASE WHEN sd.sys_doc_type IN ('30','31','32','33') THEN 'SALE' ELSE 'OTHER' END AS kind,
        l.warehouse_id AS sale_warehouse_id, sw.warehouse_code AS sale_warehouse_code,
        (l.source_doc_id <> rt.id) AS transferred,
        it.id AS item_id, it.item_code, it.item_name_th, it.item_name_en,
        -- จำนวนที่ตัด (im_stock_layer_consumption.qty) เป็นหน่วยหลักของสินค้าเสมอ
        bu.uom_code, bu.uom_name_th, bu.uom_name_en,
        gs.consignment_payable_account_id
    FROM im_stock_layer_consumption c
    JOIN im_stock_layer l          ON l.id = c.layer_id
    JOIN im_transaction rt         ON rt.id = ${LAYER_RECEIPT}
    JOIN sa_module_document rd     ON rd.id = rt.doc_id AND rd.sys_doc_type = '13'
    JOIN im_transaction st         ON st.id = c.header_id
    JOIN sa_module_document sd     ON sd.id = st.doc_id
    JOIN im_item it                ON it.id = l.item_id
    LEFT JOIN im_warehouse rw      ON rw.id = rt.warehouse_id
    LEFT JOIN im_warehouse sw      ON sw.id = l.warehouse_id
    LEFT JOIN im_uom bu            ON bu.id = it.base_uom_id
    LEFT JOIN ap_vendor v          ON v.id = rt.vendor_id
    LEFT JOIN im_gl_account_setup gs ON gs.doc_code = rt.doc_code
    WHERE c.settlement_ap_transaction_id IS NULL AND c.reversed_date IS NULL
      AND sd.sys_doc_type NOT IN ('70', '16')
`;

// ชั้นสินค้าฝากขายที่ยังเหลือ (ยังไม่ขาย/คืน)
const STOCK_SELECT = `
    SELECT l.id AS layer_id, l.item_id, it.item_code, it.item_name_th, it.item_name_en, it.costing_method,
           l.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
           l.location_id, loc.location_code, l.lot_no, l.serial_no, l.remaining_qty, l.unit_cost,
           rt.id AS receipt_id, rt.doc_no AS receipt_doc_no, rt.doc_date::text AS receipt_doc_date, rt.vendor_id,
           rt.currency_code, bu.uom_code
      FROM im_stock_layer l
      JOIN im_transaction rt ON rt.id = ${LAYER_RECEIPT}
      JOIN sa_module_document rd ON rd.id = rt.doc_id AND rd.sys_doc_type = '13'
      JOIN im_item it ON it.id = l.item_id
      LEFT JOIN im_uom bu ON bu.id = it.base_uom_id
      LEFT JOIN im_warehouse w ON w.id = l.warehouse_id
      LEFT JOIN im_location loc ON loc.id = l.location_id
     WHERE l.remaining_qty > 0 AND l.voided_date IS NULL`;

const ensureSchema = async (client) => {
    await require('./imTransactionController').ensureImTransactionTable(client); // reversed_date, consign_receipt_id
};

// ประเภทเอกสาร AP ตั้งหนี้ (sys_doc_type '10') ที่เปิดใช้งาน — ตัวเลือกในหน้า Settlement
const fetchApDocTypes = async (req, res) => {
    try {
        const r = await req.dbPool.query(`
            SELECT id, doc_code, doc_name_thai, doc_name_eng FROM sa_module_document
             WHERE sys_module='21' AND sys_doc_type='10' AND is_doc_type=true AND is_active=true
             ORDER BY sort_order, doc_code`);
        res.json(r.rows);
    } catch (error) {
        console.error('Error fetching AP doc types for consignment settlement:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    }
};

// ประเภทเอกสารคืนสินค้าฝากขาย (IM '16') ที่ผู้ใช้มีสิทธิ์ — ไม่มี = ต้องสร้างที่หน้าประเภทเอกสารก่อน
const fetchReturnDocTypes = async (req, res) => {
    try {
        const r = await req.dbPool.query(`
            SELECT id, doc_code, doc_name_thai, doc_name_eng FROM sa_module_document
             WHERE sys_module='31' AND sys_doc_type='16' AND is_doc_type=true AND is_active=true
             ORDER BY sort_order, doc_code`);
        res.json(r.rows);
    } catch (error) {
        console.error('Error fetching consignment return doc types:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    }
};

// GET /im_consignment_settlement/vendors — ผู้ฝากขายทุกรายที่เคยรับฝากขาย พร้อมยอดรอตั้งหนี้ (แยกสกุลเงิน) และสินค้าคงเหลือ
const fetchVendors = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureSchema(client);
        const vendors = (await client.query(`
            SELECT DISTINCT v.id AS vendor_id, v.vendor_code, v.vendor_name_th, v.vendor_name_en
              FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id AND d.sys_doc_type = '13'
              JOIN ap_vendor v ON v.id = t.vendor_id
             WHERE t.status = 'Posted' ORDER BY v.vendor_code`)).rows;
        const pend = (await client.query(`
            SELECT p.vendor_id, COALESCE(p.receipt_currency_code, '') AS currency_code,
                   COUNT(*)::int AS pending_count, COUNT(*) FILTER (WHERE p.kind = 'SALE')::int AS sale_count,
                   SUM(p.qty * p.unit_cost) AS pending_lc,
                   SUM(p.qty * p.unit_cost / NULLIF(p.receipt_exchange_rate, 0)) AS pending_fc,
                   MIN(p.sale_doc_date) AS oldest_date
              FROM (${PENDING_SELECT}) p GROUP BY 1, 2`)).rows;
        const stock = (await client.query(`
            SELECT s.vendor_id, SUM(s.remaining_qty * s.unit_cost) AS stock_lc, COUNT(DISTINCT s.warehouse_id)::int AS warehouses
              FROM (${STOCK_SELECT}) s GROUP BY 1`)).rows;
        const out = vendors.map(v => {
            const ps = pend.filter(p => Number(p.vendor_id) === Number(v.vendor_id));
            const st = stock.find(s => Number(s.vendor_id) === Number(v.vendor_id));
            return {
                ...v,
                pending_count: ps.reduce((s, p) => s + p.pending_count, 0),
                pending: ps.map(p => ({ currency_code: p.currency_code, count: p.pending_count, sale_count: p.sale_count,
                    amount_fc: Number(p.pending_fc || 0), amount_lc: Number(p.pending_lc || 0) })),
                oldest_date: ps.map(p => p.oldest_date).filter(Boolean).sort()[0] || null,
                stock_lc: Number(st?.stock_lc || 0), stock_warehouses: st?.warehouses || 0,
            };
        });
        res.json(out);
    } catch (error) {
        console.error('Error fetching consignment vendors:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// GET /im_consignment_settlement/pending?vendor_id=
const fetchPending = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureSchema(client);
        const { vendor_id } = req.query;
        const params = [];
        let where = '';
        if (vendor_id) {
            params.push(vendor_id);
            where = ` AND rt.vendor_id = $${params.length}`;
        }
        const result = await client.query(`${PENDING_SELECT} ${where} ORDER BY rt.vendor_id, rt.doc_date, rt.id, st.doc_date, st.id, it.item_code`, params);
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching consignment settlement pending rows:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// GET /im_consignment_settlement/stock?vendor_id= — สินค้าฝากขายคงเหลือ (สำหรับคืนผู้ฝากขาย)
const fetchStock = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureSchema(client);
        if (!req.query.vendor_id) return res.status(400).json({ message: 'กรุณาระบุผู้ฝากขาย' });
        const r = await client.query(`${STOCK_SELECT} AND rt.vendor_id = $1
            ORDER BY rt.doc_date, rt.id, l.warehouse_id, it.item_code, l.lot_no NULLS FIRST, l.serial_no NULLS FIRST, l.id`, [req.query.vendor_id]);
        res.json(r.rows);
    } catch (error) {
        console.error('Error fetching consignment stock:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// Marker set on every ap_transaction row postSettlement creates — apTransactionController ใช้คำนำหน้าเดียวกัน
// กันหน้าจอ AP ถอย/ยกเลิก/แก้ไขใบนี้ (CONSIGNMENT)
const SETTLEMENT_DESCRIPTION_PREFIX = 'ตั้งหนี้สินค้าฝากขาย';

const userIdOf = (req) => {
    const v = Number(req.headers['userid']);
    return Number.isFinite(v) && v > 0 ? v : null;
};
const reasonOf = (req) => (req.body?.reason || '').trim();

// งวดที่ GL และ AP เปิด (OPEN) สำหรับวันที่ใบตั้งหนี้
const openPeriodId = async (client, date) => (await client.query(
    `SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date
       AND gl_status = 'OPEN' AND ap_status = 'OPEN' LIMIT 1`, [date])).rows[0]?.id || null;

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// บัญชีภาษีซื้อของใบตั้งหนี้ฝากขาย: ตั้งค่าบัญชี IM ของใบรับฝากขาย → ตั้งค่าบัญชี AP ของประเภทเอกสาร AP
const resolveVatInputAccount = async (client, apTransactionId, apDocCode) => {
    const r = await client.query(`
        SELECT gs.vat_input_account_id FROM im_stock_layer_consumption c
          JOIN im_stock_layer l ON l.id = c.layer_id
          JOIN im_transaction rt ON rt.id = ${LAYER_RECEIPT}
          JOIN im_gl_account_setup gs ON gs.doc_code = rt.doc_code
         WHERE c.settlement_ap_transaction_id = $1 AND gs.vat_input_account_id IS NOT NULL LIMIT 1`, [apTransactionId]);
    if (r.rows[0]?.vat_input_account_id) return Number(r.rows[0].vat_input_account_id);
    const a = await client.query(`SELECT vat_input_account_id FROM ap_gl_account_setup WHERE doc_code = $1`, [apDocCode]);
    return Number(a.rows[0]?.vat_input_account_id) || null;
};

// รายการบัญชีของใบตั้งหนี้ฝากขาย (Dr เจ้าหนี้ฝากขาย + Dr ภาษีซื้อ / Cr เจ้าหนี้การค้า) — ใช้ทั้งตัวอย่างและตอนโพสต์
// สาขา (วิธี 1, user-approved 2026-11-18): Dr เจ้าหนี้ฝากขายลงสาขาของใบรับฝากขายต้นทาง, Cr เจ้าหนี้แยกตามสาขาเดียวกัน
// ภาษีซื้อและเจ้าหนี้ส่วนของภาษีลงสาขาของใบตั้งหนี้
const settlementJournal = async (client, { parts, vatLc, vatAccountId, apAccountId, headerBranch, docNo }) => {
    const glDetails = [];
    const creditByBranch = new Map();
    for (const p of parts) {
        const amt = r2(p.amt);
        if (amt === 0) continue;
        const br = p.branch_id ?? null;
        glDetails.push({ account_id: Number(p.account_id), branch_id: br, description: `Settle เจ้าหนี้ฝากขาย ${docNo}`, debit_lc: amt, credit_lc: 0 });
        creditByBranch.set(br, r2((creditByBranch.get(br) || 0) + amt));
    }
    if (r2(vatLc) !== 0) {
        if (!vatAccountId) throw Object.assign(new Error('ยังไม่ได้ตั้งค่าบัญชีภาษีซื้อ (vat_input_account_id) ในตั้งค่าบัญชี IM ของใบรับฝากขายหรือตั้งค่าบัญชี AP'), { status: 400 });
        glDetails.push({ account_id: vatAccountId, branch_id: headerBranch ?? null, description: `ภาษีซื้อ ${docNo}`, debit_lc: r2(vatLc), credit_lc: 0 });
        creditByBranch.set(headerBranch ?? null, r2((creditByBranch.get(headerBranch ?? null) || 0) + r2(vatLc)));
    }
    for (const [br, amt] of creditByBranch) {
        if (amt !== 0) glDetails.push({ account_id: Number(apAccountId), branch_id: br, description: `ตั้งหนี้ผู้ฝากขาย ${docNo}`, debit_lc: 0, credit_lc: amt });
    }
    return glDetails;
};

// ลงรายการบัญชีของใบตั้งหนี้ฝากขาย — ตอนตั้งหนี้ครั้งแรกและตอนโพสต์ใหม่หลังถอยเป็นร่าง (เลขที่เดิมเก็บไว้ที่ gl_doc_no)
const postSettlementGl = async (client, apTransactionId, userId) => {
    const tx = (await client.query(`
        SELECT t.*, d.doc_code AS ap_doc_code FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1`,
        [apTransactionId])).rows[0];
    let parts = (await client.query(`
        SELECT gs.consignment_payable_account_id AS account_id, rt.branch_id, SUM(c.qty * l.unit_cost) AS amt
          FROM im_stock_layer_consumption c
          JOIN im_stock_layer l ON l.id = c.layer_id
          JOIN im_transaction rt ON rt.id = ${LAYER_RECEIPT}
          LEFT JOIN im_gl_account_setup gs ON gs.doc_code = rt.doc_code
         WHERE c.settlement_ap_transaction_id = $1
         GROUP BY 1, 2 ORDER BY 2 NULLS FIRST, 1`, [apTransactionId])).rows;
    if (!parts.length || parts.some(p => !p.account_id)) {
        parts = (await client.query(`
            SELECT expense_account_id AS account_id, $2::int AS branch_id, SUM(subtotal_lc) AS amt
              FROM ap_transaction_detail WHERE header_id = $1 GROUP BY 1 ORDER BY 1`, [apTransactionId, tx.branch_id || null])).rows;
    }
    const vatLc = Number(tx.vat_amount_lc || 0);
    const vatAccountId = vatLc ? await resolveVatInputAccount(client, apTransactionId, tx.ap_doc_code) : null;
    const glDetails = await settlementJournal(client, {
        parts, vatLc, vatAccountId, apAccountId: tx.ap_account_id, headerBranch: tx.branch_id ?? null, docNo: tx.doc_no,
    });
    if (glDetails.length === 0) return null;
    await assertRequiredBranch(client, glDetails, null);
    const total = r2(glDetails.reduce((s, l) => s + l.debit_lc, 0));
    const brs = new Set(glDetails.map(l => l.branch_id ?? null));
    const headerBranch = brs.size === 1 ? [...brs][0] : null;

    const glDocNo = tx.gl_doc_no || `GL-${tx.doc_no}`;
    const glRes = await client.query(`
        INSERT INTO gl_entry_header
        (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description,
         currency_id, exchange_rate, status, total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc,
         created_by, ref_doc_id, ref_doc_no, external_source_id, ref_doc_date, branch_id)
        VALUES ($1,$2,$3,$3,$4,$5,$6,$12,1,'Posted',$7,$7,0,0,$8,$9,$10,$11,$3,$13)
        RETURNING id
    `, [
        tx.gl_doc_id, glDocNo, tx.doc_date, tx.period_id, tx.ref_no, tx.description,
        total, userId, tx.doc_id, tx.doc_no, apTransactionId,
        (await getBaseCurrency(client)).id, headerBranch,
    ]);
    const glEntryId = glRes.rows[0].id;
    let glLineNo = 1;
    for (const l of glDetails) {
        await client.query(`
            INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc, branch_id)
            VALUES ($1,$2,$3,$4,$5,$6,0,0,$7)
        `, [glEntryId, glLineNo++, l.account_id, l.description, l.debit_lc, l.credit_lc, l.branch_id ?? null]);
    }
    await client.query(`UPDATE ap_transaction SET gl_entry_id = $1, gl_doc_no = $2 WHERE id = $3`, [glEntryId, glDocNo, apTransactionId]);
    return glEntryId;
};

// ภาษีซื้อลงรายงาน (vt_transaction) จากบรรทัดของใบตั้งหนี้ — ตอนตั้งหนี้และโพสต์ใหม่ (ถอยเป็นร่างลบรายการเหล่านี้)
const postSettlementVt = async (client, apTransactionId, userId) => {
    const tx = (await client.query(`SELECT * FROM ap_transaction WHERE id = $1`, [apTransactionId])).rows[0];
    if (!tx || !Number(tx.vat_amount_lc)) return;
    const v = (await client.query(`SELECT vendor_name_th, tax_id FROM ap_vendor WHERE id = $1`, [tx.vendor_id])).rows[0] || {};
    const cur = (await client.query(`SELECT id FROM cd_currency WHERE currency_code = $1 LIMIT 1`, [tx.currency_code])).rows[0];
    const lines = (await client.query(`SELECT * FROM ap_transaction_detail WHERE header_id = $1 ORDER BY line_no`, [apTransactionId])).rows;
    for (const l of lines) {
        await insertImVtLine(client, {
            moduleCode: 'AP', vatType: l.vat_type, vatRate: l.vat_rate, docId: tx.doc_id, headerId: tx.id, detailId: l.id,
            docNo: tx.doc_no, docDate: tx.doc_date, baseLc: Number(l.subtotal_lc), vatLc: Number(l.vat_amount_lc),
            entityIdField: 'vendor_id', entityId: tx.vendor_id, entityName: v.vendor_name_th || tx.vendor_name_th, entityTaxId: v.tax_id || null,
            createdByUserId: userId, vatSign: 1, baseFc: Number(l.subtotal_fc), vatFc: Number(l.vat_amount_fc),
            currencyId: cur?.id || null, exchangeRate: Number(tx.exchange_rate) || 1,
            taxInvoiceNo: tx.tax_invoice_no || tx.ref_no, taxInvoiceDate: tx.tax_invoice_date || tx.doc_date,
        });
    }
};

// ตรวจและเตรียมข้อมูลของการตั้งหนี้ (ใช้ทั้งตัวอย่างรายการบัญชีและตอนตั้งหนี้จริง)
const prepareSettlement = async (client, body) => {
    const { vendor_id, consumption_ids, ap_doc_id, vat_type } = body;
    const bad = (m) => Object.assign(new Error(m), { status: 400 });
    if (!vendor_id) throw bad('กรุณาระบุผู้ฝากขาย');
    // ผู้ใช้เลือกประเภทเอกสาร AP ตั้งหนี้ทุกครั้งเพื่อยืนยัน (user-mandated 2026-10-30) — ไม่เลือกให้เอง
    if (!ap_doc_id) throw bad('กรุณาเลือกประเภทเอกสาร AP ที่จะตั้งหนี้');
    if (!Array.isArray(consumption_ids) || consumption_ids.length === 0) throw bad('กรุณาเลือกรายการที่จะตั้งหนี้อย่างน้อย 1 รายการ');
    const rows = (await client.query(`${PENDING_SELECT} AND c.id = ANY($1::int[])`, [consumption_ids])).rows;
    if (rows.length === 0) throw bad('ไม่พบรายการที่จะตั้งหนี้ หรือถูกตั้งหนี้ไปแล้ว');
    if (rows.length !== new Set(consumption_ids.map(Number)).size) throw bad('บางรายการถูกตั้งหนี้ไปแล้วหรือถูกยกเลิก กรุณาโหลดใหม่');
    if (rows.some(r => Number(r.vendor_id) !== Number(vendor_id))) throw bad('เลือกรายการได้เฉพาะของผู้ฝากขายรายเดียวกันต่อการตั้งหนี้หนึ่งครั้ง');
    const missing = rows.find(r => !r.consignment_payable_account_id);
    if (missing) throw bad(`ยังไม่ได้ตั้งค่าบัญชีเจ้าหนี้ฝากขาย (consignment_payable_account_id) สำหรับเอกสาร ${missing.receipt_doc_code}`);
    // ใบตั้งหนี้ AP มีสกุลเงินเดียวต่อเอกสาร — ต้องตั้งหนี้แยกตามสกุลเงินของใบรับฝากขาย
    const { code: baseCode } = await getBaseCurrency(client);
    const currencyCode = rows[0].receipt_currency_code || baseCode;
    if (rows.some(r => (r.receipt_currency_code || baseCode) !== currencyCode)) throw bad('รายการที่เลือกมาจากใบรับฝากขายคนละสกุลเงิน กรุณาตั้งหนี้แยกตามสกุลเงิน');
    const exchangeRate = Number(rows[0].receipt_exchange_rate) || 1;

    const apDoc = (await client.query(`
        SELECT id, doc_code FROM sa_module_document
         WHERE id=$1 AND sys_module='21' AND sys_doc_type='10' AND is_doc_type=true AND is_active=true`, [ap_doc_id])).rows[0];
    if (!apDoc) throw bad('ประเภทเอกสาร AP ที่เลือกไม่ใช่ใบตั้งหนี้ที่เปิดใช้งาน');
    const apSetup = (await client.query(`SELECT * FROM ap_gl_account_setup WHERE doc_code = $1`, [apDoc.doc_code])).rows[0] || null;
    if (!apSetup?.gl_doc_id) throw bad('ยังไม่ได้ตั้งค่า GL Document Type ใน ap_gl_account_setup สำหรับใบกำกับสินค้า');
    // บัญชีเจ้าหนี้ — ลำดับเดียวกับ AP: เจ้าหนี้ > กลุ่มเจ้าหนี้ > ประเภทเอกสาร AP (utils/apAccount.js)
    const apAccountId = await resolveApAccountId(client, { vendorId: vendor_id, docId: apDoc.id });
    if (!apAccountId) throw bad('ไม่พบบัญชีเจ้าหนี้สำหรับการลงบัญชี กรุณาตั้งค่าที่เจ้าหนี้ กลุ่มเจ้าหนี้ หรือการตั้งค่ารหัสบัญชีของประเภทเอกสาร');

    let vatType = 'NOVAT', vatRate = 0;
    if (vat_type && vat_type !== 'NOVAT') {
        const v = (await client.query(`SELECT vat_code, rate FROM cd_vat_rate WHERE vat_code = $1 AND is_active`, [vat_type])).rows[0];
        if (!v) throw bad(`ไม่พบประเภท VAT ${vat_type}`);
        vatType = v.vat_code; vatRate = Number(v.rate) || 0;
    }
    // ต้นทุนบนชั้นต้นทุนเป็นสกุลเงินหลัก — แปลงกลับเป็นสกุลเงินของใบรับฝากขาย
    const lines = rows.map(r => {
        const qty = Number(r.qty);
        const amountLc = r2(qty * Number(r.unit_cost));
        const amountFc = r2(qty * Number(r.unit_cost) / exchangeRate);
        return {
            row: r, itemCode: r.item_code, itemName: r.item_name_th, unitCode: r.uom_code || null, quantity: qty,
            unitPriceFc: Number(r.unit_cost) / exchangeRate, amountLc, amountFc,
            vatLc: r2(amountLc * vatRate / 100), vatFc: r2(amountFc * vatRate / 100),
            consignmentPayableAccountId: Number(r.consignment_payable_account_id),
        };
    });
    const branches = new Set(rows.map(r => r.receipt_branch_id ?? null));
    return {
        rows, lines, apDoc, apSetup, apAccountId, currencyCode, exchangeRate, vatType, vatRate,
        docBranchId: branches.size === 1 ? [...branches][0] : null,
        subtotalLc: r2(lines.reduce((s, l) => s + l.amountLc, 0)), subtotalFc: r2(lines.reduce((s, l) => s + l.amountFc, 0)),
        vatLc: r2(lines.reduce((s, l) => s + l.vatLc, 0)), vatFc: r2(lines.reduce((s, l) => s + l.vatFc, 0)),
    };
};

const namedJournal = async (client, journal) => {
    const ids = [...new Set(journal.map(j => j.account_id))];
    const names = ids.length ? Object.fromEntries((await client.query(
        `SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [ids])).rows.map(r => [r.id, r])) : {};
    const brIds = [...new Set(journal.map(j => j.branch_id).filter(Boolean))];
    const brs = brIds.length ? Object.fromEntries((await client.query(
        `SELECT id, branch_code FROM cd_branch WHERE id = ANY($1::int[])`, [brIds])).rows.map(r => [r.id, r.branch_code])) : {};
    return journal.map(j => ({
        account_id: j.account_id, account_code: names[j.account_id]?.account_code || '',
        account_name_th: names[j.account_id]?.account_name_thai || '', account_name_en: names[j.account_id]?.account_name_eng || '',
        branch_code: brs[j.branch_id] || '', debit: j.debit_lc, credit: j.credit_lc,
    }));
};

// POST /im_consignment_settlement/preview — ตัวอย่างยอดและรายการบัญชี (ไม่บันทึก)
const previewSettlement = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureSchema(client);
        const p = await prepareSettlement(client, req.body || {});
        const partsMap = new Map();
        for (const l of p.lines) {
            const k = `${l.consignmentPayableAccountId}|${l.row.receipt_branch_id ?? ''}`;
            const cur = partsMap.get(k) || { account_id: l.consignmentPayableAccountId, branch_id: l.row.receipt_branch_id ?? null, amt: 0 };
            cur.amt += l.amountLc;
            partsMap.set(k, cur);
        }
        let vatAccountId = null;
        if (p.vatLc) {
            const codes = [...new Set(p.rows.map(r => r.receipt_doc_code))];
            vatAccountId = Number((await client.query(
                `SELECT vat_input_account_id FROM im_gl_account_setup WHERE doc_code = ANY($1) AND vat_input_account_id IS NOT NULL LIMIT 1`,
                [codes])).rows[0]?.vat_input_account_id) || Number(p.apSetup.vat_input_account_id) || null;
        }
        const journal = await settlementJournal(client, {
            parts: [...partsMap.values()], vatLc: p.vatLc, vatAccountId, apAccountId: p.apAccountId, headerBranch: p.docBranchId, docNo: '',
        });
        res.json({
            currency_code: p.currencyCode, exchange_rate: p.exchangeRate, vat_type: p.vatType, vat_rate: p.vatRate,
            subtotal_fc: p.subtotalFc, vat_fc: p.vatFc, total_fc: r2(p.subtotalFc + p.vatFc),
            subtotal_lc: p.subtotalLc, vat_lc: p.vatLc, total_lc: r2(p.subtotalLc + p.vatLc),
            line_count: p.lines.length, journal: await namedJournal(client, journal),
        });
    } catch (error) {
        if (!error.status) console.error('Error previewing consignment settlement:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// POST /im_consignment_settlement { vendor_id, consumption_ids, ap_doc_id, doc_date?, ref_no?, vat_type?, vendor_invoice_date? }
// สร้างใบตั้งหนี้ AP ก้อนเดียว แล้ว mark ว่าตั้งหนี้แล้ว — ref_no = เลขที่ใบกำกับของผู้ฝากขาย
const postSettlement = async (req, res) => {
    const { vendor_id, consumption_ids, ref_no, doc_date, vendor_invoice_date } = req.body || {};
    const client = await req.dbPool.connect();
    try {
        await ensureSchema(client);
        const settleDate = doc_date || today();
        await client.query('BEGIN');
        const p = await prepareSettlement(client, req.body || {});
        if (p.vatLc && !String(ref_no || '').trim()) throw Object.assign(new Error('กรุณาระบุเลขที่ใบกำกับภาษีของผู้ฝากขาย (มี VAT)'), { status: 400 });
        const periodId = await openPeriodId(client, settleDate);
        if (!periodId) throw Object.assign(new Error(`งวดบัญชี/งวด AP ของวันที่ ${settleDate} ยังไม่เปิด ตั้งหนี้ไม่ได้`), { status: 400 });

        let apDocNo = await generateDocNo(client, p.apDoc.id, settleDate, null);
        if (!apDocNo) apDocNo = `CONS-${Date.now()}`;
        const createdByUserId = userIdOf(req);
        const vendorRow = p.rows[0];
        const totalFc = r2(p.subtotalFc + p.vatFc), totalLc = r2(p.subtotalLc + p.vatLc);
        const cur = (await client.query(`SELECT id FROM cd_currency WHERE currency_code = $1 LIMIT 1`, [p.currencyCode])).rows[0];

        const apHeaderRes = await client.query(`
            INSERT INTO ap_transaction
            (doc_id, doc_no, doc_date, period_id, vendor_id, vendor_code, vendor_name_th, ap_account_id, gl_doc_id,
             currency_code, exchange_rate, subtotal_fc, before_vat_fc, vat_amount_fc, total_amount_fc,
             subtotal_lc, before_vat_lc, vat_amount_lc, total_amount_lc,
             balance_amount_lc, ref_no, description, status, created_by, updated_by, branch_id, currency_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13,$14,$15,$15,$16,$17,$17,$18,$19,'Posted',$20,$20,$21,$22)
            RETURNING id
        `, [
            p.apDoc.id, apDocNo, settleDate, periodId, vendor_id, vendorRow.vendor_code, vendorRow.vendor_name_th, p.apAccountId, p.apSetup.gl_doc_id,
            p.currencyCode, p.exchangeRate, p.subtotalFc, p.vatFc, totalFc,
            p.subtotalLc, p.vatLc, totalLc,
            (ref_no || '').trim() || null, `${SETTLEMENT_DESCRIPTION_PREFIX} (Consignment Settlement) ${apDocNo}`, createdByUserId,
            p.docBranchId, cur?.id || null,
        ]);
        const apTransactionId = apHeaderRes.rows[0].id;
        await client.query(`UPDATE ap_transaction SET tax_invoice_no = $1, tax_invoice_date = $2 WHERE id = $3`,
            [(ref_no || '').trim() || null, vendor_invoice_date || settleDate, apTransactionId]);

        let lineNo = 1;
        for (const l of p.lines) {
            await client.query(`
                INSERT INTO ap_transaction_detail
                (header_id, line_no, description, quantity, unit_price_fc, subtotal_fc, vat_type, vat_rate, vat_amount_fc, total_amount_fc,
                 expense_account_id, subtotal_lc, vat_amount_lc, total_amount_lc, unit_code)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
            `, [apTransactionId, lineNo++, l.itemName || l.itemCode, l.quantity, l.unitPriceFc, l.amountFc, p.vatType, p.vatRate,
                l.vatFc, r2(l.amountFc + l.vatFc), l.consignmentPayableAccountId, l.amountLc, l.vatLc, r2(l.amountLc + l.vatLc), l.unitCode]);
        }

        await client.query(`UPDATE im_stock_layer_consumption SET settlement_ap_transaction_id = $1 WHERE id = ANY($2::int[])`,
            [apTransactionId, consumption_ids]);
        await postSettlementGl(client, apTransactionId, createdByUserId);
        await postSettlementVt(client, apTransactionId, createdByUserId);

        await client.query('COMMIT');
        res.status(201).json({ ap_transaction_id: apTransactionId, ap_doc_no: apDocNo, total_amount: totalLc, line_count: p.lines.length });
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error('Error posting consignment settlement:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// ===== ถอยเป็นร่าง / โพสต์ใหม่ / ยกเลิก / ลบ =====
// - ถอย (Posted → Draft): งวด GL + AP ของใบตั้งหนี้ยังเปิด และใบตั้งหนี้ยังไม่ถูกจ่าย/จับคู่/อยู่ในชุดจ่ายเงิน/ปรับอัตราแลกเปลี่ยน
//   ลบรายการบัญชีและภาษี (เก็บเลขที่ไว้ที่ gl_doc_no) รายการขายฝากขายยังผูกกับร่างนี้ โพสต์ใหม่ได้ด้วยเลขที่เดิม
// - ลบ: เฉพาะร่าง เก็บไว้ด้วยสถานะ Deleted คืนรายการขายฝากขายกลับไปรอตั้งหนี้
// - ยกเลิก: ใช้เมื่อถอยไม่ได้ ลงรายการบัญชีกลับในวันที่ยกเลิก คืนรายการขายฝากขายกลับไปรอตั้งหนี้
const SETTLEMENT_BLOCK_MESSAGES = {
    NOT_REVERSIBLE: 'ถอยได้เฉพาะใบตั้งหนี้ที่โพสต์แล้ว',
    NOT_POSTED:     'ยกเลิกได้เฉพาะใบตั้งหนี้ที่โพสต์แล้ว (ร่างให้ลบแทน)',
    NOT_DRAFT:      'ใบตั้งหนี้ที่โพสต์แล้วลบไม่ได้ กรุณาถอยเป็นร่างก่อน',
    PERIOD_CLOSED:  'งวดบัญชีของใบตั้งหนี้นี้ปิดแล้ว ถอยไม่ได้',
    VOIDED:         'ใบตั้งหนี้นี้ถูกยกเลิกหรือลบแล้ว',
};
const packBlock = (code, ref, message) => ({ code, ref: ref || null, message: message || SETTLEMENT_BLOCK_MESSAGES[code] });

const computeSettlementBlocks = async (db, id) => {
    const { getApLinkedState } = require('../ap/apTransactionController');
    const st = await getApLinkedState(db, id);
    if (!st) return {};
    if (['Void', 'Deleted'].includes(st.status)) {
        const v = packBlock('VOIDED');
        return { reverse_block: v, void_block: v, delete_block: v, post_block: v };
    }
    if (st.status !== 'Posted') {
        return { reverse_block: packBlock('NOT_REVERSIBLE'), void_block: packBlock('NOT_POSTED'), delete_block: null, post_block: null };
    }
    const apBlock = st.block ? packBlock('AP_BLOCKED', st.block.ref, st.block.message) : null;
    return {
        reverse_block: apBlock || (!st.periodOpen ? packBlock('PERIOD_CLOSED') : null),
        void_block: apBlock,
        delete_block: packBlock('NOT_DRAFT'),
        post_block: packBlock('NOT_DRAFT', null, 'ใบตั้งหนี้นี้โพสต์แล้ว'),
    };
};

const lockSettlement = async (client, id) => (await client.query(
    `SELECT * FROM ap_transaction WHERE id = $1 AND description LIKE $2 FOR UPDATE`,
    [id, `${SETTLEMENT_DESCRIPTION_PREFIX}%`])).rows[0] || null;

const fetchSettlementById = async (db, id) => {
    const row = (await db.query(`
        SELECT id, doc_no, doc_date::text AS doc_date, status, total_amount_lc, total_amount_fc, vat_amount_lc, vat_amount_fc,
               subtotal_fc, currency_code, ref_no, tax_invoice_date::text AS tax_invoice_date, gl_doc_no, void_reason, voided_at,
               (SELECT COUNT(*)::int FROM im_stock_layer_consumption c WHERE c.settlement_ap_transaction_id = t.id) AS line_count,
               (SELECT MAX(vat_type) FROM ap_transaction_detail d WHERE d.header_id = t.id) AS vat_type
          FROM ap_transaction t WHERE id = $1`, [id])).rows[0];
    if (!row) return null;
    return { ...row, ...(await computeSettlementBlocks(db, id)), reverse_history: await getReverseHistory(db, 'ap_transaction', id) };
};

// GET /im_consignment_settlement?vendor_id= — ประวัติการตั้งหนี้ของผู้ฝากขาย (รวมที่ยกเลิก/ลบ)
const fetchSettled = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        const { vendor_id } = req.query;
        if (!vendor_id) return res.status(400).json({ message: 'กรุณาระบุผู้ฝากขาย' });
        const ids = (await client.query(`
            SELECT id FROM ap_transaction WHERE vendor_id = $1 AND description LIKE $2 ORDER BY doc_date DESC, id DESC`,
            [vendor_id, `${SETTLEMENT_DESCRIPTION_PREFIX}%`])).rows;
        const rows = [];
        for (const r of ids) rows.push(await fetchSettlementById(client, r.id));
        res.json(rows);
    } catch (error) {
        console.error('Error fetching consignment settlement history:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

const runAction = async (req, res, label, fn) => {
    const { id } = req.params;
    const reason = reasonOf(req);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const tx = await lockSettlement(client, id);
        if (!tx) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'ไม่พบรายการตั้งหนี้สินค้าฝากขายนี้' }); }
        const err = await fn(client, tx, reason);
        if (err) {
            await client.query('ROLLBACK');
            return res.status(err.status || 400).json({ message: err.message, code: err.code || null, ref: err.ref || null });
        }
        await client.query('COMMIT');
        res.status(200).json(await fetchSettlementById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error(`Error ${label} consignment settlement:`, error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};
const blockError = (b) => ({ message: b.message + (b.ref && b.code !== 'AP_BLOCKED' ? ` (${b.ref})` : ''), code: b.code, ref: b.ref });

// PUT /im_consignment_settlement/:id/reverse { reason } — Posted → Draft
const reverseSettlement = (req, res) => runAction(req, res, 'reversing', async (client, tx, reason) => {
    if (!reason) return { message: 'กรุณาระบุเหตุผลการถอยเอกสาร' };
    const b = (await computeSettlementBlocks(client, tx.id)).reverse_block;
    if (b) return blockError(b);
    let glDocNo = tx.gl_doc_no;
    if (tx.gl_entry_id) {
        glDocNo = (await client.query(`SELECT doc_no FROM gl_entry_header WHERE id = $1`, [tx.gl_entry_id])).rows[0]?.doc_no || glDocNo;
        await client.query(`UPDATE ap_transaction SET gl_entry_id = NULL WHERE id = $1`, [tx.id]);
        await client.query(`DELETE FROM gl_entry_header WHERE id = $1`, [tx.gl_entry_id]);
    }
    await client.query(`DELETE FROM vt_transaction WHERE module_code = 'AP' AND source_header_id = $1`, [tx.id]);
    await client.query(`UPDATE ap_transaction SET status = 'Draft', gl_doc_no = $1, updated_by = $2, updated_at = NOW() WHERE id = $3`,
        [glDocNo, req.headers.username || null, tx.id]);
    await logReverse(client, {
        sysModule: '21', tableName: 'ap_transaction', recordId: Number(tx.id), docNo: tx.doc_no,
        fromStatus: tx.status, toStatus: 'Draft', reason, userId: userIdOf(req),
    });
    return null;
});

// PUT /im_consignment_settlement/:id/post { doc_date?, ref_no? } — โพสต์ร่างใหม่ด้วยเลขที่เดิม (รายการขายฝากขายชุดเดิม)
const repostSettlement = (req, res) => runAction(req, res, 'reposting', async (client, tx) => {
    const b = (await computeSettlementBlocks(client, tx.id)).post_block;
    if (b) return blockError(b);
    const docDate = req.body?.doc_date || tx.doc_date;
    const periodId = await openPeriodId(client, docDate);
    if (!periodId) return { message: `งวดบัญชี/งวด AP ของวันที่ ${ymd(docDate)} ยังไม่เปิด โพสต์ไม่ได้`, code: 'PERIOD_CLOSED' };
    const refNo = req.body?.ref_no !== undefined ? (req.body.ref_no || null) : tx.ref_no;
    if (Number(tx.vat_amount_lc) && !refNo) return { message: 'กรุณาระบุเลขที่ใบกำกับภาษีของผู้ฝากขาย (มี VAT)' };
    await client.query(`
        UPDATE ap_transaction SET status = 'Posted', doc_date = $1, period_id = $2, ref_no = $3, tax_invoice_no = $3,
               tax_invoice_date = COALESCE($6, tax_invoice_date), updated_by = $4, updated_at = NOW()
         WHERE id = $5`, [docDate, periodId, refNo, req.headers.username || null, tx.id, req.body?.vendor_invoice_date || null]);
    await postSettlementGl(client, tx.id, userIdOf(req));
    await postSettlementVt(client, tx.id, userIdOf(req));
    return null;
});

// DELETE /im_consignment_settlement/:id { reason } — เฉพาะร่าง: เก็บไว้ด้วยสถานะ Deleted คืนรายการกลับไปรอตั้งหนี้
const deleteSettlement = (req, res) => runAction(req, res, 'deleting', async (client, tx, reason) => {
    if (!reason) return { message: 'กรุณาระบุเหตุผลการลบเอกสาร' };
    const b = (await computeSettlementBlocks(client, tx.id)).delete_block;
    if (b) return blockError(b);
    await client.query(`UPDATE im_stock_layer_consumption SET settlement_ap_transaction_id = NULL WHERE settlement_ap_transaction_id = $1`, [tx.id]);
    await client.query(`UPDATE ap_transaction SET status = 'Deleted', updated_by = $1, updated_at = NOW() WHERE id = $2`,
        [req.headers.username || null, tx.id]);
    await logReverse(client, {
        sysModule: '21', tableName: 'ap_transaction', recordId: Number(tx.id), docNo: tx.doc_no,
        fromStatus: tx.status, toStatus: 'Deleted', reason, userId: userIdOf(req),
    });
    return null;
});

// PUT /im_consignment_settlement/:id/void { reason } — ยกเลิกผ่าน AP แล้วคืนรายการขายฝากขายกลับไปรอตั้งหนี้
const voidSettlement = (req, res) => runAction(req, res, 'voiding', async (client, tx, reason) => {
    if (!reason) return { message: 'กรุณาระบุเหตุผลการยกเลิก' };
    const b = (await computeSettlementBlocks(client, tx.id)).void_block;
    if (b) return blockError(b);
    const { voidApDocument } = require('../ap/apTransactionController');
    const r = await voidApDocument(client, tx.id, {
        voidReason: reason, userId: userIdOf(req), userName: req.headers.username || null, fromConsignment: true,
    });
    if (r.message) return { message: r.message, code: r.code, ref: r.ref, status: r.httpStatus };
    await client.query(`UPDATE im_stock_layer_consumption SET settlement_ap_transaction_id = NULL WHERE settlement_ap_transaction_id = $1`, [tx.id]);
    return null;
});

// ===== คืนสินค้าให้ผู้ฝากขาย (IM '16') =====
// GET /im_consignment_settlement/returns?vendor_id= — ใบคืนสินค้าฝากขายของผู้ฝากขาย
const fetchReturns = async (req, res) => {
    try {
        if (!req.query.vendor_id) return res.status(400).json({ message: 'กรุณาระบุผู้ฝากขาย' });
        const r = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date::text AS doc_date, t.status, t.description, t.total_qty, t.total_value_lc,
                   r.doc_no AS receipt_doc_no, w.warehouse_code,
                   (SELECT COUNT(*)::int FROM im_transaction_detail d WHERE d.header_id = t.id) AS line_count
              FROM im_transaction t
              JOIN sa_module_document d ON d.id = t.doc_id AND d.sys_doc_type = '16'
              LEFT JOIN im_transaction r ON r.id = t.ref_im_transaction_id
              LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
             WHERE t.vendor_id = $1 AND t.status <> 'Deleted'
             ORDER BY t.doc_date DESC, t.id DESC`, [req.query.vendor_id]);
        res.json(r.rows);
    } catch (error) {
        console.error('Error fetching consignment returns:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    }
};

// POST /im_consignment_settlement/return { vendor_id, receipt_id, doc_id, doc_date, warehouse_id, description, lines:[{layer_id, qty}] }
// สร้าง+โพสต์ใบคืนสินค้าฝากขาย — 1 ใบต่อ (ใบรับฝากขาย × คลัง), จำนวนไม่เกินคงเหลือของชั้นที่เลือก
const createReturn = async (req, res) => {
    const { vendor_id, receipt_id, doc_id, warehouse_id, description, lines } = req.body || {};
    const docDate = req.body?.doc_date || today();
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await ensureSchema(client);
        const bad = (m) => Object.assign(new Error(m), { status: 400 });
        if (!vendor_id || !receipt_id || !doc_id || !warehouse_id) throw bad('กรุณาระบุผู้ฝากขาย ใบรับฝากขาย ประเภทเอกสาร และคลัง');
        if (!Array.isArray(lines) || !lines.some(l => Number(l.qty) > 0)) throw bad('กรุณาระบุจำนวนที่จะคืนอย่างน้อย 1 รายการ');
        await client.query('BEGIN');
        const layers = (await client.query(`${STOCK_SELECT} AND l.id = ANY($1::int[])`, [lines.map(l => Number(l.layer_id))])).rows;
        const byId = Object.fromEntries(layers.map(l => [l.layer_id, l]));
        // รวมตามคีย์ยอดคงเหลือ (สินค้า × ตำแหน่ง × ล็อต) — Serial แยกบรรทัด
        const groups = new Map();
        for (const x of lines) {
            const q = Number(x.qty) || 0;
            if (q <= 0) continue;
            const l = byId[Number(x.layer_id)];
            if (!l) throw bad('ไม่พบสินค้าฝากขายคงเหลือที่เลือก กรุณาโหลดใหม่');
            if (Number(l.receipt_id) !== Number(receipt_id) || Number(l.vendor_id) !== Number(vendor_id) || Number(l.warehouse_id) !== Number(warehouse_id)) {
                throw bad(`${l.item_code}: ไม่ได้อยู่ในใบรับฝากขาย/คลังที่เลือก`);
            }
            if (q > Number(l.remaining_qty) + 0.0000005) throw bad(`${l.item_code}: คืนได้ไม่เกินคงเหลือ ${Number(l.remaining_qty)}`);
            if (l.costing_method === 'SPECIFIC' && q !== 1) throw bad(`${l.item_code}: สินค้า Serial คืนได้ครั้งละ 1`);
            const k = l.costing_method === 'SPECIFIC' ? `S${l.layer_id}` : `${l.item_id}|${l.location_id ?? ''}|${l.lot_no ?? ''}`;
            const g = groups.get(k) || { l, qty: 0 };
            g.qty += q;
            groups.set(k, g);
        }
        const docLines = [];
        for (const { l, qty } of groups.values()) {
            const bal = (await client.query(`SELECT qty_on_hand FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY}`,
                [l.item_id, l.warehouse_id, l.location_id || null, l.lot_no || null])).rows[0];
            const sys = l.costing_method === 'SPECIFIC' ? 1 : Number(bal?.qty_on_hand || 0);
            docLines.push({
                item_id: l.item_id, item_code: l.item_code, item_name: l.item_name_th, location_id: l.location_id,
                lot_no: l.lot_no, serial_no: l.serial_no, system_qty: sys, counted_qty: l.costing_method === 'SPECIFIC' ? 0 : sys - qty,
                unit_cost: null, description: `คืนจาก ${l.receipt_doc_no}`,
            });
        }
        const receipt = (await client.query(`SELECT doc_no, branch_id, currency_id, currency_code, exchange_rate FROM im_transaction WHERE id = $1`, [receipt_id])).rows[0];
        const id = await insertAndPostAdjustment(client, {
            docId: Number(doc_id), sysDocType: '16', docDate, warehouseId: Number(warehouse_id), vendorId: Number(vendor_id),
            refImTransactionId: Number(receipt_id), refDocNo: receipt?.doc_no || null,
            description: description || `คืนสินค้าฝากขาย ${receipt?.doc_no || ''}`.trim(),
            branchId: receipt?.branch_id || null, createdBy: userName, lines: docLines, action: 'Post',
        });
        const row = (await client.query(`SELECT id, doc_no, total_value_lc FROM im_transaction WHERE id = $1`, [id])).rows[0];
        await client.query('COMMIT');
        res.status(201).json(row);
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error('Error creating consignment return:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

module.exports = {
    fetchApDocTypes, fetchReturnDocTypes, fetchVendors, fetchStock,
    fetchPending, previewSettlement, postSettlement, fetchSettled,
    reverseSettlement, repostSettlement, deleteSettlement, voidSettlement, computeSettlementBlocks,
    fetchReturns, createReturn,
};
