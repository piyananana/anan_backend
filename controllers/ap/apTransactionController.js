const { httpStatus } = require('../../utils/httpStatus');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { assertGlBalanced } = require('../../utils/glBalance');
const { assertApplies } = require('../../utils/applyGuard');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { ensureVtSchema } = require('../../utils/vtSchema');
const { branchCodeSql } = require('../../utils/taxBranch');
const { today: todayYmd } = require('../../utils/dateUtil');
const { nettingLockOf, nettingLockMessage } = require('../../utils/arApNetting');
const { resolveApAccountId, postedApAccountId, postedApAccountSql } = require('../../utils/apAccount');
const { ensureDepositRefColumns, saveDepositRef } = require('../../utils/depositRef');
const { headerDims, lineDims, ensureDetailDimColumns, detailDimParams, assertRequiredDims, assertRequiredBranch } = require('../../utils/glDims');
const { ensureCheckbookColumns, assignCheckNumbers } = require('../../utils/cmCheckbook');
const { syncPartyBankItems, voidBankItems, deleteBankItems, bankItemsClearedSql, ensureBankItemColumns } = require('../../utils/cmBankItems');
const { paymentRowGlAccount, overlayPaymentAccounts, syncPaymentAccounts } = require('../../utils/paymentAccounts');
// controllers/ap/apTransactionController.js

// --- Helper: Generate Document Number ---
// เลขที่เอกสาร: ตัวสร้างกลาง ข้ามเลขที่ใช้แล้ว (utils/docNumber.js, user 2026-11-29)
const generateDocNo = (client, docId, date, branchId = null) => require('../../utils/docNumber').generateDocNo(client, docId, date, branchId);

// --- Helper: ensure approval workflow schema exists (idempotent) ---
// รองรับการขออนุมัติสำหรับ RA(70) และ Payment(80) กรณีไม่มีเลขที่อ้างอิง — คิวผู้อนุมัติผูกกับ
// (menu_id, doc_type=doc_code) ผ่าน sa_module_approver เดียวกับที่ ap_payment_run ใช้
// คิวเก็บที่ตารางกลาง doc_approval (utils/docApproval.js, doc_kind 'AP_TXN') — ตาราง ap_transaction_approval เดิมเลิกใช้แล้ว
const DA = require('../../utils/docApproval');
const { loadPaymentPolicy, underNoApprovalLimit, selfApproveFilter, assertNotSelfApprove } = require('../../utils/apPaymentPolicy');
const { saveApReturnReason } = require('../../utils/poReturnReason');
const { tagRunBankItems } = require('../../utils/apRunDeduction');
// เฟส 3 การจ่ายชำระใหม่: ระงับจ่าย / บัญชีผู้ขายรออนุมัติ / ล็อกไฟล์ธนาคาร
const PC = require('../../utils/apPaymentControl');
// ก่อน Post ใบแจ้งชำระ/ใบจ่ายชำระ: ผู้ขายหรือใบตั้งหนี้ที่ระงับจ่าย จ่ายไม่ได้ / โอนให้ผู้ขายที่บัญชีรออนุมัติไม่ได้
const assertApPayable = async (client, sdt, vendorId, applies, payments) => {
    if (!['70', '80'].includes(sdt)) return;
    await PC.assertPayable(client, {
        vendorIds: [vendorId],
        invoiceIds: (applies || []).filter((a) => !a.apply_type || a.apply_type === 'invoice').map((a) => a.applied_to_id),
        transfer: (payments || []).some((p) => PC.isTransferType(p.payment_method_type)),
    });
};
const KIND = 'AP_TXN';
const ensureApprovalSchema = async (pool) => {
    await pool.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS approval_mode VARCHAR(10) DEFAULT 'ALL'`);
    await DA.ensureDocApprovalSchema(pool);
};

// บังคับขออนุมัติก่อน Post: RA(70) เสมอ, Payment(80) เว้นแต่เลขที่อ้างอิงชี้ไปที่เอกสารที่ผ่านการอนุมัติมาแล้ว
// (RA ที่ Post แล้วของเจ้าหนี้รายเดียวกัน หรือชุดขออนุมัติจ่าย ap_payment_run ที่อนุมัติแล้ว) — พิมพ์เลขอ้างอิงอื่นเพื่อข้ามขั้นอนุมัติไม่ได้
// นโยบายการจ่าย (utils/apPaymentPolicy.js): ใบจ่ายชำระยอดจ่ายสุทธิ (สกุลเงินหลัก) ไม่เกินเกณฑ์ "ไม่ต้องอนุมัติ" Post ได้เลย
const requiresApproval = async (db, sysDocType, { refNo, vendorId, amount = null }) => {
    if (sysDocType === '70') return true;
    if (sysDocType !== '80') return false;
    if (amount != null && underNoApprovalLimit(await loadPaymentPolicy(db), amount)) return false;
    const ref = (refNo || '').trim();
    if (!ref) return true;
    const src = await db.query(`
        SELECT 1 FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
         WHERE t.doc_no = $1 AND d.sys_doc_type = '70' AND t.status = 'Posted' AND t.vendor_id = $2
        UNION ALL
        SELECT 1 FROM ap_payment_run WHERE run_number = $1 AND status IN ('Approved', 'Completed')
        LIMIT 1`, [ref, vendorId]);
    return src.rows.length === 0;
};
const MUST_APPROVE_MSG = 'เอกสารประเภทนี้ต้องส่งขออนุมัติและได้รับอนุมัติก่อน Post '
    + '(ใบจ่ายชำระที่อ้างอิงใบแจ้งชำระ/ชุดขออนุมัติจ่ายที่อนุมัติแล้วเท่านั้นที่ Post ได้ทันที)';

// เลขที่/วันที่ใบกำกับภาษีของผู้ขาย — รายงานภาษีซื้อแสดงค่านี้ (ว่าง = fallback เลขที่/วันที่เอกสาร ตาม vatReportController)
const ensureTaxInvoiceColumns = async (q) => {
    await q.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS tax_invoice_no VARCHAR(50)`);
    await q.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS tax_invoice_date DATE`);
    // ระยะเครดิต (เดือน/วัน) ของเอกสาร — ค่าเริ่มต้นจากผู้ขาย แก้ได้ (แบบ AR)
    await q.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS credit_term_months INTEGER, ADD COLUMN IF NOT EXISTS credit_term_days INTEGER`);
};
// ระยะเครดิต: จำนวนเต็มไม่ติดลบ, ว่าง = null
const termInt = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
};
const saveCreditTerm = (client, id, header) => client.query(
    `UPDATE ap_transaction SET credit_term_months=$1, credit_term_days=$2 WHERE id=$3`,
    [termInt(header.credit_term_months), termInt(header.credit_term_days), id]);
const taxInvoiceOf = (header) => {
    const no = (header.tax_invoice_no || '').toString().trim();
    return no ? [no, header.tax_invoice_date || header.doc_date || null] : [null, null];
};

// --- Helper: Insert VAT records for AP (Input VAT) ---
const insertVtRecords = async (client, headerId, header, details, sysDocType) => {
    const vatDetails = details.filter(d =>
        d.vat_type && d.vat_type !== 'NOVAT' &&
        Number(d.vat_amount_fc) !== 0 &&
        !d.is_deferred_vat
    );
    // รายงานภาษีซื้อต้องแสดงเลขที่ใบกำกับภาษี/ใบลดหนี้/ใบเพิ่มหนี้ที่ผู้ขายออก — บังคับก่อน Post (user-approved 2026-11-01)
    if (vatDetails.length && ['10', '30', '50', '60'].includes(sysDocType) && !taxInvoiceOf(header)[0]) {
        throw new Error('กรุณาระบุเลขที่ใบกำกับภาษีของผู้ขาย (เอกสารมีภาษีซื้อ)');
    }
    // ลดหนี้ ('30','55') และรับคืนเงินมัดจำ ('65' — กลับรายการภาษีซื้อที่ขอคืนตอนจ่ายมัดจำ) → VAT เป็นลบ (ลดยอดภาษีซื้อ)
    const vatSign = (['30', '55', '65'].includes(sysDocType)) ? -1 : 1;

    for (const d of vatDetails) {
        await client.query(`
            INSERT INTO vt_transaction
            (module_code, vat_type, doc_id, source_header_id, source_detail_id,
             doc_no, doc_date, vat_rate,
             base_amount_lc, vat_amount_lc, base_amount_fc, vat_amount_fc,
             currency_id, exchange_rate,
             vendor_id, entity_name, entity_tax_id, entity_branch_code,
             created_by, tax_invoice_no, tax_invoice_date)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
                    COALESCE($17, (SELECT tax_id FROM ap_vendor WHERE id = $15)), ${branchCodeSql('ap_vendor', '$15')},$18,$19,$20)
        `, [
            'AP', 'INPUT_VAT', header.doc_id, headerId, d.id || null,
            header.doc_no, header.doc_date, d.vat_rate ?? 7,
            (d.subtotal_lc || 0) * vatSign, (d.vat_amount_lc || 0) * vatSign,
            (d.subtotal_fc || 0) * vatSign, (d.vat_amount_fc || 0) * vatSign,
            header.currency_id || null, header.exchange_rate || 1,
            header.vendor_id, header.vendor_name_th || '',
            header.vendor_tax_id || null,
            header.created_by || null,
            ...taxInvoiceOf(header),
        ]);
    }
};

// --- Helper: ยอดหักเงินมัดจำจ่าย (apply_type 'inv_advance' ตอนตั้งหนี้ / 'advance' ตอนจ่ายชำระ) แยกส่วนก่อน VAT และ VAT
// ตามสัดส่วน VAT ของใบมัดจำ (ใบมัดจำลง Dr เงินมัดจำจ่ายเฉพาะส่วนก่อน VAT และขอคืนภาษีซื้อไปแล้วตอนจ่ายมัดจำ) — ยอดสกุลเงิน
// หลักคิดที่อัตราของใบมัดจำ (ตรงกับที่ลงบัญชีมัดจำไว้) มิเรอร์ AR user-approved 2026-10-31 ดู project_vat_discount_deposit
// VAT รอตัดของใบมัดจำ (บรรทัดที่ติ๊ก "VAT รอตัด" — ผู้ขายยังไม่ออกใบกำกับภาษีตอนรับมัดจำ) ตอนจ่ายมัดจำลง Dr ภาษีซื้อรอตัด
// ยังไม่ขึ้นรายงานภาษีซื้อ ตอนหักมัดจำในใบตั้งหนี้ ใบตั้งหนี้ลงภาษีซื้อเต็มจำนวนตามใบกำกับอยู่แล้ว จึงแค่ล้างบัญชีภาษีซื้อรอตัด (Cr)
// มิเรอร์ AR (depositDeferredVatSql) ดู project_vat_discount_deposit
const depositDeferredVatSql = (alias, col = 'vat_amount_lc') => `(SELECT COALESCE(SUM(dt.${col}), 0) FROM ap_transaction_detail dt
    WHERE dt.header_id = ${alias}.id AND dt.is_deferred_vat = TRUE AND dt.vat_type <> 'NOVAT')`;
const depositParts = async (client, apply) => {
    const dep = (await client.query(`
        SELECT t.id, t.doc_no, t.vendor_id, t.currency_code, t.exchange_rate, t.status,
               t.total_amount_lc, t.vat_amount_lc, t.balance_amount_lc, d.sys_doc_type,
               (SELECT dt.vat_rate FROM ap_transaction_detail dt WHERE dt.header_id = t.id AND dt.vat_type <> 'NOVAT'
                 ORDER BY dt.is_deferred_vat LIMIT 1) AS vat_rate,
               ${depositDeferredVatSql('t')} AS deferred_vat_lc,
               -- ฐานภาษีของบรรทัดที่ขอคืนภาษีซื้อไปแล้ว (ใช้เป็นฐานของรายการภาษีซื้อติดลบ)
               (SELECT COALESCE(SUM(dt.subtotal_lc), 0) FROM ap_transaction_detail dt WHERE dt.header_id = t.id
                   AND dt.vat_type <> 'NOVAT' AND dt.is_deferred_vat IS NOT TRUE AND COALESCE(dt.vat_amount_lc, 0) <> 0) AS vat_base_lc,
               s.advance_account_id, -- บัญชีเงินมัดจำจ่ายที่ใบมัดจำลงไว้ (ล้างบัญชีเดียวกัน)
               s.vat_pending_input_account_id -- บัญชีภาษีซื้อรอตัดที่ใบมัดจำลงไว้
          FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
          LEFT JOIN ap_gl_account_setup s ON s.doc_code = d.doc_code WHERE t.id = $1`, [apply.applied_to_id])).rows[0];
    if (!dep) throw new Error('ไม่พบใบจ่ายเงินมัดจำที่หัก');
    const fc = Number(apply.applied_amount_fc) || 0;
    const total = Number(dep.total_amount_lc) || 0;
    const pendVat = Number(dep.deferred_vat_lc) || 0;
    // สัดส่วนต่อยอดมัดจำ: VAT ที่ขอคืนแล้ว / VAT รอตัด / ฐานภาษีของ VAT ที่ขอคืนแล้ว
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
    const acc = Number(dep.vat_pending_input_account_id) || null;
    if (!acc) throw new Error(`ใบมัดจำ ${dep.doc_no} มี VAT รอตัด แต่ยังไม่ได้ตั้งค่าบัญชีภาษีซื้อรอตัดบัญชี (VAT รอตัด) ของประเภทเอกสารจ่ายมัดจำ`);
    return acc;
};

// ภาษีซื้อของมัดจำที่ถูกหัก — บันทึกติดลบในเอกสารที่หัก (ใบตั้งหนี้หรือใบจ่ายชำระ) เพื่อไม่ให้ภาษีซื้อส่วนมัดจำถูกนับซ้ำ
const insertDepositVtReversal = async (client, headerId, header, part) => {
    if (!part.vatLc) return;
    await client.query(`
        INSERT INTO vt_transaction
        (module_code, vat_type, doc_id, source_header_id, source_detail_id,
         doc_no, doc_date, vat_rate,
         base_amount_lc, vat_amount_lc, base_amount_fc, vat_amount_fc,
         currency_id, exchange_rate,
         vendor_id, entity_name, entity_tax_id, entity_branch_code,
         created_by, tax_invoice_no, tax_invoice_date)
        VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
                COALESCE($16, (SELECT tax_id FROM ap_vendor WHERE id = $14)), ${branchCodeSql('ap_vendor', '$14')},$17,$18,$19)
    `, [
        'AP', 'INPUT_VAT', header.doc_id, headerId,
        header.doc_no, header.doc_date, part.dep.vat_rate ?? 7,
        -(part.vtBaseLc ?? part.netLc), -part.vatLc, -(part.vtBaseFc ?? part.netFc), -part.vatFc,
        header.currency_id || null, header.exchange_rate || 1,
        header.vendor_id, header.vendor_name_th || '', header.vendor_tax_id || null,
        header.created_by || null,
        ...taxInvoiceOf(header),
    ]);
};

