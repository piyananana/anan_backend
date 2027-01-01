// routes/ar.js
const express = require('express');
const { rejectHeaderAccounts } = require('../utils/glAccountGuard');
const { makeUsageSummary } = require('../utils/glSetupUsage');
const router = express.Router();
const arCustomerController = require('../controllers/ar/arCustomerController');
const arCustomerGroupController = require('../controllers/ar/arCustomerGroupController');
const arCustomerRunningController = require('../controllers/ar/arCustomerRunningController');
const arTransactionController = require('../controllers/ar/arTransactionController');
const arCollectorController = require('../controllers/ar/arCollectorController');
const arCustomerImportController = require('../controllers/ar/arCustomerImportController');
const arCustomerBalanceImportController = require('../controllers/ar/arCustomerBalanceImportController');
const arGlAccountSetupController = require('../controllers/ar/arGlAccountSetupController');
const arAgingReportController        = require('../controllers/ar/arAgingReportController');
const arTransactionReportController  = require('../controllers/ar/arTransactionReportController');
const arMovementReportController     = require('../controllers/ar/arMovementReportController');
const arBillingPlanReportController   = require('../controllers/ar/arBillingPlanReportController');
const arBillingStatusReportController = require('../controllers/ar/arBillingStatusReportController');
const arBulkBillingController         = require('../controllers/ar/arBulkBillingController');
const arReceiptPaymentReportController = require('../controllers/ar/arReceiptPaymentReportController');
const arCreditLimitReportController    = require('../controllers/ar/arCreditLimitReportController');
const arFxGainLossReportController     = require('../controllers/ar/arFxGainLossReportController');
const arWhtReportController            = require('../controllers/ar/arWhtReportController');
const arResetController          = require('../controllers/ar/arResetController');
const arYearEndSetupController   = require('../controllers/ar/arYearEndSetupController');
const arPreCloseCheckController  = require('../controllers/ar/arPreCloseCheckController');
const arFxRevaluationController  = require('../controllers/ar/arFxRevaluationController');
const arAllowanceRunController   = require('../controllers/ar/arAllowanceRunController');
const arCustomerToolsController  = require('../controllers/ar/arCustomerToolsController');
const arApNettingController      = require('../controllers/ar/arApNettingController');

// หักกลบลบหนี้ AR/AP (เมนูทั้งใน AR และ AP ใช้หน้าจอเดียวกัน — 2026-12-16)
router.get('/ar_ap_netting/setup',            arApNettingController.getSetup);
router.put('/ar_ap_netting/setup',            rejectHeaderAccounts, arApNettingController.saveSetup);
router.get('/ar_ap_netting/pairs',            arApNettingController.listPairs);
router.get('/ar_ap_netting/balance_report',   arApNettingController.balanceReport);
router.get('/ar_ap_netting/link_suggestions', arApNettingController.linkSuggestions);
router.post('/ar_ap_netting/link',            arApNettingController.linkPairs);
router.get('/ar_ap_netting/open_items',       arApNettingController.openItems);
router.get('/ar_ap_netting/my_pending',       arApNettingController.fetchMyPending);
router.post('/ar_ap_netting/preview',         arApNettingController.previewBody);
router.get('/ar_ap_netting/docs',             arApNettingController.listNettings);
router.post('/ar_ap_netting/docs',            arApNettingController.createNetting);
router.get('/ar_ap_netting/docs/:id',         arApNettingController.getNetting);
router.delete('/ar_ap_netting/docs/:id',      arApNettingController.deleteNetting);
router.post('/ar_ap_netting/docs/:id/preview',arApNettingController.previewNetting);
router.put('/ar_ap_netting/docs/:id/submit',  arApNettingController.submitNetting);
router.put('/ar_ap_netting/docs/:id/approve', arApNettingController.approveNetting);
router.put('/ar_ap_netting/docs/:id/reject',  arApNettingController.rejectNetting);
router.put('/ar_ap_netting/docs/:id/reverse', arApNettingController.reverseNetting);
router.put('/ar_ap_netting/docs/:id/post',    arApNettingController.postNetting);
router.put('/ar_ap_netting/docs/:id/void',    arApNettingController.voidNetting);

// Router สำหรับตั้งค่ารหัสลูกหนี้อัตโนมัติ
router.get('/ar_customer_running/summary', arCustomerRunningController.getSummary);
router.get('/ar_customer_running/preview_code', arCustomerRunningController.previewCode);
router.get('/ar_customer_running', arCustomerRunningController.fetchConfig);
router.post('/ar_customer_running', arCustomerRunningController.saveConfig);

