// controllers/ar/arTransactionController.js
const { httpStatus } = require('../../utils/httpStatus');
const { today: todayYmd } = require('../../utils/dateUtil');
const { nettingLockOf, nettingLockMessage } = require('../../utils/arApNetting');
const { syncPartyBankItems, voidBankItems, deleteBankItems, bankItemsClearedSql, ensureBankItemColumns } = require('../../utils/cmBankItems');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { assertGlBalanced } = require('../../utils/glBalance');
const { assertApplies } = require('../../utils/applyGuard');
const { branchCodeSql } = require('../../utils/taxBranch');
const { ensureVtSchema, zeroRateCodes } = require('../../utils/vtSchema');
const { ensureSalespersonTable, saveDocSalespersons, loadSalespersons } = require('../../utils/docSalesperson');
const { AR_CHECK_TYPES, ensureCreditSchema, arDocAmount, assertCreditForPost, loadCreditApprovals } = require('../../utils/creditCheck');
const { resolveArAccountId, postedArAccountId, postedArAccountSql } = require('../../utils/arAccount');
const { ensureDepositRefColumns, saveDepositRef } = require('../../utils/depositRef');
const { saveArReturnReason } = require('../../utils/returnReason');
const { headerDims, lineDims, ensureDetailDimColumns, detailDimParams, assertRequiredDims, assertRequiredBranch } = require('../../utils/glDims');
const { computeSalesDiscounts, calcLineAmounts, ensureArDiscountColumns } = require('../../utils/vatCalc');
const { ensureArDocSchema } = require('../../utils/arSchema');
const { paymentRowGlAccount, overlayPaymentAccounts, syncPaymentAccounts } = require('../../utils/paymentAccounts');

// ตรวจวงเงินเครดิตก่อนโพสต์ (ตั้งหนี้/เพิ่มหนี้/ลดหนี้) — เกินวงเงินและยังไม่ได้รับอนุมัติที่ครอบคลุมยอด = throw CREDIT_LIMIT
const checkArCreditForPost = async (client, header, id, row) => {
    const d = (await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id=$1`, [header.doc_id])).rows[0];
    if (!d || !AR_CHECK_TYPES.includes(d.sys_doc_type)) return;
    await assertCreditForPost(client, {
        customerId: header.customer_id, amount: arDocAmount(d.sys_doc_type, header.total_amount_lc),
        excludeArId: id || 0, row,
    });
};
const sendArError = (res, err) => res.status(httpStatus(err)).json({
    error: err.message, ...(err.code ? { code: err.code, credit: err.credit } : {}),
});

// พนักงานขายของเอกสาร (รายชื่อ — สัดส่วนอยู่ที่ข้อมูลลูกค้า) — ใบแจ้งหนี้/เพิ่มหนี้/ลดหนี้
const ensureArSalesperson = (db) => ensureSalespersonTable(db, 'ar_transaction_salesperson', 'ar_transaction', 'header_id');

// ส่วนลดเอกสารขาย (ใบแจ้งหนี้/ใบเพิ่มหนี้/ใบลดหนี้ที่มีรายการ): ขั้นบันได "10+5+2" + เงินของรายการ + ส่วนลดท้ายบิล % และเงินสด
// ปันส่วนเข้ารายการ (utils/vatCalc.computeSalesDiscounts) — ยอดเงินทุกช่องหน้าจอคำนวณมา ฝั่งนี้คำนวณซ้ำเพื่อเก็บ
// ส่วนประกอบของส่วนลดและตรวจว่าส่วนลดรวมก่อน VAT ตรงกัน, ประเภทอื่นล้างค่า
const AR_SALES_DISCOUNT_TYPES = ['10', '30', '50'];
const applyArSalesDiscounts = async (client, header, details) => {
    const sysDocType = (await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id=$1`, [header.doc_id])).rows[0]?.sys_doc_type;
    if (!AR_SALES_DISCOUNT_TYPES.includes(String(sysDocType))) {
        header.bill_discount_percent = 0;
        header.cash_discount_amount = 0;
        for (const d of details || []) { d.discount_text = null; d.line_discount_amount = 0; d.bill_discount_amount = 0; }
        return;
    }
    // หน้าจอเดิมส่งเฉพาะ discount_percent — ถือเป็นส่วนลดขั้นเดียว
    const rows = (details || []).map(d => ({
        item_code: d.item_code,
        discount_text: d.discount_text !== undefined ? d.discount_text : (Number(d.discount_percent) ? String(Number(d.discount_percent)) : ''),
        line_discount_amount: d.line_discount_amount,
    }));
    computeSalesDiscounts(rows, {
        billDiscountPercent: header.bill_discount_percent, cashDiscountAmount: header.cash_discount_amount,
        priceOf: (r) => details[rows.indexOf(r)].unit_price_fc, qtyOf: (r) => details[rows.indexOf(r)].quantity ?? 1,
    });
    rows.forEach((r, i) => {
        const d = details[i];
        const a = calcLineAmounts({ qty: d.quantity ?? 1, price: d.unit_price_fc, discountAmount: r.discount_amount,
            vatRate: d.vat_rate, noVat: d.vat_type === 'NOVAT', priceIncludesVat: header.price_includes_vat === true });
        if (Math.abs(a.discount - (Number(d.discount_amount_fc) || 0)) > 0.05) {
            const err = new Error(`${d.item_code || `รายการที่ ${i + 1}`}: ยอดส่วนลด (${Number(d.discount_amount_fc || 0).toFixed(2)}) ไม่ตรงกับที่คำนวณได้ (${a.discount.toFixed(2)}) — กรุณาเปิดเอกสารใหม่แล้วบันทึกอีกครั้ง`);
            err.status = 400;
            throw err;
        }
        d.discount_text = r.discount_text;
        d.line_discount_amount = r.line_discount_amount;
        d.bill_discount_amount = r.bill_discount_amount;
        d.discount_percent = r.discount_percent;
    });
};
const saveArBillDiscount = (client, id, header) => client.query(
    `UPDATE ar_transaction SET bill_discount_percent=$1, cash_discount_amount=$2 WHERE id=$3`,
    [Number(header.bill_discount_percent) || 0, Number(header.cash_discount_amount) || 0, id]);

// --- Helper: Generate Document Number (supports per-branch counter) ---
// เลขที่เอกสาร: ตัวสร้างกลาง ข้ามเลขที่ใช้แล้ว (utils/docNumber.js, user 2026-11-29)
const generateDocNo = (client, docId, date, branchId = null) => require('../../utils/docNumber').generateDocNo(client, docId, date, branchId);

// --- Helper: ยอดหักเงินมัดจำ (apply_type 'inv_advance' ตอนตั้งหนี้ / 'advance' ตอนรับชำระ) แยกส่วนก่อน VAT และ VAT
// ตามสัดส่วน VAT ของใบมัดจำ (ใบมัดจำลง Cr เงินมัดจำรับเฉพาะส่วนก่อน VAT และออกภาษีขายไปแล้วตอนรับมัดจำ) — ยอดสกุลเงิน
// หลักคิดที่อัตราของใบมัดจำ (ตรงกับที่ลงบัญชีมัดจำไว้) user-approved 2026-10-31 ดู project_vat_discount_deposit
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// VAT รอตัดของใบมัดจำ (บรรทัดที่ติ๊ก "VAT รอตัด") — ตอนรับมัดจำลง Cr ภาษีขายยังไม่ถึงกำหนด ยังไม่ขึ้นรายงานภาษีขาย
// ตอนหักมัดจำในใบขาย ใบขายออก VAT เต็มจำนวนอยู่แล้ว จึงแค่ล้างบัญชีภาษีรอตัด (Dr) ไม่ต้องกลับรายการภาษีขาย
const depositDeferredVatSql = (alias, col = 'vat_amount_lc') => `(SELECT COALESCE(SUM(dt.${col}), 0) FROM ar_transaction_detail dt
    WHERE dt.header_id = ${alias}.id AND dt.is_deferred_vat = TRUE AND dt.vat_type <> 'NOVAT')`;
const depositParts = async (client, apply) => {
    const dep = (await client.query(`
        SELECT t.id, t.doc_no, t.customer_id, t.currency_code, t.exchange_rate, t.status,
               t.total_amount_lc, t.vat_amount_lc, t.balance_amount_lc, d.sys_doc_type,
               (SELECT dt.vat_rate FROM ar_transaction_detail dt WHERE dt.header_id = t.id AND dt.vat_type <> 'NOVAT'
                 ORDER BY dt.is_deferred_vat LIMIT 1) AS vat_rate,
               ${depositDeferredVatSql('t')} AS deferred_vat_lc,
               -- ฐานภาษีของบรรทัดที่ออก VAT ไปแล้ว (ใช้เป็นฐานของรายการภาษีขายติดลบ)
               (SELECT COALESCE(SUM(dt.subtotal_lc), 0) FROM ar_transaction_detail dt WHERE dt.header_id = t.id
                   AND dt.vat_type <> 'NOVAT' AND dt.is_deferred_vat IS NOT TRUE AND COALESCE(dt.vat_amount_lc, 0) <> 0) AS vat_base_lc,
               s.advance_account_id, -- บัญชีเงินมัดจำรับที่ใบมัดจำลงไว้ (ล้างบัญชีเดียวกัน)
               s.vat_pending_output_account_id -- บัญชีภาษีขายยังไม่ถึงกำหนดที่ใบมัดจำลงไว้
          FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
          LEFT JOIN ar_gl_account_setup s ON s.doc_code = d.doc_code WHERE t.id = $1`, [apply.applied_to_id])).rows[0];
    if (!dep) throw new Error('ไม่พบใบรับเงินมัดจำที่หัก');
    const fc = Number(apply.applied_amount_fc) || 0;
    const total = Number(dep.total_amount_lc) || 0;
    const pendVat = Number(dep.deferred_vat_lc) || 0;
    // สัดส่วนต่อยอดมัดจำ: VAT ที่ออกแล้ว / VAT รอตัด / ฐานภาษีของ VAT ที่ออกแล้ว
    const ratio = total ? (Number(dep.vat_amount_lc) - pendVat) / total : 0;
    const pendRatio = total ? pendVat / total : 0;
    const baseRatio = total ? (Number(dep.vat_base_lc) || 0) / total : 0;
    const legLc = round2(fc * (Number(dep.exchange_rate) || 1));
    const vatLc = round2(legLc * ratio), vatFc = round2(fc * ratio);
    const pendLc = round2(legLc * pendRatio), pendFc = round2(fc * pendRatio);
    return { dep, fc, legLc, vatLc, vatFc, pendLc, pendFc, ratio, pendRatio, baseRatio,
        netLc: round2(legLc - vatLc - pendLc), netFc: round2(fc - vatFc - pendFc),
        vtBaseLc: vatLc ? round2(legLc * baseRatio) : 0, vtBaseFc: vatLc ? round2(fc * baseRatio) : 0 };
};
const depositPendingAccount = (dep) => {
    const acc = Number(dep.vat_pending_output_account_id) || null;
    if (!acc) throw new Error(`ใบมัดจำ ${dep.doc_no} มี VAT รอตัด แต่ยังไม่ได้ตั้งค่าบัญชีภาษีขายยังไม่ถึงกำหนด (VAT รอตัด) ของประเภทเอกสารรับมัดจำ`);
    return acc;
};

// ภาษีขายของมัดจำที่ถูกหัก — บันทึกติดลบในเอกสารที่หัก (ใบแจ้งหนี้หรือใบเสร็จ) เพื่อไม่ให้ภาษีของส่วนมัดจำถูกนับซ้ำ
const insertDepositVtReversal = async (client, headerId, header, part) => {
    if (!part.vatLc) return;
    await client.query(`
        INSERT INTO vt_transaction
        (module_code, vat_type, doc_id, source_header_id, source_detail_id,
         doc_no, doc_date, vat_rate,
         base_amount_lc, vat_amount_lc, base_amount_fc, vat_amount_fc,
         currency_id, exchange_rate,
         customer_id, entity_name, entity_tax_id, entity_branch_code,
         created_by)
        VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
                COALESCE($16, (SELECT tax_id FROM ar_customer WHERE id = $14)), ${branchCodeSql('ar_customer', '$14')},$17)
    `, [
        'AR', 'OUTPUT_VAT', header.doc_id, headerId,
        header.doc_no, header.doc_date, part.dep.vat_rate ?? 7,
        -(part.vtBaseLc ?? part.netLc), -part.vatLc, -(part.vtBaseFc ?? part.netFc), -part.vatFc,
        header.currency_id || null, header.exchange_rate || 1,
        header.customer_id, header.customer_name_th || '', header.customer_tax_id || null,
        header.created_by || null,
    ]);
};

