// routes/ap.js
const express = require('express');
const { rejectHeaderAccounts } = require('../utils/glAccountGuard');
const { makeUsageSummary } = require('../utils/glSetupUsage');
const router  = express.Router();

const apVendorRunningController  = require('../controllers/ap/apVendorRunningController');
const apPaymentRunRunningController = require('../controllers/ap/apPaymentRunRunningController');
const apVendorGroupController    = require('../controllers/ap/apVendorGroupController');
const apVendorController         = require('../controllers/ap/apVendorController');
const apVendorReportController   = require('../controllers/ap/apVendorReportController');
const apWhtReportController      = require('../controllers/ap/apWhtReportController');
const apWhtCertificateController = require('../controllers/ap/apWhtCertificateController');
const apWhtCertRunningController = require('../controllers/ap/apWhtCertRunningController');
const apWhtFilingController      = require('../controllers/ap/apWhtFilingController');
const apGlAccountSetupController = require('../controllers/ap/apGlAccountSetupController');
const apTransactionController    = require('../controllers/ap/apTransactionController');
const apPaymentRunController     = require('../controllers/ap/apPaymentRunController');
const apVendorImportController   = require('../controllers/ap/apVendorImportController');
const apAgingReportController        = require('../controllers/ap/apAgingReportController');
const apFxGainLossReportController   = require('../controllers/ap/apFxGainLossReportController');
const apMovementReportController     = require('../controllers/ap/apMovementReportController');
const apPaymentReportController      = require('../controllers/ap/apPaymentReportController');
const apTransactionReportController  = require('../controllers/ap/apTransactionReportController');
const apCreditLimitReportController  = require('../controllers/ap/apCreditLimitReportController');
const apVendorBalanceImportController = require('../controllers/ap/apVendorBalanceImportController');
const apResetController               = require('../controllers/ap/apResetController');
const apYearEndSetupController        = require('../controllers/ap/apYearEndSetupController');
const apPreCloseCheckController       = require('../controllers/ap/apPreCloseCheckController');
const apFxRevaluationController       = require('../controllers/ap/apFxRevaluationController');
const apBulkPaymentController         = require('../controllers/ap/apBulkPaymentController');
const apVendorToolsController         = require('../controllers/ap/apVendorToolsController');
const apPaymentPolicyController       = require('../controllers/ap/apPaymentPolicyController');
const apPaymentReleaseController      = require('../controllers/ap/apPaymentReleaseController');
const apPaymentPlanController = require('../controllers/ap/apPaymentPlanController');

// ── Vendor Running (auto-code) ─────────────────────────────────────────────
router.get('/ap_vendor_running/summary', apVendorRunningController.getSummary);
router.get('/ap_vendor_running/preview_code', apVendorRunningController.previewCode);
router.get('/ap_vendor_running',              apVendorRunningController.fetchConfig);
router.post('/ap_vendor_running',             apVendorRunningController.saveConfig);

// ── นโยบายการจ่าย (ApPaymentPolicyScreen) ──────────────────────────────────
router.get('/ap_payment_policy/users', apPaymentPolicyController.fetchUsers);
router.get('/ap_payment_policy', apPaymentPolicyController.fetchPolicy);
router.put('/ap_payment_policy', apPaymentPolicyController.savePolicy);