// Router สำหรับจัดการข้อมูลผู้วางบิล/รับชำระ
router.get('/ar_collector', arCollectorController.fetchRows);
router.get('/ar_collector/:id/summary', arCustomerToolsController.fetchCollectorSummary);
router.get('/ar_collector/:id', arCollectorController.fetchRow);
router.post('/ar_collector', arCollectorController.addRow);
router.put('/ar_collector/:id', arCollectorController.updateRow);
router.delete('/ar_collector/:id', arCollectorController.deleteRow);

// Router สำหรับจัดการข้อมูลกลุ่มลูกค้า
router.get('/ar_customer_group/active', arCustomerGroupController.fetchActiveRows);
router.get('/ar_customer_group', arCustomerGroupController.fetchRows);
router.get('/ar_customer_group/:id/summary', arCustomerToolsController.fetchGroupSummary);
router.get('/ar_customer_group/:id/preview_code', arCustomerGroupController.previewGroupCode);
router.get('/ar_customer_group/:id', arCustomerGroupController.fetchRow);
router.post('/ar_customer_group', arCustomerGroupController.addRow);
router.put('/ar_customer_group/:id', arCustomerGroupController.updateRow);
router.delete('/ar_customer_group/:id', arCustomerGroupController.deleteRow);
router.delete('/ar_customer_group', arCustomerGroupController.deleteRows);

// Router สำหรับ Import ข้อมูลลูกหนี้
router.get('/ar_customer/import/template', arCustomerImportController.getTemplate);
router.get('/ar_customer/import/template/download', arCustomerImportController.downloadTemplate);
router.post('/ar_customer/import/validate', arCustomerImportController.validateFile);
router.post('/ar_customer/import/confirm', arCustomerImportController.confirmImport);

// Router สำหรับ Import ยอดลูกหนี้คงเหลือ
router.get('/ar_customer_balance/import/template', arCustomerBalanceImportController.getTemplate);
router.get('/ar_customer_balance/import/template/download', arCustomerBalanceImportController.downloadTemplate);
router.post('/ar_customer_balance/import/validate', arCustomerBalanceImportController.validateFile);
router.post('/ar_customer_balance/import/confirm', arCustomerBalanceImportController.confirmImport);

// Router สำหรับจัดการข้อมูลลูกหนี้การค้า
router.get('/ar_customer/balances', arCustomerToolsController.fetchBalances);
router.get('/ar_customer/:id/summary', arCustomerToolsController.fetchSummary);
router.get('/ar_customer_vendor_suggestions', arCustomerController.fetchVendorSuggestions);
router.get('/ar_customer', arCustomerController.fetchRows);
router.get('/ar_customer/:id', arCustomerController.fetchRow);
router.post('/ar_customer', arCustomerController.addRow);
router.put('/ar_customer/:id', arCustomerController.updateRow);
router.delete('/ar_customer/:id', arCustomerController.deleteRow);

// Router สำหรับ AR Transaction (Invoice, DN, CN, Receipt)
router.get('/ar_transaction/open_invoices', arTransactionController.fetchOpenInvoices);
router.get('/ar_transaction/open_advances', arTransactionController.fetchOpenAdvances);
router.get('/ar_transaction/open_advances_for_refund', arTransactionController.fetchOpenAdvancesForRefund);
router.get('/ar_transaction/open_credit_notes', arTransactionController.fetchOpenCreditNotes);
router.get('/ar_transaction/invoice_billing_summary', arTransactionController.fetchInvoiceBillingSummary);
router.get('/ar_transaction/bill_collection_by_doc_no', arTransactionController.fetchBillCollectionByDocNo);
// ขออนุมัติเกินวงเงินเครดิต (utils/creditCheck.js)
const arCredit = require('../controllers/sa/creditApprovalController').makeCreditHandlers('AR');
router.get('/ar_transaction/credit_info', arCredit.creditInfo);
router.get('/ar_transaction/credit_my_pending', arCredit.myPending);
router.put('/ar_transaction/:id/credit_request', arCredit.request);
router.put('/ar_transaction/:id/credit_approve', arCredit.approve);
router.put('/ar_transaction/:id/credit_reject', arCredit.reject);
router.put('/ar_transaction/:id/credit_withdraw', arCredit.withdraw);
router.get('/ar_transaction', arTransactionController.fetchRows);
router.get('/ar_transaction/:id', arTransactionController.fetchRow);
router.post('/ar_transaction', arTransactionController.createTransaction);
router.put('/ar_transaction/:id', arTransactionController.updateTransaction);
router.put('/ar_transaction/:id/void', arTransactionController.voidTransaction);
router.put('/ar_transaction/:id/reverse', arTransactionController.reverseTransaction);
router.put('/ar_transaction/:id/wht_cert', arTransactionController.updateWhtCertificates);
router.delete('/ar_transaction/:id', arTransactionController.deleteTransaction);

