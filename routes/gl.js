// routes/gl.js
const express = require('express');
const router = express.Router();
const glAccountController = require('../controllers/gl/glAccountController');
const glAccountToolsController = require('../controllers/gl/glAccountToolsController');
const glAccountImportController = require('../controllers/gl/glAccountImportController');
const glOpeningBalanceImportController = require('../controllers/gl/glOpeningBalanceImportController');
const glEntryController = require('../controllers/gl/glEntryController');
const glFinancialReportEngineController = require('../controllers/gl/glFinancialReportEngineController');
const glGeneralLedgerReportController = require('../controllers/gl/glGeneralLedgerReportController');
const glPeriodController = require('../controllers/gl/glPeriodController');
const glPeriodToolsController = require('../controllers/gl/glPeriodToolsController');
const glTrialBalanceReportController = require('../controllers/gl/glTrialBalanceReportController');
const glFinancialReportBuilderController = require('../controllers/gl/glFinancialReportBuilderController');
const glFinancialReportTransferController = require('../controllers/gl/glFinancialReportTransferController');
const glClosingConfigController = require('../controllers/gl/glClosingConfigController');
const glAdjustingTemplateController = require('../controllers/gl/glAdjustingTemplateController');
const glYearEndClosingController = require('../controllers/gl/glYearEndClosingController');
const glBalanceSheetController = require('../controllers/gl/glBalanceSheetController');
const glIncomeStatementController = require('../controllers/gl/glIncomeStatementController');
const glDailyTransactionController = require('../controllers/gl/glDailyTransactionController');
const glDimensionTypeController = require('../controllers/gl/glDimensionTypeController');
const glDimensionValueController = require('../controllers/gl/glDimensionValueController');
const glDimensionToolsController = require('../controllers/gl/glDimensionToolsController');
const glResetController = require('../controllers/gl/glResetController');

// กำหนดที่เก็บไฟล์ชั่วคราวสำหรับอัปโหลด
const multer = require('multer');
const fileUpload = multer({ dest: 'public/gl/' });

// Router สำหรับจัดการข้อมูลบัญชีแยกประเภท
router.get('/gl_account', glAccountController.fetchRows);
router.get('/gl_account/all', glAccountController.fetchAllRows);
router.get('/gl_account/control_account', glAccountController.fetchRowsControlAccount);
// หน้าจอผังบัญชีแบบใหม่ (2026-11-28): ยอดบนต้นไม้, สรุปบัญชี (ยอดรายงวด + ที่ตั้งค่าใช้บัญชี), ลากย้ายใต้หัวบัญชี
router.get('/gl_account/balances', glAccountToolsController.fetchBalances);
router.get('/gl_account/usage_all', glAccountToolsController.fetchUsageAll);
router.get('/gl_account/:id/summary', glAccountToolsController.fetchSummary);
router.put('/gl_account/:id/move', glAccountToolsController.moveNode);
router.post('/gl_account', glAccountController.addRow);
router.put('/gl_account/:id', glAccountController.updateRow);
router.delete('/gl_account/:id', glAccountController.deleteRow);
router.delete('/gl_account', glAccountController.deleteRows);
router.post('/gl_account/import', fileUpload.single('excelFile'), glAccountController.importDataExcel);
router.get('/gl_account/export', glAccountController.exportDataExcel);

// Import ผังบัญชีจาก spreadsheet (template/validate/confirm)
router.get('/gl_account/import/template', glAccountImportController.getTemplate);
router.get('/gl_account/import/template/download', glAccountImportController.downloadTemplate);
router.post('/gl_account/import/validate', glAccountImportController.validateFile);
router.post('/gl_account/import/confirm', glAccountImportController.confirmImport);

// Import ยอดบัญชียกมา (Opening Balance) จาก spreadsheet 2 sheets: header / detail
router.get('/gl_opening_balance/import/template', glOpeningBalanceImportController.getTemplate);
router.get('/gl_opening_balance/import/template/download', glOpeningBalanceImportController.downloadTemplate);
router.post('/gl_opening_balance/import/validate', glOpeningBalanceImportController.validateFile);
router.post('/gl_opening_balance/import/confirm', glOpeningBalanceImportController.confirmImport);