// ── ศูนย์ปล่อยจ่าย (ApPaymentReleaseScreen) เฟส 3 ─────────────────────────────
router.get('/ap_payment_release/summary',                apPaymentReleaseController.fetchSummary);
router.get('/ap_payment_release/doc_types',              apPaymentReleaseController.fetchDocTypes);
router.get('/ap_payment_release/hold_search',            apPaymentReleaseController.holdSearch);
router.get('/ap_payment_release/files/:id',              apPaymentReleaseController.fetchFile);
router.post('/ap_payment_release/runs/:id/release',      apPaymentReleaseController.releaseRun);
router.post('/ap_payment_release/runs/:id/bank_file',    apPaymentReleaseController.createRunFile);
router.put('/ap_payment_release/files/:id/cancel',       apPaymentReleaseController.cancelFile);
router.put('/ap_payment_release/bank_changes/:id/approve', apPaymentReleaseController.approveBankChange);
router.put('/ap_payment_release/bank_changes/:id/reject',  apPaymentReleaseController.rejectBankChange);
router.put('/ap_payment_release/hold/vendor/:id',        apPaymentReleaseController.holdVendor);
router.put('/ap_payment_release/hold/invoice/:id',       apPaymentReleaseController.holdInvoice);
// เฟส 4: ผลการโอนจากธนาคาร
router.get('/ap_payment_release/files/:id/lines',        apPaymentReleaseController.fetchFileLines);
router.post('/ap_payment_release/files/:id/match',       apPaymentReleaseController.matchResults);
router.post('/ap_payment_release/files/:id/results',     apPaymentReleaseController.saveResults);
router.put('/ap_payment_release/file_lines/:id/clear_result',   apPaymentReleaseController.clearLineResult);
router.post('/ap_payment_release/file_lines/:id/return_to_open', apPaymentReleaseController.returnLineToOpen);
// เฟส 4: ปฏิทินรอบการจ่าย + ข้อเสนอจ่าย + แผนการจ่ายและเงินสด
router.get('/ap_payment_plan/options',                   apPaymentPlanController.fetchOptions);
router.get('/ap_payment_plan/schedules',                 apPaymentPlanController.fetchSchedules);
router.post('/ap_payment_plan/schedules',                apPaymentPlanController.createSchedule);
router.put('/ap_payment_plan/schedules/:id',             apPaymentPlanController.updateSchedule);
router.delete('/ap_payment_plan/schedules/:id',          apPaymentPlanController.deleteSchedule);
router.get('/ap_payment_plan/proposal',                  apPaymentPlanController.fetchProposal);
router.post('/ap_payment_plan/proposal',                 apPaymentPlanController.createFromProposal);
router.get('/ap_payment_plan/cash_plan',                 apPaymentPlanController.fetchCashPlan);

router.get('/ap_payment_run_running/summary', apPaymentRunRunningController.getSummary);
router.get('/ap_payment_run_running/preview_code', apPaymentRunRunningController.previewCode);
router.get('/ap_payment_run_running',              apPaymentRunRunningController.fetchConfig);
router.post('/ap_payment_run_running',             apPaymentRunRunningController.saveConfig);

// ── Vendor Group ───────────────────────────────────────────────────────────
router.get('/ap_vendor_group/active', apVendorGroupController.fetchActiveRows);
router.get('/ap_vendor_group',        apVendorGroupController.fetchRows);
router.get('/ap_vendor_group/:id/summary', apVendorToolsController.fetchGroupSummary);
router.get('/ap_vendor_group/:id/preview_code', apVendorGroupController.previewGroupCode);
router.get('/ap_vendor_group/:id',    apVendorGroupController.fetchRow);
router.post('/ap_vendor_group',       apVendorGroupController.addRow);
router.put('/ap_vendor_group/:id',    apVendorGroupController.updateRow);
router.delete('/ap_vendor_group/:id', apVendorGroupController.deleteRow);

// ── Vendor Import ──────────────────────────────────────────────────────────
router.get('/ap_vendor/import/template',          apVendorImportController.getTemplate);
router.get('/ap_vendor/import/template/download', apVendorImportController.downloadTemplate);
router.post('/ap_vendor/import/validate',         apVendorImportController.validateFile);
router.post('/ap_vendor/import/confirm',          apVendorImportController.confirmImport);

// ── Vendor Balance Import ──────────────────────────────────────────────────
router.get('/ap_vendor_balance/import/template',          apVendorBalanceImportController.getTemplate);
router.get('/ap_vendor_balance/import/template/download', apVendorBalanceImportController.downloadTemplate);
router.post('/ap_vendor_balance/import/validate',         apVendorBalanceImportController.validateFile);
router.post('/ap_vendor_balance/import/confirm',          apVendorBalanceImportController.confirmImport);

// ── AP Reset ───────────────────────────────────────────────────────────────
router.get('/ap_reset_master/counts', apResetController.getCounts);
router.delete('/ap_reset_master',     apResetController.resetMasterData);

// ── Aging Report ──────────────────────────────────────────────────────────
router.get('/ap_aging_report',           apAgingReportController.getAgingReport);

// ── AP Report endpoints ────────────────────────────────────────────────────
router.get('/ap_fx_gain_loss_report',    apFxGainLossReportController.getFxGainLossReport);
router.get('/ap_movement_report',        apMovementReportController.getMovementReport);
router.get('/ap_payment_report',         apPaymentReportController.getPaymentReport);
router.get('/ap_transaction_report',     apTransactionReportController.getTransactionReport);
router.get('/ap_credit_limit_report',   apCreditLimitReportController.getCreditLimitReport);
router.get('/ap_report/pending_drafts', require('../utils/apReportFilter').getPendingDrafts); // รายงาน AP แบบใหม่ 2026-12-02