// Router สำหรับรายงานลูกหนี้คงค้างตามอายุ
router.get('/ar_report/pending_drafts', require('../utils/arReportFilter').getPendingDrafts); // รายงาน AR แบบใหม่ 2026-12-01
router.get('/ar_aging_report',             arAgingReportController.getAgingReport);
router.get('/ar_transaction_report',       arTransactionReportController.getTransactionReport);
router.get('/ar_movement_report',      arMovementReportController.getMovementReport);
router.get('/ar_billing_plan_report',   arBillingPlanReportController.getBillingPlanReport);
router.get('/ar_billing_status_report',   arBillingStatusReportController.getBillingStatusReport);
router.get('/ar_wht_report',              arWhtReportController.fetchWhtReport);
router.get('/ar_receipt_payment_report', arReceiptPaymentReportController.getReceiptPaymentReport);
router.get('/ar_credit_limit_report',   arCreditLimitReportController.getCreditLimitReport);
router.get('/ar_fx_gain_loss_report',   arFxGainLossReportController.getFxGainLossReport);
router.get('/ar_bc_document_types',    arBulkBillingController.getBcDocTypes);
router.post('/ar_bulk_billing',        arBulkBillingController.createBulkBilling);

// Router สำหรับตั้งค่ารหัสบัญชี GL ต่อ doc_code ของ AR
router.get('/ar_gl_account_setup', arGlAccountSetupController.fetchRows);
router.get('/ar_gl_account_setup/:doc_code/summary', makeUsageSummary('ar_transaction', 'ar_gl_account_setup'));
router.get('/ar_gl_account_setup/:doc_code', arGlAccountSetupController.fetchRow);
router.post('/ar_gl_account_setup/:doc_code', rejectHeaderAccounts, arGlAccountSetupController.upsertRow);

// ── AR Year-End Closing ────────────────────────────────────────────────────────
// Setup & Allowance Rules
router.get('/ar_year_end_setup/summary', arCustomerToolsController.fetchYearEndSummary);
router.get('/ar_year_end_setup',    arYearEndSetupController.fetchSetup);
router.put('/ar_year_end_setup',    rejectHeaderAccounts, arYearEndSetupController.upsertSetup);
router.get('/ar_allowance_rule',    arYearEndSetupController.fetchAllowanceRules);
router.put('/ar_allowance_rule',    arYearEndSetupController.saveAllowanceRules);

// Pre-Close Validation
router.get('/year_end/pre_close_check', arPreCloseCheckController.preCloseCheck);

// FX Revaluation
router.get('/ar_fx_revaluation',                        arFxRevaluationController.fetchRows);
router.get('/ar_fx_revaluation/outstanding_currencies', arFxRevaluationController.fetchOutstandingCurrencies);
router.post('/ar_fx_revaluation/preview',               arFxRevaluationController.previewReval);
router.get('/ar_fx_revaluation/:id',          arFxRevaluationController.fetchRow);
router.post('/ar_fx_revaluation',             arFxRevaluationController.createReval);
router.post('/ar_fx_revaluation/:id/post',    arFxRevaluationController.postReval);
router.post('/ar_fx_revaluation/:id/void',    arFxRevaluationController.voidReval);
router.put('/ar_fx_revaluation/:id/reverse', arFxRevaluationController.reverseReval);
router.delete('/ar_fx_revaluation/:id',       arFxRevaluationController.deleteReval);

// Allowance for Doubtful Accounts
router.get('/ar_allowance_run',              arAllowanceRunController.fetchRows);
router.post('/ar_allowance_run/preview',     arAllowanceRunController.previewRun);
router.get('/ar_allowance_run/:id',          arAllowanceRunController.fetchRow);
router.post('/ar_allowance_run',             arAllowanceRunController.createRun);
router.post('/ar_allowance_run/:id/post',    arAllowanceRunController.postRun);
router.post('/ar_allowance_run/:id/void',    arAllowanceRunController.voidRun);
router.put('/ar_allowance_run/:id/reverse', arAllowanceRunController.reverseRun);
router.delete('/ar_allowance_run/:id',       arAllowanceRunController.deleteRun);

// Developer-only: reset AR master data (ธุรกรรมล้างที่ /api/sa/system_reset)
router.get('/ar_reset_master/counts', arResetController.getCounts);
router.delete('/ar_reset_master', arResetController.resetMasterData);

module.exports = router;
