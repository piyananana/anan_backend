// routes/cm.js — Cash Management
const express = require('express');
const { rejectHeaderAccounts } = require('../utils/glAccountGuard');
const { makeUsageSummary } = require('../utils/glSetupUsage');
const router = express.Router();
const cmBankAccountController      = require('../controllers/cm/cmBankAccountController');
const cmMasterToolsController = require('../controllers/cm/cmMasterToolsController');
const cmPaymentMethodController    = require('../controllers/cm/cmPaymentMethodController');
const cmBankFileFormatController   = require('../controllers/cm/cmBankFileFormatController');
const cmCheckbookController        = require('../controllers/cm/cmCheckbookController');
const cmCheckPrintConfigController = require('../controllers/cm/cmCheckPrintConfigController');
const cmReceiptController                   = require('../controllers/cm/cmReceiptController');
const cmPaymentController                   = require('../controllers/cm/cmPaymentController');
const cmBankStatementController             = require('../controllers/cm/cmBankStatementController');
const cmBankReconcileController             = require('../controllers/cm/cmBankReconcileController');
const cmBankFxRevaluationController         = require('../controllers/cm/cmBankFxRevaluationController');
const cmReportController                    = require('../controllers/cm/cmReportController');
const cmPreCloseCheckController             = require('../controllers/cm/cmPreCloseCheckController');
const cmResetController                     = require('../controllers/cm/cmResetController');
const cmBankGlReconcileController           = require('../controllers/cm/cmBankGlReconcileController');
const cmDashboardController                 = require('../controllers/cm/cmDashboardController');
const cmYearEndController                   = require('../controllers/cm/cmYearEndController');
const cmCheckPrintController                = require('../controllers/cm/cmCheckPrintController');
const cmBankOpeningBalanceController        = require('../controllers/cm/cmBankOpeningBalanceController');
const cmFxGainLossReportController          = require('../controllers/cm/cmFxGainLossReportController');
const cmCashFlowStatementController         = require('../controllers/cm/cmCashFlowStatementController');
const cmBankFileExportController            = require('../controllers/cm/cmBankFileExportController');
const cmBankStatementImportController       = require('../controllers/cm/cmBankStatementImportController');
const cmPostDatedCheckController            = require('../controllers/cm/cmPostDatedCheckController');
const cmTransactionController               = require('../controllers/cm/cmTransactionController');
const cmTransactionGlSetupController        = require('../controllers/cm/cmTransactionGlSetupController');

// cm_bank_account
router.get('/cm_bank_account',        cmBankAccountController.fetchRows);
router.get('/cm_bank_account/active', cmBankAccountController.fetchActiveRows);
router.get('/cm_bank_account/balances', cmMasterToolsController.fetchBankBalances);
router.get('/cm_bank_account/:id/summary', cmMasterToolsController.fetchBankSummary);
router.get('/cm_bank_account/:id',    cmBankAccountController.fetchRow);
router.post('/cm_bank_account',       cmBankAccountController.createRow);
router.put('/cm_bank_account/:id',    cmBankAccountController.updateRow);
router.delete('/cm_bank_account/:id', cmBankAccountController.deleteRow);

// cm_payment_method
router.get('/cm_payment_method',        cmPaymentMethodController.fetchRows);
router.get('/cm_payment_method/usage', cmMasterToolsController.fetchMethodUsage);
router.get('/cm_payment_method/:id/summary', cmMasterToolsController.fetchMethodSummary);
router.get('/cm_payment_method/:id',    cmPaymentMethodController.fetchRow);
router.post('/cm_payment_method',       cmPaymentMethodController.createRow);
router.put('/cm_payment_method/:id',    cmPaymentMethodController.updateRow);
router.delete('/cm_payment_method/:id', cmPaymentMethodController.deleteRow);

// cm_bank_file_format
router.get('/cm_bank_file_format',        cmBankFileFormatController.fetchRows);
router.post('/cm_bank_file_format/preview', cmMasterToolsController.previewBankFile);
router.get('/cm_bank_file_format/:id',    cmBankFileFormatController.fetchRow);
router.post('/cm_bank_file_format',       cmBankFileFormatController.addRow);
router.put('/cm_bank_file_format/:id',    cmBankFileFormatController.updateRow);
router.delete('/cm_bank_file_format/:id', cmBankFileFormatController.deleteRow);