// ── WHT Report ────────────────────────────────────────────────────────────
router.get('/ap_wht_report', apWhtReportController.fetchWhtReport);
// หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ) + เลขที่อัตโนมัติ (2026-12-13)
router.get('/ap_wht_certificate', apWhtCertificateController.listCertificates);
router.post('/ap_wht_certificate/issue', apWhtCertificateController.issueCertificates);
router.post('/ap_wht_certificate/:id/cancel', apWhtCertificateController.cancelCertificate);
// เลขที่อัตโนมัติหนังสือรับรอง (รูปแบบเดียวกับเลขที่ใบอนุมัติจ่าย)
router.get('/ap_wht_cert_running/summary', apWhtCertRunningController.getSummary);
router.get('/ap_wht_cert_running', apWhtCertRunningController.fetchConfig);
router.post('/ap_wht_cert_running', apWhtCertRunningController.saveConfig);
// ยื่นแบบ ภ.ง.ด.3/53 ต่อกรมสรรพากร (แฟ้ม Format กลาง + ใบเสร็จ)
router.get('/ap_wht_filing', apWhtFilingController.listFilings);
router.post('/ap_wht_filing', apWhtFilingController.createFiling);
router.get('/ap_wht_filing/:id/file', apWhtFilingController.downloadFile);
router.post('/ap_wht_filing/:id/receipt', apWhtFilingController.saveReceipt);
router.post('/ap_wht_filing/:id/cancel', apWhtFilingController.cancelFiling);
router.get('/ap_wht_filing/:id', apWhtFilingController.getFiling);

// ── Vendor master ──────────────────────────────────────────────────────────
router.get('/ap_vendor/balances', apVendorToolsController.fetchBalances);
router.get('/ap_vendor/:id/summary', apVendorToolsController.fetchSummary);
router.get('/ap_vendor/active',  apVendorController.fetchActiveRows);
router.get('/ap_vendor/report',  apVendorReportController.fetchReport);
router.get('/ap_vendor',         apVendorController.fetchRows);
router.get('/ap_vendor/:id',    apVendorController.fetchRow);
router.post('/ap_vendor',       apVendorController.addRow);
router.put('/ap_vendor/:id',    apVendorController.updateRow);
router.delete('/ap_vendor/:id', apVendorController.deleteRow);

// ── GL Account Setup ───────────────────────────────────────────────────────
router.get('/ap_gl_account_setup',            apGlAccountSetupController.fetchRows);
router.get('/ap_gl_account_setup/:doc_code/summary', makeUsageSummary('ap_transaction', 'ap_gl_account_setup'));
router.get('/ap_gl_account_setup/:doc_code',  apGlAccountSetupController.fetchRow);
router.post('/ap_gl_account_setup/:doc_code', rejectHeaderAccounts, apGlAccountSetupController.upsertRow);

// ── AP Payment Run ─────────────────────────────────────────────────────────
router.get('/ap_payment_run/my_pending',        apPaymentRunController.fetchMyPending);
router.get('/ap_payment_run/open_invoices',    apPaymentRunController.fetchOpenInvoicesForRun);
router.get('/ap_payment_run/deduction_options', apPaymentRunController.fetchDeductionOptions);
router.get('/ap_payment_run/bank_accounts',  apPaymentRunController.fetchBankAccounts);
router.get('/ap_payment_run',                  apPaymentRunController.fetchRows);
router.get('/ap_payment_run/:id',              apPaymentRunController.fetchRow);
router.post('/ap_payment_run',                 apPaymentRunController.createRun);
router.put('/ap_payment_run/:id/submit',       apPaymentRunController.submitRun);
router.put('/ap_payment_run/:id/approve',      apPaymentRunController.approveRun);
router.put('/ap_payment_run/:id/reject',       apPaymentRunController.rejectRun);
router.put('/ap_payment_run/:id/void',         apPaymentRunController.voidRun);
router.put('/ap_payment_run/:id/reverse',      apPaymentRunController.reverseRun);
router.delete('/ap_payment_run/:id',           apPaymentRunController.deleteRun);
router.put('/ap_payment_run/:id/finalize',     apPaymentRunController.finalizeRun);
router.put('/ap_payment_run/:id',              apPaymentRunController.updateRun);