// // Router สำหรับจัดการข้อมูลรายการบัญชี
// router.get('/gl_entry', glEntryController.fetchRows);
// router.post('/gl_entry', glEntryController.addRow);
// router.put('/gl_entry/:id', glEntryController.updateRow);
// router.delete('/gl_entry/:id', glEntryController.deleteRow);
// router.delete('/gl_entry', glEntryController.deleteRows);
router.get('/gl_entry', glEntryController.getTransactions);
router.get('/gl_entry/:id', glEntryController.getTransactionById);
router.post('/gl_entry', glEntryController.createTransaction);
router.put('/gl_entry/:id', glEntryController.updateTransaction);
router.delete('/gl_entry/:id', glEntryController.deleteTransaction);
router.post('/gl_entry/reverse/:id', glEntryController.reverseTransaction);
// Developer-only: reset GL master data (ธุรกรรมล้างที่ /api/sa/system_reset)
router.get('/gl_reset_master/counts', glResetController.getCounts);
router.delete('/gl_reset_master', glResetController.resetMasterData);
// Router สำหรับสร้างรายงานทางการเงิน (Financial Report Engine)
router.get('/gl_financial_report_master_list', glFinancialReportEngineController.getReportMasterList);
router.post('/gl_financial_report_engine', glFinancialReportEngineController.generateFinancialReport);
// Router สำหรับจัดการข้อมูลรายงาน General Ledger (GL Report)
router.get('/gl_general_ledger', glGeneralLedgerReportController.getGeneralLedgerTransactions);
router.get('/gl_report_beginning_balance', glGeneralLedgerReportController.getReportBeginningBalance);
// Router สำหรับจัดการปีงบประมาณและรอบบัญชี
router.get('/gl_fiscal_year', glPeriodController.fetchHeaderRows);
// หน้าจอปีบัญชีแบบใหม่ (2026-11-28): เอกสาร Draft ต่องวด/โมดูล + สร้างปีบัญชีถัดไป
router.post('/gl_fiscal_year/next', glPeriodToolsController.createNextYear);
router.get('/gl_fiscal_year/:id/summary', glPeriodToolsController.fetchYearSummary);
router.get('/gl_fiscal_year/:id', glPeriodController.fetchHeaderRowById);
router.post('/gl_fiscal_year', glPeriodController.addHeaderRow);
router.put('/gl_fiscal_year/:id', glPeriodController.updateHeaderRow);
router.delete('/gl_fiscal_year/:id', glPeriodController.deleteHeaderRow);
router.get('/gl_fiscal_year/:fyId/gl_posting_period', glPeriodController.fetchDetailRows);
// POST สำหรับสร้างรอบบัญชีเดี่ยว (เช่น รอบที่ 13)
router.post('/gl_posting_period', glPeriodController.addDetailRow); 
// PUT สำหรับแก้ไขรายละเอียดรอบบัญชี (ชื่อ, วันที่เริ่มต้น/สิ้นสุด)
router.put('/gl_posting_period/:id', glPeriodController.updateDetailRow); 
// PUT สำหรับอัปเดตสถานะรอบบัญชี (ใช้สำหรับปิดรอบบัญชี)
router.put('/gl_posting_period/:id/status', glPeriodController.updateStatusDetailRow);
router.delete('/gl_posting_period/:id', glPeriodController.deleteDetailRow);
router.get('/gl_posting_period/open', glPeriodController.fetchOpenGlPeriods);
router.get('/gl_posting_period/cm_check', glPeriodController.getCmStatusForDate);
router.post('/gl_posting_period/verify_close_approver', glPeriodController.verifyCloseApprover);
// ขั้นตอนขออนุมัติปิดงวดบัญชี GL (irreversible จึงต้องผ่านผู้อนุมัติ)
router.post('/gl_posting_period/:id/request_close', glPeriodController.requestClose);
router.get('/gl_period_close_request/my_pending', glPeriodController.fetchMyPendingCloseRequests);
router.post('/gl_period_close_request/:id/approve', glPeriodController.approveCloseRequest);
router.post('/gl_period_close_request/:id/reject', glPeriodController.rejectCloseRequest);
router.post('/gl_period_close_request/:id/cancel', glPeriodController.cancelCloseRequest);
// Router สำหรับจัดการข้อมูลรายงาน Trial Balance
router.get('/gl_trial_balance', glTrialBalanceReportController.getTrialBalance);
// รายการบัญชีที่ยังเป็นร่างในช่วงงวด/สาขาของรายงาน (ทุกรายงาน GL)
router.get('/gl_report/pending_drafts', require('../utils/glReportRange').getPendingDrafts);
// Router สำหรับรายงานงบดุล (Balance Sheet)
router.get('/gl_balance_sheet', glBalanceSheetController.getBalanceSheet);
// Router สำหรับรายงานงบกำไรขาดทุน (Income Statement)
router.get('/gl_income_statement', glIncomeStatementController.getIncomeStatement);
// Router สำหรับรายงานบันทึกรายการบัญชี (Daily Transaction)
router.get('/gl_daily_transaction/doc_types', glDailyTransactionController.getDocTypes);
router.get('/gl_daily_transaction', glDailyTransactionController.getDailyTransactions);

// Router สำหรับออกแบบงบการเงิน (Financial Report Builder)
router.get('/gl_fin_report', glFinancialReportBuilderController.getReports);
router.post('/gl_fin_report', glFinancialReportBuilderController.createReport);
router.put('/gl_fin_report/:id', glFinancialReportBuilderController.updateReport);
router.delete('/gl_fin_report/:id', glFinancialReportBuilderController.deleteReport);
router.get('/gl_fin_report/:id/account_mapping', glFinancialReportBuilderController.getAccountMapping);
router.put('/gl_fin_report/:id/reorder_rows', glFinancialReportBuilderController.reorderRows);
router.put('/gl_fin_report/:id/reorder_cols', glFinancialReportBuilderController.reorderReportCols);
router.get('/gl_fin_report/:id/export', glFinancialReportTransferController.exportReport);
router.post('/gl_fin_report_import', glFinancialReportTransferController.importReport);
router.get('/gl_fin_report_templates', glFinancialReportTransferController.listTemplates);