// GL ของการหักเงินมัดจำตอนตั้งหนี้ (apply_type 'inv_advance'): ลูกหนี้ลดลงเท่ายอดที่หัก แทนด้วย Dr เงินมัดจำรับ (ส่วนก่อน VAT)
// + Dr ภาษีขาย (VAT ของมัดจำที่ออกไปแล้ว) — ภาษีขายสุทธิของใบนี้จึงเท่ากับ VAT ของ (ยอดขาย − มัดจำก่อน VAT) ตามใบกำกับภาษี
// หักมัดจำ ส่วนต่างอัตราแลกเปลี่ยน (อัตราใบแจ้งหนี้ − อัตรามัดจำ) ลงกำไร/ขาดทุน — ใช้ร่วมกับใบแจ้งหนี้ที่ IM สร้างอัตโนมัติ
// คืน { lines, reduceLc, reduceFc, parts } — ผู้เรียกลดยอด Dr ลูกหนี้ด้วย reduceLc/Fc และบันทึกภาษีขายติดลบจาก parts
const buildInvAdvanceGl = async (client, invAdvances, { customerId, currencyCode, exchangeRate, vatAccountId, advanceAccountId, fxGainAccountId, fxLossAccountId }) => {
    const lines = [], parts = [];
    let reduceLc = 0, reduceFc = 0;
    for (const a of invAdvances) {
        const part = await depositParts(client, a);
        const { dep } = part;
        if (dep.sys_doc_type !== '60' || dep.status !== 'Posted') throw new Error(`${dep.doc_no} ไม่ใช่ใบรับเงินมัดจำที่ Post แล้ว`);
        if (Number(dep.customer_id) !== Number(customerId)) throw new Error(`ใบมัดจำ ${dep.doc_no} เป็นของลูกค้าอื่น`);
        if ((dep.currency_code || '') !== (currencyCode || '')) throw new Error(`ใบมัดจำ ${dep.doc_no} คนละสกุลเงินกับใบแจ้งหนี้`);
        if (Number(dep.balance_amount_lc) < -0.01) throw new Error(`หักมัดจำ ${dep.doc_no} เกินยอดคงเหลือ`);
        if (part.vatLc && !vatAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชีภาษีขาย');
        const depAdvanceAccountId = Number(dep.advance_account_id) || advanceAccountId;
        if (!depAdvanceAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชีเงินมัดจำรับ (ประเภทเอกสารรับมัดจำ หรือประเภทเอกสารนี้)');
        lines.push({ account_id: depAdvanceAccountId, description: `หักเงินมัดจำ ${dep.doc_no}`,
            debit_lc: part.netLc, credit_lc: 0, debit_fc: part.netFc, credit_fc: 0 });
        if (part.vatLc) lines.push({ account_id: vatAccountId, description: `ภาษีขายของมัดจำ ${dep.doc_no}`,
            debit_lc: part.vatLc, credit_lc: 0, debit_fc: part.vatFc, credit_fc: 0 });
        // VAT รอตัดของมัดจำ — ล้างบัญชีภาษีขายยังไม่ถึงกำหนด (ภาษีส่วนนี้รวมอยู่ในภาษีขายเต็มจำนวนของใบนี้แล้ว)
        if (part.pendLc) lines.push({ account_id: depositPendingAccount(dep), description: `ล้าง VAT รอตัดของมัดจำ ${dep.doc_no}`,
            debit_lc: part.pendLc, credit_lc: 0, debit_fc: part.pendFc, credit_fc: 0 });
        const arLc = round2(part.fc * exchangeRate);
        const fx = round2(arLc - part.legLc);
        if (fx !== 0) {
            const fxAcc = fx > 0 ? fxLossAccountId : fxGainAccountId;
            if (!fxAcc) throw new Error('ยังไม่ได้ตั้งค่าบัญชีกำไร/ขาดทุนจากอัตราแลกเปลี่ยน');
            lines.push({ account_id: fxAcc, description: `ผลต่างอัตราแลกเปลี่ยนมัดจำ ${dep.doc_no}`,
                debit_lc: fx > 0 ? fx : 0, credit_lc: fx < 0 ? -fx : 0, debit_fc: 0, credit_fc: 0 });
        }
        reduceLc += arLc; reduceFc += part.fc;
        parts.push(part);
    }
    return { lines, reduceLc: round2(reduceLc), reduceFc: round2(reduceFc), parts };
};

// --- Helper: Insert VAT records (เฉพาะรายการที่ไม่ใช่ VAT รอตัดบัญชี) ---
const insertVtRecords = async (client, headerId, header, details, sysDocType) => {
    // is_deferred_vat = true → ข้าม เพราะจะบันทึกตอนรับชำระแทน
    // บรรทัดอัตรา 0% / ยกเว้นภาษี (ภาษี 0) บันทึกด้วย — แบบ ภ.พ.30 ต้องแยกยอดขายสองกลุ่มนี้ (user 2026-12-04, project_vt_redesign)
    await ensureVtSchema(client);
    // ย้อนสร้างครั้งแรก (vtSchema) อาจสร้างบรรทัดอัตรา 0 ของเอกสารที่กำลังโพสต์นี้ไปแล้ว — ลบก่อนบันทึกใหม่ กันซ้ำ
    await client.query(`DELETE FROM vt_transaction WHERE module_code = 'AR' AND source_header_id = $1 AND created_by = 'system' AND vat_amount_lc = 0`, [headerId]);
    const zeroCodes = await zeroRateCodes(client);
    const vatDetails = details.filter(d =>
        d.vat_type && d.vat_type !== 'NOVAT' &&
        (Number(d.vat_amount_fc) !== 0 || (zeroCodes.has(d.vat_type) && Number(d.subtotal_lc || 0) !== 0)) &&
        !d.is_deferred_vat
    );
    // ลดหนี้ ('50','55') และคืนเงินมัดจำ ('65' — กลับรายการภาษีขายที่ออกตอนรับมัดจำ) → VAT เป็นลบ (ลดยอดภาษีขาย)
    const vatSign = (['50', '55', '65'].includes(sysDocType)) ? -1 : 1;

    for (const d of vatDetails) {
        await client.query(`
            INSERT INTO vt_transaction
            (module_code, vat_type, doc_id, source_header_id, source_detail_id,
             doc_no, doc_date, vat_rate,
             base_amount_lc, vat_amount_lc, base_amount_fc, vat_amount_fc,
             currency_id, exchange_rate,
             customer_id, entity_name, entity_tax_id, entity_branch_code,
             created_by, vat_code)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
                    COALESCE($17, (SELECT tax_id FROM ar_customer WHERE id = $15)), ${branchCodeSql('ar_customer', '$15')},$18,$19)
        `, [
            'AR', 'OUTPUT_VAT', header.doc_id, headerId, d.id || null,
            header.doc_no, header.doc_date, zeroCodes.has(d.vat_type) ? 0 : (d.vat_rate ?? 7),
            (d.subtotal_lc || 0) * vatSign, (d.vat_amount_lc || 0) * vatSign,
            (d.subtotal_fc || 0) * vatSign, (d.vat_amount_fc || 0) * vatSign,
            header.currency_id || null, header.exchange_rate || 1,
            header.customer_id, header.customer_name_th || '',
            header.customer_tax_id || null,
            header.created_by || null, d.vat_type || null,
        ]);
    }
};

// --- Helper: Insert deferred VAT records at receipt time ---
// คำนวณ VAT รอตัดบัญชี สำหรับ invoice ที่มี deferred VAT lines ตามสัดส่วนที่ชำระ
// ส่วน VAT รอตัดบัญชีที่ใบรับชำระรับรู้ ต่อบรรทัดของใบแจ้งหนี้ (B4, user 2026-12-30)
//   ไม่ใช่ครั้งสุดท้าย: ยอดของบรรทัด × (ยอด FC ที่ชำระ ÷ ยอด FC ของใบแจ้งหนี้) ปัด 2 ตำแหน่ง
//   ครั้งที่ชำระครบ (ยอดคงค้างนับเฉพาะเอกสารที่โพสต์ = 0): ยอดของบรรทัด − ที่ใบรับชำระอื่นรับรู้ไปแล้ว → บัญชีภาษีรอตัดไม่เหลือเศษ
const deferredVatParts = async (client, receiptId, invoiceApplies) => {
    const parts = [];
    for (const a of invoiceApplies || []) {
        const invoiceId = Number(a.applied_to_id);
        const appliedFc = Number(a.applied_amount_fc) || 0;
        if (!invoiceId || !appliedFc) continue;
        const inv = (await client.query(`
            SELECT i.total_amount_fc::float8 AS total_fc,
                   (i.total_amount_fc
                    + COALESCE((SELECT SUM(x.applied_amount_fc) FROM ar_transaction_apply x JOIN ar_transaction s ON s.id = x.transaction_id AND s.status = 'Posted'
                                 WHERE x.applied_to_id = i.id AND x.apply_type = 'dn_ref'), 0)
                    - COALESCE((SELECT SUM(x.applied_amount_fc) FROM ar_transaction_apply x JOIN ar_transaction s ON s.id = x.transaction_id AND s.status = 'Posted'
                                 WHERE x.applied_to_id = i.id AND x.apply_type NOT IN ('dn_ref','bc_invoice','bc_advance','bc_cn')), 0)
                    - COALESCE((SELECT SUM(x.applied_amount_fc) FROM ar_transaction_apply x
                                 WHERE x.transaction_id = i.id AND x.apply_type = 'inv_advance'), 0))::float8 AS remaining_fc
              FROM ar_transaction i WHERE i.id = $1`, [invoiceId])).rows[0];
        if (!inv || !inv.total_fc) continue;
        const final = inv.remaining_fc <= 0.005;
        const ratio = appliedFc / inv.total_fc;
        const rows = (await client.query(`
            SELECT d.id, d.vat_rate, d.vat_type, d.subtotal_lc::float8 AS sub_lc, d.subtotal_fc::float8 AS sub_fc,
                   d.vat_amount_lc::float8 AS vat_lc, d.vat_amount_fc::float8 AS vat_fc,
                   COALESCE(v.base_lc, 0) AS r_base_lc, COALESCE(v.vat_lc, 0) AS r_vat_lc,
                   COALESCE(v.base_fc, 0) AS r_base_fc, COALESCE(v.vat_fc, 0) AS r_vat_fc
              FROM ar_transaction_detail d
              LEFT JOIN LATERAL (
                   SELECT SUM(base_amount_lc)::float8 AS base_lc, SUM(vat_amount_lc)::float8 AS vat_lc,
                          SUM(base_amount_fc)::float8 AS base_fc, SUM(vat_amount_fc)::float8 AS vat_fc
                     FROM vt_transaction v
                    WHERE v.module_code = 'AR' AND v.vat_type = 'VAT_DEFERRED' AND v.source_detail_id = d.id
                      AND v.source_header_id <> $2 AND COALESCE(v.is_voided, FALSE) = FALSE) v ON TRUE
             WHERE d.header_id = $1 AND d.is_deferred_vat = TRUE AND d.vat_type <> 'NOVAT'`, [invoiceId, receiptId])).rows;
        for (const d of rows) {
            const p = final
                ? { baseLc: round2(d.sub_lc - d.r_base_lc), vatLc: round2(d.vat_lc - d.r_vat_lc), baseFc: round2(d.sub_fc - d.r_base_fc), vatFc: round2(d.vat_fc - d.r_vat_fc) }
                : { baseLc: round2(d.sub_lc * ratio), vatLc: round2(d.vat_lc * ratio), baseFc: round2(d.sub_fc * ratio), vatFc: round2(d.vat_fc * ratio) };
            if (!p.vatLc && !p.vatFc) continue;
            parts.push({ detailId: d.id, vatRate: d.vat_rate, ...p });
        }
    }
    return parts;
};

// บันทึกรายงานภาษี VAT รอตัดบัญชีที่รับรู้ — ใช้ส่วนเดียวกับรายการบัญชี (receiptHeader._deferredParts จาก postGlEntry)
const insertDeferredVtRecordsForReceipt = async (client, receiptHeaderId, receiptHeader) => {
    for (const p of receiptHeader._deferredParts || []) {
        await client.query(`
            INSERT INTO vt_transaction
            (module_code, vat_type, doc_id, source_header_id, source_detail_id,
             doc_no, doc_date, vat_rate,
             base_amount_lc, vat_amount_lc, base_amount_fc, vat_amount_fc,
             currency_id, exchange_rate,
             customer_id, entity_name, entity_tax_id, entity_branch_code,
             created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
                COALESCE($17, (SELECT tax_id FROM ar_customer WHERE id = $15)), ${branchCodeSql('ar_customer', '$15')},$18)
        `, [
            'AR', 'VAT_DEFERRED', receiptHeader.doc_id, receiptHeaderId, p.detailId,
            receiptHeader.doc_no, receiptHeader.doc_date, p.vatRate ?? 7,
            p.baseLc, p.vatLc, p.baseFc, p.vatFc,
            receiptHeader.currency_id || null, receiptHeader.exchange_rate || 1,
            receiptHeader.customer_id, receiptHeader.customer_name_th || '',
            receiptHeader.customer_tax_id || null,
            receiptHeader.created_by || null,
        ]);
    }
};

// --- Helper: Resolve GL account for a payment row ---
// Priority: payment_method.gl_account_id → cm_bank_account.gl_account_id → ar_gl_account_setup.cash_account_id
const resolvePaymentGlAccount = async (client, payment, setup, fallbackCashAccountId) => {
    // 1. บัญชีของวิธีรับชำระ ณ ตอนโพสต์ (utils/paymentAccounts.js — ค่าปัจจุบันของวิธีชำระ, ไม่มีวิธีชำระแล้วใช้ค่าที่เก็บไว้)
    const pmGl = await paymentRowGlAccount(client, payment);
    if (pmGl) return pmGl;
    // 2. cm_bank_account.gl_account_id
    if (payment.cm_bank_account_id) {
        const baRes = await client.query(
            `SELECT gl_account_id FROM cm_bank_account WHERE id = $1`, [payment.cm_bank_account_id]
        );
        if (baRes.rows.length > 0 && baRes.rows[0].gl_account_id)
            return Number(baRes.rows[0].gl_account_id);
    }
    // 3. ar_gl_account_setup per-payment-type account
    if (setup) {
        const typeMap = {
            'CHECK':            setup.check_account_id,
            'TRANSFER':         setup.transfer_account_id,
            'CREDIT_CARD':      setup.credit_card_account_id,
            'DEBIT_CARD':       setup.debit_card_account_id,
            'QR_CODE':          setup.qr_code_account_id,
            'MOBILE_BANKING':   setup.mobile_banking_account_id,
            'BILL_OF_EXCHANGE': setup.bill_of_exchange_account_id,
        };
        const perTypeId = typeMap[payment.payment_method_type];
        if (perTypeId) return Number(perTypeId);
    }
    // 4. fallback: ar_gl_account_setup.cash_account_id
    return fallbackCashAccountId || null;
};

// --- Helper: รายการเงินเข้า/ออกบัญชีธนาคารของ AR 60/65/80 (utils/cmBankItems.js) ---
const postCmReceiptsHelper = (client, arTransactionId, glEntryId) => syncPartyBankItems(client, 'AR', arTransactionId, glEntryId);

// --- Helper: Post GL Entry for AR transaction ---
// reservedGlDocNo: เลขที่รายการบัญชีเดิมของเอกสารที่ถอยเป็นร่าง (ar_transaction.gl_doc_no) — โพสต์ใหม่ใช้เลขเดิม
const postGlEntry = async (client, headerId, header, details, docNo, reservedGlDocNo = null) => {
    // Find open period
    const periodRes = await client.query(
        `SELECT id FROM gl_posting_period
         WHERE $1::date BETWEEN period_start_date AND period_end_date
         AND gl_status = 'OPEN' LIMIT 1`,
        [header.doc_date]
    );
    if (periodRes.rows.length === 0) throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่ ${header.doc_date}`);
    const periodId = periodRes.rows[0].id;

    // Fetch sysDocType early to determine which accounts are needed
    const docTypeRes = await client.query(
        `SELECT sys_doc_type FROM sa_module_document WHERE id = $1 LIMIT 1`, [header.doc_id]
    );
    const sysDocType       = docTypeRes.rows[0]?.sys_doc_type || '';
    const isReceipt        = sysDocType === '80'; // Receipt ใช้ '80' (BC='70' ไม่ลงบัญชี)
    const isCreditNote     = ['50', '55'].includes(sysDocType);
    const isAdvanceReceipt = sysDocType === '60';
    const isAdvanceRefund  = sysDocType === '65';
    const isRevenueBased   = ['10', '30', '35', '50', '55'].includes(sysDocType);

    // --- บัญชีลูกหนี้: ลูกค้า > กลุ่มลูกค้า > ประเภทเอกสาร (utils/arAccount.js) ---
    // หาใหม่ทุกครั้งตอนโพสต์ ไม่ใช้ header.ar_account_id ที่ค้างในร่าง แล้วเก็บบัญชีที่ใช้จริงไว้ที่เอกสาร
    // ไม่ต้องใช้บัญชีลูกหนี้สำหรับ รับเงินมัดจำ (60) และ คืนเงินมัดจำ (65)
    let arAccountId = null;
    if (!isAdvanceReceipt && !isAdvanceRefund) {
        arAccountId = await resolveArAccountId(client, { customerId: header.customer_id, docId: header.doc_id });
        if (!arAccountId) throw new Error('ไม่พบบัญชีลูกหนี้สำหรับการลงบัญชี กรุณาตั้งค่าที่ลูกค้า กลุ่มลูกค้า หรือการตั้งค่ารหัสบัญชีของประเภทเอกสาร');
    }
    if (arAccountId) await client.query(`UPDATE ar_transaction SET ar_account_id = $1 WHERE id = $2`, [arAccountId, headerId]);

    // --- Query ar_gl_account_setup เพื่อดึงบัญชีที่ต้องใช้ใน GL ---
    const setupRes = await client.query(
        `SELECT s.gl_doc_id, s.vat_output_account_id, s.vat_pending_output_account_id,
                s.discount_account_id, s.cash_account_id, s.advance_account_id,
                s.revenue_account_id,
                s.check_account_id, s.transfer_account_id, s.credit_card_account_id,
                s.debit_card_account_id, s.qr_code_account_id, s.mobile_banking_account_id,
                s.bill_of_exchange_account_id,
                s.fx_gain_account_id, s.fx_loss_account_id, s.wht_account_id,
                s.receipt_fee_account_id, s.receipt_fee_limit
         FROM ar_gl_account_setup s
         JOIN sa_module_document d ON d.doc_code = s.doc_code
         WHERE d.id = $1 LIMIT 1`,
        [header.doc_id]
    );
    const setup = setupRes.rows[0] || {};

    // gl_doc_id ต้องได้มาจาก ar_gl_account_setup เท่านั้น ห้ามใช้ AR doc_id แทน
    const glDocId = setup.gl_doc_id;
    if (!glDocId) throw new Error('ยังไม่ได้ตั้งค่า GL Document Type ใน ar_gl_account_setup สำหรับประเภทเอกสารนี้');

    let glDocNo = reservedGlDocNo || await generateDocNo(client, glDocId, header.doc_date, header.branch_id);
    if (!glDocNo) glDocNo = `GL-${docNo}`;

    // บัญชี VAT output, VAT รอตัดบัญชี, ส่วนลด, เงินสด, มัดจำรับ
    const vatAccountId        = Number(setup.vat_output_account_id)         || Number(header.vat_account_id) || null;
    const vatPendingAccountId = Number(setup.vat_pending_output_account_id) || null;
    const discountAccountId   = Number(setup.discount_account_id)           || null;
    const cashAccountId           = Number(setup.cash_account_id)           || null;
    const advanceAccountId        = Number(setup.advance_account_id)        || null;
    const defaultRevenueAccountId = Number(setup.revenue_account_id)        || null;
    const fxGainAccountId         = Number(setup.fx_gain_account_id)        || null;
    const fxLossAccountId         = Number(setup.fx_loss_account_id)        || null;
    const whtAccountId            = Number(setup.wht_account_id)            || null; // ภาษีถูกหัก ณ ที่จ่าย (รับชำระ)
    const exchangeRate        = Number(header.exchange_rate) || 1;

    // Resolve created_by เป็น integer user_id (gl_entry_header.created_by เป็น INT FK)
    let createdByUserId = null;
    if (header.created_by) {
        const userRes = await client.query(
            `SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`,
            [header.created_by]
        );
        if (userRes.rows.length > 0) createdByUserId = userRes.rows[0].id;
    }

    // Insert GL entry header
    // doc_no = เลขที่ GL ที่ generate ใหม่, ref_doc_no = เลขที่เอกสาร AR ต้นทาง
    const glHeaderSql = `
        INSERT INTO gl_entry_header
        (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description,
         currency_id, exchange_rate, status,
         total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc,
         created_by, ref_doc_id, ref_doc_no, external_source_id, ref_doc_date, branch_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Posted',$10,$11,$12,$13,$14,$15,$16,$17,$3,$18)
        RETURNING id
    `;
    // สาขาของเอกสาร (บันทึกแล้วก่อน Post) → หัวรายการบัญชี = ยอดสะสม/รายงาน GL ตามสาขา (user-approved 2026-11-18)
    const branchId = (await client.query(`SELECT branch_id FROM ar_transaction WHERE id = $1`, [headerId])).rows[0]?.branch_id
        ?? (Number(header.branch_id) || null);
    const totalDebit = Number(header.total_amount_lc) || 0;
    const glHeaderParams = [
        glDocId, glDocNo, header.doc_date, header.doc_date, periodId,
        header.ref_no || null, header.description || null,
        header.currency_id || 1, header.exchange_rate || 1,
        totalDebit, totalDebit,
        Number(header.total_amount_fc) || 0, Number(header.total_amount_fc) || 0,
        createdByUserId, header.doc_id, docNo, headerId, branchId,
    ];
    const glHeaderRes = await client.query(glHeaderSql, glHeaderParams);
    const glEntryId = glHeaderRes.rows[0].id;
    await client.query(`UPDATE ar_transaction SET gl_doc_no=$1 WHERE id=$2`, [glDocNo, headerId]);

    // Build GL detail lines
    // มิติ: บรรทัดรายได้/ส่วนลดของแต่ละบรรทัดเอกสารใช้มิติของบรรทัดนั้น (ช่องว่างใช้ของหัวเอกสาร) บรรทัดอื่นใช้มิติหัวเอกสาร
    const glDetails = [];
    const hDims = headerDims(header);

    if (isRevenueBased) {
        // ===== Invoice / Debit Note (30,35) / Credit Note (50,55) =====
        // DR: AR Account (total_amount_lc)
        glDetails.push({
            account_id: arAccountId,
            description: `AR ${docNo}`,
            debit_lc: totalDebit,
            credit_lc: 0,
            debit_fc: Number(header.total_amount_fc) || 0,
            credit_fc: 0,
        });
        // CR: Revenue per line + VAT (แยก immediate vs deferred)
        // ถ้าตั้งค่า discount_account_id ไว้: CR Revenue = ยอดรวม (ก่อนหักส่วนลด), DR Discount = ยอดส่วนลด
        // ถ้าไม่ได้ตั้งค่า: CR Revenue = ยอดสุทธิ (หลังหักส่วนลดแล้ว)
        for (const d of details) {
            if (d.revenue_account_id) {
                const dims = lineDims(d, hDims);
                const discFc = Number(d.discount_amount_fc) || 0;
                const discLc = discFc * exchangeRate;
                const netLc  = Number(d.subtotal_lc) || 0;
                const netFc  = Number(d.subtotal_fc) || 0;

                if (discountAccountId && discLc > 0) {
                    // บรรทัดรายได้: CR ยอดรวมก่อนส่วนลด (gross)
                    const grossLc = netLc + discLc;
                    const grossFc = netFc + discFc;
                    if (grossLc !== 0) {
                        glDetails.push({
                            account_id: Number(d.revenue_account_id),
                            description: d.description || d.item_name || '',
                            debit_lc: 0,
                            credit_lc: grossLc,
                            debit_fc: 0,
                            credit_fc: grossFc,
                            dims,
                        });
                    }
                    // บรรทัดส่วนลด: DR ส่วนลดรายได้
                    glDetails.push({
                        account_id: discountAccountId,
                        description: `ส่วนลด ${docNo}`,
                        debit_lc: discLc,
                        credit_lc: 0,
                        debit_fc: discFc,
                        credit_fc: 0,
                        dims,
                    });
                } else if (netLc !== 0) {
                    // ไม่มีบัญชีส่วนลด: CR รายได้สุทธิ
                    glDetails.push({
                        account_id: Number(d.revenue_account_id),
                        description: d.description || d.item_name || '',
                        debit_lc: 0,
                        credit_lc: netLc,
                        debit_fc: 0,
                        credit_fc: netFc,
                        dims,
                    });
                }
            }
            if (Number(d.vat_amount_lc) !== 0) {
                if (d.is_deferred_vat) {
                    // CR: ภาษีขายรอตัดบัญชี (Deferred VAT Output)
                    if (vatPendingAccountId) {
                        glDetails.push({
                            account_id: vatPendingAccountId,
                            description: `VAT รอตัดบัญชี ${docNo}`,
                            debit_lc: 0,
                            credit_lc: Number(d.vat_amount_lc) || 0,
                            debit_fc: 0,
                            credit_fc: Number(d.vat_amount_fc) || 0,
                        });
                    }
                } else {
                    // CR: ภาษีขายผลผลิต (Immediate VAT Output)
                    if (vatAccountId) {
                        glDetails.push({
                            account_id: vatAccountId,
                            description: `VAT ${docNo}`,
                            debit_lc: 0,
                            credit_lc: Number(d.vat_amount_lc) || 0,
                            debit_fc: 0,
                            credit_fc: Number(d.vat_amount_fc) || 0,
                        });
                    }
                }
            }
        }

        // กรณีไม่มี detail rows (เช่น '35', '55' ระบุใบแจ้งหนี้) → ใช้ default revenue account จาก setup
        // glDetails ตอนนี้มีแค่ AR entry (1 บรรทัด) หมายความว่าไม่มีรายได้/VAT จาก detail
        // ไม่มีบรรทัดแต่หัวเอกสารมี VAT — ยอดเต็มจะเข้ารายได้โดยไม่ลง/ลดภาษีขายและไม่เข้ารายงานภาษี จึงไม่ให้ Post (M4 2026-12-28)
        if (glDetails.length === 1 && Math.abs(Number(header.vat_amount_lc) || 0) > 0.005) {
            throw new Error('เอกสารที่มีภาษีมูลค่าเพิ่มต้องระบุรายการ เพื่อลงบัญชีภาษีขายและรายงานภาษีให้ถูกต้อง');
        }
        if (glDetails.length === 1 && defaultRevenueAccountId && totalDebit > 0) {
            glDetails.push({
                account_id: defaultRevenueAccountId,
                description: `รายได้ ${docNo}`,
                debit_lc: 0,
                credit_lc: totalDebit,
                debit_fc: 0,
                credit_fc: Number(header.total_amount_fc) || 0,
            });
        }

        // สำหรับ Credit Note (50,55): กลับทิศทาง Debit/Credit ทั้งหมด
        // Invoice/DN: DR AR, CR Revenue, CR VAT
        // Credit Note: DR Revenue, DR VAT, CR AR
        if (isCreditNote) {
            for (const d of glDetails) {
                [d.debit_lc, d.credit_lc] = [d.credit_lc, d.debit_lc];
                [d.debit_fc, d.credit_fc] = [d.credit_fc, d.debit_fc];
            }
        }

        // ใบแจ้งหนี้ ('10') หักเงินมัดจำตอนตั้งหนี้ (apply_type 'inv_advance') — ดู buildInvAdvanceGl
        const invAdvances = (header._applies || []).filter(a => a.apply_type === 'inv_advance');
        if (invAdvances.length) {
            if (sysDocType !== '10') throw new Error('หักเงินมัดจำตอนตั้งหนี้ได้เฉพาะใบแจ้งหนี้');
            const adv = await buildInvAdvanceGl(client, invAdvances, {
                customerId: header.customer_id, currencyCode: header.currency_code, exchangeRate,
                vatAccountId, advanceAccountId, fxGainAccountId, fxLossAccountId,
            });
            glDetails.push(...adv.lines);
            header._depositParts = adv.parts;
            glDetails[0].debit_lc = round2(glDetails[0].debit_lc - adv.reduceLc);
            glDetails[0].debit_fc = round2(glDetails[0].debit_fc - adv.reduceFc);
        }
    } else if (isAdvanceReceipt) {
        // ===== รับเงินมัดจำ (60) =====
        // DR: เงินสด/ธนาคาร (แยกตามวิธีรับชำระ ถ้ามี ถ้าไม่มีใช้ cash_account_id) — ยอดเต็มรวม VAT
        // CR: เงินมัดจำรับ (advance_account_id) — สุทธิจาก VAT
        // CR: VAT ขาย (vat_output_account_id) — ถ้ามีการระบุ VAT ในรายการมัดจำ
        const payments60 = header._payments || [];
        if (payments60.length > 0) {
            for (const p of payments60) {
                const pAmount = Number(p.amount_lc) || 0;
                if (pAmount === 0) continue;
                const pGlAccountId = await resolvePaymentGlAccount(client, p, setup, cashAccountId);
                if (pGlAccountId) {
                    glDetails.push({
                        account_id: pGlAccountId,
                        description: `รับมัดจำ ${p.payment_method_code || ''} ${docNo}`,
                        debit_lc: pAmount,
                        credit_lc: 0,
                        debit_fc: Number(p.amount_fc) || pAmount,
                        credit_fc: 0,
                    });
                }
            }
        } else if (cashAccountId && totalDebit > 0) {
            glDetails.push({
                account_id: cashAccountId,
                description: `รับมัดจำ ${docNo}`,
                debit_lc: totalDebit,
                credit_lc: 0,
                debit_fc: Number(header.total_amount_fc) || 0,
                credit_fc: 0,
            });
        }

        const advanceVatLc = (details || []).reduce((s, d) => s + (Number(d.vat_amount_lc) || 0), 0);
        const advanceVatFc = (details || []).reduce((s, d) => s + (Number(d.vat_amount_fc) || 0), 0);
        const advanceNetLc = totalDebit - advanceVatLc;
        const advanceNetFc = (Number(header.total_amount_fc) || 0) - advanceVatFc;
        // บรรทัดที่ติ๊ก VAT รอตัด → Cr ภาษีขายยังไม่ถึงกำหนด (ยังไม่ขึ้นรายงานภาษีขาย — รับรู้ตอนขายที่หักมัดจำนี้)
        const isPend = (d) => d.is_deferred_vat && d.vat_type !== 'NOVAT';
        const pendVatLc = round2((details || []).filter(isPend).reduce((s, d) => s + (Number(d.vat_amount_lc) || 0), 0));
        const pendVatFc = round2((details || []).filter(isPend).reduce((s, d) => s + (Number(d.vat_amount_fc) || 0), 0));
        if (pendVatLc > 0.005) {
            if (!vatPendingAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชีภาษีขายยังไม่ถึงกำหนด (VAT รอตัด) ของประเภทเอกสารรับมัดจำ');
            glDetails.push({ account_id: vatPendingAccountId, description: `ภาษีขายยังไม่ถึงกำหนด (มัดจำ) ${docNo}`,
                debit_lc: 0, credit_lc: pendVatLc, debit_fc: 0, credit_fc: pendVatFc });
        }

        if (advanceAccountId) {
            glDetails.push({
                account_id: advanceAccountId,
                description: `มัดจำรับ ${docNo}`,
                debit_lc: 0,
                credit_lc: advanceNetLc,
                debit_fc: 0,
                credit_fc: advanceNetFc,
            });
        }
        if (advanceVatLc - pendVatLc > 0.005 && vatAccountId) {
            glDetails.push({
                account_id: vatAccountId,
                description: `ภาษีขาย (มัดจำ) ${docNo}`,
                debit_lc: 0,
                credit_lc: round2(advanceVatLc - pendVatLc),
                debit_fc: 0,
                credit_fc: round2(advanceVatFc - pendVatFc),
            });
        }
    } else if (isAdvanceRefund) {
        // ===== คืนเงินมัดจำ (65) =====
        // DR: เงินมัดจำรับ (advance_account_id) — สุทธิจาก VAT
        // DR: กลับรายการ VAT ขาย (vat_output_account_id) — ตามสัดส่วนของมัดจำเดิมที่มี VAT
        // CR: เงินสด/ธนาคาร (cash_account_id) — ยอดเต็มที่จ่ายคืนจริง

        // คำนวณ VAT ที่ต้อง reverse ตามสัดส่วนของแต่ละใบมัดจำเดิมที่ถูกคืน
        let refundVatLc = 0;
        let refundVatFc = 0;
        const refundPend = new Map(); // บัญชีภาษีรอตัดของใบมัดจำ → { lc, fc }
        const refundAdvAcc = new Map(); // บัญชีเงินมัดจำรับของใบมัดจำ → น้ำหนัก (ยอดที่คืน)
        const refundApplies = (header._applies || []).filter(a => (a.apply_type || '') === 'advance_refund');
        for (const a of refundApplies) {
            const advId     = a.applied_to_id;
            const appliedFc = Number(a.applied_amount_fc) || 0;
            if (!advId || appliedFc === 0) continue;
            const advRes = await client.query(
                `SELECT t.id, t.doc_no, t.total_amount_fc, t.vat_amount_fc, t.vat_amount_lc,
                        ${depositDeferredVatSql('t')} AS pend_lc, ${depositDeferredVatSql('t', 'vat_amount_fc')} AS pend_fc,
                        s.vat_pending_output_account_id, s.advance_account_id
                   FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
                   LEFT JOIN ar_gl_account_setup s ON s.doc_code = d.doc_code WHERE t.id = $1`, [advId]
            );
            if (advRes.rows.length === 0) continue;
            const adv = advRes.rows[0];
            const advTotalFc = Number(adv.total_amount_fc) || 0;
            if (advTotalFc === 0) continue;
            const ratio = appliedFc / advTotalFc;
            refundVatFc += (Number(adv.vat_amount_fc) - Number(adv.pend_fc)) * ratio;
            refundVatLc += (Number(adv.vat_amount_lc) - Number(adv.pend_lc)) * ratio;
            const depAcc = Number(adv.advance_account_id) || advanceAccountId;
            if (depAcc) refundAdvAcc.set(depAcc, (refundAdvAcc.get(depAcc) || 0) + appliedFc);
            if (Number(adv.pend_lc)) {
                const acc = depositPendingAccount(adv);
                const cur = refundPend.get(acc) || { lc: 0, fc: 0 };
                refundPend.set(acc, { lc: cur.lc + Number(adv.pend_lc) * ratio, fc: cur.fc + Number(adv.pend_fc) * ratio });
            }
        }
        const refundPendLc = [...refundPend.values()].reduce((s, v) => s + v.lc, 0);
        const refundPendFc = [...refundPend.values()].reduce((s, v) => s + v.fc, 0);

        const advanceNetLc = round2(totalDebit - refundVatLc - refundPendLc);
        const advanceNetFc = round2((Number(header.total_amount_fc) || 0) - refundVatFc - refundPendFc);
        for (const [acc, v] of refundPend) {
            glDetails.push({ account_id: acc, description: `กลับรายการ VAT รอตัด (คืนมัดจำ) ${docNo}`,
                debit_lc: round2(v.lc), credit_lc: 0, debit_fc: round2(v.fc), credit_fc: 0 });
        }

        // ส่วนก่อน VAT ล้างบัญชีเงินมัดจำที่ใบมัดจำแต่ละใบลงไว้ (แบ่งตามยอดที่คืน) — ไม่ได้ตั้งจึงใช้ของประเภทเอกสารนี้
        const advGroups = [...refundAdvAcc.entries()];
        if (!advGroups.length && advanceAccountId) advGroups.push([advanceAccountId, 1]);
        const advW = advGroups.reduce((s, [, w]) => s + w, 0) || 1;
        let restLc = advanceNetLc, restFc = advanceNetFc;
        advGroups.forEach(([acc, w], i) => {
            const last = i === advGroups.length - 1;
            const lc = last ? round2(restLc) : round2(advanceNetLc * w / advW);
            const fc = last ? round2(restFc) : round2(advanceNetFc * w / advW);
            restLc -= lc; restFc -= fc;
            glDetails.push({ account_id: acc, description: `คืนมัดจำ ${docNo}`,
                debit_lc: lc, credit_lc: 0, debit_fc: fc, credit_fc: 0 });
        });
        if (refundVatLc > 0.005 && vatAccountId) {
            glDetails.push({
                account_id: vatAccountId,
                description: `กลับรายการภาษีขาย (คืนมัดจำ) ${docNo}`,
                debit_lc: refundVatLc,
                credit_lc: 0,
                debit_fc: refundVatFc,
                credit_fc: 0,
            });
        }
        // ตามช่องทางรับ/จ่ายเงินจริง (โอน/เช็ค → บัญชีธนาคาร) แบบเดียวกับใบมัดจำ — ไม่มีช่องทางจึงใช้บัญชีเงินสดของประเภทเอกสาร
        const paymentsRf = header._payments || [];
        if (paymentsRf.some(p => Number(p.amount_lc))) {
            for (const p of paymentsRf) {
                const pAmount = Number(p.amount_lc) || 0;
                if (pAmount === 0) continue;
                const pGlAccountId = await resolvePaymentGlAccount(client, p, setup, cashAccountId);
                if (pGlAccountId) {
                    glDetails.push({ account_id: pGlAccountId, description: `จ่ายคืนมัดจำ ${p.payment_method_code || ''} ${docNo}`,
                        credit_lc: pAmount, debit_lc: 0, credit_fc: Number(p.amount_fc) || pAmount, debit_fc: 0 });
                }
            }
        } else if (cashAccountId) {
            glDetails.push({
                account_id: cashAccountId,
                description: `จ่ายคืนมัดจำ ${docNo}`,
                credit_lc: totalDebit, debit_lc: 0,
                credit_fc: Number(header.total_amount_fc) || 0, debit_fc: 0,
            });
        }
    } else {
        // ===== Receipt (80) =====

        // แยก applies ออกเป็น invoice applies, advance deductions และ CN deductions
        const allApplies = header._applies || [];
        const invoiceApplies    = allApplies.filter(a => (a.apply_type || 'invoice') === 'invoice');
        const advanceDeductions = allApplies.filter(a => a.apply_type === 'advance');
        const cnDeductions      = allApplies.filter(a => a.apply_type === 'cn');

        const totalInvoiceApplied   = invoiceApplies.reduce((s, a) => s + (Number(a.applied_amount_lc) || 0), 0);
        const totalAdvanceDeducted  = advanceDeductions.reduce((s, a) => s + (Number(a.applied_amount_lc) || 0), 0);
        const totalCnDeducted       = cnDeductions.reduce((s, a) => s + (Number(a.applied_amount_lc) || 0), 0);
        const totalInvoiceAppliedFc  = invoiceApplies.reduce((s, a) => s + (Number(a.applied_amount_fc) || 0), 0);
        const totalAdvanceDeductedFc = advanceDeductions.reduce((s, a) => s + (Number(a.applied_amount_fc) || 0), 0);
        const totalCnDeductedFc      = cnDeductions.reduce((s, a) => s + (Number(a.applied_amount_fc) || 0), 0);

        // ดึง exchange_rate ของ invoice แต่ละใบ สำหรับคำนวณ LC ที่อัตรา invoice (เพื่อล้างยอด AR และคำนวณ FX)
        const invoiceRateMap = {};
        for (const a of [...invoiceApplies, ...cnDeductions]) {
            if (a.applied_to_id && !invoiceRateMap[a.applied_to_id]) {
                const rr = await client.query(
                    'SELECT exchange_rate FROM ar_transaction WHERE id=$1', [a.applied_to_id]);
                invoiceRateMap[a.applied_to_id] = Number(rr.rows[0]?.exchange_rate || 1);
            }
        }
        // LC ที่อัตรา invoice (ใช้ล้างยอด AR account)
        const totalInvoiceAtInvRate = invoiceApplies.reduce((s, a) =>
            s + (Number(a.applied_amount_fc) || 0) * (invoiceRateMap[a.applied_to_id] || 1), 0);
        const totalCnAtInvRate = cnDeductions.reduce((s, a) =>
            s + (Number(a.applied_amount_fc) || 0) * (invoiceRateMap[a.applied_to_id] || 1), 0);

        // ภาษีที่ลูกค้าหัก ณ ที่จ่าย — Dr ภาษีถูกหัก ณ ที่จ่าย (ยอดเงินที่รับ = ยอดตัดหนี้ − มัดจำ − ลดหนี้ − WHT)
        const totalWhtLc = round2((header._whts || []).reduce((s, w) => s + (Number(w.wht_amount_lc) || 0), 0));
        if (totalWhtLc > 0) {
            if (!whtAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชีภาษีถูกหัก ณ ที่จ่าย ในการตั้งค่ารหัสบัญชีของประเภทเอกสารรับชำระนี้');
            glDetails.push({
                account_id: whtAccountId,
                description: `ภาษีถูกหัก ณ ที่จ่าย ${docNo}`,
                debit_lc: totalWhtLc,
                credit_lc: 0,
                debit_fc: round2(totalWhtLc / exchangeRate),
                credit_fc: 0,
            });
        }

        // ค่าธรรมเนียม/ส่วนขาดที่ยอมรับ (C8) และยอดรับเกินที่เก็บเป็นเครดิตของลูกค้า (C9) — ยอด LC ตามอัตราของใบรับชำระ
        const feeFc = round2(header.fee_amount_fc), excessFc = round2(header.excess_amount_fc);
        const feeLc = round2(feeFc * exchangeRate), excessLc = round2(excessFc * exchangeRate);
        if (feeFc < 0 || excessFc < 0) throw Object.assign(new Error('ค่าธรรมเนียมและยอดรับเกินต้องไม่ติดลบ'), { status: 400 });
        if (feeFc > 0 && excessFc > 0) throw Object.assign(new Error('ใส่ค่าธรรมเนียม/ส่วนขาด กับ ยอดรับเกิน พร้อมกันไม่ได้'), { status: 400 });
        if (feeLc > 0) {
            if (!invoiceApplies.length) throw Object.assign(new Error('ค่าธรรมเนียม/ส่วนขาดใช้ได้เมื่อมีใบแจ้งหนี้ที่รับชำระ'), { status: 400 });
            if (!setup.receipt_fee_account_id) throw Object.assign(new Error('ยังไม่ได้ตั้งค่าบัญชีค่าธรรมเนียม/ส่วนขาดรับชำระ ในการตั้งค่ารหัสบัญชีของประเภทเอกสารรับชำระนี้'), { status: 400 });
            const limit = Number(setup.receipt_fee_limit) || 0;
            if (feeLc > limit + 0.005) throw Object.assign(new Error(`ค่าธรรมเนียม/ส่วนขาด ${feeLc.toFixed(2)} เกินวงเงินที่ตั้งไว้ ${limit.toFixed(2)} บาท`), { status: 400 });
            glDetails.push({
                account_id: Number(setup.receipt_fee_account_id),
                description: `ค่าธรรมเนียม/ส่วนขาดรับชำระ ${docNo}`,
                debit_lc: feeLc, credit_lc: 0, debit_fc: feeFc, credit_fc: 0,
            });
        }

        // วิธีรับชำระต้องรวมเท่ายอดเงินที่รับ (B5) — ไม่ให้ผ่านไปแจ้งว่าเดบิตไม่เท่าเครดิต
        const payments70 = header._payments || [];
        const paidLc = round2(payments70.reduce((t, p) => t + (Number(p.amount_lc) || 0), 0));
        if (totalDebit > 0.005 && !payments70.length) {
            throw Object.assign(new Error(`ยังไม่ได้ระบุวิธีรับชำระ (ยอดที่ต้องรับ ${totalDebit.toFixed(2)})`), { status: 400 });
        }
        if (payments70.length && Math.abs(paidLc - totalDebit) > 0.01) {
            throw Object.assign(new Error(`ยอดวิธีรับชำระ ${paidLc.toFixed(2)} ไม่เท่ากับยอดที่ต้องรับ ${totalDebit.toFixed(2)} (${paidLc > totalDebit ? 'รับเกิน' : 'รับขาด'} ${Math.abs(paidLc - totalDebit).toFixed(2)})`), { status: 400 });
        }

        // DR: Cash/Bank Account — แยกตามวิธีรับชำระ (ถ้ามี) ถ้าไม่มีใช้ cash_account_id เดียว
        // totalDebit = header.total_amount_lc = cash component only
        // (Flutter คำนวณ total = invoiceApplied - advanceDeducted - cnDeducted แล้วส่งมา)
        if (payments70.length > 0 && totalDebit > 0) {
            for (const p of payments70) {
                const pAmount = Number(p.amount_lc) || 0;
                if (pAmount === 0) continue;
                const pGlAccountId = await resolvePaymentGlAccount(client, p, setup, cashAccountId);
                if (pGlAccountId) {
                    glDetails.push({
                        account_id: pGlAccountId,
                        description: `รับชำระ ${p.payment_method_code || ''} ${docNo}`,
                        debit_lc: pAmount,
                        credit_lc: 0,
                        debit_fc: Number(p.amount_fc) || pAmount,
                        credit_fc: 0,
                    });
                }
            }
        } else if (cashAccountId && totalDebit > 0) {
            glDetails.push({
                account_id: cashAccountId,
                description: `รับชำระ ${docNo}`,
                debit_lc: totalDebit,
                credit_lc: 0,
                debit_fc: Number(header.total_amount_fc) || 0,
                credit_fc: 0,
            });
        }

        // CR: AR Account — ใช้ยอด LC ที่อัตรา invoice (เพื่อล้างยอด AR ให้ถูกต้อง)
        // ล้างเข้าบัญชีลูกหนี้ที่ใบแจ้งหนี้/ใบลดหนี้แต่ละใบลงไว้ (ไม่มีใบอ้างอิงใช้บัญชีของใบรับชำระ)
        const arCreditLc = totalInvoiceAtInvRate > 0
            ? (totalInvoiceAtInvRate - totalCnAtInvRate)
            : totalDebit + totalWhtLc + feeLc;
        const arCreditFc = totalInvoiceAppliedFc > 0
            ? (totalInvoiceAppliedFc - totalCnDeductedFc)
            : (Number(header.total_amount_fc) || 0) + round2(totalWhtLc / exchangeRate);
        if (arAccountId && arCreditLc > 0) {
            const byAccount = new Map(); // account_id → { lc, fc }
            const addTo = (acc, lc, fc) => {
                const cur = byAccount.get(acc) || { lc: 0, fc: 0 };
                byAccount.set(acc, { lc: cur.lc + lc, fc: cur.fc + fc });
            };
            if (totalInvoiceAtInvRate > 0) {
                for (const [list, sign] of [[invoiceApplies, 1], [cnDeductions, -1]]) {
                    for (const a of list) {
                        const fc = Number(a.applied_amount_fc) || 0;
                        if (!fc) continue;
                        const acc = (a.applied_to_id && await postedArAccountId(client, a.applied_to_id)) || arAccountId;
                        addTo(acc, sign * fc * (invoiceRateMap[a.applied_to_id] || 1), sign * fc);
                    }
                }
            } else {
                addTo(arAccountId, arCreditLc, arCreditFc);
            }
            for (const [acc, amt] of byAccount) {
                if (Math.abs(amt.lc) < 0.005 && Math.abs(amt.fc) < 0.005) continue;
                // ใบลดหนี้มากกว่าใบแจ้งหนี้ในบัญชีเดียวกัน → เดบิตบัญชีนั้น
                glDetails.push({
                    account_id: acc,
                    description: `ชำระหนี้ ${docNo}`,
                    debit_lc: amt.lc < 0 ? -amt.lc : 0,
                    credit_lc: amt.lc > 0 ? amt.lc : 0,
                    debit_fc: amt.fc < 0 ? -amt.fc : 0,
                    credit_fc: amt.fc > 0 ? amt.fc : 0,
                });
            }
        }

        // ยอดรับเกิน → เครดิตของลูกค้าในบัญชีลูกหนี้ (ใช้หักในใบรับชำระครั้งต่อไปแบบเดียวกับใบลดหนี้) — ไม่มีใบแจ้งหนี้ = ยอดทั้งใบอยู่ในบรรทัดลูกหนี้ข้างบนแล้ว
        if (excessLc > 0 && totalInvoiceAtInvRate > 0) {
            if (!arAccountId) throw new Error('ไม่พบบัญชีลูกหนี้สำหรับยอดรับเกิน');
            glDetails.push({
                account_id: arAccountId,
                description: `รับเกิน (เครดิตลูกค้า) ${docNo}`,
                debit_lc: 0, credit_lc: excessLc, debit_fc: 0, credit_fc: excessFc,
            });
        }

        // FX Gain/Loss — ผลต่างจากอัตราแลกเปลี่ยนที่เปลี่ยนไประหว่าง invoice และ receipt
        // fxNet > 0 = กำไร (receipt_rate > invoice_rate), fxNet < 0 = ขาดทุน
        const fxNet = totalInvoiceApplied - totalInvoiceAtInvRate; // (FC×rec_rate) − (FC×inv_rate)
        if (Math.abs(fxNet) >= 0.005) {
            if (fxNet > 0 && !fxGainAccountId) throw Object.assign(new Error(`มีกำไรจากอัตราแลกเปลี่ยน ${fxNet.toFixed(2)} แต่ยังไม่ได้ตั้งค่าบัญชีกำไรจากอัตราแลกเปลี่ยน ในการตั้งค่ารหัสบัญชีของประเภทเอกสารรับชำระนี้`), { status: 400 });
            if (fxNet < 0 && !fxLossAccountId) throw Object.assign(new Error(`มีขาดทุนจากอัตราแลกเปลี่ยน ${Math.abs(fxNet).toFixed(2)} แต่ยังไม่ได้ตั้งค่าบัญชีขาดทุนจากอัตราแลกเปลี่ยน ในการตั้งค่ารหัสบัญชีของประเภทเอกสารรับชำระนี้`), { status: 400 });
            if (fxNet > 0 && fxGainAccountId) {
                glDetails.push({
                    account_id: fxGainAccountId,
                    description: `กำไรจากอัตราแลกเปลี่ยน ${docNo}`,
                    debit_lc: 0, credit_lc: fxNet,
                    debit_fc: 0, credit_fc: 0,
                });
            } else if (fxNet < 0 && fxLossAccountId) {
                glDetails.push({
                    account_id: fxLossAccountId,
                    description: `ขาดทุนจากอัตราแลกเปลี่ยน ${docNo}`,
                    debit_lc: Math.abs(fxNet), credit_lc: 0,
                    debit_fc: 0, credit_fc: 0,
                });
            }
        }

        // DR: เงินมัดจำรับ (ตัดมัดจำ) — ส่วนก่อน VAT เข้าบัญชีเงินมัดจำรับ ส่วน VAT ของมัดจำ Dr ภาษีขาย (ใบแจ้งหนี้ออก VAT
        // เต็มจำนวนแล้ว VAT ของมัดจำจึงต้องกลับรายการ ไม่งั้นภาษีส่วนมัดจำถูกนับ 2 ครั้ง) — รวมยอดเท่าเดิม
        if (totalAdvanceDeducted > 0) {
            header._depositParts = [];
            let vatLcSum = 0, vatFcSum = 0;
            const advByAcc = new Map(); // บัญชีเงินมัดจำรับที่ใบมัดจำแต่ละใบลงไว้ → { lc, fc } (ล้างบัญชีเดียวกับใบมัดจำ)
            const pendByAcc = new Map(); // VAT รอตัดของมัดจำ → ล้างบัญชีภาษีรอตัดของใบมัดจำ
            for (const a of advanceDeductions) {
                const part = await depositParts(client, a);
                // ใช้ยอด LC ที่หน้าจอส่งมา (applied_amount_lc) เพื่อให้รวมเท่าเดิม แยก VAT ตามสัดส่วนของใบมัดจำ
                const appliedLc = Number(a.applied_amount_lc) || 0;
                const vatLc = round2(appliedLc * part.ratio);
                if (vatLc && vatAccountId) {
                    vatLcSum += vatLc; vatFcSum += part.vatFc;
                    header._depositParts.push({ ...part, vatLc, netLc: round2(appliedLc - vatLc), vtBaseLc: round2(appliedLc * part.baseRatio) });
                }
                const pendLc = round2(appliedLc * part.pendRatio);
                if (pendLc) {
                    const acc = depositPendingAccount(part.dep);
                    const cur = pendByAcc.get(acc) || { lc: 0, fc: 0 };
                    pendByAcc.set(acc, { lc: cur.lc + pendLc, fc: cur.fc + part.pendFc });
                }
                // ส่วนก่อน VAT ล้างบัญชีเงินมัดจำรับของใบมัดจำ (ตั้งค่าบัญชีของประเภทเอกสารมัดจำ) — ไม่ได้ตั้งจึงใช้ของประเภทเอกสารนี้
                const depAcc = Number(part.dep.advance_account_id) || advanceAccountId;
                if (!depAcc) throw new Error(`ยังไม่ได้ตั้งค่าบัญชีเงินมัดจำรับ (ประเภทเอกสารของใบมัดจำ ${part.dep.doc_no} หรือประเภทเอกสารนี้)`);
                const sepVat = !!(vatLc && vatAccountId);
                const curA = advByAcc.get(depAcc) || { lc: 0, fc: 0 };
                advByAcc.set(depAcc, {
                    lc: curA.lc + appliedLc - (sepVat ? vatLc : 0) - pendLc,
                    fc: curA.fc + (Number(a.applied_amount_fc) || 0) - (sepVat ? part.vatFc : 0) - (pendLc ? part.pendFc : 0),
                });
            }
            for (const [acc, v] of advByAcc) {
                glDetails.push({ account_id: acc, description: `ตัดมัดจำ ${docNo}`,
                    debit_lc: round2(v.lc), credit_lc: 0, debit_fc: round2(v.fc), credit_fc: 0 });
            }
            for (const [acc, v] of pendByAcc) {
                glDetails.push({ account_id: acc, description: `ล้าง VAT รอตัดของมัดจำที่ตัด ${docNo}`,
                    debit_lc: round2(v.lc), credit_lc: 0, debit_fc: round2(v.fc), credit_fc: 0 });
            }
            if (vatLcSum) {
                glDetails.push({
                    account_id: vatAccountId,
                    description: `ภาษีขายของมัดจำที่ตัด ${docNo}`,
                    debit_lc: round2(vatLcSum), credit_lc: 0, debit_fc: round2(vatFcSum), credit_fc: 0,
                });
            }
        }

        // VAT รอตัดบัญชีที่รับรู้ (B4): ตามสัดส่วนยอด FC ที่ชำระ ปัด 2 ตำแหน่ง — ครั้งที่ชำระครบรับรู้ยอดที่เหลือทั้งหมด
        // รายการเดียวกันใช้ทั้งรายการบัญชีและรายงานภาษี (insertDeferredVtRecordsForReceipt)
        header._deferredParts = await deferredVatParts(client, headerId, invoiceApplies);
        const totalDeferredVatLc = round2(header._deferredParts.reduce((t, p) => t + p.vatLc, 0));
        const totalDeferredVatFc = round2(header._deferredParts.reduce((t, p) => t + p.vatFc, 0));

        // DR: ภาษีขายรอตัดบัญชี → CR: ภาษีขายผลผลิต (รับรู้ VAT รอตัดบัญชี)
        if (totalDeferredVatLc > 0 && vatPendingAccountId && vatAccountId) {
            glDetails.push({
                account_id: vatPendingAccountId,
                description: `รับรู้ VAT รอตัดบัญชี ${docNo}`,
                debit_lc: totalDeferredVatLc,
                credit_lc: 0,
                debit_fc: totalDeferredVatFc,
                credit_fc: 0,
            });
            glDetails.push({
                account_id: vatAccountId,
                description: `VAT รอตัดบัญชี ${docNo}`,
                debit_lc: 0,
                credit_lc: totalDeferredVatLc,
                debit_fc: 0,
                credit_fc: totalDeferredVatFc,
            });
        }
    }

    // อัปเดต total_debit/credit ของ GL header ให้ตรงกับ detail lines จริง
    const totalDbLc = glDetails.reduce((s, r) => s + (r.debit_lc  || 0), 0);
    const totalCrLc = glDetails.reduce((s, r) => s + (r.credit_lc || 0), 0);
    const totalDbFc = glDetails.reduce((s, r) => s + (r.debit_fc  || 0), 0);
    const totalCrFc = glDetails.reduce((s, r) => s + (r.credit_fc || 0), 0);
    await client.query(
        `UPDATE gl_entry_header SET total_debit_lc=$1, total_credit_lc=$2, total_debit_fc=$3, total_credit_fc=$4 WHERE id=$5`,
        [totalDbLc, totalCrLc, totalDbFc, totalCrFc, glEntryId]
    );

    // ตรวจมิติที่บัญชีบังคับ (gl_account_dim_rule) ต่อบรรทัดรายการบัญชี ก่อน insert
    await assertRequiredDims(client, glDetails, hDims);
    await assertRequiredBranch(client, glDetails, branchId);

    const detailSql = `
        INSERT INTO gl_entry_detail
        (header_id, line_no, account_id, description,
         debit_lc, credit_lc, debit_fc, credit_fc,
         branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    `;
    let lineNo = 1;
    for (const row of glDetails) {
        await client.query(detailSql, [
            glEntryId, lineNo++, row.account_id, row.description,
            row.debit_lc, row.credit_lc, row.debit_fc, row.credit_fc,
            row.branch_id || null,
            ...(row.dims || hDims),
        ]);
    }

    // เดบิต = เครดิต ก่อน COMMIT (utils/glBalance.js) — ยอดตัดชำระ/วิธีชำระไม่ตรงกัน หรือขาดบัญชีที่ตั้งค่า จะไม่ถูกบันทึก
    await assertGlBalanced(client, glEntryId, docNo);

    return glEntryId;
};

// --- Helper: คำนวณยอดรับชำระ/คงค้างของใบแจ้งหนี้ (และมัดจำ/ลดหนี้) จาก apply ทั้งหมดที่อ้างถึง ---
// นับเฉพาะเอกสารที่ยังไม่ยกเลิก/ลบ (ร่างนับด้วย เพื่อกันยอดซ้ำระหว่างทำร่าง)
// bc_* (ใบวางบิล) ไม่กระทบยอด, dn_ref (ใบเพิ่มหนี้อ้างใบแจ้งหนี้) เพิ่มยอดคงค้าง
const recalcInvoiceBalances = async (client, invoiceIds) => {
    const ids = [...new Set((invoiceIds || []).map(Number).filter(Boolean))];
    if (ids.length === 0) return;
    await client.query(`
        UPDATE ar_transaction t SET
            paid_amount_lc    = x.paid + x.self_adv,
            balance_amount_lc = (CASE WHEN x.is_rc THEN t.excess_amount_lc ELSE t.total_amount_lc END) + x.dn - x.paid - x.self_adv,
            updated_at = NOW()
          FROM (SELECT inv.id,
                       -- ใบรับชำระที่มียอดรับเกิน: ฐาน = ยอดรับเกิน (เครดิตลูกค้า) ไม่ใช่ยอดเงินทั้งใบ (C9)
                       (inv.excess_amount_lc > 0 AND EXISTS (SELECT 1 FROM sa_module_document rd WHERE rd.id = inv.doc_id AND rd.sys_doc_type = '80')) AS is_rc,
                       -- มัดจำที่ใบแจ้งหนี้หักเองตอนตั้งหนี้ (แถว apply ของตัวเอง apply_type 'inv_advance')
                       COALESCE((SELECT SUM(sa.applied_amount_fc) * inv.exchange_rate FROM ar_transaction_apply sa
                                  WHERE sa.transaction_id = inv.id AND sa.apply_type = 'inv_advance'
                                    AND inv.status NOT IN ('Void', 'Deleted')), 0) AS self_adv,
                       COALESCE(SUM(a.applied_amount_fc * inv.exchange_rate)
                                FILTER (WHERE a.apply_type NOT IN ('dn_ref','bc_invoice','bc_advance','bc_cn')), 0) AS paid,
                       COALESCE(SUM(a.applied_amount_fc * inv.exchange_rate)
                                FILTER (WHERE a.apply_type = 'dn_ref'), 0) AS dn
                  FROM ar_transaction inv
                  LEFT JOIN ar_transaction_apply a ON a.applied_to_id = inv.id
                       AND EXISTS (SELECT 1 FROM ar_transaction s
                                    WHERE s.id = a.transaction_id AND s.status NOT IN ('Void', 'Deleted'))
                 WHERE inv.id = ANY($1::int[])
                 GROUP BY inv.id) x
         WHERE t.id = x.id`, [ids]);
    await recalcBillCollections(client, ids);
};

// ยอดคงค้างของใบวางบิล (A2, user 2026-12-30): คำนวณจากใบแจ้งหนี้/มัดจำ/ลดหนี้ในใบวางบิล นับเฉพาะเอกสารที่โพสต์แล้ว
//   แต่ละใบ = min(ยอดที่วางบิล, ยอดคงค้างจริง) — ใบแจ้งหนี้บวก มัดจำ/ลดหนี้ที่หักในใบวางบิลลบ → รับชำระบางส่วนไม่ล้างใบวางบิลทั้งใบอีกต่อไป
//   (เดิม: ใบรับชำระที่อ้างเลขที่ใบวางบิลตั้งยอดใบวางบิลเป็น 0 เสมอ / ถอย-ยกเลิกคืนยอดเต็ม)
const recalcBillCollections = async (client, targetIds) => {
    const ids = [...new Set((targetIds || []).map(Number).filter(Boolean))];
    if (!ids.length) return;
    await client.query(`
        WITH bcs AS (
            SELECT DISTINCT a.transaction_id AS id FROM ar_transaction_apply a
              JOIN ar_transaction b ON b.id = a.transaction_id AND b.status = 'Posted'
             WHERE a.apply_type IN ('bc_invoice','bc_advance','bc_cn') AND a.applied_to_id = ANY($1::int[])),
        rem AS (
            SELECT ba.transaction_id AS bc_id,
                   SUM((CASE WHEN ba.apply_type = 'bc_invoice' THEN 1 ELSE -1 END)
                       * LEAST(ba.applied_amount_lc, GREATEST(0, tg.rem))) AS amt
              FROM ar_transaction_apply ba
              JOIN bcs ON bcs.id = ba.transaction_id
              CROSS JOIN LATERAL (
                   SELECT (CASE WHEN t.excess_amount_lc > 0 AND EXISTS (SELECT 1 FROM sa_module_document rd WHERE rd.id = t.doc_id AND rd.sys_doc_type = '80')
                                THEN t.excess_amount_lc ELSE t.total_amount_lc END)
                          + COALESCE((SELECT SUM(x.applied_amount_fc) * t.exchange_rate FROM ar_transaction_apply x
                                        JOIN ar_transaction s ON s.id = x.transaction_id AND s.status = 'Posted'
                                       WHERE x.applied_to_id = t.id AND x.apply_type = 'dn_ref'), 0)
                          - COALESCE((SELECT SUM(x.applied_amount_fc) * t.exchange_rate FROM ar_transaction_apply x
                                        JOIN ar_transaction s ON s.id = x.transaction_id AND s.status = 'Posted'
                                       WHERE x.applied_to_id = t.id AND x.apply_type NOT IN ('dn_ref','bc_invoice','bc_advance','bc_cn')), 0)
                          - COALESCE((SELECT SUM(x.applied_amount_fc) * t.exchange_rate FROM ar_transaction_apply x
                                       WHERE x.transaction_id = t.id AND x.apply_type = 'inv_advance' AND t.status = 'Posted'), 0) AS rem
                     FROM ar_transaction t WHERE t.id = ba.applied_to_id) tg
             WHERE ba.apply_type IN ('bc_invoice','bc_advance','bc_cn')
             GROUP BY ba.transaction_id)
        UPDATE ar_transaction b SET balance_amount_lc = GREATEST(0, ROUND(rem.amt, 2)), updated_at = NOW()
          FROM rem WHERE b.id = rem.bc_id`, [ids]);
};

// เอกสารที่ apply ของเอกสารนี้อ้างถึง (ไม่รวมใบวางบิล bc_* เพราะไม่กระทบยอด)
const appliedTargetIds = async (client, transactionId) => (await client.query(
    `SELECT DISTINCT applied_to_id FROM ar_transaction_apply
      WHERE transaction_id = $1 AND apply_type NOT IN ('bc_invoice','bc_advance','bc_cn')`,
    [transactionId])).rows.map(r => r.applied_to_id);

// --- ถอยเป็นร่าง / ยกเลิก: ตรวจว่าทำได้หรือไม่ ---
// คืน null = ทำได้ หรือ { code, ref } = ทำไม่ได้ (หน้าจอใช้ code แสดงเหตุผล 2 ภาษา, ref = เลขที่เอกสารที่อ้างอิง)
const AR_REVERSE_INFO_SQL = `
    SELECT t.id, t.doc_no, t.status, t.gl_entry_id, d.sys_doc_type,
           p.ar_status, gp.gl_status AS gl_period_status,
           EXISTS (SELECT 1 FROM im_transaction i WHERE i.linked_ar_transaction_id = t.id OR i.linked_ar_receipt_id = t.id) AS from_im,
           (SELECT string_agg(DISTINCT s.doc_no, ', ')
              FROM ar_transaction_apply a JOIN ar_transaction s ON s.id = a.transaction_id
             WHERE a.applied_to_id = t.id AND a.transaction_id <> t.id
               AND s.status NOT IN ('Void', 'Deleted')) AS applied_by,
           (SELECT string_agg(r.doc_no, ', ')
              FROM ar_transaction r JOIN sa_module_document rd ON rd.id = r.doc_id
             WHERE d.sys_doc_type = '70' AND rd.sys_doc_type = '80' AND r.ref_no = t.doc_no
               AND r.status NOT IN ('Void', 'Deleted')) AS bc_paid_by,
           (SELECT string_agg(DISTINCT to_char(fr.reval_date, 'DD/MM/YYYY'), ', ')
              FROM ar_fx_revaluation_detail fd JOIN ar_fx_revaluation fr ON fr.id = fd.revaluation_id
             WHERE fd.invoice_id = t.id AND fr.status NOT IN ('Void', 'Deleted')) AS in_fx_reval,
           (SELECT string_agg(DISTINCT to_char(ar.run_date, 'DD/MM/YYYY'), ', ')
              FROM ar_allowance_run_detail ad JOIN ar_allowance_run ar ON ar.id = ad.run_id
             WHERE ad.invoice_id = t.id AND ar.status NOT IN ('Void', 'Deleted')) AS in_allowance,
           ${bankItemsClearedSql('AR', 't')} AS cm_cleared
      FROM ar_transaction t
      JOIN sa_module_document d ON d.id = t.doc_id
      LEFT JOIN gl_posting_period p  ON p.id = t.period_id
      LEFT JOIN gl_entry_header   g  ON g.id = t.gl_entry_id
      LEFT JOIN gl_posting_period gp ON gp.id = g.period_id
     WHERE t.id = $1`;
// คอลัมน์ของรายการธนาคาร (cm_receipt/cm_payment) ที่ subquery cm_cleared ใช้ — เพิ่มก่อนอ่านเสมอ
// im_transaction.linked_ar_receipt_id = ใบเสร็จที่ขายเงินสด ('33') สร้างให้ (from_im)
const queryARReverseInfo = async (db, id) => {
    await ensureBankItemColumns(db);
    await ensureArDocSchema(db);
    return db.query(AR_REVERSE_INFO_SQL, [id]);
};

// เงื่อนไขที่ใช้ร่วมกันระหว่างถอยกับยกเลิก: มีเอกสารอื่นอ้างอิงอยู่
const getArDependentBlock = (r) => {
    if (r.from_im) return { code: 'IM_SOURCE' };
    if (r.applied_by) return { code: 'APPLIED', ref: r.applied_by };
    if (r.bc_paid_by) return { code: 'BC_PAID', ref: r.bc_paid_by };
    if (r.in_fx_reval) return { code: 'FX_REVAL', ref: r.in_fx_reval };
    if (r.in_allowance) return { code: 'ALLOWANCE', ref: r.in_allowance };
    if (r.cm_cleared) return { code: 'CM_CLEARED', ref: r.cm_cleared };
    return null;
};

// ถอยเป็นร่าง (Posted → Draft): งวด AR ของเอกสารและงวด GL ของรายการบัญชียังเปิด และไม่มีเอกสารอื่นอ้างอิง
// ใบวางบิล (70) ไม่มีรายการบัญชีอยู่แล้ว ส่วนเอกสารอื่นที่ไม่มีรายการบัญชี = ยอดยกมาที่นำเข้า
const getArReverseBlock = (r) => {
    if (r.status !== 'Posted') return { code: 'NOT_REVERSIBLE' };
    if (!r.gl_entry_id && r.sys_doc_type !== '70') return { code: 'IMPORTED' };
    if (r.ar_status !== 'OPEN' || (r.gl_period_status && r.gl_period_status !== 'OPEN')) return { code: 'PERIOD_CLOSED' };
    return getArDependentBlock(r);
};

// ยกเลิก (Posted → Void): ใช้เมื่อถอยเป็นร่างไม่ได้ ไม่ดูงวดของเอกสารเดิม เพราะลงรายการกลับในงวดของวันที่ยกเลิก
const getArVoidBlock = (r) => {
    if (r.status !== 'Posted') return { code: 'NOT_POSTED' };
    return getArDependentBlock(r);
};

const AR_BLOCK_MESSAGES = {
    NOT_REVERSIBLE: 'ถอยได้เฉพาะเอกสารที่โพสต์แล้ว',
    NOT_POSTED:     'ยกเลิกได้เฉพาะเอกสารที่โพสต์แล้ว (เอกสารร่างให้ลบแทน)',
    IM_SOURCE:      'เอกสารนี้สร้างจากโมดูลสินค้าคงคลัง กรุณาทำจากเอกสาร IM ต้นทาง',
    IMPORTED:       'เอกสารยอดยกมาที่นำเข้า ไม่มีรายการบัญชี ถอยเป็นร่างไม่ได้',
    PERIOD_CLOSED:  'งวดบัญชีของเอกสารนี้ปิดแล้ว ถอยเป็นร่างไม่ได้',
    APPLIED:        'มีเอกสารอ้างอิงเอกสารนี้อยู่',
    BC_PAID:        'ใบวางบิลนี้ถูกนำไปรับชำระแล้ว',
    FX_REVAL:       'เอกสารนี้อยู่ในการปรับมูลค่าอัตราแลกเปลี่ยน',
    ALLOWANCE:      'เอกสารนี้อยู่ในการตั้งค่าเผื่อหนี้สงสัยจะสูญ',
    CM_CLEARED:     'รายการรับ/จ่ายเงินผ่านธนาคารของเอกสารนี้เคลียร์/กระทบยอดแล้ว',
};
const arBlockMessage = (b) => AR_BLOCK_MESSAGES[b.code] + (b.ref ? ` (${b.ref})` : '');

// ใช้ภายนอกโมดูล (CM เช็คคืน): เหตุที่ยกเลิกเอกสาร AR ไม่ได้ พร้อมข้อความ หรือ null
const getArVoidBlockById = async (db, id) => {
    const info = (await queryARReverseInfo(db, id)).rows[0];
    if (!info) return null;
    const b = getArVoidBlock(info);
    return b ? { ...b, message: arBlockMessage(b) } : null;
};

// ใช้จาก IM: ใบแจ้งหนี้/ลดหนี้ที่เอกสาร IM สร้างให้ — สถานะ, เหตุที่ถอย/ยกเลิกไม่ได้ (ไม่นับ IM_SOURCE), งวดยังเปิดหรือไม่
// exceptId = ใบเสร็จที่เอกสาร IM เดียวกันสร้างให้ (ขายเงินสด) — ไม่นับเป็นเอกสารอ้างอิง เพราะถอย/ยกเลิกไปพร้อมกัน
const getArLinkedState = async (db, id, exceptId = null) => {
    const info = (await queryARReverseInfo(db, id)).rows[0];
    if (!info) return null;
    if (exceptId && info.applied_by) {
        info.applied_by = (await db.query(`
            SELECT string_agg(DISTINCT s.doc_no, ', ') AS v
              FROM ar_transaction_apply a JOIN ar_transaction s ON s.id = a.transaction_id
             WHERE a.applied_to_id = $1 AND a.transaction_id NOT IN ($1, $2) AND s.status NOT IN ('Void', 'Deleted')`,
            [id, exceptId])).rows[0].v;
    }
    const b = info.status === 'Posted' ? getArDependentBlock({ ...info, from_im: false }) : null;
    return {
        status: info.status, doc_no: info.doc_no, gl_entry_id: info.gl_entry_id,
        block: b ? { ...b, message: arBlockMessage(b) } : null,
        periodOpen: info.ar_status === 'OPEN' && (!info.gl_period_status || info.gl_period_status === 'OPEN'),
    };
};


// --- Helper: create ar_transaction_payment if it doesn't exist yet ---
// ตาราง/คอลัมน์ทำครั้งเดียวต่อฐานข้อมูล (utils/arSchema.js) — ห้าม ALTER TABLE ในการบันทึก (ล็อกทั้งตาราง)
const ensurePaymentTable = (db) => ensureArDocSchema(db);

// --- ภาษีหัก ณ ที่จ่ายของใบรับชำระ (ar_transaction_wht ตาม migrations/20260415_add_wht_and_ar_gl_setup.sql) ---
// ยอดเป็นสกุลเงินบาท (_lc) เหมือน ap_transaction_wht; wht_code/wht_name = snapshot ของ cd_wht_type ตอนบันทึก
const ensureArWhtTable = (db) => ensureArDocSchema(db);
// เก็บเฉพาะใบรับชำระ ('80') — ประเภทอื่นล้างทิ้ง; คืนรายการที่เก็บ (ใช้ลงบัญชีต่อ)
const saveArWhts = async (client, headerId, docId, whts) => {
    await ensureArWhtTable(client);
    await client.query(`DELETE FROM ar_transaction_wht WHERE header_id=$1`, [headerId]);
    const t = await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id=$1`, [docId]);
    const rows = t.rows[0]?.sys_doc_type === '80' ? (whts || []).filter(w => Number(w.wht_amount_lc) > 0) : [];
    let lineNo = 1;
    for (const w of rows) {
        if (Number(w.base_amount_lc) < 0) throw Object.assign(new Error('ฐานภาษีหัก ณ ที่จ่ายต้องไม่ติดลบ'), { status: 400 });
        await client.query(`
            INSERT INTO ar_transaction_wht (header_id, line_no, wht_type_id, wht_code, wht_name, income_type, wht_rate, base_amount_lc, wht_amount_lc,
                certificate_no, description, certificate_date)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [headerId, lineNo++, w.wht_type_id || null, w.wht_code || null, w.wht_name || null, w.income_type || null, Number(w.wht_rate) || 0,
             Number(w.base_amount_lc) || 0, Number(w.wht_amount_lc) || 0, w.certificate_no || null, w.description || null, w.certificate_date || null]);
    }
    const total = round2(rows.reduce((s, w) => s + (Number(w.wht_amount_lc) || 0), 0));
    await client.query(`UPDATE ar_transaction SET wht_amount_lc=$1 WHERE id=$2`, [total, headerId]);
    return rows;
};

// ใบรับชำระ: ค่าธรรมเนียม/ส่วนขาด (C8) และยอดรับเกินที่เก็บเป็นเครดิตลูกค้า (C9) — ประเภทอื่นเป็น 0
//   ยอดคงค้างของใบรับชำระที่มียอดรับเกิน = เครดิตที่ยังใช้ได้ (ใช้หักในใบรับชำระครั้งต่อไปแบบใบลดหนี้)
const saveReceiptExtras = async (client, id, header) => {
    const sys = (await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id = $1`, [header.doc_id])).rows[0]?.sys_doc_type;
    const rate = Number(header.exchange_rate) || 1;
    const feeFc = sys === '80' ? round2(header.fee_amount_fc) : 0;
    const excessFc = sys === '80' ? round2(header.excess_amount_fc) : 0;
    await client.query(`
        UPDATE ar_transaction SET fee_amount_fc = $2::numeric, fee_amount_lc = $3::numeric, excess_amount_fc = $4::numeric, excess_amount_lc = $5::numeric,
               balance_amount_lc = CASE WHEN $5::numeric > 0 THEN $5::numeric ELSE balance_amount_lc END
         WHERE id = $1`, [id, feeFc, round2(feeFc * rate), excessFc, round2(excessFc * rate)]);
};

// --- 1. Create Transaction (Draft/Post) ---
// ตารางที่การสร้างเอกสาร AR ใช้ — เรียกก่อนเปิด transaction (API) หรือด้วย client ของผู้เรียก (เอกสาร IM)
const ensureArCreateSchema = async (db) => {
    await ensureArDocSchema(db);
    await ensureArSalesperson(db);
    await ensureCreditSchema(db);
    await ensureArDiscountColumns(db);
};

// สร้างเอกสาร AR (ร่าง/โพสต์) ภายใน transaction ของผู้เรียก — ใช้ทั้ง API และขายเงินสดของ IM ('33' สร้างใบเสร็จรับชำระ)
const insertArTransaction = async (client, { header, details, applies, payments, whts, salespersons, action }) => {
    await applyArSalesDiscounts(client, header, details);

    // Validate period for Post
    if (action === 'Post') {
        const periodRes = await client.query(
            `SELECT id FROM gl_posting_period
             WHERE $1::date BETWEEN period_start_date AND period_end_date
             AND gl_status = 'OPEN' LIMIT 1`,
            [header.doc_date]
        );
        if (periodRes.rows.length === 0)
            throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่เอกสาร ${header.doc_date}`);
        // เอกสารใหม่ยังไม่มีคำขออนุมัติ — เกินวงเงินต้องบันทึกร่างแล้วขออนุมัติก่อน
        await checkArCreditForPost(client, header, 0, null);
    }

    // Find period_id (always needed)
    const periodRes = await client.query(
        `SELECT id FROM gl_posting_period
         WHERE $1::date BETWEEN period_start_date AND period_end_date
         AND gl_status = 'OPEN' LIMIT 1`,
        [header.doc_date]
    );
    if (periodRes.rows.length === 0)
        throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่เอกสาร ${header.doc_date}`);
    const periodId = periodRes.rows[0].id;

    // Generate doc_no
    let finalDocNo = header.doc_no;
    if (!finalDocNo || finalDocNo === 'AUTO') {
        finalDocNo = await generateDocNo(client, header.doc_id, header.doc_date, header.branch_id);
        if (!finalDocNo) throw new Error('Auto numbering failed or manual doc_no required');
    }

    const status = action === 'Post' ? 'Posted' : 'Draft';

    await ensureArDocSchema(client); // คอลัมน์วันที่ ฯลฯ — ทำครั้งเดียว (utils/arSchema.js)

    // Insert header
    const headerSql = `
        INSERT INTO ar_transaction
        (doc_id, doc_no, doc_date, due_date, period_id,
         customer_id, customer_code, customer_name_th,
         ar_account_id, currency_id, currency_code, exchange_rate,
         subtotal_fc, discount_amount_fc, before_vat_fc, vat_amount_fc, total_amount_fc,
         subtotal_lc, discount_amount_lc, before_vat_lc, vat_amount_lc, total_amount_lc,
         paid_amount_lc, balance_amount_lc,
         ref_no, ref_doc_id, ref_doc_no, description, status,
         dim1_id, dim2_id, dim3_id, dim4_id, dim5_id,
         branch_id, created_by,
         billing_date, expected_payment_date, customer_po_no, customer_po_date)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
                $13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,
                $25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,
                $37,$38,$39,$40)
        RETURNING id
    `;
    const hRes = await client.query(headerSql, [
        header.doc_id, finalDocNo, header.doc_date, header.due_date || null, periodId,
        header.customer_id, header.customer_code || null, header.customer_name_th || null,
        header.ar_account_id || null, header.currency_id || null, header.currency_code || await getBaseCurrencyCode(client),
        header.exchange_rate || 1,
        header.subtotal_fc || 0, header.discount_amount_fc || 0,
        header.before_vat_fc || 0, header.vat_amount_fc || 0, header.total_amount_fc || 0,
        header.subtotal_lc || 0, header.discount_amount_lc || 0,
        header.before_vat_lc || 0, header.vat_amount_lc || 0, header.total_amount_lc || 0,
        0, header.total_amount_lc || 0,
        header.ref_no || null, header.ref_doc_id || null, header.ref_doc_no || null,
        header.description || null, status,
        header.dim1_id || null, header.dim2_id || null,
        header.dim3_id || null, header.dim4_id || null, header.dim5_id || null,
        header.branch_id || null, header.created_by || null,
        header.billing_date || null, header.expected_payment_date || null,
        (header.customer_po_no || '').trim() || null, header.customer_po_date || null,
    ]);
    const newHeaderId = hRes.rows[0].id;
    await saveDocSalespersons(client, 'ar_transaction_salesperson', 'header_id', newHeaderId, salespersons);
    // ราคาที่กรอกรวม VAT (ยอดที่เก็บทุกช่องเป็นยอดก่อน VAT เหมือนเดิม — ดู lib/utils/vat_calc.dart)
    await client.query(`UPDATE ar_transaction SET price_includes_vat=$1 WHERE id=$2`, [header.price_includes_vat === true, newHeaderId]);
    // ระยะเครดิต (เดือน/วัน) ของเอกสาร — ค่าเริ่มต้นจากลูกค้า แก้ได้ (แบบธุรกรรม IM)
    await client.query(`UPDATE ar_transaction SET credit_term_months=$1, credit_term_days=$2 WHERE id=$3`,
        [termInt(header.credit_term_months), termInt(header.credit_term_days), newHeaderId]);
    await saveArBillDiscount(client, newHeaderId, header);
    // ใบมัดจำอ้างอิงใบสั่งขาย (utils/depositRef.js)
    await saveDepositRef(client, 'ar', newHeaderId, header);
    await saveArReturnReason(client, newHeaderId, header); // เหตุผลการคืน/ลดหนี้ ('50'/'55') — utils/returnReason.js
    await saveReceiptExtras(client, newHeaderId, header);

    // Insert details — revenue_account_id = บัญชีที่ใช้ลงบัญชีของบรรทัด (เลือกได้ ค่าเริ่มต้นจากประเภทเอกสาร) + มิติของบรรทัด
    await ensureDetailDimColumns(client, 'ar_transaction_detail');
    const detailSql = `
        INSERT INTO ar_transaction_detail
        (header_id, line_no, item_code, item_name, description,
         quantity, unit_code, unit_price_fc, discount_percent, discount_amount_fc,
         subtotal_fc, vat_type, vat_rate, vat_amount_fc, total_amount_fc,
         revenue_account_id, subtotal_lc, vat_amount_lc, total_amount_lc, is_deferred_vat,
         dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, discount_text, line_discount_amount, bill_discount_amount)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
        RETURNING id
    `;
    let lineNo = 1;
    for (const d of (details || [])) {
        await client.query(detailSql, [
            newHeaderId, lineNo++,
            d.item_code || null, d.item_name || null, d.description || null,
            d.quantity ?? 1, d.unit_code || null,
            d.unit_price_fc || 0, d.discount_percent || 0, d.discount_amount_fc || 0,
            d.subtotal_fc || 0, d.vat_type || 'VAT7', d.vat_rate ?? 7,
            d.vat_amount_fc || 0, d.total_amount_fc || 0,
            d.revenue_account_id || null,
            d.subtotal_lc || 0, d.vat_amount_lc || 0, d.total_amount_lc || 0,
            d.is_deferred_vat || false,
            ...detailDimParams(d),
            d.discount_text || null, Number(d.line_discount_amount) || 0, Number(d.bill_discount_amount) || 0,
        ]);
    }

    // Insert apply records (for Receipt/CN/DN-35) — invoice applies and advance deductions
    for (const a of (applies || [])) {
        const applyType = a.apply_type || 'invoice';
        await client.query(`
            INSERT INTO ar_transaction_apply
            (transaction_id, applied_to_id, applied_amount_lc, applied_amount_fc, applied_date, apply_type, created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7)
        `, [newHeaderId, a.applied_to_id, a.applied_amount_lc || 0, a.applied_amount_fc || 0,
            header.doc_date, applyType, header.created_by || null]);

    }
    // Recalculate invoice balances (ใช้ applied_amount_fc × invoice.exchange_rate เพื่อความถูกต้องสำหรับ FC)
    const createdAffectedIds = [...new Set(
        (applies || []).filter(a => !['bc_invoice','bc_advance','bc_cn'].includes(a.apply_type || 'invoice'))
                       .map(a => a.applied_to_id).filter(Boolean)
    )];
    // ใบแจ้งหนี้ที่หักมัดจำเอง — คำนวณยอดคงค้างของตัวเองด้วย
    if ((applies || []).some(a => a.apply_type === 'inv_advance')) createdAffectedIds.push(newHeaderId);
    await recalcInvoiceBalances(client, createdAffectedIds);
    await assertApplies(client, 'ar', newHeaderId); // ตัดเกินยอด / หักมัดจำเกิน / เอกสารของลูกค้ารายอื่น (utils/applyGuard.js)

    // Insert payment rows (ar_transaction_payment)
    await ensurePaymentTable(client);
    let pmLineNo = 1;
    for (const p of (payments || [])) {
        await client.query(`
            INSERT INTO ar_transaction_payment
            (header_id, line_no, payment_method_id, payment_method_code, payment_method_name,
             payment_method_type, cm_bank_account_id, gl_account_id,
             amount_lc, amount_fc, ref_no, payment_date, remark,
             drawer_bank_name, drawer_bank_branch, drawer_account_no,
             card_type, card_last4, approval_code, terminal_id, batch_no,
             created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
        `, [
            newHeaderId, pmLineNo++,
            p.payment_method_id || null, p.payment_method_code || null, p.payment_method_name || null,
            p.payment_method_type || 'CASH', p.cm_bank_account_id || null, p.gl_account_id || null,
            p.amount_lc || 0, p.amount_fc || 0,
            p.ref_no || null, p.payment_date || header.doc_date, p.remark || null,
            p.drawer_bank_name || null, p.drawer_bank_branch || null, p.drawer_account_no || null,
            p.card_type || null, p.card_last4 || null, p.approval_code || null,
            p.terminal_id || null, p.batch_no || null,
            header.created_by || null
        ]);
    }
    const savedWhts = await saveArWhts(client, newHeaderId, header.doc_id, whts);

    // Post: create GL entry & VAT records
    let glEntryId = null;
    if (action === 'Post') {
        const sysDocTypeRes1 = await client.query(
            `SELECT sys_doc_type FROM sa_module_document WHERE id = $1 LIMIT 1`, [header.doc_id]
        );
        const sysDocType1 = sysDocTypeRes1.rows[0]?.sys_doc_type || '';
        const isBcPost = sysDocType1 === '70'; // BC ไม่ลงบัญชี GL

        if (!isBcPost) {
            await syncPaymentAccounts(client, 'ar_transaction_payment', newHeaderId); // แถววิธีชำระ = บัญชีปัจจุบันของวิธีชำระ
            const headerWithDocNo = { ...header, doc_no: finalDocNo, _applies: applies || [], _payments: payments || [], _whts: savedWhts };
            glEntryId = await postGlEntry(client, newHeaderId, headerWithDocNo, details || [], finalDocNo);
            await insertVtRecords(client, newHeaderId, headerWithDocNo, details || [], sysDocType1);
            for (const part of headerWithDocNo._depositParts || []) await insertDepositVtReversal(client, newHeaderId, headerWithDocNo, part);
            await insertDeferredVtRecordsForReceipt(client, newHeaderId, headerWithDocNo);
            await client.query(`UPDATE ar_transaction SET gl_entry_id=$1 WHERE id=$2`, [glEntryId, newHeaderId]);
            // Post CM receipt records for Receipt documents
            if (['60', '65', '80'].includes(sysDocType1)) await postCmReceiptsHelper(client, newHeaderId, glEntryId);
            // DN-35, CN-55, RDP-65 ไม่มียอดค้างชำระตัวเอง
            if (['35', '55', '65'].includes(sysDocType1)) {
                await client.query(`UPDATE ar_transaction SET balance_amount_lc=0 WHERE id=$1`, [newHeaderId]);
            }
        }
    }

    return { id: newHeaderId, doc_no: finalDocNo };
};

const createTransaction = async (req, res) => {
    const { header, details, applies, payments, whts, action } = req.body; // action: 'Draft' | 'Post'
    await ensureArCreateSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const r = await insertArTransaction(client, { header, details, applies, payments, whts, salespersons: req.body.salespersons, action });
        await client.query('COMMIT');
        res.status(201).json({ message: 'Success', id: r.id, doc_no: r.doc_no });
    } catch (err) {
        await client.query('ROLLBACK');
        sendArError(res, err);
    } finally {
        client.release();
    }
};

// --- 2. Update Transaction (Draft only) ---
const updateTransaction = async (req, res) => {
    const { id } = req.params;
    const { header, details, applies, payments, whts, action } = req.body;
    await ensureArDocSchema(req.dbPool);
    await ensureArSalesperson(req.dbPool);
    await ensureCreditSchema(req.dbPool);
    await ensureArDiscountColumns(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await applyArSalesDiscounts(client, header, details);

        // Check status
        const checkRes = await client.query('SELECT status, credit_status, credit_amount FROM ar_transaction WHERE id=$1 FOR UPDATE', [id]);
        if (!checkRes.rows[0]) return res.status(404).json({ error: 'Not found' });
        if (checkRes.rows[0].status !== 'Draft') throw new Error('Only Draft can be edited');
        if (checkRes.rows[0].credit_status === 'Pending') {
            const e = new Error('เอกสารนี้อยู่ระหว่างรออนุมัติเกินวงเงินเครดิต — ถอนคำขอก่อนแก้ไข');
            e.status = 400; throw e;
        }
        if (action === 'Post') await checkArCreditForPost(client, header, Number(id), checkRes.rows[0]);

        // Find period_id
        const periodRes = await client.query(
            `SELECT id FROM gl_posting_period
             WHERE $1::date BETWEEN period_start_date AND period_end_date
             AND gl_status = 'OPEN' LIMIT 1`,
            [header.doc_date]
        );
        if (periodRes.rows.length === 0)
            throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่เอกสาร ${header.doc_date}`);
        const periodId = periodRes.rows[0].id;

        const status = action === 'Post' ? 'Posted' : 'Draft';

        await ensureArDocSchema(client);
        await client.query(`
            UPDATE ar_transaction SET
            doc_date=$1, due_date=$2, period_id=$3,
            ar_account_id=$4, currency_id=$5, currency_code=$6, exchange_rate=$7,
            subtotal_fc=$8, discount_amount_fc=$9, before_vat_fc=$10, vat_amount_fc=$11, total_amount_fc=$12,
            subtotal_lc=$13, discount_amount_lc=$14, before_vat_lc=$15, vat_amount_lc=$16, total_amount_lc=$17,
            balance_amount_lc=$18,
            ref_no=$19, ref_doc_id=$20, ref_doc_no=$21, description=$22, status=$23,
            dim1_id=$24, dim2_id=$25, dim3_id=$26, dim4_id=$27, dim5_id=$28,
            branch_id=$29, updated_by=$30, updated_at=NOW(),
            billing_date=$31, expected_payment_date=$32,
            customer_po_no=$34, customer_po_date=$35, price_includes_vat=$36
            WHERE id=$33
        `, [
            header.doc_date, header.due_date || null, periodId,
            header.ar_account_id || null, header.currency_id || null, header.currency_code || await getBaseCurrencyCode(client),
            header.exchange_rate || 1,
            header.subtotal_fc || 0, header.discount_amount_fc || 0,
            header.before_vat_fc || 0, header.vat_amount_fc || 0, header.total_amount_fc || 0,
            header.subtotal_lc || 0, header.discount_amount_lc || 0,
            header.before_vat_lc || 0, header.vat_amount_lc || 0, header.total_amount_lc || 0,
            header.total_amount_lc || 0,
            header.ref_no || null, header.ref_doc_id || null, header.ref_doc_no || null,
            header.description || null, status,
            header.dim1_id || null, header.dim2_id || null,
            header.dim3_id || null, header.dim4_id || null, header.dim5_id || null,
            header.branch_id || null, header.updated_by || null,
            header.billing_date || null, header.expected_payment_date || null, id,
            (header.customer_po_no || '').trim() || null, header.customer_po_date || null,
            header.price_includes_vat === true,
        ]);
        await client.query(`UPDATE ar_transaction SET credit_term_months=$1, credit_term_days=$2 WHERE id=$3`,
            [termInt(header.credit_term_months), termInt(header.credit_term_days), id]);

        await saveDocSalespersons(client, 'ar_transaction_salesperson', 'header_id', id, req.body.salespersons);
        await saveDepositRef(client, 'ar', id, header);
        await saveArReturnReason(client, id, header);
        await saveArBillDiscount(client, id, header);

        // Replace details
        await client.query('DELETE FROM ar_transaction_detail WHERE header_id=$1', [id]);
        await ensureDetailDimColumns(client, 'ar_transaction_detail');
        const detailSql = `
            INSERT INTO ar_transaction_detail
            (header_id, line_no, item_code, item_name, description,
             quantity, unit_code, unit_price_fc, discount_percent, discount_amount_fc,
             subtotal_fc, vat_type, vat_rate, vat_amount_fc, total_amount_fc,
             revenue_account_id, subtotal_lc, vat_amount_lc, total_amount_lc, is_deferred_vat,
             dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, discount_text, line_discount_amount, bill_discount_amount)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
        `;
        let lineNo = 1;
        for (const d of (details || [])) {
            await client.query(detailSql, [
                id, lineNo++,
                d.item_code || null, d.item_name || null, d.description || null,
                d.quantity ?? 1, d.unit_code || null,
                d.unit_price_fc || 0, d.discount_percent || 0, d.discount_amount_fc || 0,
                d.subtotal_fc || 0, d.vat_type || 'VAT7', d.vat_rate ?? 7,
                d.vat_amount_fc || 0, d.total_amount_fc || 0,
                d.revenue_account_id || null,
                d.subtotal_lc || 0, d.vat_amount_lc || 0, d.total_amount_lc || 0,
                d.is_deferred_vat || false,
                ...detailDimParams(d),
                d.discount_text || null, Number(d.line_discount_amount) || 0, Number(d.bill_discount_amount) || 0,
            ]);
        }

        // Replace applies (for Receipt/CN) — capture old applies' IDs before deleting
        const oldAppliesRes = await client.query(
            `SELECT applied_to_id, apply_type FROM ar_transaction_apply WHERE transaction_id=$1`, [id]
        );
        await client.query('DELETE FROM ar_transaction_apply WHERE transaction_id=$1', [id]);
        for (const a of (applies || [])) {
            const applyType = a.apply_type || 'invoice';
            await client.query(`
                INSERT INTO ar_transaction_apply
                (transaction_id, applied_to_id, applied_amount_lc, applied_amount_fc, applied_date, apply_type, created_by)
                VALUES ($1,$2,$3,$4,$5,$6,$7)
            `, [id, a.applied_to_id, a.applied_amount_lc || 0, a.applied_amount_fc || 0,
                header.doc_date, applyType, header.updated_by || null]);
        }

        // Replace payment rows
        await ensurePaymentTable(client);
        await client.query('DELETE FROM ar_transaction_payment WHERE header_id=$1', [id]);
        let pmLineNo2 = 1;
        for (const p of (payments || [])) {
            await client.query(`
                INSERT INTO ar_transaction_payment
                (header_id, line_no, payment_method_id, payment_method_code, payment_method_name,
                 payment_method_type, cm_bank_account_id, gl_account_id,
                 amount_lc, amount_fc, ref_no, payment_date, remark,
                 drawer_bank_name, drawer_bank_branch, drawer_account_no,
                 card_type, card_last4, approval_code, terminal_id, batch_no,
                 created_by)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
            `, [
                id, pmLineNo2++,
                p.payment_method_id || null, p.payment_method_code || null, p.payment_method_name || null,
                p.payment_method_type || 'CASH', p.cm_bank_account_id || null, p.gl_account_id || null,
                p.amount_lc || 0, p.amount_fc || 0,
                p.ref_no || null, p.payment_date || header.doc_date, p.remark || null,
                p.drawer_bank_name || null, p.drawer_bank_branch || null, p.drawer_account_no || null,
                p.card_type || null, p.card_last4 || null, p.approval_code || null,
                p.terminal_id || null, p.batch_no || null,
                header.updated_by || null
            ]);
        }
        const savedWhts = await saveArWhts(client, id, header.doc_id, whts);
        await saveReceiptExtras(client, id, header);

        // คำนวณยอดคงค้างของเอกสารที่ apply เดิม (ก่อนลบ) และ apply ใหม่อ้างถึง
        await recalcInvoiceBalances(client, [
            ...oldAppliesRes.rows.filter(a => !['bc_invoice','bc_advance','bc_cn'].includes(a.apply_type)).map(a => a.applied_to_id),
            ...(applies || []).filter(a => !['bc_invoice','bc_advance','bc_cn'].includes(a.apply_type)).map(a => a.applied_to_id),
            Number(id), // ใบแจ้งหนี้ที่หักมัดจำเอง (inv_advance) — ยอดคงค้างของตัวเองเปลี่ยนตามมัดจำที่หัก
        ]);
        await assertApplies(client, 'ar', id);

        // If Post: create GL + VAT
        let glEntryId = null;
        if (action === 'Post') {
            const sysDocTypeRes2 = await client.query(
                `SELECT sys_doc_type FROM sa_module_document WHERE id = $1 LIMIT 1`, [header.doc_id]
            );
            const sysDocType2 = sysDocTypeRes2.rows[0]?.sys_doc_type || '';
            const isBcUpdate = sysDocType2 === '70'; // BC ไม่ลงบัญชี GL

            if (!isBcUpdate) {
                await syncPaymentAccounts(client, 'ar_transaction_payment', id); // แถววิธีชำระ = บัญชีปัจจุบันของวิธีชำระ
                const docNoRes = await client.query('SELECT doc_no, gl_doc_no FROM ar_transaction WHERE id=$1', [id]);
                const docNo = docNoRes.rows[0].doc_no;
                const headerWithDocNo = { ...header, doc_no: docNo, _applies: applies || [], _payments: payments || [], _whts: savedWhts };
                glEntryId = await postGlEntry(client, id, headerWithDocNo, details || [], docNo, docNoRes.rows[0].gl_doc_no);
                await insertVtRecords(client, id, headerWithDocNo, details || [], sysDocType2);
                for (const part of headerWithDocNo._depositParts || []) await insertDepositVtReversal(client, id, headerWithDocNo, part);
                await insertDeferredVtRecordsForReceipt(client, id, headerWithDocNo);
                await client.query(`UPDATE ar_transaction SET gl_entry_id=$1 WHERE id=$2`, [glEntryId, id]);
                // Post CM receipt records for Receipt documents
                if (['60', '65', '80'].includes(sysDocType2)) await postCmReceiptsHelper(client, id, glEntryId);
                if (['35', '55', '65'].includes(sysDocType2)) {
                    await client.query(`UPDATE ar_transaction SET balance_amount_lc=0 WHERE id=$1`, [id]);
                }
            }
        }

        await client.query('COMMIT');
        res.json({ message: 'Updated', id: Number(id) });
    } catch (err) {
        await client.query('ROLLBACK');
        sendArError(res, err);
    } finally {
        client.release();
    }
};

// --- 3. Void Transaction (Posted → Void) ---
// เก็บรายการบัญชีเดิมไว้ครบ แล้วลงรายการกลับ (สลับเดบิต/เครดิต) ลงวันที่ยกเลิก ในงวดที่เปิดอยู่
// ภาษีขาย: ยกเลิกในเดือนเดียวกับเอกสาร → ตัดรายการออก (is_voided), ข้ามเดือน → ลงรายการกลับในเดือนที่ยกเลิก
//   เพื่อไม่ให้รายงานภาษีของเดือนที่ยื่นไปแล้วเปลี่ยน
// คืนยอดคงค้างให้เอกสารที่จับคู่ไว้ ยกเลิกรายการรับเงินผ่านธนาคารที่ยังรอเคลียร์ และคืนยอดวางบิล
// ตัวงานแยกเป็น voidArDocument ให้ CM เรียกใช้ตอนบันทึกเช็คคืนได้ (ทำใน transaction ของผู้เรียก)
// คืนค่า { error, code, ref, httpStatus } เมื่อทำไม่ได้ หรือ { reversingGlId } เมื่อสำเร็จ
const voidArDocument = async (client, id, { voidReason, userId, userName, fromIm = false }) => {
        const lock = await client.query(`SELECT * FROM ar_transaction WHERE id=$1 FOR UPDATE`, [id]);
        if (lock.rows.length === 0) return { error: 'Not found', httpStatus: 404 };
        const tx = lock.rows[0];
        const info = (await queryARReverseInfo(client, id)).rows[0];
        // fromIm = เรียกจากเอกสาร IM ต้นทาง → ข้ามเงื่อนไข IM_SOURCE
        const block = getArVoidBlock(fromIm ? { ...info, from_im: false } : info);
        if (block) return { error: arBlockMessage(block), code: block.code, ref: block.ref || null };

        const voidDate = todayYmd();
        let reversingGlId = null;
        if (tx.gl_entry_id) {
            const perRes = await client.query(`
                SELECT id FROM gl_posting_period
                 WHERE $1::date BETWEEN period_start_date AND period_end_date
                   AND gl_status = 'OPEN' AND ar_status = 'OPEN' LIMIT 1`, [voidDate]);
            if (perRes.rows.length === 0) {
                return { error: `ไม่พบงวดบัญชี (GL/AR) ที่เปิดอยู่ สำหรับวันที่ยกเลิก ${voidDate}` };
            }
            const orig = (await client.query(`SELECT * FROM gl_entry_header WHERE id=$1`, [tx.gl_entry_id])).rows[0];
            let revDocNo = await generateDocNo(client, orig.doc_id, voidDate, tx.branch_id);
            if (!revDocNo) revDocNo = `RV-${orig.doc_no}`;

            const revRes = await client.query(`
                INSERT INTO gl_entry_header
                (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description,
                 currency_id, exchange_rate, status,
                 total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc,
                 created_by, branch_id, ref_doc_id, ref_doc_no, ref_doc_date, external_source_id)
                VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,'Posted',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
                RETURNING id`, [
                orig.doc_id, revDocNo, voidDate, perRes.rows[0].id,
                orig.ref_no, `[ยกเลิก ${tx.doc_no}] ${voidReason}`,
                orig.currency_id, orig.exchange_rate,
                orig.total_credit_lc, orig.total_debit_lc, orig.total_credit_fc, orig.total_debit_fc,
                orig.created_by, orig.branch_id,
                tx.doc_id, tx.doc_no, tx.doc_date, tx.id,
            ]);
            reversingGlId = revRes.rows[0].id;
            await client.query(`
                INSERT INTO gl_entry_detail
                (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc,
                 branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id)
                SELECT $1, line_no, account_id, '[ยกเลิก] ' || COALESCE(description, ''),
                       credit_lc, debit_lc, credit_fc, debit_fc,
                       branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id
                  FROM gl_entry_detail WHERE header_id = $2 ORDER BY line_no`,
                [reversingGlId, tx.gl_entry_id]);
        }

        // ภาษีขาย (รวม VAT รอตัดบัญชีที่รับรู้ตอนรับชำระ)
        const docMonth = tx.doc_date instanceof Date
            ? `${tx.doc_date.getFullYear()}-${String(tx.doc_date.getMonth() + 1).padStart(2, '0')}`
            : String(tx.doc_date).slice(0, 7);
        if (String(voidDate).slice(0, 7) === docMonth) {
            await client.query(
                `UPDATE vt_transaction SET is_voided=TRUE WHERE module_code='AR' AND source_header_id=$1`, [id]);
        } else {
            await ensureVtSchema(client);
            await client.query(`
                INSERT INTO vt_transaction
                (module_code, vat_type, doc_id, source_header_id, source_detail_id, doc_no, doc_date,
                 tax_invoice_no, tax_invoice_date, vat_rate,
                 base_amount_lc, vat_amount_lc, base_amount_fc, vat_amount_fc, currency_id, exchange_rate,
                 customer_id, supplier_id, vendor_id, entity_name, entity_tax_id, entity_branch_code, created_by, vat_code)
                SELECT module_code, vat_type, doc_id, source_header_id, source_detail_id, doc_no, $2::date,
                       COALESCE(tax_invoice_no, doc_no), COALESCE(tax_invoice_date, doc_date), vat_rate,
                       -base_amount_lc, -vat_amount_lc, -base_amount_fc, -vat_amount_fc, currency_id, exchange_rate,
                       customer_id, supplier_id, vendor_id, entity_name, entity_tax_id, entity_branch_code, $3, vat_code
                  FROM vt_transaction
                 WHERE module_code='AR' AND source_header_id=$1 AND is_voided = FALSE`,
                [id, voidDate, userName]);
        }

        await client.query(`
            UPDATE ar_transaction SET status='Void', void_reason=$1, voided_by=$2, voided_at=NOW(),
                   void_gl_entry_id=$3, updated_by=$2, updated_at=NOW()
             WHERE id=$4`, [voidReason, userName, reversingGlId, id]);

        // คืนยอดคงค้างให้เอกสารที่จับคู่ไว้ (คำนวณหลังเปลี่ยนสถานะ จึงไม่นับเอกสารนี้แล้ว)
        await recalcInvoiceBalances(client, await appliedTargetIds(client, id));

        // รายการเงินเข้า/ออกธนาคาร (60/65/80) ที่ยังรอเคลียร์ (ที่เคลียร์แล้วถูกกันไว้ข้างบน)
        await voidBankItems(client, 'AR', id);
        // ยอดใบวางบิลคำนวณใหม่แล้วใน recalcInvoiceBalances ข้างบน (recalcBillCollections)

        await logReverse(client, {
            sysModule: '11', tableName: 'ar_transaction', recordId: Number(id),
            docNo: tx.doc_no, fromStatus: 'Posted', toStatus: 'Void', reason: voidReason, userId,
        });
        return { reversingGlId };
};

const voidTransaction = async (req, res) => {
    const { id } = req.params;
    const voidReason = (req.body?.void_reason || '').trim();
    const userId = req.headers['userid'] || null;
    const userName = req.headers['username'] || null;
    if (!voidReason) return res.status(400).json({ error: 'กรุณาระบุเหตุผลการยกเลิก' });
    const netNo = await nettingLockOf(req.dbPool, 'AR', id);
    if (netNo) return res.status(400).json({ error: nettingLockMessage(netNo), code: 'NETTING', ref: netNo });

    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const r = await voidArDocument(client, id, { voidReason, userId, userName });
        if (r.error) {
            await client.query('ROLLBACK');
            return res.status(r.httpStatus || 400).json({ error: r.error, code: r.code, ref: r.ref });
        }
        await client.query('COMMIT');
        res.json({ message: 'Voided', reversing_gl_entry_id: r.reversingGlId });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error voiding ar_transaction:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

// --- 3b. Reverse to Draft (Posted → Draft) ---
// ลบรายการบัญชีที่ระบบสร้าง (เก็บเลขที่ไว้ที่ ar_transaction.gl_doc_no — โพสต์ใหม่ใช้เลขเดิม), ภาษีขาย
// และรายการรับเงินผ่านธนาคารที่ยังรอเคลียร์ (โพสต์ใหม่จะสร้างใหม่) และคืนยอดวางบิลที่ใบเสร็จเคลียร์ไว้
// apply ที่จับคู่ไว้ยังอยู่กับร่าง (ร่างนับยอดอยู่แล้ว ตามที่ create/update ทำ) จึงไม่ต้องปรับยอด
// เลขที่เอกสาร AR คงเดิม และบันทึกประวัติการถอยที่ sa_document_reverse_log
const reverseTransaction = async (req, res) => {
    const { id } = req.params;
    const reason = (req.body?.reason || '').trim();
    const userId = req.headers['userid'] || null;
    const userName = req.headers['username'] || null;
    if (!reason) return res.status(400).json({ error: 'กรุณาระบุเหตุผลการถอยเอกสาร' });
    const netNo = await nettingLockOf(req.dbPool, 'AR', id);
    if (netNo) return res.status(400).json({ error: nettingLockMessage(netNo), code: 'NETTING', ref: netNo });

    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const lock = await client.query(`SELECT id, ref_no FROM ar_transaction WHERE id=$1 FOR UPDATE`, [id]);
        if (lock.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Not found' }); }
        const info = (await queryARReverseInfo(client, id)).rows[0];
        const block = getArReverseBlock(info);
        if (block) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: arBlockMessage(block), code: block.code, ref: block.ref || null });
        }

        if (info.gl_entry_id) {
            // ตัด FK ก่อน (ar_transaction.gl_entry_id ไม่มี ON DELETE SET NULL)
            await client.query(`UPDATE ar_transaction SET gl_entry_id=NULL WHERE id=$1`, [id]);
            await client.query(`DELETE FROM gl_entry_header WHERE id=$1`, [info.gl_entry_id]);
        }
        await client.query(`DELETE FROM vt_transaction WHERE module_code='AR' AND source_header_id=$1`, [id]);
        await deleteBankItems(client, 'AR', id);
        // DN-35, CN-55, RDP-65: ตอนโพสต์ตั้ง balance = 0 → คืนยอดเต็มให้ร่าง (ตามที่ create ตั้งไว้)
        if (['35', '55', '65'].includes(info.sys_doc_type)) {
            await client.query(`UPDATE ar_transaction SET balance_amount_lc = total_amount_lc WHERE id=$1`, [id]);
        }

        await client.query(`
            UPDATE ar_transaction SET status='Draft', gl_entry_id=NULL, updated_at=NOW(), updated_by=$1 WHERE id=$2`,
            [userName, id]);
        // ร่างไม่นับในยอดใบวางบิล → คำนวณใบวางบิลของเอกสารที่ใบนี้ตัดชำระใหม่
        await recalcBillCollections(client, await appliedTargetIds(client, id));
        await logReverse(client, {
            sysModule: '11', tableName: 'ar_transaction', recordId: Number(id),
            docNo: info.doc_no, fromStatus: info.status, reason, userId,
        });

        await client.query('COMMIT');
        res.json({ message: 'Reversed' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error reversing ar_transaction:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

// PUT /ar_transaction/:id/wht_cert { rows: [{ id, certificate_no, certificate_date }] }
// เลขที่/วันที่หนังสือรับรอง 50 ทวิ ที่ลูกค้าส่งมาภายหลัง — แก้ได้หลังโพสต์ ไม่กระทบรายการบัญชี (B7, user 2026-12-30)
const updateWhtCertificates = async (req, res) => {
    const id = Number(req.params.id);
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    try {
        await ensureArDocSchema(req.dbPool);
        const t = (await req.dbPool.query(`
            SELECT t.status, d.sys_doc_type FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id WHERE t.id = $1`, [id])).rows[0];
        if (!t) return res.status(404).json({ error: 'Not found' });
        if (t.sys_doc_type !== '80') return res.status(400).json({ error: 'แก้เลขที่หนังสือรับรองได้เฉพาะใบรับชำระ' });
        if (['Void', 'Deleted'].includes(t.status)) return res.status(400).json({ error: 'เอกสารถูกยกเลิก/ลบแล้ว' });
        let n = 0;
        for (const r of rows) {
            const d = r.certificate_date ? String(r.certificate_date).slice(0, 10) : null;
            if (d && !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(d)) return res.status(400).json({ error: `วันที่หนังสือรับรองไม่ถูกต้อง: ${d}` });
            n += (await req.dbPool.query(`
                UPDATE ar_transaction_wht SET certificate_no = $3, certificate_date = $4::date WHERE id = $1 AND header_id = $2`,
                [Number(r.id), id, String(r.certificate_no || '').trim().slice(0, 50) || null, d])).rowCount;
        }
        res.json({ updated: n });
    } catch (err) {
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// --- 4. Delete Draft ---
// เอกสารที่โพสต์แล้วต้องถอยเป็นร่างก่อนจึงลบได้ (กันลบโดยไม่ตั้งใจ)
// ลบแล้วยังเก็บแถว (รวม apply) ไว้ด้วยสถานะ 'Deleted' เพื่อตรวจสอบ แต่นำกลับมาใช้ไม่ได้ และคืนยอดคงค้างให้เอกสารที่จับคู่ไว้
const deleteTransaction = async (req, res) => {
    const { id } = req.params;
    const reason = (req.body?.reason || '').trim();
    const userId = req.headers['userid'] || null;
    const userName = req.headers['username'] || null;
    if (!reason) return res.status(400).json({ error: 'กรุณาระบุเหตุผลการลบเอกสาร' });

    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const existing = await client.query(`SELECT id, doc_no, status FROM ar_transaction WHERE id=$1 FOR UPDATE`, [id]);
        if (existing.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Not found' }); }
        const tx = existing.rows[0];
        if (tx.status !== 'Draft') {
            await client.query('ROLLBACK');
            return res.status(400).json({
                error: tx.status === 'Posted'
                    ? 'เอกสารที่โพสต์แล้วลบไม่ได้ กรุณาถอยเป็นร่างก่อน'
                    : 'ลบได้เฉพาะเอกสาร Draft เท่านั้น',
            });
        }

        await client.query(`UPDATE ar_transaction SET status='Deleted', updated_at=NOW(), updated_by=$1 WHERE id=$2`, [userName, id]);
        await recalcInvoiceBalances(client, await appliedTargetIds(client, id));
        await logReverse(client, {
            sysModule: '11', tableName: 'ar_transaction', recordId: Number(id),
            docNo: tx.doc_no, fromStatus: tx.status, toStatus: 'Deleted', reason, userId,
        });

        await client.query('COMMIT');
        res.json({ message: 'Deleted' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error deleting ar_transaction:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

// ระยะเครดิต: จำนวนเต็มไม่ติดลบ, ว่าง = null
const termInt = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
};

// --- 5. Fetch List ---
const fetchRows = async (req, res) => {
    const { search, status, doc_type, customer_id, date_from, date_to, include_deleted } = req.query;
    const { branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id } = req.query;
    let sql = `
        SELECT t.id, t.doc_no, t.doc_date, t.due_date, t.status,
               t.customer_code, t.customer_name_th, c.customer_name_en,
               t.total_amount_lc, t.paid_amount_lc, t.balance_amount_lc,
               t.currency_code, t.ref_no,
               t.branch_id, b.branch_code, b.branch_name_thai, b.branch_name_eng,
               t.dim1_id, t.dim2_id, t.dim3_id, t.dim4_id, t.dim5_id,
               v1.value_name_thai AS dim1_name, v2.value_name_thai AS dim2_name,
               v3.value_name_thai AS dim3_name, v4.value_name_thai AS dim4_name,
               v5.value_name_thai AS dim5_name,
               d.doc_code, d.doc_name_thai, d.doc_name_eng, d.sys_doc_type
        FROM ar_transaction t
        JOIN sa_module_document d ON t.doc_id = d.id
        LEFT JOIN cd_branch b ON b.id = t.branch_id
        LEFT JOIN ar_customer c ON c.id = t.customer_id
        LEFT JOIN gl_dimension_value v1 ON v1.id = t.dim1_id
        LEFT JOIN gl_dimension_value v2 ON v2.id = t.dim2_id
        LEFT JOIN gl_dimension_value v3 ON v3.id = t.dim3_id
        LEFT JOIN gl_dimension_value v4 ON v4.id = t.dim4_id
        LEFT JOIN gl_dimension_value v5 ON v5.id = t.dim5_id
        WHERE d.sys_module = '11'
    `;
    const params = [];
    // include_deleted=1: ทุกสถานะรวมที่ลบแล้ว (หน้ารายการกรองสถานะเอง เลือกได้หลายสถานะ)
    if (status !== 'Deleted' && !['1', 'true'].includes(String(include_deleted || ''))) sql += ` AND t.status != 'Deleted'`;

    if (doc_type) {
        sql += ` AND d.sys_doc_type = $${params.length + 1}`;
        params.push(doc_type);
    }
    if (customer_id) {
        sql += ` AND t.customer_id = $${params.length + 1}`;
        params.push(customer_id);
    }
    if (date_from) {
        sql += ` AND t.doc_date >= $${params.length + 1}`;
        params.push(date_from);
    }
    if (date_to) {
        sql += ` AND t.doc_date <= $${params.length + 1}`;
        params.push(date_to);
    }
    if (search) {
        sql += ` AND (t.doc_no ILIKE $${params.length + 1} OR t.customer_code ILIKE $${params.length + 1} OR t.customer_name_th ILIKE $${params.length + 1} OR COALESCE(t.ref_no,'') ILIKE $${params.length + 1})`;
        params.push(`%${search}%`);
    }
    if (status) {
        sql += ` AND t.status = $${params.length + 1}`;
        params.push(status);
    }
    if (branch_id) {
        sql += ` AND t.branch_id = $${params.length + 1}`;
        params.push(branch_id);
    }
    if (dim1_id) { sql += ` AND t.dim1_id = $${params.length + 1}`; params.push(dim1_id); }
    if (dim2_id) { sql += ` AND t.dim2_id = $${params.length + 1}`; params.push(dim2_id); }
    if (dim3_id) { sql += ` AND t.dim3_id = $${params.length + 1}`; params.push(dim3_id); }
    if (dim4_id) { sql += ` AND t.dim4_id = $${params.length + 1}`; params.push(dim4_id); }
    if (dim5_id) { sql += ` AND t.dim5_id = $${params.length + 1}`; params.push(dim5_id); }

    sql += ` ORDER BY CASE WHEN t.status='Draft' THEN 0 ELSE 1 END, t.doc_date DESC, t.doc_no DESC LIMIT 200`;

    try {
        const result = await req.dbPool.query(sql, params);
        res.json(result.rows);
    } catch (err) {
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// --- 6. Fetch Single Transaction ---
const fetchRow = async (req, res) => {
    const { id } = req.params;
    try {
        const hRes = await req.dbPool.query(`
            SELECT t.*, d.doc_code, d.doc_name_thai, d.sys_doc_type, d.is_auto_numbering,
                   v1.value_code AS dim1_code, v1.value_name_thai AS dim1_name,
                   v2.value_code AS dim2_code, v2.value_name_thai AS dim2_name,
                   v3.value_code AS dim3_code, v3.value_name_thai AS dim3_name,
                   v4.value_code AS dim4_code, v4.value_name_thai AS dim4_name,
                   v5.value_code AS dim5_code, v5.value_name_thai AS dim5_name
            FROM ar_transaction t
            JOIN sa_module_document d ON t.doc_id = d.id
            LEFT JOIN gl_dimension_value v1 ON v1.id = t.dim1_id
            LEFT JOIN gl_dimension_value v2 ON v2.id = t.dim2_id
            LEFT JOIN gl_dimension_value v3 ON v3.id = t.dim3_id
            LEFT JOIN gl_dimension_value v4 ON v4.id = t.dim4_id
            LEFT JOIN gl_dimension_value v5 ON v5.id = t.dim5_id
            WHERE t.id = $1
        `, [id]);
        if (hRes.rows.length === 0) return res.status(404).json({ error: 'Not found' });

        const [detailsRes, appliesRes] = await Promise.all([
            // ชื่อหน่วย (ไทย/อังกฤษ) ของ unit_code — บรรทัดที่สร้างจากเอกสาร IM เก็บรหัสหน่วยในเอกสาร
            req.dbPool.query(`SELECT dt.*, u.uom_name_th AS unit_name_th, u.uom_name_en AS unit_name_en
                FROM ar_transaction_detail dt
                LEFT JOIN LATERAL (SELECT x.uom_name_th, x.uom_name_en FROM im_uom x WHERE x.uom_code = dt.unit_code LIMIT 1) u ON TRUE
                WHERE dt.header_id=$1 ORDER BY dt.line_no`, [id]),
            req.dbPool.query(`
                SELECT a.*, inv.doc_no AS applied_to_doc_no, inv.doc_date AS applied_to_doc_date,
                       inv.total_amount_lc AS applied_to_total,
                       inv.total_amount_fc AS applied_to_total_fc,
                       inv.exchange_rate   AS applied_to_exchange_rate,
                       inv.due_date        AS applied_to_due_date,
                       inv.expected_payment_date AS applied_to_expected_payment_date
                FROM ar_transaction_apply a
                JOIN ar_transaction inv ON a.applied_to_id = inv.id
                WHERE a.transaction_id=$1 ORDER BY a.id
            `, [id]),
        ]);

        // ar_transaction_payment may not exist in older databases — create it and return empty if needed
        let paymentsRows = [];
        try {
            await ensurePaymentTable(req.dbPool);
            const paymentsRes = await req.dbPool.query(`
                SELECT p.*,
                       ga.account_code AS gl_account_code, ga.account_name_thai AS gl_account_name,
                       ba.account_code AS bank_account_code, ba.account_name_th AS bank_account_name_th,
                       b.bank_name_thai AS bank_name_th
                FROM ar_transaction_payment p
                LEFT JOIN gl_account ga ON ga.id = p.gl_account_id
                LEFT JOIN cm_bank_account ba ON ba.id = p.cm_bank_account_id
                LEFT JOIN cd_bank b ON b.id = ba.bank_id
                WHERE p.header_id=$1 ORDER BY p.line_no
            `, [id]);
            // ยังไม่โพสต์: แสดงบัญชีปัจจุบันของวิธีรับชำระ ให้ตรวจตัวอย่างรายการบัญชีก่อนโพสต์
            paymentsRows = await overlayPaymentAccounts(req.dbPool, paymentsRes.rows, hRes.rows[0]?.status);
        } catch (e) {
            console.warn('ar_transaction_payment query failed (table may not exist):', e.message);
        }

        await ensureArWhtTable(req.dbPool);
        const whtRows = (await req.dbPool.query(`SELECT * FROM ar_transaction_wht WHERE header_id=$1 ORDER BY line_no, id`, [id])).rows;

        const cashSale = await loadCashSaleReceipt(req.dbPool, id);

        const info = (await queryARReverseInfo(req.dbPool, id)).rows[0];
        const rBlock = info ? getArReverseBlock(info) : null;
        const vBlock = info ? getArVoidBlock(info) : null;
        const history = await getReverseHistory(req.dbPool, 'ar_transaction', Number(id));
        await ensureArSalesperson(req.dbPool);
        const salespersons = await loadSalespersons(req.dbPool, 'ar_transaction_salesperson', 'header_id', id);
        await ensureCreditSchema(req.dbPool);
        const creditApprovals = await loadCreditApprovals(req.dbPool, 'AR', Number(id));

        res.json({
            header: hRes.rows[0], details: detailsRes.rows, applies: appliesRes.rows, payments: paymentsRows, whts: whtRows,
            reverse_block: rBlock ? rBlock.code : null,
            reverse_block_ref: rBlock ? (rBlock.ref || null) : null,
            void_block: vBlock ? vBlock.code : null,
            void_block_ref: vBlock ? (vBlock.ref || null) : null,
            reverse_history: history,
            salespersons,
            credit_approvals: creditApprovals,
            cash_sale: cashSale,
        });
    } catch (err) {
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// ใบแจ้งหนี้ที่ขายเงินสด IM ('33') สร้าง → ใบเสร็จที่สร้างคู่กัน + วิธีรับชำระ/ภาษีถูกหัก (การ์ดรับชำระแบบอ่านอย่างเดียว)
const loadCashSaleReceipt = async (db, invoiceId) => {
    const ok = (await db.query(`SELECT to_regclass('im_transaction') IS NOT NULL AS ok`)).rows[0].ok;
    if (!ok) return null;
    const src = (await db.query(`
        SELECT i.id AS im_id, i.doc_no AS im_doc_no,
               (to_jsonb(i)->>'linked_ar_receipt_id')::int AS receipt_id,
               COALESCE((to_jsonb(i)->>'cash_received')::numeric, 0) AS cash_received,
               COALESCE((to_jsonb(i)->>'change_amount')::numeric, 0) AS change_amount
          FROM im_transaction i
          JOIN sa_module_document d ON d.id = i.doc_id
         WHERE i.linked_ar_transaction_id = $1 AND d.sys_doc_type = '33'
         ORDER BY i.id DESC LIMIT 1`, [invoiceId])).rows[0];
    if (!src) return null;
    let receipt = null, payments = [], whts = [];
    if (src.receipt_id) {
        receipt = (await db.query(`SELECT id, doc_no, doc_date, status, total_amount_fc, total_amount_lc, currency_code
                                     FROM ar_transaction WHERE id = $1`, [src.receipt_id])).rows[0] || null;
        await ensurePaymentTable(db);
        payments = (await db.query(`
            SELECT p.*, ba.account_code AS bank_account_code, ba.account_name_th AS bank_account_name_th,
                   b.bank_name_thai AS bank_name_th
              FROM ar_transaction_payment p
              LEFT JOIN cm_bank_account ba ON ba.id = p.cm_bank_account_id
              LEFT JOIN cd_bank b ON b.id = ba.bank_id
             WHERE p.header_id = $1 ORDER BY p.line_no, p.id`, [src.receipt_id])).rows;
        await ensureArWhtTable(db);
        whts = (await db.query(`SELECT * FROM ar_transaction_wht WHERE header_id = $1 ORDER BY line_no, id`, [src.receipt_id])).rows;
    }
    return { ...src, receipt, payments, whts };
};

// --- 7. Fetch open invoices for a customer (for Receipt application) ---
const fetchOpenInvoices = async (req, res) => {
    const { customer_id } = req.query;
    if (!customer_id) return res.status(400).json({ error: 'customer_id required' });
    try {
        // ใบสั่งขาย: อ้างอิงที่ใบแจ้งหนี้ (ref_so_doc_no) หรือใบส่งสินค้า IM ที่สร้างใบแจ้งหนี้นี้ (ถ้ามีโมดูล SO)
        const hasSo = (await req.dbPool.query(`SELECT to_regclass('so_transaction') IS NOT NULL AND to_regclass('im_transaction') IS NOT NULL AS ok`)).rows[0].ok;
        const soSql = hasSo
            ? `COALESCE(NULLIF(to_jsonb(t)->>'ref_so_doc_no', ''),
                 (SELECT so.doc_no FROM im_transaction it JOIN so_transaction so ON so.id = it.ref_so_id
                   WHERE it.linked_ar_transaction_id = t.id ORDER BY it.id LIMIT 1))`
            : `NULLIF(to_jsonb(t)->>'ref_so_doc_no', '')`;
        const result = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.billing_date, t.due_date,
                   t.expected_payment_date,
                   ${soSql} AS ref_so_doc_no, to_jsonb(t)->>'customer_po_no' AS customer_po_no,
                   t.currency_code, t.exchange_rate,
                   t.total_amount_fc, t.total_amount_lc,
                   t.before_vat_fc, t.before_vat_lc, -- ฐานภาษีหัก ณ ที่จ่ายที่หน้ารับชำระเสนอให้ (C11)
                   t.paid_amount_lc, t.balance_amount_lc,
                   COALESCE((SELECT SUM(dd.vat_amount_lc) FROM ar_transaction_detail dd
                             WHERE dd.header_id = t.id AND dd.is_deferred_vat = TRUE AND dd.vat_type != 'NOVAT'), 0) AS deferred_vat_amount_lc,
                   COALESCE((SELECT SUM(dd.vat_amount_fc) FROM ar_transaction_detail dd
                             WHERE dd.header_id = t.id AND dd.is_deferred_vat = TRUE AND dd.vat_type != 'NOVAT'), 0) AS deferred_vat_amount_fc,
                   d.doc_name_thai, d.sys_doc_type,
                   -- มัดจำที่ใบแจ้งหนี้หักไปแล้วตอนตั้งหนี้ (หน้ารับชำระเตือนก่อนหักมัดจำซ้ำ)
                   COALESCE((SELECT SUM(sa.applied_amount_fc) FROM ar_transaction_apply sa
                              WHERE sa.transaction_id = t.id AND sa.apply_type = 'inv_advance'), 0) AS inv_advance_amount_fc,
                   ${postedArAccountSql('t')} AS ar_account_id
            FROM ar_transaction t
            JOIN sa_module_document d ON t.doc_id = d.id
            WHERE t.customer_id = $1
              AND t.status = 'Posted'
              AND t.balance_amount_lc > 0
              AND d.sys_doc_type IN ('10', '30')
            ORDER BY t.doc_date ASC, t.doc_no ASC
        `, [customer_id]);
        res.json(result.rows);
    } catch (err) {
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// --- 8. Fetch open advance receipts for a customer (for advance deduction in Receipt) ---
const fetchOpenAdvances = async (req, res) => {
    const { customer_id } = req.query;
    if (!customer_id) return res.status(400).json({ error: 'customer_id required' });
    try {
        await ensureDepositRefColumns(req.dbPool);
        const result = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.due_date,
                   t.total_amount_lc, t.paid_amount_lc, t.balance_amount_lc, t.currency_code, t.exchange_rate, t.vat_amount_lc,
                   t.vat_amount_fc, t.total_amount_fc,
                   ${depositDeferredVatSql('t')} AS deferred_vat_amount_lc, ${depositDeferredVatSql('t', 'vat_amount_fc')} AS deferred_vat_amount_fc,
                   t.ref_so_id, t.ref_so_doc_no,
                   d.doc_name_thai, d.sys_doc_type
            FROM ar_transaction t
            JOIN sa_module_document d ON t.doc_id = d.id
            WHERE t.customer_id = $1
              AND t.status = 'Posted'
              AND t.balance_amount_lc > 0
              AND d.sys_doc_type = '60'
            ORDER BY t.doc_date ASC, t.doc_no ASC
        `, [customer_id]);
        res.json(result.rows);
    } catch (err) {
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// --- 9b. Fetch open advance receipts for refund (for RDP-65) ---
const fetchOpenAdvancesForRefund = async (req, res) => {
    const { customer_id } = req.query;
    if (!customer_id) return res.status(400).json({ error: 'customer_id required' });
    try {
        const result = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.due_date,
                   t.total_amount_lc, t.paid_amount_lc, t.balance_amount_lc,
                   t.total_amount_fc, t.vat_amount_fc, t.vat_amount_lc,
                   ${depositDeferredVatSql('t')} AS deferred_vat_amount_lc, ${depositDeferredVatSql('t', 'vat_amount_fc')} AS deferred_vat_amount_fc,
                   d.doc_name_thai, d.sys_doc_type
            FROM ar_transaction t
            JOIN sa_module_document d ON t.doc_id = d.id
            WHERE t.customer_id = $1
              AND t.status = 'Posted'
              AND t.balance_amount_lc > 0
              AND d.sys_doc_type = '60'
            ORDER BY t.doc_date ASC, t.doc_no ASC
        `, [customer_id]);
        res.json(result.rows);
    } catch (err) {
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// --- 9. Fetch open credit notes for a customer (for CN deduction in Receipt) ---
const fetchOpenCreditNotes = async (req, res) => {
    const { customer_id } = req.query;
    if (!customer_id) return res.status(400).json({ error: 'customer_id required' });
    try {
        await ensureArDocSchema(req.dbPool);
        const result = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.due_date,
                   CASE WHEN d.sys_doc_type = '80' THEN t.excess_amount_lc ELSE t.total_amount_lc END AS total_amount_lc,
                   t.paid_amount_lc, t.balance_amount_lc,
                   d.doc_name_thai, d.sys_doc_type,
                   ${postedArAccountSql('t')} AS ar_account_id
            FROM ar_transaction t
            JOIN sa_module_document d ON t.doc_id = d.id
            WHERE t.customer_id = $1
              AND t.status = 'Posted'
              AND t.balance_amount_lc > 0
              -- ใบลดหนี้ + ใบรับชำระที่มียอดรับเกิน (เครดิตลูกค้า C9)
              AND (d.sys_doc_type = '50' OR (d.sys_doc_type = '80' AND t.excess_amount_lc > 0))
            ORDER BY t.doc_date ASC, t.doc_no ASC
        `, [customer_id]);
        res.json(result.rows);
    } catch (err) {
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// --- Fetch billing summary per invoice for a customer ---
// คืน: invoice_id → {bc_doc_no, billing_date, billed_amount} ของ BC ล่าสุดที่ยังไม่ได้ชำระ
const fetchInvoiceBillingSummary = async (req, res) => {
    const { customer_id } = req.query;
    if (!customer_id) return res.status(400).json({ error: 'customer_id required' });
    try {
        const result = await req.dbPool.query(`
            SELECT DISTINCT ON (a.applied_to_id)
                   a.applied_to_id  AS invoice_id,
                   t.doc_no         AS bc_doc_no,
                   t.doc_date       AS billing_date,
                   a.applied_amount_lc AS billed_amount
            FROM ar_transaction_apply a
            JOIN ar_transaction t ON t.id = a.transaction_id
            JOIN sa_module_document d ON d.id = t.doc_id
            WHERE t.customer_id = $1
              AND d.sys_doc_type = '70'
              AND t.status = 'Posted'
              AND t.balance_amount_lc > 0
              AND a.apply_type = 'bc_invoice'
            ORDER BY a.applied_to_id, t.doc_date DESC
        `, [customer_id]);
        res.json(result.rows);
    } catch (err) {
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// --- Fetch Bill Collection (BC) document by doc_no ---
// ใช้ใน Receipt เพื่อ auto-fill apply rows จากใบวางบิล
// คืน 409 พร้อม receipt_doc_no ถ้า BC ถูกชำระแล้ว
const fetchBillCollectionByDocNo = async (req, res) => {
    const { doc_no, view } = req.query;
    const isView = view === 'true'; // view=true: ข้ามการตรวจสอบสถานะชำระ (ใช้สำหรับเรียกดูเอกสาร)
    if (!doc_no) return res.status(400).json({ error: 'doc_no required' });
    try {
        const hRes = await req.dbPool.query(`
            SELECT t.*, d.doc_code, d.doc_name_thai, d.sys_doc_type, d.is_auto_numbering
            FROM ar_transaction t
            JOIN sa_module_document d ON t.doc_id = d.id
            WHERE t.doc_no = $1 AND d.sys_doc_type = '70' AND t.status = 'Posted'
            LIMIT 1
        `, [doc_no]);
        if (hRes.rows.length === 0) return res.status(404).json(null);

        // ตรวจสอบว่า BC ถูกนำไปชำระแล้วหรือยัง (ข้ามเมื่อ view=true)
        if (!isView) {
            const rcRes = await req.dbPool.query(`
                SELECT t.doc_no AS receipt_doc_no
                FROM ar_transaction t
                JOIN sa_module_document d ON d.id = t.doc_id
                WHERE t.ref_no = $1
                  AND d.sys_doc_type = '80'
                  AND t.status = 'Posted'
                ORDER BY t.doc_date DESC, t.id DESC
                LIMIT 1
            `, [doc_no]);
            if (rcRes.rows.length > 0) {
                return res.status(409).json({
                    error: 'BC_ALREADY_PAID',
                    receipt_doc_no: rcRes.rows[0].receipt_doc_no,
                });
            }
        }

        const bcId = hRes.rows[0].id;
        const appliesRes = await req.dbPool.query(`
            SELECT a.*, inv.doc_no AS applied_to_doc_no, inv.doc_date AS applied_to_doc_date,
                   inv.total_amount_lc AS applied_to_total,
                   inv.total_amount_fc AS applied_to_total_fc,
                   inv.exchange_rate   AS applied_to_exchange_rate,
                   inv.due_date        AS applied_to_due_date,
                   inv.expected_payment_date AS applied_to_expected_payment_date
            FROM ar_transaction_apply a
            JOIN ar_transaction inv ON a.applied_to_id = inv.id
            WHERE a.transaction_id = $1 ORDER BY a.id
        `, [bcId]);
        res.json({ header: hRes.rows[0], details: [], applies: appliesRes.rows, payments: [] });
    } catch (err) {
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

module.exports = {
    updateWhtCertificates,
    createTransaction, insertArTransaction, ensureArCreateSchema, resolvePaymentGlAccount,
    updateTransaction,
    voidTransaction,
    voidArDocument,
    buildInvAdvanceGl, insertDepositVtReversal, insertVtRecords, recalcInvoiceBalances,
    ensureArWhtTable, saveArWhts,
    getArVoidBlockById,
    getArLinkedState,
    generateDocNo,
    reverseTransaction,
    deleteTransaction,
    fetchRows,
    fetchRow,
    fetchOpenInvoices,
    fetchOpenAdvances,
    fetchOpenAdvancesForRefund,
    fetchOpenCreditNotes,
    fetchInvoiceBillingSummary,
    fetchBillCollectionByDocNo,
};