// ── AP Transaction ─────────────────────────────────────────────────────────
router.get('/ap_transaction/open_invoices',          apTransactionController.fetchOpenInvoices);
router.get('/ap_transaction/open_advances',          apTransactionController.fetchOpenAdvances);
router.get('/ap_transaction/open_credit_notes',      apTransactionController.fetchOpenCreditNotes);
router.get('/ap_transaction/open_remittance_advices', apTransactionController.fetchOpenRemittanceAdvices);
router.get('/ap_transaction/ra_invoices',            apTransactionController.fetchRaInvoices);
router.get('/ap_transaction/remittance_advice_by_doc_no', apTransactionController.fetchRemittanceAdviceByDocNo);
router.get('/ap_transaction/my_pending',             apTransactionController.fetchMyPending);
router.get('/ap_transaction',                        apTransactionController.fetchRows);
router.get('/ap_transaction/:id',                    apTransactionController.fetchRow);
router.post('/ap_transaction',                       apTransactionController.createTransaction);
router.put('/ap_transaction/:id',                    apTransactionController.updateTransaction);
router.put('/ap_transaction/:id/submit',             apTransactionController.submitTransaction);
router.put('/ap_transaction/:id/approve',            apTransactionController.approveTransaction);
router.put('/ap_transaction/:id/reject',             apTransactionController.rejectTransaction);
router.put('/ap_transaction/:id/post',               apTransactionController.postTransaction);
router.put('/ap_transaction/:id/void',               apTransactionController.voidTransaction);
router.put('/ap_transaction/:id/reverse',            apTransactionController.reverseTransaction);
router.delete('/ap_transaction/:id',                 apTransactionController.deleteTransaction);


// ── Year-End Setup ─────────────────────────────────────────────────────────────
router.get('/ap_year_end_setup/summary', apVendorToolsController.fetchYearEndSummary);
router.get('/ap_year_end_setup', apYearEndSetupController.fetchSetup);
router.put('/ap_year_end_setup', rejectHeaderAccounts, apYearEndSetupController.upsertSetup);

// ── Year-End Pre-Close Check ───────────────────────────────────────────────────
router.get('/year_end/pre_close_check', apPreCloseCheckController.preCloseCheck);

// ── AP FX Revaluation ─────────────────────────────────────────────────────────
router.get('/ap_fx_revaluation/outstanding_currencies', apFxRevaluationController.fetchOutstandingCurrencies);
router.get('/ap_fx_revaluation',                        apFxRevaluationController.fetchRows);
router.get('/ap_fx_revaluation/:id',                    apFxRevaluationController.fetchRow);
router.post('/ap_fx_revaluation/preview',               apFxRevaluationController.previewReval);
router.post('/ap_fx_revaluation',                       apFxRevaluationController.createReval);
router.post('/ap_fx_revaluation/:id/post',              apFxRevaluationController.postReval);
router.post('/ap_fx_revaluation/:id/void',              apFxRevaluationController.voidReval);
router.put('/ap_fx_revaluation/:id/reverse',            apFxRevaluationController.reverseReval);
router.delete('/ap_fx_revaluation/:id',                 apFxRevaluationController.deleteReval);

// ── AP Remittance Advice — batch BEFORE /:payment_id ──────────────────────────

// ── AP Bulk Payment ────────────────────────────────────────────────────────────
router.get('/ap_bulk_payment/eligible',             apBulkPaymentController.getEligibleInvoices);
router.post('/ap_bulk_payment/preview',             apBulkPaymentController.previewBulkPayment);
// ชุดจ่ายแบบกลุ่ม — ต้องผ่านการอนุมัติก่อนจ่าย (ไม่มีการจ่ายทันทีแล้ว)
router.get('/ap_bulk_payment/my_pending',           apBulkPaymentController.fetchMyPending);
router.get('/ap_bulk_payment/batches',              apBulkPaymentController.listBatches);
router.post('/ap_bulk_payment/batches',             apBulkPaymentController.createBatch);
router.get('/ap_bulk_payment/batches/:id',          apBulkPaymentController.getBatch);
router.delete('/ap_bulk_payment/batches/:id',       apBulkPaymentController.deleteBatch);
router.put('/ap_bulk_payment/batches/:id/submit',   apBulkPaymentController.submitBatch);
router.put('/ap_bulk_payment/batches/:id/approve',  apBulkPaymentController.approveBatch);
router.put('/ap_bulk_payment/batches/:id/reject',   apBulkPaymentController.rejectBatch);
router.put('/ap_bulk_payment/batches/:id/reverse',  apBulkPaymentController.reverseBatch);
router.post('/ap_bulk_payment/batches/:id/preview', apBulkPaymentController.previewBatch);
router.put('/ap_bulk_payment/batches/:id/pay',      apBulkPaymentController.payBatch);

module.exports = router;