router.get('/gl_fin_report_row/:report_id', glFinancialReportBuilderController.getRows);
router.post('/gl_fin_report_row', glFinancialReportBuilderController.createRow);
router.put('/gl_fin_report_row/:id', glFinancialReportBuilderController.updateRow);
router.delete('/gl_fin_report_row/:id', glFinancialReportBuilderController.deleteRow);

router.post('/gl_fin_report_column', glFinancialReportBuilderController.createColumn);
router.put('/gl_fin_report_column/:id', glFinancialReportBuilderController.updateColumn);
router.delete('/gl_fin_report_column/:id', glFinancialReportBuilderController.deleteColumn);

router.get('/gl_fin_report_col/:report_id', glFinancialReportBuilderController.getReportCols);
router.post('/gl_fin_report_col', glFinancialReportBuilderController.createReportCol);
router.put('/gl_fin_report_col/:id', glFinancialReportBuilderController.updateReportCol);
router.delete('/gl_fin_report_col/:id', glFinancialReportBuilderController.deleteReportCol);

// Router สำหรับ GL Dimension Framework
router.get('/gl_dimension_type/active', glDimensionTypeController.fetchActiveRows);
// หน้าจอประเภทมิติแบบใหม่ (2026-11-28): ตัวเลขต่อช่องบนการ์ดซ้าย + สรุปของช่องที่เลือก
router.get('/gl_dimension_type/usage', glDimensionToolsController.fetchTypeUsage);
router.get('/gl_dimension_type/:slot_no/summary', glDimensionToolsController.fetchTypeSummary);
router.get('/gl_dimension_type', glDimensionTypeController.fetchRows);
router.get('/gl_dimension_type/:slot_no', glDimensionTypeController.fetchRow);
router.post('/gl_dimension_type', glDimensionTypeController.upsert);

router.get('/gl_dimension_value', glDimensionValueController.fetchRows);
// หน้าจอค่ามิติแบบต้นไม้ (2026-11-28): จำนวนบรรทัดต่อค่า, สรุปค่า (รวมค่าย่อย), ลากย้ายระดับ
router.get('/gl_dimension_value/usage', glDimensionToolsController.fetchValueUsage);
router.get('/gl_dimension_value/:id/summary', glDimensionToolsController.fetchValueSummary);
router.put('/gl_dimension_value/:id/move', glDimensionToolsController.moveValue);
router.get('/gl_dimension_value/:id', glDimensionValueController.fetchRow);
router.post('/gl_dimension_value', glDimensionValueController.addRow);
router.put('/gl_dimension_value/:id', glDimensionValueController.updateRow);
router.delete('/gl_dimension_value/:id', glDimensionValueController.deleteRow);

// Year-End Closing Config
router.get('/gl_closing_config/summary', glClosingConfigController.fetchSummary); // หน้าจอตั้งค่าปิดบัญชีแบบใหม่ 2026-11-28
router.get('/gl_closing_config', glClosingConfigController.getConfig);
router.post('/gl_closing_config', glClosingConfigController.saveConfig);

// Adjusting Templates
router.get('/gl_adjusting_template', glAdjustingTemplateController.fetchRows);
router.post('/gl_adjusting_template', glAdjustingTemplateController.addRow);
router.put('/gl_adjusting_template/:id', glAdjustingTemplateController.updateRow);
router.delete('/gl_adjusting_template/:id', glAdjustingTemplateController.deleteRow);

// Year-End Closing Wizard
router.get('/gl_year_end_closing_list', glYearEndClosingController.listClosings); // หน้าจอปิดบัญชีแบบใหม่ 2026-12-01
router.post('/gl_year_end_closing/:id/undo/:step', glYearEndClosingController.undoStep);
router.get('/gl_year_end_closing/:fiscalYearId', glYearEndClosingController.getOrInitClosing);
router.post('/gl_year_end_closing/:id/step1', glYearEndClosingController.runStep1);
router.post('/gl_year_end_closing/:id/step2/confirm', glYearEndClosingController.confirmStep2);
router.get('/gl_year_end_closing/:id/step3/preview', glYearEndClosingController.previewStep3);
router.post('/gl_year_end_closing/:id/step3/confirm', glYearEndClosingController.confirmStep3);
router.get('/gl_year_end_closing/:id/step4/preview', glYearEndClosingController.previewStep4);
router.post('/gl_year_end_closing/:id/step4/confirm', glYearEndClosingController.confirmStep4);
router.get('/gl_year_end_closing/:id/step5/preview', glYearEndClosingController.previewStep5);
router.post('/gl_year_end_closing/:id/step5/confirm', glYearEndClosingController.confirmStep5);
router.post('/gl_year_end_closing/:id/step6/confirm', glYearEndClosingController.confirmStep6);

module.exports = router;