// cm_checkbook
router.get('/cm_checkbook',        cmCheckbookController.fetchRows);
router.get('/cm_checkbook/account/:bankId/summary', cmMasterToolsController.fetchCheckbookAccountSummary);
router.get('/cm_checkbook/:id/checks', cmMasterToolsController.fetchCheckbookChecks);
router.get('/cm_checkbook/:id',    cmCheckbookController.fetchRow);
router.post('/cm_checkbook',       cmCheckbookController.createRow);
router.put('/cm_checkbook/:id',    cmCheckbookController.updateRow);
router.delete('/cm_checkbook/:id', cmCheckbookController.deleteRow);

// cm_check_print_config
router.get('/cm_check_print_config',        cmCheckPrintConfigController.fetchRows);
router.get('/cm_check_print_config/:id',    cmCheckPrintConfigController.fetchRow);
router.post('/cm_check_print_config',       cmCheckPrintConfigController.createRow);
router.put('/cm_check_print_config/:id',    cmCheckPrintConfigController.updateRow);
router.delete('/cm_check_print_config/:id', cmCheckPrintConfigController.deleteRow);

// cm_receipt
router.get('/cm_receipt',              cmReceiptController.fetchRows);
router.get('/cm_receipt/:id',          cmReceiptController.fetchRow);
router.put('/cm_receipt/:id/clear',    cmReceiptController.clearReceipt);
router.put('/cm_receipt/:id/unclear',  cmReceiptController.unclearReceipt);
router.put('/cm_receipt/:id/bounce',   cmReceiptController.bounceReceipt);
router.put('/cm_receipt/:id/void',     cmReceiptController.voidReceipt);

// cm_payment
router.get('/cm_payment',              cmPaymentController.fetchRows);
router.get('/cm_payment/:id',          cmPaymentController.fetchRow);
router.post('/cm_payment',             cmPaymentController.createPayment);
router.put('/cm_payment/:id/clear',    cmPaymentController.clearPayment);
router.put('/cm_payment/:id/unclear',  cmPaymentController.unclearPayment);
router.put('/cm_payment/:id/void',     cmPaymentController.voidPayment);

// cm_transaction — หน้าจอธุรกรรม CM รวม (10 รายรับ, 15 รายรับจาก AR, 20 รายจ่าย, 25 รายจ่ายจาก AP,
// 30 เติมเงินสดย่อย, 40 เบิกเงินสดย่อย, 50 โอนเงินระหว่างบัญชี, 70 ค่าธรรมเนียมธนาคาร, 90 ดอกเบี้ย)
router.get('/cm_transaction/open_vouchers',   cmTransactionController.fetchOpenVouchers);
router.get('/cm_transaction/my_pending',      cmTransactionController.fetchMyPending);
// ขออนุมัติ (20/30/40/50 ต้องอนุมัติก่อน Post) — Post เอกสารที่อนุมัติแล้วผ่าน /post
router.put('/cm_transaction/:id/submit',      cmTransactionController.submitTransaction);
router.put('/cm_transaction/:id/approve',     cmTransactionController.approveTransaction);
router.put('/cm_transaction/:id/reject',      cmTransactionController.rejectTransaction);
router.put('/cm_transaction/:id/post',        cmTransactionController.postTransaction);
router.get('/cm_transaction/receipt_view/:id', cmTransactionController.fetchReceiptView);
router.get('/cm_transaction/payment_view/:id', cmTransactionController.fetchPaymentView);
router.get('/cm_transaction/bank_balance/:bank_account_id', cmTransactionController.fetchBankBalance);
router.get('/cm_transaction',                 cmTransactionController.fetchRows);
router.get('/cm_transaction/:id',             cmTransactionController.fetchRow);
router.post('/cm_transaction',                cmTransactionController.createTransaction);
router.put('/cm_transaction/:id',             cmTransactionController.updateTransaction);
router.put('/cm_transaction/:id/void',        cmTransactionController.voidTransaction);
router.put('/cm_transaction/:id/reverse',     cmTransactionController.reverseTransaction);
router.delete('/cm_transaction/:id',          cmTransactionController.deleteTransaction);