// GL ของการหักเงินมัดจำตอนตั้งหนี้ (apply_type 'inv_advance'): เจ้าหนี้ลดลงเท่ายอดที่หัก แทนด้วย Cr เงินมัดจำจ่าย (ส่วนก่อน VAT)
// + Cr ภาษีซื้อ (VAT ของมัดจำที่ขอคืนไปแล้ว) — ภาษีซื้อสุทธิของใบนี้จึงเท่ากับ VAT ของ (ยอดซื้อ − มัดจำก่อน VAT) ตามใบกำกับภาษี
// หักมัดจำ ส่วนต่างอัตราแลกเปลี่ยน (อัตราใบตั้งหนี้ − อัตรามัดจำ) ลงกำไร/ขาดทุน — ใช้ร่วมกับใบตั้งหนี้ที่ IM สร้างอัตโนมัติ
// คืน { lines, reduceLc, reduceFc, parts } — ผู้เรียกลดยอด Cr เจ้าหนี้ด้วย reduceLc/Fc และบันทึกภาษีซื้อติดลบจาก parts
const buildInvAdvanceGl = async (client, invAdvances, { vendorId, currencyCode, exchangeRate, vatAccountId, advanceAccountId, fxGainAccountId, fxLossAccountId }) => {
    const lines = [], parts = [];
    let reduceLc = 0, reduceFc = 0;
    for (const a of invAdvances) {
        const part = await depositParts(client, a);
        const { dep } = part;
        if (dep.sys_doc_type !== '60' || dep.status !== 'Posted') throw new Error(`${dep.doc_no} ไม่ใช่ใบจ่ายเงินมัดจำที่ Post แล้ว`);
        if (Number(dep.vendor_id) !== Number(vendorId)) throw new Error(`ใบมัดจำ ${dep.doc_no} เป็นของผู้ขายอื่น`);
        if ((dep.currency_code || '') !== (currencyCode || '')) throw new Error(`ใบมัดจำ ${dep.doc_no} คนละสกุลเงินกับใบตั้งหนี้`);
        if (Number(dep.balance_amount_lc) < -0.01) throw new Error(`หักมัดจำ ${dep.doc_no} เกินยอดคงเหลือ`);
        if (part.vatLc && !vatAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชีภาษีซื้อ');
        const depAdvanceAccountId = Number(dep.advance_account_id) || advanceAccountId;
        if (!depAdvanceAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชีเงินมัดจำจ่าย (ประเภทเอกสารจ่ายมัดจำ หรือประเภทเอกสารนี้)');
        lines.push({ account_id: depAdvanceAccountId, description: `หักเงินมัดจำ ${dep.doc_no}`,
            debit_lc: 0, credit_lc: part.netLc, debit_fc: 0, credit_fc: part.netFc });
        if (part.vatLc) lines.push({ account_id: vatAccountId, description: `ภาษีซื้อของมัดจำ ${dep.doc_no}`,
            debit_lc: 0, credit_lc: part.vatLc, debit_fc: 0, credit_fc: part.vatFc });
        // VAT รอตัดของมัดจำ — ล้างบัญชีภาษีซื้อรอตัด (ภาษีส่วนนี้รวมอยู่ในภาษีซื้อเต็มจำนวนของใบนี้แล้ว)
        if (part.pendLc) lines.push({ account_id: depositPendingAccount(dep), description: `ล้าง VAT รอตัดของมัดจำ ${dep.doc_no}`,
            debit_lc: 0, credit_lc: part.pendLc, debit_fc: 0, credit_fc: part.pendFc });
        const apLc = round2(part.fc * exchangeRate);
        const fx = round2(apLc - part.legLc); // > 0 = เจ้าหนี้ลดมากกว่ามัดจำที่ล้าง → กำไร
        if (fx !== 0) {
            const fxAcc = fx > 0 ? fxGainAccountId : fxLossAccountId;
            if (!fxAcc) throw new Error('ยังไม่ได้ตั้งค่าบัญชีกำไร/ขาดทุนจากอัตราแลกเปลี่ยน');
            lines.push({ account_id: fxAcc, description: `ผลต่างอัตราแลกเปลี่ยนมัดจำ ${dep.doc_no}`,
                debit_lc: fx < 0 ? -fx : 0, credit_lc: fx > 0 ? fx : 0, debit_fc: 0, credit_fc: 0 });
        }
        reduceLc += apLc; reduceFc += part.fc;
        parts.push(part);
    }
    return { lines, reduceLc: round2(reduceLc), reduceFc: round2(reduceFc), parts };
};

// --- Helper: VAT รอตัดบัญชี (บริการ) ที่ต้องรับรู้ตอนจ่ายชำระ ---
// มิเรอร์ AR receipt: ตั้งหนี้บรรทัด is_deferred_vat ลง Dr ภาษีซื้อรอตัด แทนภาษีซื้อ แล้วรับรู้ตามสัดส่วนที่จ่าย
// applies: [{ invoiceId, ratio }] — ratio = ยอดที่จ่าย / ยอดรวมใบแจ้งหนี้ (สกุลเงินเดียวกัน)
// คืนรายการต่อบรรทัด (ยอดบาทที่อัตราใบแจ้งหนี้ เพื่อล้างยอดภาษีซื้อรอตัดได้พอดี) + ยอดรวม
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const computePaymentDeferredVat = async (client, applies) => {
    const lines = [];
    for (const { invoiceId, ratio } of applies) {
        if (!invoiceId || !ratio) continue; // ใบลดหนี้ที่หักในใบจ่ายชำระ ratio ติดลบ = กลับรายการ VAT รอตัดของใบลดหนี้
        const dRes = await client.query(`
            SELECT d.id, d.vat_rate, d.subtotal_lc, d.vat_amount_lc, d.subtotal_fc, d.vat_amount_fc,
                   t.currency_id, t.exchange_rate
              FROM ap_transaction_detail d JOIN ap_transaction t ON t.id = d.header_id
             WHERE d.header_id = $1 AND d.is_deferred_vat = TRUE AND COALESCE(d.vat_type, 'NOVAT') <> 'NOVAT'`, [invoiceId]);
        for (const d of dRes.rows) {
            const vatLc = round2(Number(d.vat_amount_lc) * ratio);
            if (vatLc === 0) continue;
            lines.push({
                detailId: d.id, vatRate: d.vat_rate,
                baseLc: round2(Number(d.subtotal_lc) * ratio), vatLc,
                baseFc: round2(Number(d.subtotal_fc) * ratio), vatFc: round2(Number(d.vat_amount_fc) * ratio),
                currencyId: d.currency_id, exchangeRate: d.exchange_rate,
            });
        }
    }
    return {
        lines,
        vatLc: round2(lines.reduce((s, l) => s + l.vatLc, 0)),
        vatFc: round2(lines.reduce((s, l) => s + l.vatFc, 0)),
    };
};

// รายงานภาษีซื้อ: VAT รอตัดที่รับรู้ตอนจ่ายชำระ (vat_type 'VAT_DEFERRED' module 'AP' — รายงานภาษีซื้อรวมให้)
const insertDeferredVtRecordsForPayment = async (client, sourceHeaderId, payment, deferred) => {
    for (const l of deferred.lines) {
        await client.query(`
            INSERT INTO vt_transaction
            (module_code, vat_type, doc_id, source_header_id, source_detail_id,
             doc_no, doc_date, vat_rate,
             base_amount_lc, vat_amount_lc, base_amount_fc, vat_amount_fc,
             currency_id, exchange_rate,
             vendor_id, entity_name, entity_tax_id, entity_branch_code,
             created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
                    COALESCE($17, (SELECT tax_id FROM ap_vendor WHERE id = $15)), ${branchCodeSql('ap_vendor', '$15')},$18)
        `, [
            'AP', 'VAT_DEFERRED', payment.doc_id, sourceHeaderId, l.detailId,
            payment.doc_no, payment.doc_date, l.vatRate ?? 7,
            l.baseLc, l.vatLc, l.baseFc, l.vatFc,
            l.currencyId || null, l.exchangeRate || 1,
            payment.vendor_id, payment.vendor_name_th || '',
            payment.vendor_tax_id || null,
            payment.created_by || null,
        ]);
    }
};

// ratio ต่อใบแจ้งหนี้ของเอกสารจ่ายชำระ (apply_type 'invoice') — ยอดสกุลเงินที่จ่าย / ยอดรวมสกุลเงินของใบแจ้งหนี้
// ใบลดหนี้ที่หัก (apply_type 'cn') ratio ติดลบ: ใบลดหนี้ลง Cr ภาษีซื้อรอตัดไว้ ตอนหักกลับเป็น Dr ภาษีซื้อรอตัด / Cr ภาษีซื้อ
const paymentInvoiceRatios = async (client, applies) => {
    const out = [];
    for (const a of (applies || []).filter(x => ['invoice', 'cn'].includes(x.apply_type || 'invoice'))) {
        const sign = (a.apply_type || 'invoice') === 'cn' ? -1 : 1;
        const appliedFc = Number(a.applied_amount_fc) || 0;
        if (!a.applied_to_id || appliedFc === 0) continue;
        const r = (await client.query(`SELECT total_amount_fc FROM ap_transaction WHERE id = $1`, [a.applied_to_id])).rows[0];
        const totalFc = Number(r?.total_amount_fc) || 0;
        if (totalFc === 0) continue;
        out.push({ invoiceId: a.applied_to_id, ratio: sign * appliedFc / totalFc });
    }
    return out;
};

// --- Helper: Resolve payment GL account ---
// บัญชีของวิธีจ่ายชำระ ณ ตอนโพสต์ > บัญชีธนาคาร > ค่าตั้งต้นของประเภทเอกสาร (utils/paymentAccounts.js, user 2027-01-01)
const resolvePaymentGlAccount = async (client, payment, setup, fallbackCashAccountId) => {
    const pmGl = await paymentRowGlAccount(client, payment);
    if (pmGl) return pmGl;
    if (payment.cm_bank_account_id) {
        const baRes = await client.query(
            `SELECT gl_account_id FROM cm_bank_account WHERE id = $1`, [payment.cm_bank_account_id]
        );
        if (baRes.rows.length > 0 && baRes.rows[0].gl_account_id)
            return Number(baRes.rows[0].gl_account_id);
    }
    if (setup) {
        const typeMap = {
            'CHECK':          setup.check_account_id,
            'TRANSFER':       setup.transfer_account_id,
        };
        const perTypeId = typeMap[payment.payment_method_type];
        if (perTypeId) return Number(perTypeId);
    }
    return fallbackCashAccountId || null;
};

// --- Helper: Post GL Entry for AP transaction ---
// reservedGlDocNo: เลขที่รายการบัญชีเดิมของเอกสารที่ถอยเป็นร่าง (ap_transaction.gl_doc_no) — โพสต์ใหม่ใช้เลขเดิม
const postGlEntry = async (client, headerId, header, details, docNo, reservedGlDocNo = null) => {
    const periodRes = await client.query(
        `SELECT id FROM gl_posting_period
         WHERE $1::date BETWEEN period_start_date AND period_end_date
         AND gl_status = 'OPEN' LIMIT 1`,
        [header.doc_date]
    );
    if (periodRes.rows.length === 0) throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่ ${header.doc_date}`);
    const periodId = periodRes.rows[0].id;

    const docTypeRes = await client.query(
        `SELECT sys_doc_type FROM sa_module_document WHERE id = $1 LIMIT 1`, [header.doc_id]
    );
    const sysDocType       = docTypeRes.rows[0]?.sys_doc_type || '';
    const isPayment        = sysDocType === '80';
    const isCreditNote     = sysDocType === '30'; // CN from vendor (reduces AP)
    const isAdvancePayment = sysDocType === '60';
    const isAdvanceRefund  = sysDocType === '65';
    const isExpenseBased   = ['10', '30', '50'].includes(sysDocType); // PI, CN, DN
    const isRa             = sysDocType === '70'; // RA: no GL

    // sys_doc_type '35'/'55' (CN-AP/DN-AP "...Billing" variants) มี doc_code/ap_gl_account_setup อยู่แล้ว แต่ยังไม่มี
    // branch คำนวณ GL ด้านล่างรองรับ — เดิมปล่อยผ่านเงียบๆ กลายเป็น gl_entry_header ที่มี 0 บรรทัด/ยอด 0 ดูเหมือน
    // ลงบัญชีสำเร็จทั้งที่ไม่ได้ลงอะไรเลย กันไว้ก่อนจนกว่าจะออกแบบ logic ที่ถูกต้องสำหรับสองประเภทนี้
    const isKnownGlType = isPayment || isCreditNote || isAdvancePayment || isAdvanceRefund || isExpenseBased || isRa;
    if (!isKnownGlType) {
        throw new Error(`ยังไม่รองรับการลงบัญชีสำหรับประเภทเอกสารนี้ (sys_doc_type='${sysDocType}') กรุณาติดต่อผู้ดูแลระบบ`);
    }

    if (isRa) return null;

    // --- บัญชีเจ้าหนี้: เจ้าหนี้ > กลุ่มเจ้าหนี้ > ประเภทเอกสาร (utils/apAccount.js) ---
    // หาใหม่ทุกครั้งตอนโพสต์ ไม่ใช้ header.ap_account_id ที่ค้างในร่าง แล้วเก็บบัญชีที่ใช้จริงไว้ที่เอกสาร
    // จ่ายชำระ (80) ล้างเจ้าหนี้ด้วยบัญชีของใบตั้งหนี้แต่ละใบ — บัญชีนี้ใช้เมื่อจ่ายโดยไม่อ้างอิงใบตั้งหนี้
    let apAccountId = null;
    if (!isAdvancePayment && !isAdvanceRefund) {
        apAccountId = await resolveApAccountId(client, { vendorId: header.vendor_id, docId: header.doc_id });
        const paysInvoices = isPayment && (header._applies || []).some(a => (a.apply_type || 'invoice') === 'invoice' && a.applied_to_id);
        if (!apAccountId && !paysInvoices)
            throw new Error('ไม่พบบัญชีเจ้าหนี้สำหรับการลงบัญชี กรุณาตั้งค่าที่เจ้าหนี้ กลุ่มเจ้าหนี้ หรือการตั้งค่ารหัสบัญชีของประเภทเอกสาร');
        if (apAccountId) await client.query(`UPDATE ap_transaction SET ap_account_id = $1 WHERE id = $2`, [apAccountId, headerId]);
    }

    // --- Fetch AP GL account setup ---
    const setupRes = await client.query(
        `SELECT s.gl_doc_id, s.vat_input_account_id, s.vat_pending_input_account_id,
                s.discount_account_id, s.cash_account_id, s.advance_account_id,
                s.expense_account_id, s.wht_payable_account_id,
                s.check_account_id, s.transfer_account_id,
                s.fx_gain_account_id, s.fx_loss_account_id
         FROM ap_gl_account_setup s
         JOIN sa_module_document d ON d.doc_code = s.doc_code
         WHERE d.id = $1 LIMIT 1`,
        [header.doc_id]
    );
    const setup = setupRes.rows[0] || {};

    const glDocId = setup.gl_doc_id;
    if (!glDocId) throw new Error('ยังไม่ได้ตั้งค่า GL Document Type ใน ap_gl_account_setup สำหรับประเภทเอกสารนี้');

    let glDocNo = reservedGlDocNo || await generateDocNo(client, glDocId, header.doc_date, header.branch_id);
    if (!glDocNo) glDocNo = `GL-${docNo}`;

    const vatAccountId        = Number(setup.vat_input_account_id)         || null;
    const vatPendingAccountId = Number(setup.vat_pending_input_account_id) || null;
    const discountAccountId   = Number(setup.discount_account_id)          || null;
    const cashAccountId       = Number(setup.cash_account_id)              || null;
    const advanceAccountId    = Number(setup.advance_account_id)           || null;
    const defaultExpenseAccountId = Number(setup.expense_account_id)       || null;
    const whtPayableAccountId = Number(setup.wht_payable_account_id)       || null;
    const fxGainAccountId     = Number(setup.fx_gain_account_id)           || null;
    const fxLossAccountId     = Number(setup.fx_loss_account_id)           || null;
    const exchangeRate        = Number(header.exchange_rate) || 1;

    let createdByUserId = null;
    if (header.created_by) {
        const userRes = await client.query(
            `SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`, [header.created_by]
        );
        if (userRes.rows.length > 0) createdByUserId = userRes.rows[0].id;
    }

    const totalAmount = Number(header.total_amount_lc) || 0;
    // สาขาของเอกสาร (บันทึกแล้วก่อน Post) → หัวรายการบัญชี = ยอดสะสม/รายงาน GL ตามสาขา (user-approved 2026-11-18)
    const branchId = (await client.query(`SELECT branch_id FROM ap_transaction WHERE id = $1`, [headerId])).rows[0]?.branch_id
        ?? (Number(header.branch_id) || null);

    // Insert GL entry header (placeholder totals)
    const glHeaderRes = await client.query(`
        INSERT INTO gl_entry_header
        (doc_id, doc_no, doc_date, posting_date, period_id, ref_no, description,
         currency_id, exchange_rate, status,
         total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc,
         created_by, ref_doc_id, ref_doc_no, external_source_id, ref_doc_date, branch_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Posted',$10,$11,$12,$13,$14,$15,$16,$17,$3,$18)
        RETURNING id
    `, [
        glDocId, glDocNo, header.doc_date, header.doc_date, periodId,
        header.ref_no || null, header.description || null,
        header.currency_id || 1, header.exchange_rate || 1,
        totalAmount, totalAmount,
        Number(header.total_amount_fc) || 0, Number(header.total_amount_fc) || 0,
        createdByUserId, header.doc_id, docNo, headerId, branchId,
    ]);
    const glEntryId = glHeaderRes.rows[0].id;

    // มิติ: บรรทัดค่าใช้จ่าย/ส่วนลดของแต่ละบรรทัดเอกสารใช้มิติของบรรทัดนั้น (ช่องว่างใช้ของหัวเอกสาร) บรรทัดอื่นใช้มิติหัวเอกสาร
    const glDetails = [];
    const hDims = headerDims(header);

    if (isExpenseBased) {
        // ===== PI (10) / DN-AP (50) / CN-AP (30) =====
        // PI/DN: DR Expense + DR VAT Input / CR AP
        // CN-AP: DR AP / CR Expense + CR VAT Input
        const isCredit = isCreditNote; // CN-AP = credit to expense (reversed)

        // AP account line
        if (apAccountId) {
            glDetails.push({
                account_id: apAccountId,
                description: `AP ${docNo}`,
                debit_lc: isCredit ? totalAmount : 0,
                credit_lc: isCredit ? 0 : totalAmount,
                debit_fc: isCredit ? (Number(header.total_amount_fc) || 0) : 0,
                credit_fc: isCredit ? 0 : (Number(header.total_amount_fc) || 0),
            });
        }

        // Expense lines (from detail)
        for (const d of details) {
            const expAccId = d.expense_account_id || defaultExpenseAccountId;
            if (expAccId) {
                const dims = lineDims(d, hDims);
                const discFc = Number(d.discount_amount_fc) || 0;
                const discLc = discFc * exchangeRate;
                const netLc  = Number(d.subtotal_lc) || 0;
                const netFc  = Number(d.subtotal_fc) || 0;

                if (discountAccountId && discLc > 0) {
                    const grossLc = netLc + discLc;
                    const grossFc = netFc + discFc;
                    if (grossLc !== 0) {
                        glDetails.push({
                            account_id: Number(expAccId),
                            description: d.description || '',
                            debit_lc: isCredit ? 0 : grossLc,
                            credit_lc: isCredit ? grossLc : 0,
                            debit_fc: isCredit ? 0 : grossFc,
                            credit_fc: isCredit ? grossFc : 0,
                            dims,
                        });
                    }
                    glDetails.push({
                        account_id: discountAccountId,
                        description: `ส่วนลด ${docNo}`,
                        debit_lc: isCredit ? discLc : 0,
                        credit_lc: isCredit ? 0 : discLc,
                        debit_fc: isCredit ? discFc : 0,
                        credit_fc: isCredit ? 0 : discFc,
                        dims,
                    });
                } else if (netLc !== 0) {
                    glDetails.push({
                        account_id: Number(expAccId),
                        description: d.description || '',
                        debit_lc: isCredit ? 0 : netLc,
                        credit_lc: isCredit ? netLc : 0,
                        debit_fc: isCredit ? 0 : netFc,
                        credit_fc: isCredit ? netFc : 0,
                        dims,
                    });
                }
            }
            // VAT Input — บรรทัด VAT รอตัดบัญชี (บริการ) ลงภาษีซื้อรอตัด รับรู้เป็นภาษีซื้อตอนจ่ายชำระ
            if (Number(d.vat_amount_lc) !== 0 && d.is_deferred_vat) {
                if (!vatPendingAccountId) throw new Error('ยังไม่ได้ตั้งค่าบัญชีภาษีซื้อรอตัดบัญชี (Deferred VAT Input) ในการตั้งค่าบัญชี AP สำหรับประเภทเอกสารนี้');
                const vatLc = Number(d.vat_amount_lc);
                const vatFc = Number(d.vat_amount_fc);
                glDetails.push({
                    account_id: vatPendingAccountId,
                    description: `VAT รอตัดบัญชี ${docNo}`,
                    debit_lc: isCredit ? 0 : vatLc,
                    credit_lc: isCredit ? vatLc : 0,
                    debit_fc: isCredit ? 0 : vatFc,
                    credit_fc: isCredit ? vatFc : 0,
                });
            } else if (Number(d.vat_amount_lc) !== 0 && vatAccountId) {
                const vatLc = Number(d.vat_amount_lc);
                const vatFc = Number(d.vat_amount_fc);
                glDetails.push({
                    account_id: vatAccountId,
                    description: `VAT Input ${docNo}`,
                    debit_lc: isCredit ? 0 : vatLc,
                    credit_lc: isCredit ? vatLc : 0,
                    debit_fc: isCredit ? 0 : vatFc,
                    credit_fc: isCredit ? vatFc : 0,
                });
            }
        }

        // fallback expense when no details
        // ไม่มีบรรทัดแต่หัวเอกสารมี VAT — ยอดเต็มจะเข้าค่าใช้จ่ายโดยไม่ลงภาษีซื้อและไม่เข้ารายงานภาษี จึงไม่ให้ Post (M4 2026-12-28)
        if (glDetails.length === 1 && Math.abs(Number(header.vat_amount_lc) || 0) > 0.005) {
            throw new Error('เอกสารที่มีภาษีมูลค่าเพิ่มต้องระบุรายการ เพื่อลงบัญชีภาษีซื้อและรายงานภาษีให้ถูกต้อง');
        }
        if (glDetails.length === 1 && defaultExpenseAccountId && totalAmount > 0) {
            glDetails.push({
                account_id: defaultExpenseAccountId,
                description: `ค่าใช้จ่าย ${docNo}`,
                debit_lc: isCredit ? 0 : totalAmount,
                credit_lc: isCredit ? totalAmount : 0,
                debit_fc: isCredit ? 0 : (Number(header.total_amount_fc) || 0),
                credit_fc: isCredit ? (Number(header.total_amount_fc) || 0) : 0,
            });
        }

        // ใบตั้งหนี้ ('10') หักเงินมัดจำตอนตั้งหนี้ (apply_type 'inv_advance') — ดู buildInvAdvanceGl
        const invAdvances = (header._applies || []).filter(a => a.apply_type === 'inv_advance');
        if (invAdvances.length) {
            if (sysDocType !== '10') throw new Error('หักเงินมัดจำตอนตั้งหนี้ได้เฉพาะใบตั้งหนี้');
            const apLine = glDetails.find(g => g.account_id === apAccountId && g.description === `AP ${docNo}`);
            if (!apLine) throw new Error('ไม่พบบัญชีเจ้าหนี้สำหรับการลงบัญชี');
            const adv = await buildInvAdvanceGl(client, invAdvances, {
                vendorId: header.vendor_id, currencyCode: header.currency_code, exchangeRate,
                vatAccountId, advanceAccountId, fxGainAccountId, fxLossAccountId,
            });
            glDetails.push(...adv.lines);
            header._depositParts = adv.parts;
            apLine.credit_lc = round2(apLine.credit_lc - adv.reduceLc);
            apLine.credit_fc = round2(apLine.credit_fc - adv.reduceFc);
        }

    } else if (isAdvancePayment) {
        // ===== จ่ายเงินมัดจำ (60) =====
        // DR: Advance AP (สุทธิจาก VAT) / DR: VAT ซื้อ (ถ้ามี) / CR: Cash/Bank (เต็มจำนวน)
        // บรรทัดที่ติ๊ก VAT รอตัด (ผู้ขายยังไม่ออกใบกำกับภาษี) ลง Dr ภาษีซื้อรอตัด ไม่ขึ้นรายงานภาษีซื้อ — ล้างตอนหัก/รับคืนมัดจำ
        const isPend = (d) => d.is_deferred_vat && (d.vat_type || 'NOVAT') !== 'NOVAT';
        const advanceVatLc = (details || []).reduce((s, d) => s + (Number(d.vat_amount_lc) || 0), 0);
        const advanceVatFc = (details || []).reduce((s, d) => s + (Number(d.vat_amount_fc) || 0), 0);
        const pendVatLc = round2((details || []).filter(isPend).reduce((s, d) => s + (Number(d.vat_amount_lc) || 0), 0));
        const pendVatFc = round2((details || []).filter(isPend).reduce((s, d) => s + (Number(d.vat_amount_fc) || 0), 0));
        const advanceNetLc = totalAmount - advanceVatLc;
        const advanceNetFc = (Number(header.total_amount_fc) || 0) - advanceVatFc;
        if (pendVatLc && !vatPendingAccountId) throw new Error('มีบรรทัด VAT รอตัด — กรุณาตั้งค่าบัญชีภาษีซื้อรอตัดบัญชี (VAT รอตัด) ในการตั้งค่าบัญชี AP ของประเภทเอกสารจ่ายมัดจำ');

        if (advanceAccountId) {
            glDetails.push({
                account_id: advanceAccountId,
                description: `มัดจำจ่าย ${docNo}`,
                debit_lc: advanceNetLc,
                credit_lc: 0,
                debit_fc: advanceNetFc,
                credit_fc: 0,
            });
        }
        if (advanceVatLc - pendVatLc > 0.005 && vatAccountId) {
            glDetails.push({
                account_id: vatAccountId,
                description: `ภาษีซื้อ (มัดจำ) ${docNo}`,
                debit_lc: round2(advanceVatLc - pendVatLc),
                credit_lc: 0,
                debit_fc: round2(advanceVatFc - pendVatFc),
                credit_fc: 0,
            });
        }
        if (pendVatLc) {
            glDetails.push({
                account_id: vatPendingAccountId,
                description: `VAT รอตัด (มัดจำ) ${docNo}`,
                debit_lc: pendVatLc, credit_lc: 0, debit_fc: pendVatFc, credit_fc: 0,
            });
        }
        const payments60 = header._payments || [];
        if (payments60.length > 0) {
            for (const p of payments60) {
                const pAmount = Number(p.amount_lc) || 0;
                if (pAmount === 0) continue;
                const pGlAccountId = await resolvePaymentGlAccount(client, p, setup, cashAccountId);
                if (pGlAccountId) {
                    glDetails.push({
                        account_id: pGlAccountId,
                        description: `จ่ายมัดจำ ${p.payment_method_code || ''} ${docNo}`,
                        debit_lc: 0,
                        credit_lc: pAmount,
                        debit_fc: 0,
                        credit_fc: Number(p.amount_fc) || pAmount,
                    });
                }
            }
        } else if (cashAccountId && totalAmount > 0) {
            glDetails.push({
                account_id: cashAccountId,
                description: `จ่ายมัดจำ ${docNo}`,
                debit_lc: 0,
                credit_lc: totalAmount,
                debit_fc: 0,
                credit_fc: Number(header.total_amount_fc) || 0,
            });
        }

    } else if (isAdvanceRefund) {
        // ===== ได้รับเงินมัดจำคืน (65) =====
        // DR: Cash/Bank (เต็มจำนวนที่ได้รับคืนจริง)
        // CR: Advance AP (สุทธิจาก VAT) / CR: กลับรายการ VAT ซื้อ (ตามสัดส่วนของมัดจำเดิมที่มี VAT)
        // ตามช่องทางรับ/จ่ายเงินจริง (โอน/เช็ค → บัญชีธนาคาร) แบบเดียวกับใบมัดจำ — ไม่มีช่องทางจึงใช้บัญชีเงินสดของประเภทเอกสาร
        const paymentsRf = header._payments || [];
        if (paymentsRf.some(p => Number(p.amount_lc))) {
            for (const p of paymentsRf) {
                const pAmount = Number(p.amount_lc) || 0;
                if (pAmount === 0) continue;
                const pGlAccountId = await resolvePaymentGlAccount(client, p, setup, cashAccountId);
                if (pGlAccountId) {
                    glDetails.push({ account_id: pGlAccountId, description: `รับคืนมัดจำ ${p.payment_method_code || ''} ${docNo}`,
                        debit_lc: pAmount, credit_lc: 0, debit_fc: Number(p.amount_fc) || pAmount, credit_fc: 0 });
                }
            }
        } else if (cashAccountId) {
            glDetails.push({
                account_id: cashAccountId,
                description: `รับคืนมัดจำ ${docNo}`,
                debit_lc: totalAmount, credit_lc: 0,
                debit_fc: Number(header.total_amount_fc) || 0, credit_fc: 0,
            });
        }

        // คำนวณ VAT ที่ต้อง reverse ตามสัดส่วนของแต่ละใบมัดจำเดิมที่ถูกคืน
        // VAT รอตัดของใบมัดจำ → Cr บัญชีภาษีซื้อรอตัดของใบมัดจำ (ไม่ใช่กลับรายการภาษีซื้อ)
        let refundVatLc = 0;
        let refundVatFc = 0;
        const refundPend = new Map(); // account_id → { lc, fc }
        const refundAdvAcc = new Map(); // บัญชีเงินมัดจำจ่ายของใบมัดจำ → น้ำหนัก (ยอดที่ได้คืน)
        const refundApplies = (header._applies || []).filter(a => (a.apply_type || '') === 'advance_refund');
        for (const a of refundApplies) {
            const advId     = a.applied_to_id;
            const appliedFc = Number(a.applied_amount_fc) || 0;
            if (!advId || appliedFc === 0) continue;
            const advRes = await client.query(
                `SELECT total_amount_fc, vat_amount_fc, vat_amount_lc,
                        ${depositDeferredVatSql('ap_transaction')} AS pend_lc, ${depositDeferredVatSql('ap_transaction', 'vat_amount_fc')} AS pend_fc,
                        (SELECT s.advance_account_id FROM sa_module_document d JOIN ap_gl_account_setup s ON s.doc_code = d.doc_code
                          WHERE d.id = ap_transaction.doc_id LIMIT 1) AS advance_account_id
                   FROM ap_transaction WHERE id = $1`, [advId]
            );
            if (advRes.rows.length === 0) continue;
            const advTotalFc = Number(advRes.rows[0].total_amount_fc) || 0;
            if (advTotalFc === 0) continue;
            const ratio = appliedFc / advTotalFc;
            const pendLc = round2(Number(advRes.rows[0].pend_lc) * ratio);
            const pendFc = round2(Number(advRes.rows[0].pend_fc) * ratio);
            refundVatFc += (Number(advRes.rows[0].vat_amount_fc) - Number(advRes.rows[0].pend_fc)) * ratio;
            refundVatLc += (Number(advRes.rows[0].vat_amount_lc) - Number(advRes.rows[0].pend_lc)) * ratio;
            const depAcc = Number(advRes.rows[0].advance_account_id) || advanceAccountId;
            if (depAcc) refundAdvAcc.set(depAcc, (refundAdvAcc.get(depAcc) || 0) + appliedFc);
            if (pendLc) {
                const acc = depositPendingAccount((await depositParts(client, a)).dep);
                const cur = refundPend.get(acc) || { lc: 0, fc: 0 };
                refundPend.set(acc, { lc: cur.lc + pendLc, fc: cur.fc + pendFc });
            }
        }
        const refundPendLc = [...refundPend.values()].reduce((s, v) => s + v.lc, 0);
        const refundPendFc = [...refundPend.values()].reduce((s, v) => s + v.fc, 0);

        const advanceNetLc = round2(totalAmount - refundVatLc - refundPendLc);
        const advanceNetFc = round2((Number(header.total_amount_fc) || 0) - refundVatFc - refundPendFc);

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
            glDetails.push({ account_id: acc, description: `ตัดมัดจำจ่าย ${docNo}`,
                credit_lc: lc, debit_lc: 0, credit_fc: fc, debit_fc: 0 });
        });
        if (refundVatLc > 0.005 && vatAccountId) {
            glDetails.push({
                account_id: vatAccountId,
                description: `กลับรายการภาษีซื้อ (คืนมัดจำ) ${docNo}`,
                debit_lc: 0,
                credit_lc: refundVatLc,
                debit_fc: 0,
                credit_fc: refundVatFc,
            });
        }
        for (const [acc, v] of refundPend) {
            glDetails.push({ account_id: acc, description: `ล้าง VAT รอตัด (คืนมัดจำ) ${docNo}`,
                debit_lc: 0, credit_lc: round2(v.lc), debit_fc: 0, credit_fc: round2(v.fc) });
        }

    } else if (isPayment) {
        // ===== ชำระเงิน (80) =====
        // DR: AP (at invoice rate) / CR: Bank (net of WHT) + CR: WHT Payable
        const allApplies    = header._applies || [];
        const invoiceApplies = allApplies.filter(a => (a.apply_type || 'invoice') === 'invoice');
        const advanceDeductions = allApplies.filter(a => a.apply_type === 'advance');
        // หักใบลดหนี้ ('30' ของผู้ขายรายเดียวกัน) — ล้างยอดใบลดหนี้ที่อัตราของใบลดหนี้ เหมือนใบตั้งหนี้ติดลบ (มิเรอร์ AR receipt 'cn')
        const cnDeductions = allApplies.filter(a => a.apply_type === 'cn');
        if (cnDeductions.length && !invoiceApplies.some(a => a.applied_to_id)) throw new Error('หักใบลดหนี้ได้เมื่อใบจ่ายชำระมีใบตั้งหนี้ที่จ่ายด้วย');
        const totalInvoiceApplied  = invoiceApplies.reduce((s, a) => s + (Number(a.applied_amount_lc) || 0), 0);
        const totalCnApplied       = cnDeductions.reduce((s, a) => s + (Number(a.applied_amount_lc) || 0), 0);
        const totalAdvanceDeducted = advanceDeductions.reduce((s, a) => s + (Number(a.applied_amount_lc) || 0), 0);
        const totalAdvanceDeductedFc = advanceDeductions.reduce((s, a) => s + (Number(a.applied_amount_fc) || 0), 0);
        const totalInvoiceAppliedFc = invoiceApplies.reduce((s, a) => s + (Number(a.applied_amount_fc) || 0), 0);

        // Compute AP debit = sum(FC × invoice_rate) to correctly clear AP balances
        const invoiceRateMap = {};
        for (const a of [...invoiceApplies, ...cnDeductions]) {
            if (a.applied_to_id && !invoiceRateMap[a.applied_to_id]) {
                const rr = await client.query(
                    'SELECT exchange_rate FROM ap_transaction WHERE id=$1', [a.applied_to_id]);
                invoiceRateMap[a.applied_to_id] = Number(rr.rows[0]?.exchange_rate || 1);
            }
        }
        const totalInvoiceAtInvRate = invoiceApplies.reduce((s, a) =>
            s + (Number(a.applied_amount_fc) || 0) * (invoiceRateMap[a.applied_to_id] || 1), 0);
        const totalCnAtCnRate = cnDeductions.reduce((s, a) =>
            s + (Number(a.applied_amount_fc) || 0) * (invoiceRateMap[a.applied_to_id] || 1), 0);

        // WHT
        const whtRows = header._whts || [];
        const totalWhtLc = whtRows.reduce((s, w) => s + (Number(w.wht_amount_lc) || 0), 0);

        // Cash paid = total_amount_lc from header (net after WHT & advance deduction)
        const cashPaid = Number(header.total_amount_lc) || 0;

        // DR: AP account (amount at invoice exchange rate)
        const apDebitLc = totalInvoiceAtInvRate > 0 ? totalInvoiceAtInvRate : (cashPaid + totalWhtLc);
        // ไม่ได้อ้างอิงใบกำกับ → FC ต้องใช้ fallback คู่กับ LC (ยอดจ่าย + WHT) ไม่งั้นเดบิต FC เป็น 0 แต่บรรทัดธนาคารมีเครดิต FC
        const apDebitFc = totalInvoiceAtInvRate > 0
            ? totalInvoiceAppliedFc
            : (Number(header.total_amount_fc) || 0) + totalWhtLc / exchangeRate;
        // ล้างเข้าบัญชีเจ้าหนี้ที่ใบตั้งหนี้แต่ละใบลงไว้ (ไม่มีใบอ้างอิงใช้บัญชีของใบจ่ายชำระ)
        if (apDebitLc > 0) {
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
                        const acc = (a.applied_to_id && await postedApAccountId(client, a.applied_to_id)) || apAccountId;
                        if (!acc) throw new Error('ไม่พบบัญชีเจ้าหนี้ของใบตั้งหนี้ที่จ่ายชำระ กรุณาตั้งค่าที่เจ้าหนี้ กลุ่มเจ้าหนี้ หรือการตั้งค่ารหัสบัญชีของประเภทเอกสาร');
                        addTo(acc, sign * fc * (invoiceRateMap[a.applied_to_id] || 1), sign * fc);
                    }
                }
            } else {
                addTo(apAccountId, apDebitLc, apDebitFc);
            }
            // ใบลดหนี้มากกว่าใบตั้งหนี้ในบัญชีเจ้าหนี้เดียวกัน → เครดิตบัญชีนั้น
            for (const [acc, amt] of byAccount) {
                if (Math.abs(amt.lc) < 0.005 && Math.abs(amt.fc) < 0.005) continue;
                glDetails.push({
                    account_id: acc,
                    description: amt.lc < 0 ? `หักใบลดหนี้ ${docNo}` : `ชำระเจ้าหนี้ ${docNo}`,
                    debit_lc: amt.lc > 0 ? amt.lc : 0,
                    credit_lc: amt.lc < 0 ? -amt.lc : 0,
                    debit_fc: amt.fc > 0 ? amt.fc : 0,
                    credit_fc: amt.fc < 0 ? -amt.fc : 0,
                });
            }
        }

        // CR: Cash/Bank (payment methods)
        const payments80 = header._payments || [];
        if (payments80.length > 0 && cashPaid > 0) {
            for (const p of payments80) {
                const pAmount = Number(p.amount_lc) || 0;
                if (pAmount === 0) continue;
                const pGlAccountId = await resolvePaymentGlAccount(client, p, setup, cashAccountId);
                if (pGlAccountId) {
                    glDetails.push({
                        account_id: pGlAccountId,
                        description: `จ่ายชำระ ${p.payment_method_code || ''} ${docNo}`,
                        debit_lc: 0,
                        credit_lc: pAmount,
                        debit_fc: 0,
                        credit_fc: Number(p.amount_fc) || pAmount,
                    });
                }
            }
        } else if (cashAccountId && cashPaid > 0) {
            glDetails.push({
                account_id: cashAccountId,
                description: `จ่ายชำระ ${docNo}`,
                debit_lc: 0,
                credit_lc: cashPaid,
                debit_fc: 0,
                credit_fc: Number(header.total_amount_fc) || 0,
            });
        }

        // CR: WHT Payable
        if (totalWhtLc > 0 && whtPayableAccountId) {
            glDetails.push({
                account_id: whtPayableAccountId,
                description: `ภาษีหัก ณ ที่จ่าย ${docNo}`,
                debit_lc: 0,
                credit_lc: totalWhtLc,
                debit_fc: 0,
                credit_fc: totalWhtLc / exchangeRate,
            });
        }

        // CR: เงินมัดจำจ่าย (ตัดมัดจำ) — ส่วนก่อน VAT เข้าบัญชีเงินมัดจำจ่าย ส่วน VAT ของมัดจำ Cr ภาษีซื้อ (ใบตั้งหนี้ลงภาษีซื้อ
        // เต็มจำนวนแล้ว VAT ของมัดจำจึงต้องกลับรายการ ไม่งั้นภาษีซื้อส่วนมัดจำถูกนับ 2 ครั้ง) — รวมยอดเท่าเดิม
        if (totalAdvanceDeducted > 0) {
            header._depositParts = [];
            let vatLcSum = 0, vatFcSum = 0;
            const advByAcc = new Map(); // บัญชีเงินมัดจำจ่ายที่ใบมัดจำแต่ละใบลงไว้ → { lc, fc } (ล้างบัญชีเดียวกับใบมัดจำ)
            const pendByAcc = new Map(); // VAT รอตัดของมัดจำ → ล้างบัญชีภาษีซื้อรอตัดของใบมัดจำ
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
                // ส่วนก่อน VAT ล้างบัญชีเงินมัดจำจ่ายของใบมัดจำ (ตั้งค่าบัญชีของประเภทเอกสารมัดจำ) — ไม่ได้ตั้งจึงใช้ของประเภทเอกสารนี้
                const depAcc = Number(part.dep.advance_account_id) || advanceAccountId;
                if (!depAcc) throw new Error(`ยังไม่ได้ตั้งค่าบัญชีเงินมัดจำจ่าย (ประเภทเอกสารของใบมัดจำ ${part.dep.doc_no} หรือประเภทเอกสารนี้)`);
                const sepVat = !!(vatLc && vatAccountId);
                const curA = advByAcc.get(depAcc) || { lc: 0, fc: 0 };
                advByAcc.set(depAcc, {
                    lc: curA.lc + appliedLc - (sepVat ? vatLc : 0) - pendLc,
                    fc: curA.fc + (Number(a.applied_amount_fc) || 0) - (sepVat ? part.vatFc : 0) - (pendLc ? part.pendFc : 0),
                });
            }
            for (const [acc, v] of advByAcc) {
                glDetails.push({ account_id: acc, description: `ตัดมัดจำ ${docNo}`,
                    credit_lc: round2(v.lc), debit_lc: 0, credit_fc: round2(v.fc), debit_fc: 0 });
            }
            for (const [acc, v] of pendByAcc) {
                glDetails.push({ account_id: acc, description: `ล้าง VAT รอตัดของมัดจำที่ตัด ${docNo}`,
                    debit_lc: 0, credit_lc: round2(v.lc), debit_fc: 0, credit_fc: round2(v.fc) });
            }
            if (vatLcSum) {
                glDetails.push({
                    account_id: vatAccountId,
                    description: `ภาษีซื้อของมัดจำที่ตัด ${docNo}`,
                    debit_lc: 0, credit_lc: round2(vatLcSum), debit_fc: 0, credit_fc: round2(vatFcSum),
                });
            }
        }

        // FX Gain/Loss — ใบลดหนี้คิดเหมือนใบตั้งหนี้ติดลบ
        const fxNet = (totalInvoiceApplied - totalInvoiceAtInvRate) - (totalCnApplied - totalCnAtCnRate);
        if (Math.abs(fxNet) >= 0.005) {
            if (fxNet > 0 && fxGainAccountId) {
                // payment rate < invoice rate → gain for us (we pay less in LC)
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
    }

    // จ่ายชำระ: รับรู้ VAT รอตัดบัญชีของใบแจ้งหนี้ตามสัดส่วนที่จ่าย — Dr ภาษีซื้อ / Cr ภาษีซื้อรอตัด (มิเรอร์ AR receipt)
    if (isPayment) {
        const deferred = await computePaymentDeferredVat(client, await paymentInvoiceRatios(client, header._applies));
        if (Math.abs(deferred.vatLc) >= 0.005) {
            if (!vatAccountId || !vatPendingAccountId) {
                throw new Error('มี VAT รอตัดบัญชีที่ต้องรับรู้ — กรุณาตั้งค่าบัญชีภาษีซื้อและบัญชีภาษีซื้อรอตัดบัญชีในการตั้งค่าบัญชี AP ของเอกสารจ่ายชำระ');
            }
            // ติดลบ = VAT รอตัดของใบลดหนี้ที่หักมากกว่าของใบตั้งหนี้ → กลับด้าน
            const pos = deferred.vatLc > 0;
            const lc = Math.abs(deferred.vatLc), fc = Math.abs(deferred.vatFc);
            glDetails.push({
                account_id: vatAccountId, description: `รับรู้ VAT รอตัดบัญชี ${docNo}`,
                debit_lc: pos ? lc : 0, credit_lc: pos ? 0 : lc, debit_fc: pos ? fc : 0, credit_fc: pos ? 0 : fc,
            });
            glDetails.push({
                account_id: vatPendingAccountId, description: `VAT รอตัดบัญชี ${docNo}`,
                debit_lc: pos ? 0 : lc, credit_lc: pos ? lc : 0, debit_fc: pos ? 0 : fc, credit_fc: pos ? fc : 0,
            });
        }
    }

    // Update GL header totals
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

// --- Helper: ปรับยอดจ่าย/คงค้างของใบตั้งหนี้ตาม apply ของเอกสารนี้ (sign +1 = เพิ่ม, -1 = คืน) ---
// ปรับแบบเพิ่ม/ลดเฉพาะส่วนของเอกสารนี้ ไม่คำนวณใหม่ทั้งใบ เพราะการจ่ายแบบกลุ่ม (apBulkPayment) เพิ่ม paid_amount_lc
// โดยไม่มีแถว apply ถ้าคำนวณใหม่จาก apply ยอดส่วนนั้นจะหาย
// ใบมัดจำ (60) ลดยอดคงเหลือตามที่ถูกหัก (ตอนตั้งหนี้ / ตอนจ่ายชำระ) หรือรับคืน (65) ด้วย — เดิมนับเฉพาะ 'invoice'
// ทำให้ใบมัดจำที่หักแล้วยังค้างให้เลือกหักซ้ำได้
// ใบตั้งหนี้ที่หักมัดจำเอง (แถว apply ของตัวเอง 'inv_advance') ยอดคงค้าง = ยอดรวม − จ่ายแล้ว − มัดจำที่หัก
// (ไม่นับเป็นยอดจ่าย เพื่อให้ถอยเป็นร่างได้ตามปกติ)
const SELF_ADVANCE_SQL = (alias) => `COALESCE((SELECT SUM(sa.applied_amount_fc) * ${alias}.exchange_rate
      FROM ap_transaction_apply sa WHERE sa.transaction_id = ${alias}.id AND sa.apply_type = 'inv_advance'), 0)`;
const adjustInvoiceBalances = async (client, transactionId, sign) => {
    await client.query(`
        UPDATE ap_transaction t SET
            paid_amount_lc    = GREATEST(0, COALESCE(t.paid_amount_lc, 0) + $2 * x.amt),
            balance_amount_lc = t.total_amount_lc - GREATEST(0, COALESCE(t.paid_amount_lc, 0) + $2 * x.amt) - ${SELF_ADVANCE_SQL('t')},
            updated_at = NOW()
          FROM (SELECT a.applied_to_id, SUM(a.applied_amount_fc * inv.exchange_rate) AS amt
                  FROM ap_transaction_apply a
                  JOIN ap_transaction inv ON inv.id = a.applied_to_id
                 WHERE a.transaction_id = $1 AND a.apply_type IN ('invoice', 'advance', 'advance_refund', 'inv_advance', 'cn')
                 GROUP BY a.applied_to_id) x
         WHERE t.id = x.applied_to_id`, [transactionId, sign]);
    await client.query(`
        UPDATE ap_transaction t SET balance_amount_lc = t.total_amount_lc - COALESCE(t.paid_amount_lc, 0) - ${SELF_ADVANCE_SQL('t')}
         WHERE t.id = $1 AND EXISTS (SELECT 1 FROM ap_transaction_apply sa WHERE sa.transaction_id = t.id AND sa.apply_type = 'inv_advance')`,
        [transactionId]);
};

// --- ใบลดหนี้ที่หักในใบจ่ายชำระ (apply_type 'cn'): ต้องเป็นใบลดหนี้ ('30') ที่ Post แล้วของผู้ขายรายเดียวกัน
// และยอดคงเหลือไม่ติดลบหลังหัก — เรียกหลัง adjustInvoiceBalances(+1) ทั้งตอนสร้างและแก้ไข
const assertCnApplies = async (client, transactionId) => {
    const rows = (await client.query(`
        SELECT c.doc_no, c.status, c.vendor_id, p.vendor_id AS pay_vendor_id, cd.sys_doc_type, pd.sys_doc_type AS pay_type,
               c.balance_amount_lc::float AS bal
          FROM ap_transaction_apply a
          JOIN ap_transaction c ON c.id = a.applied_to_id JOIN sa_module_document cd ON cd.id = c.doc_id
          JOIN ap_transaction p ON p.id = a.transaction_id JOIN sa_module_document pd ON pd.id = p.doc_id
         WHERE a.transaction_id = $1 AND a.apply_type = 'cn'`, [transactionId])).rows;
    for (const r of rows) {
        if (r.pay_type !== '80') throw new Error('หักใบลดหนี้ได้เฉพาะในใบจ่ายชำระ');
        if (r.sys_doc_type !== '30' || r.status !== 'Posted') throw new Error(`${r.doc_no} ไม่ใช่ใบลดหนี้ที่ Post แล้ว`);
        if (Number(r.vendor_id) !== Number(r.pay_vendor_id)) throw new Error(`ใบลดหนี้ ${r.doc_no} ไม่ใช่ของผู้ขายรายนี้`);
        if (r.bal < -0.005) throw new Error(`ใบลดหนี้ ${r.doc_no} ยอดคงเหลือไม่พอหัก`);
    }
};

// --- ถอยเป็นร่าง: ตรวจว่าถอยได้หรือไม่ ---
// Posted → Draft: งวดยังเปิด และไม่มีเอกสารอื่นอ้างอิง (ลบรายการบัญชีออก เก็บเลขที่ไว้ใช้ซ้ำ)
// Submitted/Approved → Draft: ดึงกลับมาแก้ไข (ต้องขออนุมัติใหม่)
// คืน null = ถอยได้ หรือ { code, ref } = ถอยไม่ได้ (หน้าจอใช้ code แสดงเหตุผล 2 ภาษา, ref = เลขที่เอกสารที่อ้างอิง)
// หมายเหตุ: คำนำหน้าคำอธิบาย 'ตั้งหนี้สินค้าฝากขาย' = ใบตั้งหนี้จากการตั้งหนี้สินค้าฝากขาย (imConsignmentSettlementController)
const AP_REVERSE_INFO_SQL = `
    SELECT t.id, t.doc_no, t.status, t.gl_entry_id, t.paid_amount_lc, t.total_amount_lc, d.sys_doc_type,
           p.ap_status, gp.gl_status AS gl_period_status,
           EXISTS (SELECT 1 FROM im_transaction i WHERE i.linked_ap_transaction_id = t.id
                      OR (to_jsonb(i)->>'linked_ap_payment_id')::int = t.id) AS from_im, -- ใบจ่ายของซื้อเงินสด '14'
           COALESCE(t.description, '') LIKE 'ตั้งหนี้สินค้าฝากขาย%' AS from_consignment,
           (SELECT string_agg(DISTINCT p2.doc_no, ', ')
              FROM ap_transaction_apply a JOIN ap_transaction p2 ON p2.id = a.transaction_id
             WHERE a.applied_to_id = t.id AND a.transaction_id <> t.id
               AND p2.status NOT IN ('Void', 'Deleted')) AS applied_by,
           (SELECT string_agg(p3.doc_no, ', ')
              FROM ap_transaction p3 JOIN sa_module_document d3 ON d3.id = p3.doc_id
             WHERE d.sys_doc_type = '70' AND d3.sys_doc_type = '80' AND p3.ref_no = t.doc_no
               AND p3.status NOT IN ('Void', 'Deleted')) AS ra_paid_by,
           (SELECT string_agg(DISTINCT r.run_number, ', ')
              FROM ap_payment_run_detail rd JOIN ap_payment_run r ON r.id = rd.run_id
             WHERE rd.ap_transaction_id = t.id AND r.status IN ('Draft', 'Submitted', 'Approved')) AS in_payment_run,
           (SELECT string_agg(DISTINCT to_char(fr.reval_date, 'DD/MM/YYYY'), ', ')
              FROM ap_fx_revaluation_detail fd JOIN ap_fx_revaluation fr ON fr.id = fd.revaluation_id
             WHERE fd.invoice_id = t.id AND fr.status NOT IN ('Void', 'Deleted')) AS in_fx_reval,
           ${bankItemsClearedSql('AP', 't')} AS cm_cleared,
           ${PC.apActiveFileSql('t')} AS in_bank_file
      FROM ap_transaction t
      JOIN sa_module_document d ON d.id = t.doc_id
      LEFT JOIN gl_posting_period p  ON p.id = t.period_id
      LEFT JOIN gl_entry_header   g  ON g.id = t.gl_entry_id
      LEFT JOIN gl_posting_period gp ON gp.id = g.period_id
     WHERE t.id = $1`;
// คอลัมน์ของรายการธนาคาร (cm_receipt/cm_payment) ที่ subquery cm_cleared ใช้ — เพิ่มก่อนอ่านเสมอ
const queryAPReverseInfo = async (db, id) => { await ensureBankItemColumns(db); await PC.ensureFileLock(db); return db.query(AP_REVERSE_INFO_SQL, [id]); };

const getApReverseBlock = (r) => {
    if (['Submitted', 'Approved'].includes(r.status)) return null;
    if (r.status !== 'Posted') return { code: 'NOT_REVERSIBLE' };
    if (r.from_im) return { code: 'IM_SOURCE' };
    if (r.from_consignment) return { code: 'CONSIGNMENT' };
    if (!r.gl_entry_id && r.sys_doc_type !== '70') return { code: 'IMPORTED' };
    if (r.ap_status !== 'OPEN' || (r.gl_period_status && r.gl_period_status !== 'OPEN')) return { code: 'PERIOD_CLOSED' };
    if (r.applied_by) return { code: 'APPLIED', ref: r.applied_by };
    if (Number(r.paid_amount_lc) > 0.005) return { code: 'PAID' };
    if (r.ra_paid_by) return { code: 'RA_PAID', ref: r.ra_paid_by };
    if (r.in_payment_run) return { code: 'PAYMENT_RUN', ref: r.in_payment_run };
    if (r.in_fx_reval) return { code: 'FX_REVAL', ref: r.in_fx_reval };
    if (r.cm_cleared) return { code: 'CM_CLEARED', ref: r.cm_cleared };
    if (r.in_bank_file) return { code: 'BANK_FILE', ref: r.in_bank_file };
    return null;
};

const AP_REVERSE_BLOCK_MESSAGES = {
    NOT_REVERSIBLE: 'ถอยได้เฉพาะเอกสารที่โพสต์แล้ว หรือรออนุมัติ/อนุมัติแล้ว',
    IM_SOURCE:      'เอกสารนี้สร้างจากโมดูลสินค้าคงคลัง กรุณาถอยจากเอกสาร IM ต้นทาง',
    CONSIGNMENT:    'เอกสารนี้สร้างจากการตั้งหนี้สินค้าฝากขาย กรุณาทำจากหน้าจอตั้งหนี้สินค้าฝากขาย',
    IMPORTED:       'เอกสารยอดยกมาที่นำเข้า ไม่มีรายการบัญชี ถอยเป็นร่างไม่ได้',
    PERIOD_CLOSED:  'งวดบัญชีของเอกสารนี้ปิดแล้ว ถอยเป็นร่างไม่ได้',
    APPLIED:        'มีเอกสารอ้างอิงเอกสารนี้อยู่',
    PAID:           'เอกสารนี้มีการจ่ายชำระแล้ว (จ่ายแบบกลุ่ม)',
    RA_PAID:        'ใบแจ้งชำระนี้ถูกนำไปจ่ายชำระแล้ว',
    PAYMENT_RUN:    'เอกสารนี้อยู่ในชุดจ่ายเงินที่ยังไม่เสร็จ',
    FX_REVAL:       'เอกสารนี้อยู่ในการปรับมูลค่าอัตราแลกเปลี่ยน',
    CM_CLEARED:     'รายการรับ/จ่ายเงินผ่านธนาคารของเอกสารนี้เคลียร์/กระทบยอดแล้ว',
    BANK_FILE:      'รายการจ่ายของเอกสารนี้อยู่ในไฟล์โอนธนาคารที่สร้างแล้ว ต้องยกเลิกไฟล์ที่ "ศูนย์ปล่อยจ่าย" ก่อน',
};
// --- ยกเลิก (Void): ใช้เมื่อถอยเป็นร่างไม่ได้ (เช่น งวดเดิมปิดแล้ว) ---
// ยกเลิกได้เฉพาะ Posted ที่ไม่มีเอกสารอื่นอ้างอิง  ไม่ดูงวดของเอกสารเดิม เพราะลงรายการกลับในงวดของวันที่ยกเลิก
const getApVoidBlock = (r) => {
    if (r.status !== 'Posted') return { code: 'NOT_POSTED' };
    if (r.from_im) return { code: 'IM_SOURCE' };
    if (r.from_consignment) return { code: 'CONSIGNMENT' };
    if (r.applied_by) return { code: 'APPLIED', ref: r.applied_by };
    if (Number(r.paid_amount_lc) > 0.005) return { code: 'PAID' };
    if (r.ra_paid_by) return { code: 'RA_PAID', ref: r.ra_paid_by };
    if (r.in_payment_run) return { code: 'PAYMENT_RUN', ref: r.in_payment_run };
    if (r.in_fx_reval) return { code: 'FX_REVAL', ref: r.in_fx_reval };
    if (r.cm_cleared) return { code: 'CM_CLEARED', ref: r.cm_cleared };
    if (r.in_bank_file) return { code: 'BANK_FILE', ref: r.in_bank_file };
    return null;
};
AP_REVERSE_BLOCK_MESSAGES.NOT_POSTED = 'ยกเลิกได้เฉพาะเอกสารที่โพสต์แล้ว (เอกสารร่างให้ลบแทน)';

const apReverseBlockMessage = (b) => AP_REVERSE_BLOCK_MESSAGES[b.code] + (b.ref ? ` (${b.ref})` : '');

// ใช้จาก IM: ใบตั้งหนี้ที่เอกสาร IM / การตั้งหนี้ฝากขายสร้างให้ — สถานะ, เหตุที่ถอย/ยกเลิกไม่ได้
// (ไม่นับ IM_SOURCE / CONSIGNMENT เพราะผู้เรียกคือต้นทางเอง), งวดยังเปิดหรือไม่
// exceptId = ใบจ่ายชำระที่ซื้อเงินสด ('14') สร้างคู่กัน — ไม่นับเป็นเอกสารอ้างอิง/ยอดจ่ายของใบตั้งหนี้ (ถอย/ยกเลิกไปพร้อมกัน)
const getApLinkedState = async (db, id, exceptId = null) => {
    const info = (await queryAPReverseInfo(db, id)).rows[0];
    if (!info) return null;
    if (exceptId) {
        const x = (await db.query(`
            SELECT (SELECT string_agg(DISTINCT p.doc_no, ', ')
                      FROM ap_transaction_apply a JOIN ap_transaction p ON p.id = a.transaction_id
                     WHERE a.applied_to_id = $1 AND a.transaction_id NOT IN ($1, $2) AND p.status NOT IN ('Void', 'Deleted')) AS applied_by,
                   (SELECT COALESCE(SUM(applied_amount_lc), 0) FROM ap_transaction_apply
                     WHERE applied_to_id = $1 AND transaction_id = $2) AS own_paid`, [id, exceptId])).rows[0];
        info.applied_by = x.applied_by;
        info.paid_amount_lc = Number(info.paid_amount_lc) - Number(x.own_paid);
    }
    const b = info.status === 'Posted' ? getApVoidBlock({ ...info, from_im: false, from_consignment: false }) : null;
    return {
        status: info.status, doc_no: info.doc_no, gl_entry_id: info.gl_entry_id,
        block: b ? { ...b, message: apReverseBlockMessage(b) } : null,
        periodOpen: info.ap_status === 'OPEN' && (!info.gl_period_status || info.gl_period_status === 'OPEN'),
    };
};

// ใบตั้งหนี้ฝากขายที่ถอยเป็นร่าง: แก้ไข / ส่งอนุมัติ / โพสต์ / ลบ ได้จากหน้าจอตั้งหนี้ฝากขายเท่านั้น
// (หน้าจอนั้นโพสต์ใหม่จากรายการขายฝากขายเดิม และลบแล้วคืนรายการกลับไปรอตั้งหนี้)
const consignmentLockMessage = async (db, id) => {
    const r = (await db.query(
        `SELECT 1 FROM ap_transaction WHERE id=$1 AND COALESCE(description, '') LIKE 'ตั้งหนี้สินค้าฝากขาย%'`, [id])).rows[0];
    return r ? AP_REVERSE_BLOCK_MESSAGES.CONSIGNMENT : null;
};

// --- Ensure payment table exists ---
const ensurePaymentTable = async (client) => {
    await client.query(`
        CREATE TABLE IF NOT EXISTS ap_transaction_payment (
            id                   SERIAL PRIMARY KEY,
            header_id            INT NOT NULL REFERENCES ap_transaction(id) ON DELETE CASCADE,
            line_no              INT NOT NULL DEFAULT 1,
            payment_method_id    INT REFERENCES cm_payment_method(id),
            payment_method_code  VARCHAR(50),
            payment_method_name  VARCHAR(200),
            payment_method_type  VARCHAR(30) NOT NULL DEFAULT 'CASH',
            cm_bank_account_id   INT REFERENCES cm_bank_account(id),
            gl_account_id        INT REFERENCES gl_account(id),
            amount_lc            NUMERIC(18,4) NOT NULL DEFAULT 0,
            amount_fc            NUMERIC(18,4) NOT NULL DEFAULT 0,
            ref_no               VARCHAR(100),
            payment_date         DATE,
            remark               TEXT,
            drawer_bank_name     VARCHAR(100),
            drawer_bank_branch   VARCHAR(100),
            drawer_account_no    VARCHAR(50),
            created_at           TIMESTAMP NOT NULL DEFAULT NOW(),
            created_by           VARCHAR(100)
        )
    `);
    await client.query(`
        CREATE INDEX IF NOT EXISTS idx_ap_transaction_payment_header ON ap_transaction_payment(header_id)
    `);
};

// --- Helper: รายการเงินออก/เข้าบัญชีธนาคารของ AP 60/65/80 (utils/cmBankItems.js) ---
const postCmPaymentHelper = (client, apTransactionId, glEntryId) => syncPartyBankItems(client, 'AP', apTransactionId, glEntryId);

// --- Fetch helper ---
// unit_code ของบรรทัด (หน่วยในเอกสาร IM) — เพิ่มคอลัมน์ครั้งแรกต่อฐานข้อมูล ก่อน query ดึงบรรทัดที่อ้างถึงคอลัมน์นี้
const apUnitCodeReady = new WeakSet();
const ensureApUnitCode = async (pool) => {
    if (apUnitCodeReady.has(pool)) return;
    await pool.query(`ALTER TABLE ap_transaction_detail ADD COLUMN IF NOT EXISTS unit_code VARCHAR(10)`).catch(() => {});
    apUnitCodeReady.add(pool);
};
const fetchRowById = async (pool, id) => {
    await ensureApUnitCode(pool);
    const [hRes, dRes, aRes, pRes, whtRes, apprRes] = await Promise.all([
        pool.query(`
            SELECT t.*,
                   d.doc_code, d.doc_name_thai, d.sys_doc_type, d.is_auto_numbering,
                   v.vendor_code, v.vendor_name_th, v.tax_id AS vendor_tax_id,
                   b.branch_code, b.branch_name_thai,
                   dim1.value_name_thai AS dim1_name, dim2.value_name_thai AS dim2_name,
                   dim3.value_name_thai AS dim3_name, dim4.value_name_thai AS dim4_name,
                   dim5.value_name_thai AS dim5_name
            FROM ap_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN ap_vendor   v   ON v.id = t.vendor_id
            LEFT JOIN cd_branch   b   ON b.id = t.branch_id
            LEFT JOIN gl_dimension_value dim1 ON dim1.id = t.dim1_id
            LEFT JOIN gl_dimension_value dim2 ON dim2.id = t.dim2_id
            LEFT JOIN gl_dimension_value dim3 ON dim3.id = t.dim3_id
            LEFT JOIN gl_dimension_value dim4 ON dim4.id = t.dim4_id
            LEFT JOIN gl_dimension_value dim5 ON dim5.id = t.dim5_id
            WHERE t.id = $1`, [id]),
        // ชื่อหน่วย (ไทย/อังกฤษ) ของ unit_code — บรรทัดที่สร้างจากเอกสาร IM เก็บรหัสหน่วยในเอกสาร
        pool.query(`SELECT dt.*, u.uom_name_th AS unit_name_th, u.uom_name_en AS unit_name_en
            FROM ap_transaction_detail dt
            LEFT JOIN LATERAL (SELECT x.uom_name_th, x.uom_name_en FROM im_uom x WHERE x.uom_code = dt.unit_code LIMIT 1) u ON TRUE
            WHERE dt.header_id=$1 ORDER BY dt.line_no`, [id]),
        pool.query(`SELECT a.*, t.doc_no AS applied_to_doc_no, t.doc_date AS applied_to_doc_date
                    FROM ap_transaction_apply a
                    LEFT JOIN ap_transaction t ON t.id = a.applied_to_id
                    WHERE a.transaction_id=$1 ORDER BY a.id`, [id]),
        pool.query(`SELECT * FROM ap_transaction_payment WHERE header_id=$1 ORDER BY line_no`
            .replace('ap_transaction_payment', 'ap_transaction_payment'), [id])
            .catch(() => ({ rows: [] })),
        pool.query(`SELECT * FROM ap_transaction_wht WHERE header_id=$1 ORDER BY id`, [id])
            .catch(() => ({ rows: [] })),
        DA.loadApprovals(pool, KIND, Number(id)).then((rows) => ({ rows })).catch(() => ({ rows: [] })),
    ]);
    if (hRes.rows.length === 0) return null;
    const infoRes = await queryAPReverseInfo(pool, id);
    const block = infoRes.rows[0] ? getApReverseBlock(infoRes.rows[0]) : null;
    const vBlock = infoRes.rows[0] ? getApVoidBlock(infoRes.rows[0]) : null;
    return {
        // ยังไม่โพสต์: แสดงบัญชีปัจจุบันของวิธีจ่ายชำระ ให้ตรวจตัวอย่างรายการบัญชีก่อนโพสต์
        ...hRes.rows[0], details: dRes.rows, applies: aRes.rows, payments: await overlayPaymentAccounts(pool, pRes.rows, hRes.rows[0].status), whts: whtRes.rows,
        approvals: apprRes.rows,
        reverse_block: block ? block.code : null,
        reverse_block_ref: block ? (block.ref || null) : null,
        void_block: vBlock ? vBlock.code : null,
        void_block_ref: vBlock ? (vBlock.ref || null) : null,
        reverse_history: await getReverseHistory(pool, 'ap_transaction', id),
        cash_purchase: await loadCashPurchasePayment(pool, id),
    };
};

// ใบตั้งหนี้ที่ซื้อเงินสด IM ('14') สร้าง → ใบจ่ายชำระที่สร้างคู่กัน + วิธีจ่าย/ภาษีหัก ณ ที่จ่าย (การ์ดจ่ายชำระแบบอ่านอย่างเดียว)
const loadCashPurchasePayment = async (db, invoiceId) => {
    const ok = (await db.query(`SELECT to_regclass('im_transaction') IS NOT NULL AS ok`)).rows[0].ok;
    if (!ok) return null;
    const src = (await db.query(`
        SELECT i.id AS im_id, i.doc_no AS im_doc_no,
               (to_jsonb(i)->>'linked_ap_payment_id')::int AS payment_id,
               to_jsonb(i)->>'tax_invoice_kind' AS tax_invoice_kind
          FROM im_transaction i
          JOIN sa_module_document d ON d.id = i.doc_id
         WHERE i.linked_ap_transaction_id = $1 AND d.sys_doc_type = '14'
         ORDER BY i.id DESC LIMIT 1`, [invoiceId])).rows[0];
    if (!src) return null;
    let payment = null, payments = [], whts = [];
    if (src.payment_id) {
        payment = (await db.query(`SELECT id, doc_no, doc_date, status, total_amount_fc, total_amount_lc, currency_code
                                     FROM ap_transaction WHERE id = $1`, [src.payment_id])).rows[0] || null;
        await ensurePaymentTable(db);
        payments = (await db.query(`
            SELECT p.*, ba.account_code AS bank_account_code, ba.account_name_th AS bank_account_name_th,
                   b.bank_name_thai AS bank_name_th
              FROM ap_transaction_payment p
              LEFT JOIN cm_bank_account ba ON ba.id = p.cm_bank_account_id
              LEFT JOIN cd_bank b ON b.id = ba.bank_id
             WHERE p.header_id = $1 ORDER BY p.line_no, p.id`, [src.payment_id])).rows;
        whts = (await db.query(`SELECT * FROM ap_transaction_wht WHERE header_id = $1 ORDER BY id`, [src.payment_id])
            .catch(() => ({ rows: [] }))).rows;
    }
    return { ...src, payment, payments, whts };
};

// --- GET list ---
const fetchRows = async (req, res) => {
    const { vendor_id, doc_code, doc_type, status, date_from, date_to, search, include_deleted } = req.query;
    const { branch_id, dim1_id, dim2_id, dim3_id, dim4_id, dim5_id } = req.query;
    try {
        let query = `
            SELECT t.id, t.doc_no, t.doc_date, t.due_date, t.status,
                   t.vendor_id, v.vendor_code, v.vendor_name_th, v.vendor_name_en,
                   t.currency_code, t.exchange_rate,
                   t.total_amount_lc, t.paid_amount_lc, t.balance_amount_lc,
                   t.ref_no, t.description,
                   d.doc_code, d.doc_name_thai, d.doc_name_eng, d.sys_doc_type,
                   b.branch_code, b.branch_name_thai, b.branch_name_eng
            FROM ap_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN ap_vendor   v   ON v.id = t.vendor_id
            LEFT JOIN cd_branch   b   ON b.id = t.branch_id
            WHERE 1=1`;
        const params = [];
        let pi = 1;
        if (vendor_id)  { params.push(vendor_id);  query += ` AND t.vendor_id = $${pi++}`; }
        if (doc_code)   { params.push(doc_code);   query += ` AND d.doc_code = $${pi++}`; }
        // หน้ารายการส่ง doc_type (sys_doc_type) / สาขา / มิติ — เดิมไม่ได้กรอง (เงื่อนไขเหล่านี้บนหน้าจอไม่มีผล)
        if (doc_type)   { params.push(doc_type);   query += ` AND d.sys_doc_type = $${pi++}`; }
        if (branch_id)  { params.push(branch_id);  query += ` AND t.branch_id = $${pi++}`; }
        for (const [k, v] of Object.entries({ dim1_id, dim2_id, dim3_id, dim4_id, dim5_id })) {
            if (v) { params.push(v); query += ` AND t.${k} = $${pi++}`; }
        }
        // include_deleted=1: ทุกสถานะรวมที่ลบแล้ว (หน้ารายการกรองสถานะเอง เลือกได้หลายสถานะ)
        if (status)     { params.push(status);     query += ` AND t.status = $${pi++}`; }
        else if (!['1', 'true'].includes(String(include_deleted || ''))) { query += ` AND t.status <> 'Deleted'`; }
        if (date_from)  { params.push(date_from);  query += ` AND t.doc_date >= $${pi++}`; }
        if (date_to)    { params.push(date_to);    query += ` AND t.doc_date <= $${pi++}`; }
        if (search) {
            params.push(`%${search.toUpperCase()}%`);
            query += ` AND (UPPER(t.doc_no) LIKE $${pi} OR UPPER(COALESCE(t.ref_no,'')) LIKE $${pi}
                           OR UPPER(v.vendor_code) LIKE $${pi} OR UPPER(v.vendor_name_th) LIKE $${pi})`;
            pi++;
        }
        query += ` ORDER BY t.doc_date DESC, t.id DESC`;
        const result = await req.dbPool.query(query, params);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching ap_transaction list:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// GET /ap_transaction/my_pending — เอกสารที่รอผู้ใช้คนปัจจุบันอนุมัติ (มิเรอร์ ap_payment_run/pr_transaction
// my_pending ทุกประการ — ใช้ประกอบกระดิ่งแจ้งเตือนรวมทุกโมดูลที่ home screen)
const fetchMyPending = async (req, res) => {
    const userId = Number(req.headers['userid']);
    if (!userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    try {
        await ensureApprovalSchema(req.dbPool);
        const result = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.description, t.total_amount_lc, t.status,
                   t.updated_by AS submitted_by, v.vendor_name_th, d.doc_name_thai, d.doc_name_eng
            FROM ap_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN ap_vendor v ON v.id = t.vendor_id
            WHERE t.status = 'Submitted' AND ${DA.myTurnSql('t', '$1', '$2')}
            ORDER BY t.doc_date DESC, t.id DESC`, [KIND, userId]);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching ap_transaction my_pending:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- GET one ---
const fetchRow = async (req, res) => {
    const { id } = req.params;
    try {
        await ensureApprovalSchema(req.dbPool);
        const data = await fetchRowById(req.dbPool, id);
        if (!data) return res.status(404).json({ message: 'Not found.' });
        res.status(200).json(data);
    } catch (error) {
        console.error('Error fetching ap_transaction:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- GET open PIs (for Payment) ---
const fetchOpenInvoices = async (req, res) => {
    const { vendor_id } = req.query;
    if (!vendor_id) return res.status(400).json({ message: 'vendor_id required' });
    try {
        await ensureTaxInvoiceColumns(req.dbPool);
        await ensureDepositRefColumns(req.dbPool);
        const hasPo = (await req.dbPool.query(`SELECT to_regclass('po_transaction') IS NOT NULL AND to_regclass('im_transaction') IS NOT NULL AS ok`)).rows[0].ok;
        const poSql = hasPo
            ? `COALESCE(NULLIF(t.ref_po_doc_no, ''),
                 (SELECT po.doc_no FROM im_transaction it JOIN po_transaction po ON po.id = (to_jsonb(it)->>'ref_po_id')::int
                   WHERE it.linked_ap_transaction_id = t.id ORDER BY it.id LIMIT 1))`
            : `NULLIF(t.ref_po_doc_no, '')`;
        const result = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.due_date, t.ref_no,
                   t.tax_invoice_no, ${poSql} AS ref_po_doc_no,
                   t.total_amount_lc, t.balance_amount_lc, t.total_amount_fc,
                   t.currency_code, t.exchange_rate,
                   d.doc_code, d.sys_doc_type,
                   COALESCE((SELECT SUM(dd.vat_amount_lc) FROM ap_transaction_detail dd
                             WHERE dd.header_id = t.id AND dd.is_deferred_vat = TRUE AND COALESCE(dd.vat_type, 'NOVAT') <> 'NOVAT'), 0) AS deferred_vat_amount_lc,
                   COALESCE((SELECT SUM(dd.vat_amount_fc) FROM ap_transaction_detail dd
                             WHERE dd.header_id = t.id AND dd.is_deferred_vat = TRUE AND COALESCE(dd.vat_type, 'NOVAT') <> 'NOVAT'), 0) AS deferred_vat_amount_fc,
                   COALESCE((SELECT SUM(sa.applied_amount_fc) FROM ap_transaction_apply sa
                              WHERE sa.transaction_id = t.id AND sa.apply_type = 'inv_advance'), 0) AS inv_advance_amount_fc,
                   ${postedApAccountSql('t')} AS ap_account_id
            FROM ap_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            WHERE t.vendor_id = $1
              AND t.status = 'Posted'
              AND t.balance_amount_lc > 0.005
              AND d.sys_doc_type IN ('10','50')
            ORDER BY t.doc_date, t.id`, [vendor_id]
        );
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching open AP invoices:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- GET open Advances (for deduction in Payment) ---
// transaction_id = เอกสารที่กำลังเปิด: รวมใบมัดจำที่เอกสารนั้นหักไว้แล้ว (ยอดคงเหลือบวกยอดที่ตัวเองหักคืน) ให้แก้ไขต่อได้
const fetchOpenAdvances = async (req, res) => {
    const { vendor_id } = req.query;
    const txnId = Number(req.query.transaction_id) || 0;
    if (!vendor_id) return res.status(400).json({ message: 'vendor_id required' });
    try {
        await ensureDepositRefColumns(req.dbPool);
        const result = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.ref_po_id, t.ref_po_doc_no,
                   t.total_amount_lc, ROUND(t.balance_amount_lc + COALESCE(own.amt, 0), 2) AS balance_amount_lc,
                   t.total_amount_fc, t.vat_amount_fc, t.vat_amount_lc,
                   ${depositDeferredVatSql('t')} AS deferred_vat_amount_lc,
                   ${depositDeferredVatSql('t', 'vat_amount_fc')} AS deferred_vat_amount_fc,
                   t.currency_code, t.exchange_rate,
                   d.doc_code, d.sys_doc_type,
                   -- บัญชีเงินมัดจำจ่ายที่ใบมัดจำลงไว้ (ตั้งค่าของประเภทเอกสารมัดจำ) — ใบที่หัก/รับคืนล้างบัญชีนี้ (ตัวอย่างรายการบัญชี)
                   (SELECT s.advance_account_id FROM ap_gl_account_setup s WHERE s.doc_code = d.doc_code LIMIT 1) AS advance_account_id
            FROM ap_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN LATERAL (SELECT SUM(a.applied_amount_fc) * t.exchange_rate AS amt FROM ap_transaction_apply a
                                JOIN ap_transaction x ON x.id = a.transaction_id
                               WHERE a.applied_to_id = t.id AND a.transaction_id = $2
                                 AND x.status NOT IN ('Void', 'Deleted')) own ON TRUE
            WHERE t.vendor_id = $1
              AND t.status = 'Posted'
              AND t.balance_amount_lc + COALESCE(own.amt, 0) > 0.005
              AND d.sys_doc_type = '60'
            ORDER BY t.doc_date, t.id`, [vendor_id, txnId]
        );
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching open AP advances:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- GET ใบลดหนี้ ('30') ที่ยังหักได้ (สำหรับหักในใบจ่ายชำระ apply_type 'cn') ---
// transaction_id = ใบจ่ายชำระที่กำลังเปิด: บวกยอดที่ใบนั้นหักไว้กลับ ให้แก้ไขต่อได้
// reserved_lc = ยอดที่ใบขออนุมัติจ่ายที่ยังไม่จ่ายกันไว้ (utils/apRunDeduction.js) — แสดงเตือน ไม่บล็อก
const fetchOpenCreditNotes = async (req, res) => {
    const { vendor_id } = req.query;
    const txnId = Number(req.query.transaction_id) || 0;
    if (!vendor_id) return res.status(400).json({ message: 'vendor_id required' });
    try {
        await require('../../utils/apRunDeduction').ensureDeductionTable(req.dbPool);
        const result = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date, t.ref_no, t.tax_invoice_no,
                   t.total_amount_lc, ROUND(t.balance_amount_lc + COALESCE(own.amt, 0), 2) AS balance_amount_lc,
                   t.total_amount_fc, t.currency_code, t.exchange_rate, t.description,
                   d.doc_code, d.sys_doc_type,
                   COALESCE((SELECT SUM(dd.vat_amount_lc) FROM ap_transaction_detail dd
                             WHERE dd.header_id = t.id AND dd.is_deferred_vat = TRUE AND COALESCE(dd.vat_type, 'NOVAT') <> 'NOVAT'), 0) AS deferred_vat_amount_lc,
                   COALESCE((SELECT SUM(dd.vat_amount_fc) FROM ap_transaction_detail dd
                             WHERE dd.header_id = t.id AND dd.is_deferred_vat = TRUE AND COALESCE(dd.vat_type, 'NOVAT') <> 'NOVAT'), 0) AS deferred_vat_amount_fc,
                   COALESCE((SELECT SUM(x.amount_lc) FROM ap_payment_run_deduction x JOIN ap_payment_run r ON r.id = x.run_id
                              WHERE x.kind = 'CN' AND x.advance_id = t.id AND r.status IN ('Draft','Submitted','Approved')), 0) AS reserved_lc,
                   ${postedApAccountSql('t')} AS ap_account_id
            FROM ap_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN LATERAL (SELECT SUM(a.applied_amount_fc) * t.exchange_rate AS amt FROM ap_transaction_apply a
                                JOIN ap_transaction x ON x.id = a.transaction_id
                               WHERE a.applied_to_id = t.id AND a.transaction_id = $2 AND a.apply_type = 'cn'
                                 AND x.status NOT IN ('Void', 'Deleted')) own ON TRUE
            WHERE t.vendor_id = $1
              AND t.status = 'Posted'
              AND t.balance_amount_lc + COALESCE(own.amt, 0) > 0.005
              AND d.sys_doc_type = '30'
            ORDER BY t.doc_date, t.id`, [vendor_id, txnId]
        );
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching open AP credit notes:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- GET open RAs (for Payment reference) ---
const fetchOpenRemittanceAdvices = async (req, res) => {
    const { vendor_id } = req.query;
    if (!vendor_id) return res.status(400).json({ message: 'vendor_id required' });
    try {
        const result = await req.dbPool.query(`
            SELECT t.id, t.doc_no, t.doc_date,
                   t.total_amount_lc, t.balance_amount_lc,
                   t.currency_code, t.exchange_rate,
                   d.doc_code, d.sys_doc_type, t.description
            FROM ap_transaction t
            JOIN sa_module_document d ON d.id = t.doc_id
            WHERE t.vendor_id = $1
              AND t.status IN ('Posted','Draft')
              AND t.balance_amount_lc > 0.005
              AND d.sys_doc_type = '70'
            ORDER BY t.doc_date, t.id`, [vendor_id]
        );
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching open AP remittance advices:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- GET invoices in RA (for auto-fill in Payment) ---
const fetchRaInvoices = async (req, res) => {
    const { ra_id } = req.query;
    if (!ra_id) return res.status(400).json({ message: 'ra_id required' });
    try {
        // RA uses ap_transaction_apply to store PI references
        const result = await req.dbPool.query(`
            SELECT a.applied_to_id AS id,
                   t.doc_no, t.doc_date, t.due_date,
                   t.total_amount_lc, t.balance_amount_lc,
                   a.applied_amount_lc, a.applied_amount_fc,
                   t.currency_code, t.exchange_rate
            FROM ap_transaction_apply a
            JOIN ap_transaction t ON t.id = a.applied_to_id
            WHERE a.transaction_id = $1
            ORDER BY t.doc_date, t.id`, [ra_id]
        );
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching RA invoices:', error);
        res.status(500).json({ message: 'Internal server error' });
    }
};

// --- Fetch Remittance Advice (RA) document by doc_no ---
// ใช้ใน Payment เพื่อ auto-fill apply rows จากใบแจ้งชำระ (RA) — คล้ายกับ AR ที่ Receipt ดึงจากใบวางบิล
// คืน 409 พร้อม payment_doc_no ถ้า RA ถูกจ่ายไปแล้ว
const fetchRemittanceAdviceByDocNo = async (req, res) => {
    const { doc_no, view } = req.query;
    const isView = view === 'true'; // view=true: ข้ามการตรวจสอบสถานะจ่ายแล้ว (ใช้สำหรับเรียกดูเอกสาร)
    if (!doc_no) return res.status(400).json({ error: 'doc_no required' });
    try {
        const hRes = await req.dbPool.query(`
            SELECT t.*, d.doc_code, d.doc_name_thai, d.sys_doc_type, d.is_auto_numbering
            FROM ap_transaction t
            JOIN sa_module_document d ON t.doc_id = d.id
            WHERE t.doc_no = $1 AND d.sys_doc_type = '70' AND t.status = 'Posted'
            LIMIT 1
        `, [doc_no]);
        if (hRes.rows.length === 0) return res.status(404).json(null);

        // ตรวจสอบว่า RA ถูกนำไปจ่ายชำระแล้วหรือยัง (ข้ามเมื่อ view=true)
        if (!isView) {
            const payRes = await req.dbPool.query(`
                SELECT t.doc_no AS payment_doc_no
                FROM ap_transaction t
                JOIN sa_module_document d ON d.id = t.doc_id
                WHERE t.ref_no = $1
                  AND d.sys_doc_type = '80'
                  AND t.status = 'Posted'
                ORDER BY t.doc_date DESC, t.id DESC
                LIMIT 1
            `, [doc_no]);
            if (payRes.rows.length > 0) {
                return res.status(409).json({
                    error: 'RA_ALREADY_PAID',
                    payment_doc_no: payRes.rows[0].payment_doc_no,
                });
            }
        }

        const raId = hRes.rows[0].id;
        const appliesRes = await req.dbPool.query(`
            SELECT a.*, inv.doc_no AS applied_to_doc_no, inv.doc_date AS applied_to_doc_date,
                   inv.total_amount_lc AS applied_to_total,
                   inv.total_amount_fc AS applied_to_total_fc,
                   inv.exchange_rate   AS applied_to_exchange_rate,
                   inv.due_date        AS applied_to_due_date
            FROM ap_transaction_apply a
            JOIN ap_transaction inv ON a.applied_to_id = inv.id
            WHERE a.transaction_id = $1 ORDER BY a.id
        `, [raId]);
        res.json({ ...hRes.rows[0], details: [], applies: appliesRes.rows, payments: [] });
    } catch (err) {
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// --- 1. Create Transaction (Draft/Post) ---
// สร้างเอกสาร AP (ร่าง/โพสต์) ภายใน transaction ของผู้เรียก — ใช้ทั้ง API และซื้อเงินสดของ IM ('14' สร้างใบจ่ายชำระ)
// คืน { id, doc_no } (มิเรอร์ insertArTransaction ของ AR)
const insertApTransaction = async (client, { header, details, applies, payments, whts, action }, { preApproved = false } = {}) => {
    // idempotent schema migrations
    await client.query(`ALTER TABLE ap_transaction_detail ADD COLUMN IF NOT EXISTS item_code VARCHAR(50)`).catch(() => {});
    await client.query(`ALTER TABLE ap_transaction_detail ADD COLUMN IF NOT EXISTS item_name VARCHAR(200)`).catch(() => {});
    await client.query(`ALTER TABLE ap_transaction_detail ADD COLUMN IF NOT EXISTS unit_code VARCHAR(10)`).catch(() => {});
    await client.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS price_includes_vat BOOLEAN NOT NULL DEFAULT false`);
    await ensureTaxInvoiceColumns(client);

    if (action === 'Post') {
        const periodRes = await client.query(
            `SELECT id FROM gl_posting_period
             WHERE $1::date BETWEEN period_start_date AND period_end_date
             AND gl_status = 'OPEN' LIMIT 1`, [header.doc_date]
        );
        if (periodRes.rows.length === 0)
            throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่เอกสาร ${header.doc_date}`);
        const sdt = (await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id=$1`, [header.doc_id])).rows[0]?.sys_doc_type || '';
        // preApproved: เอกสารต้นทางผ่านการอนุมัติจ่ายมาแล้ว (ซื้อเงินสด IM '14' อนุมัติตามวงเงินจ่ายที่เอกสาร IM)
            if (!preApproved && await requiresApproval(client, sdt, { refNo: header.ref_no, vendorId: header.vendor_id, amount: header.total_amount_lc || 0 })) throw new Error(MUST_APPROVE_MSG);
            await assertApPayable(client, sdt, header.vendor_id, applies, payments);
    }

    const periodRes = await client.query(
        `SELECT id FROM gl_posting_period
         WHERE $1::date BETWEEN period_start_date AND period_end_date
         AND gl_status = 'OPEN' LIMIT 1`, [header.doc_date]
    );
    if (periodRes.rows.length === 0)
        throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่เอกสาร ${header.doc_date}`);
    const periodId = periodRes.rows[0].id;

    let finalDocNo = header.doc_no;
    if (!finalDocNo || finalDocNo === 'AUTO') {
        finalDocNo = await generateDocNo(client, header.doc_id, header.doc_date, header.branch_id);
        if (!finalDocNo) throw new Error('Auto numbering failed or manual doc_no required');
    }

    const status = action === 'Post' ? 'Posted' : 'Draft';

    const hRes = await client.query(`
        INSERT INTO ap_transaction
        (doc_id, doc_no, doc_date, due_date, period_id,
         vendor_id, vendor_code, vendor_name_th,
         ap_account_id, currency_id, currency_code, exchange_rate,
         subtotal_fc, discount_amount_fc, before_vat_fc, vat_amount_fc, total_amount_fc,
         subtotal_lc, discount_amount_lc, before_vat_lc, vat_amount_lc, total_amount_lc,
         paid_amount_lc, balance_amount_lc,
         ref_no, ref_doc_id, ref_doc_no, description, status,
         dim1_id, dim2_id, dim3_id, dim4_id, dim5_id,
         branch_id, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
                $13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,
                $25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36)
        RETURNING id
    `, [
        header.doc_id, finalDocNo, header.doc_date, header.due_date || null, periodId,
        header.vendor_id, header.vendor_code || null, header.vendor_name_th || null,
        header.ap_account_id || null, header.currency_id || null, header.currency_code || await getBaseCurrencyCode(client),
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
    ]);
    const newHeaderId = hRes.rows[0].id;
    await client.query(`UPDATE ap_transaction SET price_includes_vat=$1, tax_invoice_no=$3, tax_invoice_date=$4 WHERE id=$2`,
        [header.price_includes_vat === true, newHeaderId, ...taxInvoiceOf(header)]);
    await saveCreditTerm(client, newHeaderId, header);
    // ใบมัดจำ/ใบตั้งหนี้อ้างอิงใบสั่งซื้อ (utils/depositRef.js)
    await saveDepositRef(client, 'ap', newHeaderId, header);
    await saveApReturnReason(client, newHeaderId, header); // เหตุผลการส่งคืน/ลดหนี้ ('30'/'55') — utils/poReturnReason.js

    // Insert details — expense_account_id = บัญชีที่ใช้ลงบัญชีของบรรทัด (เลือกได้ ค่าเริ่มต้นจากประเภทเอกสาร) + มิติของบรรทัด
    await ensureDetailDimColumns(client, 'ap_transaction_detail');
    let lineNo = 1;
    for (const d of (details || [])) {
        await client.query(`
            INSERT INTO ap_transaction_detail
            (header_id, line_no, item_code, item_name, description,
             quantity, unit_price_fc, discount_percent, discount_amount_fc,
             subtotal_fc, vat_type, vat_rate, vat_amount_fc, total_amount_fc,
             expense_account_id, subtotal_lc, vat_amount_lc, total_amount_lc, is_deferred_vat,
             dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, unit_code)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
        `, [
            newHeaderId, lineNo++, d.item_code || null, d.item_name || null, d.description || null,
            d.quantity ?? 1, d.unit_price_fc || 0, d.discount_percent || 0, d.discount_amount_fc || 0,
            d.subtotal_fc || 0, d.vat_type || 'NOVAT', d.vat_rate ?? 0,
            d.vat_amount_fc || 0, d.total_amount_fc || 0,
            d.expense_account_id || null,
            d.subtotal_lc || 0, d.vat_amount_lc || 0, d.total_amount_lc || 0,
            d.is_deferred_vat || false,
            ...detailDimParams(d),
                d.unit_code || null
        ]);
    }

    // Insert apply records
    for (const a of (applies || [])) {
        await client.query(`
            INSERT INTO ap_transaction_apply
            (transaction_id, applied_to_id, applied_amount_lc, applied_amount_fc, applied_date, apply_type, created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7)
        `, [newHeaderId, a.applied_to_id, a.applied_amount_lc || 0, a.applied_amount_fc || 0,
            header.doc_date, a.apply_type || 'invoice', header.created_by || null]);
    }

    // Update invoice balances
    await adjustInvoiceBalances(client, newHeaderId, +1);
    await assertCnApplies(client, newHeaderId);
    await assertApplies(client, 'ap', newHeaderId); // จ่ายเกินยอด / หักมัดจำเกิน / เอกสารของผู้ขายรายอื่น (utils/applyGuard.js)

    // Insert payment rows
    await ensurePaymentTable(client);
    let pmLineNo = 1;
    for (const p of (payments || [])) {
        await ensureCheckbookColumns(client);
        await client.query(`
            INSERT INTO ap_transaction_payment
            (header_id, line_no, payment_method_id, payment_method_code, payment_method_name,
             payment_method_type, cm_bank_account_id, gl_account_id,
             amount_lc, amount_fc, ref_no, payment_date, remark,
             drawer_bank_name, drawer_bank_branch, drawer_account_no, created_by, checkbook_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
        `, [
            newHeaderId, pmLineNo++,
            p.payment_method_id || null, p.payment_method_code || null, p.payment_method_name || null,
            p.payment_method_type || 'CASH', p.cm_bank_account_id || null, p.gl_account_id || null,
            p.amount_lc || 0, p.amount_fc || 0,
            p.ref_no || null, p.payment_date || header.doc_date, p.remark || null,
            p.drawer_bank_name || null, p.drawer_bank_branch || null, p.drawer_account_no || null,
            header.created_by || null,
            p.payment_method_type === 'CHECK' ? (p.checkbook_id || null) : null,
        ]);
    }

    // Insert WHT rows
    await client.query(`
        CREATE TABLE IF NOT EXISTS ap_transaction_wht (
            id SERIAL PRIMARY KEY,
            header_id INT NOT NULL REFERENCES ap_transaction(id) ON DELETE CASCADE,
            wht_type VARCHAR(100),
            wht_type_id INT REFERENCES cd_wht_type(id),
            income_type VARCHAR(20),
            wht_rate NUMERIC(5,2) DEFAULT 0,
            base_amount_lc NUMERIC(15,2) DEFAULT 0,
            wht_amount_lc NUMERIC(15,2) DEFAULT 0,
            description TEXT
        )
    `);
    await client.query(`ALTER TABLE ap_transaction_wht ADD COLUMN IF NOT EXISTS wht_type_id INT REFERENCES cd_wht_type(id)`).catch(() => {});
    await client.query(`ALTER TABLE ap_transaction_wht ADD COLUMN IF NOT EXISTS income_type VARCHAR(20)`).catch(() => {});
    for (const w of (whts || [])) {
        await client.query(`
            INSERT INTO ap_transaction_wht (header_id, wht_type, wht_type_id, income_type, wht_rate, base_amount_lc, wht_amount_lc, description)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        `, [newHeaderId, w.wht_type || null, w.wht_type_id || null, w.income_type || null,
            w.wht_rate || 0, w.base_amount_lc || 0, w.wht_amount_lc || 0, w.description || null]);
    }
    // Update header wht_amount_lc
    const totalWhtLc = (whts || []).reduce((s, w) => s + (Number(w.wht_amount_lc) || 0), 0);
    if (totalWhtLc > 0) {
        await client.query(`UPDATE ap_transaction SET wht_amount_lc=$1 WHERE id=$2`, [totalWhtLc, newHeaderId]);
    }

    // Post GL
    let glEntryId = null;
    if (action === 'Post') {
        const sysDocTypeRes = await client.query(
            `SELECT sys_doc_type FROM sa_module_document WHERE id = $1 LIMIT 1`, [header.doc_id]
        );
        const sysDocType1 = sysDocTypeRes.rows[0]?.sys_doc_type || '';
        const isRaPost = sysDocType1 === '70';

        if (!isRaPost) {
            await syncPaymentAccounts(client, 'ap_transaction_payment', newHeaderId); // แถววิธีจ่าย = บัญชีปัจจุบันของวิธีชำระ
            const headerWithDocNo = { ...header, doc_no: finalDocNo, _applies: applies || [], _payments: payments || [], _whts: whts || [] };
            glEntryId = await postGlEntry(client, newHeaderId, headerWithDocNo, details || [], finalDocNo);
            await insertVtRecords(client, newHeaderId, headerWithDocNo, details || [], sysDocType1);
            for (const part of headerWithDocNo._depositParts || []) await insertDepositVtReversal(client, newHeaderId, headerWithDocNo, part);
            if (sysDocType1 === '80') {
                await insertDeferredVtRecordsForPayment(client, newHeaderId, headerWithDocNo,
                    await computePaymentDeferredVat(client, await paymentInvoiceRatios(client, applies)));
            }
            if (glEntryId) {
                await client.query(`UPDATE ap_transaction SET gl_entry_id=$1, gl_doc_no=(SELECT doc_no FROM gl_entry_header WHERE id=$1) WHERE id=$2`, [glEntryId, newHeaderId]);
            }
            if (['65'].includes(sysDocType1)) {
                await client.query(`UPDATE ap_transaction SET balance_amount_lc=0 WHERE id=$1`, [newHeaderId]);
            }
            // เลขเช็คจากสมุดเช็ค (จ่ายมัดจำ/จ่ายชำระ) ก่อนสร้างรายการจ่ายธนาคาร
            if (['60', '80'].includes(sysDocType1)) await assignCheckNumbers(client, 'ap_transaction_payment', newHeaderId, 'ap_transaction_id');
            if (['60', '65', '80'].includes(sysDocType1)) await postCmPaymentHelper(client, newHeaderId, glEntryId);
            if (sysDocType1 === '80') await tagRunBankItems(client, newHeaderId); // ใบจ่ายชำระจากใบขออนุมัติจ่าย (utils/apRunDeduction.js)
        }
    }

    return { id: newHeaderId, doc_no: finalDocNo };
};

const createTransaction = async (req, res) => {
    const { header, details, applies, payments, whts, action } = req.body;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const { id: newHeaderId } = await insertApTransaction(client, { header, details, applies, payments, whts, action });
        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, newHeaderId);
        res.status(201).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error creating ap_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error', code: error.code });
    } finally {
        client.release();
    }
};

// --- 2. Update Transaction (Draft only) ---
const updateTransaction = async (req, res) => {
    const { id } = req.params;
    const { header, details, applies, payments, whts } = req.body;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        // idempotent schema migrations
        await client.query(`ALTER TABLE ap_transaction_detail ADD COLUMN IF NOT EXISTS item_code VARCHAR(50)`).catch(() => {});
        await client.query(`ALTER TABLE ap_transaction_detail ADD COLUMN IF NOT EXISTS item_name VARCHAR(200)`).catch(() => {});
        await client.query(`ALTER TABLE ap_transaction_detail ADD COLUMN IF NOT EXISTS unit_code VARCHAR(10)`).catch(() => {});

        await client.query(`ALTER TABLE ap_transaction ADD COLUMN IF NOT EXISTS price_includes_vat BOOLEAN NOT NULL DEFAULT false`);
        await ensureTaxInvoiceColumns(client);
        const existing = await client.query(`SELECT status FROM ap_transaction WHERE id=$1 FOR UPDATE`, [id]);
        if (existing.rows.length === 0) throw new Error('Not found');
        if (existing.rows[0].status !== 'Draft') throw new Error('แก้ไขได้เฉพาะเอกสาร Draft เท่านั้น');
        const consLock = await consignmentLockMessage(client, id);
        if (consLock) throw new Error(consLock);

        const periodRes = await client.query(
            `SELECT id FROM gl_posting_period
             WHERE $1::date BETWEEN period_start_date AND period_end_date
             AND gl_status = 'OPEN' LIMIT 1`, [header.doc_date]
        );
        if (periodRes.rows.length === 0)
            throw new Error(`ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่เอกสาร ${header.doc_date}`);
        const periodId = periodRes.rows[0].id;

        await client.query(`
            UPDATE ap_transaction SET
                doc_date = $1, due_date = $2, period_id = $3,
                vendor_id = $4, vendor_code = $5, vendor_name_th = $6,
                ap_account_id = $7, currency_id = $8, currency_code = $9, exchange_rate = $10,
                subtotal_fc = $11, discount_amount_fc = $12, before_vat_fc = $13,
                vat_amount_fc = $14, total_amount_fc = $15,
                subtotal_lc = $16, discount_amount_lc = $17, before_vat_lc = $18,
                vat_amount_lc = $19, total_amount_lc = $20,
                balance_amount_lc = $20,
                ref_no = $21, ref_doc_id = $22, ref_doc_no = $23, description = $24,
                dim1_id = $25, dim2_id = $26, dim3_id = $27, dim4_id = $28, dim5_id = $29,
                branch_id = $30, updated_by = $31, updated_at = NOW(), price_includes_vat = $33,
                tax_invoice_no = $34, tax_invoice_date = $35
            WHERE id = $32
        `, [
            header.doc_date, header.due_date || null, periodId,
            header.vendor_id, header.vendor_code || null, header.vendor_name_th || null,
            header.ap_account_id || null, header.currency_id || null, header.currency_code || await getBaseCurrencyCode(client),
            header.exchange_rate || 1,
            header.subtotal_fc || 0, header.discount_amount_fc || 0, header.before_vat_fc || 0,
            header.vat_amount_fc || 0, header.total_amount_fc || 0,
            header.subtotal_lc || 0, header.discount_amount_lc || 0, header.before_vat_lc || 0,
            header.vat_amount_lc || 0, header.total_amount_lc || 0,
            header.ref_no || null, header.ref_doc_id || null, header.ref_doc_no || null,
            header.description || null,
            header.dim1_id || null, header.dim2_id || null, header.dim3_id || null,
            header.dim4_id || null, header.dim5_id || null,
            header.branch_id || null, header.updated_by || null, id,
            header.price_includes_vat === true,
            ...taxInvoiceOf(header),
        ]);
        await saveCreditTerm(client, id, header);
        await saveDepositRef(client, 'ap', id, header);
        await saveApReturnReason(client, id, header);

        // คืนยอดคงค้างของใบตั้งหนี้ตาม apply เดิม (เดิมลบ apply โดยไม่คืนยอด ทำให้ยอดค้างของใบตั้งหนี้ผิด)
        await adjustInvoiceBalances(client, id, -1);
        await client.query(`DELETE FROM ap_transaction_detail WHERE header_id=$1`, [id]);
        await client.query(`DELETE FROM ap_transaction_apply  WHERE transaction_id=$1`, [id]);
        await client.query(`DELETE FROM ap_transaction_wht    WHERE header_id=$1`, [id]);

        await ensureDetailDimColumns(client, 'ap_transaction_detail');
        let lineNo = 1;
        for (const d of (details || [])) {
            await client.query(`
                INSERT INTO ap_transaction_detail
                (header_id, line_no, item_code, item_name, description,
                 quantity, unit_price_fc, discount_percent, discount_amount_fc,
                 subtotal_fc, vat_type, vat_rate, vat_amount_fc, total_amount_fc,
                 expense_account_id, subtotal_lc, vat_amount_lc, total_amount_lc, is_deferred_vat,
                 dim1_id, dim2_id, dim3_id, dim4_id, dim5_id, unit_code)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
            `, [
                id, lineNo++, d.item_code || null, d.item_name || null, d.description || null,
                d.quantity ?? 1, d.unit_price_fc || 0, d.discount_percent || 0, d.discount_amount_fc || 0,
                d.subtotal_fc || 0, d.vat_type || 'NOVAT', d.vat_rate ?? 0,
                d.vat_amount_fc || 0, d.total_amount_fc || 0,
                d.expense_account_id || null,
                d.subtotal_lc || 0, d.vat_amount_lc || 0, d.total_amount_lc || 0,
                d.is_deferred_vat || false,
                ...detailDimParams(d),
                d.unit_code || null
            ]);
        }
        for (const a of (applies || [])) {
            await client.query(`
                INSERT INTO ap_transaction_apply
                (transaction_id, applied_to_id, applied_amount_lc, applied_amount_fc, applied_date, apply_type, created_by)
                VALUES ($1,$2,$3,$4,$5,$6,$7)
            `, [id, a.applied_to_id, a.applied_amount_lc || 0, a.applied_amount_fc || 0,
                header.doc_date, a.apply_type || 'invoice', header.updated_by || null]);
        }
        for (const w of (whts || [])) {
            await client.query(`
                INSERT INTO ap_transaction_wht (header_id, wht_type, wht_type_id, income_type, wht_rate, base_amount_lc, wht_amount_lc, description)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
            `, [id, w.wht_type || null, w.wht_type_id || null, w.income_type || null,
                w.wht_rate || 0, w.base_amount_lc || 0, w.wht_amount_lc || 0, w.description || null]);
        }
        await adjustInvoiceBalances(client, id, +1);
        await assertCnApplies(client, id);
        await assertApplies(client, 'ap', id);
        const totalWhtLc = (whts || []).reduce((s, w) => s + (Number(w.wht_amount_lc) || 0), 0);
        await client.query(`UPDATE ap_transaction SET wht_amount_lc=$1 WHERE id=$2`, [totalWhtLc, id]);

        // Payments: delete/re-insert
        await client.query(`DELETE FROM ap_transaction_payment WHERE header_id=$1`, [id]).catch(() => {});
        await ensurePaymentTable(client);
        let pmLineNo = 1;
        for (const p of (payments || [])) {
            await ensureCheckbookColumns(client);
            await client.query(`
                INSERT INTO ap_transaction_payment
                (header_id, line_no, payment_method_id, payment_method_code, payment_method_name,
                 payment_method_type, cm_bank_account_id, gl_account_id,
                 amount_lc, amount_fc, ref_no, payment_date, remark,
                 drawer_bank_name, drawer_bank_branch, drawer_account_no, created_by, checkbook_id)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
            `, [
                id, pmLineNo++,
                p.payment_method_id || null, p.payment_method_code || null, p.payment_method_name || null,
                p.payment_method_type || 'CASH', p.cm_bank_account_id || null, p.gl_account_id || null,
                p.amount_lc || 0, p.amount_fc || 0,
                p.ref_no || null, p.payment_date || header.doc_date, p.remark || null,
                p.drawer_bank_name || null, p.drawer_bank_branch || null, p.drawer_account_no || null,
                header.updated_by || null,
                p.payment_method_type === 'CHECK' ? (p.checkbook_id || null) : null,
            ]);
        }

        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, id);
        res.status(200).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error updating ap_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error', code: error.code });
    } finally {
        client.release();
    }
};

// --- 2b-2d. ส่งอนุมัติ / อนุมัติ / ปฏิเสธ — คิวผู้อนุมัติของเมนูที่ตารางกลาง doc_approval (utils/docApproval.js) ---
// รองรับเฉพาะ RA(70) หรือ Payment(80) ที่ไม่มีเลขที่อ้างอิง (ไม่ได้มาจาก RA/ap_payment_run ซึ่งผ่านการอนุมัติมาแล้ว)
// คิวผู้อนุมัติแยกตามประเภทเอกสาร (doc_type = doc_code เสมอ) ภายใต้เมนู AP Transaction เดียวกัน
// ไม่มีผู้อนุมัติ = ตาม sa_menu.no_approver_action (ให้ผ่าน -> Approved ทันที / ไม่ให้ผ่าน -> ส่งไม่ได้)
const approvalAction = (label, okMsg, work) => async (req, res) => {
    const { id } = req.params;
    const ctx = {
        userId: Number(req.headers['userid']) || null, userName: req.headers['username'] || null,
        menuId: req.body?.menu_id, remarks: req.body?.remarks,
    };
    if (label !== 'submitting' && !ctx.userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    await ensureApprovalSchema(req.dbPool);
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const tx = (await client.query(`
            SELECT t.*, d.sys_doc_type, d.doc_code AS d_doc_code
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.id = $1 FOR UPDATE OF t`, [id])).rows[0];
        if (!tx) throw DA.httpErr(404, 'Not found');
        const msg = await work(client, tx, ctx);
        await client.query('COMMIT');
        res.status(200).json({ message: msg || okMsg });
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error(`Error ${label} ap_transaction:`, error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error', ...(error.code ? { code: error.code } : {}) });
    } finally {
        client.release();
    }
};

const markApproved = (client, id, userName) => client.query(`
    UPDATE ap_transaction SET status='Approved', updated_at=NOW(), updated_by=$1 WHERE id=$2`, [userName, id]);

// Draft -> Submitted (ไม่มีผู้อนุมัติ + ให้ผ่าน -> Approved ทันที)
const submitTransaction = approvalAction('submitting', 'ส่งอนุมัติสำเร็จ', async (client, tx, { menuId, userName }) => {
    if (!menuId) throw DA.httpErr(400, 'ต้องระบุ menu_id');
    if (tx.status !== 'Draft') throw DA.httpErr(400, 'ส่งอนุมัติได้เฉพาะเอกสาร Draft เท่านั้น');
    const consLock = await consignmentLockMessage(client, tx.id);
    if (consLock) throw Object.assign(DA.httpErr(400, consLock), { code: 'CONSIGNMENT' });
    if (!(await requiresApproval(client, tx.sys_doc_type, { refNo: tx.ref_no, vendorId: tx.vendor_id }))) {
        throw DA.httpErr(400, 'เอกสารประเภทนี้ไม่รองรับการขออนุมัติ');
    }
    // ใบจ่ายชำระ (80) ใช้วงเงินอนุมัติจ่ายของผู้อนุมัติ เทียบกับยอดจ่ายสุทธิสกุลเงินหลัก; RA(70) ไม่มีวงเงิน
    // นโยบายการจ่ายไม่ให้อนุมัติเอง -> ตัดผู้จัดทำออกจากคิว (ยอดไม่เกินเกณฑ์ก็ยังส่งขออนุมัติเองได้)
    // ยอดจ่ายสุทธิ = ผลรวมบรรทัดวิธีชำระ (เงินออกจริง หลังหัก ณ ที่จ่าย/มัดจำ) — ฐานเดียวกับรอบจ่าย (M4 2026-12-28)
    // total_amount_lc ของใบจ่ายจากหน้าจอเป็นยอดก่อนหัก WHT จึงใช้เป็นค่าสำรองเมื่อไม่มีบรรทัดวิธีชำระเท่านั้น
    let paymentAmount = null;
    if (tx.sys_doc_type === '80') {
        const paid = (await client.query(
            `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_lc), 0)::float AS t FROM ap_transaction_payment WHERE header_id = $1`, [tx.id])).rows[0];
        paymentAmount = paid.n > 0 ? paid.t : (Number(tx.total_amount_lc) || 0) - (Number(tx.wht_amount_lc) || 0);
    }
    const q = await DA.buildQueue(client, {
        kind: KIND, recordId: tx.id, menuId, docCode: tx.doc_code || tx.d_doc_code, alwaysDocType: true,
        paymentAmount,
        filter: selfApproveFilter(await loadPaymentPolicy(client), tx.created_by),
    });
    await client.query(`
        UPDATE ap_transaction SET status='Submitted', approval_mode=$1, updated_at=NOW(), updated_by=$2 WHERE id=$3`,
        [q.mode, userName, tx.id]);
    if (q.count === 0) {
        await markApproved(client, tx.id, userName);
        return 'ส่งอนุมัติสำเร็จ (ข้ามขั้นตอนอนุมัติ)';
    }
});

// Submitted -> Approved เมื่ออนุมัติครบ (หรือคนใดคนหนึ่งถ้า ANY)
const approveTransaction = approvalAction('approving', 'อนุมัติสำเร็จ', async (client, tx, { userId, userName, remarks }) => {
    if (tx.status !== 'Submitted') throw DA.httpErr(400, 'อนุมัติได้เฉพาะเอกสาร Submitted เท่านั้น');
    await assertNotSelfApprove(client, tx.created_by, userId, userName);
    const done = await DA.approveStep(client, { kind: KIND, recordId: tx.id, userId, mode: tx.approval_mode, remarks });
    if (done) await markApproved(client, tx.id, userName);
});

// Submitted -> Draft (ปฏิเสธ = ย้อนกลับไปเป็นร่างให้ผู้ส่งแก้ไขหรือลบทิ้งเองได้ ไม่ค้างเป็นสถานะปฏิเสธถาวร)
const rejectTransaction = approvalAction('rejecting', 'ปฏิเสธและส่งกลับไปเป็นร่างสำเร็จ', async (client, tx, { userId, userName, remarks }) => {
    if (tx.status !== 'Submitted') throw DA.httpErr(400, 'ปฏิเสธได้เฉพาะเอกสาร Submitted เท่านั้น');
    await DA.rejectStep(client, { kind: KIND, recordId: tx.id, userId, remarks });
    await client.query(`UPDATE ap_transaction SET status='Draft', updated_at=NOW(), updated_by=$1 WHERE id=$2`, [userName, tx.id]);
});

// --- 2e. Post an existing Draft/Approved transaction (used after approval, or when re-opening a saved Draft) ---
const postTransaction = async (req, res) => {
    const { id } = req.params;
    const userName = req.headers['username'] || null;
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const existing = await client.query(`SELECT * FROM ap_transaction WHERE id=$1 FOR UPDATE`, [id]);
        if (existing.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        const tx = existing.rows[0];
        if (!['Draft', 'Approved'].includes(tx.status)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: 'Post ได้เฉพาะเอกสาร Draft หรือ Approved เท่านั้น' });
        }
        const consLock = await consignmentLockMessage(client, id);
        if (consLock) { await client.query('ROLLBACK'); return res.status(400).json({ message: consLock, code: 'CONSIGNMENT' }); }
        if (tx.status === 'Draft') {
            const sdt = (await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id=$1`, [tx.doc_id])).rows[0]?.sys_doc_type || '';
            if (await requiresApproval(client, sdt, { refNo: tx.ref_no, vendorId: tx.vendor_id, amount: tx.total_amount_lc || 0 })) {
                await client.query('ROLLBACK');
                return res.status(400).json({ message: MUST_APPROVE_MSG });
            }
        }

        const periodRes = await client.query(
            `SELECT id FROM gl_posting_period
             WHERE $1::date BETWEEN period_start_date AND period_end_date
             AND gl_status = 'OPEN' LIMIT 1`, [tx.doc_date]
        );
        if (periodRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: `ไม่พบงวดบัญชีที่เปิดใช้งาน สำหรับวันที่เอกสาร ${tx.doc_date}` });
        }

        const dRes    = await client.query(`SELECT * FROM ap_transaction_detail  WHERE header_id=$1 ORDER BY line_no`, [id]);
        const aRes    = await client.query(`SELECT * FROM ap_transaction_apply   WHERE transaction_id=$1`, [id]);
        await syncPaymentAccounts(client, 'ap_transaction_payment', id).catch(() => {}); // แถววิธีจ่าย = บัญชีปัจจุบันของวิธีชำระ
        const pRes    = await client.query(`SELECT * FROM ap_transaction_payment WHERE header_id=$1 ORDER BY line_no`, [id]).catch(() => ({ rows: [] }));
        const whtRes  = await client.query(`SELECT * FROM ap_transaction_wht    WHERE header_id=$1`, [id]).catch(() => ({ rows: [] }));

        const sysDocTypeRes = await client.query(`SELECT sys_doc_type FROM sa_module_document WHERE id=$1`, [tx.doc_id]);
        const sysDocType1 = sysDocTypeRes.rows[0]?.sys_doc_type || '';
        const isRaPost = sysDocType1 === '70';
        try { await assertApPayable(client, sysDocType1, tx.vendor_id, aRes.rows, pRes.rows); }
        catch (e) { await client.query('ROLLBACK'); return res.status(400).json({ message: e.message, code: e.code }); }

        let glEntryId = null;
        if (!isRaPost) {
            const headerWithDocNo = { ...tx, _applies: aRes.rows, _payments: pRes.rows, _whts: whtRes.rows };
            glEntryId = await postGlEntry(client, id, headerWithDocNo, dRes.rows, tx.doc_no, tx.gl_doc_no);
            await insertVtRecords(client, id, headerWithDocNo, dRes.rows, sysDocType1);
            for (const part of headerWithDocNo._depositParts || []) await insertDepositVtReversal(client, id, headerWithDocNo, part);
            if (sysDocType1 === '80') {
                await insertDeferredVtRecordsForPayment(client, id, headerWithDocNo,
                    await computePaymentDeferredVat(client, await paymentInvoiceRatios(client, aRes.rows)));
            }
            if (glEntryId) {
                await client.query(`UPDATE ap_transaction SET gl_entry_id=$1, gl_doc_no=(SELECT doc_no FROM gl_entry_header WHERE id=$1) WHERE id=$2`, [glEntryId, id]);
            }
            if (sysDocType1 === '65') {
                await client.query(`UPDATE ap_transaction SET balance_amount_lc=0 WHERE id=$1`, [id]);
            }
            if (['60', '80'].includes(sysDocType1)) await assignCheckNumbers(client, 'ap_transaction_payment', id, 'ap_transaction_id');
            if (['60', '65', '80'].includes(sysDocType1)) await postCmPaymentHelper(client, id, glEntryId);
            if (sysDocType1 === '80') await tagRunBankItems(client, id); // ใบร่างที่ส่งชำระสร้างไว้ Post ภายหลัง -> ผูกรายการธนาคารกับรอบ
        }

        await client.query(`UPDATE ap_transaction SET status='Posted', updated_at=NOW(), updated_by=$1 WHERE id=$2`, [userName, id]);
        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, id);
        res.status(200).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error posting ap_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally {
        client.release();
    }
};

