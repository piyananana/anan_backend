// controllers/im/imTransactionController.js — im_transaction (ปรับยอดสินค้า/นับสต็อค และในอนาคต ISS/TRF/GRN/DLN family)
// v1: doc_code='AJS' เท่านั้น — ตั้งยอดสินค้าด้วยการนับสต็อค เขียนลง im_stock_balance/im_stock_layer (sub-ledger
// ที่มีอยู่แล้วแบบ read-only) และโพสต์ GL ตรง (target_module='NONE' ตาม im_gl_account_setup)
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { ensureImItemTable } = require('./imItemController');
const { resolveFactor } = require('../../utils/uom');
const { normalizeImLines, ensureImLineUomColumns, toBasePrice, lineEffFactor, toDocUnitLines, resolveOrderLineUom } = require('../../utils/imLineUom');
const { getBaseCurrencyCode, getBaseCurrency } = require('../../utils/baseCurrency');
const { ensureImWarehouseTable } = require('./imWarehouseController');
const { ensureImLocationTable } = require('./imLocationController');
const { ensureImUomTable } = require('./imUomController');
const { ensureImStockBalanceTable } = require('./imStockBalanceController');
const { ensureImStockLayerTable } = require('./imStockLayerController');
const { fetchSetupByDocCode, resolveTargetDoc, resolveReceiptDoc, ensureImGlAccountSetupTable } = require('./imGlAccountSetupController');
const { deleteBankItems } = require('../../utils/cmBankItems');
const { fetchMode } = require('./imAccountingSettingController');
const { resolveItemModes } = require('../../utils/imAccountingMode');
const { fetchMoGlSetup } = require('../mo/moGlAccountSetupController');
const { today: todayYmd, ymd } = require('../../utils/dateUtil');
const LOT = require('../../utils/imLot'); // ทะเบียนล็อต + ควบคุมล็อต (lot/serial ขั้นที่ 1, 2026-12-05)
const SER = require('../../utils/imSerial'); // ทะเบียนซีเรียล + หลายซีเรียลต่อบรรทัด (lot/serial ขั้นที่ 3, 2026-12-05)
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { imClosedPeriodName, imClosedMessage, assertImNotClosed } = require('../../utils/imClosingLock');
const { branchCodeSql } = require('../../utils/taxBranch');
const { ensureVtSchema, zeroRateCodes } = require('../../utils/vtSchema');
const { IM_CHECK_TYPES, ensureCreditSchema, imDocAmount, assertCreditForPost, loadCreditApprovals } = require('../../utils/creditCheck');
const { resolveArAccountId } = require('../../utils/arAccount');
const { resolveApAccountId } = require('../../utils/apAccount');
const { calcLineAmounts, netUnitPrice, netUnitPriceSql, ensureSoPriceColumns, ensurePoPriceColumns, computeSalesDiscounts, parseStepDiscount, ensureArDiscountColumns } = require('../../utils/vatCalc');
const { headerDims, lineDims, ensureDetailDimColumns, detailDimParams, assertRequiredDims, assertRequiredBranch } = require('../../utils/glDims');
// บรรทัด IM: บัญชีที่ใช้ลงบัญชีของบรรทัด (เบิกสินค้า '60') + มิติของบรรทัด — utils/glDims.js
const ensureImLineGlColumns = (db) => ensureDetailDimColumns(db, 'im_transaction_detail', [['gl_account_id', 'INTEGER']]);

// ตรวจวงเงินเครดิตก่อนโพสต์เอกสารฝั่งขาย (ส่งสินค้า/รับคืน/ลดหนี้/เพิ่มหนี้ลูกหนี้) — เกินและยังไม่ได้รับอนุมัติ = throw
const checkImCreditForPost = async (client, { docId, customerId, details, id, row, exchangeRate, priceIncludesVat }) => {
    const d = (await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id=$1`, [docId])).rows[0];
    if (!d || !IM_CHECK_TYPES.includes(d.sys_doc_type)) return;
    await assertCreditForPost(client, {
        customerId, amount: imDocAmount(d.sys_doc_type, details, exchangeRate, priceIncludesVat === true), excludeImId: id || 0, row,
    });
};

// ยอดบรรทัดของเอกสาร AP/AR ที่สร้างอัตโนมัติ — price = ราคาที่กรอก (unit_cost_fc / billed_unit_cost_fc / unit_price)
// ตามตัวเลือกราคารวม VAT ของหัวเอกสารและส่วนลด % ของบรรทัด, qty = จำนวนบวก, rate = อัตราแลกเปลี่ยน
// ยอดบาท: ฐาน = ยอดก่อน VAT × อัตรา, VAT ของราคาไม่รวม VAT คิดจากฐานบาท (เหมือนเดิม) ราคารวม VAT = ยอดรวมบาท − ฐานบาท
const imLineAmounts = (d, header, price, qty, rate) => {
    const vatType = d.vat_type || 'NOVAT';
    const vatRate = vatType === 'NOVAT' ? 0 : (Number(d.vat_rate) || 0);
    const incl = header.price_includes_vat === true && vatRate > 0;
    const fc = calcLineAmounts({ qty, price, discountPercent: d.discount_percent, discountAmount: d.discount_amount ?? null, vatRate, priceIncludesVat: incl });
    const netLc = round2(fc.net * rate);
    const vatLc = incl ? round2(round2(fc.total * rate) - netLc) : round2(netLc * vatRate / 100);
    const grossLc = round2(fc.gross * rate);
    return { vatType, vatRate, fc, grossLc, discountLc: round2(grossLc - netLc), netLc, vatLc, totalLc: round2(netLc + vatLc) };
};

// ฝั่งซื้อ: ราคาที่กรอกคือ unit_cost_fc (สกุลเงินเอกสาร) — เอกสารเก่าที่ไม่มีใช้ unit_cost (LC) ไม่มีส่วนลด/ราคารวม VAT
const apLineAmounts = (d, header, qty, rate) => {
    const hasFc = d.unit_cost_fc != null;
    const priceFc = hasFc ? Number(d.unit_cost_fc) : (Number(d.unit_cost) || 0);
    const amt = hasFc ? imLineAmounts(d, header, priceFc, qty, rate)
        : imLineAmounts({ ...d, discount_percent: 0 }, {}, priceFc, qty, 1);
    return { ...amt, priceFc, discountPercent: hasFc ? (Number(d.discount_percent) || 0) : 0 };
};

// ต้นทุนต่อหน่วย (LC) จากราคาที่กรอกในสกุลเงินเอกสาร — ก่อน VAT × อัตรา ไม่หักส่วนลด: ส่วนลดรับฝั่งซื้อแยกลงบัญชี
// ส่วนลดรับบนใบตั้งหนี้/ใบลดหนี้/ใบเพิ่มหนี้ AP เหมือนใบตั้งหนี้ AP (user decision 2026-10-31) สต็อกจึงตีมูลค่าก่อนส่วนลด
const imUnitCostLc = (d, priceFc, includesVat, rate) => netUnitPrice({
    price: priceFc, discountPercent: 0, vatRate: d.vat_rate,
    noVat: !d.vat_type || d.vat_type === 'NOVAT', priceIncludesVat: includesVat === true,
}) * rate;
// รายการส่วนลดรับของใบตั้งหนี้/ใบลดหนี้/ใบเพิ่มหนี้ AP ที่สร้างจาก IM — บัญชีส่วนลดของประเภทเอกสาร AP ปลายทาง
// (เหมือน postGlEntry ของ AP) ใบตั้งหนี้/ใบเพิ่มหนี้ = Cr, ใบลดหนี้ = Dr (กลับรายการ) — ต้องตั้งบัญชีก่อนเมื่อมีส่วนลด
// เพราะสต็อกตีมูลค่าก่อนส่วนลด จะ fallback เป็นยอดหลังส่วนลดแบบ AP ไม่ได้
const imPurchaseDiscountLine = (apSetup, apDocCode, discLc, discFc, description, isCredit) => {
    discLc = round2(discLc); discFc = round2(discFc);
    if (discLc === 0 && discFc === 0) return null;
    const accountId = Number(apSetup?.discount_account_id) || null;
    if (!accountId) throw new Error(`เอกสารมีส่วนลด — กรุณาตั้งค่าบัญชีส่วนลดรับ (discount_account_id) ใน ตั้งค่าบัญชี AP สำหรับประเภทเอกสาร ${apDocCode}`);
    return {
        account_id: accountId, description,
        debit_lc: isCredit ? discLc : 0, credit_lc: isCredit ? 0 : discLc,
        debit_fc: isCredit ? discFc : 0, credit_fc: isCredit ? 0 : discFc,
    };
};
const sendImError = (res, error) => res.status(httpStatus(error)).json({
    message: error.message || 'Internal server error',
    ...(error.code === 'CREDIT_LIMIT' ? { code: error.code, credit: error.credit } : {}),
    ...(['OVER_PLAN', 'SHORT', 'BACKFLUSH_SHORT', 'LOT_REQUIRED', 'LOT_EXPIRY_REQUIRED', 'LOT_BLOCKED', 'LOT_EXPIRED',
        'SERIAL_DUP', 'SERIAL_COUNT', 'SERIAL_IN_STOCK', 'SERIAL_NOT_IN_STOCK', 'SERIAL_LOT_MISMATCH', 'SERIAL_USED_LATER'].includes(error.code) ? { code: error.code } : {}),
    ...(error.code === 'LOT_NEAR_EXPIRY' ? { code: error.code, lots: error.lots, can_confirm: error.can_confirm } : {}),
    ...(error.code === 'BACKDATED' ? { code: error.code, later_docs: error.later_docs, later_total: error.later_total } : {}),
});
const { ensureSalespersonTable, saveDocSalespersons, loadSalespersons, copySalespersons } = require('../../utils/docSalesperson');

// พนักงานขายของเอกสารฝั่งขาย (ส่งสินค้า/รับคืน/ลดหนี้/เพิ่มหนี้ลูกหนี้) — คัดลอกไปใบแจ้งหนี้ AR ที่สร้างอัตโนมัติ
// สร้างทั้งของ IM และ AR พร้อมกัน (เรียกด้วย pool นอก transaction) เพราะ Post IM คัดลอกไป AR
const ensureImSalesperson = async (db) => {
    await ensureSalespersonTable(db, 'ar_transaction_salesperson', 'ar_transaction', 'header_id');
    await ensureSalespersonTable(db, 'im_transaction_salesperson', 'im_transaction', 'header_id');
};
const saveImSalespersons = (client, id, list) =>
    saveDocSalespersons(client, 'im_transaction_salesperson', 'header_id', id, list);

// ปัดเป็น 2 ตำแหน่ง (ปัดครึ่งหนีศูนย์แบบเดียวกับ numeric ของ PostgreSQL) — ทุกยอดที่ลง GL/AP/AR ต้องปัดทีละบรรทัด
// ก่อนรวม ไม่งั้นฐานข้อมูลปัดแต่ละช่องแยกกันแล้วเดบิต/เครดิตต่างกัน 0.01 (เช่น 40.3333 + VAT 2.8233 = 43.1566:
// ปัดแยกได้ 40.33 + 2.82 = 43.15 แต่ยอดรวมปัดได้ 43.16)
const round2 = (n) => {
    const r = Math.round(Math.abs(Number(n) || 0) * 100 + 1e-7) / 100;
    return n < 0 ? -r : r;
};

// --- Schema ---
const ensureImTransactionTable = async (client) => {
    await ensureImItemTable(client);
    await ensureImWarehouseTable(client);
    await ensureImLocationTable(client);
    await ensureImUomTable(client);
    await ensureImStockBalanceTable(client);
    await ensureImStockLayerTable(client);
    // lazy require — fetchRowById's LEFT JOIN po_transaction (ref_po_id) needs this table to exist even if no PO
    // endpoint has ever been hit yet; circular-require-safe for the same reason as postDetailLines' lazy require above
    await require('../po/poTransactionController').ensurePoTransactionTable(client);
    // เหตุผลเดียวกันฝั่งขาย — fetchRowById's LEFT JOIN so_transaction (ref_so_id) ต้องมีตารางนี้อยู่ก่อนเสมอ
    await require('../so/soTransactionController').ensureSoTransactionTable(client);
    // เหตุผลเดียวกัน — fetchRowById's LEFT JOIN mo_header (ref_mo_id) ต้องมีตารางนี้อยู่ก่อนเสมอ
    await require('../mo/moHeaderController').ensureMoHeaderTable(client);
    await client.query(`
        CREATE TABLE IF NOT EXISTS im_transaction (
            id              SERIAL PRIMARY KEY,
            doc_id          INTEGER NOT NULL REFERENCES sa_module_document(id),
            doc_no          VARCHAR(50) NOT NULL,
            doc_code        VARCHAR(10) NOT NULL,
            doc_date        DATE NOT NULL,
            period_id       INTEGER REFERENCES gl_posting_period(id),
            warehouse_id    INTEGER NOT NULL REFERENCES im_warehouse(id),
            to_warehouse_id INTEGER REFERENCES im_warehouse(id),
            ref_no          VARCHAR(50),
            ref_doc_id      INTEGER,
            ref_doc_no      VARCHAR(50),
            description     TEXT,
            status          VARCHAR(20) NOT NULL DEFAULT 'Draft',
            gl_entry_id     INTEGER,
            total_qty       NUMERIC(20,6) NOT NULL DEFAULT 0,
            total_value_lc  NUMERIC(18,4) NOT NULL DEFAULT 0,
            dim1_id INTEGER, dim2_id INTEGER, dim3_id INTEGER, dim4_id INTEGER, dim5_id INTEGER,
            branch_id       INTEGER REFERENCES cd_branch(id),
            created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            created_by      VARCHAR(100),
            updated_by      VARCHAR(100)
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_transaction_date      ON im_transaction(doc_date)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_transaction_status    ON im_transaction(status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_transaction_warehouse ON im_transaction(warehouse_id)`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS im_transaction_detail (
            id                       SERIAL PRIMARY KEY,
            header_id                INTEGER NOT NULL REFERENCES im_transaction(id) ON DELETE CASCADE,
            line_no                  INTEGER NOT NULL,
            item_id                  INTEGER NOT NULL REFERENCES im_item(id),
            item_code                VARCHAR(30),
            item_name                VARCHAR(200),
            location_id              INTEGER REFERENCES im_location(id),
            lot_no                   VARCHAR(50),
            serial_no                VARCHAR(50),
            uom_id                   INTEGER REFERENCES im_uom(id),
            system_qty               NUMERIC(20,6),
            counted_qty              NUMERIC(20,6),
            qty                      NUMERIC(20,6),
            unit_cost                NUMERIC(18,4),
            balance_qty_before       NUMERIC(20,6),
            balance_avg_cost_before  NUMERIC(18,4),
            total_value_lc           NUMERIC(18,4),
            description              TEXT
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_transaction_detail_header ON im_transaction_detail(header_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_transaction_detail_item   ON im_transaction_detail(item_id)`);

    // สำหรับ TRF (โอนสินค้า) — ฝั่งปลายทาง (location_id/balance_*_before เดิม = ฝั่งต้นทางเสมอ)
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS to_location_id             INTEGER REFERENCES im_location(id)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS to_balance_qty_before      NUMERIC(20,6)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS to_balance_avg_cost_before NUMERIC(18,4)`).catch(() => {});
    // โหมดบัญชีสินค้าที่ใช้จริงตอน Post ต่อบรรทัด (to_gl_mode = ฝั่งคลังปลายทางของ TRF) — ใช้ตอน Post AP/GL ภายหลัง ('12'),
    // ปิดงวด และตรวจย้อนหลัง (ดู utils/imAccountingMode.js, project_im_mixed_accounting_mode)
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS gl_mode    VARCHAR(10)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS to_gl_mode VARCHAR(10)`).catch(() => {});
    // บรรทัด Periodic ของเบิกสินค้า ('60') ที่ลงบัญชีตอน Post แล้ว (Dr เบิกใช้ / Cr ซื้อ) — ปิดงวดไม่คิดต้นทุนซ้ำ (2026-12-07)
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS periodic_gl_posted BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});

    // สำหรับ GRN ('10' รับสินค้า / '11' รับสินค้า+ตั้งหนี้อัตโนมัติ) — ผู้ขาย + ลิงก์ไปยัง ap_transaction ที่สร้างให้
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS vendor_id               INTEGER REFERENCES ap_vendor(id)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS vendor_code             VARCHAR(20)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS vendor_name_th          VARCHAR(200)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS linked_ap_transaction_id INTEGER`).catch(() => {});

    // สำหรับ '12' (รับสินค้า รอตั้งหนี้) — ต้นทุนจริงตามใบกำกับ (อาจต่างจาก unit_cost ที่ใช้ตีมูลค่าสต็อกตอนรับของ)
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS billed_unit_cost NUMERIC(18,4)`).catch(() => {});

    // สำหรับ DLN ('30' ส่งสินค้า / '31' ส่งสินค้า+ตั้งหนี้อัตโนมัติ / '32' ส่งสินค้ารอตั้งหนี้) — ลูกค้า + ลิงก์ไปยัง
    // ar_transaction ที่สร้างให้ (ฝั่งขาย มิเรอร์ vendor_id/linked_ap_transaction_id ของ GRN)
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS customer_id             INTEGER REFERENCES ar_customer(id)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS customer_code           VARCHAR(20)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS customer_name_th        VARCHAR(200)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS linked_ar_transaction_id INTEGER`).catch(() => {});

    // สำหรับ '31'/'32' — ราคาขายต่อหน่วย ใช้คำนวณรายได้ตอนสร้าง ar_transaction (ต่างจาก unit_cost ที่ตัดจาก stock
    // ledger เอง ไม่มีผลต่อการตีมูลค่าสต็อกใดๆ จึงไม่ต้องมีคอลัมน์คู่แบบ billed_unit_cost — แก้ไขได้ตรงๆ ก่อน Post)
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS unit_price NUMERIC(18,4)`).catch(() => {});

    // สำหรับ '15'/'35' (คืนสินค้าผู้ขาย/รับคืนจากลูกค้า) — อ้างอิงเอกสารต้นฉบับ (GRN/DLN) เพื่อติดตามจำนวนคืนบางส่วน
    // (partial return) ระดับหัวเอกสารเก็บไว้เพื่อความสะดวกในการแสดงผล/กรอง ส่วนการตรวจคงเหลือที่คืนได้จริงคำนวณจาก
    // ระดับบรรทัดเสมอ (ref_im_transaction_detail_id) — เอกสารต้นฉบับหนึ่งใบอาจถูกคืนหลายครั้ง (คนละบรรทัด/คนละใบ)
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS ref_im_transaction_id INTEGER REFERENCES im_transaction(id)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS ref_im_transaction_detail_id INTEGER REFERENCES im_transaction_detail(id)`).catch(() => {});

    // สำหรับ GRN ('10'/'11'/'12') ที่รับสินค้าตามใบสั่งซื้อ (PO, sys_module='51') — header ref_po_id เก็บไว้เพื่อ
    // ความสะดวกในการแสดงผล/กรองเมื่อ GRN มาจาก PO ใบเดียว (กรณีปกติ) ส่วนการตรวจ/ติดตามจำนวนคงเหลือที่รับได้จริง
    // คำนวณระดับบรรทัดเสมอ (ref_po_detail_id) เพื่อรองรับ GRN ที่รวมหลายบรรทัดจากหลาย PO — มิเรอร์
    // ref_im_transaction_id/ref_im_transaction_detail_id ของ return doc ข้างบนทุกประการ ดู validatePoReceivableQty/
    // refreshPoStatus ใน poTransactionController.js สำหรับตรรกะการตรวจ+อัปเดตสถานะ PO
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS ref_po_id INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS ref_po_detail_id INTEGER`).catch(() => {});

    // สำหรับ DLN ('30'/'31'/'32') ที่ส่งสินค้าตามใบสั่งขาย (SO, sys_module='41') — มิเรอร์ ref_po_id/ref_po_detail_id
    // ข้างบนทุกประการ ฝั่งขาย ดู validateSoDeliverableQty/refreshSoStatus ใน soTransactionController.js
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS ref_so_id INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS ref_so_detail_id INTEGER`).catch(() => {});
    // เลขที่/วันที่ใบสั่งซื้อของลูกค้า (ฝั่งขาย) — ดึงจากใบสั่งขายที่อ้างอิงเป็นค่าเริ่มต้น แก้ไขได้, ส่งต่อไปใบแจ้งหนี้ AR
    await client.query(`
        ALTER TABLE im_transaction
            ADD COLUMN IF NOT EXISTS customer_po_no   VARCHAR(50),
            ADD COLUMN IF NOT EXISTS customer_po_date DATE`).catch(() => {});
    // ข้อความท้ายรายการสินค้า (หลายบรรทัด) — พิมพ์ใต้รายการสุดท้ายในแบบฟอร์ม ไม่ใช่หมายเหตุหัว/ท้ายเอกสาร (user 2026-12-11)
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS line_footer_text TEXT`).catch(() => {});
    // ใบแจ้งหนี้ AR ที่สร้างจากใบส่งสินค้า (postArBillFromDln) คัดลอกใบสั่งซื้อลูกค้าไปด้วย
    await client.query(`ALTER TABLE ar_transaction ADD COLUMN IF NOT EXISTS customer_po_no VARCHAR(50), ADD COLUMN IF NOT EXISTS customer_po_date DATE`).catch(() => {});

    // สำหรับ '90' (เบิกวัตถุดิบเข้าผลิต) / '95' (รับสินค้าเข้าคลังจากการผลิต) ที่อ้างอิงใบสั่งผลิต (MO, sys_module=
    // '61') — มิเรอร์ ref_po_id/ref_po_detail_id ทุกประการ header ref_mo_id เก็บไว้เพื่อความสะดวกในการแสดงผล/กรอง
    // (ธุรกรรมหนึ่งใบอ้างอิง MO ใบเดียวเสมอ ไม่เหมือน GRN ที่รวมได้หลาย PO) ส่วนการตรวจ/ติดตามจำนวนคงเหลือที่เบิก/
    // รับได้จริงคำนวณระดับบรรทัดเสมอ (ref_mo_component_detail_id สำหรับ '90', ref_mo_output_detail_id สำหรับ '95'
    // — บรรทัดหนึ่งอ้างอิงได้แค่ฝั่งเดียวเท่านั้น) ดู validateMoComponentIssueQty/validateMoOutputReceiptQty/
    // refreshMoStatus ใน moHeaderController.js สำหรับตรรกะการตรวจ+อัปเดตสถานะ MO
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS ref_mo_id INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS ref_mo_component_detail_id INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS ref_mo_output_detail_id INTEGER`).catch(() => {});
    // เฉพาะ '95' ที่ MO ใช้ costing_method='STANDARD' — unit_cost ของบรรทัด (Dr สินค้า) ถูกตรึงไว้ที่
    // im_item.standard_cost แล้ว ไม่ใช่ต้นทุนจริงที่เกิดขึ้น mo_actual_unit_cost เก็บต้นทุนจริงต่อหน่วยไว้แยกเพื่อให้
    // postGlEntry คำนวณผลต่างมาตรฐาน/จริงไปลง variance_account_id ทันทีตอน Post (ไม่รอ Close MO) — NULL เสมอสำหรับ
    // MO ที่ใช้ costing_method='ACTUAL' (unit_cost ก็คือต้นทุนจริงอยู่แล้ว ไม่มีผลต่างให้คำนวณ) ดู
    // computeMoReceiptUnitCost/createMoReceipt ด้านล่าง และ postGlEntry (sysDocType==='95' branch)
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS mo_actual_unit_cost NUMERIC(18,4)`).catch(() => {});
    // MOR ของใบสั่งผลิตที่คิดโสหุ้ยเป็น % — ส่วนโสหุ้ยต่อหน่วยที่ปันเข้างานตอนรับ (Dr WIP / Cr โสหุ้ยที่ปันเข้างาน)
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS mo_applied_overhead_unit_cost NUMERIC(18,4)`).catch(() => {});
    // เหตุผลการเบิก/รับเกินแผนของใบสั่งผลิต (user 2026-12-04) — ต้องมีเมื่อจำนวนเกินคงเหลือตามแผน
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS mo_over_reason TEXT`).catch(() => {});

    // VAT ต่อบรรทัด — ใช้เฉพาะประเภทเอกสารที่สร้าง/อ้างอิงใบกำกับ AP/AR อัตโนมัติ ('11'/'12'/'15'/'20'/'25'/'31'/
    // '32'/'35'/'40'/'45') อ้างอิง cd_vat_rate เดียวกับที่ AR/AP ใช้ (vat_type=vat_code, vat_rate=snapshot ณ ตอนโพสต์
    // เหมือนที่ ar/apTransactionController.js เก็บ) — ไม่มี is_deferred_vat เหมือน AR เพราะ IM Post ครั้งเดียวจบ
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS vat_type VARCHAR(10)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS vat_rate NUMERIC(5,2)`).catch(() => {});

    // สกุลเงินต่างประเทศ (เฉพาะฝั่งรับจากผู้ขาย — GRN family '10'/'11'/'12'/'13' + คืนสินค้า/AP CN/DN '15'/'20'/'25')
    // มิเรอร์ po_transaction ทุกประการ: unit_cost (LC, คอลัมน์เดิม) ยังคงเป็นค่าที่ใช้ตีมูลค่าสต็อก/โพสต์ GL เหมือนเดิม
    // ทุกจุด ไม่แตะ — unit_cost_fc/billed_unit_cost_fc (ใหม่) เป็นแค่ค่าที่ผู้ใช้กรอกจริงในสกุลเงินผู้ขาย ระบบคำนวณ
    // unit_cost = unit_cost_fc * exchange_rate ให้ตอนบันทึก เพื่อให้ FIFO/ถัวเฉลี่ย/GL posting/รายงานทุกตัวที่มีอยู่
    // เดิมทำงานถูกต้องโดยไม่ต้องแก้ไขเลย (ดู plan: "แปลงตอนกรอก ไม่ใช่เก็บเป็น FC ตลอดสาย")
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS currency_id   INTEGER REFERENCES cd_currency(id)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS currency_code VARCHAR(10) DEFAULT 'THB'`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS exchange_rate NUMERIC(15,6) NOT NULL DEFAULT 1`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS unit_cost_fc        NUMERIC(18,4)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS billed_unit_cost_fc NUMERIC(18,4)`).catch(() => {});

    // ของแถม — flag ระดับบรรทัด ใช้ได้ทั้งฝั่งรับ (GR family) และฝั่งขาย (DL family) เมื่อติ๊กไว้ ฝั่งรับจะยกเว้นการ
    // บังคับ unit_cost>0 (ปล่อยเป็น 0 ได้ ไม่มีบัญชี GL ใหม่ — Dr สินค้าคงคลัง 0 / Cr GR-IR 0 ตามค่าเดิมที่มีอยู่แล้ว
    // เพราะ unit_cost ขับทั้งมูลค่าสต็อกและยอดตั้งหนี้ AP อยู่แล้ว) ส่วนฝั่งขาย unit_price จะถูก auto-zero + lock
    // (COGS ยังตัดตามปกติจาก unit_cost, revenue เป็น 0) — เป็นแค่ flag เพื่อความชัดเจน/ตรวจสอบย้อนหลัง ไม่กระทบ
    // logic การผ่านบัญชีใดๆ ที่มีอยู่เดิม
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS is_free BOOLEAN NOT NULL DEFAULT false`).catch(() => {});

    // ราคารวม VAT (ระดับเอกสาร) + ส่วนลด % ต่อบรรทัด — ราคาที่กรอก (unit_cost_fc / billed_unit_cost_fc / unit_price) เก็บตามที่
    // กรอก ส่วน unit_cost / billed_unit_cost (LC) = ราคาหลังส่วนลด ก่อน VAT × อัตราแลกเปลี่ยน (ต้นทุนสต็อก) — ยอดของเอกสาร
    // AP/AR ที่สร้างอัตโนมัติคิดด้วย utils/vatCalc.js (user-approved 2026-10-31, ดู project_vat_discount_deposit)
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS price_includes_vat BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    // วันที่ใบกำกับผู้ขาย ('11'/'12') — วันที่/งวดของใบตั้งหนี้ AP อัตโนมัติ + วันที่ใบกำกับในรายงานภาษีซื้อ (ว่าง = วันที่รับสินค้า)
    await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS vendor_invoice_date DATE`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS discount_percent NUMERIC(7,4) NOT NULL DEFAULT 0`).catch(() => {});
    // บรรทัดสินค้าบริการ/ไม่นับสต็อก (im_item.item_type <> 'STOCK') ในเอกสารฝั่งขาย — ไม่เคลื่อนไหวสต็อก ไม่มีต้นทุน
    // ลงแค่รายได้ในใบแจ้งหนี้/ใบลดหนี้/ใบเพิ่มหนี้ลูกหนี้ รายงานสต็อกและปิดงวดกรองบรรทัดเหล่านี้ออก (ตั้งค่าตอนบันทึก)
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS is_non_stock BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    // ส่วนลดเอกสารขาย (ดู computeSalesDiscounts ใน utils/vatCalc.js): ขั้นบันได "10+5+2" + ส่วนลดเงินของบรรทัด +
    // ส่วนที่ปันมาจากส่วนลดท้ายบิล % และส่วนลดเงินสดท้ายบิล — discount_amount = รวมทั้งหมด (หน่วยเดียวกับราคาที่กรอก)
    // ใช้คำนวณยอดแทน discount_percent เมื่อมีค่า; discount_percent เก็บเป็น % เทียบเท่า (ทศนิยม 8 ตำแหน่ง) ให้ query ที่คิด %
    // ตรวจชนิดก่อน — มีวิว v_sales_line/v_purchase_line อ้างคอลัมน์นี้ ALTER TYPE จะล้มเสมอและทำให้ transaction ของ createTransaction ใช้ไม่ได้
    await require('../../utils/schemaOnce').setNumericType(client, 'im_transaction_detail', 'discount_percent', 14, 8).catch(() => {});
    await client.query(`ALTER TABLE im_transaction_detail
        ADD COLUMN IF NOT EXISTS discount_text VARCHAR(40),
        ADD COLUMN IF NOT EXISTS line_discount_amount NUMERIC(18,4) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS bill_discount_amount NUMERIC(18,4) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(18,4)`).catch(() => {});
    await client.query(`ALTER TABLE im_transaction
        ADD COLUMN IF NOT EXISTS bill_discount_percent NUMERIC(7,4) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS cash_discount_amount NUMERIC(18,4) NOT NULL DEFAULT 0`).catch(() => {});
    // ราคาขายสุทธิ/หน่วย (ก่อนส่วนลดท้ายบิล) ที่ผู้ใช้กรอกเอง — จำค่าไว้แสดง/คำนวณส่วนลด (เงิน) ใหม่เมื่อจำนวนหรือราคาเปลี่ยน
    // การลงบัญชีใช้ line_discount_amount เหมือนเดิม (null = ไม่ได้กรอก)
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS net_unit_price NUMERIC(18,4)`).catch(() => {});
    // หน่วยนับหลายหน่วย (ขั้นที่ 2): จำนวน/ราคาตามหน่วยในเอกสาร + อัตราแปลง snapshot — ดู utils/imLineUom.js
    await ensureImLineUomColumns(client);
    // เงื่อนไขเครดิตของเอกสารขาย (ค่าเริ่มต้นจากลูกค้า แก้ได้) → วันครบกำหนดของใบแจ้งหนี้ AR อัตโนมัติ
    await client.query(`ALTER TABLE im_transaction
        ADD COLUMN IF NOT EXISTS credit_term_months INTEGER,
        ADD COLUMN IF NOT EXISTS credit_term_days INTEGER,
        ADD COLUMN IF NOT EXISTS due_date DATE`).catch(() => {});
    // เอกสาร AP/AR ที่สร้างอัตโนมัติเก็บตัวเลือกเดียวกัน (คอลัมน์ของ AP/AR เอง — เผื่อยังไม่เคยบันทึกเอกสาร AP/AR หลังเพิ่มคอลัมน์)
    await client.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS price_includes_vat BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    await client.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS tax_invoice_no VARCHAR(50)`).catch(() => {});
    await client.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS tax_invoice_date DATE`).catch(() => {});
    await client.query(`ALTER TABLE ar_transaction ADD COLUMN IF NOT EXISTS price_includes_vat BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    // เงินมัดจำที่เลือกหักในใบตั้งหนี้/ใบแจ้งหนี้ที่สร้างอัตโนมัติ ('11'/'12' → ใบจ่ายมัดจำ AP, '31'/'32' → ใบรับมัดจำ AR)
    // เก็บไว้ที่เอกสาร IM จนถึงตอนสร้างใบตั้งหนี้ แล้วบันทึกเป็น apply_type 'inv_advance' ของใบนั้น
    await client.query(`
        CREATE TABLE IF NOT EXISTS im_transaction_advance (
            id                SERIAL PRIMARY KEY,
            header_id         INTEGER NOT NULL REFERENCES im_transaction(id) ON DELETE CASCADE,
            advance_id        INTEGER NOT NULL,
            applied_amount_fc NUMERIC(18,2) NOT NULL
        )
    `);
    await ensureCashSaleSchema(client);

    // audit ของการตัดต้นทุนจาก layer เดิม (FIFO/SPECIFIC เมื่อ variance ติดลบ) — ใช้ตอน Void เพื่อคืนค่า remaining_qty ให้ตรงเป๊ะ
    await client.query(`
        CREATE TABLE IF NOT EXISTS im_stock_layer_consumption (
            id          SERIAL PRIMARY KEY,
            layer_id    INTEGER NOT NULL REFERENCES im_stock_layer(id),
            header_id   INTEGER NOT NULL REFERENCES im_transaction(id) ON DELETE CASCADE,
            detail_id   INTEGER REFERENCES im_transaction_detail(id) ON DELETE CASCADE,
            qty         NUMERIC(20,6) NOT NULL,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_im_stock_layer_consumption_header ON im_stock_layer_consumption(header_id)`);
    // Consignment Settlement — เมื่อการตัด layer นี้ถูกรวมเข้าใบตั้งหนี้ AP ให้ผู้ฝากขายแล้ว (เฉพาะ layer ที่มาจาก
    // เอกสารรับฝากขาย sys_doc_type='13') กันไม่ให้ถูกดึงมา settle ซ้ำ และกันไม่ให้ Void เอกสารขายทับ (ดู
    // imConsignmentSettlementController.js)
    await client.query(`ALTER TABLE im_stock_layer_consumption ADD COLUMN IF NOT EXISTS settlement_ap_transaction_id INTEGER`).catch(() => {});
    // ประวัติสำหรับรายงานอายุสินค้า ณ วันที่ (user 2026-12-02): ยกเลิกเอกสารแล้วเก็บการตัดชั้นต้นทุน/ชั้นที่เอกสารสร้างไว้พร้อมวันที่ยกเลิก
    // แทนการลบ — reversed_date / voided_date; origin_date = วันที่รับเข้าเดิมของชั้นที่สร้างจากการโอนคลัง (อายุไม่เริ่มนับใหม่)
    await client.query(`ALTER TABLE im_stock_layer_consumption ADD COLUMN IF NOT EXISTS reversed_date DATE`).catch(() => {});
    await client.query(`ALTER TABLE im_stock_layer ADD COLUMN IF NOT EXISTS voided_date DATE`).catch(() => {});
    await client.query(`ALTER TABLE im_stock_layer ADD COLUMN IF NOT EXISTS origin_date DATE`).catch(() => {});
    // ฝากขาย (IM ส่วน 4, 2026-12-03): ชั้นต้นทุนจำใบรับฝากขาย ('13') ต้นทาง — ชั้นที่ปลายทางของการโอนคลังรับค่าต่อจากชั้นต้นทาง
    // ทำให้ของที่โอนไปขายที่คลังอื่นยังขึ้นให้ตั้งหนี้ผู้ฝากขาย และใบคืนสินค้าฝากขาย ('16') ตัดเฉพาะชั้นของใบรับที่อ้างอิง
    // ชั้นเก่าก่อนมีคอลัมน์: ว่าง = ใช้ source_doc_id (ชั้นที่ใบรับฝากขายสร้างเอง)
    await client.query(`ALTER TABLE im_stock_layer ADD COLUMN IF NOT EXISTS consign_receipt_id INTEGER`).catch(() => {});

    // ถอยเป็นร่าง: เก็บเลขที่รายการบัญชี / ใบตั้งหนี้ AP / AR ที่ลบไป เพื่อใช้เลขเดิมตอนโพสต์ใหม่
    // ยกเลิก: ลงรายการกลับวันที่ยกเลิก (ดู sql/im_transaction_reverse_to_draft.sql)
    for (const col of [
        'gl_doc_no VARCHAR(50)', 'linked_ap_doc_no VARCHAR(50)', 'linked_ar_doc_no VARCHAR(50)',
        'void_reason TEXT', 'voided_by VARCHAR(100)', 'voided_at TIMESTAMP', 'void_date DATE', 'void_gl_entry_id INTEGER',
        'backdate_confirmed_by VARCHAR(100)', 'backdate_confirmed_at TIMESTAMP', // ยืนยันโพสต์ย้อนวันที่ (utils/imBackdate.js)
        'posted_at TIMESTAMP', // เวลาที่โพสต์ — ลำดับเอกสารวันเดียวกันในการคำนวณต้นทุนใหม่ (utils/imRecost.js)
    ]) {
        await client.query(`ALTER TABLE im_transaction ADD COLUMN IF NOT EXISTS ${col}`).catch(() => {});
    }
    await LOT.ensureLotSchema(client); // ทะเบียนล็อต + คอลัมน์วันผลิต/วันหมดอายุของบรรทัด (lot/serial ขั้นที่ 1)
    await SER.ensureSerialSchema(client); // ทะเบียนซีเรียล (lot/serial ขั้นที่ 3)
};

// --- Helper: Generate Document Number (copied from apTransactionController.js — same per-module duplication convention as ap/ar/cm/gl) ---
// เลขที่เอกสาร: ตัวสร้างกลาง ข้ามเลขที่ใช้แล้ว (utils/docNumber.js, user 2026-11-29)
const generateDocNo = (client, docId, date, branchId = null) => require('../../utils/docNumber').generateDocNo(client, docId, date, branchId);

// --- Costing engine ---
// ตัดสิน actualUnitCost + เขียนผลลง im_stock_balance/im_stock_layer ตาม costing_method ของ item
const AVGWH = require('../../utils/imAvgWarehouse');
const STOCK_BALANCE_KEY = `item_id = $1 AND warehouse_id = $2 AND COALESCE(location_id,0) = COALESCE($3::int,0) AND COALESCE(lot_no,'') = COALESCE($4,'')`;

const upsertStockBalance = async (client, { itemId, warehouseId, locationId, lotNo, qty, avgCost, updatedBy }) => {
    await client.query(`
        INSERT INTO im_stock_balance (item_id, warehouse_id, location_id, lot_no, qty_on_hand, avg_unit_cost, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (item_id, warehouse_id, COALESCE(location_id,0), COALESCE(lot_no,''))
        DO UPDATE SET qty_on_hand = EXCLUDED.qty_on_hand, avg_unit_cost = EXCLUDED.avg_unit_cost,
                      updated_by = EXCLUDED.updated_by, updated_at = NOW()
    `, [itemId, warehouseId, locationId || null, lotNo || null, qty, avgCost, updatedBy || null]);
};

const recomputeBalanceFromLayers = async (client, { itemId, warehouseId, locationId, lotNo, updatedBy }) => {
    const aggRes = await client.query(`
        SELECT COALESCE(SUM(remaining_qty),0) AS qty,
               CASE WHEN COALESCE(SUM(remaining_qty),0) = 0 THEN 0
                    ELSE COALESCE(SUM(remaining_qty * unit_cost) / SUM(remaining_qty), 0) END AS avg_cost
        FROM im_stock_layer
        WHERE item_id = $1 AND warehouse_id = $2
          AND COALESCE(location_id,0) = COALESCE($3::int,0) AND COALESCE(lot_no,'') = COALESCE($4,'')
          AND remaining_qty > 0
    `, [itemId, warehouseId, locationId || null, lotNo || null]);
    const { qty, avg_cost } = aggRes.rows[0];
    await upsertStockBalance(client, { itemId, warehouseId, locationId, lotNo, qty, avgCost: avg_cost, updatedBy });
    return { qty: Number(qty), avgCost: Number(avg_cost) };
};

// บัญชีของสินค้าตามลำดับ (user-approved 2026-10-30): คลัง (เฉพาะบัญชีสต็อก) → สินค้า → หมวดสินค้า → ค่าตั้งต้นของประเภทเอกสาร
// ใช้ร่วมทั้งตอน Post และตัวอย่างรายการบัญชี (fetchGlAccounts) เพื่อให้ตรงกันเสมอ
const fetchItemAccountRow = async (client, itemId, warehouseId = null) => {
    const res = await client.query(`
        SELECT i.item_code,
               w.inventory_account_id AS warehouse_inventory,
               w.purchases_account_id AS warehouse_purchases,
               i.purchases_account_id AS item_purchases, c.purchases_account_id AS category_purchases,
               i.inventory_account_id AS item_inventory, c.inventory_account_id AS category_inventory,
               i.cogs_account_id      AS item_cogs,      c.cogs_account_id      AS category_cogs,
               i.revenue_account_id   AS item_revenue,   c.revenue_account_id   AS category_revenue
        FROM im_item i
        LEFT JOIN im_item_category c ON c.id = i.category_id
        LEFT JOIN im_warehouse w ON w.id = $2
        WHERE i.id = $1
    `, [itemId, warehouseId]);
    if (!res.rows[0]) throw new Error(`ไม่พบสินค้า item_id=${itemId}`);
    return res.rows[0];
};
const pickAccount = (...ids) => ids.map(Number).find(n => n > 0) || null;

// บัญชีเริ่มต้นของบริษัท (หน้าโหมดบัญชีสินค้าคงคลัง) — ลำดับสุดท้ายของทุก resolver ข้างล่าง
const fetchCompanyAccounts = async (client) => {
    const t = await client.query(`SELECT to_regclass('im_accounting_setting') AS t`);
    if (!t.rows[0].t) return {};
    const r = await client.query(`SELECT inventory_account_id, cogs_account_id, purchases_account_id FROM im_accounting_setting ORDER BY id LIMIT 1`);
    return r.rows[0] || {};
};

// บัญชีสต็อก: คลัง → สินค้า → หมวดสินค้า → default ของ im_gl_account_setup → (lastResort) → บัญชีเริ่มต้นของบริษัท
const resolveInventoryAccount = async (client, itemId, warehouseId, fallbackAccountId, lastResortAccountId = null) => {
    const row = await fetchItemAccountRow(client, itemId, warehouseId);
    const company = await fetchCompanyAccounts(client);
    const accountId = pickAccount(row.warehouse_inventory, row.item_inventory, row.category_inventory, fallbackAccountId,
        lastResortAccountId, company.inventory_account_id);
    if (!accountId) throw new Error(`ไม่พบบัญชีสต็อกสำหรับ ${row.item_code} (ตั้งค่าที่คลัง สินค้า หมวดสินค้า หรือการตั้งค่าบัญชี IM)`);
    return accountId;
};

// บัญชีซื้อสินค้า (บรรทัดที่เป็น Periodic): คลัง → สินค้า → หมวดสินค้า → ประเภทเอกสาร IM → บัญชีเริ่มต้นของบริษัท
// (ระดับประเภทเอกสาร user decision 2026-12-07 — ซื้อสด/ซื้อเชื่อ/ซื้อต่างประเทศ/ส่งคืน แยกบัญชีได้แบบระบบเดิม)
const resolvePurchasesAccount = async (client, itemId, warehouseId, docTypeAccountId = null) => {
    const row = await fetchItemAccountRow(client, itemId, warehouseId);
    const company = await fetchCompanyAccounts(client);
    const accountId = pickAccount(row.warehouse_purchases, row.item_purchases, row.category_purchases, docTypeAccountId, company.purchases_account_id);
    if (!accountId) throw new Error(`ไม่พบบัญชีซื้อสินค้าสำหรับ ${row.item_code} (Periodic) — ตั้งค่าที่คลัง สินค้า หมวดสินค้า ประเภทเอกสาร หรือหน้าโหมดบัญชีสินค้าคงคลัง`);
    return accountId;
};

// บัญชีฝั่งสต็อกของบรรทัด: Perpetual = บัญชีสต็อก, Periodic = บัญชีซื้อสินค้า (สต็อก Periodic ไม่มีบัญชีสต็อกเคลื่อนไหว
// ระหว่างงวด — ปิดงวดปรับยอดให้ตรงครั้งเดียว) ใช้กับเอกสารที่ต้องลงบัญชีทุกโหมด (รับ, AP, MOI/MOR, TRF ข้ามโหมด, ISS Periodic)
// setup = แถว im_gl_account_setup ของประเภทเอกสาร (inventory_account_id / purchases_account_id)
const resolveStockSideAccount = async (client, itemId, warehouseId, mode, setup, lastResortAccountId = null) =>
    mode === 'PERIODIC'
        ? resolvePurchasesAccount(client, itemId, warehouseId, setup?.purchases_account_id)
        : resolveInventoryAccount(client, itemId, warehouseId, setup?.inventory_account_id, lastResortAccountId);

// บัญชีต้นทุนขาย/เบิกใช้ ('30'-'45', '60'): สินค้า → หมวดสินค้า → default ของ im_gl_account_setup → บัญชีเริ่มต้นของบริษัท
const resolveCogsAccount = async (client, itemId, fallbackAccountId) => {
    const row = await fetchItemAccountRow(client, itemId);
    const company = await fetchCompanyAccounts(client);
    const accountId = pickAccount(row.item_cogs, row.category_cogs, fallbackAccountId, company.cogs_account_id);
    if (!accountId) throw new Error(`ไม่พบบัญชีต้นทุนสำหรับ ${row.item_code} (ตั้งค่าที่สินค้า หมวดสินค้า หรือการตั้งค่าบัญชี IM)`);
    return accountId;
};

// บัญชีรายได้ของเอกสาร AR ที่สร้างอัตโนมัติ ('31'/'32'/'35'/'40'/'45'): สินค้า → หมวดสินค้า → default ของ ar_gl_account_setup
const resolveRevenueAccount = async (client, itemId, fallbackAccountId) => {
    const row = await fetchItemAccountRow(client, itemId);
    const accountId = pickAccount(row.item_revenue, row.category_revenue, fallbackAccountId);
    if (!accountId) throw new Error(`ไม่พบบัญชีรายได้สำหรับ ${row.item_code} (ตั้งค่าที่สินค้า หมวดสินค้า หรือการตั้งค่าบัญชี AR)`);
    return accountId;
};

// ประเภทเอกสาร IM ที่บัญชีคู่เป็นต้นทุน — แยกบรรทัดตามบัญชีต้นทุนของแต่ละสินค้า
const COGS_COUNTER_TYPES = ['30', '31', '32', '33', '35', '40', '45', '60'];

// ประเภทเอกสารที่ลงบัญชีทุกบรรทัดไม่ว่าโหมดใด (บรรทัด Periodic ใช้บัญชีซื้อแทนบัญชีสต็อก) — ประเภทอื่น (ขาย คืน เบิก
// ปรับยอด) ลงเฉพาะบรรทัด Perpetual เพราะต้นทุนของสต็อก Periodic คำนวณตอนปิดงวด
const ALWAYS_POST_TYPES = ['10', '13', '16', '90', '95'];
// ประเภทเอกสารฝั่งขายที่ใส่สินค้าบริการ/ไม่นับสต็อกได้ (user decision 2026-11-08)
const NON_STOCK_DOC_TYPES = ['30', '31', '32', '33', '35', '40', '45'];

// หลังบันทึกบรรทัด: ตั้ง is_non_stock ตามประเภทสินค้า — บรรทัดไม่นับสต็อกไม่มีตำแหน่ง/ล็อต/ซีเรียล และจำนวนที่กรอก
// เก็บเป็น counted_qty ล้วน (system_qty = 0) เพราะไม่มียอดคงเหลือ ประเภทเอกสารอื่นใช้สินค้าไม่นับสต็อกไม่ได้
const markNonStockLines = async (client, headerId) => {
    const sysDocType = (await client.query(
        `SELECT d.sys_doc_type FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1`, [headerId]
    )).rows[0]?.sys_doc_type || '';
    const res = await client.query(`
        UPDATE im_transaction_detail dt SET is_non_stock = (COALESCE(i.item_type, 'STOCK') <> 'STOCK')
        FROM im_item i WHERE i.id = dt.item_id AND dt.header_id = $1
        RETURNING dt.is_non_stock, i.item_code`, [headerId]);
    const bad = res.rows.find(r => r.is_non_stock);
    if (!bad) return;
    if (!NON_STOCK_DOC_TYPES.includes(sysDocType)) {
        const err = new Error(`${bad.item_code}: สินค้าบริการ/สินค้าไม่นับสต็อกใช้ได้เฉพาะเอกสารฝั่งขาย (ส่งสินค้า รับคืน ลดหนี้ เพิ่มหนี้ลูกหนี้)`);
        err.status = 400;
        throw err;
    }
    await client.query(`
        UPDATE im_transaction_detail SET location_id = NULL, to_location_id = NULL, lot_no = NULL, serial_no = NULL,
            counted_qty = counted_qty - COALESCE(system_qty, 0), system_qty = 0
        WHERE header_id = $1 AND is_non_stock`, [headerId]);
};
// เอกสารขายที่มีราคา — ส่วนลดขั้นบันได/ส่วนลดเงิน/ส่วนลดท้ายบิล (user request 2026-11-08)
const SALES_DISCOUNT_TYPES = ['30', '31', '32', '33', '35', '40', '45'];
const imLineQty = (d) => (d.qty != null && Number(d.qty) !== 0 ? Number(d.qty) : (Number(d.counted_qty) || 0) - (Number(d.system_qty) || 0));
// คำขอจากผู้เรียกเดิม (ส่งแค่ discount_percent ไม่มี discount_text) → ถือ % นั้นเป็นส่วนลดขั้นเดียว
const legacyStepText = (d) => {
    if (d.discount_text === undefined && Number(d.discount_percent)) d.discount_text = String(Number(d.discount_percent));
};
// คำนวณส่วนลดบนบรรทัดของคำขอ (แก้ค่าในบรรทัด) ก่อนบันทึก/ตรวจวงเงิน — ประเภทอื่นล้างส่วนลดท้ายบิลและไม่ใช้ discount_amount
const applySalesDiscountFields = async (client, docId, header, details) => {
    const sysDocType = (await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id=$1`, [docId])).rows[0]?.sys_doc_type;
    if (!SALES_DISCOUNT_TYPES.includes(sysDocType)) {
        header.bill_discount_percent = 0;
        header.cash_discount_amount = 0;
        for (const d of details || []) { d.discount_text = null; d.line_discount_amount = 0; d.bill_discount_amount = 0; d.discount_amount = null; d.net_unit_price = null; }
        return;
    }
    (details || []).forEach(legacyStepText);
    assertNetPrices(details);
    computeSalesDiscounts(details || [], {
        billDiscountPercent: header.bill_discount_percent, cashDiscountAmount: header.cash_discount_amount,
        priceOf: d => d.unit_price, qtyOf: imLineQty,
    });
};
// คำนวณใหม่จากบรรทัดในฐานข้อมูล (ส่งสินค้ารอตั้งหนี้ '32' แก้ราคา/ตั้งหนี้) — overrides = บรรทัดจากคำขอตาม id,
// billHeader = { bill_discount_percent, cash_discount_amount } ที่ส่งมา (ไม่ส่ง = ใช้ค่าเดิม)
const resaveSalesDiscounts = async (client, headerId, overrides = [], billHeader = {}) => {
    const h = (await client.query(`SELECT bill_discount_percent, cash_discount_amount FROM im_transaction WHERE id=$1`, [headerId])).rows[0];
    const billPct = billHeader.bill_discount_percent ?? h.bill_discount_percent;
    const cash = billHeader.cash_discount_amount ?? h.cash_discount_amount;
    const rows = (await client.query(`SELECT * FROM im_transaction_detail WHERE header_id=$1 ORDER BY line_no, id`, [headerId])).rows;
    for (const r of rows) {
        const o = (overrides || []).find(x => Number(x.id) === Number(r.id));
        if (!o) continue;
        if (o.discount_text !== undefined) r.discount_text = o.discount_text;
        else if (o.discount_percent != null) r.discount_text = String(Number(o.discount_percent));
        if (o.line_discount_amount !== undefined) r.line_discount_amount = o.line_discount_amount;
        if (o.net_unit_price !== undefined) {
            r.uom_net_unit_price = netPriceOf(o);
            r.net_unit_price = toBasePrice(r, netPriceOf(o));
        }
    }
    assertNetPrices(rows);
    computeSalesDiscounts(rows, { billDiscountPercent: billPct, cashDiscountAmount: cash, priceOf: d => d.unit_price, qtyOf: imLineQty });
    await client.query(`UPDATE im_transaction SET bill_discount_percent=$1, cash_discount_amount=$2 WHERE id=$3`,
        [Number(billPct) || 0, Number(cash) || 0, headerId]);
    for (const r of rows) {
        await client.query(`UPDATE im_transaction_detail SET discount_text=$1, line_discount_amount=$2, bill_discount_amount=$3,
            discount_amount=$4, discount_percent=$5, net_unit_price=$7, uom_net_unit_price=$8 WHERE id=$6`,
            [r.discount_text, r.line_discount_amount, r.bill_discount_amount, r.discount_amount, r.discount_percent, r.id, r.net_unit_price ?? null,
             r.uom_net_unit_price ?? null]);
    }
};
// ราคาสุทธิ/หน่วย (ก่อนท้ายบิล) ที่กรอก ต้องไม่สูงกว่าราคาหลังหักส่วนลด % — สูงกว่า = ส่วนลด (เงิน) ติดลบ
const assertNetPrices = (details) => {
    for (const d of details || []) {
        const net = netPriceOf(d);
        if (net == null || d.is_free) continue;
        if (net < 0) {
            const err = new Error(`${d.item_code || ''}: ราคาสุทธิ/หน่วยติดลบไม่ได้`.trim());
            err.status = 400; throw err;
        }
        const afterStep = Math.round((Number(d.unit_price) || 0) * parseStepDiscount(d.discount_text).factor * 10000) / 10000;
        if (net > afterStep + 0.00005) {
            const err = new Error(`${d.item_code || ''}: ราคาสุทธิ/หน่วย (${net}) สูงกว่าราคาหลังหักส่วนลด % (${afterStep}) — ถ้าต้องการขายสูงกว่าราคา ให้แก้ราคาขาย/หน่วย`.trim());
            err.status = 400; throw err;
        }
    }
};
// หน่วยในเอกสาร (หลัง normalizeImLines) — uom_qty, conversion_factor, ราคาที่กรอกตามหน่วยในเอกสาร
const lineUomParams = (d) => [d.uom_qty ?? null, Number(d.conversion_factor) || 1, d.uom_unit_cost ?? null, d.uom_unit_cost_fc ?? null,
    d.uom_unit_price ?? null, d.uom_net_unit_price ?? null, d.uom_billed_unit_cost ?? null, d.uom_billed_unit_cost_fc ?? null];
const netPriceOf = (d) => (d.net_unit_price == null || d.net_unit_price === '' || !Number.isFinite(Number(d.net_unit_price)) ? null : Number(d.net_unit_price));
const salesDiscountParams = (d) => [d.discount_text ?? null, Number(d.line_discount_amount) || 0, Number(d.bill_discount_amount) || 0,
    d.discount_amount ?? null, netPriceOf(d)];
// เงื่อนไขเครดิต + วันครบกำหนดของเอกสารขาย — บันทึกเมื่อคำขอส่ง key due_date มาเท่านั้น (ผู้เรียกเดิมไม่ล้างค่า)
const saveImCreditTerm = async (client, id, h) => {
    if (!h || !Object.prototype.hasOwnProperty.call(h, 'due_date')) return;
    const int = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.max(0, Math.trunc(Number(v))));
    await client.query(`UPDATE im_transaction SET credit_term_months=$1, credit_term_days=$2, due_date=$3 WHERE id=$4`,
        [int(h.credit_term_months), int(h.credit_term_days), h.due_date || null, id]);
};
// ข้อความท้ายรายการ — บันทึกเมื่อคำขอส่ง key line_footer_text มาเท่านั้น
const saveImLineFooter = async (client, id, h) => {
    if (!h || !Object.prototype.hasOwnProperty.call(h, 'line_footer_text')) return;
    const v = String(h.line_footer_text ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
    await client.query(`UPDATE im_transaction SET line_footer_text=$1 WHERE id=$2`, [v || null, id]);
};
// วันครบกำหนดของใบแจ้งหนี้/ใบเพิ่มหนี้ AR อัตโนมัติ = วันครบกำหนดในเอกสาร IM; ไม่ได้ระบุ (เอกสารเก่า) = วันที่เอกสาร + เครดิตลูกค้า
const applyImArDueDate = async (client, imId, arId) => {
    if (!imId || !arId) return;
    await client.query(`
        UPDATE ar_transaction a SET due_date = COALESCE(t.due_date,
               (a.doc_date + make_interval(months => COALESCE(c.credit_term_months, 0)::int, days => COALESCE(c.credit_term_days, 0)::int))::date)
          FROM im_transaction t LEFT JOIN ar_customer c ON c.id = t.customer_id
         WHERE t.id = $1 AND a.id = $2`, [imId, arId]);
};

// เบิกสินค้า ('60') บรรทัด Periodic: เป็นผู้สมัครลงบัญชี — postGlEntry คัดเหลือเฉพาะบรรทัดที่พบบัญชีเบิกใช้ (periodicIssueAccount)
const lineNeedsImGl = (sysDocType, d) => {
    if (d.is_non_stock) return false; // ไม่มีต้นทุน/สต็อก — รายได้ลงในเอกสาร AR อัตโนมัติ
    if (ALWAYS_POST_TYPES.includes(sysDocType) || sysDocType === '60') return true;
    if (sysDocType === '70') return d.gl_mode !== 'PERIODIC' || d.to_gl_mode !== 'PERIODIC';
    return d.gl_mode !== 'PERIODIC';
};
const needsImGl = (sysDocType, details) => details.some(d => lineNeedsImGl(sysDocType, d));

// บัญชีเบิกใช้ของบรรทัด Periodic ของเบิกสินค้า ('60') (user decision 2026-12-07): บัญชีที่เลือกในบรรทัด → สินค้า → หมวดสินค้า →
// ประเภทเอกสาร (cogs_account_id ของ im_gl_account_setup) — ไม่ใช้ค่าเริ่มต้นบริษัท; ไม่พบ = บรรทัดนั้นไม่ลงบัญชี (ผู้ใช้บันทึกเอง)
// ประเภทเอกสารที่ยังไม่ตั้งประเภทเอกสาร GL ถือว่ายังไม่ได้ตั้งค่า — ไม่ลงบัญชีเช่นกัน
const periodicIssueAccount = async (client, d, setup) => {
    if (!setup?.gl_doc_id) return null;
    const row = await fetchItemAccountRow(client, d.item_id);
    return pickAccount(d.gl_account_id, row.item_cogs, row.category_cogs, setup?.cogs_account_id);
};

// countedQty คือยอดที่นับได้จริง (ไม่ใช่ variance) — varianceQty คำนวณสดจากยอดคงเหลือ ณ ตอน Post เสมอ
// เพื่อรับประกันว่า qty_on_hand หลัง Post จะเท่ากับ countedQty เป๊ะ ไม่ผูกกับ system_qty ที่ผู้ใช้เห็นตอนเพิ่มบรรทัด (อาจ stale)
const applyStockMovement = async (client, {
    item, warehouseId, locationId, lotNo, serialNo, countedQty, enteredUnitCost,
    docDate, docCode, headerId, docNo, detailId, updatedBy, isFree, outbound = false, consignReceiptId = null,
}) => {
    const costingMethod = item.costing_method;

    // SPECIFIC: นับตามการมี/ไม่มีของ serial จริง ณ ตอน Post ไม่ใช่ diff กับตัวเลข system_qty ที่อาจ stale
    if (costingMethod === 'SPECIFIC') {
        if (!serialNo) throw new Error(`กรุณาระบุ Serial No. สำหรับ ${item.item_code}`);
        const layerRes = await client.query(
            `SELECT * FROM im_stock_layer WHERE item_id=$1 AND serial_no=$2 AND remaining_qty > 0 FOR UPDATE`,
            [item.id, serialNo]
        );
        const existingLayer = layerRes.rows[0] || null;
        const isCounted = Number(countedQty) > 0;
        // เอกสารจ่ายออก (ขาย/เบิก/คืนผู้ขาย ฯลฯ ไม่ใช่ตรวจนับ) — serial ต้องยังอยู่ในคลังนี้ ณ ตอน Post
        // (เดิม: serial ถูกขายไปแล้วโดยเอกสารอื่น → ข้ามไปเงียบ ๆ ไม่ตัดสต็อกไม่มีต้นทุนขาย)
        if (outbound && (!existingLayer || Number(existingLayer.warehouse_id) !== Number(warehouseId))) {
            throw new Error(`ยอดคงเหลือของ ${item.item_code} ไม่พอ — Serial ${serialNo} ไม่มีในคลังนี้`);
        }
        // คืนสินค้าฝากขาย ('16'): serial ต้องมาจากใบรับฝากขายที่อ้างอิง
        if (consignReceiptId && existingLayer && Number(existingLayer.consign_receipt_id ?? existingLayer.source_doc_id) !== Number(consignReceiptId)) {
            throw new Error(`${item.item_code} Serial ${serialNo} ไม่ได้มาจากใบรับฝากขายที่อ้างอิง`);
        }

        if (isCounted && !existingLayer) {
            if (enteredUnitCost == null) throw new Error(`กรุณาระบุต้นทุนต่อหน่วยสำหรับ serial ${serialNo}`);
            await client.query(`
                INSERT INTO im_stock_layer
                (item_id, warehouse_id, location_id, lot_no, serial_no, layer_date, received_qty, remaining_qty, unit_cost,
                 source_doc_type, source_doc_id, source_doc_no, created_by)
                VALUES ($1,$2,$3,$4,$5,$6,1,1,$7,$8,$9,$10,$11)
            `, [item.id, warehouseId, locationId || null, lotNo || null, serialNo, docDate, enteredUnitCost,
                docCode, headerId, docNo, updatedBy || null]);
            await recomputeBalanceFromLayers(client, { itemId: item.id, warehouseId, locationId, lotNo, updatedBy });
            return { actualUnitCost: Number(enteredUnitCost), varianceQty: 1, balanceQtyBefore: null, balanceAvgCostBefore: null };
        }
        if (!isCounted && existingLayer) {
            await client.query(`UPDATE im_stock_layer SET remaining_qty = 0 WHERE id = $1`, [existingLayer.id]);
            await client.query(`
                INSERT INTO im_stock_layer_consumption (layer_id, header_id, detail_id, qty) VALUES ($1,$2,$3,1)
            `, [existingLayer.id, headerId, detailId || null]);
            await recomputeBalanceFromLayers(client, { itemId: item.id, warehouseId, locationId: existingLayer.location_id, lotNo: existingLayer.lot_no, updatedBy });
            return { actualUnitCost: Number(existingLayer.unit_cost), varianceQty: -1, balanceQtyBefore: null, balanceAvgCostBefore: null };
        }
        // ตรงกับสถานะปัจจุบันอยู่แล้ว (มี+นับเจอ หรือ ไม่มี+นับไม่เจอ) — ไม่ต้องขยับสต็อก
        return { actualUnitCost: 0, varianceQty: 0, balanceQtyBefore: null, balanceAvgCostBefore: null };
    }

    const qtyBalRes = await client.query(
        `SELECT qty_on_hand, avg_unit_cost FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY} FOR UPDATE`,
        [item.id, warehouseId, locationId || null, lotNo || null]
    );
    const balanceQtyBefore     = qtyBalRes.rows.length ? Number(qtyBalRes.rows[0].qty_on_hand)   : 0;
    const balanceAvgCostBefore = qtyBalRes.rows.length ? Number(qtyBalRes.rows[0].avg_unit_cost) : 0;
    const varianceQty = Number(countedQty) - balanceQtyBefore;

    if (costingMethod === 'STANDARD') {
        // ของแถม (isFree) บังคับต้นทุน = 0 เสมอ แม้ STANDARD ปกติจะตีมูลค่าด้วย item.standard_cost คงที่ทุกครั้งก็ตาม
        // (verify แล้ว: ถ้าไม่ยกเว้นตรงนี้ unit_cost ที่ผู้ใช้กรอก 0 จะถูกเขียนทับด้วย standard_cost เสมอ ทำให้
        // เอกสารของแถมของสินค้า STANDARD ไม่ฟรีจริงทั้งฝั่งมูลค่าสต็อกและยอดตั้งหนี้ AP)
        const actualUnitCost = isFree ? 0 : (Number(item.standard_cost) || 0);
        const newQty = balanceQtyBefore + varianceQty;
        if (newQty < 0) throw new Error(`ยอดคงเหลือของ ${item.item_code} ไม่พอสำหรับปรับลด (คงเหลือ ${balanceQtyBefore})`);
        await upsertStockBalance(client, { itemId: item.id, warehouseId, locationId, lotNo, qty: newQty, avgCost: actualUnitCost, updatedBy });
        return { actualUnitCost, balanceQtyBefore, balanceAvgCostBefore, varianceQty };
    }

    if (costingMethod === 'AVG') {
        // C1 (2026-12-23): ต้นทุนเฉลี่ยระดับสินค้า × คลัง — คิดจากจำนวน/มูลค่ารวมทุกตำแหน่ง/ล็อตของคลัง แล้วตั้งให้ทุกแถวเท่ากัน
        // จำนวนยังตรวจรายตำแหน่ง/ล็อตเหมือนเดิม (utils/imAvgWarehouse.js)
        const wh = await AVGWH.warehouseAvg(client, item.id, warehouseId, { lock: true });
        const whAvg = wh.avg != null ? wh.avg : balanceAvgCostBefore;
        let actualUnitCost, newAvg;
        const newQty = balanceQtyBefore + varianceQty;
        if (newQty < 0) throw new Error(`ยอดคงเหลือของ ${item.item_code} ไม่พอสำหรับปรับลด (คงเหลือ ${balanceQtyBefore})`);
        if (varianceQty > 0) {
            if (enteredUnitCost == null) throw new Error(`กรุณาระบุต้นทุนต่อหน่วยสำหรับ ${item.item_code} (นับได้มากกว่าระบบ)`);
            actualUnitCost = Number(enteredUnitCost);
            const whNewQty = wh.qty + varianceQty;
            newAvg = whNewQty <= 0 ? 0 : (wh.value + varianceQty * actualUnitCost) / whNewQty;
        } else {
            actualUnitCost = whAvg;
            newAvg = whAvg;
        }
        await upsertStockBalance(client, { itemId: item.id, warehouseId, locationId, lotNo, qty: newQty, avgCost: newAvg, updatedBy });
        await AVGWH.setWarehouseAvg(client, item.id, warehouseId, newAvg);
        return { actualUnitCost, balanceQtyBefore, balanceAvgCostBefore: whAvg, varianceQty };
    }

    if (costingMethod === 'FIFO') {
        if (varianceQty > 0) {
            if (enteredUnitCost == null) throw new Error(`กรุณาระบุต้นทุนต่อหน่วยสำหรับ ${item.item_code} (นับได้มากกว่าระบบ)`);
            await client.query(`
                INSERT INTO im_stock_layer
                (item_id, warehouse_id, location_id, lot_no, layer_date, received_qty, remaining_qty, unit_cost,
                 source_doc_type, source_doc_id, source_doc_no, created_by)
                VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11)
            `, [item.id, warehouseId, locationId || null, lotNo || null, docDate, varianceQty, enteredUnitCost,
                docCode, headerId, docNo, updatedBy || null]);
            await recomputeBalanceFromLayers(client, { itemId: item.id, warehouseId, locationId, lotNo, updatedBy });
            return { actualUnitCost: Number(enteredUnitCost), balanceQtyBefore, balanceAvgCostBefore, varianceQty };
        } else {
            let remainingToConsume = Math.abs(varianceQty);
            const layersRes = await client.query(`
                SELECT * FROM im_stock_layer
                WHERE item_id=$1 AND warehouse_id=$2 AND COALESCE(location_id,0)=COALESCE($3::int,0)
                  AND COALESCE(lot_no,'')=COALESCE($4,'') AND remaining_qty > 0
                  AND ($5::int IS NULL OR COALESCE(consign_receipt_id, source_doc_id) = $5::int)
                ORDER BY layer_date ASC, id ASC FOR UPDATE
            `, [item.id, warehouseId, locationId || null, lotNo || null, consignReceiptId || null]);
            let consumedValue = 0;
            for (const layer of layersRes.rows) {
                if (remainingToConsume <= 0) break;
                const take = Math.min(Number(layer.remaining_qty), remainingToConsume);
                await client.query(`UPDATE im_stock_layer SET remaining_qty = remaining_qty - $1 WHERE id = $2`, [take, layer.id]);
                await client.query(`
                    INSERT INTO im_stock_layer_consumption (layer_id, header_id, detail_id, qty) VALUES ($1,$2,$3,$4)
                `, [layer.id, headerId, detailId || null, take]);
                consumedValue += take * Number(layer.unit_cost);
                remainingToConsume -= take;
            }
            if (remainingToConsume > 0) {
                throw new Error(consignReceiptId
                    ? `สินค้าฝากขาย ${item.item_code} ของใบรับที่อ้างอิงคงเหลือไม่พอ (ขาด ${remainingToConsume})`
                    : `สต็อก FIFO ของ ${item.item_code} ไม่พอสำหรับปรับลด (ขาด ${remainingToConsume})`);
            }
            const actualUnitCost = Math.abs(varianceQty) === 0 ? 0 : consumedValue / Math.abs(varianceQty);
            await recomputeBalanceFromLayers(client, { itemId: item.id, warehouseId, locationId, lotNo, updatedBy });
            return { actualUnitCost, balanceQtyBefore, balanceAvgCostBefore, varianceQty };
        }
    }

    throw new Error(`ไม่รู้จัก costing_method '${costingMethod}' สำหรับ ${item.item_code}`);
};

// TRF (โอนสินค้า) — เคลื่อนไหว 2 ทิศทางต่อเนื่องกันในบรรทัดเดียว: ลดฝั่งต้นทาง (เหมือน ISS, countedQty คือ target ของ
// ต้นทางเช่นเดิม) แล้วเพิ่มฝั่งปลายทางด้วยต้นทุนที่ตัดออกจริงจากต้นทาง (ไม่ให้ผู้ใช้กรอกต้นทุนปลายทางเอง — ต้นทุนต้อง
// ติดไปกับสินค้าเป๊ะๆ ไม่ใช่ค่าเฉลี่ยใหม่/ราคาที่พิมพ์ผิด) ต้องรันฝั่งต้นทางก่อนเสมอ เพื่อให้ SPECIFIC เห็น serial ว่างที่ปลายทาง
const applyTransferMovement = async (client, {
    item, warehouseId, locationId, toWarehouseId, toLocationId, lotNo, serialNo, countedQty,
    docDate, docCode, headerId, docNo, detailId, updatedBy,
}) => {
    const srcResult = await applyStockMovement(client, {
        item, warehouseId, locationId, lotNo, serialNo, countedQty, enteredUnitCost: null,
        docDate, docCode, headerId, docNo, detailId, updatedBy,
    });
    const transferQty = -srcResult.varianceQty;

    let dstCountedQty;
    if (item.costing_method === 'SPECIFIC') {
        dstCountedQty = 1;
    } else {
        const balRes = await client.query(
            `SELECT qty_on_hand FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY} FOR UPDATE`,
            [item.id, toWarehouseId, toLocationId || null, lotNo || null]
        );
        const destBalanceBefore = balRes.rows.length ? Number(balRes.rows[0].qty_on_hand) : 0;
        dstCountedQty = destBalanceBefore + transferQty;
    }

    let dstResult;
    if (item.costing_method === 'FIFO' && transferQty > 0 && detailId) {
        // FIFO (IM ส่วน 4, 2026-12-03): ปลายทางสร้าง 1 ชั้นต่อชั้นต้นทางที่ถูกตัด ด้วยต้นทุนเดิม วันที่รับเดิม และใบรับฝากขายเดิม
        // (เดิมรวมเป็นชั้นเดียวต้นทุนเฉลี่ย — ของฝากขายที่โอนไปจึงไม่รู้ว่ามาจากใบรับไหน และต้นทุน FIFO เพี้ยน)
        const bal = (await client.query(`SELECT qty_on_hand, avg_unit_cost FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY}`,
            [item.id, toWarehouseId, toLocationId || null, lotNo || null])).rows[0];
        const cons = (await client.query(`
            SELECT c.qty, l.unit_cost, COALESCE(l.origin_date, l.layer_date) AS od,
                   COALESCE(l.consign_receipt_id, CASE WHEN md.sys_doc_type = '13' THEN l.source_doc_id END) AS crid
              FROM im_stock_layer_consumption c
              JOIN im_stock_layer l ON l.id = c.layer_id
              LEFT JOIN im_transaction st ON st.id = l.source_doc_id
              LEFT JOIN sa_module_document md ON md.id = st.doc_id
             WHERE c.header_id = $1 AND c.detail_id = $2 AND c.reversed_date IS NULL ORDER BY c.id`, [headerId, detailId])).rows;
        for (const c of cons) {
            await client.query(`
                INSERT INTO im_stock_layer
                (item_id, warehouse_id, location_id, lot_no, layer_date, received_qty, remaining_qty, unit_cost,
                 source_doc_type, source_doc_id, source_doc_no, created_by, origin_date, consign_receipt_id)
                VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12,$13)`,
                [item.id, toWarehouseId, toLocationId || null, lotNo || null, docDate, c.qty, c.unit_cost,
                 docCode, headerId, docNo, updatedBy || null, c.od, c.crid || null]);
        }
        await recomputeBalanceFromLayers(client, { itemId: item.id, warehouseId: toWarehouseId, locationId: toLocationId, lotNo, updatedBy });
        dstResult = { actualUnitCost: srcResult.actualUnitCost, varianceQty: transferQty,
            balanceQtyBefore: bal ? Number(bal.qty_on_hand) : 0, balanceAvgCostBefore: bal ? Number(bal.avg_unit_cost) : 0 };
    } else {
        dstResult = await applyStockMovement(client, {
            item, warehouseId: toWarehouseId, locationId: toLocationId, lotNo, serialNo,
            countedQty: dstCountedQty, enteredUnitCost: srcResult.actualUnitCost,
            docDate, docCode, headerId, docNo, detailId, updatedBy,
        });
    }
    // FIFO/SPECIFIC: ชั้นที่ปลายทางเก็บวันที่รับเข้าเดิม (ชั้นต้นทางที่ถูกตัดที่เก่าสุด) — อายุสินค้าไม่เริ่มนับใหม่ตอนโอน
    if (['FIFO', 'SPECIFIC'].includes(item.costing_method) && detailId) {
        await client.query(`
            UPDATE im_stock_layer dl SET origin_date = src.d, consign_receipt_id = src.crid
              FROM (SELECT MIN(COALESCE(l.origin_date, l.layer_date)) AS d,
                           MIN(COALESCE(l.consign_receipt_id, CASE WHEN md.sys_doc_type = '13' THEN l.source_doc_id END)) AS crid
                      FROM im_stock_layer_consumption c
                      JOIN im_stock_layer l ON l.id = c.layer_id
                      LEFT JOIN im_transaction st ON st.id = l.source_doc_id
                      LEFT JOIN sa_module_document md ON md.id = st.doc_id
                     WHERE c.header_id = $1 AND c.detail_id = $2 AND c.reversed_date IS NULL) src
             WHERE dl.source_doc_id = $1 AND dl.item_id = $3 AND dl.warehouse_id = $4 AND src.d IS NOT NULL AND dl.voided_date IS NULL
               AND dl.origin_date IS NULL`, [headerId, detailId, item.id, toWarehouseId]);
    }

    return { srcResult, dstResult, transferQty };
};

// AVG/STANDARD: หักจำนวน (และมูลค่า สำหรับ AVG) ที่เอกสารนี้เปลี่ยนไปออกจากยอดปัจจุบัน
// ไม่ย้อนกลับไปเป็นยอดก่อนโพสต์ (balance_qty_before) เพราะถ้ามีการเคลื่อนไหวอื่นหลังเอกสารนี้ ยอดเหล่านั้นจะหายไปด้วย
const reverseBalanceDelta = async (client, { itemId, itemCode, warehouseId, locationId, lotNo, qty, unitCost, costingMethod }) => {
    if (!qty) return;
    const bal = (await client.query(
        `SELECT qty_on_hand, avg_unit_cost FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY} FOR UPDATE`,
        [itemId, warehouseId, locationId || null, lotNo || null]
    )).rows[0];
    const q0 = bal ? Number(bal.qty_on_hand) : 0;
    const a0 = bal ? Number(bal.avg_unit_cost) : 0;
    const q1 = q0 - qty;
    if (q1 < -0.00005) throw new Error(`ยอดคงเหลือของ ${itemCode} ไม่พอสำหรับย้อนรายการ (คงเหลือ ${q0})`);
    if (costingMethod === 'AVG') {
        // C1: คิดมูลค่าคืนที่ระดับคลัง แล้วตั้งต้นทุนเดียวให้ทุกแถวของคลัง (utils/imAvgWarehouse.js)
        const wh = await AVGWH.warehouseAvg(client, itemId, warehouseId, { lock: true });
        const Q1 = wh.qty - qty;
        const a1 = Q1 > 0.00005 ? Math.max(0, wh.value - qty * unitCost) / Q1 : 0;
        await upsertStockBalance(client, { itemId, warehouseId, locationId, lotNo, qty: Math.max(0, q1), avgCost: a1 });
        if (Q1 > 0.00005) await AVGWH.setWarehouseAvg(client, itemId, warehouseId, a1);
        return;
    }
    await upsertStockBalance(client, { itemId, warehouseId, locationId, lotNo, qty: Math.max(0, q1), avgCost: a0 });
};

// ย้อนกลับผลของ applyStockMovement ทั้งหมดของเอกสารนี้ (ใช้ตอนถอยเป็นร่าง / ยกเลิก)
// voidDate (ยกเลิกแบบลงรายการกลับ): FIFO/SPECIFIC ไม่ลบประวัติ — ชั้นที่เอกสารสร้างเหลือ 0 พร้อม voided_date และการตัดชั้น
// ถูกทำเครื่องหมาย reversed_date (รายงานอายุสินค้า ณ วันที่ก่อนวันยกเลิกยังเห็นยอดเดิม) — ถอยเป็นร่างยังลบทิ้งเหมือนเดิม
const reverseStockMovement = async (client, headerId, { voidDate = null } = {}) => {
    await SER.reverseSerialMovements(client, headerId); // คืนสถานะซีเรียลของเอกสารนี้ (lot/serial ขั้นที่ 3)
    const detailsRes = await client.query(`
        SELECT dt.*, i.costing_method, i.item_code
        FROM im_transaction_detail dt
        JOIN im_item i ON i.id = dt.item_id
        WHERE dt.header_id = $1
    `, [headerId]);
    const headerRes = await client.query(`
        SELECT t.warehouse_id, t.to_warehouse_id, d.sys_doc_type
        FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id
        WHERE t.id = $1
    `, [headerId]);
    const warehouseId = headerRes.rows[0]?.warehouse_id;
    const toWarehouseId = headerRes.rows[0]?.to_warehouse_id;
    const isTransfer = headerRes.rows[0]?.sys_doc_type === '70';

    for (const d of detailsRes.rows) {
        if (d.is_non_stock) continue; // ไม่ได้เคลื่อนไหวสต็อกตอน Post
        if (d.costing_method === 'AVG' || d.costing_method === 'STANDARD') {
            const base = { itemId: d.item_id, itemCode: d.item_code, lotNo: d.lot_no, unitCost: Number(d.unit_cost) || 0, costingMethod: d.costing_method };
            await reverseBalanceDelta(client, { ...base, warehouseId, locationId: d.location_id, qty: Number(d.qty) || 0 });
            if (isTransfer) {
                // TRF: ต้องคืนฝั่งปลายทางด้วย (ปลายทางได้รับ -qty ด้วยต้นทุนเดียวกัน)
                await reverseBalanceDelta(client, { ...base, warehouseId: toWarehouseId, locationId: d.to_location_id, qty: -(Number(d.qty) || 0) });
            }
            continue;
        }
        // FIFO / SPECIFIC: ลบ layer ที่เอกสารนี้สร้าง (variance บวก, สำหรับ TRF คือ layer ที่สร้างที่ปลายทาง) +
        // คืน remaining_qty ให้ layer ที่ถูกตัด (variance ลบ, สำหรับ TRF คือ layer ที่ถูกตัดที่ต้นทาง) — ไม่ต้องกรองตามคลัง
        // เพราะ source_doc_id/header_id+detail_id ระบุเอกสารนี้ชัดเจนอยู่แล้ว ใช้ได้ทั้ง single-warehouse และ TRF
        const createdLayers = await client.query(`
            SELECT l.* FROM im_stock_layer l
            WHERE l.source_doc_id = $1 AND l.item_id = $2 AND l.source_doc_type <> 'OPBAL' AND l.voided_date IS NULL
        `, [headerId, d.item_id]);
        for (const layer of createdLayers.rows) {
            if (Number(layer.remaining_qty) !== Number(layer.received_qty)) {
                throw new Error(`ไม่สามารถยกเลิกได้ เนื่องจากมีการเบิกจ่ายจาก stock (item ${d.item_code}) ไปแล้วหลังจากเอกสารนี้`);
            }
            if (voidDate) await client.query(`UPDATE im_stock_layer SET remaining_qty = 0, voided_date = $2 WHERE id = $1`, [layer.id, voidDate]);
            else await client.query(`DELETE FROM im_stock_layer WHERE id = $1`, [layer.id]);
        }
        const consumptions = await client.query(`
            SELECT * FROM im_stock_layer_consumption WHERE header_id = $1 AND detail_id = $2 AND reversed_date IS NULL
        `, [headerId, d.id]);
        // ถ้าการตัด layer นี้ถูกรวมเข้า Consignment Settlement (ตั้งหนี้ AP ให้ผู้ฝากขายแล้ว) ห้าม Void ทับ เพราะจะทำให้
        // ยอดขายที่ตั้งหนี้ไปแล้วไม่มีร่องรอยการตัดสต็อกรองรับอีกต่อไป (ดู imConsignmentSettlementController.js)
        const settled = consumptions.rows.find(c => c.settlement_ap_transaction_id);
        if (settled) {
            throw new Error(`ไม่สามารถยกเลิกได้ เนื่องจากรายการนี้ถูกตั้งหนี้กับผู้ฝากขายไปแล้วผ่าน Consignment Settlement (item ${d.item_code})`);
        }
        for (const c of consumptions.rows) {
            await client.query(`UPDATE im_stock_layer SET remaining_qty = remaining_qty + $1 WHERE id = $2`, [c.qty, c.layer_id]);
        }
        if (voidDate) {
            await client.query(`UPDATE im_stock_layer_consumption SET reversed_date = $3 WHERE header_id = $1 AND detail_id = $2 AND reversed_date IS NULL`, [headerId, d.id, voidDate]);
        } else {
            await client.query(`DELETE FROM im_stock_layer_consumption WHERE header_id = $1 AND detail_id = $2`, [headerId, d.id]);
        }

        await recomputeBalanceFromLayers(client, { itemId: d.item_id, warehouseId, locationId: d.location_id, lotNo: d.lot_no });
        if (isTransfer) {
            // ต้องรีเฟรชยอดรวมฝั่งปลายทางด้วย — layer/consumption ถูกจัดการถูกต้องแล้วข้างบน แต่ recompute ครั้งเดียว
            // ข้างบนรีเฟรชแค่ aggregate ของต้นทาง ไม่งั้น im_stock_balance ฝั่งปลายทางจะค้างเป็นค่าก่อน Void
            await recomputeBalanceFromLayers(client, { itemId: d.item_id, warehouseId: toWarehouseId, locationId: d.to_location_id, lotNo: d.lot_no });
        }
    }
};

// --- GL posting ---
// เลือกบัญชีคู่บัญชี (counterpart ของ inventory) ตาม sys_doc_type — มาตรฐานคงที่ตาม imSysDocType
// ใน sa_anan_module.dart ไม่ใช่ doc_code (ดู pattern_sys_doc_type_vs_doc_code) สูตร debit/credit ด้านล่าง
// เป็นสูตรเดียวกันสำหรับทุก sys_doc_type ที่รองรับ (totalValue บวก=Dr คลัง/Cr คู่บัญชี, ลบ=กลับด้าน) —
// ต่างกันแค่ "บัญชีคู่บัญชี" ที่ใช้เท่านั้น
const resolveCounterAccount = (sysDocType, setup) => {
    switch (sysDocType) {
        case '80': // AJS — ปรับยอดสินค้า: ส่วนต่างจากการนับสต็อก
            if (!setup.variance_account_id) {
                throw new Error(`ยังไม่ได้ตั้งค่าบัญชีผลต่างต้นทุน (variance_account_id) ใน im_gl_account_setup สำหรับประเภทเอกสารนี้`);
            }
            return { accountId: Number(setup.variance_account_id), label: 'ผลต่างจากการนับสต็อก' };
        case '60': // ISS — เบิกสินค้า: รับรู้เป็นต้นทุน (บัญชีจริงต่อบรรทัด: สินค้า → หมวดสินค้า → setup ดู resolveCogsAccount)
            return { accountId: Number(setup.cogs_account_id) || null, label: 'เบิกใช้สินค้า' };
        case '90': // MOI — เบิกวัตถุดิบเข้าผลิต: พักไว้ที่งานระหว่างผลิต (WIP)
        case '95': // MOR — รับสินค้าเข้าคลังจากการผลิต: ตัดออกจากงานระหว่างผลิต (WIP) — ทิศทาง Dr/Cr มาจากเครื่องหมาย
            // ของ qty ใน postGlEntry เอง ('90' ติดลบ=ลดสต็อก/เพิ่ม WIP, '95' บวก=เพิ่มสต็อก/ลด WIP) เหมือน '30'/'35'/'40' ข้างบน
            if (!setup.wip_account_id) {
                throw new Error(`ยังไม่ได้ตั้งค่าบัญชีงานระหว่างผลิต (wip_account_id) ใน im_gl_account_setup สำหรับประเภทเอกสารนี้`);
            }
            return { accountId: Number(setup.wip_account_id), label: 'งานระหว่างผลิต (WIP)' };
        case '10': // GRN — รับสินค้า (ไม่มีเลขที่อ้างอิง): พักไว้รอ AP ตั้งหนี้เอง
            if (!setup.grir_account_id) {
                throw new Error(`ยังไม่ได้ตั้งค่าบัญชีพักรอใบกำกับ (grir_account_id) ใน im_gl_account_setup สำหรับประเภทเอกสารนี้`);
            }
            return { accountId: Number(setup.grir_account_id), label: 'รับสินค้า (รอใบกำกับ)' };
        case '13': // รับฝากขาย (Consignment) — ต้นทุนจริงตั้งแต่รับ แต่ยังไม่เป็นหนี้ AP จริงจนกว่าจะขายออก (settle
            // เป็นก้อนภายหลังผ่านหน้า Consignment Settlement) จึงพักไว้ที่บัญชีเจ้าหนี้ฝากขาย ไม่ใช่ GR/IR ปกติ
            if (!setup.consignment_payable_account_id) {
                throw new Error(`ยังไม่ได้ตั้งค่าบัญชีเจ้าหนี้ฝากขาย (consignment_payable_account_id) ใน im_gl_account_setup สำหรับประเภทเอกสารนี้`);
            }
            return { accountId: Number(setup.consignment_payable_account_id), label: 'รับฝากขาย (เจ้าหนี้ฝากขาย)' };
        case '16': // คืนสินค้าฝากขาย — Dr เจ้าหนี้ฝากขาย / Cr สินค้า (ทิศทางจากเครื่องหมายของ qty) ไม่สร้างเอกสาร AP
            if (!setup.consignment_payable_account_id) {
                throw new Error(`ยังไม่ได้ตั้งค่าบัญชีเจ้าหนี้ฝากขาย (consignment_payable_account_id) ใน im_gl_account_setup สำหรับประเภทเอกสารนี้`);
            }
            return { accountId: Number(setup.consignment_payable_account_id), label: 'คืนสินค้าฝากขาย (เจ้าหนี้ฝากขาย)' };
        case '30': // DLN — ส่งสินค้า (ธรรมดา/พร้อมตั้งหนี้/รอตั้งหนี้): รับรู้เป็นต้นทุนขาย ใช้บัญชีเดียวกับ ISS
        case '31':
        case '32':
        case '33': // ขายเงินสด
        case '35': // รับคืนสินค้า (RTC) / ลดหนี้ลูกหนี้ (CNC) / เพิ่มหนี้ลูกหนี้ (DNC) — กลับรายการต้นทุนขายเดียวกัน
        case '40': // (บวก=คืนของ ลด COGS, ลบ=ส่งเพิ่ม เพิ่ม COGS — ทิศทางมาจากเครื่องหมายของ qty ใน postGlEntry เอง)
        case '45': // บัญชีจริงต่อบรรทัด: สินค้า → หมวดสินค้า → setup (ดู resolveCogsAccount)
            return { accountId: Number(setup.cogs_account_id) || null, label: 'ต้นทุนขาย (ส่งสินค้า)' };
        default:
            throw new Error(`ยังไม่รองรับการ Post บัญชีสำหรับประเภทเอกสารนี้ (sys_doc_type='${sysDocType}')`);
    }
};

const postGlEntry = async (client, headerId, header, allDetails, docNo, sysDocType) => {
    // บรรทัดที่ต้องลงบัญชีตามโหมดของแต่ละบรรทัด (ดู lineNeedsImGl) — ไม่มีเลย = ไม่ต้องโพสต์
    let details = allDetails.filter(d => lineNeedsImGl(sysDocType, d));
    let setup = await fetchSetupByDocCode(client, header.doc_code);
    let periodicIssueIds = [];
    if (sysDocType === '60') {
        // เบิกสินค้าบรรทัด Periodic: ลงบัญชีเฉพาะบรรทัดที่พบบัญชีเบิกใช้ (Dr เบิกใช้ / Cr ซื้อ) — ไม่พบ = ไม่ลงบัญชี
        await client.query(`UPDATE im_transaction_detail SET periodic_gl_posted = FALSE WHERE header_id = $1`, [headerId]);
        const kept = [];
        for (const d of details) {
            if (d.gl_mode !== 'PERIODIC') { kept.push(d); continue; }
            if (await periodicIssueAccount(client, d, setup)) { kept.push(d); periodicIssueIds.push(d.id); }
        }
        details = kept;
    }
    if (details.length === 0) return null;
    const periodRes = await client.query(
        `SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' AND im_status = 'OPEN' LIMIT 1`,
        [header.doc_date]
    );
    if (periodRes.rows.length === 0) throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่ ${header.doc_date}`);
    const periodId = periodRes.rows[0].id;

    if (!setup) throw new Error(`ยังไม่ได้ตั้งค่าบัญชีใน im_gl_account_setup สำหรับ ${header.doc_code}`);
    if (!setup.gl_doc_id) throw new Error('ยังไม่ได้ตั้งค่า GL Document Type ใน im_gl_account_setup สำหรับประเภทเอกสารนี้');
    // MOI/MOR ที่อ้างอิงใบสั่งผลิต: WIP/ผลต่าง/โสหุ้ยที่ปันเข้างาน ใช้ชุดบัญชีของประเภทเอกสารใบสั่งผลิต (mo_gl_account_setup)
    // WIP ของใบสั่งผลิตจึงอยู่บัญชีเดียวเสมอ — MOI/MOR ที่ไม่อ้างอิงใบสั่งผลิตใช้บัญชีของประเภทเอกสาร IM เหมือนเดิม
    let moSetup = null;
    if (['90', '95'].includes(sysDocType) && header.ref_mo_id) {
        moSetup = await fetchMoGlSetup(client, header.ref_mo_id, ['wip_account_id']);
        setup = { ...setup, wip_account_id: moSetup.wip_account_id, variance_account_id: moSetup.variance_account_id };
    }

    const invDebitByAccount = {}; // account_id -> net value (บวก=debit สุทธิ, ลบ=credit สุทธิ)
    const glDetails = [];

    if (sysDocType === '70') {
        // TRF — โอนสินค้า: Dr ปลายทาง / Cr ต้นทาง ไม่มีบัญชีคู่บัญชีแยกต่างหาก แต่ละฝั่งใช้บัญชีตามโหมดของคลังนั้น
        // (Perpetual = บัญชีสต็อก, Periodic = บัญชีซื้อ) — ต้นทาง/ปลายทางใช้บัญชีเดียวกันจะหักล้างเป็น 0 ไม่โพสต์
        // ทั้งสองฝั่ง Periodic ถูกกรองออกไปแล้วด้านบน (lineNeedsImGl)
        for (const d of details) {
            const value = round2(Number(d.qty) * Number(d.unit_cost)); // ติดลบเสมอ — มูลค่าที่ออกจากต้นทาง (qty ของ TRF คือฝั่งต้นทาง)
            const srcAcc = await resolveStockSideAccount(client, d.item_id, header.warehouse_id, d.gl_mode, setup);
            const dstAcc = await resolveStockSideAccount(client, d.item_id, header.to_warehouse_id, d.to_gl_mode, setup);
            invDebitByAccount[srcAcc] = (invDebitByAccount[srcAcc] || 0) + value;
            invDebitByAccount[dstAcc] = (invDebitByAccount[dstAcc] || 0) - value;
        }
        for (const [accId, amt] of Object.entries(invDebitByAccount)) {
            if (amt === 0) continue;
            glDetails.push({
                account_id: Number(accId), description: `โอนสินค้า ${docNo}`,
                debit_lc: amt > 0 ? round2(amt) : 0, credit_lc: amt < 0 ? round2(-amt) : 0, debit_fc: 0, credit_fc: 0,
            });
        }
    } else if (sysDocType === '10' || sysDocType === '13' || sysDocType === '16') {
        // GRN — รับสินค้า (ไม่มีเลขที่อ้างอิง) / '13' รับฝากขาย: Dr คลัง (Perpetual) หรือ Dr ซื้อสินค้า (Periodic) /
        // Cr พักรอใบกำกับ (GR/IR) หรือ Cr เจ้าหนี้ฝากขาย แล้วแต่ sys_doc_type (ดู resolveCounterAccount) ทั้งสองโหมด
        // Post ที่นี่เสมอ (ต่างจาก AJS/ISS/TRF ที่ถูกระงับใน Periodic) เพราะเป็นการรับของจริงที่ต้องขยับทันที
        // บัญชีคู่ (GR/IR / เจ้าหนี้ฝากขาย) ตั้งตามราคาซื้อที่กรอก (entered_unit_cost) เพื่อให้ล้างกับใบตั้งหนี้ AP ได้พอดี
        // ส่วนคลังใช้มูลค่าสต็อก (STANDARD = ต้นทุนมาตรฐาน) — ส่วนต่างลงบัญชีผลต่างต้นทุน (Periodic: Dr ซื้อ = ราคาซื้อ ไม่มีผลต่าง)
        const { accountId: counterAccountId, label: counterLabel } = resolveCounterAccount(sysDocType, setup);
        let totalValue = 0, grirVarianceLc = 0;
        for (const d of details) {
            const periodic = d.gl_mode === 'PERIODIC';
            const invAcc = await resolveStockSideAccount(client, d.item_id, header.warehouse_id, d.gl_mode, setup);
            // ราคาซื้อที่กรอกในสกุลเงินเอกสาร: ยอดก่อนส่วนลด ก่อน VAT คิดทั้งบรรทัด (ไม่ใช่จำนวน × ราคาต่อหน่วยที่ปัด 4 ตำแหน่ง)
            // ส่วนลดรับไม่ลงที่นี่ — ลงบัญชีส่วนลดรับตอนตั้งหนี้ AP (Dr GR/IR ยอดก่อนส่วนลด / Cr ส่วนลดรับ) เหมือนใบตั้งหนี้ AP
            // เอกสารเก่าที่ไม่มีราคาสกุลเงินเอกสารใช้ราคาต่อหน่วย LC เหมือนเดิม
            const value = d.is_free ? 0 : d.unit_cost_fc != null
                ? Math.sign(Number(d.qty)) * imLineAmounts(d, header, d.unit_cost_fc, Math.abs(Number(d.qty)), Number(header.exchange_rate) || 1).grossLc
                : round2(Number(d.qty) * Number(d.entered_unit_cost ?? d.unit_cost));
            const stockValue = periodic ? value : round2(Number(d.qty) * Number(d.unit_cost));
            invDebitByAccount[invAcc] = (invDebitByAccount[invAcc] || 0) + stockValue;
            totalValue += value;
            grirVarianceLc += value - stockValue;
        }
        grirVarianceLc = round2(grirVarianceLc);
        if (grirVarianceLc !== 0) {
            if (!setup.variance_account_id) {
                throw new Error(`ราคาซื้อต่างจากต้นทุนสต็อก ${grirVarianceLc.toFixed(2)} บาท — กรุณาตั้งค่าบัญชีผลต่างต้นทุน (variance_account_id) ใน im_gl_account_setup สำหรับ ${header.doc_code}`);
            }
            const vAcc = Number(setup.variance_account_id);
            invDebitByAccount[vAcc] = (invDebitByAccount[vAcc] || 0) + grirVarianceLc;
        }
        for (const [accId, amt] of Object.entries(invDebitByAccount)) {
            if (amt === 0) continue;
            glDetails.push({
                account_id: Number(accId), description: `${counterLabel} ${docNo}`,
                debit_lc: amt > 0 ? round2(amt) : 0, credit_lc: amt < 0 ? round2(-amt) : 0, debit_fc: 0, credit_fc: 0,
            });
        }
        if (totalValue !== 0) {
            glDetails.push({
                account_id: counterAccountId, description: `${counterLabel} ${docNo}`,
                debit_lc: totalValue < 0 ? round2(-totalValue) : 0, credit_lc: totalValue > 0 ? round2(totalValue) : 0, debit_fc: 0, credit_fc: 0,
            });
        }
    } else if (sysDocType === '95') {
        // MOR — รับสินค้าเข้าคลังจากการผลิต: Dr สินค้า ตีมูลค่าตาม unit_cost ของบรรทัดเสมอ (ACTUAL = ต้นทุนจริง,
        // STANDARD = im_item.standard_cost ที่ตรึงไว้) แต่ Cr งานระหว่างผลิต (WIP) ต้อง relieve ตามต้นทุนจริงที่
        // เกิดขึ้นเท่านั้น (mo_actual_unit_cost ถ้ามี — มีเฉพาะ MO ที่ costing_method='STANDARD' เท่านั้น ไม่งั้นเท่ากับ
        // unit_cost พอดีจึงไม่มีผลต่างเกิดขึ้นเลยสำหรับ ACTUAL) ส่วนต่างระหว่างสองค่านี้ (ถ้ามี) ลงบัญชีผลต่างต้นทุน
        // การผลิตทันทีที่ Receipt นี้เลย ไม่ต้องรอ Close MO — ต่างจากผลต่างของต้นทุนแปรรูป (overhead/routing) ที่ไม่มี
        // leg ใดเคย Dr WIP มาก่อนเลยและยังต้องรอ Close MO ไปเกลี่ย (ดู closeTransaction ใน moHeaderController.js)
        const { accountId: wipAccountId, label: wipLabel } = resolveCounterAccount(sysDocType, setup);
        let totalInvValue = 0, totalWipValue = 0;
        for (const d of details) {
            // บรรทัด Periodic: Dr บัญชีซื้อ (สินค้าสำเร็จรูปเข้าสต็อก Periodic เหมือนซื้อมา — ปิดงวดคิดต้นทุนขายจากยอดนี้)
            const invAcc = await resolveStockSideAccount(client, d.item_id, header.warehouse_id, d.gl_mode, setup);
            const qty = Number(d.qty);
            const unitCost = Number(d.unit_cost);
            const actualUnitCost = d.mo_actual_unit_cost != null ? Number(d.mo_actual_unit_cost) : unitCost;
            const invValue = round2(qty * unitCost);
            invDebitByAccount[invAcc] = (invDebitByAccount[invAcc] || 0) + invValue;
            totalInvValue += invValue;
            totalWipValue += round2(qty * actualUnitCost);
        }
        for (const [accId, amt] of Object.entries(invDebitByAccount)) {
            if (amt === 0) continue;
            glDetails.push({
                account_id: Number(accId), description: `${wipLabel} ${docNo}`,
                debit_lc: amt > 0 ? round2(amt) : 0, credit_lc: amt < 0 ? round2(-amt) : 0, debit_fc: 0, credit_fc: 0,
            });
        }
        if (totalWipValue !== 0) {
            glDetails.push({
                account_id: wipAccountId, description: `${wipLabel} ${docNo}`,
                debit_lc: totalWipValue < 0 ? round2(-totalWipValue) : 0, credit_lc: totalWipValue > 0 ? round2(totalWipValue) : 0, debit_fc: 0, credit_fc: 0,
            });
        }
        // โสหุ้ยแบบ % ของใบสั่งผลิต: ปันเข้างานตอนรับ (Dr WIP / Cr โสหุ้ยที่ปันเข้างาน) เท่ากับส่วนโสหุ้ยในต้นทุนที่ตัดออกจาก WIP
        // ข้างบน WIP จึงไม่ติดลบ (ใบสั่งผลิตแบบชั่วโมงปันเข้างานตอนบันทึกเวลาแล้ว — ไม่มีค่านี้)
        const appliedOverhead = round2(details.reduce((t, d) => t + Number(d.qty) * Number(d.mo_applied_overhead_unit_cost || 0), 0));
        if (Math.abs(appliedOverhead) >= 0.005) {
            if (!moSetup?.applied_overhead_account_id) {
                throw new Error('ยังไม่ได้ตั้งค่าบัญชีโสหุ้ยการผลิตที่ปันเข้างาน ของประเภทเอกสารใบสั่งผลิต — ตั้งค่าที่หน้าตั้งค่าบัญชีใบสั่งผลิต');
            }
            glDetails.push({
                account_id: wipAccountId, description: `โสหุ้ยการผลิตที่ปันเข้างาน ${docNo}`,
                debit_lc: appliedOverhead > 0 ? appliedOverhead : 0, credit_lc: appliedOverhead < 0 ? -appliedOverhead : 0, debit_fc: 0, credit_fc: 0,
            });
            glDetails.push({
                account_id: Number(moSetup.applied_overhead_account_id), description: `โสหุ้ยการผลิตที่ปันเข้างาน ${docNo}`,
                debit_lc: appliedOverhead < 0 ? -appliedOverhead : 0, credit_lc: appliedOverhead > 0 ? appliedOverhead : 0, debit_fc: 0, credit_fc: 0,
            });
        }
        const standardVsActual = round2(totalInvValue - totalWipValue);
        if (Math.abs(standardVsActual) > 0.0001) {
            if (!setup.variance_account_id) {
                throw new Error(moSetup
                    ? 'ยังไม่ได้ตั้งค่าบัญชีผลต่างต้นทุนการผลิต ของประเภทเอกสารใบสั่งผลิต — ตั้งค่าที่หน้าตั้งค่าบัญชีใบสั่งผลิต'
                    : 'ยังไม่ได้ตั้งค่าบัญชีผลต่างต้นทุนการผลิต (variance_account_id) ใน im_gl_account_setup สำหรับประเภทเอกสารนี้');
            }
            glDetails.push({
                account_id: Number(setup.variance_account_id), description: `ผลต่างต้นทุนมาตรฐาน/จริง ${docNo}`,
                debit_lc: standardVsActual < 0 ? -standardVsActual : 0, credit_lc: standardVsActual > 0 ? standardVsActual : 0, debit_fc: 0, credit_fc: 0,
            });
        }
    } else {
        const { accountId: counterAccountId, label: counterLabel } = resolveCounterAccount(sysDocType, setup);
        const perItemCogs = COGS_COUNTER_TYPES.includes(sysDocType);
        // บัญชีคู่ → มูลค่าสต็อกที่เปลี่ยน (บวก=Cr คู่บัญชี, ลบ=Dr คู่บัญชี) — เบิกสินค้า ('60') แยกตามบัญชี+มิติของบรรทัด
        // (บัญชีของบรรทัดเลือกได้ ไม่เลือก = สินค้า → หมวดสินค้า → setup, มิติที่ว่างใช้ของหัวเอกสาร)
        const counterByAccount = {};
        const hDims = headerDims(header);
        for (const d of details) {
            // เหลือบรรทัด Periodic เฉพาะ '90' (MOI) และ '60' ที่พบบัญชีเบิกใช้: Cr บัญชีซื้อ — ไม่ใช่ต้นทุนขายที่ปิดงวดคิด
            const invAcc = await resolveStockSideAccount(client, d.item_id, header.warehouse_id, d.gl_mode, setup);
            const value = round2(Number(d.qty) * Number(d.unit_cost));
            invDebitByAccount[invAcc] = (invDebitByAccount[invAcc] || 0) + value;
            const lineAcc = sysDocType === '60' ? Number(d.gl_account_id) || null : null;
            const cAcc = lineAcc || (perItemCogs ? await resolveCogsAccount(client, d.item_id, counterAccountId) : counterAccountId);
            const cDims = sysDocType === '60' ? lineDims(d, hDims) : null;
            const key = cDims ? `${cAcc}|${cDims.join(',')}` : String(cAcc);
            if (!counterByAccount[key]) counterByAccount[key] = { acc: cAcc, dims: cDims, amt: 0 };
            counterByAccount[key].amt += value;
        }
        for (const [accId, amt] of Object.entries(invDebitByAccount)) {
            if (amt === 0) continue;
            glDetails.push({
                account_id: Number(accId), description: `${counterLabel} ${docNo}`,
                debit_lc: amt > 0 ? round2(amt) : 0, credit_lc: amt < 0 ? round2(-amt) : 0, debit_fc: 0, credit_fc: 0,
            });
        }
        for (const { acc, dims, amt } of Object.values(counterByAccount)) {
            if (round2(amt) === 0) continue;
            glDetails.push({
                account_id: Number(acc), description: `${counterLabel} ${docNo}`,
                debit_lc: amt < 0 ? round2(-amt) : 0, credit_lc: amt > 0 ? round2(amt) : 0, debit_fc: 0, credit_fc: 0,
                ...(dims ? { dims } : {}),
            });
        }
    }
    if (glDetails.length === 0) return null; // ไม่มีผลต่างมูลค่าใดๆ — ไม่ต้องโพสต์ GL
    // ตรวจมิติที่บัญชีบังคับ (gl_account_dim_rule) ต่อบรรทัดรายการบัญชี — เหมือน AR/AP
    await assertRequiredDims(client, glDetails, headerDims(header));
    await assertRequiredBranch(client, glDetails, header.branch_id);

    let glDocNo = header.gl_doc_no || await generateDocNo(client, setup.gl_doc_id, header.doc_date, header.branch_id);
    if (!glDocNo) glDocNo = `GL-${docNo}`;

    let createdByUserId = null;
    if (header.created_by) {
        const userRes = await client.query(`SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`, [header.created_by]);
        if (userRes.rows.length > 0) createdByUserId = userRes.rows[0].id;
    }

    const totalDebit = round2(glDetails.reduce((s, l) => s + l.debit_lc, 0));
    const totalCredit = round2(glDetails.reduce((s, l) => s + l.credit_lc, 0));

    const glHeaderRes = await client.query(`
        INSERT INTO gl_entry_header
        (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description,
         currency_id, exchange_rate, status, total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc,
         created_by, ref_doc_id, ref_doc_no, external_source_id, ref_doc_date, branch_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,'Posted',$9,$10,0,0,$11,$12,$13,$14,$3,$15)
        RETURNING id
    `, [
        setup.gl_doc_id, glDocNo, header.doc_date, header.doc_date, periodId,
        header.ref_no || null, header.description || null,
        (await getBaseCurrency(client)).id, totalDebit, totalCredit, createdByUserId, header.doc_id, docNo, headerId,
        header.branch_id || null,
    ]);
    const glEntryId = glHeaderRes.rows[0].id;
    if (periodicIssueIds.length) {
        await client.query(`UPDATE im_transaction_detail SET periodic_gl_posted = TRUE WHERE id = ANY($1::int[])`, [periodicIssueIds]);
    }

    let lineNo = 1;
    for (const l of glDetails) {
        await client.query(`
            INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
                                          dim1_id, dim2_id, dim3_id, dim4_id, dim5_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        `, [glEntryId, lineNo++, l.account_id, l.description, l.debit_lc, l.credit_lc, l.debit_fc, l.credit_fc,
            ...(l.dims || headerDims(header))]);
    }
    return glEntryId;
};

// บันทึกรายการ VAT ลง vt_transaction (ตารางกลางสำหรับรายงานภาษีมูลค่าเพิ่ม ใช้ร่วมกันทุกโมดูล) — มิเรอร์
// insertVtRecords ของ ap/arTransactionController.js เอง แต่รวมเป็นฟังก์ชันเดียวใช้ร่วมกันทั้งฝั่ง AP
// (INPUT_VAT) และ AR (OUTPUT_VAT) เพราะฟังก์ชัน postXxxFromIm ทั้งหมด insert ตรงเข้า ap_transaction/
// ar_transaction เอง (ไม่ได้เรียกผ่าน createTransaction ของ AP/AR) จึงต้องบันทึก vt_transaction เองที่นี่
// ด้วยเช่นกัน — เรียกทีละบรรทัดหลังจาก insert ap_transaction_detail/ar_transaction_detail แล้ว เพื่อให้มี
// detailId จริงสำหรับ source_detail_id (มิเรอร์ระดับความละเอียดเดียวกับต้นฉบับ)
const insertImVtLine = async (client, {
    moduleCode, vatType, vatRate, docId, headerId, detailId, docNo, docDate,
    baseLc, vatLc, entityIdField, entityId, entityName, entityTaxId, createdByUserId, vatSign,
    baseFc = baseLc, vatFc = vatLc, currencyId = null, exchangeRate = 1, taxInvoiceNo = null, taxInvoiceDate = null,
    entityBranchCode, // ส่งมา = สาขาตามที่ระบุในเอกสาร (ผู้ซื้อขายเงินสด) แทนสาขาของลูกค้า
}) => {
    if (!vatType || vatType === 'NOVAT') return;
    await ensureVtSchema(client); // คอลัมน์ vat_code + แก้ข้อมูลเก่าครั้งเดียว
    // ภาษี 0: บันทึกเฉพาะฝั่งขายที่อัตรา 0% / ยกเว้นภาษี (แบบ ภ.พ.30 แยกยอดขายสองกลุ่มนี้ — เหมือน insertVtRecords ของ AR)
    let zero = false;
    if (Number(vatLc) === 0) {
        if (moduleCode !== 'AR' || Number(baseLc) === 0 || !(await zeroRateCodes(client)).has(vatType)) return;
        zero = true;
        // การย้อนสร้างครั้งแรกใน ensureVtSchema อาจสร้างบรรทัดนี้ไปแล้ว — ลบก่อน กันซ้ำ
        await client.query(`DELETE FROM vt_transaction WHERE module_code = 'AR' AND source_detail_id = $1 AND created_by = 'system'`, [detailId]);
    }
    const ownBranch = entityBranchCode !== undefined;
    await client.query(`
        INSERT INTO vt_transaction
        (module_code, vat_type, doc_id, source_header_id, source_detail_id,
         doc_no, doc_date, vat_rate,
         base_amount_lc, vat_amount_lc, base_amount_fc, vat_amount_fc,
         currency_id, exchange_rate, ${entityIdField}, entity_name, entity_tax_id, entity_branch_code, created_by,
         tax_invoice_no, tax_invoice_date, vat_code)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$15,$16,$17,$18,$11,$12,$13,
                ${ownBranch ? '$22' : branchCodeSql(entityIdField === 'customer_id' ? 'ar_customer' : 'ap_vendor', '$11')},$14,$19,$20,$21)
    `, [
        moduleCode, moduleCode === 'AR' ? 'OUTPUT_VAT' : 'INPUT_VAT', docId, headerId, detailId,
        docNo, docDate, zero ? 0 : vatRate,
        baseLc * vatSign, vatLc * vatSign,
        entityId, entityName || '', entityTaxId || null, createdByUserId,
        baseFc * vatSign, vatFc * vatSign, currencyId || 1, Number(exchangeRate) || 1,
        taxInvoiceNo || null, taxInvoiceDate || null, vatType,
        ...(ownBranch ? [entityBranchCode || null] : []),
    ]);
};

// GRN Billing (sys_doc_type='11') — สร้าง+โพสต์ ap_transaction (ใบกำกับสินค้า) อัตโนมัติแทนการ Post GL ของ IM เอง
// ตามธรรมเนียมเดียวกับ postCmPaymentHelper/postCmReceiptsHelper ใน ap/arTransactionController.js: INSERT ตรงเข้า
// ตารางของอีกโมดูลด้วย client เดียวกัน ไม่เรียกผ่าน createTransaction ของ AP (จัดการ BEGIN/COMMIT เอง เรียกข้าม
// transaction ที่เปิดอยู่ไม่ได้) — v1: ไม่มี VAT/WHT, ผู้ใช้ AP แก้ไขเพิ่มเติมได้เองภายหลังถ้าจำเป็น
// currency_id ของเอกสาร IM (ใช้กับเอกสาร AP/AR/GL ที่สร้างอัตโนมัติ) — ไม่มี id ให้หาจาก currency_code
// แล้วค่อยเป็นสกุลเงินหลัก (ไม่ hardcode id ของบาท)
// เงินมัดจำที่เอกสาร IM เลือกหักในใบตั้งหนี้/ใบแจ้งหนี้ที่สร้างอัตโนมัติ (im_transaction_advance)
const loadImAdvances = async (client, headerId) => (await client.query(
    `SELECT advance_id, applied_amount_fc FROM im_transaction_advance WHERE header_id = $1 AND applied_amount_fc > 0 ORDER BY id`,
    [headerId])).rows;
// บันทึกรายการหักมัดจำ (แทนที่ทั้งชุด) — undefined = ไม่ได้ส่งมา ไม่แตะของเดิม
const saveImAdvances = async (client, headerId, advances) => {
    if (!Array.isArray(advances)) return;
    await client.query(`DELETE FROM im_transaction_advance WHERE header_id = $1`, [headerId]);
    for (const a of advances) {
        const amt = round2(Number(a.applied_amount_fc) || 0);
        if (!a.advance_id || amt <= 0) continue;
        await client.query(`INSERT INTO im_transaction_advance (header_id, advance_id, applied_amount_fc) VALUES ($1, $2, $3)`,
            [headerId, a.advance_id, amt]);
    }
};

// หักเงินมัดจำในใบตั้งหนี้ AP / ใบแจ้งหนี้ AR ที่สร้างอัตโนมัติ: บันทึก apply_type 'inv_advance' ของใบนั้น ปรับยอดคงเหลือ
// ของใบมัดจำและของใบนั้นเอง แล้วคืนรายการ GL ของการหักมัดจำ (logic เดียวกับใบตั้งหนี้/ใบแจ้งหนี้ที่บันทึกใน AP/AR เอง)
// ฝั่ง AP ลด Cr เจ้าหนี้ / ฝั่ง AR ลด Dr ลูกหนี้ ด้วย reduceLc/Fc ที่คืนไป — บันทึกภาษีติดลบให้แล้ว
const applyImAdvances = async (client, { module, advances, billId, billTotalFc, billHeader, setup, vatAccountId, createdBy }) => {
    if (!advances?.length) return null;
    const isAp = module === 'AP';
    const M = require(isAp ? '../ap/apTransactionController' : '../ar/arTransactionController');
    const table = isAp ? 'ap_transaction' : 'ar_transaction';
    const totalFc = round2(advances.reduce((t, a) => t + Number(a.applied_amount_fc), 0));
    if (totalFc > round2(billTotalFc) + 0.005) throw new Error(`ยอดหักเงินมัดจำเกินยอด${isAp ? 'ใบตั้งหนี้' : 'ใบแจ้งหนี้'}`);
    const applies = [];
    for (const a of advances) {
        const dep = (await client.query(`SELECT exchange_rate FROM ${table} WHERE id = $1`, [a.advance_id])).rows[0];
        if (!dep) throw new Error('ไม่พบใบเงินมัดจำที่เลือกหัก');
        const fc = round2(Number(a.applied_amount_fc));
        const lc = round2(fc * (Number(dep.exchange_rate) || 1));
        await client.query(`
            INSERT INTO ${table}_apply (transaction_id, applied_to_id, applied_amount_fc, applied_amount_lc, applied_date, apply_type, created_by)
            VALUES ($1, $2, $3, $4, $5, 'inv_advance', $6)`, [billId, a.advance_id, fc, lc, billHeader.doc_date, createdBy || null]);
        applies.push({ applied_to_id: a.advance_id, applied_amount_fc: fc, applied_amount_lc: lc, apply_type: 'inv_advance' });
    }
    if (isAp) await M.adjustInvoiceBalances(client, billId, 1);
    else await M.recalcInvoiceBalances(client, [billId, ...advances.map(a => a.advance_id)]);
    const adv = await M.buildInvAdvanceGl(client, applies, {
        vendorId: billHeader.vendor_id, customerId: billHeader.customer_id,
        currencyCode: billHeader.currency_code, exchangeRate: Number(billHeader.exchange_rate) || 1,
        vatAccountId, advanceAccountId: Number(setup.advance_account_id) || null,
        fxGainAccountId: Number(setup.fx_gain_account_id) || null, fxLossAccountId: Number(setup.fx_loss_account_id) || null,
    });
    for (const part of adv.parts) await M.insertDepositVtReversal(client, billId, billHeader, part);
    return adv;
};

// มิติของเอกสาร IM ส่งต่อไปที่หัวเอกสาร AR/AP ที่สร้างอัตโนมัติ (รายการบัญชีของเอกสารนั้นใช้มิติเดียวกัน)
const setAutoDocDims = (client, table, id, header) => client.query(
    // มิติ + สาขาของเอกสาร IM ไปยังเอกสาร AR/AP ที่สร้างอัตโนมัติ
    `UPDATE ${table} SET dim1_id=$1, dim2_id=$2, dim3_id=$3, dim4_id=$4, dim5_id=$5, branch_id=$7 WHERE id=$6`, [...headerDims(header), id, header.branch_id || null]);

const resolveDocCurrencyId = async (client, header) => {
    if (header.currency_id) return Number(header.currency_id);
    const r = await client.query(`
        SELECT id FROM cd_currency
         WHERE ($1::text IS NOT NULL AND currency_code = $1) OR ($1::text IS NULL AND base_currency_flag = TRUE)
         ORDER BY id LIMIT 1`, [header.currency_code || null]);
    return r.rows[0]?.id || null;
};

const postApBillFromGrn = async (client, { header, details, docNo, vendorInvoiceNo, advances = [] }) => {
    if (!header.vendor_id) throw new Error('ต้องระบุผู้ขายสำหรับเอกสารประเภทนี้');
    if (!vendorInvoiceNo) throw new Error('ต้องระบุเลขที่ใบกำกับสินค้าผู้ขายสำหรับเอกสารประเภทนี้');

    // ประเภทเอกสารปลายทางตามที่ตั้งไว้ในหน้าตั้งค่าบัญชี IM ของ doc_code นี้ — ต้องตั้งก่อนใช้ ไม่เลือกให้เอง
    const { id: apDocId, doc_code: apDocCode } = await resolveTargetDoc(client, header.doc_code);

    const apSetupRes = await client.query(`SELECT * FROM ap_gl_account_setup WHERE doc_code = $1`, [apDocCode]);
    const apSetup = apSetupRes.rows[0] || null;
    if (!apSetup?.gl_doc_id) throw new Error('ยังไม่ได้ตั้งค่า GL Document Type ใน ap_gl_account_setup สำหรับใบกำกับสินค้า');

    // บัญชีเจ้าหนี้ — ลำดับเดียวกับ postGlEntry ของ AP: เจ้าหนี้ > กลุ่มเจ้าหนี้ > ประเภทเอกสาร AP (utils/apAccount.js)
    const apAccountId = await resolveApAccountId(client, { vendorId: header.vendor_id, docId: apDocId });
    if (!apAccountId) throw new Error('ไม่พบบัญชีเจ้าหนี้สำหรับการลงบัญชี กรุณาตั้งค่าที่เจ้าหนี้ กลุ่มเจ้าหนี้ หรือการตั้งค่ารหัสบัญชีของประเภทเอกสาร');

    // บัญชี VAT ซื้อ — ดูที่ im_gl_account_setup ของ doc_code เอกสาร IM นี้ก่อน (ให้ override ได้ต่อ doc_code
    // เหมือน resolveInventoryAccount) แล้วค่อย fallback ไปที่บัญชี VAT ของใบกำกับสินค้า AP เอง
    const imSetupVatRes = await client.query(`SELECT vat_input_account_id, inventory_account_id, purchases_account_id FROM im_gl_account_setup WHERE doc_code = $1`, [header.doc_code]);
    const vatAccountId = Number(imSetupVatRes.rows[0]?.vat_input_account_id) || Number(apSetup.vat_input_account_id) || null;
    // บัญชีฝั่งสินค้าต่อบรรทัดตามโหมดของบรรทัด (d.gl_mode): Perpetual = คลัง → สินค้า → หมวดสินค้า → บัญชีสินค้าคงคลัง
    // ของ im_gl_account_setup (doc_code นี้) → บัญชีค่าใช้จ่ายของเอกสาร AP → บัญชีเริ่มต้นของบริษัท;
    // Periodic = บัญชีซื้อสินค้า (คลัง → สินค้า → หมวดสินค้า → ประเภทเอกสาร IM → บัญชีเริ่มต้นของบริษัท)

    const vendorRow = await client.query(`SELECT vendor_code, vendor_name_th, tax_id, credit_term_months, credit_term_days FROM ap_vendor WHERE id = $1`, [header.vendor_id]);
    const vendorCode = vendorRow.rows[0]?.vendor_code || null;
    const vendorNameTh = vendorRow.rows[0]?.vendor_name_th || null;
    const vendorTaxId = vendorRow.rows[0]?.tax_id || null;
    const billTo = CP.billToOf(header); // ซื้อเงินสด: ผู้ขายจริงรายเอกสาร (ชื่อว่าง = ผู้ขายตามระบบ)

    // วันที่ใบกำกับผู้ขาย = วันที่/งวดของใบตั้งหนี้ AP และฐานวันครบกำหนด (เดือน + วันตามเครดิตเทอมผู้ขาย เหมือนหน้าจอ AP)
    // ว่าง = วันที่รับสินค้า (เอกสารเก่า) — วันที่รับสินค้าของ IM/สต็อกไม่เปลี่ยน
    const billDate = ymd(header.vendor_invoice_date || header.doc_date);
    // ระยะเครดิต: ใบสั่งซื้อที่อ้างอิง (ถ้าระบุไว้) → ผู้ขาย
    let termMonths = Number(vendorRow.rows[0]?.credit_term_months) || 0;
    let termDays = Number(vendorRow.rows[0]?.credit_term_days) || 0;
    if (header.ref_po_id) {
        const po = (await client.query(`SELECT to_jsonb(p)->>'credit_term_months' AS m, to_jsonb(p)->>'credit_term_days' AS d
                                         FROM po_transaction p WHERE p.id = $1`, [header.ref_po_id])).rows[0];
        if (po && (po.m != null || po.d != null)) {
            termMonths = Number(po.m) || 0;
            termDays = Number(po.d) || 0;
        }
    }
    const dueDate = termMonths || termDays
        ? (await client.query(`SELECT ($1::date + make_interval(months => $2) + make_interval(days => $3))::date::text AS d`, [billDate, termMonths, termDays])).rows[0].d
        : null;

    const periodRes = await client.query(
        `SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status='OPEN' AND ap_status != 'CLOSED' LIMIT 1`,
        [billDate]
    );
    if (periodRes.rows.length === 0) throw new Error(`ไม่พบงวดบัญชี AP ที่เปิดอยู่ สำหรับวันที่ใบกำกับ ${billDate}`);
    const periodId = periodRes.rows[0].id;

    let apDocNo = header.linked_ap_doc_no || await generateDocNo(client, apDocId, billDate, header.branch_id);
    if (!apDocNo) apDocNo = `PI-${docNo}`;

    let createdByUserId = null;
    if (header.created_by) {
        const userRes = await client.query(`SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`, [header.created_by]);
        if (userRes.rows.length > 0) createdByUserId = userRes.rows[0].id;
    }

    // สกุลเงินของใบกำกับ AP ที่สร้างอัตโนมัติ ต้องตรงกับสกุลเงินจริงของ GRN ต้นทาง (header.currency_code/exchange_rate)
    // ไม่ hardcode 'THB'/1 อีกต่อไป — unit_cost (LC) ยังคงเป็นค่าที่ใช้จริงสำหรับ GL/subtotal_lc เสมอ (คำนวณไว้แล้ว
    // ตอนบันทึก GRN) ส่วน unit_cost_fc (ถ้ามี) คือราคาจริงในสกุลเงินผู้ขาย ใช้เติม subtotal_fc ให้ตรงกับใบกำกับจริง
    const docCurrencyCode = header.currency_code || await getBaseCurrencyCode(client);
    const docExchangeRate = Number(header.exchange_rate) || 1;
    const docCurrencyId = await resolveDocCurrencyId(client, header);
    const lineRows = [];
    let totalAmountLc = 0, totalVatLc = 0, totalAmountFc = 0, totalVatFc = 0, totalGrossLc = 0, totalGrossFc = 0;
    // บรรทัดใบตั้งหนี้ตามหน่วยในเอกสาร IM (จำนวน/ราคาที่กรอก + รหัสหน่วย) — มูลค่าสต็อกยังคิดจากจำนวนหน่วยหลัก (base_qty)
    // unit_cost/unit_cost_fc = ราคาตามใบกำกับที่ผู้เรียกเตรียมไว้ (หน่วยหลัก) ส่วน stock_unit_cost ไม่แปลง
    details = await toDocUnitLines(client, details, ['unit_cost', 'unit_cost_fc']);
    for (const d of details) {
        const periodic = d.gl_mode === 'PERIODIC';
        const expenseAccountId = await resolveStockSideAccount(client, d.item_id, header.warehouse_id, d.gl_mode,
            imSetupVatRes.rows[0], apSetup.expense_account_id);
        const qty = Number(d.qty);
        const amt = apLineAmounts(d, header, qty, docExchangeRate);
        const amountLc = amt.netLc;
        const amountFc = amt.fc.net;
        // '12' Post AP/GL: d.unit_cost = ราคาตามใบกำกับ, d.stock_unit_cost = ต้นทุนที่ตีมูลค่าสต็อกไปแล้วตอนรับ —
        // Dr สินค้าคงคลังที่มูลค่าสต็อกจริงเพื่อให้ GL ตรงกับ IM ส่วนต่างลงบัญชีผลต่าง ('11' ไม่ส่งมา = ไม่มีผลต่าง;
        // Periodic ลงบัญชีซื้อตามใบกำกับเต็มจำนวนเพราะไม่มีการตีมูลค่าสต็อกต่อธุรกรรม)
        // ส่วนลดรับแยกบัญชีเหมือนใบตั้งหนี้ AP: สินค้าคงคลัง/ซื้อลงยอดก่อนส่วนลด Cr บัญชีส่วนลดรับของประเภทเอกสาร AP
        const stockValueLc = (periodic || d.stock_unit_cost == null) ? amt.grossLc : round2(Number(d.base_qty) * Number(d.stock_unit_cost));
        const { vatType, vatRate } = amt;
        const vatAmountLc = amt.vatLc;
        const vatAmountFc = amt.fc.vat;
        lineRows.push({ itemCode: d.item_code, itemName: d.item_name, quantity: qty, unitCode: d.unit_code || null, unitPriceFc: amt.priceFc, amountLc, amountFc, stockValueLc, expenseAccountId, vatType, vatRate, vatAmountLc, vatAmountFc,
            discountPercent: amt.discountPercent, discountFc: amt.fc.discount, grossLc: amt.grossLc, grossFc: amt.fc.gross });
        totalAmountLc += amountLc; totalVatLc += vatAmountLc;
        totalAmountFc += amountFc; totalVatFc += vatAmountFc;
        totalGrossLc += amt.grossLc; totalGrossFc += amt.fc.gross;
    }
    totalAmountLc = round2(totalAmountLc); totalVatLc = round2(totalVatLc);
    totalAmountFc = round2(totalAmountFc); totalVatFc = round2(totalVatFc);
    totalGrossLc = round2(totalGrossLc); totalGrossFc = round2(totalGrossFc);
    const grandTotalLc = round2(totalAmountLc + totalVatLc);
    const grandTotalFc = round2(totalAmountFc + totalVatFc);

    const apHeaderRes = await client.query(`
        INSERT INTO ap_transaction
        (doc_id, doc_no, doc_date, period_id, vendor_id, vendor_code, vendor_name_th, ap_account_id, gl_doc_id,
         currency_code, exchange_rate, subtotal_fc, before_vat_fc, vat_amount_fc, total_amount_fc,
         subtotal_lc, before_vat_lc, vat_amount_lc, total_amount_lc,
         balance_amount_lc, ref_no, ref_doc_id, ref_doc_no, description, status, created_by, updated_by, currency_id,
         discount_amount_fc, discount_amount_lc, price_includes_vat, due_date)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$24,$12,$13,$14,$25,$15,$16,$17,$17,$18,$19,$20,$21,'Posted',$22,$22,$23,$26,$27,$28,$29)
        RETURNING id
    `, [
        apDocId, apDocNo, billDate, periodId, header.vendor_id, vendorCode, vendorNameTh, apAccountId, apSetup.gl_doc_id,
        docCurrencyCode, docExchangeRate,
        totalAmountFc, totalVatFc, grandTotalFc,
        totalAmountLc, totalVatLc, grandTotalLc,
        vendorInvoiceNo, header.doc_id, docNo, `ใบกำกับสินค้าจากการรับสินค้า ${docNo}`, createdByUserId, docCurrencyId,
        totalGrossFc, totalGrossLc, round2(totalGrossFc - totalAmountFc), round2(totalGrossLc - totalAmountLc),
        header.price_includes_vat === true, dueDate,
    ]);
    const apTransactionId = apHeaderRes.rows[0].id;
    await setAutoDocDims(client, 'ap_transaction', apTransactionId, header);
    await client.query(`UPDATE ap_transaction SET tax_invoice_no = $1, tax_invoice_date = $2 WHERE id = $3`,
        [vendorInvoiceNo, billDate, apTransactionId]);
    // ระยะเครดิตที่ใช้คำนวณวันครบกำหนด (แสดงในหน้าใบตั้งหนี้)
    await client.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS credit_term_months INTEGER, ADD COLUMN IF NOT EXISTS credit_term_days INTEGER`);
    await client.query(`UPDATE ap_transaction SET credit_term_months = $1, credit_term_days = $2 WHERE id = $3`,
        [termMonths || null, termDays || null, apTransactionId]);

    let lineNo = 1;
    for (const l of lineRows) {
        const detailRes = await client.query(`
            INSERT INTO ap_transaction_detail
            (header_id, line_no, description, quantity, unit_price_fc, subtotal_fc, vat_type, vat_rate, vat_amount_fc, total_amount_fc,
             expense_account_id, subtotal_lc, vat_amount_lc, total_amount_lc, discount_percent, discount_amount_fc, unit_code)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
            RETURNING id
        `, [apTransactionId, lineNo++, l.itemName || l.itemCode, l.quantity, l.unitPriceFc, l.amountFc, l.vatType, l.vatRate, l.vatAmountFc, l.amountFc + l.vatAmountFc, l.expenseAccountId, l.amountLc, l.vatAmountLc, l.amountLc + l.vatAmountLc,
            l.discountPercent, l.discountFc, l.unitCode]);
        await insertImVtLine(client, {
            moduleCode: 'AP', vatType: l.vatType, vatRate: l.vatRate, docId: apDocId, headerId: apTransactionId,
            detailId: detailRes.rows[0].id, docNo: apDocNo, docDate: billDate,
            baseLc: l.amountLc, vatLc: l.vatAmountLc, entityIdField: 'vendor_id', entityId: header.vendor_id,
            entityName: billTo.bill_to_name || vendorNameTh, entityTaxId: billTo.bill_to_name ? billTo.bill_to_tax_id : vendorTaxId,
            ...(billTo.bill_to_name ? { entityBranchCode: billTo.bill_to_branch } : {}), createdByUserId, vatSign: 1,
            baseFc: l.amountFc, vatFc: l.vatAmountFc, currencyId: docCurrencyId, exchangeRate: docExchangeRate,
            taxInvoiceNo: vendorInvoiceNo, taxInvoiceDate: billDate, // รายงานภาษีซื้อแสดงเลขที่/วันที่ใบกำกับของผู้ขาย
        });
    }

    // GL posting (Dr ค่าใช้จ่าย/VAT ซื้อ, Cr เจ้าหนี้) — ยอดบาทตาม amountLc ที่แปลงไว้แล้วตั้งแต่ตอนบันทึก GRN
    // ยอดสกุลเงินต่างประเทศ (debit_fc/credit_fc): สินค้า = ยอดตามใบกำกับ, VAT, เจ้าหนี้ — ผลต่างต้นทุนเป็นบาทล้วน (fc 0)
    // จึงสมดุลทั้งบาทและสกุลเงินต่างประเทศ (สินค้า fc + VAT fc = เจ้าหนี้ fc)
    const expDebitByAccount = {};
    const expDebitFcByAccount = {};
    let varianceLc = 0; // ราคาตามใบกำกับ (ก่อนส่วนลด) - มูลค่าสต็อกตอนรับ (บวก = ใบกำกับแพงกว่า → Dr ผลต่าง)
    for (const l of lineRows) {
        expDebitByAccount[l.expenseAccountId] = (expDebitByAccount[l.expenseAccountId] || 0) + l.stockValueLc;
        expDebitFcByAccount[l.expenseAccountId] = (expDebitFcByAccount[l.expenseAccountId] || 0) + l.grossFc;
        varianceLc += l.grossLc - l.stockValueLc;
    }
    varianceLc = round2(varianceLc);
    const apGlDetails = [];
    for (const [accId, amt] of Object.entries(expDebitByAccount)) {
        const amtFc = round2(expDebitFcByAccount[accId] || 0);
        if (amt === 0 && amtFc === 0) continue;
        apGlDetails.push({ account_id: Number(accId), description: `ใบกำกับสินค้า ${apDocNo}`, debit_lc: round2(amt), credit_lc: 0, debit_fc: amtFc, credit_fc: 0 });
    }
    const disc = imPurchaseDiscountLine(apSetup, apDocCode, totalGrossLc - totalAmountLc, totalGrossFc - totalAmountFc, `ส่วนลดรับ ${apDocNo}`, false);
    if (disc) apGlDetails.push(disc);
    if (varianceLc !== 0) {
        const varRes = await client.query(`SELECT variance_account_id FROM im_gl_account_setup WHERE doc_code = $1`, [header.doc_code]);
        const varianceAccountId = Number(varRes.rows[0]?.variance_account_id) || null;
        if (!varianceAccountId) {
            throw new Error(`ราคาตามใบกำกับต่างจากต้นทุนตอนรับสินค้า ${varianceLc.toLocaleString('en-US', { minimumFractionDigits: 2 })} บาท — กรุณาตั้งค่าบัญชีผลต่างต้นทุน (variance_account_id) ใน ตั้งค่าบัญชี IM สำหรับประเภทเอกสาร ${header.doc_code}`);
        }
        apGlDetails.push({
            account_id: varianceAccountId, description: `ผลต่างราคาใบกำกับ/ต้นทุนรับสินค้า ${apDocNo}`,
            debit_lc: varianceLc > 0 ? varianceLc : 0, credit_lc: varianceLc < 0 ? -varianceLc : 0,
        });
    }
    if (totalVatLc !== 0) {
        if (!vatAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชี VAT ซื้อ (vat_input_account_id) ใน im_gl_account_setup หรือ ap_gl_account_setup');
        apGlDetails.push({ account_id: vatAccountId, description: `VAT ซื้อ ${apDocNo}`, debit_lc: totalVatLc, credit_lc: 0, debit_fc: totalVatFc, credit_fc: 0 });
    }
    if (grandTotalLc !== 0) {
        apGlDetails.push({ account_id: apAccountId, description: `ใบกำกับสินค้า ${apDocNo}`, debit_lc: 0, credit_lc: grandTotalLc, debit_fc: 0, credit_fc: grandTotalFc });
    }
    // เงินมัดจำที่เลือกหักในเอกสาร IM — Cr เงินมัดจำจ่าย + Cr ภาษีซื้อของมัดจำ แทนเจ้าหนี้ส่วนที่หัก
    const adv = await applyImAdvances(client, {
        module: 'AP', advances, billId: apTransactionId, billTotalFc: grandTotalFc, setup: apSetup, vatAccountId, createdBy: header.created_by,
        billHeader: { doc_id: apDocId, doc_no: apDocNo, doc_date: billDate, currency_id: docCurrencyId, currency_code: docCurrencyCode,
            exchange_rate: docExchangeRate, vendor_id: header.vendor_id, vendor_name_th: vendorNameTh, vendor_tax_id: vendorTaxId, created_by: createdByUserId,
            tax_invoice_no: vendorInvoiceNo, tax_invoice_date: billDate },
    });
    if (adv) {
        const apLine = apGlDetails.find(l => l.account_id === apAccountId && l.credit_lc > 0);
        if (!apLine) throw new Error('ไม่พบบัญชีเจ้าหนี้สำหรับการลงบัญชี');
        apLine.credit_lc = round2(apLine.credit_lc - adv.reduceLc);
        apLine.credit_fc = round2(apLine.credit_fc - adv.reduceFc);
        apGlDetails.push(...adv.lines);
    }

    if (apGlDetails.length > 0) {
        const totalDebit = round2(apGlDetails.reduce((s, l) => s + l.debit_lc, 0));
        const totalCredit = round2(apGlDetails.reduce((s, l) => s + l.credit_lc, 0));
        const totalDebitFc = round2(apGlDetails.reduce((s, l) => s + (l.debit_fc || 0), 0));
        const totalCreditFc = round2(apGlDetails.reduce((s, l) => s + (l.credit_fc || 0), 0));
        const apGlHeaderRes = await client.query(`
            INSERT INTO gl_entry_header
            (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description,
             currency_id, exchange_rate, status, total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc,
             created_by, ref_doc_id, ref_doc_no, external_source_id, ref_doc_date, branch_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$15,'Posted',$9,$10,$16,$17,$11,$12,$13,$14,$3,$18)
            RETURNING id
        `, [
            apSetup.gl_doc_id, `GL-${apDocNo}`, billDate, billDate, periodId,
            vendorInvoiceNo, `ใบกำกับสินค้าจากการรับสินค้า ${docNo}`,
            docCurrencyId, totalDebit, totalCredit, createdByUserId, apDocId, apDocNo, apTransactionId,
            docExchangeRate, totalDebitFc, totalCreditFc, header.branch_id || null,
        ]);
        const apGlEntryId = apGlHeaderRes.rows[0].id;
        // มิติของเอกสาร IM ลงทุกบรรทัด + ตรวจมิติที่บัญชีบังคับ (เหมือน AR/AP)
        await assertRequiredDims(client, apGlDetails, headerDims(header));
        await assertRequiredBranch(client, apGlDetails, header.branch_id);
        let glLineNo = 1;
        for (const l of apGlDetails) {
            await client.query(`
                INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
                                              dim1_id, dim2_id, dim3_id, dim4_id, dim5_id)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
            `, [apGlEntryId, glLineNo++, l.account_id, l.description, l.debit_lc, l.credit_lc, l.debit_fc || 0, l.credit_fc || 0, ...headerDims(header)]);
        }
        await client.query(`UPDATE ap_transaction SET gl_entry_id = $1 WHERE id = $2`, [apGlEntryId, apTransactionId]);
    }

    // ใบตั้งหนี้อ้างอิงใบสั่งซื้อของเอกสาร IM (การ์ดจับคู่ชำระหนี้ / หัวเอกสาร AP)
    if (header.ref_po_id) {
        await client.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS ref_po_id INTEGER, ADD COLUMN IF NOT EXISTS ref_po_doc_no VARCHAR(50)`);
        await client.query(`UPDATE ap_transaction t SET ref_po_id = po.id, ref_po_doc_no = po.doc_no
                              FROM po_transaction po WHERE po.id = $1 AND t.id = $2`, [header.ref_po_id, apTransactionId]);
    }
    return apTransactionId;
};

// DLN Billing (sys_doc_type='31'/'32' ตอน Post AR/GL) — สร้าง+โพสต์ ar_transaction (ใบแจ้งหนี้ลูกหนี้) อัตโนมัติ
// แยกต่างหากจากการ Post GL ของ IM เอง (Dr ต้นทุนขาย/Cr คลัง ผ่าน postGlEntry) เพราะการขายมี 2 journal entry แยกกัน
// ตามหลักบัญชีคู่มาตรฐาน (ต่างจาก GRN ที่ Dr คลัง/Cr เจ้าหนี้ เป็น entry เดียวกัน จึงข้าม postGlEntry ไปเลยสำหรับ '11')
// vat_type/vat_rate มาจากที่ผู้ใช้เลือกต่อบรรทัดในหน้าจอ IM เอง (อ้างอิง cd_vat_rate เดียวกับ AR/AP) ไม่ใช่ 7%
// ตายตัวอีกต่อไป — ดู insertImVtLine สำหรับการบันทึกลง vt_transaction (รายงานภาษี) ควบคู่กันไปด้วย
const postArBillFromDln = async (client, { header, details, docNo, advances = [] }) => {
    if (!header.customer_id) throw new Error('ต้องระบุลูกค้าสำหรับเอกสารประเภทนี้');

    // ประเภทเอกสารปลายทางตามที่ตั้งไว้ในหน้าตั้งค่าบัญชี IM ของ doc_code นี้ — ต้องตั้งก่อนใช้ ไม่เลือกให้เอง
    const { id: arDocId, doc_code: arDocCode } = await resolveTargetDoc(client, header.doc_code);

    const arSetupRes = await client.query(`SELECT * FROM ar_gl_account_setup WHERE doc_code = $1`, [arDocCode]);
    const arSetup = arSetupRes.rows[0] || null;
    if (!arSetup?.gl_doc_id) throw new Error('ยังไม่ได้ตั้งค่า GL Document Type ใน ar_gl_account_setup สำหรับใบแจ้งหนี้');

    // บัญชี VAT ขาย — ดูที่ im_gl_account_setup ของ doc_code เอกสาร IM นี้ก่อน (ให้ override ได้ต่อ doc_code
    // เหมือน resolveInventoryAccount) แล้วค่อย fallback ไปที่บัญชี VAT ของใบแจ้งหนี้ AR เอง
    const imSetupVatRes = await client.query(`SELECT vat_output_account_id FROM im_gl_account_setup WHERE doc_code = $1`, [header.doc_code]);
    const vatAccountId = Number(imSetupVatRes.rows[0]?.vat_output_account_id) || Number(arSetup.vat_output_account_id) || null;

    const customerRes = await client.query(`
        SELECT c.customer_code, c.customer_name_th, c.tax_id, c.ar_account_id, g.gl_account_id AS group_ar_account_id
        FROM ar_customer c LEFT JOIN ar_customer_group g ON g.id = c.customer_group_id
        WHERE c.id = $1
    `, [header.customer_id]);
    const customerRow = customerRes.rows[0];
    if (!customerRow) throw new Error('ไม่พบลูกค้าที่ระบุ');
    // ขายเงินสด: ผู้ซื้อที่ระบุในเอกสาร (ชื่อ/เลขผู้เสียภาษี/สาขา) ใช้แทนข้อมูลลูกค้าเงินสดในใบแจ้งหนี้และรายงานภาษีขาย
    const billTo = cleanBillTo(header);
    const entityName = billTo.bill_to_name || customerRow.customer_name_th;
    const entityTaxId = billTo.bill_to_name ? billTo.bill_to_tax_id : customerRow.tax_id;
    const entityBranchCode = billTo.bill_to_name ? billTo.bill_to_branch : undefined;

    // บัญชีลูกหนี้ — ลำดับเดียวกับ postGlEntry ของ AR: ลูกค้า > กลุ่มลูกค้า > ประเภทเอกสาร AR (utils/arAccount.js)
    const arAccountId = await resolveArAccountId(client, { customerId: header.customer_id, docId: arDocId });
    if (!arAccountId) throw new Error('ไม่พบบัญชีลูกหนี้สำหรับการลงบัญชี กรุณาตั้งค่าที่ลูกค้า กลุ่มลูกค้า หรือการตั้งค่ารหัสบัญชีของประเภทเอกสาร');

    const periodRes = await client.query(
        `SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status='OPEN' LIMIT 1`,
        [header.doc_date]
    );
    if (periodRes.rows.length === 0) throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่ ${header.doc_date}`);
    const periodId = periodRes.rows[0].id;

    let arDocNo = header.linked_ar_doc_no || await generateDocNo(client, arDocId, header.doc_date, header.branch_id);
    if (!arDocNo) arDocNo = `INV-${docNo}`;

    let createdByUserId = null;
    if (header.created_by) {
        const userRes = await client.query(`SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`, [header.created_by]);
        if (userRes.rows.length > 0) createdByUserId = userRes.rows[0].id;
    }

    // สกุลเงินของเอกสาร AR = สกุลเงินของเอกสาร IM (ราคาขาย unit_price อยู่ในสกุลเงินนั้น) — ยอด LC = FC × อัตรา
    // ต่อบรรทัด ภาษีขายคิดจากฐานเงินบาท (subtotal LC × อัตราภาษี) ตามที่ต้องรายงานภาษี
    const docCurrencyCode = header.currency_code || await getBaseCurrencyCode(client);
    const docExchangeRate = Number(header.exchange_rate) || 1;
    const lineRows = [];
    let totalSubtotal = 0, totalVat = 0, totalSubtotalFc = 0, totalVatFc = 0, totalGrossLc = 0, totalGrossFc = 0;
    // บรรทัดใบแจ้งหนี้/ลดหนี้/เพิ่มหนี้ตามหน่วยในเอกสาร IM (จำนวน/ราคาที่กรอก + รหัสหน่วย) — ยอดเงินเท่าเดิม
    details = await toDocUnitLines(client, details, ['unit_price', 'net_unit_price']);
    for (const d of details) {
        const revenueAccountId = await resolveRevenueAccount(client, d.item_id, arSetup.revenue_account_id);
        const qty = Math.abs(Number(d.qty) || 0); // qty ของ DLN ติดลบเสมอ (สต็อกลด) — ใบแจ้งหนี้ต้องเป็นจำนวนบวก
        const unitPrice = Number(d.unit_price) || 0;
        // ราคาขายที่กรอก (ส่วนลด/ราคารวม VAT ตามหัวเอกสาร) — subtotal = ยอดหลังส่วนลด ก่อน VAT
        const amt = imLineAmounts(d, header, unitPrice, qty, docExchangeRate);
        const { vatType, vatRate } = amt;
        const subtotalFc = amt.fc.net;
        const vatFc = amt.fc.vat;
        const subtotal = amt.netLc;
        const vatAmount = amt.vatLc;
        lineRows.push({
            itemCode: d.item_code, itemName: d.item_name, quantity: qty, unitPriceFc: unitPrice, unitCode: d.unit_code || null,
            subtotal, vatType, vatRate, vatAmount, total: round2(subtotal + vatAmount), revenueAccountId,
            subtotalFc, vatFc, totalFc: round2(subtotalFc + vatFc),
            discountPercent: Number(d.discount_percent) || 0, discountFc: amt.fc.discount, discountLc: amt.discountLc,
            grossFc: amt.fc.gross, grossLc: amt.grossLc,
            discountText: d.discount_text || null, lineDiscountAmount: Number(d.line_discount_amount) || 0, billDiscountAmount: Number(d.bill_discount_amount) || 0,
        });
        totalGrossLc += amt.grossLc; totalGrossFc += amt.fc.gross;
        totalSubtotal += subtotal;
        totalVat += vatAmount;
        totalSubtotalFc += subtotalFc;
        totalVatFc += vatFc;
    }
    totalSubtotal = round2(totalSubtotal); totalVat = round2(totalVat);
    totalGrossLc = round2(totalGrossLc); totalGrossFc = round2(totalGrossFc);
    const totalAmount = round2(totalSubtotal + totalVat);
    totalSubtotalFc = round2(totalSubtotalFc); totalVatFc = round2(totalVatFc);
    const totalAmountFc = round2(totalSubtotalFc + totalVatFc);

    const arHeaderRes = await client.query(`
        INSERT INTO ar_transaction
        (doc_id, doc_no, doc_date, period_id, customer_id, customer_code, customer_name_th, ar_account_id,
         currency_code, exchange_rate, subtotal_fc, before_vat_fc, vat_amount_fc, total_amount_fc,
         subtotal_lc, before_vat_lc, vat_amount_lc, total_amount_lc, balance_amount_lc,
         ref_no, ref_doc_id, ref_doc_no, description, status, created_by, updated_by, customer_po_no, customer_po_date, currency_id,
         discount_amount_fc, discount_amount_lc, price_includes_vat)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$20,$21,$25,$22,$23,$24,$26,$9,$10,$11,$11,$12,$13,$14,$15,'Posted',$16,$16,$17,$18,$19,$27,$28,$29)
        RETURNING id
    `, [
        arDocId, arDocNo, header.doc_date, periodId, header.customer_id, customerRow.customer_code, entityName,
        arAccountId,
        totalSubtotal, totalVat, totalAmount,
        header.ref_no || null, header.doc_id, docNo, `ใบแจ้งหนี้จากการส่งสินค้า ${docNo}`, createdByUserId,
        (header.customer_po_no || '').toString().trim() || null, header.customer_po_date || null,
        await resolveDocCurrencyId(client, header), docCurrencyCode, docExchangeRate, totalSubtotalFc, totalVatFc, totalAmountFc,
        totalGrossFc, totalGrossLc, round2(totalGrossFc - totalSubtotalFc), round2(totalGrossLc - totalSubtotal),
        header.price_includes_vat === true,
    ]);
    const arTransactionId = arHeaderRes.rows[0].id;
    await setAutoDocDims(client, 'ar_transaction', arTransactionId, header);
    if (billTo.bill_to_name) await saveArBillTo(client, arTransactionId, billTo);
    await ensureArDiscountColumns(client);
    await client.query(`UPDATE ar_transaction SET bill_discount_percent=$1, cash_discount_amount=$2 WHERE id=$3`,
        [Number(header.bill_discount_percent) || 0, Number(header.cash_discount_amount) || 0, arTransactionId]);

    let lineNo = 1;
    for (const l of lineRows) {
        const detailRes = await client.query(`
            INSERT INTO ar_transaction_detail
            (header_id, line_no, description, quantity, unit_price_fc, subtotal_fc, vat_type, vat_rate, vat_amount_fc, total_amount_fc,
             revenue_account_id, subtotal_lc, vat_amount_lc, total_amount_lc, discount_percent, discount_amount_fc,
             discount_text, line_discount_amount, bill_discount_amount, unit_code)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
            RETURNING id
        `, [arTransactionId, lineNo++, l.itemName || l.itemCode, l.quantity, l.unitPriceFc, l.subtotalFc, l.vatType, l.vatRate, l.vatFc, l.totalFc, l.revenueAccountId,
            l.subtotal, l.vatAmount, l.total, l.discountPercent, l.discountFc, l.discountText, l.lineDiscountAmount, l.billDiscountAmount, l.unitCode]);
        await insertImVtLine(client, {
            moduleCode: 'AR', vatType: l.vatType, vatRate: l.vatRate, docId: arDocId, headerId: arTransactionId,
            detailId: detailRes.rows[0].id, docNo: arDocNo, docDate: header.doc_date,
            baseLc: l.subtotal, vatLc: l.vatAmount, entityIdField: 'customer_id', entityId: header.customer_id,
            baseFc: l.subtotalFc, vatFc: l.vatFc, currencyId: header.currency_id, exchangeRate: docExchangeRate,
            entityName, entityTaxId, entityBranchCode, createdByUserId, vatSign: 1,
        });
    }

    // ส่วนลดขาย: ตั้งบัญชีส่วนลดไว้ที่ประเภทเอกสาร AR ปลายทาง = Cr รายได้ยอดก่อนส่วนลด / Dr ส่วนลด (เหมือนใบแจ้งหนี้ AR)
    // ไม่ได้ตั้ง = Cr รายได้ยอดหลังส่วนลด
    const discountAccountId = Number(arSetup.discount_account_id) || null;
    const revCreditByAccount = {}, revCreditFcByAccount = {};
    for (const l of lineRows) {
        const byGross = discountAccountId && l.discountLc;
        revCreditByAccount[l.revenueAccountId] = (revCreditByAccount[l.revenueAccountId] || 0) + (byGross ? l.grossLc : l.subtotal);
        revCreditFcByAccount[l.revenueAccountId] = (revCreditFcByAccount[l.revenueAccountId] || 0) + (byGross ? l.grossFc : l.subtotalFc);
    }
    const arGlDetails = [];
    for (const [accId, amt] of Object.entries(revCreditByAccount)) {
        if (amt === 0) continue;
        arGlDetails.push({ account_id: Number(accId), description: `ใบแจ้งหนี้ ${arDocNo}`, debit_lc: 0, credit_lc: round2(amt),
            debit_fc: 0, credit_fc: round2(revCreditFcByAccount[accId]) });
    }
    const discLc = discountAccountId ? round2(lineRows.reduce((t, l) => t + (l.discountLc || 0), 0)) : 0;
    if (discLc) {
        const discFc = round2(lineRows.reduce((t, l) => t + (l.discountLc ? l.discountFc : 0), 0));
        arGlDetails.push({ account_id: discountAccountId, description: `ส่วนลด ${arDocNo}`, debit_lc: discLc, credit_lc: 0, debit_fc: discFc, credit_fc: 0 });
    }
    if (totalVat !== 0) {
        if (!vatAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชีภาษีขาย (vat_output_account_id) ใน im_gl_account_setup หรือ ar_gl_account_setup');
        arGlDetails.push({ account_id: vatAccountId, description: `ภาษีขาย ${arDocNo}`, debit_lc: 0, credit_lc: totalVat, debit_fc: 0, credit_fc: totalVatFc });
    }
    if (totalAmount !== 0) {
        arGlDetails.push({ account_id: arAccountId, description: `ใบแจ้งหนี้ ${arDocNo}`, debit_lc: totalAmount, credit_lc: 0, debit_fc: totalAmountFc, credit_fc: 0 });
    }
    // เงินมัดจำที่เลือกหักในเอกสาร IM — Dr เงินมัดจำรับ + Dr ภาษีขายของมัดจำ แทนลูกหนี้ส่วนที่หัก
    const adv = await applyImAdvances(client, {
        module: 'AR', advances, billId: arTransactionId, billTotalFc: totalAmountFc, setup: arSetup, vatAccountId, createdBy: header.created_by,
        billHeader: { doc_id: arDocId, doc_no: arDocNo, doc_date: header.doc_date, currency_id: await resolveDocCurrencyId(client, header), currency_code: docCurrencyCode,
            exchange_rate: docExchangeRate, customer_id: header.customer_id, customer_name_th: entityName,
            customer_tax_id: entityTaxId, created_by: createdByUserId },
    });
    if (adv) {
        const arLine = arGlDetails.find(l => l.account_id === arAccountId && l.debit_lc > 0);
        if (!arLine) throw new Error('ไม่พบบัญชีลูกหนี้สำหรับการลงบัญชี');
        arLine.debit_lc = round2(arLine.debit_lc - adv.reduceLc);
        arLine.debit_fc = round2(arLine.debit_fc - adv.reduceFc);
        arGlDetails.push(...adv.lines);
    }

    if (arGlDetails.length > 0) {
        const totalDebit = round2(arGlDetails.reduce((s, l) => s + l.debit_lc, 0));
        const totalCredit = round2(arGlDetails.reduce((s, l) => s + l.credit_lc, 0));
        const totalDebitFc = round2(arGlDetails.reduce((s, l) => s + l.debit_fc, 0));
        const totalCreditFc = round2(arGlDetails.reduce((s, l) => s + l.credit_fc, 0));
        const arGlHeaderRes = await client.query(`
            INSERT INTO gl_entry_header
            (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description,
             currency_id, exchange_rate, status, total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc,
             created_by, ref_doc_id, ref_doc_no, external_source_id, ref_doc_date, branch_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$15,'Posted',$9,$10,$16,$17,$11,$12,$13,$14,$3,$18)
            RETURNING id
        `, [
            arSetup.gl_doc_id, `GL-${arDocNo}`, header.doc_date, header.doc_date, periodId,
            header.ref_no || null, `ใบแจ้งหนี้จากการส่งสินค้า ${docNo}`,
            await resolveDocCurrencyId(client, header), totalDebit, totalCredit, createdByUserId, arDocId, arDocNo, arTransactionId,
            docExchangeRate, totalDebitFc, totalCreditFc, header.branch_id || null,
        ]);
        const arGlEntryId = arGlHeaderRes.rows[0].id;
        // มิติของเอกสาร IM ลงทุกบรรทัด + ตรวจมิติที่บัญชีบังคับ (เหมือน AR/AP)
        await assertRequiredDims(client, arGlDetails, headerDims(header));
        await assertRequiredBranch(client, arGlDetails, header.branch_id);
        let glLineNo = 1;
        for (const l of arGlDetails) {
            await client.query(`
                INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
                                              dim1_id, dim2_id, dim3_id, dim4_id, dim5_id)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
            `, [arGlEntryId, glLineNo++, l.account_id, l.description, l.debit_lc, l.credit_lc, l.debit_fc || 0, l.credit_fc || 0, ...headerDims(header)]);
        }
        await client.query(`UPDATE ar_transaction SET gl_entry_id = $1 WHERE id = $2`, [arGlEntryId, arTransactionId]);
    }

    return arTransactionId;
};

// AP CN/DN from IM (sys_doc_type '15'/'20'=คืนสินค้า/ลดหนี้เจ้าหนี้ → AP CN, '25'=เพิ่มหนี้เจ้าหนี้ → AP DN) —
// รวมเป็นฟังก์ชันเดียวด้วย flag isCredit แทนที่จะแยก 2 ฟังก์ชันแบบ postApBillFromGrn/postArBillFromDln เพราะการ
// แยกฟังก์ชันของทั้งคู่นั้นมีเหตุผลจากการข้าม module boundary (AP กับ AR) — แต่ CN/DN ที่นี่อยู่ใน module เดียวกัน
// (AP) ต่างกันแค่ทิศทาง Dr/Cr เหมือนที่ apTransactionController.js เองก็ใช้ flag เดียว (isCreditNote) จัดการทั้งคู่
// สำคัญ: sys_doc_type จริงของ AP CN/DN คือ 30=ใบลดหนี้(CN), 50=ใบเพิ่มหนี้(DN) ตาม ap_transaction.dart/
// apTransactionController.js ('isCreditNote = sysDocType === '30'') — สลับกับ label ที่ผิดใน apSysDocType
// (sa_anan_module.dart) จึง hardcode ตามโค้ดจริงตรงนี้ ไม่ผ่าน map นั้น
// v1: ไม่มี VAT/WHT เหมือน postApBillFromGrn (เอกสารฝั่งซื้อ ผู้ใช้ AP แก้ไขเพิ่มเติมได้เองภายหลังถ้าจำเป็น)
const postApCreditDebitNoteFromIm = async (client, { header, details, docNo, isCredit }) => {
    if (!header.vendor_id) throw new Error('ต้องระบุผู้ขายสำหรับเอกสารประเภทนี้');

    // ประเภทเอกสารปลายทางตามที่ตั้งไว้ในหน้าตั้งค่าบัญชี IM ของ doc_code นี้ — ต้องตั้งก่อนใช้ ไม่เลือกให้เอง
    // (AP ลดหนี้ = sys_doc_type '30', เพิ่มหนี้ = '50' — resolveTargetDoc ตรวจให้ตรงกับ DOC_TYPE_TARGET แล้ว)
    const { id: apDocId, doc_code: apDocCode } = await resolveTargetDoc(client, header.doc_code);

    const apSetupRes = await client.query(`SELECT * FROM ap_gl_account_setup WHERE doc_code = $1`, [apDocCode]);
    const apSetup = apSetupRes.rows[0] || null;
    if (!apSetup?.gl_doc_id) throw new Error(`ยังไม่ได้ตั้งค่า GL Document Type ใน ap_gl_account_setup สำหรับ${isCredit ? 'ใบลดหนี้' : 'ใบเพิ่มหนี้'}จากผู้ขาย`);

    // บัญชีเจ้าหนี้ — ลำดับเดียวกับ postGlEntry ของ AP: เจ้าหนี้ > กลุ่มเจ้าหนี้ > ประเภทเอกสาร AP (utils/apAccount.js)
    const apAccountId = await resolveApAccountId(client, { vendorId: header.vendor_id, docId: apDocId });
    if (!apAccountId) throw new Error('ไม่พบบัญชีเจ้าหนี้สำหรับการลงบัญชี กรุณาตั้งค่าที่เจ้าหนี้ กลุ่มเจ้าหนี้ หรือการตั้งค่ารหัสบัญชีของประเภทเอกสาร');

    // บัญชี VAT ซื้อ — ดูที่ im_gl_account_setup ของ doc_code เอกสาร IM นี้ก่อน แล้วค่อย fallback ไปที่
    // บัญชี VAT ของ AP เอง (มิเรอร์ postApBillFromGrn ทุกประการ)
    const imSetupVatRes = await client.query(`SELECT vat_input_account_id, inventory_account_id, purchases_account_id FROM im_gl_account_setup WHERE doc_code = $1`, [header.doc_code]);
    const vatAccountId = Number(imSetupVatRes.rows[0]?.vat_input_account_id) || Number(apSetup.vat_input_account_id) || null;
    // บัญชีฝั่งสินค้าต่อบรรทัดตามโหมดของบรรทัด (d.gl_mode): Perpetual = คลัง → สินค้า → หมวดสินค้า → บัญชีสินค้าคงคลัง
    // ของ im_gl_account_setup (doc_code นี้) → บัญชีค่าใช้จ่ายของเอกสาร AP → บัญชีเริ่มต้นของบริษัท;
    // Periodic = บัญชีซื้อสินค้า (คลัง → สินค้า → หมวดสินค้า → ประเภทเอกสาร IM → บัญชีเริ่มต้นของบริษัท)

    const vendorRow = await client.query(`SELECT vendor_code, vendor_name_th, tax_id FROM ap_vendor WHERE id = $1`, [header.vendor_id]);
    const vendorCode = vendorRow.rows[0]?.vendor_code || null;
    const vendorNameTh = vendorRow.rows[0]?.vendor_name_th || null;
    const vendorTaxId = vendorRow.rows[0]?.tax_id || null;

    const periodRes = await client.query(
        `SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status='OPEN' AND ap_status != 'CLOSED' LIMIT 1`,
        [header.doc_date]
    );
    if (periodRes.rows.length === 0) throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่ ${header.doc_date}`);
    const periodId = periodRes.rows[0].id;

    let apDocNo = header.linked_ap_doc_no || await generateDocNo(client, apDocId, header.doc_date, header.branch_id);
    if (!apDocNo) apDocNo = `${isCredit ? 'CN' : 'DN'}-${docNo}`;

    let createdByUserId = null;
    if (header.created_by) {
        const userRes = await client.query(`SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`, [header.created_by]);
        if (userRes.rows.length > 0) createdByUserId = userRes.rows[0].id;
    }

    // มิเรอร์ postApBillFromGrn ทุกประการ — ดู comment เดียวกันที่นั่นเรื่อง docCurrencyCode/docExchangeRate
    const docCurrencyCode = header.currency_code || await getBaseCurrencyCode(client);
    const docExchangeRate = Number(header.exchange_rate) || 1;
    const docCurrencyId = await resolveDocCurrencyId(client, header);
    const lineRows = [];
    let totalAmountLc = 0, totalVatLc = 0, totalAmountFc = 0, totalVatFc = 0, totalGrossLc = 0, totalGrossFc = 0;
    // บรรทัดตามหน่วยในเอกสาร IM — แปลงเฉพาะราคาที่กรอก (unit_cost_fc) unit_cost = ต้นทุนสต็อกจริงหน่วยหลัก ไม่แปลง
    details = await toDocUnitLines(client, details, ['unit_cost_fc']);
    for (const d of details) {
        const periodic = d.gl_mode === 'PERIODIC';
        const expenseAccountId = await resolveStockSideAccount(client, d.item_id, header.warehouse_id, d.gl_mode,
            imSetupVatRes.rows[0], apSetup.expense_account_id);
        const qty = Math.abs(Number(d.qty) || 0); // qty ติดลบสำหรับ CN (สต็อกลด) บวกสำหรับ DN — เอกสาร AP ต้องเป็นจำนวนบวกเสมอ
        // ยอดใบลดหนี้/เพิ่มหนี้ = ราคาที่ผู้ใช้กรอก (unit_cost_fc × อัตราแลกเปลี่ยน) ไม่ใช่ต้นทุนที่ตัดจากสต็อก —
        // d.unit_cost ถูก postDetailLines เขียนทับเป็นต้นทุนสต็อกจริงแล้ว (ใช้เป็นมูลค่าสินค้าคงคลังด้านล่าง)
        const stockCostLc = Number(d.unit_cost) || 0;
        const amt = apLineAmounts(d, header, qty, docExchangeRate);
        const amountLc = amt.netLc;
        const amountFc = amt.fc.net;
        // Periodic: บัญชีซื้อรับรู้ตามราคาเอกสาร (ก่อนส่วนลด) ไม่มีการตีมูลค่าสต็อกต่อธุรกรรม จึงไม่มีผลต่าง
        // ส่วนลดแยกลงบัญชีส่วนลดรับของประเภทเอกสาร AP (CN กลับรายการ = Dr, DN = Cr) เหมือนใบตั้งหนี้จากการรับสินค้า
        const stockValueLc = periodic ? amt.grossLc : round2(Math.abs(Number(d.base_qty) || 0) * stockCostLc);
        const { vatType, vatRate } = amt;
        const vatAmountLc = amt.vatLc;
        const vatAmountFc = amt.fc.vat;
        lineRows.push({ itemCode: d.item_code, itemName: d.item_name, quantity: qty, unitCode: d.unit_code || null, unitPriceFc: amt.priceFc, amountLc, amountFc, stockValueLc, expenseAccountId, vatType, vatRate, vatAmountLc, vatAmountFc,
            discountPercent: amt.discountPercent, discountFc: amt.fc.discount, grossLc: amt.grossLc, grossFc: amt.fc.gross });
        totalAmountLc += amountLc; totalVatLc += vatAmountLc;
        totalAmountFc += amountFc; totalVatFc += vatAmountFc;
        totalGrossLc += amt.grossLc; totalGrossFc += amt.fc.gross;
    }
    totalAmountLc = round2(totalAmountLc); totalVatLc = round2(totalVatLc);
    totalAmountFc = round2(totalAmountFc); totalVatFc = round2(totalVatFc);
    totalGrossLc = round2(totalGrossLc); totalGrossFc = round2(totalGrossFc);
    const grandTotalLc = round2(totalAmountLc + totalVatLc);
    const grandTotalFc = round2(totalAmountFc + totalVatFc);

    const label = isCredit ? 'ใบลดหนี้จากผู้ขาย' : 'ใบเพิ่มหนี้จากผู้ขาย';
    // เลขที่ใบลดหนี้/เพิ่มหนี้ของผู้ขาย (ref_no) + วันที่ (vendor_invoice_date ว่าง = วันที่เอกสาร) — รายงานภาษีซื้อแสดงค่านี้
    // เหมือนใบตั้งหนี้จากการรับสินค้า ไม่มีเลขที่ = ว่าง (รายงาน fallback เลขที่/วันที่เอกสาร AP)
    const vendorDocNo = (header.ref_no || '').toString().trim() || null;
    const vendorDocDate = vendorDocNo ? ymd(header.vendor_invoice_date || header.doc_date) : null;
    if (totalVatFc !== 0 && !vendorDocNo) {
        throw new Error(`กรุณาระบุเลขที่${isCredit ? 'ใบลดหนี้' : 'ใบเพิ่มหนี้'}ของผู้ขาย (เอกสารมีภาษีซื้อ)`);
    }
    const apHeaderRes = await client.query(`
        INSERT INTO ap_transaction
        (doc_id, doc_no, doc_date, period_id, vendor_id, vendor_code, vendor_name_th, ap_account_id, gl_doc_id,
         currency_code, exchange_rate, subtotal_fc, before_vat_fc, vat_amount_fc, total_amount_fc,
         subtotal_lc, before_vat_lc, vat_amount_lc, total_amount_lc,
         balance_amount_lc, ref_no, ref_doc_id, ref_doc_no, description, status, created_by, updated_by, currency_id,
         discount_amount_fc, discount_amount_lc, price_includes_vat)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$24,$12,$13,$14,$25,$15,$16,$17,$17,$18,$19,$20,$21,'Posted',$22,$22,$23,$26,$27,$28)
        RETURNING id
    `, [
        apDocId, apDocNo, header.doc_date, periodId, header.vendor_id, vendorCode, vendorNameTh, apAccountId, apSetup.gl_doc_id,
        docCurrencyCode, docExchangeRate,
        totalAmountFc, totalVatFc, grandTotalFc,
        totalAmountLc, totalVatLc, grandTotalLc,
        header.ref_no || null, header.doc_id, docNo, `${label} (${docNo})`, createdByUserId, docCurrencyId,
        totalGrossFc, totalGrossLc, round2(totalGrossFc - totalAmountFc), round2(totalGrossLc - totalAmountLc),
        header.price_includes_vat === true,
    ]);
    const apTransactionId = apHeaderRes.rows[0].id;
    await setAutoDocDims(client, 'ap_transaction', apTransactionId, header);
    await client.query(`UPDATE ap_transaction SET tax_invoice_no = $1, tax_invoice_date = $2 WHERE id = $3`,
        [vendorDocNo, vendorDocDate, apTransactionId]);

    let lineNo = 1;
    for (const l of lineRows) {
        const detailRes = await client.query(`
            INSERT INTO ap_transaction_detail
            (header_id, line_no, description, quantity, unit_price_fc, subtotal_fc, vat_type, vat_rate, vat_amount_fc, total_amount_fc,
             expense_account_id, subtotal_lc, vat_amount_lc, total_amount_lc, discount_percent, discount_amount_fc, unit_code)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
            RETURNING id
        `, [apTransactionId, lineNo++, l.itemName || l.itemCode, l.quantity, l.unitPriceFc, l.amountFc, l.vatType, l.vatRate, l.vatAmountFc, l.amountFc + l.vatAmountFc, l.expenseAccountId, l.amountLc, l.vatAmountLc, l.amountLc + l.vatAmountLc,
            l.discountPercent, l.discountFc, l.unitCode]);
        await insertImVtLine(client, {
            moduleCode: 'AP', vatType: l.vatType, vatRate: l.vatRate, docId: apDocId, headerId: apTransactionId,
            detailId: detailRes.rows[0].id, docNo: apDocNo, docDate: header.doc_date,
            baseLc: l.amountLc, vatLc: l.vatAmountLc, entityIdField: 'vendor_id', entityId: header.vendor_id,
            entityName: vendorNameTh, entityTaxId: vendorTaxId, createdByUserId,
            vatSign: isCredit ? -1 : 1, // CN ลดยอดภาษีซื้อ (ตรงข้ามใบกำกับปกติ) มิเรอร์ AP's own insertVtRecords
            baseFc: l.amountFc, vatFc: l.vatAmountFc, currencyId: docCurrencyId, exchangeRate: docExchangeRate,
            taxInvoiceNo: vendorDocNo, taxInvoiceDate: vendorDocDate,
        });
    }

    // ยอดสกุลเงินต่างประเทศ: สินค้า = ยอดตามเอกสาร, VAT, เจ้าหนี้ — ผลต่างต้นทุนเป็นบาทล้วน (มิเรอร์ postApBillFromGrn)
    const invByAccount = {};
    const invFcByAccount = {};
    let varianceLc = 0; // ราคาเอกสาร (ก่อนส่วนลด) - มูลค่าสต็อก (บวก = ราคาเอกสารสูงกว่าต้นทุนสต็อก)
    for (const l of lineRows) {
        invByAccount[l.expenseAccountId] = (invByAccount[l.expenseAccountId] || 0) + l.stockValueLc;
        invFcByAccount[l.expenseAccountId] = (invFcByAccount[l.expenseAccountId] || 0) + l.grossFc;
        varianceLc += l.grossLc - l.stockValueLc;
    }
    varianceLc = round2(varianceLc);
    const apGlDetails = [];
    for (const [accId, amt] of Object.entries(invByAccount)) {
        const amtFc = round2(invFcByAccount[accId] || 0);
        if (amt === 0 && amtFc === 0) continue;
        // CN: Dr AP / Cr คลัง — DN: Dr คลัง / Cr AP (มิเรอร์ postApBillFromGrn โดยกลับทิศทางเมื่อ isCredit)
        apGlDetails.push({
            account_id: Number(accId), description: `${label} ${apDocNo}`,
            debit_lc: isCredit ? 0 : round2(amt), credit_lc: isCredit ? round2(amt) : 0,
            debit_fc: isCredit ? 0 : amtFc, credit_fc: isCredit ? amtFc : 0,
        });
    }
    if (varianceLc !== 0) {
        // ผลต่างระหว่างราคาตามเอกสารกับต้นทุนสต็อกที่ตัด/รับจริง (เช่น คืนสินค้า FIFO ที่ตัด layer เก่าราคาต่างจากใบรับ)
        // ลงบัญชีผลต่างต้นทุนของประเภทเอกสาร IM นี้ — ทิศทางเดียวกับฝั่งสินค้าคงคลัง (CN = Cr, DN = Dr เมื่อเป็นบวก)
        const varRes = await client.query(`SELECT variance_account_id FROM im_gl_account_setup WHERE doc_code = $1`, [header.doc_code]);
        const varianceAccountId = Number(varRes.rows[0]?.variance_account_id) || null;
        if (!varianceAccountId) {
            throw new Error(`ราคาตามเอกสารต่างจากต้นทุนสต็อก ${varianceLc.toLocaleString('en-US', { minimumFractionDigits: 2 })} บาท — กรุณาตั้งค่าบัญชีผลต่างต้นทุน (variance_account_id) ใน ตั้งค่าบัญชี IM สำหรับประเภทเอกสาร ${header.doc_code}`);
        }
        const signed = isCredit ? varianceLc : -varianceLc; // บวก = Cr
        apGlDetails.push({
            account_id: varianceAccountId, description: `ผลต่างราคาเอกสาร/ต้นทุนสต็อก ${apDocNo}`,
            debit_lc: signed < 0 ? -signed : 0, credit_lc: signed > 0 ? signed : 0,
        });
    }
    const disc = imPurchaseDiscountLine(apSetup, apDocCode, totalGrossLc - totalAmountLc, totalGrossFc - totalAmountFc, `ส่วนลด ${apDocNo}`, isCredit);
    if (disc) apGlDetails.push(disc);
    if (totalVatLc !== 0) {
        if (!vatAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชี VAT ซื้อ (vat_input_account_id) ใน im_gl_account_setup หรือ ap_gl_account_setup');
        // VAT ตามทิศทางเดียวกับรายการต้นทุน (CN กลับรายการ VAT ที่เคยขอคืนไปด้วย, DN เพิ่ม VAT ใหม่)
        apGlDetails.push({
            account_id: vatAccountId, description: `VAT ซื้อ ${apDocNo}`,
            debit_lc: isCredit ? 0 : totalVatLc, credit_lc: isCredit ? totalVatLc : 0,
            debit_fc: isCredit ? 0 : totalVatFc, credit_fc: isCredit ? totalVatFc : 0,
        });
    }
    if (grandTotalLc !== 0) {
        apGlDetails.push({
            account_id: apAccountId, description: `${label} ${apDocNo}`,
            debit_lc: isCredit ? grandTotalLc : 0, credit_lc: isCredit ? 0 : grandTotalLc,
            debit_fc: isCredit ? grandTotalFc : 0, credit_fc: isCredit ? 0 : grandTotalFc,
        });
    }

    if (apGlDetails.length > 0) {
        const totalDebit = round2(apGlDetails.reduce((s, l) => s + l.debit_lc, 0));
        const totalCredit = round2(apGlDetails.reduce((s, l) => s + l.credit_lc, 0));
        const totalDebitFc = round2(apGlDetails.reduce((s, l) => s + (l.debit_fc || 0), 0));
        const totalCreditFc = round2(apGlDetails.reduce((s, l) => s + (l.credit_fc || 0), 0));
        const apGlHeaderRes = await client.query(`
            INSERT INTO gl_entry_header
            (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description,
             currency_id, exchange_rate, status, total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc,
             created_by, ref_doc_id, ref_doc_no, external_source_id, ref_doc_date, branch_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$15,'Posted',$9,$10,$16,$17,$11,$12,$13,$14,$3,$18)
            RETURNING id
        `, [
            apSetup.gl_doc_id, `GL-${apDocNo}`, header.doc_date, header.doc_date, periodId,
            header.ref_no || null, `${label} (${docNo})`,
            docCurrencyId, totalDebit, totalCredit, createdByUserId, apDocId, apDocNo, apTransactionId,
            docExchangeRate, totalDebitFc, totalCreditFc, header.branch_id || null,
        ]);
        const apGlEntryId = apGlHeaderRes.rows[0].id;
        // มิติของเอกสาร IM ลงทุกบรรทัด + ตรวจมิติที่บัญชีบังคับ (เหมือน AR/AP)
        await assertRequiredDims(client, apGlDetails, headerDims(header));
        await assertRequiredBranch(client, apGlDetails, header.branch_id);
        let glLineNo = 1;
        for (const l of apGlDetails) {
            await client.query(`
                INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
                                              dim1_id, dim2_id, dim3_id, dim4_id, dim5_id)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
            `, [apGlEntryId, glLineNo++, l.account_id, l.description, l.debit_lc, l.credit_lc, l.debit_fc || 0, l.credit_fc || 0, ...headerDims(header)]);
        }
        await client.query(`UPDATE ap_transaction SET gl_entry_id = $1 WHERE id = $2`, [apGlEntryId, apTransactionId]);
    }

    return apTransactionId;
};

// AR CN/DN from IM (sys_doc_type '35'/'40'=รับคืนสินค้า/ลดหนี้ลูกหนี้ → AR CN, '45'=เพิ่มหนี้ลูกหนี้ → AR DN) —
// มิเรอร์ postApCreditDebitNoteFromIm ข้างบน (ฟังก์ชันเดียว + flag isCredit) ใช้ vat_type/vat_rate ต่อบรรทัด
// เดียวกับ postArBillFromDln (ดู insertImVtLine) ไม่ใช่ 7% ตายตัวอีกต่อไป
// sys_doc_type จริงตรงกับ arSysDocType (sa_anan_module.dart) พอดี ไม่มีปัญหา label สลับแบบฝั่ง AP: 50=CN, 30=DN
const postArCreditDebitNoteFromIm = async (client, { header, details, docNo, isCredit }) => {
    if (!header.customer_id) throw new Error('ต้องระบุลูกค้าสำหรับเอกสารประเภทนี้');

    // ประเภทเอกสารปลายทางตามที่ตั้งไว้ในหน้าตั้งค่าบัญชี IM ของ doc_code นี้ — ต้องตั้งก่อนใช้ ไม่เลือกให้เอง
    // (AR ลดหนี้ = sys_doc_type '50', เพิ่มหนี้ = '30' — resolveTargetDoc ตรวจให้ตรงกับ DOC_TYPE_TARGET แล้ว)
    const { id: arDocId, doc_code: arDocCode } = await resolveTargetDoc(client, header.doc_code);

    const arSetupRes = await client.query(`SELECT * FROM ar_gl_account_setup WHERE doc_code = $1`, [arDocCode]);
    const arSetup = arSetupRes.rows[0] || null;
    if (!arSetup?.gl_doc_id) throw new Error(`ยังไม่ได้ตั้งค่า GL Document Type ใน ar_gl_account_setup สำหรับ${isCredit ? 'ใบลดหนี้' : 'ใบเพิ่มหนี้'}ลูกค้า`);

    // บัญชี VAT ขาย — ดูที่ im_gl_account_setup ของ doc_code เอกสาร IM นี้ก่อน แล้วค่อย fallback ไปที่
    // บัญชี VAT ของ AR เอง (มิเรอร์ postArBillFromDln ทุกประการ)
    const imSetupVatRes = await client.query(`SELECT vat_output_account_id FROM im_gl_account_setup WHERE doc_code = $1`, [header.doc_code]);
    const vatAccountId = Number(imSetupVatRes.rows[0]?.vat_output_account_id) || Number(arSetup.vat_output_account_id) || null;

    const customerRes = await client.query(`
        SELECT c.customer_code, c.customer_name_th, c.tax_id, c.ar_account_id, g.gl_account_id AS group_ar_account_id
        FROM ar_customer c LEFT JOIN ar_customer_group g ON g.id = c.customer_group_id
        WHERE c.id = $1
    `, [header.customer_id]);
    const customerRow = customerRes.rows[0];
    if (!customerRow) throw new Error('ไม่พบลูกค้าที่ระบุ');

    // บัญชีลูกหนี้ — ลำดับเดียวกับ postGlEntry ของ AR: ลูกค้า > กลุ่มลูกค้า > ประเภทเอกสาร AR (utils/arAccount.js)
    const arAccountId = await resolveArAccountId(client, { customerId: header.customer_id, docId: arDocId });
    if (!arAccountId) throw new Error('ไม่พบบัญชีลูกหนี้สำหรับการลงบัญชี กรุณาตั้งค่าที่ลูกค้า กลุ่มลูกค้า หรือการตั้งค่ารหัสบัญชีของประเภทเอกสาร');

    const periodRes = await client.query(
        `SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status='OPEN' LIMIT 1`,
        [header.doc_date]
    );
    if (periodRes.rows.length === 0) throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่ ${header.doc_date}`);
    const periodId = periodRes.rows[0].id;

    let arDocNo = header.linked_ar_doc_no || await generateDocNo(client, arDocId, header.doc_date, header.branch_id);
    if (!arDocNo) arDocNo = `${isCredit ? 'CN' : 'DN'}-${docNo}`;

    let createdByUserId = null;
    if (header.created_by) {
        const userRes = await client.query(`SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`, [header.created_by]);
        if (userRes.rows.length > 0) createdByUserId = userRes.rows[0].id;
    }

    // สกุลเงินของเอกสาร AR = สกุลเงินของเอกสาร IM (ราคาขาย unit_price อยู่ในสกุลเงินนั้น) — ยอด LC = FC × อัตรา
    // ต่อบรรทัด ภาษีขายคิดจากฐานเงินบาท (subtotal LC × อัตราภาษี) ตามที่ต้องรายงานภาษี
    const docCurrencyCode = header.currency_code || await getBaseCurrencyCode(client);
    const docExchangeRate = Number(header.exchange_rate) || 1;
    const lineRows = [];
    let totalSubtotal = 0, totalVat = 0, totalSubtotalFc = 0, totalVatFc = 0, totalGrossLc = 0, totalGrossFc = 0;
    // บรรทัดใบแจ้งหนี้/ลดหนี้/เพิ่มหนี้ตามหน่วยในเอกสาร IM (จำนวน/ราคาที่กรอก + รหัสหน่วย) — ยอดเงินเท่าเดิม
    details = await toDocUnitLines(client, details, ['unit_price', 'net_unit_price']);
    for (const d of details) {
        const revenueAccountId = await resolveRevenueAccount(client, d.item_id, arSetup.revenue_account_id);
        const qty = Math.abs(Number(d.qty) || 0); // qty ติดลบสำหรับ DN (สต็อกลด) บวกสำหรับ CN — ใบแจ้งหนี้ต้องเป็นจำนวนบวก
        const unitPrice = Number(d.unit_price) || 0;
        // ราคาขายที่กรอก (ส่วนลด/ราคารวม VAT ตามหัวเอกสาร) — subtotal = ยอดหลังส่วนลด ก่อน VAT
        const amt = imLineAmounts(d, header, unitPrice, qty, docExchangeRate);
        const { vatType, vatRate } = amt;
        const subtotalFc = amt.fc.net;
        const vatFc = amt.fc.vat;
        const subtotal = amt.netLc;
        const vatAmount = amt.vatLc;
        lineRows.push({
            itemCode: d.item_code, itemName: d.item_name, quantity: qty, unitPriceFc: unitPrice, unitCode: d.unit_code || null,
            subtotal, vatType, vatRate, vatAmount, total: round2(subtotal + vatAmount), revenueAccountId,
            subtotalFc, vatFc, totalFc: round2(subtotalFc + vatFc),
            discountPercent: Number(d.discount_percent) || 0, discountFc: amt.fc.discount, discountLc: amt.discountLc,
            grossFc: amt.fc.gross, grossLc: amt.grossLc,
            discountText: d.discount_text || null, lineDiscountAmount: Number(d.line_discount_amount) || 0, billDiscountAmount: Number(d.bill_discount_amount) || 0,
        });
        totalGrossLc += amt.grossLc; totalGrossFc += amt.fc.gross;
        totalSubtotal += subtotal;
        totalVat += vatAmount;
        totalSubtotalFc += subtotalFc;
        totalVatFc += vatFc;
    }
    totalSubtotal = round2(totalSubtotal); totalVat = round2(totalVat);
    totalGrossLc = round2(totalGrossLc); totalGrossFc = round2(totalGrossFc);
    const totalAmount = round2(totalSubtotal + totalVat);
    totalSubtotalFc = round2(totalSubtotalFc); totalVatFc = round2(totalVatFc);
    const totalAmountFc = round2(totalSubtotalFc + totalVatFc);

    const label = isCredit ? 'ใบลดหนี้ลูกค้า' : 'ใบเพิ่มหนี้ลูกค้า';
    const arHeaderRes = await client.query(`
        INSERT INTO ar_transaction
        (doc_id, doc_no, doc_date, period_id, customer_id, customer_code, customer_name_th, ar_account_id,
         currency_code, exchange_rate, subtotal_fc, before_vat_fc, vat_amount_fc, total_amount_fc,
         subtotal_lc, before_vat_lc, vat_amount_lc, total_amount_lc, balance_amount_lc,
         ref_no, ref_doc_id, ref_doc_no, description, status, created_by, updated_by, currency_id,
         discount_amount_fc, discount_amount_lc, price_includes_vat)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$18,$19,$23,$20,$21,$22,$24,$9,$10,$11,$11,$12,$13,$14,$15,'Posted',$16,$16,$17,$25,$26,$27)
        RETURNING id
    `, [
        arDocId, arDocNo, header.doc_date, periodId, header.customer_id, customerRow.customer_code, customerRow.customer_name_th,
        arAccountId,
        totalSubtotal, totalVat, totalAmount,
        header.ref_no || null, header.doc_id, docNo, `${label} (${docNo})`, createdByUserId,
        await resolveDocCurrencyId(client, header), docCurrencyCode, docExchangeRate, totalSubtotalFc, totalVatFc, totalAmountFc,
        totalGrossFc, totalGrossLc, round2(totalGrossFc - totalSubtotalFc), round2(totalGrossLc - totalSubtotal),
        header.price_includes_vat === true,
    ]);
    const arTransactionId = arHeaderRes.rows[0].id;
    await setAutoDocDims(client, 'ar_transaction', arTransactionId, header);
    await ensureArDiscountColumns(client);
    await client.query(`UPDATE ar_transaction SET bill_discount_percent=$1, cash_discount_amount=$2 WHERE id=$3`,
        [Number(header.bill_discount_percent) || 0, Number(header.cash_discount_amount) || 0, arTransactionId]);

    let lineNo = 1;
    for (const l of lineRows) {
        const detailRes = await client.query(`
            INSERT INTO ar_transaction_detail
            (header_id, line_no, description, quantity, unit_price_fc, subtotal_fc, vat_type, vat_rate, vat_amount_fc, total_amount_fc,
             revenue_account_id, subtotal_lc, vat_amount_lc, total_amount_lc, discount_percent, discount_amount_fc,
             discount_text, line_discount_amount, bill_discount_amount, unit_code)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
            RETURNING id
        `, [arTransactionId, lineNo++, l.itemName || l.itemCode, l.quantity, l.unitPriceFc, l.subtotalFc, l.vatType, l.vatRate, l.vatFc, l.totalFc, l.revenueAccountId,
            l.subtotal, l.vatAmount, l.total, l.discountPercent, l.discountFc, l.discountText, l.lineDiscountAmount, l.billDiscountAmount, l.unitCode]);
        await insertImVtLine(client, {
            moduleCode: 'AR', vatType: l.vatType, vatRate: l.vatRate, docId: arDocId, headerId: arTransactionId,
            detailId: detailRes.rows[0].id, docNo: arDocNo, docDate: header.doc_date,
            baseLc: l.subtotal, vatLc: l.vatAmount, entityIdField: 'customer_id', entityId: header.customer_id,
            baseFc: l.subtotalFc, vatFc: l.vatFc, currencyId: header.currency_id, exchangeRate: docExchangeRate,
            entityName: customerRow.customer_name_th, entityTaxId: customerRow.tax_id, createdByUserId,
            vatSign: isCredit ? -1 : 1, // CN ลดยอดภาษีขาย (ตรงข้ามใบแจ้งหนี้ปกติ) มิเรอร์ AR's own insertVtRecords
        });
    }

    // ส่วนลด: มิเรอร์ postArBillFromDln (บัญชีส่วนลดของประเภทเอกสาร AR ปลายทาง) กลับทิศทางเมื่อเป็นใบลดหนี้
    const discountAccountId = Number(arSetup.discount_account_id) || null;
    const revByAccount = {}, revFcByAccount = {};
    for (const l of lineRows) {
        const byGross = discountAccountId && l.discountLc;
        revByAccount[l.revenueAccountId] = (revByAccount[l.revenueAccountId] || 0) + (byGross ? l.grossLc : l.subtotal);
        revFcByAccount[l.revenueAccountId] = (revFcByAccount[l.revenueAccountId] || 0) + (byGross ? l.grossFc : l.subtotalFc);
    }
    const arGlDetails = [];
    for (const [accId, amt] of Object.entries(revByAccount)) {
        if (amt === 0) continue;
        // DN: Cr รายได้ (เหมือน postArBillFromDln) — CN: Dr รายได้ (กลับรายการ)
        const amtFc = round2(revFcByAccount[accId]);
        arGlDetails.push({
            account_id: Number(accId), description: `${label} ${arDocNo}`,
            debit_lc: isCredit ? round2(amt) : 0, credit_lc: isCredit ? 0 : round2(amt),
            debit_fc: isCredit ? amtFc : 0, credit_fc: isCredit ? 0 : amtFc,
        });
    }
    const discLc = discountAccountId ? round2(lineRows.reduce((t, l) => t + (l.discountLc || 0), 0)) : 0;
    if (discLc) {
        const discFc = round2(lineRows.reduce((t, l) => t + (l.discountLc ? l.discountFc : 0), 0));
        arGlDetails.push({
            account_id: discountAccountId, description: `ส่วนลด ${arDocNo}`,
            debit_lc: isCredit ? 0 : discLc, credit_lc: isCredit ? discLc : 0,
            debit_fc: isCredit ? 0 : discFc, credit_fc: isCredit ? discFc : 0,
        });
    }
    if (totalVat !== 0) {
        if (!vatAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชีภาษีขาย (vat_output_account_id) ใน im_gl_account_setup หรือ ar_gl_account_setup');
        arGlDetails.push({
            account_id: vatAccountId, description: `ภาษีขาย ${arDocNo}`,
            debit_lc: isCredit ? totalVat : 0, credit_lc: isCredit ? 0 : totalVat,
            debit_fc: isCredit ? totalVatFc : 0, credit_fc: isCredit ? 0 : totalVatFc,
        });
    }
    if (totalAmount !== 0) {
        arGlDetails.push({
            account_id: arAccountId, description: `${label} ${arDocNo}`,
            debit_lc: isCredit ? 0 : totalAmount, credit_lc: isCredit ? totalAmount : 0,
            debit_fc: isCredit ? 0 : totalAmountFc, credit_fc: isCredit ? totalAmountFc : 0,
        });
    }

    if (arGlDetails.length > 0) {
        const totalDebit = round2(arGlDetails.reduce((s, l) => s + l.debit_lc, 0));
        const totalCredit = round2(arGlDetails.reduce((s, l) => s + l.credit_lc, 0));
        const totalDebitFc = round2(arGlDetails.reduce((s, l) => s + l.debit_fc, 0));
        const totalCreditFc = round2(arGlDetails.reduce((s, l) => s + l.credit_fc, 0));
        const arGlHeaderRes = await client.query(`
            INSERT INTO gl_entry_header
            (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description,
             currency_id, exchange_rate, status, total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc,
             created_by, ref_doc_id, ref_doc_no, external_source_id, ref_doc_date, branch_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$15,'Posted',$9,$10,$16,$17,$11,$12,$13,$14,$3,$18)
            RETURNING id
        `, [
            arSetup.gl_doc_id, `GL-${arDocNo}`, header.doc_date, header.doc_date, periodId,
            header.ref_no || null, `${label} (${docNo})`,
            await resolveDocCurrencyId(client, header), totalDebit, totalCredit, createdByUserId, arDocId, arDocNo, arTransactionId,
            docExchangeRate, totalDebitFc, totalCreditFc, header.branch_id || null,
        ]);
        const arGlEntryId = arGlHeaderRes.rows[0].id;
        // มิติของเอกสาร IM ลงทุกบรรทัด + ตรวจมิติที่บัญชีบังคับ (เหมือน AR/AP)
        await assertRequiredDims(client, arGlDetails, headerDims(header));
        await assertRequiredBranch(client, arGlDetails, header.branch_id);
        let glLineNo = 1;
        for (const l of arGlDetails) {
            await client.query(`
                INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
                                              dim1_id, dim2_id, dim3_id, dim4_id, dim5_id)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
            `, [arGlEntryId, glLineNo++, l.account_id, l.description, l.debit_lc, l.credit_lc, l.debit_fc || 0, l.credit_fc || 0, ...headerDims(header)]);
        }
        await client.query(`UPDATE ar_transaction SET gl_entry_id = $1 WHERE id = $2`, [arGlEntryId, arTransactionId]);
    }

    return arTransactionId;
};

// ตรวจสอบว่าจำนวนที่จะคืน (ต่อบรรทัด, '15'/'35') ไม่เกินจำนวนคงเหลือที่คืนได้ของบรรทัดต้นฉบับ (GRN/DLN) — เอกสาร
// ต้นฉบับหนึ่งบรรทัดอาจถูกคืนหลายครั้ง (คนละใบ) คงเหลือคำนวณจากผลรวมการคืนที่ Posted แล้วเท่านั้น (Draft ไม่นับ
// เหมือนกับที่ Draft ไม่มีผลต่อ stock ที่ไหนในโมดูลนี้เลย) — เรียกจาก postDetailLines ก่อน applyStockMovement เสมอ
const validateReturnableQty = async (client, { refImTransactionDetailId, requestedQty }) => {
    const origRes = await client.query(
        `SELECT qty, item_code FROM im_transaction_detail WHERE id = $1`, [refImTransactionDetailId]
    );
    if (origRes.rows.length === 0) throw new Error('ไม่พบรายการต้นฉบับที่อ้างอิงสำหรับการคืนสินค้า');
    const originalQty = Math.abs(Number(origRes.rows[0].qty));
    const returnedRes = await client.query(`
        SELECT COALESCE(SUM(ABS(dt2.qty)), 0) AS returned
        FROM im_transaction_detail dt2 JOIN im_transaction t2 ON t2.id = dt2.header_id
        WHERE dt2.ref_im_transaction_detail_id = $1 AND t2.status = 'Posted'
    `, [refImTransactionDetailId]);
    const remaining = originalQty - Number(returnedRes.rows[0].returned);
    if (requestedQty > remaining + 0.0001) {
        throw new Error(`จำนวนที่คืนเกินกว่าคงเหลือที่คืนได้ของ ${origRes.rows[0].item_code} (คงเหลือคืนได้ ${remaining})`);
    }
};

// นับสต็อก + โพสต์ GL สำหรับทุกบรรทัดของเอกสาร — ใช้ทั้งใน createTransaction(action=Post) และ postTransaction
const applyLineModes = async (client, sysDocType, header, details) => {
    const ids = details.map(d => d.item_id);
    const modes = await resolveItemModes(client, ids, header.warehouse_id);
    const toModes = sysDocType === '70' ? await resolveItemModes(client, ids, header.to_warehouse_id) : null;
    for (const d of details) {
        d.gl_mode = modes[Number(d.item_id)];
        d.to_gl_mode = toModes ? toModes[Number(d.item_id)] : null;
        await client.query(`UPDATE im_transaction_detail SET gl_mode=$1, to_gl_mode=$2 WHERE id=$3`, [d.gl_mode, d.to_gl_mode, d.id]);
    }
};

const postDetailLines = async (client, headerId, header, docNo) => {
    // lazy require — เลี่ยง circular require ตอน module load (poTransactionController.js เองก็ require
    // imTransactionController.js สำหรับ generateDocNo ที่ module top-level) เรียกใช้แค่ตอนฟังก์ชันนี้ทำงานจริง
    // (หลัง server startup ทั้งสองไฟล์โหลดเสร็จสมบูรณ์แล้วแน่นอน) ไม่ใช่ตอน import
    const { validatePoReceivableQty, refreshPoStatus } = require('../po/poTransactionController');
    const { validateSoDeliverableQty, refreshSoStatus } = require('../so/soTransactionController');
    const { validateMoComponentIssueQty, validateMoOutputReceiptQty, refreshMoStatus } = require('../mo/moHeaderController');

    const docTypeRes = await client.query(
        `SELECT sys_doc_type FROM sa_module_document WHERE doc_code=$1 AND sys_module='31' LIMIT 1`,
        [header.doc_code]
    );
    const sysDocType = docTypeRes.rows[0]?.sys_doc_type || '';
    // ซื้อเงินสด: ต้องอนุมัติจ่ายแล้ว — ตรวจก่อนแตะสต็อก/บัญชี
    if (CP.isCashPurchase(sysDocType)) await CP.assertCashPurchaseApproved(client, headerId);

    // โพสต์ได้เฉพาะงวดที่เปิด (GL และ IM = OPEN) — ตรวจที่นี่เพราะโหมด Periodic บางประเภทเอกสารไม่ผ่าน postGlEntry
    const periodOk = await client.query(
        `SELECT 1 FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' AND im_status = 'OPEN' LIMIT 1`,
        [header.doc_date]
    );
    if (periodOk.rows.length === 0) throw new Error(`งวดบัญชี/งวด IM ของวันที่ ${ymd(header.doc_date)} ยังไม่เปิด โพสต์ไม่ได้`);
    await assertImNotClosed(client, ymd(header.doc_date)); // งวดที่ปิดงวดสต็อกแล้ว (2026-12-03)

    const detailsRes = await client.query(`SELECT * FROM im_transaction_detail WHERE header_id = $1 ORDER BY line_no`, [headerId]);
    // เอกสารย้อนวันที่: เตือนแล้วให้ยืนยัน (C2 ขั้นที่ 1) — เฉพาะผู้ใช้กดโพสต์เอง
    await require('../../utils/imBackdate').ensureBackdateColumns(client); // posted_at / backdate_confirmed_* (ครั้งเดียวต่อฐาน)
    await require('../../utils/imBackdate').assertBackdateConfirmed(client, { headerId, header, details: detailsRes.rows, sysDocType });
    await client.query(`UPDATE im_transaction SET posted_at = clock_timestamp() WHERE id = $1`, [headerId]);
    await LOT.ensureLotSchema(client);
    await LOT.assertLotsOnLines(client, headerId, sysDocType);
    await SER.ensureSerialSchema(client);
    await SER.assertSerialsOnLines(client, headerId, sysDocType);
    const nearLots = []; // ล็อตใกล้หมดอายุที่ส่งลูกค้า — ต้องยืนยันก่อน (ตรวจหลังวนครบทุกบรรทัด)
    const updatedDetails = [];
    const touchedPoIds = new Set();
    const touchedSoIds = new Set();
    const touchedMoIds = new Set();
    const moPending = new Map(); // บรรทัด MO เดียวกันหลายบรรทัด (แยกล็อต) — จำนวนที่ตรวจไปแล้วในเอกสารนี้
    let totalQty = 0, totalValue = 0;
    for (const d of detailsRes.rows) {
        const itemRes = await client.query(`SELECT * FROM im_item WHERE id = $1`, [d.item_id]);
        if (itemRes.rows.length === 0) throw new Error(`ไม่พบสินค้า item_id=${d.item_id}`);
        const item = itemRes.rows[0];
        const updatedBy = header.updated_by || header.created_by;

        // เอกสารแบบกรอกจำนวน (ทุกประเภทยกเว้นปรับยอด '80') เก็บ counted_qty = system_qty ± จำนวน ณ ตอนบันทึก
        // ถ้ายอดคงเหลือเปลี่ยนก่อนโพสต์ (มีเอกสารอื่นโพสต์ก่อน, สินค้าเดียวกันหลายบรรทัด, ถอยเป็นร่างแล้วโพสต์ใหม่)
        // ต้องคิดเป้าหมายจากยอดปัจจุบัน ไม่งั้นจำนวนที่รับ/จ่ายจริงจะไม่ตรงกับที่กรอก
        let countedQty = d.counted_qty;
        if (sysDocType !== '80' && item.costing_method !== 'SPECIFIC' && !d.is_non_stock) {
            const cur = (await client.query(
                `SELECT qty_on_hand FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY}`,
                [item.id, header.warehouse_id, d.location_id || null, d.lot_no || null]
            )).rows[0];
            const curQty = cur ? Number(cur.qty_on_hand) : 0;
            const sysQty = Number(d.system_qty) || 0;
            if (Math.abs(curQty - sysQty) > 0.00005) {
                countedQty = curQty + (Number(d.counted_qty) - sysQty);
                await client.query(`UPDATE im_transaction_detail SET system_qty=$1, counted_qty=$2 WHERE id=$3`, [curQty, countedQty, d.id]);
            }
        }

        if (sysDocType === '70') {
            // TRF — เก็บฝั่งต้นทางลงคอลัมน์เดิม (qty ติดลบ=ออกจากต้นทาง) + ฝั่งปลายทางลงคอลัมน์ to_balance_* ใหม่
            const { srcResult, dstResult } = await applyTransferMovement(client, {
                item, warehouseId: header.warehouse_id, locationId: d.location_id,
                toWarehouseId: header.to_warehouse_id, toLocationId: d.to_location_id,
                lotNo: d.lot_no, serialNo: d.serial_no, countedQty,
                docDate: header.doc_date, docCode: header.doc_code, headerId, docNo, detailId: d.id, updatedBy,
            });
            await SER.applySerialMovement(client, { headerId, sysDocType, item, d, warehouseId: header.warehouse_id,
                direction: Math.sign(Number(srcResult.varianceQty) || 0), transfer: { toWarehouseId: header.to_warehouse_id, toLocationId: d.to_location_id } });
            const valueLc = srcResult.varianceQty * srcResult.actualUnitCost;
            await client.query(`
                UPDATE im_transaction_detail
                SET qty=$1, unit_cost=$2, balance_qty_before=$3, balance_avg_cost_before=$4,
                    to_balance_qty_before=$5, to_balance_avg_cost_before=$6, total_value_lc=$7
                WHERE id=$8
            `, [srcResult.varianceQty, srcResult.actualUnitCost, srcResult.balanceQtyBefore, srcResult.balanceAvgCostBefore,
                dstResult.balanceQtyBefore, dstResult.balanceAvgCostBefore, valueLc, d.id]);
            totalQty += srcResult.varianceQty;
            totalValue += valueLc;
            updatedDetails.push({ ...d, qty: srcResult.varianceQty, unit_cost: srcResult.actualUnitCost, total_value_lc: valueLc });
            continue;
        }

        // ล็อตที่จ่ายออก: ส่งลูกค้า/เบิกเข้าผลิต ใช้ล็อตหมดอายุ/กักกันไม่ได้ ใกล้หมดอายุต้องยืนยัน
        const lotOut = item.is_lot_tracked && !d.is_non_stock && d.lot_no && Number(countedQty) < Number(d.system_qty) - 0.00005;
        if (lotOut) {
            const near = await LOT.checkLotIssue(client, { sysDocType, item, lotNo: d.lot_no, docDate: header.doc_date });
            if (near) nearLots.push(near);
        }
        // รับคืนจากลูกค้า ('35'): ต้นทุนรับคืน = ต้นทุนที่ตัดออกตอนส่งสินค้า (บรรทัดต้นฉบับที่ Posted แล้ว) ไม่ใช้ค่าที่ส่งมา
        // กันผู้เรียก API เปลี่ยนมูลค่าสต็อก (M4 2026-12-28) — ของแถมยังคงต้นทุน 0 ตามเดิม
        let enteredUnitCost = d.unit_cost;
        if (sysDocType === '35' && d.ref_im_transaction_detail_id && !d.is_free) {
            const src = (await client.query(`
                SELECT rd.unit_cost FROM im_transaction_detail rd JOIN im_transaction rt ON rt.id = rd.header_id
                WHERE rd.id = $1 AND rt.status = 'Posted'`, [d.ref_im_transaction_detail_id])).rows[0];
            if (src && src.unit_cost != null) {
                enteredUnitCost = Math.abs(Number(src.unit_cost));
                if (Number(d.unit_cost) !== enteredUnitCost) {
                    await client.query(`UPDATE im_transaction_detail SET unit_cost = $1 WHERE id = $2`, [enteredUnitCost, d.id]);
                    d.unit_cost = enteredUnitCost;
                }
            }
        }
        // บรรทัดไม่นับสต็อก: จำนวน = ที่กรอก (counted_qty, system_qty = 0) ไม่ตัดสต็อก ต้นทุน 0
        const { actualUnitCost, balanceQtyBefore, balanceAvgCostBefore, varianceQty } = d.is_non_stock
            ? { actualUnitCost: 0, balanceQtyBefore: null, balanceAvgCostBefore: null, varianceQty: Number(d.counted_qty) || 0 }
            : await applyStockMovement(client, {
                item, warehouseId: header.warehouse_id, locationId: d.location_id, lotNo: d.lot_no, serialNo: d.serial_no,
                countedQty, enteredUnitCost, docDate: header.doc_date, docCode: header.doc_code,
                headerId, docNo, detailId: d.id, updatedBy, isFree: d.is_free,
                outbound: sysDocType !== '80' && Number(d.counted_qty) < Number(d.system_qty) - 0.00005,
                consignReceiptId: sysDocType === '16' ? header.ref_im_transaction_id : null,
            });
        // ซีเรียล: รับเข้า/จ่ายออกตามทิศทางที่ขยับจริง (ทะเบียนซีเรียล — lot/serial ขั้นที่ 3)
        await SER.applySerialMovement(client, { headerId, sysDocType, item, d, warehouseId: header.warehouse_id, direction: Math.sign(Number(varianceQty) || 0) });
        // รับเข้าล็อต: ลงทะเบียนล็อตใหม่ / เติมวันผลิต-วันหมดอายุ (สินค้าควบคุมวันหมดอายุต้องมีวันหมดอายุ)
        if (item.is_lot_tracked && !d.is_non_stock && d.lot_no && Number(varianceQty) > 0) {
            await LOT.registerLotReceipt(client, { item, lotNo: d.lot_no, mfgDate: d.lot_mfg_date, expiryDate: d.lot_expiry_date,
                docNo, userName: updatedBy, requireExpiry: sysDocType !== '80' });
        }
        // '15'/'35' (คืนสินค้าผู้ขาย/รับคืนจากลูกค้า) ที่อ้างอิงบรรทัดต้นฉบับ — ตรวจคงเหลือที่คืนได้ *หลัง* ทราบ
        // จำนวนจริงที่เคลื่อนไหว (varianceQty) เพื่อเลี่ยงคำนวณ balance-before ซ้ำ ยัง throw ก่อน COMMIT ได้ทันเวลา
        // เพราะทั้งหมดอยู่ใน client transaction เดียวกัน (rollback ทั้งหมดถ้า error)
        if (['15', '35'].includes(sysDocType) && d.ref_im_transaction_detail_id) {
            await validateReturnableQty(client, {
                refImTransactionDetailId: d.ref_im_transaction_detail_id, requestedQty: Math.abs(varianceQty),
            });
        }
        // GRN ('10'/'11'/'12') ที่อ้างอิงบรรทัด PO — ตรวจคงเหลือที่รับได้ *หลัง* ทราบจำนวนจริงที่เคลื่อนไหว
        // (varianceQty) เหมือนกลไกตรวจ return ข้างบนทุกประการ อยู่ใน client transaction เดียวกันจึง rollback ได้ทัน
        if (['10', '11', '12'].includes(sysDocType) && d.ref_po_detail_id) {
            const { poTransactionId } = await validatePoReceivableQty(client, {
                refPoDetailId: d.ref_po_detail_id, requestedQty: Math.abs(varianceQty), uomId: d.uom_id, uomQty: d.uom_qty, vendorId: header.vendor_id,
                currencyCode: header.currency_code || await getBaseCurrencyCode(client),
            });
            touchedPoIds.add(poTransactionId);
        }
        // DLN ('30'/'31'/'32') ที่อ้างอิงบรรทัด SO — มิเรอร์ GRN/PO block ข้างบนทุกประการ ฝั่งขาย
        if (['30', '31', '32', '33'].includes(sysDocType) && d.ref_so_detail_id) {
            const { soTransactionId } = await validateSoDeliverableQty(client, {
                refSoDetailId: d.ref_so_detail_id, requestedQty: Math.abs(varianceQty), uomId: d.uom_id, uomQty: d.uom_qty, customerId: header.customer_id,
                currencyCode: header.currency_code || await getBaseCurrencyCode(client),
            });
            touchedSoIds.add(soTransactionId);
        }
        // '90' (เบิกวัตถุดิบเข้าผลิต) ที่อ้างอิงบรรทัดส่วนประกอบ MO — มิเรอร์ GRN/PO block ข้างบนทุกประการ
        if (sysDocType === '90' && d.ref_mo_component_detail_id) {
            const k = `c${d.ref_mo_component_detail_id}`;
            const { moHeaderId, lineQty } = await validateMoComponentIssueQty(client, {
                refMoComponentDetailId: d.ref_mo_component_detail_id, requestedQty: Math.abs(varianceQty), uomId: d.uom_id, uomQty: d.uom_qty,
                overReason: d.mo_over_reason, pendingQty: moPending.get(k) || 0,
            });
            moPending.set(k, (moPending.get(k) || 0) + lineQty);
            touchedMoIds.add(moHeaderId);
        }
        // '95' (รับสินค้าเข้าคลังจากการผลิต) ที่อ้างอิงบรรทัดผลผลิต MO — มิเรอร์ DLN/SO block ข้างบนทุกประการ
        if (sysDocType === '95' && d.ref_mo_output_detail_id) {
            const k = `o${d.ref_mo_output_detail_id}`;
            const { moHeaderId, lineQty } = await validateMoOutputReceiptQty(client, {
                refMoOutputDetailId: d.ref_mo_output_detail_id, requestedQty: Math.abs(varianceQty), uomId: d.uom_id, uomQty: d.uom_qty,
                overReason: d.mo_over_reason, pendingQty: moPending.get(k) || 0,
            });
            moPending.set(k, (moPending.get(k) || 0) + lineQty);
            touchedMoIds.add(moHeaderId);
        }
        const valueLc = varianceQty * actualUnitCost;
        await client.query(`
            UPDATE im_transaction_detail
            SET qty=$1, unit_cost=$2, balance_qty_before=$3, balance_avg_cost_before=$4, total_value_lc=$5
            WHERE id=$6
        `, [varianceQty, actualUnitCost, balanceQtyBefore, balanceAvgCostBefore, valueLc, d.id]);
        totalQty += varianceQty;
        totalValue += valueLc;
        // entered_unit_cost = ราคาที่ผู้ใช้กรอก (LC) ก่อนถูกเขียนทับด้วยต้นทุนสต็อกจริง — '11' ใช้ตั้งหนี้ AP
        updatedDetails.push({ ...d, qty: varianceQty, unit_cost: actualUnitCost, entered_unit_cost: d.unit_cost, total_value_lc: valueLc });
    }
    await LOT.assertNearExpiryConfirmed(client, { headerId, nearLots, lotCtx: header.lot_ctx });
    // โหมดบัญชีสินค้าของแต่ละบรรทัด (สินค้า → หมวดสินค้า → คลัง → ค่าเริ่มต้น) — บันทึกไว้ที่บรรทัดเพื่อให้ Post AP/GL
    // ภายหลัง ('12') ปิดงวด และการตรวจย้อนหลังใช้โหมดเดียวกับตอนนี้ แม้ภายหลังจะเปลี่ยนโหมดที่ master
    await applyLineModes(client, sysDocType, header, updatedDetails);
    // ใบรับฝากขาย: ชั้นต้นทุนที่สร้างจำใบรับนี้ไว้ (ส่งต่อให้ชั้นปลายทางเมื่อโอนคลัง)
    if (sysDocType === '13') {
        await client.query(`UPDATE im_stock_layer SET consign_receipt_id = $1 WHERE source_doc_id = $1 AND voided_date IS NULL`, [headerId]);
    }

    // '12' (รับสินค้า รอตั้งหนี้): Post IM อย่างเดียว — อัปเดต subledger ตามปกติ แต่ไม่แตะ GL/AP เลย จนกว่าจะ Post
    // AP/GL แยกต่างหากทีหลัง (postApBillingForGrn) เมื่อได้ใบกำกับจริงจากผู้ขาย — สถานะจึงเป็น 'Received' ไม่ใช่ 'Posted'
    if (sysDocType === '12') {
        await client.query(`
            UPDATE im_transaction SET status='Received', total_qty=$1, total_value_lc=$2, updated_at=NOW() WHERE id=$3
        `, [totalQty, totalValue, headerId]);
        // อัปเดตสถานะ PO ที่ GRN นี้อ้างอิงถึง (ถ้ามี) — ต้องทำ *หลัง* UPDATE สถานะ GRN เป็น Received ข้างบนเสมอ
        // เพราะ refreshPoStatus นับจำนวนที่รับแล้วจาก im_transaction.status IN ('Posted','Received') เท่านั้น — ถ้า
        // เรียกก่อนหน้านี้ GRN เองยังเป็น Draft อยู่ในทรานแซกชันเดียวกัน จะนับไม่เจอตัวเอง (bug ที่เจอตอนทดสอบจริง)
        for (const poId of touchedPoIds) {
            await refreshPoStatus(client, poId);
        }
        return null;
    }

    // โหมดต่อบรรทัด (d.gl_mode): บรรทัด Periodic ของ ขาย/คืน/เบิก/ปรับยอด ไม่ Post GL (subledger ยังอัปเดตเหมือนเดิม)
    // ต้นทุนคำนวณตอนปิดงวดใน imPeriodClosingController.js — ส่วน '10'/'13'/'90'/'95' และเอกสาร AP อัตโนมัติ Post
    // ทุกบรรทัด โดยบรรทัด Periodic ใช้บัญชีซื้อแทนบัญชีสต็อก (ดู lineNeedsImGl / resolveStockSideAccount) — '11'
    // (GRN Billing) ไม่ Post ผ่านทางนี้เลยไม่ว่าโหมดใด เพราะ ap_transaction ที่สร้างอัตโนมัติมี entry ของตัวเองแล้ว
    // '15'/'20'/'25' (AP CN/DN) และ '40'/'45' (AR CN/DN อิสระ) ต้องมีราคา ไม่งั้นได้ใบลดหนี้/เพิ่มหนี้ยอด 0 ทั้งที่สต็อก
    // เคลื่อนไหวจริง (ของแถมยกเว้น) — '35' ไม่บังคับ เพราะราคามาจากใบส่งสินค้าต้นฉบับ ('30' ไม่มีราคา)
    if (['15', '20', '25', '40', '45'].includes(sysDocType)) {
        const isAp = ['15', '20', '25'].includes(sysDocType);
        for (const d of updatedDetails) {
            if (d.is_free) continue;
            const price = Number(isAp ? (d.unit_cost_fc ?? d.entered_unit_cost) : d.unit_price) || 0;
            if (price <= 0) {
                const codeRes = await client.query(`SELECT item_code FROM im_item WHERE id = $1`, [d.item_id]);
                throw new Error(`${codeRes.rows[0]?.item_code || d.item_id}: กรุณาระบุ${isAp ? 'ราคาต่อหน่วย' : 'ราคาขายต่อหน่วย'}สำหรับ${isAp ? 'ใบลดหนี้/เพิ่มหนี้ AP' : 'ใบลดหนี้/เพิ่มหนี้ AR'}`);
            }
        }
    }
    let glEntryId = null;
    let linkedApTransactionId = null;
    let linkedArTransactionId = null;
    let linkedArReceiptId = null;
    let linkedApPaymentId = null;
    if (CP.isCashPurchase(sysDocType)) {
        // ซื้อเงินสด (อนุมัติจ่ายแล้ว — ตรวจต้นฟังก์ชัน) ใบตั้งหนี้เหมือน '11' (เลขที่ใบกำกับ: เต็มรูปต้องมี, อย่างย่อ/ไม่มี ใช้เลขที่
        // เอกสาร) + ใบจ่ายชำระ AP ตัดใบตั้งหนี้นั้นทันที
        const cpHeader = { ...header, ...(await loadCashSaleHeader(client, headerId)) };
        const billDetails = updatedDetails.map((d) => ({
            ...d,
            unit_cost: d.entered_unit_cost != null ? Number(d.entered_unit_cost) : d.unit_cost,
            stock_unit_cost: d.unit_cost,
        }));
        linkedApTransactionId = await postApBillFromGrn(client, {
            header: cpHeader, details: billDetails, docNo, vendorInvoiceNo: header.ref_no || docNo, advances: await loadImAdvances(client, headerId),
        });
        await CP.saveApBillTo(client, linkedApTransactionId, cpHeader);
        linkedApPaymentId = await CP.postApPaymentForCashPurchase(client, { headerId, header: cpHeader, billId: linkedApTransactionId, docNo });
    } else if (sysDocType === '11') {
        // ตั้งหนี้ตามราคาที่กรอก ไม่ใช่ต้นทุนสต็อก (สินค้า STANDARD ตีมูลค่าสต็อกที่ต้นทุนมาตรฐาน) — ส่วนต่างระหว่าง
        // ราคาซื้อกับมูลค่าสต็อกลงบัญชีผลต่างต้นทุนใน postApBillFromGrn (กลไกเดียวกับ '12' ตอน Post AP/GL)
        const billDetails = updatedDetails.map((d) => ({
            ...d,
            unit_cost: d.entered_unit_cost != null ? Number(d.entered_unit_cost) : d.unit_cost,
            stock_unit_cost: d.unit_cost,
        }));
        linkedApTransactionId = await postApBillFromGrn(client, {
            header, details: billDetails, docNo, vendorInvoiceNo: header.ref_no, advances: await loadImAdvances(client, headerId),
        });
    } else if (['15', '20'].includes(sysDocType)) {
        // คืนสินค้าผู้ขาย ('15') / ลดหนี้เจ้าหนี้ ('20') — ทั้งคู่โพสต์ AP CN เดียวกัน ('15' มีการอ้างอิงเอกสารต้นฉบับ
        // เพิ่มเติมเท่านั้น ไม่ต่างกันที่การโพสต์บัญชี — Dr AP/Cr คลัง เป็น entry เดียวจบ ไม่ผ่าน postGlEntry ของ IM
        // เอง เลย (มิเรอร์ '11') ไม่ระงับใน Periodic เพราะเป็นภาระผูกพันจริงกับเจ้าหนี้ ไม่ใช่การตีมูลค่าสต็อก
        linkedApTransactionId = await postApCreditDebitNoteFromIm(client, {
            header, details: updatedDetails, docNo, isCredit: true,
        });
    } else if (sysDocType === '25') {
        // เพิ่มหนี้เจ้าหนี้ (DNS) — โพสต์ AP DN, Dr คลัง/Cr AP (เหมือน '11' ทุกประการในรูปร่าง ต่างกันแค่เหตุผลทางธุรกิจ)
        linkedApTransactionId = await postApCreditDebitNoteFromIm(client, {
            header, details: updatedDetails, docNo, isCredit: false,
        });
    } else if (['35', '40'].includes(sysDocType)) {
        // รับคืนสินค้าจากลูกค้า ('35') / ลดหนี้ลูกหนี้ ('40') — มิเรอร์ '31': กลับรายการต้นทุนขาย (Dr คลัง/Cr COGS ผ่าน
        // postGlEntry ของ IM เอง ระงับใน Periodic เหมือน '30'/'31'/ISS) + โพสต์ AR CN แยกต่างหาก (Dr รายได้+ภาษี/Cr AR
        // ต้อง Post เสมอไม่ว่าโหมดใด เพราะเป็นภาระผูกพันจริงกับลูกค้า) — 2 entry แยกกันเหมือน '31' ('15'/'20' ฝั่ง AP
        // ไม่ต้องแยกเพราะ Dr/Cr คลัง-เจ้าหนี้เป็น entry เดียวจบได้ในตัว ไม่มีการรับรู้ต้นทุนขายแยกแบบฝั่งขาย)
        if (needsImGl(sysDocType, updatedDetails)) {
            glEntryId = await postGlEntry(client, headerId, header, updatedDetails, docNo, sysDocType);
        }
        linkedArTransactionId = await postArCreditDebitNoteFromIm(client, {
            header, details: updatedDetails, docNo, isCredit: true,
        });
    } else if (sysDocType === '45') {
        // เพิ่มหนี้ลูกหนี้ (DNC) — มิเรอร์ '31' ทุกประการในรูปร่าง (Dr COGS/Cr คลัง + Dr AR/Cr รายได้+ภาษี)
        if (needsImGl(sysDocType, updatedDetails)) {
            glEntryId = await postGlEntry(client, headerId, header, updatedDetails, docNo, sysDocType);
        }
        linkedArTransactionId = await postArCreditDebitNoteFromIm(client, {
            header, details: updatedDetails, docNo, isCredit: false,
        });
        await applyImArDueDate(client, headerId, linkedArTransactionId);
    } else if (sysDocType === '31' || sysDocType === CASH_SALE_TYPE) {
        // DLN Billing — ต้นทุนขาย (Dr COGS/Cr คลัง) ถูกระงับใน Periodic เหมือน '30'/ISS ทุกประการ (คำนวณรวมตอนปิดงวด
        // แทน) แต่ใบแจ้งหนี้ลูกหนี้ (Dr AR/Cr รายได้+ภาษี) ต้อง Post เสมอไม่ว่าโหมดใด เพราะเป็นภาระผูกพันจริงกับลูกค้า
        // ไม่ใช่การตีมูลค่าสต็อก — มิเรอร์ '11' ที่ ap_transaction ก็ Post เสมอไม่สนโหมดเช่นกัน
        // ขายเงินสด ('33') ลงต้นทุนขายทางเดียวกันทุกประการ + ใบเสร็จรับชำระ AR อัตโนมัติที่ตัดใบแจ้งหนี้นั้น
        if (needsImGl(sysDocType, updatedDetails)) {
            glEntryId = await postGlEntry(client, headerId, header, updatedDetails, docNo, sysDocType);
        }
        const advances = await loadImAdvances(client, headerId);
        if (sysDocType === '31') {
            linkedArTransactionId = await postArBillFromDln(client, { header, details: updatedDetails, docNo, advances });
            await applyImArDueDate(client, headerId, linkedArTransactionId);
        } else {
            const csHeader = { ...header, ...(await loadCashSaleHeader(client, headerId)) };
            linkedArTransactionId = await postArBillFromDln(client, { header: csHeader, details: updatedDetails, docNo, advances });
            linkedArReceiptId = await postArReceiptForCashSale(client, { headerId, header: csHeader, invoiceId: linkedArTransactionId, docNo });
        }
    } else if (sysDocType === '32') {
        // DLN รอตั้งหนี้ — Stage 1 (Post IM): ต้นทุนขาย Post ทันที (มิเรอร์ '30', ระงับเฉพาะใน Periodic) เพราะต้นทุน
        // คำนวณจาก stock ledger เอง ไม่ขึ้นกับราคาขาย/ใบแจ้งหนี้ที่ยังไม่ออกเลย — ต่างจาก GRN '12' ที่ราคาซื้อจากผู้ขาย
        // ยังไม่ทราบแน่ชัดจนกว่าใบกำกับจะมาถึง จึงต้องพักทั้งหมด ส่วนใบแจ้งหนี้ลูกหนี้รอ Stage 2 (postBillingForDln)
        if (needsImGl(sysDocType, updatedDetails)) {
            glEntryId = await postGlEntry(client, headerId, header, updatedDetails, docNo, sysDocType);
        }
        await client.query(`
            UPDATE im_transaction SET status='Delivered', gl_entry_id=$1, total_qty=$2, total_value_lc=$3, updated_at=NOW() WHERE id=$4
        `, [glEntryId, totalQty, totalValue, headerId]);
        // อัปเดตสถานะ SO ที่ DLN นี้อ้างอิงถึง (ถ้ามี) — ต้องทำ *หลัง* UPDATE สถานะ DLN เป็น Delivered ข้างบนเสมอ
        // (เหตุผลเดียวกับ GRN '12'/refreshPoStatus — refreshSoStatus นับจำนวนที่ส่งแล้วจาก im_transaction.status
        // IN ('Posted','Delivered') เท่านั้น ถ้าเรียกก่อนหน้านี้ DLN เองยังเป็น Draft จะนับไม่เจอตัวเอง)
        for (const soId of touchedSoIds) {
            await refreshSoStatus(client, soId);
        }
        return glEntryId;
    } else if (needsImGl(sysDocType, updatedDetails)) {
        // บรรทัด Periodic ของ ขาย/เบิก/ปรับยอด/โอนภายในโหมดเดียวกัน ไม่ลงบัญชี (ปิดงวดคิดต้นทุนแทน) — ดู lineNeedsImGl
        // '90'/'95' (เบิกวัตถุดิบเข้าผลิต/รับสินค้าเข้าคลังจากการผลิต) Post ที่นี่เสมอไม่ว่าโหมดใด มิเรอร์ '10'/'13'
        // ทุกประการ — งานระหว่างผลิต (WIP) เป็นบัญชีคุมยอดที่ต้องขยับทันทีตามธุรกรรมจริง ไม่ใช่การตีมูลค่าสต็อกที่รอ
        // คำนวณรวมตอนปิดงวดแบบ Periodic ได้ (ถ้าระงับไว้ ยอด wip_balance_lc ของใบสั่งผลิตจะไม่ sync กับ GL จริง)
        glEntryId = await postGlEntry(client, headerId, header, updatedDetails, docNo, sysDocType);
    }
    await client.query(`
        UPDATE im_transaction SET status='Posted', gl_entry_id=$1, linked_ap_transaction_id=$2, linked_ar_transaction_id=$3,
            total_qty=$4, total_value_lc=$5, updated_at=NOW() WHERE id=$6
    `, [glEntryId, linkedApTransactionId, linkedArTransactionId, totalQty, totalValue, headerId]);
    if (linkedArReceiptId) {
        await client.query(`UPDATE im_transaction SET linked_ar_receipt_id=$1 WHERE id=$2`, [linkedArReceiptId, headerId]);
    }
    if (linkedApPaymentId) {
        await client.query(`UPDATE im_transaction SET linked_ap_payment_id=$1 WHERE id=$2`, [linkedApPaymentId, headerId]);
    }
    if (linkedArTransactionId) {
        await copyImSalespersonsToAr(client, headerId, linkedArTransactionId);
        await copyImReturnReasonToAr(client, headerId, linkedArTransactionId);
    }
    // ส่งคืน/ลดหนี้ผู้ขาย ('15'/'20') → ใบลดหนี้ AP ได้เหตุผลเดียวกัน (utils/poReturnReason.js)
    if (linkedApTransactionId) await copyImReturnReasonToAp(client, headerId, linkedApTransactionId);
    // ต้องทำ *หลัง* UPDATE สถานะ GRN เป็น Posted ข้างบนเสมอ (ดูเหตุผลเดียวกับ branch '12' ข้างบน)
    for (const poId of touchedPoIds) {
        await refreshPoStatus(client, poId);
    }
    for (const soId of touchedSoIds) {
        await refreshSoStatus(client, soId);
    }
    for (const moId of touchedMoIds) {
        await refreshMoStatus(client, moId);
    }
    return glEntryId;
};

// ===== ขายเงินสด ('33') =====
// ต้นทุนขายเหมือน '31' ทุกประการ + ใบแจ้งหนี้ AR (postArBillFromDln) + ใบเสร็จรับชำระ AR ที่ตัดใบแจ้งหนี้นั้นเต็มยอดคงค้าง
// (หลังหักมัดจำ) ในการ Post ครั้งเดียว — วิธีรับชำระ/ภาษีถูกหัก ณ ที่จ่าย เก็บที่เอกสาร IM จนถึงตอน Post
// ผู้ซื้อ (bill_to_*) ทับข้อมูลลูกค้าเงินสดในใบแจ้งหนี้ ใบเสร็จ และรายงานภาษีขาย; เงินที่รับมา/เงินทอน เก็บไว้พิมพ์
const CASH_SALE_TYPE = '33';
const CP = require('./imCashPurchase'); // ซื้อเงินสด ('14')
const { saveImReturnReason, copyImReturnReasonToAr } = require('../../utils/returnReason');
const { saveImPoReturnReason, copyImReturnReasonToAp } = require('../../utils/poReturnReason');
const { saveImInspection } = require('../../utils/poInspection');
const BILL_TO_COLS = `ADD COLUMN IF NOT EXISTS bill_to_name VARCHAR(200), ADD COLUMN IF NOT EXISTS bill_to_address TEXT,
        ADD COLUMN IF NOT EXISTS bill_to_tax_id VARCHAR(20), ADD COLUMN IF NOT EXISTS bill_to_branch VARCHAR(10)`;
const ensureCashSaleSchema = async (db) => {
    await db.query(`ALTER TABLE im_transaction ${BILL_TO_COLS},
        ADD COLUMN IF NOT EXISTS cash_received NUMERIC(18,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS change_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS linked_ar_receipt_id INTEGER,
        ADD COLUMN IF NOT EXISTS linked_ar_receipt_doc_no VARCHAR(50)`);
    await db.query(`ALTER TABLE ar_transaction ${BILL_TO_COLS}`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_transaction_payment (
            id                  SERIAL PRIMARY KEY,
            header_id           INTEGER NOT NULL REFERENCES im_transaction(id) ON DELETE CASCADE,
            line_no             INTEGER NOT NULL DEFAULT 1,
            payment_method_id   INTEGER REFERENCES cm_payment_method(id),
            payment_method_code VARCHAR(50),
            payment_method_name VARCHAR(200),
            payment_method_type VARCHAR(30) NOT NULL DEFAULT 'CASH',
            cm_bank_account_id  INTEGER REFERENCES cm_bank_account(id),
            gl_account_id       INTEGER REFERENCES gl_account(id),
            amount_fc           NUMERIC(18,4) NOT NULL DEFAULT 0,
            ref_no              VARCHAR(100),
            remark              TEXT,
            drawer_bank_name    VARCHAR(100),
            drawer_bank_branch  VARCHAR(100),
            drawer_account_no   VARCHAR(50),
            card_type           VARCHAR(20),
            card_last4          CHAR(4),
            approval_code       VARCHAR(20),
            terminal_id         VARCHAR(20),
            batch_no            VARCHAR(20)
        )`);
    // ยอดเป็นสกุลเงินบาทเหมือน ar_transaction_wht
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_transaction_wht (
            id             SERIAL PRIMARY KEY,
            header_id      INTEGER NOT NULL REFERENCES im_transaction(id) ON DELETE CASCADE,
            line_no        INTEGER NOT NULL DEFAULT 1,
            wht_type_id    INTEGER REFERENCES cd_wht_type(id) ON DELETE SET NULL,
            wht_code       VARCHAR(20),
            wht_name       VARCHAR(200),
            income_type    VARCHAR(20),
            wht_rate       NUMERIC(5,2),
            base_amount_lc NUMERIC(18,4) NOT NULL DEFAULT 0,
            wht_amount_lc  NUMERIC(18,4) NOT NULL DEFAULT 0,
            certificate_no VARCHAR(50),
            description    TEXT
        )`);
    await CP.ensureCashPurchaseSchema(db); // ซื้อเงินสด ('14') ใช้ตารางวิธีจ่าย/หัก ณ ที่จ่ายชุดเดียวกัน
};
const cleanBillTo = (h) => {
    const t = (v) => (v == null ? '' : String(v)).trim() || null;
    return { bill_to_name: t(h.bill_to_name), bill_to_address: t(h.bill_to_address), bill_to_tax_id: t(h.bill_to_tax_id), bill_to_branch: t(h.bill_to_branch) };
};
const saveArBillTo = (client, arId, b) => client.query(
    `UPDATE ar_transaction SET bill_to_name=$1, bill_to_address=$2, bill_to_tax_id=$3, bill_to_branch=$4 WHERE id=$5`,
    [b.bill_to_name, b.bill_to_address, b.bill_to_tax_id, b.bill_to_branch, arId]);
// ไม่ระบุลูกค้า = ลูกค้าเงินสดที่ตั้งไว้ที่ประเภทเอกสาร (หน้าตั้งค่าบัญชี IM)
// ราคาขาย/หน่วยของเอกสารขาย ('31'/'32'/'33'/'45') ที่หาได้จากตารางราคา หรือดึงมาจากใบสั่งขาย ต้องใช้ราคานั้น — แก้ได้เฉพาะ
// ผู้ใช้ระดับ administrator/developer (user decision 2026-11-12) ไม่พบราคาจึงกรอกเองได้ หน้าจอล็อกช่องราคาไว้แล้ว
// ตรวจซ้ำตอนบันทึกกันการส่งราคาอื่นผ่าน API ราคาตารางราคาใช้จำนวน/หน่วย/ลูกค้า/วันที่/สกุลเงินของบรรทัด (เหมือนหน้าจอ)
const PRICE_LOCK_TYPES = ['31', '32', '33', '45'];
const isPriceAdmin = async (client, userName) => {
    if (!userName) return false;
    const r = await client.query(`SELECT user_type FROM sa_user WHERE user_name = $1 LIMIT 1`, [userName]);
    return ['administrator', 'developer'].includes(String(r.rows[0]?.user_type || '').toLowerCase());
};
// ราคาที่บรรทัดต้องใช้ (สกุลเงินเอกสาร) — ใบสั่งขาย: ราคาของบรรทัด SO แปลงตามราคารวม/ไม่รวม VAT ของเอกสารนี้ (เหมือน
// หน้าจอตอนดึงรายการ) / อื่นๆ: ตารางราคา แปลงตามราคารวม/ไม่รวม VAT ของตารางกับเอกสาร ด้วยอัตรา VAT ของบรรทัด
// คืน null = ไม่มีราคากำหนด (กรอกเองได้)
const expectedSalesPrice = async (client, d, { customerId, docDate, currencyCode, priceIncludesVat }) => {
    if (d.ref_so_detail_id) {
        const so = (await client.query(`
            SELECT sod.unit_price_fc, sod.vat_type, sod.conversion_factor, soh.price_includes_vat FROM so_transaction_detail sod
              JOIN so_transaction soh ON soh.id = sod.header_id WHERE sod.id = $1`, [d.ref_so_detail_id])).rows[0];
        if (!so) return null;
        // ราคาใบสั่งขายเป็นราคาต่อหน่วยของบรรทัด SO — ราคาต่อหน่วยในเอกสารนี้ = ราคา SO ÷ อัตรา SO × อัตราของบรรทัดนี้
        // (หน่วยเดียวกัน = ราคา SO ตรงตัว)
        const soFactor = Number(so.conversion_factor) || 1;
        const imFactor = await docUomFactor(client, d);
        let price = Math.abs(soFactor - imFactor) < 1e-9 ? (Number(so.unit_price_fc) || 0) : (Number(so.unit_price_fc) || 0) / soFactor * imFactor;
        const rate = d.vat_type && d.vat_type !== 'NOVAT' ? Number(d.vat_rate) || 0 : 0;
        const soIncl = so.price_includes_vat === true && so.vat_type != null;
        if (rate && soIncl !== (priceIncludesVat === true)) price = soIncl ? price * 100 / (100 + rate) : price * (100 + rate) / 100;
        return { price, source: 'SO' };
    }
    const { resolveItemPrice } = require('./imPriceListController');
    // จำนวนตามหน่วยในเอกสาร (บรรทัดคำขอ/บรรทัดที่บันทึกแล้วมี uom_qty) — resolveItemPrice แปลงเทียบ min_qty ให้เอง
    const qty = (d.uom_qty != null && Number(d.uom_qty) ? Math.abs(Number(d.uom_qty)) : Math.abs(imLineQty(d))) || 1;
    const vatRate = d.vat_type && d.vat_type !== 'NOVAT' ? Number(d.vat_rate) || 0 : 0;
    const r = await resolveItemPrice(client, { itemId: d.item_id, listType: 'SALES', customerId, uomId: d.uom_id || null, qty, docDate, currencyCode,
        priceIncludesVat: priceIncludesVat === true, vatRate });
    return r && Number(r.unit_price_fc) > 0 ? { price: Number(r.unit_price_fc), source: 'LIST' } : null;
};
// อัตราแปลงของหน่วยในบรรทัด (หน่วยหลัก/แปลงไม่ได้ = 1 — normalizeImLines จะแจ้ง error เองตอนบันทึก)
const docUomFactor = async (client, d) => {
    if (!d.uom_id || !d.item_id) return 1;
    try { return (await resolveFactor(client, d.item_id, d.uom_id)).factor; } catch (e) { return 1; }
};
const assertSalesPrices = async (client, { sysDocType, userName, customerId, docDate, currencyCode, priceIncludesVat, lines }) => {
    if (!PRICE_LOCK_TYPES.includes(sysDocType) || !customerId) return;
    if (await isPriceAdmin(client, userName)) return;
    const cur = currencyCode || await getBaseCurrencyCode(client);
    const bad = [];
    for (const d of lines || []) {
        if (d.is_free || !d.item_id) continue;
        const exp = await expectedSalesPrice(client, d, { customerId, docDate, currencyCode: cur, priceIncludesVat });
        if (!exp || Math.abs((Number(d.unit_price) || 0) - exp.price) < 0.005) continue;
        const code = d.item_code || (await client.query(`SELECT item_code FROM im_item WHERE id = $1`, [d.item_id])).rows[0]?.item_code;
        bad.push(`${code}: ${exp.source === 'SO' ? 'ใบสั่งขาย' : 'ตารางราคา'} ${round2(exp.price * 10000) / 10000}`);
    }
    if (bad.length) {
        const e = new Error(`ราคาขาย/หน่วยต้องเป็นราคาตามตารางราคาหรือใบสั่งขาย (แก้ราคาได้เฉพาะผู้ดูแลระบบ): ${bad.join(', ')}`);
        e.status = 400; throw e;
    }
};

const defaultCashCustomer = async (client, docId) => {
    await ensureImGlAccountSetupTable(client);
    const r = await client.query(`
        SELECT s.default_customer_id FROM sa_module_document d JOIN im_gl_account_setup s ON s.doc_code = d.doc_code WHERE d.id = $1`, [docId]);
    return r.rows[0]?.default_customer_id || null;
};
// บันทึกข้อมูลขายเงินสด — ประเภทอื่นไม่เก็บ; payments/whts ที่ไม่ได้ส่งมา (undefined) ไม่แตะของเดิม
// วิธีรับชำระกรอกเป็นสกุลเงินเอกสาร (amount_fc), ภาษีถูกหัก ณ ที่จ่ายเป็นเงินบาท (wht_amount_lc) เหมือนใบเสร็จ AR
const saveImCashSale = async (client, headerId, { header = {}, payments, whts } = {}) => {
    const t = (await client.query(`
        SELECT d.sys_doc_type FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1`, [headerId])).rows[0];
    if (t?.sys_doc_type !== CASH_SALE_TYPE && !CP.isCashPurchase(t?.sys_doc_type)) return;
    const bad = (m) => Object.assign(new Error(m), { status: 400 });
    const isPurchase = CP.isCashPurchase(t.sys_doc_type);
    if (Array.isArray(payments)) {
        await client.query(`DELETE FROM im_transaction_payment WHERE header_id = $1`, [headerId]);
        let lineNo = 1;
        for (const p of payments) {
            const fc = round2(Number(p.amount_fc) || 0);
            if (fc < 0) throw bad(isPurchase ? 'ยอดจ่ายต้องไม่ติดลบ' : 'ยอดรับชำระต้องไม่ติดลบ');
            if (!fc) continue;
            await client.query(`
                INSERT INTO im_transaction_payment
                (header_id, line_no, payment_method_id, payment_method_code, payment_method_name, payment_method_type,
                 cm_bank_account_id, gl_account_id, amount_fc, ref_no, remark,
                 drawer_bank_name, drawer_bank_branch, drawer_account_no, card_type, card_last4, approval_code, terminal_id, batch_no, checkbook_id)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`, [
                headerId, lineNo++, p.payment_method_id || null, p.payment_method_code || null, p.payment_method_name || null,
                p.payment_method_type || 'CASH', p.cm_bank_account_id || null, p.gl_account_id || null, fc, p.ref_no || null, p.remark || null,
                p.drawer_bank_name || null, p.drawer_bank_branch || null, p.drawer_account_no || null,
                p.card_type || null, p.card_last4 || null, p.approval_code || null, p.terminal_id || null, p.batch_no || null,
                p.payment_method_type === 'CHECK' ? (p.checkbook_id || null) : null,
            ]);
        }
    }
    if (Array.isArray(whts)) {
        await client.query(`DELETE FROM im_transaction_wht WHERE header_id = $1`, [headerId]);
        let lineNo = 1;
        for (const w of whts.filter(x => Number(x.wht_amount_lc) > 0)) {
            if (Number(w.base_amount_lc) < 0) throw bad('ฐานภาษีหัก ณ ที่จ่ายต้องไม่ติดลบ');
            await client.query(`
                INSERT INTO im_transaction_wht (header_id, line_no, wht_type_id, wht_code, wht_name, income_type, wht_rate,
                    base_amount_lc, wht_amount_lc, certificate_no, description)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [headerId, lineNo++, w.wht_type_id || null, w.wht_code || null, w.wht_name || null, w.income_type || null, Number(w.wht_rate) || 0,
                 round2(w.base_amount_lc), round2(w.wht_amount_lc), w.certificate_no || null, w.description || null]);
        }
    }
    // เงินที่รับมา (ไม่กรอก = 0 ไม่คิดเงินทอน) ต้องไม่น้อยกว่ายอดที่รับเป็นเงินสด — เงินทอน = ส่วนเกิน
    const cashFc = round2((await client.query(`
        SELECT COALESCE(SUM(amount_fc), 0) AS v FROM im_transaction_payment WHERE header_id = $1 AND payment_method_type = 'CASH'`,
        [headerId])).rows[0].v);
    const received = round2(Number(header.cash_received) || 0);
    if (received < 0) throw bad('เงินที่รับมาต้องไม่ติดลบ');
    if (received && cashFc <= 0.005) throw bad('กรอกรับเงินมาแล้ว แต่ไม่มีวิธีรับชำระเป็นเงินสด — เพิ่มรายการเงินสด หรือล้างช่องรับเงินมา');
    if (received && received < cashFc - 0.005) throw bad(`เงินที่รับมา (${received}) น้อยกว่ายอดรับชำระด้วยเงินสด (${cashFc})`);
    const b = cleanBillTo(header);
    await client.query(`
        UPDATE im_transaction SET bill_to_name=$1, bill_to_address=$2, bill_to_tax_id=$3, bill_to_branch=$4, cash_received=$5, change_amount=$6
         WHERE id=$7`, [b.bill_to_name, b.bill_to_address, b.bill_to_tax_id, b.bill_to_branch, received, received ? round2(received - cashFc) : 0, headerId]);
    if (isPurchase) await client.query(`UPDATE im_transaction SET tax_invoice_kind=$1 WHERE id=$2`, [CP.taxKindOf(header), headerId]);
};
const loadCashSaleHeader = async (client, headerId) => (await client.query(`
    SELECT bill_to_name, bill_to_address, bill_to_tax_id, bill_to_branch, linked_ar_doc_no, linked_ar_receipt_doc_no,
           bill_discount_percent, cash_discount_amount, linked_ap_doc_no, linked_ap_payment_doc_no, tax_invoice_kind
      FROM im_transaction WHERE id = $1`, [headerId])).rows[0];
const loadImCashSaleLines = async (db, headerId) => {
    if (!(await db.query(`SELECT to_regclass('im_transaction_payment') IS NOT NULL AS ok`)).rows[0].ok) return { payments: [], whts: [] };
    return {
        payments: (await db.query(`SELECT * FROM im_transaction_payment WHERE header_id = $1 ORDER BY line_no, id`, [headerId])).rows,
        whts: (await db.query(`SELECT * FROM im_transaction_wht WHERE header_id = $1 ORDER BY line_no, id`, [headerId])).rows,
    };
};
// ใบเสร็จรับชำระ AR อัตโนมัติ: ตัดใบแจ้งหนี้ที่เพิ่งสร้างเต็มยอดคงค้าง (หลังหักมัดจำ) — วิธีรับชำระ + ภาษีถูกหัก ณ ที่จ่าย
// ต้องรวมเท่ายอดคงค้างพอดี สร้างผ่าน insertArTransaction ของ AR (ลงบัญชี ตัดยอด รายการรับเงินผ่านธนาคาร เหมือนบันทึกใน AR)
// ยอดคงค้าง 0 (มัดจำครอบคลุมทั้งหมด) = ไม่สร้างใบเสร็จ
const postArReceiptForCashSale = async (client, { headerId, header, invoiceId, docNo }) => {
    const ar = require('../ar/arTransactionController');
    const bad = (m) => Object.assign(new Error(m), { status: 400 });
    // ขายเงินสดรับเงินวันเดียวกัน — ใบแจ้งหนี้ครบกำหนดวันที่เอกสาร (ใบพิมพ์/อายุหนี้แสดงเงื่อนไข "เงินสด")
    const inv = (await client.query(`UPDATE ar_transaction SET due_date = doc_date WHERE id = $1 RETURNING *`, [invoiceId])).rows[0];
    const rate = Number(inv.exchange_rate) || 1;
    const advFc = Number((await client.query(`
        SELECT COALESCE(SUM(applied_amount_fc), 0) AS v FROM ar_transaction_apply WHERE transaction_id = $1 AND apply_type = 'inv_advance'`,
        [invoiceId])).rows[0].v);
    const dueFc = round2(Number(inv.total_amount_fc) - advFc);
    const { payments, whts } = await loadImCashSaleLines(client, headerId);
    const payFc = round2(payments.reduce((s, p) => s + Number(p.amount_fc), 0));
    const whtLc = round2(whts.reduce((s, w) => s + Number(w.wht_amount_lc), 0));
    if (dueFc <= 0) {
        if (payFc || whtLc) throw bad('เงินมัดจำครอบคลุมยอดขายทั้งหมดแล้ว ไม่ต้องระบุวิธีรับชำระ');
        return null;
    }
    const whtFc = round2(whtLc / rate);
    if (Math.abs(payFc + whtFc - dueFc) > 0.01) {
        throw bad(`ยอดรับชำระ (${payFc.toFixed(2)}) + ภาษีถูกหัก ณ ที่จ่าย (${whtFc.toFixed(2)}) ต้องเท่ากับยอดที่ต้องชำระ (${dueFc.toFixed(2)})`);
    }
    // ยอดเงินบาท: ตัดหนี้ตามอัตราของใบแจ้งหนี้ (อัตราเดียวกัน ไม่มีกำไร/ขาดทุนอัตราแลกเปลี่ยน) — บรรทัดสุดท้ายรับเศษปัดให้ลงตัว
    const appliedLc = round2(dueFc * rate);
    const cashLc = round2(appliedLc - whtLc);
    let restLc = cashLc;
    const pays = payments.map((p, i) => {
        const lc = i === payments.length - 1 ? round2(restLc) : round2(Number(p.amount_fc) * rate);
        restLc -= lc;
        return { ...p, amount_fc: Number(p.amount_fc), amount_lc: lc, payment_date: header.doc_date };
    });
    const rcDoc = await resolveReceiptDoc(client, header.doc_code);
    await ar.ensureArCreateSchema(client);
    const cashFc = round2(dueFc - whtFc);
    const r = await ar.insertArTransaction(client, {
        header: {
            doc_id: rcDoc.id, doc_no: header.linked_ar_receipt_doc_no || 'AUTO', doc_date: header.doc_date, due_date: header.doc_date,
            customer_id: inv.customer_id, customer_code: inv.customer_code, customer_name_th: inv.customer_name_th,
            ar_account_id: inv.ar_account_id, currency_id: inv.currency_id, currency_code: inv.currency_code, exchange_rate: rate,
            subtotal_fc: cashFc, total_amount_fc: cashFc, subtotal_lc: cashLc, total_amount_lc: cashLc,
            ref_doc_id: header.doc_id, ref_doc_no: docNo, description: `รับชำระจากการขายเงินสด ${docNo}`,
            dim1_id: header.dim1_id, dim2_id: header.dim2_id, dim3_id: header.dim3_id, dim4_id: header.dim4_id, dim5_id: header.dim5_id,
            branch_id: header.branch_id, created_by: header.updated_by || header.created_by,
        },
        details: [],
        applies: [{ applied_to_id: invoiceId, applied_amount_fc: dueFc, applied_amount_lc: appliedLc, apply_type: 'invoice' }],
        payments: pays, whts, action: 'Post',
    });
    const billTo = cleanBillTo(header);
    if (billTo.bill_to_name) await saveArBillTo(client, r.id, billTo);
    return r.id;
};
// ถอยเป็นร่าง: ลบใบเสร็จ (รายการรับเงินผ่านธนาคารที่ยังไม่เคลียร์ + ที่ removeLinkedBill ลบ) คืนเลขที่ไว้ใช้ซ้ำ
const removeLinkedReceipt = async (client, receiptId) => {
    await deleteBankItems(client, 'AR', receiptId);
    return removeLinkedBill(client, 'ar_transaction', 'AR', receiptId);
};

// --- Fetch helpers ---
const fetchRowById = async (pool, id) => {
    await ensureSoPriceColumns(pool); // ราคาใบสั่งขาย/ใบสั่งซื้ออ้างอิง (ส่วนลด/VAT)
    await ensurePoPriceColumns(pool);
    const hRes = await pool.query(`
        SELECT t.*, to_jsonb(t)->>'due_date' AS due_date,
               d.doc_code AS d_doc_code, d.doc_name_thai, d.doc_name_eng, d.sys_doc_type, d.is_auto_numbering,
               w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
               tw.warehouse_code AS to_warehouse_code, tw.warehouse_name_th AS to_warehouse_name_th, tw.warehouse_name_en AS to_warehouse_name_en,
               b.branch_code, b.branch_name_thai,
               reft.doc_no AS ref_im_transaction_doc_no,
               reft.status AS ref_im_transaction_status,
               (SELECT rd.sys_doc_type FROM sa_module_document rd WHERE rd.id = reft.doc_id) AS ref_im_sys_doc_type,
               refpo.doc_no AS ref_po_doc_no,
               refso.doc_no AS ref_so_doc_no,
               refmo.doc_no AS ref_mo_doc_no,
               (SELECT x.doc_no FROM ar_transaction x WHERE x.id = t.linked_ar_transaction_id) AS linked_ar_invoice_no,
               (SELECT x.doc_no FROM ar_transaction x WHERE x.id = (to_jsonb(t)->>'linked_ar_receipt_id')::int) AS linked_ar_receipt_no,
               (SELECT x.doc_no FROM ap_transaction x WHERE x.id = t.linked_ap_transaction_id) AS linked_ap_invoice_no,
               (SELECT x.doc_no FROM ap_transaction x WHERE x.id = (to_jsonb(t)->>'linked_ap_payment_id')::int) AS linked_ap_payment_no,
               dim1.value_name_thai AS dim1_name, dim2.value_name_thai AS dim2_name, dim3.value_name_thai AS dim3_name,
               dim4.value_name_thai AS dim4_name, dim5.value_name_thai AS dim5_name
        FROM im_transaction t
        JOIN sa_module_document d ON d.id = t.doc_id
        LEFT JOIN im_warehouse w  ON w.id = t.warehouse_id
        LEFT JOIN im_warehouse tw ON tw.id = t.to_warehouse_id
        LEFT JOIN cd_branch b     ON b.id = t.branch_id
        LEFT JOIN im_transaction reft ON reft.id = t.ref_im_transaction_id
        LEFT JOIN po_transaction refpo ON refpo.id = t.ref_po_id
        LEFT JOIN so_transaction refso ON refso.id = t.ref_so_id
        LEFT JOIN mo_header refmo ON refmo.id = t.ref_mo_id
        LEFT JOIN gl_dimension_value dim1 ON dim1.id = t.dim1_id
        LEFT JOIN gl_dimension_value dim2 ON dim2.id = t.dim2_id
        LEFT JOIN gl_dimension_value dim3 ON dim3.id = t.dim3_id
        LEFT JOIN gl_dimension_value dim4 ON dim4.id = t.dim4_id
        LEFT JOIN gl_dimension_value dim5 ON dim5.id = t.dim5_id
        WHERE t.id = $1`, [id]);
    if (hRes.rows.length === 0) return null;
    await SER.ensureSerialSchema(pool);
    const hasSer = (await pool.query(`SELECT to_regclass('im_transaction_detail_serial') IS NOT NULL AS ok`)).rows[0].ok;
    const dRes = await pool.query(`
        SELECT dt.*, u.uom_code, u.uom_name_th, u.uom_name_en, l.location_code, tl.location_code AS to_location_code,
               ${hasSer ? `COALESCE((SELECT array_agg(s.serial_no ORDER BY s.id) FROM im_transaction_detail_serial s WHERE s.detail_id = dt.id), '{}')` : `'{}'::text[]`} AS serials,
               -- ราคาใบสั่งซื้อ/ใบสั่งขายหลังส่วนลด ก่อน VAT (เทียบกับราคาสุทธิของใบรับ/ใบส่งสินค้า)
               ${netUnitPriceSql('pod.unit_price_fc', 'pod', 'poh')} AS ref_po_unit_price_fc,
               ${netUnitPriceSql('sod.unit_price_fc', 'sod', 'soh')} AS ref_so_unit_price_fc
        FROM im_transaction_detail dt
        LEFT JOIN po_transaction_detail pod ON pod.id = dt.ref_po_detail_id
        LEFT JOIN po_transaction poh ON poh.id = pod.header_id
        LEFT JOIN so_transaction_detail sod ON sod.id = dt.ref_so_detail_id
        LEFT JOIN so_transaction soh ON soh.id = sod.header_id
        LEFT JOIN im_uom u      ON u.id = dt.uom_id
        LEFT JOIN im_location l  ON l.id = dt.location_id
        LEFT JOIN im_location tl ON tl.id = dt.to_location_id
        WHERE dt.header_id = $1 ORDER BY dt.line_no`, [id]);
    await ensureImSalesperson(pool);
    await ensureCreditSchema(pool);
    // เงินมัดจำที่เลือกหัก — ใบจ่ายมัดจำ AP (เอกสารฝั่งผู้ขาย) หรือใบรับมัดจำ AR (ฝั่งลูกค้า)
    const hasAdv = (await pool.query(`SELECT to_regclass('im_transaction_advance') IS NOT NULL AS ok`)).rows[0].ok;
    const advTable = hRes.rows[0].vendor_id ? 'ap_transaction' : 'ar_transaction';
    const advances = hasAdv ? (await pool.query(`
        SELECT a.advance_id, a.applied_amount_fc, x.doc_no, x.doc_date, x.exchange_rate, x.total_amount_lc, x.balance_amount_lc
          FROM im_transaction_advance a JOIN ${advTable} x ON x.id = a.advance_id
         WHERE a.header_id = $1 ORDER BY a.id`, [id])).rows : [];
    return {
        ...hRes.rows[0], details: dRes.rows, advances, ...(await loadImCashSaleLines(pool, id)),
        salespersons: await loadSalespersons(pool, 'im_transaction_salesperson', 'header_id', id),
        credit_approvals: await loadCreditApprovals(pool, 'IM', Number(id)),
        payment_approvals: hRes.rows[0].sys_doc_type === CP.CASH_PURCHASE_TYPE ? await CP.loadPaymentApprovals(pool, Number(id)) : [],
        ...(await computeImBlocks(pool, id)),
        reverse_history: await getReverseHistory(pool, 'im_transaction', Number(id)),
    };
};

// --- GET list ---
const fetchRows = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImTransactionTable(client);
        const { doc_code, status, warehouse_id, date_from, date_to, search, ref_mo_id, include_deleted } = req.query;
        // หน้ารายการแสดงคลังปลายทาง (โอน) / คู่ค้า (ชื่อไทย+อังกฤษ) / เอกสารอ้างอิง — join เหมือนหน้ารายละเอียด
        let query = `
            SELECT t.id, t.doc_no, t.doc_date, t.status, t.warehouse_id,
                   w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                   t.to_warehouse_id, tw.warehouse_code AS to_warehouse_code,
                   tw.warehouse_name_th AS to_warehouse_name_th, tw.warehouse_name_en AS to_warehouse_name_en,
                   t.vendor_id, v.vendor_code, v.vendor_name_th, v.vendor_name_en,
                   t.customer_id, c.customer_code, c.customer_name_th, c.customer_name_en,
                   t.total_qty, t.total_value_lc, t.ref_no, t.description, t.ref_mo_id,
                   to_jsonb(t)->>'customer_po_no' AS customer_po_no,
                   reft.doc_no AS ref_im_transaction_doc_no, refpo.doc_no AS ref_po_doc_no,
                   refso.doc_no AS ref_so_doc_no, refmo.doc_no AS ref_mo_doc_no,
                   d.doc_code, d.doc_name_thai, d.doc_name_eng, d.sys_doc_type
            FROM im_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN im_warehouse w  ON w.id = t.warehouse_id
            LEFT JOIN im_warehouse tw ON tw.id = t.to_warehouse_id
            LEFT JOIN ap_vendor v     ON v.id = t.vendor_id
            LEFT JOIN ar_customer c   ON c.id = t.customer_id
            LEFT JOIN im_transaction reft ON reft.id = t.ref_im_transaction_id
            LEFT JOIN po_transaction refpo ON refpo.id = t.ref_po_id
            LEFT JOIN so_transaction refso ON refso.id = t.ref_so_id
            LEFT JOIN mo_header refmo ON refmo.id = t.ref_mo_id
            WHERE 1=1`;
        const params = [];
        let pi = 1;
        if (doc_code)     { params.push(doc_code);     query += ` AND d.doc_code = $${pi++}`; }
        // include_deleted=1: ทุกสถานะรวมที่ลบแล้ว (หน้ารายการกรองสถานะเอง เลือกได้หลายสถานะ)
        if (status)       { params.push(status);       query += ` AND t.status = $${pi++}`; }
        else if (!['1', 'true'].includes(String(include_deleted || ''))) query += ` AND t.status <> 'Deleted'`;
        if (warehouse_id) { params.push(warehouse_id); query += ` AND t.warehouse_id = $${pi++}`; }
        if (date_from)    { params.push(date_from);    query += ` AND t.doc_date >= $${pi++}`; }
        if (date_to)      { params.push(date_to);      query += ` AND t.doc_date <= $${pi++}`; }
        if (ref_mo_id)    { params.push(ref_mo_id);    query += ` AND t.ref_mo_id = $${pi++}`; }
        if (search) {
            params.push(`%${search.toUpperCase()}%`);
            query += ` AND (UPPER(t.doc_no) LIKE $${pi} OR UPPER(COALESCE(t.ref_no,'')) LIKE $${pi})`;
            pi++;
        }
        query += ` ORDER BY t.doc_date DESC, t.id DESC`;
        const result = await client.query(query, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching im_transaction list:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// --- GET one ---
const fetchRow = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImTransactionTable(client);
        const data = await fetchRowById(client, req.params.id);
        if (!data) return res.status(404).json({ message: 'Not found.' });
        res.status(200).json(data);
    } catch (error) {
        console.error('Error fetching im_transaction row:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// GET /im_transaction/system_qty?item_id=&warehouse_id=&location_id=&lot_no=&serial_no=
const fetchSystemQty = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImTransactionTable(client);
        const { item_id, warehouse_id, location_id, lot_no, serial_no } = req.query;
        if (!item_id || !warehouse_id) return res.status(400).json({ message: 'item_id และ warehouse_id จำเป็น' });

        if (serial_no) {
            const r = await client.query(
                `SELECT id FROM im_stock_layer WHERE item_id=$1 AND serial_no=$2 AND remaining_qty > 0`,
                [item_id, serial_no]
            );
            return res.status(200).json({ system_qty: r.rows.length > 0 ? 1 : 0 });
        }
        const r = await client.query(
            `SELECT qty_on_hand FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY}`,
            [item_id, warehouse_id, location_id || null, lot_no || null]
        );
        res.status(200).json({ system_qty: r.rows.length > 0 ? Number(r.rows[0].qty_on_hand) : 0 });
    } catch (error) {
        console.error('Error fetching im_transaction system_qty:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// GET /im_transaction/returnable_docs?family=GRN|DLN&vendor_id=&customer_id=&search= — เอกสาร GRN/DLN ที่ Post
// แล้ว ให้เลือกเป็นเอกสารต้นฉบับสำหรับ '15' (คืนสินค้าผู้ขาย) / '35' (รับคืนจากลูกค้า) — ใช้โดย document picker หน้าบ้าน
const fetchReturnableDocs = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImTransactionTable(client);
        const { family, vendor_id, customer_id, search } = req.query;
        const isDln = family === 'DLN';
        const sysTypes = isDln ? ['30', '31', '32', '33'] : ['10', '11', '12', '14'];
        const statuses = isDln ? ['Posted', 'Delivered'] : ['Posted', 'Received'];
        let query = `
            SELECT t.id, t.doc_no, t.doc_date, t.status, t.vendor_id, t.vendor_code, t.vendor_name_th,
                   t.customer_id, t.customer_code, t.customer_name_th, d.doc_code, d.sys_doc_type,
                   t.currency_id, t.currency_code, t.exchange_rate
            FROM im_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            WHERE d.sys_doc_type = ANY($1::text[]) AND t.status = ANY($2::text[])`;
        const params = [sysTypes, statuses];
        let pi = 3;
        if (vendor_id)   { params.push(vendor_id);   query += ` AND t.vendor_id = $${pi++}`; }
        if (customer_id) { params.push(customer_id); query += ` AND t.customer_id = $${pi++}`; }
        if (search) { params.push(`%${search.toUpperCase()}%`); query += ` AND UPPER(t.doc_no) LIKE $${pi++}`; }
        query += ` ORDER BY t.doc_date DESC, t.id DESC LIMIT 50`;
        const result = await client.query(query, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching im_transaction returnable_docs:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// GET /im_transaction/:id/returnable_lines — บรรทัดของเอกสารต้นฉบับ (GRN/DLN) พร้อมจำนวนคงเหลือที่คืนได้ต่อบรรทัด
// (จำนวนเดิม - ผลรวมจำนวนที่ถูกคืนไปแล้วผ่านเอกสาร '15'/'35' ที่ Posted แล้วเท่านั้น) — คำนวณสูตรเดียวกับ
// validateReturnableQty ที่ใช้ตรวจจริงตอน Post เพื่อให้ตัวเลขที่ผู้ใช้เห็นตอนเลือกตรงกับที่ระบบจะยอมให้ Post จริง
const fetchReturnableLines = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImTransactionTable(client);
        const { id } = req.params;
        // return_price_fc: ราคาซื้อต่อหน่วยในสกุลเงินของเอกสารต้นฉบับ ('15' ใช้เป็นราคาเริ่มต้นของใบลดหนี้ AP) —
        // ราคาตามใบกำกับจริงก่อน ('12' ที่ตั้งหนี้แล้ว) แล้วจึงราคาที่กรอกตอนรับ แถวเก่าที่ไม่มี _fc แปลงกลับจากบาท
        // ราคาที่กรอกในเอกสารต้นฉบับแปลงเป็นราคาก่อนส่วนลด ก่อน VAT + ส่วนลด % เดิม (เอกสารคืนตั้งต้นเป็นราคาไม่รวม VAT)
        // ให้ใบลดหนี้กลับรายการส่วนลดตามบรรทัดต้นฉบับ (ฝั่งซื้อ: สต็อกตีมูลค่าก่อนส่วนลด, ฝั่งขาย: รายได้/ส่วนลดแยกบัญชี)
        const net = (price) => netUnitPriceSql(price, 'dt', 'h', false);
        const detailsRes = await client.query(`
            SELECT dt.id, dt.line_no, dt.item_id, dt.item_code, dt.item_name, dt.location_id, dt.lot_no, dt.serial_no,
                   dt.uom_id, dt.qty, dt.unit_cost, dt.vat_type, dt.vat_rate, l.location_code, u.uom_code, dt.discount_percent,
                   CASE WHEN dt.unit_price IS NOT NULL THEN ${net('dt.unit_price')} END AS unit_price,
                   CASE WHEN dt.billed_unit_cost_fc IS NOT NULL THEN ${net('dt.billed_unit_cost_fc')}
                        WHEN dt.billed_unit_cost IS NOT NULL THEN dt.billed_unit_cost / NULLIF(h.exchange_rate, 0)
                        WHEN dt.unit_cost_fc IS NOT NULL THEN ${net('dt.unit_cost_fc')}
                        ELSE COALESCE(dt.unit_cost / NULLIF(h.exchange_rate, 0), dt.unit_cost) END AS return_price_fc
            FROM im_transaction_detail dt
            JOIN im_transaction h ON h.id = dt.header_id
            LEFT JOIN im_location l ON l.id = dt.location_id
            LEFT JOIN im_uom u      ON u.id  = dt.uom_id
            WHERE dt.header_id = $1 ORDER BY dt.line_no
        `, [id]);
        const lines = [];
        for (const d of detailsRes.rows) {
            const originalQty = Math.abs(Number(d.qty) || 0);
            const returnedRes = await client.query(`
                SELECT COALESCE(SUM(ABS(dt2.qty)), 0) AS returned
                FROM im_transaction_detail dt2 JOIN im_transaction t2 ON t2.id = dt2.header_id
                WHERE dt2.ref_im_transaction_detail_id = $1 AND t2.status = 'Posted'
            `, [d.id]);
            const remainingQty = originalQty - Number(returnedRes.rows[0].returned);
            lines.push({ ...d, original_qty: originalQty, remaining_qty: remainingQty });
        }
        res.status(200).json(lines);
    } catch (error) {
        console.error('Error fetching im_transaction returnable_lines:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// --- 1. Create Transaction (Draft/Post) ---
// สร้าง + (ถ้า action='Post') โพสต์ im_transaction ทันที ในทรานแซกชันของ client ที่ส่งเข้ามา
// ใช้ได้ 2 ทาง: (1) createTransaction (HTTP handler ด้านล่าง) ส่ง docId ที่ผู้ใช้เลือกมาจาก dropdown
// (2) imStockCountController.closeCount เรียกตรงๆ ด้วย sysDocType='80' (มาตรฐาน AJS) โดยไม่เจาะจง doc_code —
//     ให้ resolve เอาเองว่าจะใช้ doc_code ไหนใต้มาตรฐานนี้ (เผื่อมีหลาย doc_code ต่อ sys_doc_type)
// พนักงานขาย IM → ใบแจ้งหนี้/ลดหนี้/เพิ่มหนี้ AR ที่สร้างอัตโนมัติ (รายชื่อเดียวกัน)
const copyImSalespersonsToAr = async (client, imId, arId) => {
    // ผู้เรียกอื่นที่ไม่ผ่านหน้าจอ (ยังไม่เคยสร้างตาราง) — ไม่มีพนักงานขายให้คัดลอก ข้ามไป
    const t = (await client.query(`SELECT to_regclass('im_transaction_salesperson') IS NOT NULL AND to_regclass('ar_transaction_salesperson') IS NOT NULL AS ok`)).rows[0];
    if (!t.ok) return;
    await copySalespersons(client,
        { table: 'im_transaction_salesperson', fk: 'header_id', id: imId },
        { table: 'ar_transaction_salesperson', fk: 'header_id', id: arId });
};

// มิติของเอกสารต้นทาง (ใบสั่งผลิต / ใบสั่งซื้อ / ใบสั่งขาย) — ใช้เมื่อเอกสาร IM ที่อ้างอิงไม่ได้ระบุมิติเอง
// ให้รายการบัญชีของการเบิก/รับ/ส่งวิเคราะห์ตามมิติเดียวกับเอกสารต้นทางได้
const refDims = async (client, { refMoId, refPoId, refSoId }) => {
    const src = refMoId ? ['mo_header', refMoId] : refPoId ? ['po_transaction', refPoId] : refSoId ? ['so_transaction', refSoId] : null;
    if (!src) return null;
    const row = (await client.query(`SELECT dim1_id, dim2_id, dim3_id, dim4_id, dim5_id FROM ${src[0]} WHERE id = $1`, [src[1]])).rows[0];
    // เอกสารต้นทางไม่มีมิติ = ไม่ล็อก ใช้มิติที่ระบุที่เอกสาร IM
    return row && Object.values(row).some(Boolean) ? row : null;
};

// สาขาของเอกสารต้นทาง (ใบสั่งผลิต / ใบสั่งซื้อ / ใบสั่งขาย) — เอกสาร IM ที่อ้างอิงแต่ไม่ได้ระบุสาขาใช้สาขานี้ (user-approved 2026-11-18)
const refBranch = async (client, { refMoId, refPoId, refSoId }) => {
    const src = refMoId ? ['mo_header', refMoId] : refPoId ? ['po_transaction', refPoId] : refSoId ? ['so_transaction', refSoId] : null;
    if (!src) return null;
    return (await client.query(`SELECT branch_id FROM ${src[0]} WHERE id = $1`, [src[1]])).rows[0]?.branch_id || null;
};

// GET มิติของเอกสารต้นทาง (?po_id= / ?so_id= / ?mo_id=) — หน้าจอ IM ใช้ล็อกมิติตามใบสั่งซื้อ/ใบสั่งขาย/ใบสั่งผลิต
// (null = เอกสารต้นทางไม่มีมิติ แก้ที่เอกสาร IM ได้)
const fetchRefDims = async (req, res) => {
    try {
        const { po_id, so_id, mo_id } = req.query;
        res.json(await refDims(req.dbPool, { refMoId: Number(mo_id) || null, refPoId: Number(po_id) || null, refSoId: Number(so_id) || null }));
    } catch (error) {
        console.error('Error fetching ref dims:', error);
        res.status(httpStatus(error)).json({ message: error.message });
    }
};

const insertAndPostAdjustment = async (client, {
    docId, docCode, sysDocType, docNo, docDate, warehouseId, toWarehouseId, vendorId, customerId,
    refNo, refDocId, refDocNo, refImTransactionId, refPoId, refSoId, refMoId, description,
    currencyId, currencyCode, exchangeRate,
    dim1Id, dim2Id, dim3Id, dim4Id, dim5Id, branchId, createdBy,
    lines, action, glDocNo, salespersons, customerPoNo, customerPoDate, priceIncludesVat = false, vendorInvoiceDate = null, advances,
    billDiscountPercent = 0, cashDiscountAmount = 0, cashSale, lotCtx = null,
}) => {
    // ไม่ได้ระบุสาขา + อ้างอิงเอกสารต้นทาง → ใช้สาขาของเอกสารต้นทาง (ก่อนออกเลขที่ตามสาขา)
    if (!branchId) branchId = await refBranch(client, { refMoId, refPoId, refSoId });
    let resolvedDocId = docId;
    let resolvedDocCode = docCode;
    if (!resolvedDocId) {
        let docTypeRes;
        if (docCode) {
            docTypeRes = await client.query(
                `SELECT id, doc_code FROM sa_module_document WHERE doc_code=$1 AND sys_module='31' AND is_doc_type=true LIMIT 1`,
                [docCode]
            );
        } else {
            // ไม่ระบุ doc_code เจาะจง — เลือก doc_code ตัวแรก (sort_order ต่ำสุด, active) ภายใต้มาตรฐาน sys_doc_type นี้
            // (แต่ละ sys_doc_type อาจมีได้หลาย doc_code เช่น AJS1/AJS2 — ผู้เรียกที่ไม่เจาะจง doc_code จะได้ค่า default)
            docTypeRes = await client.query(
                `SELECT id, doc_code FROM sa_module_document
                 WHERE sys_module='31' AND sys_doc_type=$1 AND is_doc_type=true AND is_active=true
                 ORDER BY sort_order LIMIT 1`,
                [sysDocType || '80']
            );
        }
        if (docTypeRes.rows.length === 0) {
            throw new Error(`ไม่พบประเภทเอกสารสำหรับ ${docCode ? `doc_code=${docCode}` : `sys_doc_type=${sysDocType || '80'}`} ในระบบ`);
        }
        resolvedDocId = docTypeRes.rows[0].id;
        resolvedDocCode = docTypeRes.rows[0].doc_code;
    } else if (!resolvedDocCode) {
        const r = await client.query(`SELECT doc_code FROM sa_module_document WHERE id=$1`, [resolvedDocId]);
        if (r.rows.length === 0) throw new Error('ไม่พบประเภทเอกสาร');
        resolvedDocCode = r.rows[0].doc_code;
    }

    const resolvedTypeRes = await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id = $1`, [resolvedDocId]);
    const resolvedSysDocType = resolvedTypeRes.rows[0]?.sys_doc_type || '';
    // '75' ปรับมูลค่าสินค้า / '76' ปันต้นทุนแฝง สร้างจากหน้าจอของตัวเองเท่านั้น (imCostAdjController.js / imLandedCostController.js)
    if (resolvedSysDocType === '75') throw Object.assign(new Error('ประเภทเอกสารปรับมูลค่าสินค้า ให้บันทึกที่เมนูใบปรับมูลค่าสินค้า'), { status: 400 });
    if (resolvedSysDocType === '76') throw Object.assign(new Error('ประเภทเอกสารปันต้นทุนแฝง ให้บันทึกที่เมนูใบปันต้นทุนแฝง'), { status: 400 });
    if (resolvedSysDocType === '78') throw Object.assign(new Error('ประเภทเอกสารปรับต้นทุนมาตรฐาน ให้บันทึกที่เมนูใบปรับต้นทุนมาตรฐาน'), { status: 400 }); // imStdCostController.js
    if (resolvedSysDocType === '79') throw Object.assign(new Error('ประเภทเอกสารคำนวณต้นทุนใหม่ ให้บันทึกที่เมนูใบคำนวณต้นทุนใหม่'), { status: 400 }); // imRecostController.js
    if (resolvedSysDocType === '77') throw Object.assign(new Error('ประเภทเอกสารทบทวนค่าเผื่อสินค้าลดมูลค่า ให้บันทึกที่เมนูใบทบทวนค่าเผื่อ'), { status: 400 }); // imNrvController.js
    if (resolvedSysDocType === '70' && !toWarehouseId) {
        throw new Error('กรุณาระบุคลังปลายทาง (to_warehouse_id) สำหรับเอกสารประเภทโอนสินค้า');
    }
    if (CP.isCashPurchase(resolvedSysDocType) && !vendorId) vendorId = await CP.defaultCashVendor(client, resolvedDocId);
    if (['10', '11', '12', '13', '14', '15', '16', '20', '25'].includes(resolvedSysDocType) && !vendorId) {
        throw new Error('กรุณาระบุผู้ขาย สำหรับเอกสารประเภทนี้');
    }
    if (resolvedSysDocType === '11' && !refNo) {
        throw new Error('กรุณาระบุเลขที่ใบกำกับสินค้าผู้ขาย สำหรับเอกสารประเภทรับสินค้า+ตั้งหนี้อัตโนมัติ');
    }
    if (CP.isCashPurchase(resolvedSysDocType) && CP.taxKindOf(cashSale?.header) === 'FULL' && !refNo) {
        throw Object.assign(new Error('กรุณาระบุเลขที่ใบกำกับภาษีของผู้ขาย (ใบกำกับภาษีเต็มรูป)'), { status: 400 });
    }
    if (resolvedSysDocType === CASH_SALE_TYPE && !customerId) customerId = await defaultCashCustomer(client, resolvedDocId);
    if (['30', '31', '32', '33', '35', '40', '45'].includes(resolvedSysDocType) && !customerId) {
        throw new Error('กรุณาระบุลูกค้า สำหรับเอกสารประเภทนี้');
    }
    // '15'/'35' (คืนสินค้าผู้ขาย/รับคืนจากลูกค้า) — บังคับอ้างอิงเอกสารต้นฉบับ (GRN/DLN) เสมอ เพื่อติดตามจำนวนคืน
    // บางส่วน (partial return) แตกต่างจาก '20'/'25'/'40'/'45' ที่เป็นเอกสารอิสระ (stand-alone เหมือน '11'/'31')
    if (['15', '35'].includes(resolvedSysDocType)) {
        if (!refImTransactionId) {
            throw new Error('กรุณาระบุเอกสารต้นฉบับที่จะคืน สำหรับเอกสารประเภทนี้');
        }
        const refFamily = resolvedSysDocType === '15' ? ['10', '11', '12', '14'] : ['30', '31', '32', '33'];
        const refStatuses = resolvedSysDocType === '15' ? ['Posted', 'Received'] : ['Posted', 'Delivered'];
        const refRes = await client.query(`
            SELECT t.vendor_id, t.customer_id, t.status, d.sys_doc_type FROM im_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1
        `, [refImTransactionId]);
        if (refRes.rows.length === 0) throw new Error('ไม่พบเอกสารต้นฉบับที่อ้างอิง');
        const refRow = refRes.rows[0];
        if (!refFamily.includes(refRow.sys_doc_type) || !refStatuses.includes(refRow.status)) {
            throw new Error('เอกสารต้นฉบับที่อ้างอิงต้องเป็นเอกสารรับ/ส่งสินค้าที่ Post แล้วในกลุ่มเดียวกันเท่านั้น');
        }
        if (resolvedSysDocType === '15' && Number(refRow.vendor_id) !== Number(vendorId)) {
            throw new Error('ผู้ขายของเอกสารคืนสินค้าต้องตรงกับผู้ขายของเอกสารต้นฉบับ');
        }
        if (resolvedSysDocType === '35' && Number(refRow.customer_id) !== Number(customerId)) {
            throw new Error('ลูกค้าของเอกสารรับคืนสินค้าต้องตรงกับลูกค้าของเอกสารต้นฉบับ');
        }
    }

    // '16' (คืนสินค้าฝากขาย, 2026-12-03) — ต้องอ้างอิงใบรับฝากขาย ('13') ที่โพสต์แล้วของผู้ฝากขายรายเดียวกัน
    if (resolvedSysDocType === '16') {
        if (!refImTransactionId) throw new Error('กรุณาระบุใบรับฝากขายที่จะคืน');
        const ref = (await client.query(`
            SELECT t.vendor_id, t.status, d.sys_doc_type FROM im_transaction t
              JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1`, [refImTransactionId])).rows[0];
        if (!ref || ref.sys_doc_type !== '13' || ref.status !== 'Posted') throw new Error('เอกสารที่อ้างอิงต้องเป็นใบรับฝากขายที่โพสต์แล้ว');
        if (Number(ref.vendor_id) !== Number(vendorId)) throw new Error('ผู้ฝากขายของใบคืนต้องตรงกับใบรับฝากขาย');
    }

    let vendorCode = null, vendorNameTh = null;
    if (vendorId) {
        const vendorRes = await client.query(`SELECT vendor_code, vendor_name_th FROM ap_vendor WHERE id = $1`, [vendorId]);
        if (vendorRes.rows.length === 0) throw new Error('ไม่พบผู้ขายที่ระบุ');
        vendorCode = vendorRes.rows[0].vendor_code;
        vendorNameTh = vendorRes.rows[0].vendor_name_th;
    }

    let customerCode = null, customerNameTh = null;
    if (customerId) {
        const customerRes = await client.query(`SELECT customer_code, customer_name_th FROM ar_customer WHERE id = $1`, [customerId]);
        if (customerRes.rows.length === 0) throw new Error('ไม่พบลูกค้าที่ระบุ');
        customerCode = customerRes.rows[0].customer_code;
        customerNameTh = customerRes.rows[0].customer_name_th;
    }

    const periodRes = await client.query(
        `SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' AND im_status != 'CLOSED' LIMIT 1`,
        [docDate]
    );
    if (periodRes.rows.length === 0) throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่เอกสาร ${docDate}`);
    const periodId = periodRes.rows[0].id;

    let finalDocNo = docNo;
    if (!finalDocNo || finalDocNo === 'AUTO') {
        finalDocNo = await generateDocNo(client, resolvedDocId, docDate, branchId);
        if (!finalDocNo) throw new Error('Auto numbering failed or manual doc_no required');
    }

    if (!lines || lines.length === 0) throw new Error('ต้องมีรายการนับสต็อกอย่างน้อย 1 รายการ');

    // '13' (รับฝากขาย/Consignment) — บังคับ FIFO/SPECIFIC เท่านั้น เพื่อไม่ให้ต้นทุนสินค้าฝากขายไปปนกับต้นทุนเฉลี่ย
    // (AVG) ของสินค้าของเราเอง ซึ่งจะทำให้แยกไม่ออกว่าหน่วยที่ขายไปเป็นของฝากขายหรือของเราตอนทำ Settlement ภายหลัง
    if (resolvedSysDocType === '13') {
        const itemIds = [...new Set(lines.map(l => l.item_id))];
        const itemsRes = await client.query(
            `SELECT id, item_code, costing_method FROM im_item WHERE id = ANY($1::int[])`, [itemIds]
        );
        const badItem = itemsRes.rows.find(it => !['FIFO', 'SPECIFIC'].includes(it.costing_method));
        if (badItem) {
            throw new Error(`สินค้าฝากขายต้องใช้วิธีคิดต้นทุนแบบ FIFO หรือ Specific เท่านั้น (${badItem.item_code} ใช้ ${badItem.costing_method})`);
        }
    }

    // อ้างอิงใบสั่งผลิต/ใบสั่งซื้อ/ใบสั่งขายที่มีมิติ — ใช้มิติของเอกสารต้นทางเสมอ (แก้ที่เอกสาร IM ไม่ได้)
    {
        const md = await refDims(client, { refMoId, refPoId, refSoId });
        if (md) ({ dim1_id: dim1Id, dim2_id: dim2Id, dim3_id: dim3Id, dim4_id: dim4Id, dim5_id: dim5Id } = md);
    }

    const hRes = await client.query(`
        INSERT INTO im_transaction
        (doc_id, doc_no, doc_code, doc_date, period_id, warehouse_id, to_warehouse_id,
         vendor_id, vendor_code, vendor_name_th, customer_id, customer_code, customer_name_th,
         ref_no, ref_doc_id, ref_doc_no, ref_im_transaction_id, ref_po_id, ref_so_id, description, status,
         currency_id, currency_code, exchange_rate,
         dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, branch_id, created_by, ref_mo_id, customer_po_no, customer_po_date)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34)
        RETURNING id
    `, [
        resolvedDocId, finalDocNo, resolvedDocCode, docDate, periodId, warehouseId, toWarehouseId || null,
        vendorId || null, vendorCode, vendorNameTh, customerId || null, customerCode, customerNameTh,
        refNo || null, refDocId || null, refDocNo || null, refImTransactionId || null, refPoId || null, refSoId || null, description || null, 'Draft',
        currencyId || null, currencyCode || await getBaseCurrencyCode(client), exchangeRate || 1,
        dim1Id || null, dim2Id || null, dim3Id || null, dim4Id || null, dim5Id || null,
        branchId || null, createdBy || null, refMoId || null,
        (customerPoNo || '').trim() || null, customerPoDate || null,
    ]);
    const newHeaderId = hRes.rows[0].id;
    if (priceIncludesVat === true) {
        await client.query(`UPDATE im_transaction SET price_includes_vat = true WHERE id = $1`, [newHeaderId]);
    }
    if (vendorInvoiceDate) {
        await client.query(`UPDATE im_transaction SET vendor_invoice_date = $1 WHERE id = $2`, [vendorInvoiceDate, newHeaderId]);
    }
    if (Number(billDiscountPercent) || Number(cashDiscountAmount)) {
        await client.query(`UPDATE im_transaction SET bill_discount_percent = $1, cash_discount_amount = $2 WHERE id = $3`,
            [Number(billDiscountPercent) || 0, Number(cashDiscountAmount) || 0, newHeaderId]);
    }

    // unit_cost (LC) เก็บค่าที่ตีมูลค่าสต็อก/โพสต์ GL จริงเสมอ — ถ้าผู้ใช้กรอกราคาเป็นสกุลเงินต่างประเทศ
    // (unit_cost_fc) ให้แปลงเป็นบาทด้วย exchange_rate ของเอกสารนี้ตรงนี้ที่เดียว ส่วนที่เหลือทั้งหมด (FIFO/ถัวเฉลี่ย/
    // GL posting/รายงาน) ไม่ต้องรู้จักสกุลเงินต่างประเทศเลย (ดู plan: "แปลงตอนกรอก ไม่ใช่เก็บเป็น FC ตลอดสาย")
    const rate = Number(exchangeRate) || 1;
    await ensureImLineGlColumns(client);
    // หน่วยในเอกสาร → หน่วยหลัก (ตรวจราคา/ส่วนลด/วงเงินทำตามหน่วยในเอกสารไปแล้วก่อนหน้านี้)
    await normalizeImLines(client, resolvedSysDocType, lines);
    let lineNo = 1;
    for (const d of lines) {
        // ราคาที่กรอกในสกุลเงินเอกสาร → ต้นทุนต่อหน่วย LC ก่อนส่วนลด ก่อน VAT
        const unitCost = d.unit_cost_fc != null ? imUnitCostLc(d, d.unit_cost_fc, priceIncludesVat, rate) : (d.unit_cost ?? null);
        await client.query(`
            INSERT INTO im_transaction_detail
            (header_id, line_no, item_id, item_code, item_name, location_id, to_location_id, lot_no, serial_no, uom_id,
             system_qty, counted_qty, unit_cost, unit_cost_fc, unit_price, vat_type, vat_rate, ref_im_transaction_detail_id, ref_po_detail_id, ref_so_detail_id, description, is_free,
             ref_mo_component_detail_id, ref_mo_output_detail_id, mo_actual_unit_cost, mo_applied_overhead_unit_cost, discount_percent,
             gl_account_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id,
             discount_text, line_discount_amount, bill_discount_amount, discount_amount, net_unit_price,
             uom_qty, conversion_factor, uom_unit_cost, uom_unit_cost_fc, uom_unit_price, uom_net_unit_price,
             uom_billed_unit_cost, uom_billed_unit_cost_fc, mo_over_reason)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47)
        `, [
            newHeaderId, lineNo++, d.item_id, d.item_code || null, d.item_name || null,
            d.location_id || null, d.to_location_id || null, d.lot_no || null, d.serial_no || null, d.uom_id || null,
            d.system_qty ?? 0, d.counted_qty ?? 0, unitCost, d.unit_cost_fc ?? null, d.unit_price ?? null,
            d.vat_type || null, d.vat_rate ?? null,
            d.ref_im_transaction_detail_id || null, d.ref_po_detail_id || null, d.ref_so_detail_id || null, d.description || null, d.is_free === true,
            d.ref_mo_component_detail_id || null, d.ref_mo_output_detail_id || null, d.mo_actual_unit_cost ?? null,
            d.mo_applied_overhead_unit_cost ?? null, Number(d.discount_percent) || 0,
            Number(d.gl_account_id) || null, ...detailDimParams(d), ...salesDiscountParams(d), ...lineUomParams(d),
            (d.mo_over_reason || '').trim() || null,
        ]);
    }

    await markNonStockLines(client, newHeaderId);
    await LOT.saveLineLotDates(client, newHeaderId, lines);
    await LOT.assertLotsOnLines(client, newHeaderId, resolvedSysDocType);
    await SER.saveLineSerials(client, newHeaderId, lines);
    await SER.assertSerialsOnLines(client, newHeaderId, resolvedSysDocType);

    // พนักงานขาย — บันทึกก่อน Post เพื่อให้ใบแจ้งหนี้ AR อัตโนมัติคัดลอกไปได้
    await saveImSalespersons(client, newHeaderId, salespersons);
    await saveImAdvances(client, newHeaderId, advances);
    await saveImCashSale(client, newHeaderId, cashSale);
    await saveImCreditTerm(client, newHeaderId, cashSale?.header);
    await saveImLineFooter(client, newHeaderId, cashSale?.header);
    await saveImReturnReason(client, newHeaderId, cashSale?.header); // ก่อน Post — ใบลดหนี้ AR คัดลอกเหตุผลไป
    await saveImPoReturnReason(client, newHeaderId, cashSale?.header); // ส่งคืน/ลดหนี้ผู้ขาย ('15'/'20') — ใบลดหนี้ AP คัดลอกตอน Post
    await saveImInspection(client, newHeaderId, cashSale?.header, lines, createdBy); // ผลตรวจรับ ('10'/'11'/'12'/'14') — utils/poInspection.js

    if ((action || 'Post') === 'Post') {
        const headerForPost = {
            doc_id: resolvedDocId, doc_code: resolvedDocCode, doc_date: docDate, warehouse_id: warehouseId, to_warehouse_id: toWarehouseId || null,
            vendor_id: vendorId || null, customer_id: customerId || null,
            ref_no: refNo, description, vendor_invoice_date: vendorInvoiceDate || null,
            customer_po_no: customerPoNo || null, customer_po_date: customerPoDate || null,
            currency_id: currencyId || null, currency_code: currencyCode || await getBaseCurrencyCode(client), exchange_rate: exchangeRate || 1,
            dim1_id: dim1Id, dim2_id: dim2Id, dim3_id: dim3Id, dim4_id: dim4Id, dim5_id: dim5Id,
            branch_id: branchId, created_by: createdBy, updated_by: createdBy,
            gl_doc_no: glDocNo || null, ref_mo_id: refMoId || null, price_includes_vat: priceIncludesVat === true,
            ref_im_transaction_id: refImTransactionId || null,
            // ใบสั่งซื้อ / ใบสั่งขายที่อ้างอิง — ใบตั้งหนี้ AP / ใบแจ้งหนี้ AR อัตโนมัติใช้อ้าง PO/SO และเครดิตเทอมของ PO
            // (ทางแก้ไขแล้วโพสต์ใช้แถวจากฐานข้อมูลซึ่งมีอยู่แล้ว — ทางสร้างแล้วโพสต์ทันทีต้องส่งเอง, H2 2026-12-27)
            ref_po_id: refPoId || null, ref_so_id: refSoId || null,
            lot_ctx: lotCtx,
        };
        await postDetailLines(client, newHeaderId, headerForPost, finalDocNo);
    }

    return newHeaderId;
};

// ยืนยันส่งล็อตใกล้หมดอายุ: body.confirm_near_expiry + ผู้ใช้มีสิทธิ์อนุมัติในเมนูเอกสารสินค้า (developer ได้เสมอ)
const lotCtxOf = async (req) => {
    let canConfirm = false;
    try {
        const { loadUser } = require('../../middlewares/permMiddleware');
        const u = req.authUser ? await loadUser(req.dbPool, req.header('X-Database-Name'), req.authUser.id) : null;
        canConfirm = !!u && (u.type === 'developer' || !!u.perms.get('ImTransactionScreen')?.approve);
    } catch (e) { canConfirm = false; }
    return { confirmNearExpiry: req.body?.confirm_near_expiry === true, canConfirm, userName: req.headers.username || null,
        confirmBackdate: req.body?.confirm_backdate === true }; // ยืนยันโพสต์ย้อนวันที่ (utils/imBackdate.js)
};

const createTransaction = async (req, res) => {
    const { header, details, action } = req.body;
    await ensureImSalesperson(req.dbPool);
    await ensureCreditSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImTransactionTable(client);
        await applySalesDiscountFields(client, header.doc_id, header, details);
        {
            const sdt = (await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id = $1`, [header.doc_id])).rows[0]?.sys_doc_type || '';
            const customerId = header.customer_id || (sdt === CASH_SALE_TYPE ? await defaultCashCustomer(client, header.doc_id) : null);
            if (CP.isCashPurchase(sdt)) CP.normalizeCashPurchaseLines(header, details);
            await assertSalesPrices(client, { sysDocType: sdt, userName: req.headers.username, customerId, docDate: header.doc_date,
                currencyCode: header.currency_code, priceIncludesVat: header.price_includes_vat, lines: details });
        }
        // เอกสารใหม่ยังไม่มีคำขออนุมัติ — เกินวงเงินต้องบันทึกร่างแล้วขออนุมัติก่อน
        if ((action || 'Post') === 'Post') {
            await checkImCreditForPost(client, { docId: header.doc_id, customerId: header.customer_id, details, id: 0, row: null, exchangeRate: header.exchange_rate,
                priceIncludesVat: header.price_includes_vat });
        }

        const newHeaderId = await insertAndPostAdjustment(client, {
            docId: header.doc_id, docNo: header.doc_no, docDate: header.doc_date,
            warehouseId: header.warehouse_id, toWarehouseId: header.to_warehouse_id, vendorId: header.vendor_id,
            customerId: header.customer_id,
            refNo: header.ref_no, refDocId: header.ref_doc_id, refDocNo: header.ref_doc_no,
            refImTransactionId: header.ref_im_transaction_id, refPoId: header.ref_po_id, refSoId: header.ref_so_id,
            refMoId: header.ref_mo_id,
            description: header.description,
            currencyId: header.currency_id, currencyCode: header.currency_code, exchangeRate: header.exchange_rate,
            dim1Id: header.dim1_id, dim2Id: header.dim2_id, dim3Id: header.dim3_id,
            dim4Id: header.dim4_id, dim5Id: header.dim5_id,
            branchId: header.branch_id, createdBy: header.created_by,
            customerPoNo: header.customer_po_no, customerPoDate: header.customer_po_date,
            lines: details, action, salespersons: req.body.salespersons, priceIncludesVat: header.price_includes_vat === true,
            advances: req.body.advances, vendorInvoiceDate: header.vendor_invoice_date || null,
            billDiscountPercent: header.bill_discount_percent, cashDiscountAmount: header.cash_discount_amount,
            cashSale: { header, payments: req.body.payments, whts: req.body.whts },
            lotCtx: await lotCtxOf(req),
        });

        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, newHeaderId);
        res.status(201).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error('Error creating im_transaction:', error);
        sendImError(res, error);
    } finally { client.release(); }
};

// --- 1b. เบิกวัตถุดิบเข้าผลิต ('90') จากหน้าเบิกวัตถุดิบ MO (user 2026-12-04, MO ส่วนที่ 2)
// body: { mo_id, doc_id, doc_date, description, created_by,
//         lines: [{ ref_mo_component_detail_id, qty (หน่วยของบรรทัดส่วนประกอบ), source (ล็อต/ตำแหน่ง — ว่าง = อัตโนมัติ), over_reason }] }
// ระบบแบ่งจำนวนลงล็อต/ตำแหน่งที่มีของ (utils/moIssueAlloc) — เบิกเกินคงเหลือตามแผนต้องมีเหตุผล (ตรวจใน postDetailLines)
const createMoIssue = async (req, res) => {
    const { mo_id, doc_id, doc_date, lines, description, created_by } = req.body;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImTransactionTable(client);
        if (!mo_id) throw Object.assign(new Error('กรุณาระบุใบสั่งผลิตที่อ้างอิง'), { status: 400 });
        const mo = (await client.query(`SELECT * FROM mo_header WHERE id = $1 FOR UPDATE`, [mo_id])).rows[0];
        if (!mo) throw Object.assign(new Error('ไม่พบใบสั่งผลิตที่อ้างอิง'), { status: 404 });
        if (!['Released', 'InProgress', 'Completed'].includes(mo.status)) {
            throw Object.assign(new Error('ใบสั่งผลิตต้องอยู่สถานะ ปล่อยแล้ว / กำลังผลิต / ผลิตครบแล้ว จึงจะเบิกวัตถุดิบได้'), { status: 400 });
        }
        const { buildIssueLines } = require('../../utils/moIssueAlloc');
        const built = [];
        for (const l of lines || []) {
            const qty = Number(l.qty) || 0;
            if (!l.ref_mo_component_detail_id || qty <= 0) continue;
            const comp = (await client.query(`SELECT * FROM mo_component_detail WHERE id = $1 AND header_id = $2`, [l.ref_mo_component_detail_id, mo_id])).rows[0];
            if (!comp) throw Object.assign(new Error('ไม่พบรายการส่วนประกอบของใบสั่งผลิตที่อ้างอิง'), { status: 400 });
            built.push(...await buildIssueLines(client, {
                warehouseId: mo.warehouse_id, comp, qty, source: l.source || null, overReason: (l.over_reason || '').trim() || null,
            }));
        }
        if (built.length === 0) throw Object.assign(new Error('กรุณาระบุจำนวนที่จะเบิกอย่างน้อย 1 รายการ'), { status: 400 });
        const newHeaderId = await insertAndPostAdjustment(client, {
            docId: doc_id || null, sysDocType: '90', docNo: 'AUTO', docDate: doc_date || todayYmd(), warehouseId: mo.warehouse_id,
            refMoId: mo.id, description: description || `เบิกวัตถุดิบเข้าผลิต ${mo.doc_no}`, createdBy: created_by || req.headers.username || null,
            lines: built, action: 'Post',
        });
        await client.query('COMMIT');
        res.status(201).json(await fetchRowById(req.dbPool, newHeaderId));
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error('Error creating MO issue:', error);
        sendImError(res, error);
    } finally { client.release(); }
};

// --- 1c. Create + Post a Manufacturing Receipt ('95') — คำนวณ unit_cost ให้อัตโนมัติจากนโยบายต้นทุนของ MO เอง
// (ดู computeMoReceiptUnitCost ใน moHeaderController.js) — MO Receipt ไม่มีราคาที่ผู้ใช้กรอกเองเลย
// ต่อบรรทัด: { ref_mo_output_detail_id, qty (หน่วยของบรรทัดผลผลิต), lot_no, over_reason } — รับเกินแผนต้องมีเหตุผล
// ใบสั่งผลิตแบบเบิกอัตโนมัติตามสูตร (BACKFLUSH, user 2026-12-04 ข้อ 1): สร้างใบเบิก ('90') ตัดวัตถุดิบตามสัดส่วนที่รับก่อน
// ในรายการเดียวกัน (moShopFloorController.planBackflush) วัตถุดิบไม่พอ = รับไม่ได้ทั้งใบ
const createMoReceipt = async (req, res) => {
    const { mo_id, doc_id, doc_no, doc_date, lines, description, created_by } = req.body;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImTransactionTable(client);

        if (!mo_id) throw Object.assign(new Error('กรุณาระบุใบสั่งผลิตที่อ้างอิง'), { status: 400 });
        const moRes = await client.query(`SELECT * FROM mo_header WHERE id = $1 FOR UPDATE`, [mo_id]);
        if (moRes.rows.length === 0) throw Object.assign(new Error('ไม่พบใบสั่งผลิตที่อ้างอิง'), { status: 404 });
        const mo = moRes.rows[0];
        if (!['Released', 'InProgress', 'Completed'].includes(mo.status)) {
            throw Object.assign(new Error('ใบสั่งผลิตต้องอยู่สถานะ ปล่อยแล้ว / กำลังผลิต / ผลิตครบแล้ว จึงจะรับสินค้าเข้าคลังได้'), { status: 400 });
        }
        if (!lines || lines.length === 0) throw Object.assign(new Error('ไม่มีรายการที่จะรับเข้าคลัง'), { status: 400 });
        const date = doc_date || todayYmd();

        const { computeMoReceiptUnitCost } = require('../mo/moHeaderController');
        const SF = require('../mo/moShopFloorController');
        const receipt = [];
        for (const l of lines) {
            const qty = Number(l.qty) || 0;
            if (!l.ref_mo_output_detail_id || qty <= 0) continue;
            const outputDetail = (await client.query(`SELECT * FROM mo_output_detail WHERE id = $1 AND header_id = $2`, [l.ref_mo_output_detail_id, mo_id])).rows[0];
            if (!outputDetail) throw Object.assign(new Error('ไม่พบรายการผลผลิตของใบสั่งผลิตที่อ้างอิง'), { status: 400 });
            const item = (await client.query(`SELECT item_code, is_lot_tracked FROM im_item WHERE id = $1`, [outputDetail.output_item_id])).rows[0];
            const lotNo = (l.lot_no || '').trim() || null;
            if (item?.is_lot_tracked && !lotNo) throw Object.assign(new Error(`กรุณาระบุล็อตของ ${item.item_code} (สินค้าติดตามล็อต)`), { status: 400 });
            receipt.push({ output: outputDetail, qty, lotNo, overReason: (l.over_reason || '').trim() || null });
        }
        if (receipt.length === 0) throw Object.assign(new Error('ไม่มีรายการที่จะรับเข้าคลัง'), { status: 400 });

        // Backflush — ตัดวัตถุดิบก่อน (ต้นทุนวัตถุดิบเข้า WIP ก่อนคิดต้นทุนรับ)
        let materialBasis = null;
        let backflushId = null;
        if (mo.issue_method === 'BACKFLUSH') {
            const plan = await SF.planBackflush(client, mo, receipt);
            const reason = receipt.map((r) => r.overReason).filter(Boolean).join(' / ') || null;
            const { buildIssueLines } = require('../../utils/moIssueAlloc');
            const issueLines = [];
            const shorts = [];
            for (const p of plan.comps) {
                if (p.qty <= 0.000001) continue;
                try {
                    issueLines.push(...await buildIssueLines(client, {
                        warehouseId: mo.warehouse_id, comp: p.comp, qty: p.qty,
                        overReason: p.over ? (reason ? `รับเกินแผน: ${reason}` : null) : null,
                    }));
                } catch (e) {
                    if (e.code !== 'SHORT') throw e;
                    shorts.push(e.item_code);
                }
            }
            if (shorts.length) {
                throw Object.assign(new Error(`วัตถุดิบไม่พอสำหรับตัดอัตโนมัติตามสูตร รับสินค้าผลิตไม่ได้: ${shorts.join(', ')}`), { status: 400, code: 'BACKFLUSH_SHORT' });
            }
            if (issueLines.length) {
                backflushId = await insertAndPostAdjustment(client, {
                    sysDocType: '90', docNo: 'AUTO', docDate: date, warehouseId: mo.warehouse_id, refMoId: mo.id,
                    description: `เบิกอัตโนมัติตามสูตร (Backflush) ${mo.doc_no}`, createdBy: created_by || null,
                    lines: issueLines, action: 'Post',
                });
            }
            materialBasis = SF.backflushMaterialBasis(await SF.postedMaterial(client, mo.id), plan.ratioAfter);
        }

        const builtLines = [];
        for (const r of receipt) {
            const outputDetail = r.output;
            const { unitCost, actualUnitCost, appliedOverheadUnitCost } = await computeMoReceiptUnitCost(client, { moHeader: mo, outputDetail, materialBasis });
            const balRes = await client.query(
                `SELECT qty_on_hand FROM im_stock_balance WHERE ${STOCK_BALANCE_KEY}`,
                [outputDetail.output_item_id, mo.warehouse_id, null, r.lotNo]
            );
            const systemQty = balRes.rows.length ? Number(balRes.rows[0].qty_on_hand) : 0;
            // จำนวนที่รับเป็นหน่วยของบรรทัดผลผลิต MO — ต้นทุนที่คำนวณเป็นต่อหน่วยหลัก ส่ง unit_cost เป็นต่อหน่วยในเอกสาร
            // (normalizeImLines หารกลับด้วยอัตราจริง) ส่วน mo_actual/applied_overhead เก็บต่อหน่วยหลักตรง ๆ
            const u = await resolveOrderLineUom(client, outputDetail.output_item_id, outputDetail.uom_id, r.qty, 'PRODUCTION');
            const eff = u.qty > 0 ? u.base_qty / u.qty : 1;
            builtLines.push({
                item_id: outputDetail.output_item_id, item_code: outputDetail.item_code, item_name: outputDetail.item_name,
                uom_id: outputDetail.uom_id, uom_qty: u.qty, system_qty: systemQty, counted_qty: systemQty + u.base_qty, unit_cost: unitCost * eff,
                lot_no: r.lotNo, mo_over_reason: r.overReason,
                ref_mo_output_detail_id: outputDetail.id,
                mo_actual_unit_cost: mo.costing_method === 'STANDARD' ? actualUnitCost : null,
                mo_applied_overhead_unit_cost: appliedOverheadUnitCost || null,
            });
        }

        const newHeaderId = await insertAndPostAdjustment(client, {
            docId: doc_id, docNo: doc_no, docDate: date, warehouseId: mo.warehouse_id,
            refMoId: mo_id, description: description || null, createdBy: created_by || null,
            lines: builtLines, action: 'Post',
        });
        if (backflushId) {
            await client.query(`UPDATE im_transaction SET description = description || ' — ' || (SELECT doc_no FROM im_transaction WHERE id = $1) WHERE id = $2`,
                [newHeaderId, backflushId]);
        }

        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, newHeaderId);
        res.status(201).json({ ...full, backflush_transaction_id: backflushId });
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error('Error creating MO receipt:', error);
        sendImError(res, error);
    } finally { client.release(); }
};

// --- 2. Update Transaction (Draft only) ---
const updateTransaction = async (req, res) => {
    const { id } = req.params;
    const { header, details } = req.body;
    await ensureImSalesperson(req.dbPool);
    await ensureCreditSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const existing = await client.query(`
            SELECT t.status, t.exchange_rate, t.credit_status, to_jsonb(t)->>'pay_status' AS pay_status, t.price_includes_vat, t.doc_id, d.sys_doc_type FROM im_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id=$1
        `, [id]);
        if (existing.rows.length === 0) throw new Error('Not found');
        if (existing.rows[0].credit_status === 'Pending') {
            const e = new Error('เอกสารนี้อยู่ระหว่างรออนุมัติเกินวงเงินเครดิต — ถอนคำขอก่อนแก้ไข');
            e.status = 400; throw e;
        }
        if (existing.rows[0].pay_status === 'Pending') {
            const e = new Error('เอกสารนี้อยู่ระหว่างรออนุมัติจ่าย — ถอนคำขอก่อนแก้ไข');
            e.status = 400; throw e;
        }

        // '12' (รับสินค้า รอตั้งหนี้) ที่อยู่สถานะ Received: แก้ได้แค่เลขที่ใบกำกับ + billed cost รายบรรทัด — ไม่แตะ
        // จำนวน/สินค้า/คลัง เพราะรับของจริงไปแล้ว ไม่ใช่ flow เดียวกับการแก้ไข Draft ทั่วไป จึงแยก branch ต่างหาก
        // billed_unit_cost (LC) คำนวณจาก billed_unit_cost_fc * exchange_rate ของเอกสารนี้ (ตรึงไว้ตั้งแต่ตอนสร้าง
        // GRN เดิม — ใบกำกับจริงมาทีหลังแต่เป็นสกุลเงิน/อัตราเดียวกับตอนรับของเสมอ)
        if (existing.rows[0].status === 'Received' && existing.rows[0].sys_doc_type === '12') {
            const billedRate = Number(existing.rows[0].exchange_rate) || 1;
            // ราคารวม VAT เปลี่ยนได้ตอนตั้งหนี้ตามรูปแบบของใบกำกับจริง (ราคาตอนรับ/ต้นทุนสต็อกไม่คำนวณใหม่)
            const billedIncl = header.price_includes_vat != null ? header.price_includes_vat === true : existing.rows[0].price_includes_vat === true;
            await client.query(`UPDATE im_transaction SET ref_no=$1, updated_by=$2, updated_at=NOW(), vendor_invoice_date=$4, price_includes_vat=$5 WHERE id=$3`,
                [header.ref_no || null, header.updated_by || null, id, header.vendor_invoice_date || null, billedIncl]);
            for (const d of details || []) {
                if (!d.id) continue;
                const cur = (await client.query(`SELECT vat_type, vat_rate, discount_percent, qty, counted_qty, system_qty, uom_qty, conversion_factor
                    FROM im_transaction_detail WHERE id=$1 AND header_id=$2`, [d.id, id])).rows[0];
                if (!cur) continue;
                const line = { ...cur, ...(d.discount_percent != null ? { discount_percent: d.discount_percent } : {}) };
                // ราคาที่ส่งมาเป็นต่อหน่วยในเอกสาร → ต่อหน่วยหลัก (เก็บค่าที่กรอกไว้ที่ uom_billed_*)
                const baseFc = toBasePrice(cur, d.billed_unit_cost_fc);
                const billedUnitCost = baseFc != null ? imUnitCostLc(line, baseFc, billedIncl, billedRate) : toBasePrice(cur, d.billed_unit_cost);
                await client.query(
                    `UPDATE im_transaction_detail SET billed_unit_cost=$1, billed_unit_cost_fc=$2, discount_percent=$5,
                        uom_billed_unit_cost=$6, uom_billed_unit_cost_fc=$7 WHERE id=$3 AND header_id=$4`,
                    [billedUnitCost, baseFc, d.id, id, Number(line.discount_percent) || 0,
                     billedUnitCost != null ? billedUnitCost * lineEffFactor(cur) : null, d.billed_unit_cost_fc ?? null]
                );
            }
            await saveImAdvances(client, id, req.body.advances);
            await client.query('COMMIT');
            const full = await fetchRowById(req.dbPool, id);
            return res.status(200).json(full);
        }

        // '32' (ส่งสินค้า รอตั้งหนี้) ที่อยู่สถานะ Delivered: แก้ได้แค่เลขที่อ้างอิง + ราคาขายรายบรรทัด — ไม่แตะ
        // จำนวน/สินค้า/คลัง เพราะส่งของจริงไปแล้ว ต้นทุนขายก็ Post ไปแล้วตอน Post IM — มิเรอร์ branch ของ '12'/Received
        if (existing.rows[0].status === 'Delivered' && existing.rows[0].sys_doc_type === '32') {
            const dbLines = (await client.query(`SELECT dt.*, t.customer_id, t.doc_date::text AS h_doc_date, t.currency_code AS h_currency_code
                FROM im_transaction_detail dt JOIN im_transaction t ON t.id = dt.header_id WHERE dt.header_id = $1`, [id])).rows;
            const priceOf = new Map((details || []).filter(d => d.id).map(d => [Number(d.id), d.unit_price]));
            await assertSalesPrices(client, { sysDocType: '32', userName: req.headers.username, customerId: dbLines[0]?.customer_id,
                docDate: dbLines[0]?.h_doc_date, currencyCode: dbLines[0]?.h_currency_code, priceIncludesVat: existing.rows[0].price_includes_vat,
                lines: dbLines.filter(d => priceOf.has(Number(d.id))).map(d => ({ ...d, unit_price: priceOf.get(Number(d.id)) })) });
            await client.query(`UPDATE im_transaction SET ref_no=$1, updated_by=$2, updated_at=NOW(), customer_po_no=$4, customer_po_date=$5 WHERE id=$3`,
                [header.ref_no || null, header.updated_by || null, id, (header.customer_po_no || '').trim() || null, header.customer_po_date || null]);
            for (const d of details || []) {
                if (!d.id) continue;
                const row = dbLines.find(x => Number(x.id) === Number(d.id));
                if (!row) continue;
                await client.query(
                    `UPDATE im_transaction_detail SET unit_price=$1, uom_unit_price=$4 WHERE id=$2 AND header_id=$3`,
                    [toBasePrice(row, d.unit_price), d.id, id, d.unit_price ?? null]
                );
            }
            await resaveSalesDiscounts(client, id, details, header);
            await saveImCreditTerm(client, id, header);
            await saveImLineFooter(client, id, header);
            await saveImSalespersons(client, id, req.body.salespersons);
            await saveImAdvances(client, id, req.body.advances);
            await client.query('COMMIT');
            const full = await fetchRowById(req.dbPool, id);
            return res.status(200).json(full);
        }

        if (existing.rows[0].status !== 'Draft') throw new Error('แก้ไขได้เฉพาะเอกสาร Draft เท่านั้น');
        if (existing.rows[0].sys_doc_type === '70' && !header.to_warehouse_id) {
            throw new Error('กรุณาระบุคลังปลายทาง (to_warehouse_id) สำหรับเอกสารประเภทโอนสินค้า');
        }
        if (CP.isCashPurchase(existing.rows[0].sys_doc_type)) {
            if (!header.vendor_id) header.vendor_id = await CP.defaultCashVendor(client, existing.rows[0].doc_id);
            if (CP.taxKindOf(header) === 'FULL' && !header.ref_no) throw Object.assign(new Error('กรุณาระบุเลขที่ใบกำกับภาษีของผู้ขาย (ใบกำกับภาษีเต็มรูป)'), { status: 400 });
            CP.normalizeCashPurchaseLines(header, details);
        }
        if (existing.rows[0].sys_doc_type === '16') {
            throw Object.assign(new Error('ใบคืนสินค้าฝากขายแก้ไขไม่ได้ — ถอย/ยกเลิกแล้วสร้างใหม่ที่หน้าตั้งหนี้สินค้าฝากขาย'), { status: 400 });
        }
        if (['10', '11', '12', '13', '14', '15', '20', '25'].includes(existing.rows[0].sys_doc_type) && !header.vendor_id) {
            throw new Error('กรุณาระบุผู้ขาย สำหรับเอกสารประเภทนี้');
        }
        if (existing.rows[0].sys_doc_type === '11' && !header.ref_no) {
            throw new Error('กรุณาระบุเลขที่ใบกำกับสินค้าผู้ขาย สำหรับเอกสารประเภทรับสินค้า+ตั้งหนี้อัตโนมัติ');
        }
        if (existing.rows[0].sys_doc_type === CASH_SALE_TYPE && !header.customer_id) {
            header.customer_id = await defaultCashCustomer(client, existing.rows[0].doc_id);
        }
        if (['30', '31', '32', '33', '35', '40', '45'].includes(existing.rows[0].sys_doc_type) && !header.customer_id) {
            throw new Error('กรุณาระบุลูกค้า สำหรับเอกสารประเภทนี้');
        }
        await assertSalesPrices(client, { sysDocType: existing.rows[0].sys_doc_type, userName: req.headers.username, customerId: header.customer_id,
            docDate: header.doc_date, currencyCode: header.currency_code, priceIncludesVat: header.price_includes_vat, lines: details });
        if (['15', '35'].includes(existing.rows[0].sys_doc_type)) {
            const sysType = existing.rows[0].sys_doc_type;
            if (!header.ref_im_transaction_id) {
                throw new Error('กรุณาระบุเอกสารต้นฉบับที่จะคืน สำหรับเอกสารประเภทนี้');
            }
            const refFamily = sysType === '15' ? ['10', '11', '12', '14'] : ['30', '31', '32', '33'];
            const refStatuses = sysType === '15' ? ['Posted', 'Received'] : ['Posted', 'Delivered'];
            const refRes = await client.query(`
                SELECT t.vendor_id, t.customer_id, t.status, d.sys_doc_type FROM im_transaction t
                JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1
            `, [header.ref_im_transaction_id]);
            if (refRes.rows.length === 0) throw new Error('ไม่พบเอกสารต้นฉบับที่อ้างอิง');
            const refRow = refRes.rows[0];
            if (!refFamily.includes(refRow.sys_doc_type) || !refStatuses.includes(refRow.status)) {
                throw new Error('เอกสารต้นฉบับที่อ้างอิงต้องเป็นเอกสารรับ/ส่งสินค้าที่ Post แล้วในกลุ่มเดียวกันเท่านั้น');
            }
            if (sysType === '15' && Number(refRow.vendor_id) !== Number(header.vendor_id)) {
                throw new Error('ผู้ขายของเอกสารคืนสินค้าต้องตรงกับผู้ขายของเอกสารต้นฉบับ');
            }
            if (sysType === '35' && Number(refRow.customer_id) !== Number(header.customer_id)) {
                throw new Error('ลูกค้าของเอกสารรับคืนสินค้าต้องตรงกับลูกค้าของเอกสารต้นฉบับ');
            }
        }

        let vendorCode = null, vendorNameTh = null;
        if (header.vendor_id) {
            const vendorRes = await client.query(`SELECT vendor_code, vendor_name_th FROM ap_vendor WHERE id = $1`, [header.vendor_id]);
            if (vendorRes.rows.length === 0) throw new Error('ไม่พบผู้ขายที่ระบุ');
            vendorCode = vendorRes.rows[0].vendor_code;
            vendorNameTh = vendorRes.rows[0].vendor_name_th;
        }

        let customerCode = null, customerNameTh = null;
        if (header.customer_id) {
            const customerRes = await client.query(`SELECT customer_code, customer_name_th FROM ar_customer WHERE id = $1`, [header.customer_id]);
            if (customerRes.rows.length === 0) throw new Error('ไม่พบลูกค้าที่ระบุ');
            customerCode = customerRes.rows[0].customer_code;
            customerNameTh = customerRes.rows[0].customer_name_th;
        }

        const periodRes = await client.query(
            `SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' AND im_status != 'CLOSED' LIMIT 1`,
            [header.doc_date]
        );
        if (periodRes.rows.length === 0) throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่เอกสาร ${header.doc_date}`);
        const periodId = periodRes.rows[0].id;

        if (!details || details.length === 0) throw new Error('ต้องมีรายการนับสต็อกอย่างน้อย 1 รายการ');

        // อ้างอิงเอกสารต้นทางที่มีมิติ — ใช้มิติของเอกสารต้นทางเสมอ (เหมือนตอนสร้าง)
        {
            const md = await refDims(client, { refMoId: header.ref_mo_id, refPoId: header.ref_po_id, refSoId: header.ref_so_id });
            if (md) Object.assign(header, md);
            if (!header.branch_id) header.branch_id = await refBranch(client, { refMoId: header.ref_mo_id, refPoId: header.ref_po_id, refSoId: header.ref_so_id });
        }
        {
            const docIdRes = await client.query(`SELECT doc_id FROM im_transaction WHERE id=$1`, [id]);
            await applySalesDiscountFields(client, docIdRes.rows[0].doc_id, header, details);
        }

        await client.query(`
            UPDATE im_transaction SET
                doc_date=$1, period_id=$2, warehouse_id=$3, to_warehouse_id=$4,
                vendor_id=$5, vendor_code=$6, vendor_name_th=$7,
                customer_id=$8, customer_code=$9, customer_name_th=$10,
                ref_no=$11, ref_doc_id=$12, ref_doc_no=$13, ref_im_transaction_id=$14, ref_po_id=$15, ref_so_id=$16, description=$17,
                currency_id=$18, currency_code=$19, exchange_rate=$20,
                dim1_id=$21, dim2_id=$22, dim3_id=$23, dim4_id=$24, dim5_id=$25,
                branch_id=$26, updated_by=$27, updated_at=NOW(), ref_mo_id=$29,
                customer_po_no=$30, customer_po_date=$31, price_includes_vat=$32, vendor_invoice_date=$33,
                bill_discount_percent=$34, cash_discount_amount=$35
            WHERE id=$28
        `, [
            header.doc_date, periodId, header.warehouse_id, header.to_warehouse_id || null,
            header.vendor_id || null, vendorCode, vendorNameTh,
            header.customer_id || null, customerCode, customerNameTh,
            header.ref_no || null, header.ref_doc_id || null, header.ref_doc_no || null,
            header.ref_im_transaction_id || null, header.ref_po_id || null, header.ref_so_id || null, header.description || null,
            header.currency_id || null, header.currency_code || await getBaseCurrencyCode(client), header.exchange_rate || 1,
            header.dim1_id || null, header.dim2_id || null, header.dim3_id || null, header.dim4_id || null, header.dim5_id || null,
            header.branch_id || null, header.updated_by || null, id, header.ref_mo_id || null,
            (header.customer_po_no || '').trim() || null, header.customer_po_date || null, header.price_includes_vat === true,
            header.vendor_invoice_date || null, Number(header.bill_discount_percent) || 0, Number(header.cash_discount_amount) || 0,
        ]);

        await saveImSalespersons(client, id, req.body.salespersons);
        await saveImAdvances(client, id, req.body.advances);
        await saveImCashSale(client, id, { header, payments: req.body.payments, whts: req.body.whts });
        await saveImCreditTerm(client, id, header);
        await saveImLineFooter(client, id, header);
        await saveImReturnReason(client, id, header); // เหตุผลการคืน ('35'/'40') — utils/returnReason.js
        await saveImPoReturnReason(client, id, header); // เหตุผลการส่งคืนผู้ขาย ('15'/'20') — utils/poReturnReason.js
        await client.query(`DELETE FROM im_transaction_detail WHERE header_id=$1`, [id]);
        await ensureImLineGlColumns(client);
        // unit_cost (LC) คำนวณจาก unit_cost_fc * exchange_rate ของเอกสารนี้ — มิเรอร์ insertAndPostAdjustment ทุกประการ
        const updRate = Number(header.exchange_rate) || 1;
        await normalizeImLines(client, existing.rows[0].sys_doc_type, details);
        let lineNo = 1;
        for (const d of details) {
            const unitCost = d.unit_cost_fc != null ? imUnitCostLc(d, d.unit_cost_fc, header.price_includes_vat, updRate) : (d.unit_cost ?? null);
            await client.query(`
                INSERT INTO im_transaction_detail
                (header_id, line_no, item_id, item_code, item_name, location_id, to_location_id, lot_no, serial_no, uom_id,
                 system_qty, counted_qty, unit_cost, unit_cost_fc, unit_price, vat_type, vat_rate, ref_im_transaction_detail_id, ref_po_detail_id, ref_so_detail_id, description, is_free,
                 ref_mo_component_detail_id, ref_mo_output_detail_id, discount_percent,
                 gl_account_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id,
                 discount_text, line_discount_amount, bill_discount_amount, discount_amount, net_unit_price,
             uom_qty, conversion_factor, uom_unit_cost, uom_unit_cost_fc, uom_unit_price, uom_net_unit_price,
             uom_billed_unit_cost, uom_billed_unit_cost_fc)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44)
            `, [
                id, lineNo++, d.item_id, d.item_code || null, d.item_name || null,
                d.location_id || null, d.to_location_id || null, d.lot_no || null, d.serial_no || null, d.uom_id || null,
                d.system_qty ?? 0, d.counted_qty ?? 0, unitCost, d.unit_cost_fc ?? null, d.unit_price ?? null,
                d.vat_type || null, d.vat_rate ?? null,
                d.ref_im_transaction_detail_id || null, d.ref_po_detail_id || null, d.ref_so_detail_id || null, d.description || null, d.is_free === true,
                d.ref_mo_component_detail_id || null, d.ref_mo_output_detail_id || null, Number(d.discount_percent) || 0,
                Number(d.gl_account_id) || null, ...detailDimParams(d), ...salesDiscountParams(d), ...lineUomParams(d),
            ]);
        }
        await markNonStockLines(client, id);
        await LOT.saveLineLotDates(client, id, details);
        await LOT.assertLotsOnLines(client, id);
        await SER.saveLineSerials(client, id, details);
        await SER.assertSerialsOnLines(client, id);
        await saveImInspection(client, id, header, details, header.updated_by); // ผลตรวจรับ — บรรทัดถูกสร้างใหม่ จึงบันทึกหลัง INSERT

        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, id);
        res.status(200).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error('Error updating im_transaction:', error);
        sendImError(res, error);
    } finally { client.release(); }
};

// --- 2b. Post an existing Draft ---
const postTransaction = async (req, res) => {
    const { id } = req.params;
    const userName = req.headers.username || null;
    await ensureImSalesperson(req.dbPool);
    await ensureCreditSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const existing = await client.query(`
            SELECT t.*, d.doc_code AS d_doc_code FROM im_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id=$1 FOR UPDATE`, [id]);
        if (existing.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        const tx = existing.rows[0];
        if (tx.status !== 'Draft') {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Post ได้เฉพาะเอกสาร Draft เท่านั้น' });
        }
        const draftLines = (await client.query(`SELECT * FROM im_transaction_detail WHERE header_id=$1`, [id])).rows;
        await checkImCreditForPost(client, { docId: tx.doc_id, customerId: tx.customer_id, details: draftLines, id: Number(id), row: tx, exchangeRate: tx.exchange_rate,
            priceIncludesVat: tx.price_includes_vat });
        const headerForPost = { ...tx, doc_code: tx.doc_code || tx.d_doc_code, updated_by: userName, lot_ctx: await lotCtxOf(req) };
        await postDetailLines(client, id, headerForPost, tx.doc_no);

        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, id);
        res.status(200).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error('Error posting im_transaction:', error);
        sendImError(res, error);
    } finally { client.release(); }
};

// --- 2c. Post AP/GL for a 'Received' '12' (รับสินค้า รอตั้งหนี้) — ครั้งที่สองเมื่อได้ใบกำกับจริงจากผู้ขายแล้ว
// รับ ref_no (เลขที่ใบกำกับผู้ขาย) + billed costs รายบรรทัดมาอัปเดตในคำขอเดียวกันได้เลย (ไม่บังคับต้อง Save แยกก่อน)
// แล้วเรียก postApBillFromGrn ตัวเดียวกับที่ '11' ใช้ ด้วยต้นทุนตามใบกำกับ (ไม่ใช่ unit_cost ที่ตีมูลค่าสต็อกไปแล้ว)
const postBillingForGrn = async (req, res) => {
    const { id } = req.params;
    const { ref_no: refNoBody, lines, vendor_invoice_date: invDateBody, price_includes_vat: inclBody } = req.body || {};
    const userName = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const existing = await client.query(`
            SELECT t.*, d.doc_code AS d_doc_code, d.sys_doc_type FROM im_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id=$1 FOR UPDATE`, [id]);
        if (existing.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        const tx = existing.rows[0];
        if (tx.sys_doc_type !== '12') {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'ใช้ได้เฉพาะเอกสารประเภทรับสินค้า (รอตั้งหนี้) เท่านั้น' });
        }
        if (tx.status !== 'Received') {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Post AP/GL ได้เฉพาะเอกสารที่ Post IM แล้ว (สถานะ Received) เท่านั้น' });
        }

        const refNo = refNoBody || tx.ref_no;
        if (!refNo) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'กรุณาระบุเลขที่ใบกำกับสินค้าผู้ขาย' });
        }

        // บันทึกเลขที่ใบกำกับ + billed cost รายบรรทัด (ถ้าส่งมาในคำขอนี้) ก่อน Post
        if (refNoBody) {
            await client.query(`UPDATE im_transaction SET ref_no=$1, updated_by=$2, updated_at=NOW() WHERE id=$3`, [refNoBody, userName, id]);
        }
        // วันที่ใบกำกับ (บังคับ) = วันที่/งวดของใบตั้งหนี้ AP — ราคารวม VAT เปลี่ยนได้ตามรูปแบบของใบกำกับจริง
        if (invDateBody) tx.vendor_invoice_date = invDateBody;
        if (inclBody != null) tx.price_includes_vat = inclBody === true;
        if (!tx.vendor_invoice_date) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'กรุณาระบุวันที่ใบกำกับสินค้าผู้ขาย' });
        }
        await client.query(`UPDATE im_transaction SET vendor_invoice_date=$1, price_includes_vat=$2 WHERE id=$3`,
            [tx.vendor_invoice_date, tx.price_includes_vat === true, id]);
        if (Array.isArray(lines)) {
            const billingRate = Number(tx.exchange_rate) || 1;
            for (const l of lines) {
                if (!l.id) continue;
                const cur = (await client.query(`SELECT discount_percent, qty, counted_qty, system_qty, uom_qty, conversion_factor
                    FROM im_transaction_detail WHERE id=$1 AND header_id=$2`, [l.id, id])).rows[0];
                if (!cur) continue;
                const line = { vat_type: l.vat_type, vat_rate: l.vat_rate, discount_percent: l.discount_percent ?? cur.discount_percent };
                const baseFc = toBasePrice(cur, l.billed_unit_cost_fc);
                const billedUnitCost = baseFc != null ? imUnitCostLc(line, baseFc, tx.price_includes_vat, billingRate) : toBasePrice(cur, l.billed_unit_cost);
                await client.query(
                    `UPDATE im_transaction_detail SET billed_unit_cost=$1, billed_unit_cost_fc=$2, vat_type=$3, vat_rate=$4, discount_percent=$7,
                        uom_billed_unit_cost=$8, uom_billed_unit_cost_fc=$9 WHERE id=$5 AND header_id=$6`,
                    [billedUnitCost, baseFc, l.vat_type ?? null, l.vat_rate ?? null, l.id, id, Number(line.discount_percent) || 0,
                     billedUnitCost != null ? billedUnitCost * lineEffFactor(cur) : null, l.billed_unit_cost_fc ?? null]
                );
            }
        }

        const detailsRes = await client.query(`SELECT * FROM im_transaction_detail WHERE header_id=$1 ORDER BY line_no`, [id]);
        const billedDetails = detailsRes.rows.map((d) => ({
            // ไม่กรอกต้นทุนตามใบกำกับ = ใช้ราคาที่กรอกตอนรับ (unit_cost_fc × อัตรา) ไม่ใช่ unit_cost ที่ถูกเขียนทับเป็น
            // ต้นทุนสต็อกแล้ว (สินค้า STANDARD = ต้นทุนมาตรฐาน)
            ...d,
            unit_cost: d.billed_unit_cost ?? (d.unit_cost_fc != null ? imUnitCostLc(d, d.unit_cost_fc, tx.price_includes_vat, Number(tx.exchange_rate) || 1) : d.unit_cost),
            unit_cost_fc: d.billed_unit_cost_fc ?? d.unit_cost_fc,
            stock_unit_cost: d.unit_cost, // มูลค่าสต็อกตอนรับ — ส่วนต่างกับราคาใบกำกับลงบัญชีผลต่าง (ดู postApBillFromGrn)
        }));

        // ใช้โหมดที่บันทึกไว้ตอน Post IM — เอกสารเก่าที่ยังไม่มี gl_mode หาโหมดใหม่ ณ ตอนนี้
        if (billedDetails.some(d => !d.gl_mode)) {
            const modes = await resolveItemModes(client, billedDetails.map(d => d.item_id), tx.warehouse_id);
            for (const d of billedDetails) if (!d.gl_mode) d.gl_mode = modes[Number(d.item_id)];
        }
        const headerForBilling = { ...tx, doc_code: tx.doc_code || tx.d_doc_code, updated_by: userName };
        await saveImAdvances(client, id, req.body?.advances);
        const apTransactionId = await postApBillFromGrn(client, {
            header: headerForBilling, details: billedDetails, docNo: tx.doc_no, vendorInvoiceNo: refNo,
            advances: await loadImAdvances(client, id),
        });
        // ต้นทุน B3: ผลต่างราคาใบแจ้งหนี้ − ต้นทุนตอนรับ เข้าต้นทุนสินค้าส่วนคงเหลือ (เมื่อเปิดใช้ที่หน้าโหมดบัญชีสินค้าคงคลัง)
        await require('./imLandedCostController').autoPriceDiff(client, { imId: Number(id), apId: apTransactionId, userName });

        await client.query(`
            UPDATE im_transaction SET status='Posted', linked_ap_transaction_id=$1, updated_by=$2, updated_at=NOW() WHERE id=$3
        `, [apTransactionId, userName, id]);

        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, id);
        res.status(200).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error posting AP/GL billing for im_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// --- 2d. Post AR/GL for a 'Delivered' '32' (ส่งสินค้า รอตั้งหนี้) — ครั้งที่สองเมื่อจะออกใบแจ้งหนี้จริงให้ลูกค้า
// รับ ref_no (เลขที่อ้างอิงลูกค้า, ไม่บังคับ) + unit_price รายบรรทัดมาอัปเดตในคำขอเดียวกันได้เลย แล้วเรียก
// postArBillFromDln ตัวเดียวกับที่ '31' ใช้ — ต้นทุนขาย (COGS) Post ไปแล้วตอน Post IM ไม่แตะซ้ำที่นี่
const postBillingForDln = async (req, res) => {
    const { id } = req.params;
    const { ref_no: refNoBody, lines } = req.body || {};
    const userName = req.headers.username || null;
    await ensureImSalesperson(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const existing = await client.query(`
            SELECT t.*, d.doc_code AS d_doc_code, d.sys_doc_type FROM im_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id=$1 FOR UPDATE`, [id]);
        if (existing.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        const tx = existing.rows[0];
        if (tx.sys_doc_type !== '32') {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'ใช้ได้เฉพาะเอกสารประเภทส่งสินค้า (รอตั้งหนี้) เท่านั้น' });
        }
        if (tx.status !== 'Delivered') {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Post AR/GL ได้เฉพาะเอกสารที่ Post IM แล้ว (สถานะ Delivered) เท่านั้น' });
        }

        // บันทึกเลขที่อ้างอิง + ราคาขายรายบรรทัด (ถ้าส่งมาในคำขอนี้) ก่อน Post
        if (refNoBody) {
            await client.query(`UPDATE im_transaction SET ref_no=$1, updated_by=$2, updated_at=NOW() WHERE id=$3`, [refNoBody, userName, id]);
        }
        // ใบสั่งซื้อลูกค้าที่แก้ในหน้าจอพร้อมกับการออกใบแจ้งหนี้ (ส่งมาเมื่อมี key เท่านั้น)
        const hasPoBody = Object.prototype.hasOwnProperty.call(req.body || {}, 'customer_po_no');
        if (hasPoBody) {
            tx.customer_po_no = (req.body.customer_po_no || '').trim() || null;
            tx.customer_po_date = req.body.customer_po_date || null;
            await client.query(`UPDATE im_transaction SET customer_po_no=$1, customer_po_date=$2 WHERE id=$3`,
                [tx.customer_po_no, tx.customer_po_date, id]);
        }
        await saveImCreditTerm(client, id, req.body || {});
        await saveImLineFooter(client, id, req.body || {});
        // อัตราแลกเปลี่ยน ณ วันออกใบแจ้งหนี้ (เฉพาะสกุลเงินต่างประเทศ) — สกุลเงินคงเดิมตามที่ส่งสินค้า แก้ได้แค่อัตรา
        const bodyRate = Number(req.body?.exchange_rate);
        if (bodyRate > 0 && tx.currency_code) {
            const baseRes = await client.query(`SELECT base_currency_flag FROM cd_currency WHERE currency_code = $1 LIMIT 1`, [tx.currency_code]);
            if (baseRes.rows[0] && !baseRes.rows[0].base_currency_flag) {
                tx.exchange_rate = bodyRate;
                await client.query(`UPDATE im_transaction SET exchange_rate=$1 WHERE id=$2`, [bodyRate, id]);
            }
        }
        if (Array.isArray(lines)) {
            for (const l of lines) {
                if (!l.id) continue;
                const cur = (await client.query(`SELECT qty, counted_qty, system_qty, uom_qty, conversion_factor
                    FROM im_transaction_detail WHERE id=$1 AND header_id=$2`, [l.id, id])).rows[0];
                if (!cur) continue;
                await client.query(
                    `UPDATE im_transaction_detail SET unit_price=$1, vat_type=$2, vat_rate=$3, uom_unit_price=$6 WHERE id=$4 AND header_id=$5`,
                    [toBasePrice(cur, l.unit_price), l.vat_type ?? null, l.vat_rate ?? null, l.id, id, l.unit_price ?? null]
                );
            }
        }
        await resaveSalesDiscounts(client, id, Array.isArray(lines) ? lines : [], req.body || {});

        const detailsRes = await client.query(`SELECT * FROM im_transaction_detail WHERE header_id=$1 ORDER BY line_no`, [id]);
        // พนักงานขายที่แก้ในหน้าจอพร้อมกับการออกใบแจ้งหนี้ (ไม่บังคับ Save แยกก่อน เหมือนราคาขาย)
        await saveImSalespersons(client, id, req.body?.salespersons);
        const headerForBilling = { ...tx, doc_code: tx.doc_code || tx.d_doc_code, updated_by: userName, ref_no: refNoBody || tx.ref_no };
        await saveImAdvances(client, id, req.body?.advances);
        const arTransactionId = await postArBillFromDln(client, {
            header: headerForBilling, details: detailsRes.rows, docNo: tx.doc_no,
            advances: await loadImAdvances(client, id),
        });
        await applyImArDueDate(client, id, arTransactionId);

        await client.query(`
            UPDATE im_transaction SET status='Posted', linked_ar_transaction_id=$1, updated_by=$2, updated_at=NOW() WHERE id=$3
        `, [arTransactionId, userName, id]);
        await copyImSalespersonsToAr(client, id, arTransactionId);

        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, id);
        res.status(200).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error posting AR/GL billing for im_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// ===== ถอยเป็นร่าง / ยกเลิก / ลบ =====
// - ถอย: งวดของวันที่เอกสาร (GL + IM และ AP/AR ของใบตั้งหนี้ที่สร้างให้) ยังเปิด และไม่มีเอกสารอื่นอ้างอิง
//   ลบรายการบัญชีและใบตั้งหนี้ที่สร้างให้ เก็บเลขที่ไว้ (gl_doc_no / linked_ap_doc_no / linked_ar_doc_no) ใช้ซ้ำตอนโพสต์ใหม่
//   '12'/'32' ที่ตั้งหนี้แล้ว ถอยทีละขั้น: Posted → Received/Delivered (ลบเฉพาะใบตั้งหนี้) → Draft
// - ยกเลิก: ใช้เมื่อถอยไม่ได้ (เช่น งวดเดิมปิดแล้ว) ลงรายการบัญชีกลับในวันที่ยกเลิก ใบตั้งหนี้ยกเลิกผ่าน AP/AR
// - ลบ: เฉพาะร่าง เก็บไว้ด้วยสถานะ Deleted (ไม่แสดงในรายการ เว้นแต่เลือกสถานะ Deleted)
// ทุกการกระทำต้องมีเหตุผล และบันทึกที่ sa_document_reverse_log
const IM_POSTED_STATUSES = ['Posted', 'Received', 'Delivered'];

const imBlockInfoSql = (hasStockCount) => `
    SELECT t.id, t.doc_no, t.status, t.gl_entry_id, t.doc_date::text AS doc_date_txt, t.linked_ap_transaction_id, t.linked_ar_transaction_id,
           (to_jsonb(t)->>'linked_ar_receipt_id')::int AS linked_ar_receipt_id,
           (to_jsonb(t)->>'linked_ap_payment_id')::int AS linked_ap_payment_id,
           d.sys_doc_type, p.gl_status, p.im_status, gp.gl_status AS gl_entry_period_status,
           ${hasStockCount ? `(SELECT string_agg(c.count_no, ', ') FROM im_stock_count c
             WHERE c.im_transaction_id = t.id AND c.status = 'Closed')` : 'NULL::text'} AS stock_count,
           (SELECT m.doc_no FROM mo_header m WHERE m.id = t.ref_mo_id AND m.status = 'Closed') AS mo_closed,
           (SELECT string_agg(DISTINCT r.doc_no, ', ') FROM im_transaction r
             WHERE r.ref_im_transaction_id = t.id AND r.status IN ('Posted', 'Received', 'Delivered')) AS returned_by,
           (SELECT string_agg(DISTINCT i.item_code, ', ') FROM im_stock_layer l JOIN im_item i ON i.id = l.item_id
             WHERE l.source_doc_id = t.id AND l.source_doc_type <> 'OPBAL' AND l.voided_date IS NULL
               AND l.remaining_qty <> l.received_qty) AS stock_used,
           (SELECT string_agg(DISTINCT i.item_code, ', ') FROM im_stock_layer_consumption c
              JOIN im_stock_layer l ON l.id = c.layer_id JOIN im_item i ON i.id = l.item_id
             WHERE c.header_id = t.id AND c.settlement_ap_transaction_id IS NOT NULL) AS consignment_settled,
           -- AVG/STANDARD: ย้อนแล้วยอดคงเหลือปัจจุบันจะติดลบหรือไม่ (รวมทุกบรรทัดของสินค้า/คลัง/ตำแหน่ง/ล็อตเดียวกัน)
           (SELECT string_agg(DISTINCT i.item_code, ', ')
              FROM (SELECT mv.item_id, mv.wh, mv.loc, mv.lot, SUM(mv.qty) AS q
                      FROM (SELECT dt.item_id, t.warehouse_id AS wh, dt.location_id AS loc, dt.lot_no AS lot, dt.qty
                              FROM im_transaction_detail dt WHERE dt.header_id = t.id
                            UNION ALL
                            SELECT dt.item_id, t.to_warehouse_id, dt.to_location_id, dt.lot_no, -dt.qty
                              FROM im_transaction_detail dt WHERE dt.header_id = t.id AND d.sys_doc_type = '70') mv
                     GROUP BY 1, 2, 3, 4) m
              JOIN im_item i ON i.id = m.item_id AND i.costing_method IN ('AVG', 'STANDARD')
              LEFT JOIN im_stock_balance b ON b.item_id = m.item_id AND b.warehouse_id = m.wh
                   AND COALESCE(b.location_id, 0) = COALESCE(m.loc, 0) AND COALESCE(b.lot_no, '') = COALESCE(m.lot, '')
             WHERE m.q > 0 AND COALESCE(b.qty_on_hand, 0) < m.q - 0.00005) AS insufficient_stock
      FROM im_transaction t
      JOIN sa_module_document d ON d.id = t.doc_id
      LEFT JOIN gl_posting_period p  ON p.id = t.period_id
      LEFT JOIN gl_entry_header   g  ON g.id = t.gl_entry_id
      LEFT JOIN gl_posting_period gp ON gp.id = g.period_id
     WHERE t.id = $1`;

const IM_BLOCK_MESSAGES = {
    NOT_REVERSIBLE:      'ถอยได้เฉพาะเอกสารที่โพสต์แล้ว',
    NOT_POSTED:          'ยกเลิกได้เฉพาะเอกสารที่โพสต์แล้ว (เอกสารร่างให้ลบแทน)',
    NOT_DRAFT:           'เอกสารที่โพสต์แล้วลบไม่ได้ กรุณาถอยเป็นร่างก่อน',
    STOCK_COUNT:         'เอกสารนี้สร้างจากใบตรวจนับสต็อก กรุณาทำจากหน้าจอตรวจนับสต็อก',
    COST_ADJ:            'เอกสารนี้สร้างจากใบปรับมูลค่าสินค้า กรุณาถอยหรือยกเลิกที่หน้าใบปรับมูลค่าสินค้า',
    LANDED_COST:         'เอกสารนี้สร้างจากใบปันต้นทุนแฝง กรุณาถอยหรือยกเลิกที่หน้าใบปันต้นทุนแฝง',
    STD_COST:            'เอกสารนี้สร้างจากใบปรับต้นทุนมาตรฐาน กรุณาถอยหรือยกเลิกที่หน้าใบปรับต้นทุนมาตรฐาน',
    RECOST:              'เอกสารนี้สร้างจากใบคำนวณต้นทุนใหม่ กรุณาถอยหรือยกเลิกที่หน้าใบคำนวณต้นทุนใหม่',
    MO_CLOSED:           'ใบสั่งผลิตที่อ้างอิงปิดแล้ว',
    PERIOD_CLOSED:       'งวดบัญชีของเอกสารนี้ปิดแล้ว ถอยไม่ได้',
    IM_CLOSED:           'งวดของเอกสารนี้โพสต์ปิดงวดสต็อกแล้ว — ถอยการปิดงวดสต็อกก่อน',
    RETURNED:            'มีเอกสารคืนสินค้าอ้างอิงเอกสารนี้อยู่',
    CONSIGNMENT_SETTLED: 'สินค้าฝากขายในเอกสารนี้ตั้งหนี้กับผู้ฝากขายแล้ว',
    STOCK_USED:          'สินค้าที่รับเข้าจากเอกสารนี้ถูกเบิกจ่ายไปแล้ว',
    INSUFFICIENT_STOCK:  'ยอดคงเหลือปัจจุบันไม่พอสำหรับย้อนรายการ',
    AP_LINKED:           'ใบตั้งหนี้ที่สร้างจากเอกสารนี้ถอยหรือยกเลิกไม่ได้',
    AR_LINKED:           'ใบแจ้งหนี้ที่สร้างจากเอกสารนี้ถอยหรือยกเลิกไม่ได้',
    AR_RECEIPT_LINKED:   'ใบเสร็จรับชำระที่สร้างจากเอกสารนี้ถอยหรือยกเลิกไม่ได้',
    AP_PAYMENT_LINKED:   'ใบจ่ายชำระที่สร้างจากเอกสารนี้ถอยหรือยกเลิกไม่ได้',
};
const imBlockMessage = (b) => IM_BLOCK_MESSAGES[b.code] + (b.ref ? ` (${b.ref})` : '');

// เหตุที่ถอย / ยกเลิก / ลบไม่ได้ (null = ทำได้) + สถานะปลายทางของการถอย — fetchRowById ส่งให้หน้าจอล็อกปุ่ม
// opts.ignoreStockCount: ใบตรวจนับเรียกเองสำหรับใบปรับยอดของตัวเอง (ไม่ติด STOCK_COUNT)
const computeImBlocks = async (db, id, opts = {}) => {
    const hasStockCount = (await db.query(`SELECT to_regclass('im_stock_count') IS NOT NULL AS ok`)).rows[0].ok;
    const r = (await db.query(imBlockInfoSql(hasStockCount), [id])).rows[0];
    if (!r) return {};
    const posted = IM_POSTED_STATUSES.includes(r.status);
    // ซื้อเงินสด: ใบจ่ายที่สร้างให้ตัดใบตั้งหนี้อยู่ — ไม่นับเป็นเอกสารอ้างอิงของใบตั้งหนี้ (ถอย/ยกเลิกไปพร้อมกัน)
    const ap = r.linked_ap_transaction_id
        ? await require('../ap/apTransactionController').getApLinkedState(db, r.linked_ap_transaction_id, r.linked_ap_payment_id) : null;
    const pay = r.linked_ap_payment_id
        ? await require('../ap/apTransactionController').getApLinkedState(db, r.linked_ap_payment_id) : null;
    const payLive = pay?.status === 'Posted' ? pay : null;
    // ขายเงินสด: ใบเสร็จที่สร้างให้ตัดใบแจ้งหนี้อยู่ — ไม่นับเป็นเอกสารอ้างอิงของใบแจ้งหนี้ (ถอย/ยกเลิกไปพร้อมกัน)
    const ar = r.linked_ar_transaction_id
        ? await require('../ar/arTransactionController').getArLinkedState(db, r.linked_ar_transaction_id, r.linked_ar_receipt_id) : null;
    const rc = r.linked_ar_receipt_id
        ? await require('../ar/arTransactionController').getArLinkedState(db, r.linked_ar_receipt_id) : null;
    const apLive = ap?.status === 'Posted' ? ap : null;
    const arLive = ar?.status === 'Posted' ? ar : null;
    const rcLive = rc?.status === 'Posted' ? rc : null;

    const sourceBlock = () => {
        if (r.stock_count && !opts.ignoreStockCount) return { code: 'STOCK_COUNT', ref: r.stock_count };
        if (r.sys_doc_type === '75') return { code: 'COST_ADJ', ref: r.doc_no };
        if (r.sys_doc_type === '76') return { code: 'LANDED_COST', ref: r.doc_no };
        if (r.sys_doc_type === '78') return { code: 'STD_COST', ref: r.doc_no };
        if (r.sys_doc_type === '79') return { code: 'RECOST', ref: r.doc_no };
        if (r.mo_closed) return { code: 'MO_CLOSED', ref: r.mo_closed };
        return null;
    };
    const billBlock = () => {
        if (payLive?.block) return { code: 'AP_PAYMENT_LINKED', ref: `${payLive.doc_no}: ${payLive.block.message}` };
        if (apLive?.block) return { code: 'AP_LINKED', ref: `${apLive.doc_no}: ${apLive.block.message}` };
        if (rcLive?.block) return { code: 'AR_RECEIPT_LINKED', ref: `${rcLive.doc_no}: ${rcLive.block.message}` };
        if (arLive?.block) return { code: 'AR_LINKED', ref: `${arLive.doc_no}: ${arLive.block.message}` };
        return null;
    };
    const dependentBlock = () => {
        if (r.returned_by) return { code: 'RETURNED', ref: r.returned_by };
        if (r.consignment_settled) return { code: 'CONSIGNMENT_SETTLED', ref: r.consignment_settled };
        if (r.stock_used) return { code: 'STOCK_USED', ref: r.stock_used };
        if (r.insufficient_stock) return { code: 'INSUFFICIENT_STOCK', ref: r.insufficient_stock };
        return billBlock();
    };

    // '12'/'32' ที่ตั้งหนี้แล้ว: ถอยเฉพาะใบตั้งหนี้กลับไปรอตั้งหนี้
    const billOnly = r.status === 'Posted' && ((r.sys_doc_type === '12' && apLive) || (r.sys_doc_type === '32' && arLive));
    const reverseTo = !posted ? null : billOnly ? (r.sys_doc_type === '12' ? 'Received' : 'Delivered') : 'Draft';
    let reverse;
    if (!posted) reverse = { code: 'NOT_REVERSIBLE' };
    else if (billOnly) reverse = !(apLive || arLive).periodOpen ? { code: 'PERIOD_CLOSED' } : billBlock();
    else {
        const periodOpen = r.gl_status === 'OPEN' && r.im_status === 'OPEN'
            && (!r.gl_entry_period_status || r.gl_entry_period_status === 'OPEN')
            && (!apLive || apLive.periodOpen) && (!arLive || arLive.periodOpen) && (!rcLive || rcLive.periodOpen);
        const imClosed = periodOpen ? await imClosedPeriodName(db, r.doc_date_txt) : null;
        reverse = sourceBlock() || (!periodOpen ? { code: 'PERIOD_CLOSED' } : imClosed ? { code: 'IM_CLOSED', ref: imClosed } : dependentBlock());
    }
    const voidB = !posted ? { code: 'NOT_POSTED' } : (sourceBlock() || dependentBlock());
    const pack = (b) => b ? { code: b.code, ref: b.ref || null, message: imBlockMessage(b) } : null;
    return {
        reverse_block: pack(reverse), reverse_to: reverseTo,
        void_block: pack(voidB),
        delete_block: r.status === 'Draft' ? null : pack({ code: 'NOT_DRAFT' }),
    };
};

// ใบตั้งหนี้ AP / AR ที่เอกสาร IM สร้างให้: ลบออกตอนถอย (รวมรายการบัญชีและภาษี) คืนเลขที่ไว้ใช้ซ้ำ
const removeLinkedBill = async (client, table, moduleCode, billId) => {
    const bill = (await client.query(`SELECT id, doc_no, gl_entry_id, status FROM ${table} WHERE id=$1 FOR UPDATE`, [billId])).rows[0];
    if (!bill) return null;
    if (bill.status !== 'Posted') return bill.doc_no;
    // เงินมัดจำที่ใบนี้หัก (inv_advance): ลบรายการหักแล้วคืนยอดคงเหลือให้ใบมัดจำ (รายการหักยังเก็บไว้ที่เอกสาร IM)
    const depIds = (await client.query(`SELECT applied_to_id FROM ${table}_apply WHERE transaction_id=$1`, [billId])).rows.map(r => r.applied_to_id);
    if (depIds.length) {
        if (moduleCode === 'AP') await require('../ap/apTransactionController').adjustInvoiceBalances(client, billId, -1);
        await client.query(`DELETE FROM ${table}_apply WHERE transaction_id=$1`, [billId]);
        if (moduleCode === 'AR') await require('../ar/arTransactionController').recalcInvoiceBalances(client, depIds);
    }
    await client.query(`DELETE FROM vt_transaction WHERE module_code=$1 AND source_header_id=$2`, [moduleCode, billId]);
    if (bill.gl_entry_id) {
        // ตัด FK ก่อน (ap_transaction.gl_entry_id ไม่มี ON DELETE SET NULL)
        await client.query(`UPDATE ${table} SET gl_entry_id=NULL WHERE id=$1`, [billId]);
        await client.query(`DELETE FROM gl_entry_header WHERE id=$1`, [bill.gl_entry_id]);
    }
    await client.query(`DELETE FROM ${table} WHERE id=$1`, [billId]);
    return bill.doc_no;
};

// อัปเดตสถานะ PO / SO / ใบสั่งผลิต ที่เอกสารนี้อ้างอิง (นับจำนวนรับ/ส่ง/เบิกจากเอกสารที่โพสต์อยู่)
const refreshReferencedDocs = async (client, headerId) => {
    const ids = (await client.query(`
        SELECT ARRAY(SELECT DISTINCT pd.header_id FROM im_transaction_detail dt
                       JOIN po_transaction_detail pd ON pd.id = dt.ref_po_detail_id WHERE dt.header_id = $1) AS po,
               ARRAY(SELECT DISTINCT sd.header_id FROM im_transaction_detail dt
                       JOIN so_transaction_detail sd ON sd.id = dt.ref_so_detail_id WHERE dt.header_id = $1) AS so,
               ARRAY(SELECT ref_mo_id FROM im_transaction WHERE id = $1 AND ref_mo_id IS NOT NULL) AS mo`, [headerId])).rows[0];
    if (ids.po.length) { const { refreshPoStatus } = require('../po/poTransactionController'); for (const x of ids.po) await refreshPoStatus(client, x); }
    if (ids.so.length) { const { refreshSoStatus } = require('../so/soTransactionController'); for (const x of ids.so) await refreshSoStatus(client, x); }
    if (ids.mo.length) { const { refreshMoStatus } = require('../mo/moHeaderController'); for (const x of ids.mo) await refreshMoStatus(client, x); }
};

const reasonOf = (req) => (req.body?.reason || req.body?.void_reason || '').trim();
const userIdOf = (req) => req.headers['userid'] || null;

// PUT /:id/reverse_to_draft — ถอย (Posted/Received/Delivered → Draft, หรือ '12'/'32' Posted → Received/Delivered)
const reverseToDraft = async (req, res) => {
    const { id } = req.params;
    const reason = reasonOf(req);
    const userName = req.headers.username || null;
    if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการถอยเอกสาร' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const tx = (await client.query(`SELECT * FROM im_transaction WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!tx) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        const blocks = await computeImBlocks(client, id);
        if (blocks.reverse_block) {
            await client.query('ROLLBACK');
            const b = blocks.reverse_block;
            return res.status(400).json({ message: b.message, code: b.code, ref: b.ref });
        }
        const to = blocks.reverse_to;

        let apDocNo = tx.linked_ap_doc_no, arDocNo = tx.linked_ar_doc_no, glDocNo = tx.gl_doc_no;
        // ขายเงินสด: ลบใบเสร็จก่อนใบแจ้งหนี้ที่ใบเสร็จตัดอยู่ เก็บเลขที่ไว้ใช้ซ้ำ
        if (tx.linked_ar_receipt_id) {
            const rcDocNo = (await removeLinkedReceipt(client, tx.linked_ar_receipt_id)) || tx.linked_ar_receipt_doc_no;
            await client.query(`UPDATE im_transaction SET linked_ar_receipt_id=NULL, linked_ar_receipt_doc_no=$1 WHERE id=$2`, [rcDocNo, id]);
        }
        // ซื้อเงินสด: ลบใบจ่ายก่อนใบตั้งหนี้ที่ใบจ่ายตัดอยู่ เก็บเลขที่ไว้ใช้ซ้ำ
        if (tx.linked_ap_payment_id) {
            const payDocNo = (await CP.removeLinkedPayment(client, tx.linked_ap_payment_id, removeLinkedBill)) || tx.linked_ap_payment_doc_no;
            await client.query(`UPDATE im_transaction SET linked_ap_payment_id=NULL, linked_ap_payment_doc_no=$1 WHERE id=$2`, [payDocNo, id]);
        }
        if (tx.linked_ap_transaction_id) await require('./imLandedCostController').undoPriceDiff(client, tx.linked_ap_transaction_id, userName);
        if (tx.linked_ap_transaction_id) apDocNo = (await removeLinkedBill(client, 'ap_transaction', 'AP', tx.linked_ap_transaction_id)) || apDocNo;
        if (tx.linked_ar_transaction_id) arDocNo = (await removeLinkedBill(client, 'ar_transaction', 'AR', tx.linked_ar_transaction_id)) || arDocNo;
        if (to === 'Draft') {
            await reverseStockMovement(client, tx.id);
            if (tx.gl_entry_id) {
                glDocNo = (await client.query(`SELECT doc_no FROM gl_entry_header WHERE id=$1`, [tx.gl_entry_id])).rows[0]?.doc_no || glDocNo;
                await client.query(`DELETE FROM gl_entry_header WHERE id=$1`, [tx.gl_entry_id]);
            }
        }
        await client.query(`
            UPDATE im_transaction SET
                status = $1::varchar, linked_ap_transaction_id = NULL, linked_ar_transaction_id = NULL,
                linked_ap_doc_no = $2, linked_ar_doc_no = $3, gl_doc_no = $4,
                gl_entry_id    = CASE WHEN $1::varchar = 'Draft' THEN NULL ELSE gl_entry_id END,
                total_qty      = CASE WHEN $1::varchar = 'Draft' THEN 0 ELSE total_qty END,
                total_value_lc = CASE WHEN $1::varchar = 'Draft' THEN 0 ELSE total_value_lc END,
                updated_by = $5, updated_at = NOW()
            WHERE id = $6`, [to, apDocNo, arDocNo, glDocNo, userName, id]);
        if (to === 'Draft') await refreshReferencedDocs(client, tx.id);
        await logReverse(client, {
            sysModule: '31', tableName: 'im_transaction', recordId: Number(id), docNo: tx.doc_no,
            fromStatus: tx.status, toStatus: to, reason, userId: userIdOf(req),
        });
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error reversing im_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// ยกเลิกเอกสาร IM (core — ใช้ร่วมกับใบตรวจนับ): ย้อนสต็อก + รายการบัญชีกลับวันที่ยกเลิก (เอกสารเดิมยังอยู่ในงวดเดิม)
// คืน { message, code, ref } เมื่อทำไม่ได้ (ผู้เรียก ROLLBACK เอง) หรือ {} เมื่อสำเร็จ
const voidImDocument = async (client, id, { reason, userId, userName, ignoreStockCount = false }) => {
    const tx = (await client.query(`SELECT * FROM im_transaction WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!tx) return { message: 'Not found', code: 'NOT_FOUND', httpStatus: 404 };
    const blocks = await computeImBlocks(client, id, { ignoreStockCount });
    if (blocks.void_block) {
        const b = blocks.void_block;
        return { message: b.message, code: b.code, ref: b.ref };
    }
    const voidDate = todayYmd();
    const per = (await client.query(`
        SELECT id FROM gl_posting_period
         WHERE $1::date BETWEEN period_start_date AND period_end_date
           AND gl_status = 'OPEN' AND im_status = 'OPEN' LIMIT 1`, [voidDate])).rows[0];
    if (!per) return { message: `ไม่พบงวดบัญชี (GL/IM) ที่เปิดอยู่ สำหรับวันที่ยกเลิก ${voidDate}`, code: 'PERIOD_CLOSED' };
    { const n = await imClosedPeriodName(client, voidDate); if (n) return { message: imClosedMessage(n), code: 'IM_CLOSED', ref: n }; }

    // ใบตั้งหนี้ที่สร้างให้: ยกเลิกผ่าน AP/AR (รายการกลับวันที่ยกเลิก + ภาษี + ประวัติของเอกสารนั้น)
    const billArgs = { voidReason: `[ยกเลิก ${tx.doc_no}] ${reason}`, userId, userName, fromIm: true };
    if (tx.linked_ap_payment_id) { // ซื้อเงินสด: ยกเลิกใบจ่ายก่อน ใบตั้งหนี้จึงไม่มีเอกสารตัดอยู่
        const r = await require('../ap/apTransactionController').voidApDocument(client, tx.linked_ap_payment_id, billArgs);
        if (r.message) return { message: r.message, code: r.code };
    }
    if (tx.linked_ap_transaction_id) {
        await require('./imLandedCostController').voidPriceDiff(client, tx.linked_ap_transaction_id, billArgs.voidReason, userName); // ต้นทุน B3
        const r = await require('../ap/apTransactionController').voidApDocument(client, tx.linked_ap_transaction_id, billArgs);
        if (r.message) return { message: r.message, code: r.code };
    }
    if (tx.linked_ar_receipt_id) { // ขายเงินสด: ยกเลิกใบเสร็จก่อน ใบแจ้งหนี้จึงไม่มีเอกสารตัดอยู่
        const r = await require('../ar/arTransactionController').voidArDocument(client, tx.linked_ar_receipt_id, billArgs);
        if (r.error) return { message: r.error, code: r.code };
    }
    if (tx.linked_ar_transaction_id) {
        const r = await require('../ar/arTransactionController').voidArDocument(client, tx.linked_ar_transaction_id, billArgs);
        if (r.error) return { message: r.error, code: r.code };
    }

    await reverseStockMovement(client, tx.id, { voidDate });

    let reversingGlId = null;
    if (tx.gl_entry_id) {
        const orig = (await client.query(`SELECT * FROM gl_entry_header WHERE id=$1`, [tx.gl_entry_id])).rows[0];
        let revDocNo = await generateDocNo(client, orig.doc_id, voidDate, tx.branch_id);
        if (!revDocNo) revDocNo = `RV-${orig.doc_no}`;
        reversingGlId = (await client.query(`
            INSERT INTO gl_entry_header
            (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description,
             currency_id, exchange_rate, status,
             total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc,
             created_by, branch_id, ref_doc_id, ref_doc_no, ref_doc_date, external_source_id)
            VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,'Posted',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
            RETURNING id`, [
            orig.doc_id, revDocNo, voidDate, per.id, orig.ref_no, `[ยกเลิก ${tx.doc_no}] ${reason}`,
            orig.currency_id, orig.exchange_rate,
            orig.total_credit_lc, orig.total_debit_lc, orig.total_credit_fc, orig.total_debit_fc,
            orig.created_by, orig.branch_id, tx.doc_id, tx.doc_no, tx.doc_date, tx.id,
        ])).rows[0].id;
        await client.query(`
            INSERT INTO gl_entry_detail
            (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
             branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id)
            SELECT $1, line_no, account_id, '[ยกเลิก] ' || COALESCE(description, ''),
                   credit_lc, debit_lc, credit_fc, debit_fc,
                   branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id
              FROM gl_entry_detail WHERE header_id = $2 ORDER BY line_no`, [reversingGlId, tx.gl_entry_id]);
    }

    await client.query(`
        UPDATE im_transaction SET status='Void', void_reason=$1, voided_by=$2, voided_at=NOW(), void_date=$3,
               void_gl_entry_id=$4, updated_by=$2, updated_at=NOW()
         WHERE id=$5`, [reason, userName, voidDate, reversingGlId, id]);
    await refreshReferencedDocs(client, tx.id);
    await logReverse(client, {
        sysModule: '31', tableName: 'im_transaction', recordId: Number(id), docNo: tx.doc_no,
        fromStatus: tx.status, toStatus: 'Void', reason, userId,
    });
    return {};
};

// ลบเอกสาร IM ที่ระบบสร้างให้ (ใบปรับยอดจากใบตรวจนับ) ออกทั้งใบตอนถอยเอกสารต้นทาง: ย้อนสต็อก ลบรายการบัญชี
// และตัวเอกสาร — คืน { docNo, glDocNo } ให้ต้นทางเก็บไว้ใช้ซ้ำตอนสร้างใหม่ (ผู้เรียกตรวจ computeImBlocks ก่อน)
const removeSystemImDocument = async (client, id) => {
    const tx = (await client.query(`SELECT * FROM im_transaction WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!tx) return {};
    let glDocNo = tx.gl_doc_no;
    if (IM_POSTED_STATUSES.includes(tx.status)) {
        await reverseStockMovement(client, tx.id);
        if (tx.gl_entry_id) {
            glDocNo = (await client.query(`SELECT doc_no FROM gl_entry_header WHERE id=$1`, [tx.gl_entry_id])).rows[0]?.doc_no || glDocNo;
            await client.query(`UPDATE im_transaction SET gl_entry_id=NULL WHERE id=$1`, [id]);
            await client.query(`DELETE FROM gl_entry_header WHERE id=$1`, [tx.gl_entry_id]);
        }
    }
    await client.query(`DELETE FROM im_transaction WHERE id=$1`, [id]);
    return { docNo: tx.doc_no, glDocNo };
};

// PUT /:id/void — ยกเลิก
const voidTransaction = async (req, res) => {
    const { id } = req.params;
    const reason = reasonOf(req);
    if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการยกเลิก' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const r = await voidImDocument(client, id, { reason, userId: userIdOf(req), userName: req.headers.username || null });
        if (r.message) {
            await client.query('ROLLBACK');
            return res.status(r.httpStatus || 400).json({ message: r.message, code: r.code, ref: r.ref });
        }
        await client.query('COMMIT');
        res.status(200).json(await fetchRowById(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error voiding im_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// DELETE /:id — เฉพาะร่าง เก็บไว้ด้วยสถานะ Deleted (ตรวจสอบได้ แต่แก้ไข/โพสต์/ใช้เลขที่ซ้ำไม่ได้)
const deleteTransaction = async (req, res) => {
    const { id } = req.params;
    const reason = reasonOf(req);
    const userName = req.headers.username || null;
    if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการลบเอกสาร' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const tx = (await client.query(`SELECT id, doc_no, status FROM im_transaction WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!tx) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        if (tx.status !== 'Draft') {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: IM_BLOCK_MESSAGES.NOT_DRAFT, code: 'NOT_DRAFT' });
        }
        await client.query(`UPDATE im_transaction SET status='Deleted', updated_by=$1, updated_at=NOW() WHERE id=$2`, [userName, id]);
        await logReverse(client, {
            sysModule: '31', tableName: 'im_transaction', recordId: Number(id), docNo: tx.doc_no,
            fromStatus: 'Draft', toStatus: 'Deleted', reason, userId: userIdOf(req),
        });
        await client.query('COMMIT');
        res.status(200).json({ message: 'Deleted' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error deleting im_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// GET-like (POST เพราะส่งรายการสินค้า) — บัญชีที่ตอน Post จะใช้ต่อสินค้า สำหรับตัวอย่างรายการบัญชีบนหน้าจอ
// body: { doc_code, warehouse_id, to_warehouse_id, item_ids: [], customer_id?, vendor_id?, payments?: [{ payment_method_type, gl_account_id, cm_bank_account_id }] }
//   → ฝั่งซื้อ: ap_account (ผู้ขาย > กลุ่ม > ประเภทเอกสาร AP ที่สร้าง), ap_vat, ap_discount และ payment (ซื้อเงินสด: บัญชีของแต่ละวิธีจ่าย + ภาษีหัก ณ ที่จ่าย)
//   → เพิ่ม ar_account (ลูกค้า > กลุ่ม > ประเภทเอกสาร AR ที่สร้าง) และ receipt (ขายเงินสด: บัญชีของแต่ละวิธีรับเงิน + ภาษีถูกหัก ณ ที่จ่าย)
//   → { mode (ค่าเริ่มต้นของบริษัท), items: { [item_id]: { mode, to_mode, inventory, to_inventory, purchases, to_purchases, cogs, revenue } } }
// mode/to_mode = โหมดของสินค้าในคลังต้นทาง/ปลายทาง (สินค้า → หมวดสินค้า → คลัง → ค่าเริ่มต้น) แบบเดียวกับ applyLineModes
// ใช้ resolver ชุดเดียวกับ postGlEntry/postApBillFromGrn/postArBillFromDln (ไม่ throw — บัญชีที่หาไม่เจอส่ง null)
const AR_DOC_FOR_IM = { '31': '10', '32': '10', '33': '10', '35': '50', '40': '50', '45': '30' };
const AP_DOC_FOR_IM = { '11': '10', '12': '10', '14': '10', '15': '30', '20': '30', '25': '50' };
const fetchGlAccounts = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        const { doc_code, warehouse_id, to_warehouse_id, customer_id, vendor_id } = req.body || {};
        const payments = Array.isArray(req.body?.payments) ? req.body.payments : [];
        const itemIds = [...new Set((req.body?.item_ids || []).map(Number).filter(Boolean))];
        const sdRes = await client.query(
            `SELECT sys_doc_type FROM sa_module_document WHERE doc_code = $1 AND sys_module = '31' LIMIT 1`, [doc_code]);
        const sysDocType = sdRes.rows[0]?.sys_doc_type || '';
        const setup = (await fetchSetupByDocCode(client, doc_code)) || {};
        const mode = await fetchMode(client);
        const company = await fetchCompanyAccounts(client);
        const modes = await resolveItemModes(client, itemIds, warehouse_id || null);
        const toModes = to_warehouse_id ? await resolveItemModes(client, itemIds, to_warehouse_id) : {};

        // การตั้งค่าบัญชีของประเภทเอกสาร AR/AP ปลายทางที่ตั้งไว้ (target_doc_id) — ยังไม่ตั้ง = ไม่มีบัญชี fallback ฝั่ง AR/AP
        const setupOf = async (table, isTarget) => {
            if (!isTarget || !setup.target_doc_id) return null;
            const r = await client.query(`
                SELECT s.* FROM ${table} s JOIN sa_module_document d ON d.doc_code = s.doc_code WHERE d.id = $1`, [setup.target_doc_id]);
            return r.rows[0] || null;
        };
        const arSetup = await setupOf('ar_gl_account_setup', !!AR_DOC_FOR_IM[sysDocType]);
        const apSetup = await setupOf('ap_gl_account_setup', !!AP_DOC_FOR_IM[sysDocType]);
        // บัญชีสต็อก fallback: ประเภทเอกสาร IM → (เอกสาร AP อัตโนมัติ: บัญชีค่าใช้จ่ายของเอกสาร AP) → บัญชีเริ่มต้นของบริษัท
        const invFallback = pickAccount(setup.inventory_account_id, apSetup?.expense_account_id, company.inventory_account_id);
        const purFallback = pickAccount(setup.purchases_account_id, company.purchases_account_id);

        const items = {};
        const ids = new Set();
        for (const itemId of itemIds) {
            const row = await fetchItemAccountRow(client, itemId, warehouse_id || null);
            const dst = to_warehouse_id ? await fetchItemAccountRow(client, itemId, to_warehouse_id) : null;
            const a = {
                inventory: pickAccount(row.warehouse_inventory, row.item_inventory, row.category_inventory, invFallback),
                to_inventory: dst ? pickAccount(dst.warehouse_inventory, dst.item_inventory, dst.category_inventory, invFallback) : null,
                purchases: pickAccount(row.warehouse_purchases, row.item_purchases, row.category_purchases, purFallback),
                to_purchases: dst ? pickAccount(dst.warehouse_purchases, dst.item_purchases, dst.category_purchases, purFallback) : null,
                cogs: pickAccount(row.item_cogs, row.category_cogs, setup.cogs_account_id, company.cogs_account_id),
                revenue: pickAccount(row.item_revenue, row.category_revenue, arSetup?.revenue_account_id),
                // เบิกสินค้าบรรทัด Periodic: บัญชีเบิกใช้ (ไม่รวมบัญชีที่เลือกในบรรทัด — หน้าจอใช้ของบรรทัดก่อน) ว่าง = ไม่ลงบัญชี
                periodic_issue: sysDocType === '60' && setup.gl_doc_id
                    ? pickAccount(row.item_cogs, row.category_cogs, setup.cogs_account_id) : null,
            };
            Object.values(a).forEach(v => v && ids.add(v));
            items[itemId] = a;
        }

        // บัญชีลูกหนี้ — ลำดับเดียวกับ postArBillFromDln (resolveArAccountId)
        let arAccountId = null;
        if (AR_DOC_FOR_IM[sysDocType] && setup.target_doc_id) {
            arAccountId = await resolveArAccountId(client, { customerId: Number(customer_id) || null, docId: setup.target_doc_id });
            if (arAccountId) ids.add(arAccountId);
        }
        // ใบเสร็จรับชำระของขายเงินสด — บัญชีตาม resolvePaymentGlAccount ของ AR (วิธีรับเงิน → บัญชีธนาคาร → ตามประเภท → เงินสด)
        let receipt = null;
        if (sysDocType === CASH_SALE_TYPE && setup.receipt_target_doc_id) {
            const rs = (await client.query(`
                SELECT s.* FROM ar_gl_account_setup s JOIN sa_module_document d ON d.doc_code = s.doc_code WHERE d.id = $1`,
                [setup.receipt_target_doc_id])).rows[0] || null;
            const { resolvePaymentGlAccount } = require('../ar/arTransactionController');
            const cash = Number(rs?.cash_account_id) || null;
            const pays = [];
            for (const p of payments) pays.push(await resolvePaymentGlAccount(client, p || {}, rs, cash));
            receipt = { wht: Number(rs?.wht_account_id) || null, payments: pays };
            [receipt.wht, ...pays].forEach(v => v && ids.add(v));
        }

        // ฝั่งซื้อ (เอกสาร AP อัตโนมัติ) — ลำดับเดียวกับ postApBillFromGrn / postApCreditDebitNoteFromIm
        let apAccountId = null, apVatId = null, apDiscountId = null;
        if (AP_DOC_FOR_IM[sysDocType] && setup.target_doc_id) {
            apAccountId = await resolveApAccountId(client, { vendorId: Number(vendor_id) || null, docId: setup.target_doc_id });
            apVatId = Number(setup.vat_input_account_id) || Number(apSetup?.vat_input_account_id) || null;
            apDiscountId = Number(apSetup?.discount_account_id) || null;
            [apAccountId, apVatId, apDiscountId].forEach(v => v && ids.add(v));
        }
        // ใบจ่ายชำระของซื้อเงินสด — บัญชีตาม resolvePaymentGlAccount ของ AP (วิธีจ่าย → บัญชีธนาคาร → ตามประเภท → เงินสด)
        let payment = null;
        if (CP.isCashPurchase(sysDocType) && setup.receipt_target_doc_id) {
            const ps = (await client.query(`
                SELECT s.* FROM ap_gl_account_setup s JOIN sa_module_document d ON d.doc_code = s.doc_code WHERE d.id = $1`,
                [setup.receipt_target_doc_id])).rows[0] || null;
            const { resolvePaymentGlAccount } = require('../ap/apTransactionController');
            const cash = Number(ps?.cash_account_id) || null;
            const pays = [];
            for (const p of payments) pays.push(await resolvePaymentGlAccount(client, p || {}, ps, cash));
            payment = { wht: Number(ps?.wht_payable_account_id) || null, payments: pays };
            [payment.wht, ...pays].forEach(v => v && ids.add(v));
        }

        const accRes = ids.size ? await client.query(
            `SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [[...ids]]) : { rows: [] };
        const acc = Object.fromEntries(accRes.rows.map(r => [r.id, r]));
        const describe = (id) => id ? { id, code: acc[id]?.account_code || '', name_th: acc[id]?.account_name_thai || '', name_en: acc[id]?.account_name_eng || '' } : null;
        for (const [itemId, a] of Object.entries(items)) {
            for (const k of Object.keys(a)) a[k] = describe(a[k]);
            a.mode = modes[Number(itemId)] || mode;
            a.to_mode = to_warehouse_id ? (toModes[Number(itemId)] || mode) : null;
        }
        res.json({
            sys_doc_type: sysDocType, mode, items,
            ar_account: describe(arAccountId),
            receipt: receipt && { wht: describe(receipt.wht), payments: receipt.payments.map(describe) },
            ap_account: describe(apAccountId), ap_vat: describe(apVatId), ap_discount: describe(apDiscountId),
            payment: payment && { wht: describe(payment.wht), payments: payment.payments.map(describe) },
        });
    } catch (err) {
        console.error('Error fetching IM GL accounts:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = {
    ensureImTransactionTable, fetchGlAccounts, fetchRefDims,
    fetchRows, fetchRow, fetchSystemQty, fetchReturnableDocs, fetchReturnableLines,
    createTransaction, createMoIssue, createMoReceipt, updateTransaction, postTransaction, postBillingForGrn, postBillingForDln, voidTransaction, reverseToDraft, deleteTransaction,
    computeImBlocks, voidImDocument, removeSystemImDocument, reasonOf, userIdOf,
    insertAndPostAdjustment, STOCK_BALANCE_KEY, insertImVtLine,
    upsertStockBalance, recomputeBalanceFromLayers, resolveInventoryAccount,
    applyStockMovement, applyTransferMovement, reverseBalanceDelta,
    generateDocNo,
};