// cm_transaction_gl_setup — ตั้งค่าบัญชี GL ต่อประเภทเอกสาร (คู่กับ cm_transaction ด้านบน)
router.get('/cm_transaction_gl_setup',           cmTransactionGlSetupController.fetchRows);
router.get('/cm_transaction_gl_setup/:doc_code/summary', makeUsageSummary('cm_transaction', 'cm_transaction_gl_setup'));
router.get('/cm_transaction_gl_setup/:doc_code', cmTransactionGlSetupController.fetchRow);
router.post('/cm_transaction_gl_setup/:doc_code', rejectHeaderAccounts, cmTransactionGlSetupController.upsertRow);

// cm_bank_statement
router.get('/cm_bank_statement',                          cmBankStatementController.fetchRows);
router.get('/cm_bank_statement/:id/lines',                cmBankStatementController.fetchLines);
router.get('/cm_bank_statement/:id',                      cmBankStatementController.fetchRow);
router.post('/cm_bank_statement',                         cmBankStatementController.createRow);
router.post('/cm_bank_statement/:id/lines',               cmBankStatementController.addLine);
router.put('/cm_bank_statement/:id',                      cmBankStatementController.updateRow);
router.put('/cm_bank_statement/:id/confirm',              cmBankStatementController.confirmRow);
router.put('/cm_bank_statement/:id/reverse',              cmBankStatementController.reverseRow);
router.put('/cm_bank_statement/:id/void',                 cmBankStatementController.voidRow);
router.put('/cm_bank_statement_line/:lineId',             cmBankStatementController.updateLine);
router.delete('/cm_bank_statement/:id',                   cmBankStatementController.deleteRow);
router.delete('/cm_bank_statement_line/:lineId',          cmBankStatementController.deleteLine);

// cm_bank_reconcile
router.get('/cm_reconcile/items',                               cmBankReconcileController.fetchItems);
router.post('/cm_reconcile/match',                              cmBankReconcileController.match);
router.put('/cm_reconcile/statement_line/:id/unreconcile',      cmBankReconcileController.unreconcileStatementLine);
router.post('/cm_reconcile/statement_line/:id/record_fee',      cmBankReconcileController.recordFee);

// cm_bank_fx_revaluation — preview/outstanding_currencies BEFORE /:id to avoid route conflict
router.get('/cm_bank_fx_revaluation/outstanding_currencies', cmBankFxRevaluationController.getOutstandingCurrencies);
router.post('/cm_bank_fx_revaluation/preview',    cmBankFxRevaluationController.previewLines);
router.get('/cm_bank_fx_revaluation',             cmBankFxRevaluationController.fetchRows);
router.get('/cm_bank_fx_revaluation/:id',         cmBankFxRevaluationController.fetchRow);
router.post('/cm_bank_fx_revaluation',            cmBankFxRevaluationController.createRow);
router.put('/cm_bank_fx_revaluation/:id',         cmBankFxRevaluationController.updateRow);
router.put('/cm_bank_fx_revaluation/:id/post',    cmBankFxRevaluationController.postRow);
router.put('/cm_bank_fx_revaluation/:id/void',    cmBankFxRevaluationController.voidRow);
router.put('/cm_bank_fx_revaluation/:id/reverse', cmBankFxRevaluationController.reverseRow);
router.delete('/cm_bank_fx_revaluation/:id',      cmBankFxRevaluationController.deleteRow);

// cm_report
router.get('/cm_report/cash_position',       cmReportController.getCashPosition);
router.get('/cm_report/bank_transactions',   cmReportController.getBankTransactions);
router.get('/cm_report/check_register',      cmReportController.getCheckRegister);
router.get('/cm_report/pending_drafts', require('../utils/cmReportFilter').getPendingDrafts); // รายงาน CM แบบใหม่ 2026-12-02


// cm_pre_close_check
router.get('/cm_pre_close_check/periods', cmPreCloseCheckController.fetchPeriods);
router.get('/cm_pre_close_check', cmPreCloseCheckController.runChecks);