// --- 3. Void Transaction (Posted → Void) ---
// เก็บรายการบัญชีเดิมไว้ครบ แล้วลงรายการกลับ (สลับเดบิต/เครดิต) ลงวันที่ยกเลิก ในงวดที่เปิดอยู่
// (เดิมเปลี่ยนรายการบัญชีเดิมเป็น Void ซึ่งแก้ยอดในงวดเดิมย้อนหลัง แม้งวดนั้นปิดแล้ว)
// ภาษีซื้อ: ยกเลิกในเดือนเดียวกับเอกสาร → ตัดรายการออก (is_voided), ข้ามเดือน → ลงรายการกลับในเดือนที่ยกเลิก
//   เพื่อไม่ให้รายงานภาษีของเดือนที่ยื่นไปแล้วเปลี่ยน
// คืนยอดคงค้างให้ใบตั้งหนี้ที่จับคู่ไว้ และยกเลิกรายการจ่ายผ่านธนาคารที่ยังรอเคลียร์
// แกนกลางของการยกเลิก ทำงานใน transaction ของผู้เรียก (ใช้ร่วมกับ IM ที่ยกเลิกใบตั้งหนี้ที่สร้างให้)
// fromIm = เรียกจากเอกสาร IM ต้นทาง → ข้ามเงื่อนไข IM_SOURCE, fromConsignment = เรียกจากหน้าจอตั้งหนี้ฝากขาย → ข้าม CONSIGNMENT
// คืน { message, code, ref, httpStatus } เมื่อทำไม่ได้ หรือ { reversingGlId } เมื่อสำเร็จ
const voidApDocument = async (client, id, { voidReason, userId, userName, fromIm = false, fromConsignment = false }) => {
        const lock = await client.query(`SELECT * FROM ap_transaction WHERE id=$1 FOR UPDATE`, [id]);
        if (lock.rows.length === 0) return { message: 'Not found', httpStatus: 404 };
        const tx = lock.rows[0];
        const info = (await queryAPReverseInfo(client, id)).rows[0];
        const block = getApVoidBlock({ ...info, from_im: info.from_im && !fromIm, from_consignment: info.from_consignment && !fromConsignment });
        if (block) return { message: apReverseBlockMessage(block), code: block.code, ref: block.ref || null };

        const voidDate = todayYmd();
        let reversingGlId = null;
        if (tx.gl_entry_id) {
            const perRes = await client.query(`
                SELECT id FROM gl_posting_period
                 WHERE $1::date BETWEEN period_start_date AND period_end_date
                   AND gl_status = 'OPEN' AND ap_status = 'OPEN' LIMIT 1`, [voidDate]);
            if (perRes.rows.length === 0) {
                return { message: `ไม่พบงวดบัญชี (GL/AP) ที่เปิดอยู่ สำหรับวันที่ยกเลิก ${voidDate}` };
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

        // ภาษีซื้อ
        const sameMonth = String(todayYmd()).slice(0, 7) === (tx.doc_date instanceof Date
            ? `${tx.doc_date.getFullYear()}-${String(tx.doc_date.getMonth() + 1).padStart(2, '0')}`
            : String(tx.doc_date).slice(0, 7));
        if (sameMonth) {
            await client.query(
                `UPDATE vt_transaction SET is_voided=TRUE WHERE module_code='AP' AND source_header_id=$1`, [id]);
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
                 WHERE module_code='AP' AND source_header_id=$1 AND is_voided = FALSE`,
                [id, voidDate, userName]);
        }

        // คืนยอดคงค้างให้ใบตั้งหนี้ที่จับคู่ไว้
        await adjustInvoiceBalances(client, id, -1);

        // รายการเงินออก/เข้าธนาคาร (60/65/80) ที่ยังรอเคลียร์ (ที่เคลียร์แล้วถูกกันไว้ข้างบน)
        await voidBankItems(client, 'AP', id);

        await client.query(`
            UPDATE ap_transaction SET status='Void', void_reason=$1, voided_by=$2, voided_at=NOW(),
                   void_gl_entry_id=$3, updated_by=$2, updated_at=NOW()
             WHERE id=$4`, [voidReason, userName, reversingGlId, id]);
        await logReverse(client, {
            sysModule: '21', tableName: 'ap_transaction', recordId: Number(id),
            docNo: tx.doc_no, fromStatus: 'Posted', toStatus: 'Void', reason: voidReason, userId,
        });
        return { reversingGlId };
};

const voidTransaction = async (req, res) => {
    const { id } = req.params;
    const voidReason = (req.body?.void_reason || '').trim();
    const userId = req.headers['userid'] || null;
    const userName = req.headers['username'] || null;
    if (!voidReason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการยกเลิก' });
    const netNo = await nettingLockOf(req.dbPool, 'AP', id);
    if (netNo) return res.status(400).json({ message: nettingLockMessage(netNo), code: 'NETTING', ref: netNo });

    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const r = await voidApDocument(client, id, { voidReason, userId, userName });
        if (r.message) {
            await client.query('ROLLBACK');
            return res.status(r.httpStatus || 400).json({ message: r.message, code: r.code, ref: r.ref ?? null });
        }
        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, id);
        res.status(200).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error voiding ap_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally {
        client.release();
    }
};

// --- 3b. Reverse to Draft ---
// Posted → Draft: ลบรายการบัญชี (trigger ตัดยอดสะสม) แต่เก็บเลขที่ไว้ที่ gl_doc_no, ลบรายการภาษีซื้อ (vt_transaction)
//   และรายการจ่ายเงินผ่านธนาคาร (cm_payment ที่ยังรอเคลียร์ — โพสต์ใหม่จะสร้างใหม่)
//   apply ที่จับคู่ใบตั้งหนี้ยังอยู่กับร่าง (ร่างนับยอดจ่ายอยู่แล้ว ตามที่ create/update ทำ) จึงไม่ต้องปรับยอด
// Submitted/Approved → Draft: ล้างขั้นตอนอนุมัติ ต้องขออนุมัติใหม่
// เลขที่เอกสาร AP คงเดิม และบันทึกประวัติการถอยที่ sa_document_reverse_log
const reverseTransaction = async (req, res) => {
    const { id } = req.params;
    const reason = (req.body?.reason || '').trim();
    const userId = req.headers['userid'] || null;
    const userName = req.headers['username'] || null;
    if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการถอยเอกสาร' });
    const netNo = await nettingLockOf(req.dbPool, 'AP', id);
    if (netNo) return res.status(400).json({ message: nettingLockMessage(netNo), code: 'NETTING', ref: netNo });

    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const lock = await client.query(`SELECT id FROM ap_transaction WHERE id=$1 FOR UPDATE`, [id]);
        if (lock.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        const info = (await queryAPReverseInfo(client, id)).rows[0];
        const block = getApReverseBlock(info);
        if (block) {
            await client.query('ROLLBACK');
            return res.status(400).json({ message: apReverseBlockMessage(block), code: block.code, ref: block.ref || null });
        }

        if (info.status === 'Posted') {
            if (info.gl_entry_id) {
                // ตัด FK ก่อน (ap_transaction.gl_entry_id ไม่มี ON DELETE SET NULL)
                await client.query(`UPDATE ap_transaction SET gl_entry_id=NULL WHERE id=$1`, [id]);
                await client.query(`DELETE FROM gl_entry_header WHERE id=$1`, [info.gl_entry_id]);
            }
            await client.query(`DELETE FROM vt_transaction WHERE module_code='AP' AND source_header_id=$1`, [id]);
            await deleteBankItems(client, 'AP', id);
            if (info.sys_doc_type === '65') {
                // คืนเงินมัดจำ: ตอนโพสต์ตั้ง balance = 0 → คืนยอดเต็มให้ร่าง (ตามที่ create ตั้งไว้)
                await client.query(`UPDATE ap_transaction SET balance_amount_lc = total_amount_lc WHERE id=$1`, [id]);
            }
        }

        await DA.ensureDocApprovalSchema(client);
        await client.query(`DELETE FROM doc_approval WHERE doc_kind=$1 AND record_id=$2`, [KIND, Number(id)]);
        await client.query(`
            UPDATE ap_transaction SET status='Draft', gl_entry_id=NULL, updated_at=NOW(), updated_by=$1 WHERE id=$2`,
            [userName, id]);
        await logReverse(client, {
            sysModule: '21', tableName: 'ap_transaction', recordId: Number(id),
            docNo: info.doc_no, fromStatus: info.status, reason, userId,
        });

        await client.query('COMMIT');
        const full = await fetchRowById(req.dbPool, id);
        res.status(200).json(full);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error reversing ap_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally {
        client.release();
    }
};

// --- 4. Delete Transaction (Draft only) ---
// เอกสารที่โพสต์แล้วต้องถอยเป็นร่างก่อนจึงลบได้ (กันลบโดยไม่ตั้งใจ)
// ลบแล้วยังเก็บแถวไว้ด้วยสถานะ 'Deleted' เพื่อตรวจสอบ แต่นำกลับมาใช้ไม่ได้ และคืนยอดคงค้างให้ใบตั้งหนี้ที่จับคู่ไว้
const deleteTransaction = async (req, res) => {
    const { id } = req.params;
    const reason = (req.body?.reason || '').trim();
    const userId = req.headers['userid'] || null;
    const userName = req.headers['username'] || null;
    if (!reason) return res.status(400).json({ message: 'กรุณาระบุเหตุผลการลบเอกสาร' });

    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        const existing = await client.query(`SELECT id, doc_no, status FROM ap_transaction WHERE id=$1 FOR UPDATE`, [id]);
        if (existing.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Not found' }); }
        const tx = existing.rows[0];
        if (tx.status !== 'Draft') {
            await client.query('ROLLBACK');
            return res.status(400).json({
                message: tx.status === 'Posted'
                    ? 'เอกสารที่โพสต์แล้วลบไม่ได้ กรุณาถอยเป็นร่างก่อน'
                    : 'ลบได้เฉพาะเอกสาร Draft เท่านั้น',
            });
        }
        const consLock = await consignmentLockMessage(client, id);
        if (consLock) { await client.query('ROLLBACK'); return res.status(400).json({ message: consLock, code: 'CONSIGNMENT' }); }

        await adjustInvoiceBalances(client, id, -1);
        await DA.ensureDocApprovalSchema(client);
        await client.query(`DELETE FROM doc_approval WHERE doc_kind=$1 AND record_id=$2`, [KIND, Number(id)]);
        await client.query(`UPDATE ap_transaction SET status='Deleted', updated_at=NOW(), updated_by=$1 WHERE id=$2`, [userName, id]);
        await logReverse(client, {
            sysModule: '21', tableName: 'ap_transaction', recordId: Number(id),
            docNo: tx.doc_no, fromStatus: tx.status, toStatus: 'Deleted', reason, userId,
        });

        await client.query('COMMIT');
        res.status(200).json({ message: 'Deleted' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error deleting ap_transaction:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally {
        client.release();
    }
};

module.exports = {
    computePaymentDeferredVat, insertDeferredVtRecordsForPayment,
    fetchRows, fetchRow, fetchMyPending,
    fetchOpenInvoices, fetchOpenAdvances, fetchOpenCreditNotes,
    fetchOpenRemittanceAdvices, fetchRaInvoices,
    fetchRemittanceAdviceByDocNo,
    createTransaction, updateTransaction, voidTransaction, deleteTransaction, reverseTransaction,
    resolvePaymentGlAccount, // ใช้ทำตัวอย่างรายการบัญชีใบจ่ายชำระของซื้อเงินสด (IM)
    voidApDocument, getApLinkedState, generateDocNo, insertApTransaction,
    buildInvAdvanceGl, insertDepositVtReversal, adjustInvoiceBalances,
    submitTransaction, approveTransaction, rejectTransaction, postTransaction,
};