// cm_reset_master — ล้างข้อมูลหลัก CM (ธุรกรรมล้างที่ /api/sa/system_reset)
router.get('/cm_reset_master/counts', cmResetController.getCounts);
router.delete('/cm_reset_master',       cmResetController.resetMasterData);

// cm_bank_gl_reconcile
router.get('/cm_bank_gl_reconcile', cmBankGlReconcileController.getReport);

// cm_dashboard
router.get('/cm_dashboard', cmDashboardController.getDashboard);

// cm_year_end
router.get('/cm_year_end',                      cmYearEndController.fetchRows);
router.get('/cm_year_end/readiness',             cmYearEndController.checkReadiness);
router.post('/cm_year_end/close',               cmYearEndController.closeYear);
router.put('/cm_year_end/:id/reopen',           cmYearEndController.reopenYear);

// cm_check_print
router.get('/cm_check_print/checks',                    cmCheckPrintController.getChecks);
router.get('/cm_check_print/config/:bank_account_id',   cmCheckPrintController.getPrintConfig);
router.get('/cm_check_print/log',                       cmCheckPrintController.getPrintLog);
router.post('/cm_check_print/log',                      cmCheckPrintController.logPrint);

// cm_bank_opening_balance
router.get('/cm_bank_opening_balance',                  cmBankOpeningBalanceController.fetchRows);
router.get('/cm_bank_opening_balance/:bank_account_id/detail', cmBankOpeningBalanceController.fetchDetail);
router.put('/cm_bank_opening_balance',                  cmBankOpeningBalanceController.upsertRow);
router.delete('/cm_bank_opening_balance/:bank_account_id', cmBankOpeningBalanceController.deleteRow);

// cm_fx_gain_loss_report
router.get('/cm_fx_gain_loss_report', cmFxGainLossReportController.getReport);

// cm_cash_flow_statement
router.get('/cm_cash_flow_statement', cmCashFlowStatementController.getStatement);

// cm_bank_file_export
router.get('/cm_bank_file_export/payments',  cmBankFileExportController.getPayments);
router.post('/cm_bank_file_export/generate', cmBankFileExportController.generateFile);
router.get('/cm_bank_file_export/logs',      cmBankFileExportController.getLogs);
router.get('/cm_bank_file_export/logs/:id',  cmBankFileExportController.getLog);


// cm_bank_statement_import
router.post('/cm_bank_statement_import', cmBankStatementImportController.importStatement);
router.post('/cm_bank_statement_import/check', cmBankStatementImportController.checkImport);
router.get('/cm_bank_statement_import/profile/:bank_account_id', cmBankStatementImportController.getProfile);
router.put('/cm_bank_statement_import/profile/:bank_account_id', cmBankStatementImportController.putProfile);

// cm_post_dated_check — summary BEFORE /:id
router.get('/cm_post_dated_check/summary',         cmPostDatedCheckController.getSummary);
router.get('/cm_post_dated_check',                  cmPostDatedCheckController.fetchRows);
router.get('/cm_post_dated_check/:id',              cmPostDatedCheckController.fetchRow);
router.post('/cm_post_dated_check/bulk_deposit',    cmPostDatedCheckController.bulkDeposit);
router.post('/cm_post_dated_check',                 cmPostDatedCheckController.createRow);
router.post('/cm_post_dated_check/:id/replace',     cmPostDatedCheckController.replaceCheck);
router.put('/cm_post_dated_check/:id',              cmPostDatedCheckController.updateRow);
router.put('/cm_post_dated_check/:id/present',      cmPostDatedCheckController.presentCheck);
router.put('/cm_post_dated_check/:id/clear',        cmPostDatedCheckController.clearCheck);
router.put('/cm_post_dated_check/:id/return',       cmPostDatedCheckController.returnCheck);
router.put('/cm_post_dated_check/:id/cancel',       cmPostDatedCheckController.cancelCheck);
router.put('/cm_post_dated_check/:id/revert',       cmPostDatedCheckController.revertCheck);
router.delete('/cm_post_dated_check/:id',           cmPostDatedCheckController.deleteRow);


module.exports = router;
