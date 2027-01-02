// routes/im.js — Inventory Management
const express = require('express');
const { rejectHeaderAccounts } = require('../utils/glAccountGuard');
const router = express.Router();
const imItemCategoryController = require('../controllers/im/imItemCategoryController');
const imItemController         = require('../controllers/im/imItemController');
const imItemRunningController  = require('../controllers/im/imItemRunningController');
const imUomController          = require('../controllers/im/imUomController');
const imUomStdConvController   = require('../controllers/im/imUomStandardConversionController');
const imWarehouseController    = require('../controllers/im/imWarehouseController');
const imPriceListController    = require('../controllers/im/imPriceListController');
const imPriceGroupController   = require('../controllers/im/imPriceGroupController');
const imPriceChangeController  = require('../controllers/im/imPriceChangeController');
const imPriceChangeReportController = require('../controllers/im/imPriceChangeReportController');
const imGlAccountSetupController = require('../controllers/im/imGlAccountSetupController');
const imItemImportController   = require('../controllers/im/imItemImportController');
const imLocationController     = require('../controllers/im/imLocationController');
const imLocationImportController = require('../controllers/im/imLocationImportController');
const imStockBalanceController = require('../controllers/im/imStockBalanceController');
const imLotController = require('../controllers/im/imLotController');
const imSerialController = require('../controllers/im/imSerialController');
const imLotReportController = require('../controllers/im/imLotReportController');
const imStockLayerController   = require('../controllers/im/imStockLayerController');
const imTransactionController  = require('../controllers/im/imTransactionController');
const imStockCountController   = require('../controllers/im/imStockCountController');
const imStockCountRunningController = require('../controllers/im/imStockCountRunningController');
const imOpeningBalanceImportController = require('../controllers/im/imOpeningBalanceImportController');
const imAccountingSettingController = require('../controllers/im/imAccountingSettingController');
const imPeriodClosingController = require('../controllers/im/imPeriodClosingController');
const imPrintFormController    = require('../controllers/im/imPrintFormController');
const imGrBillingReportController = require('../controllers/im/imGrBillingReportController');
const imDlnBillingReportController = require('../controllers/im/imDlnBillingReportController');
const imResetController        = require('../controllers/im/imResetController');
const imTransactionReportController = require('../controllers/im/imTransactionReportController');
const imReportController = require('../controllers/im/imReportController');
const imItemTransactionReportController = require('../controllers/im/imItemTransactionReportController');
const imStockMovementReportController = require('../controllers/im/imStockMovementReportController');
const imStockBalanceByItemReportController = require('../controllers/im/imStockBalanceByItemReportController');
const imStockAgingReportController = require('../controllers/im/imStockAgingReportController');
const imConsignmentSettlementController = require('../controllers/im/imConsignmentSettlementController');

// im_gl_account_setup (per doc-type GL fallback, for the future im_transaction module)
router.get('/im_gl_account_setup',           imGlAccountSetupController.fetchRows);
router.get('/im_gl_account_setup/:doc_code/summary', imGlAccountSetupController.fetchSummary);
router.get('/im_gl_account_setup/:doc_code', imGlAccountSetupController.fetchRow);
router.post('/im_gl_account_setup/:doc_code', rejectHeaderAccounts, imGlAccountSetupController.upsertRow);

// im_price_list (im_price_list + im_price_list_detail)
router.get('/im_price_list',                     imPriceListController.fetchRows);
// เครื่องมือหน้าจอตารางราคา (นำเข้าราคา / สินค้าที่ยังไม่มีราคา) — ต้องมาก่อน /:id
const imPriceListToolsController = require('../controllers/im/imPriceListToolsController');
router.get('/im_price_list/import/template/download', imPriceListToolsController.downloadTemplate);
router.post('/im_price_list/import/parse',            imPriceListToolsController.parseFile);
router.get('/im_price_list/:id/missing_items',        imPriceListToolsController.fetchMissingItems);
router.get('/im_price_list/resolve_price',       imPriceListController.resolvePriceHandler); // ต้องมาก่อน /:id ด้านล่าง ไม่งั้น "resolve_price" จะถูกจับเป็นค่า :id
router.get('/im_price_list/:id',                 imPriceListController.fetchRow);
router.get('/im_price_list_detail/by_item/:itemId', imPriceListController.fetchByItem);
router.post('/im_price_list',                    imPriceListController.addRow);
router.put('/im_price_list/:id',                 imPriceListController.updateRow);
router.delete('/im_price_list/:id',               imPriceListController.deleteRow);

// im_price_change (ธุรกรรมเปลี่ยนแปลงราคา — Draft -> Pending -> Approved, กิ่ง Void แยกจาก Draft/Pending)
router.get('/im_price_change/preview_lines',     imPriceChangeController.previewLines); // ต้องมาก่อน /:id ด้านล่าง
router.get('/im_price_change/my_pending',        imPriceChangeController.fetchMyPending); // ต้องมาก่อน /:id
router.get('/im_price_change',                   imPriceChangeController.fetchRows);
router.get('/im_price_change/:id',               imPriceChangeController.fetchRow);
router.post('/im_price_change',                  imPriceChangeController.addRow);
router.put('/im_price_change/:id',               imPriceChangeController.updateHeader);
router.put('/im_price_change/:id/submit',        imPriceChangeController.submitChange);
router.put('/im_price_change/:id/approve',       imPriceChangeController.approveChange);
router.put('/im_price_change/:id/reject',        imPriceChangeController.rejectChange);
router.put('/im_price_change/:id/void',          imPriceChangeController.voidChange);
router.put('/im_price_change/:id/reverse',       imPriceChangeController.reverseChange);
router.delete('/im_price_change/:id',            imPriceChangeController.deleteChange);

// im_price_change_report (รายงานตรวจเช็คการเปลี่ยนแปลงราคา — อ่านอย่างเดียว)
router.get('/im_price_change_report/categories', imPriceChangeReportController.fetchCategories); // ต้องมาก่อน endpoint หลัก
router.get('/im_price_change_report/items',      imPriceChangeReportController.searchItems);
router.get('/im_price_change_report',            imPriceChangeReportController.fetchReport);

// im_warehouse
router.get('/im_warehouse',        imWarehouseController.fetchRows);
router.get('/im_warehouse/active', imWarehouseController.fetchActiveRows);
router.get('/im_warehouse/:id/summary', require('../controllers/im/imWarehouseSummaryController').fetchSummary);
router.get('/im_warehouse/:id',    imWarehouseController.fetchRow);
router.post('/im_warehouse',       imWarehouseController.addRow);
router.put('/im_warehouse/:id',    imWarehouseController.updateRow);
router.delete('/im_warehouse/:id', imWarehouseController.deleteRow);

// im_location (ผังตำแหน่งจัดเก็บ — โซน/แถว/ช่องเก็บ ต่อคลังสินค้า)
router.get('/im_location',        imLocationController.fetchRows);
router.get('/im_location/active', imLocationController.fetchActiveRows);
router.get('/im_location/:id/summary', require('../controllers/im/imLocationToolsController').fetchSummary);
router.put('/im_location/:id/move',    require('../controllers/im/imLocationToolsController').moveNode);
router.get('/im_location/:id',    imLocationController.fetchRow);
router.post('/im_location',       imLocationController.addRow);
router.put('/im_location/:id',    imLocationController.updateRow);
router.delete('/im_location/:id', imLocationController.deleteRow);

// im_location import
router.get('/im_location/import/template',          imLocationImportController.getTemplate);
router.get('/im_location/import/template/download', imLocationImportController.downloadTemplate);
router.post('/im_location/import/validate',         imLocationImportController.validateFile);
router.post('/im_location/import/confirm',          imLocationImportController.confirmImport);

// im_stock_balance / im_stock_layer (sub-ledger — อ่านอย่างเดียว เขียนโดยการ Post ใบนับสต็อกเท่านั้น)
router.get('/im_stock_balance', imStockBalanceController.fetchRows);
// ทะเบียนล็อต (ImLotScreen) — ล็อตสร้างอัตโนมัติตอนรับเข้า หน้านี้แก้วันหมดอายุ/สถานะ
router.get('/im_lot', imLotController.fetchRows);
router.get('/im_lot/available', imLotController.fetchAvailable); // ก่อน /:id
router.get('/im_lot/:id', imLotController.fetchRow);
router.put('/im_lot/:id', imLotController.updateRow);
// ทะเบียนซีเรียล (ImSerialScreen) — อ่านอย่างเดียว สถานะเปลี่ยนตอน Post เอกสาร
router.get('/im_serial', imSerialController.fetchRows);
router.get('/im_serial/available', imSerialController.fetchAvailable);
router.get('/im_serial/:id', imSerialController.fetchRow);
// รายงานล็อต/ซีเรียล (lot/serial ขั้นที่ 4)
router.get('/im_lot_expiry_report', imLotReportController.getExpiryReport);
router.get('/im_lot_trace_report', imLotReportController.getTraceReport);
router.get('/im_stock_layer',   imStockLayerController.fetchRows);

// im_transaction (v1: doc_code='AJS' — ตั้งยอดสินค้าด้วยการนับสต็อค; ISS/TRF/GRN/DLN family เพิ่มทีหลังในหน้าจอเดียวกัน)
router.get('/im_transaction/system_qty', imTransactionController.fetchSystemQty);
router.post('/im_transaction/gl_accounts', imTransactionController.fetchGlAccounts); // บัญชีต่อสินค้าสำหรับตัวอย่างรายการบัญชี
router.get('/im_transaction/returnable_docs', imTransactionController.fetchReturnableDocs);
router.get('/im_transaction/ref_dims', imTransactionController.fetchRefDims); // มิติของใบสั่งซื้อ/ใบสั่งขาย/ใบสั่งผลิตที่อ้างอิง
router.get('/im_transaction/gr_billing_report', imGrBillingReportController.getGrBillingReport);
router.get('/im_transaction/dln_billing_report', imDlnBillingReportController.getDlnBillingReport);
router.get('/im_report/items', imReportController.getItems);
router.get('/im_report/pending_drafts', imReportController.getPendingDrafts);
router.get('/im_transaction_report', imTransactionReportController.getTransactionReport);
router.get('/im_item_transaction_report', imItemTransactionReportController.getItemTransactionReport);
router.get('/im_stock_movement_report', imStockMovementReportController.getStockMovementReport);
// วิเคราะห์ต้นทุนสินค้า ระยะ A (อ่านอย่างเดียว) — controllers/im/imCostAnalysisController.js
router.get('/im_cost_recon', require('../controllers/im/imCostAnalysisController').fetchCostRecon);
router.get('/im_cost_variance', require('../controllers/im/imCostAnalysisController').fetchCostVariance);
router.get('/im_cost_health', require('../controllers/im/imCostAnalysisController').fetchCostHealth);
// ใบปรับมูลค่าสินค้า (ต้นทุน B1) — Draft → Submitted → Approved → Posted · ถอย/ยกเลิก/ลบ (controllers/im/imCostAdjController.js)
router.get('/im_cost_adj/my_pending', require('../controllers/im/imCostAdjController').fetchMyPending); // ต้องมาก่อน /:id
router.get('/im_cost_adj/item_costs', require('../controllers/im/imCostAdjController').fetchItemCosts);
router.get('/im_cost_adj/docs', require('../controllers/im/imCostAdjController').fetchDocs);
router.get('/im_cost_adj/docs/:id', require('../controllers/im/imCostAdjController').fetchDoc);
router.post('/im_cost_adj/docs', require('../controllers/im/imCostAdjController').createDoc);
router.put('/im_cost_adj/docs/:id', require('../controllers/im/imCostAdjController').updateDoc);
router.put('/im_cost_adj/docs/:id/submit', require('../controllers/im/imCostAdjController').submitDoc);
router.put('/im_cost_adj/docs/:id/approve', require('../controllers/im/imCostAdjController').approveDoc);
router.put('/im_cost_adj/docs/:id/reject', require('../controllers/im/imCostAdjController').rejectDoc);
router.post('/im_cost_adj/docs/:id/preview', require('../controllers/im/imCostAdjController').previewJournal);
router.put('/im_cost_adj/docs/:id/post', require('../controllers/im/imCostAdjController').postDoc);
router.put('/im_cost_adj/docs/:id/reverse', require('../controllers/im/imCostAdjController').reverseDoc);
router.put('/im_cost_adj/docs/:id/void', require('../controllers/im/imCostAdjController').voidDoc);
router.delete('/im_cost_adj/docs/:id', require('../controllers/im/imCostAdjController').deleteDoc);
// ใบปันต้นทุนแฝง (ต้นทุน B2) — controllers/im/imLandedCostController.js
// ใบปรับต้นทุนมาตรฐาน (ต้นทุน B5) — imStdCostController.js
router.get('/im_recost/my_pending', require('../controllers/im/imRecostController').fetchMyPending); // ต้องมาก่อน /:id
router.get('/im_recost/backdated', require('../controllers/im/imRecostController').fetchBackdated);
router.post('/im_recost/propose', require('../controllers/im/imRecostController').propose);
router.get('/im_recost/docs', require('../controllers/im/imRecostController').fetchDocs);
router.get('/im_recost/docs/:id', require('../controllers/im/imRecostController').fetchDoc);
router.post('/im_recost/docs', require('../controllers/im/imRecostController').createDoc);
router.put('/im_recost/docs/:id', require('../controllers/im/imRecostController').updateDoc);
router.put('/im_recost/docs/:id/submit', require('../controllers/im/imRecostController').submitDoc);
router.put('/im_recost/docs/:id/approve', require('../controllers/im/imRecostController').approveDoc);
router.put('/im_recost/docs/:id/reject', require('../controllers/im/imRecostController').rejectDoc);
router.post('/im_recost/docs/:id/preview', require('../controllers/im/imRecostController').previewJournal);
router.put('/im_recost/docs/:id/post', require('../controllers/im/imRecostController').postDoc);
router.put('/im_recost/docs/:id/reverse', require('../controllers/im/imRecostController').reverseDoc);
router.put('/im_recost/docs/:id/void', require('../controllers/im/imRecostController').voidDoc);
router.delete('/im_recost/docs/:id', require('../controllers/im/imRecostController').deleteDoc);
router.get('/im_std_cost/my_pending', require('../controllers/im/imStdCostController').fetchMyPending); // ต้องมาก่อน /:id
router.get('/im_std_cost/item_info', require('../controllers/im/imStdCostController').fetchItemInfo);
router.get('/im_std_cost/docs', require('../controllers/im/imStdCostController').fetchDocs);
router.get('/im_std_cost/docs/:id', require('../controllers/im/imStdCostController').fetchDoc);
router.post('/im_std_cost/docs', require('../controllers/im/imStdCostController').createDoc);
router.put('/im_std_cost/docs/:id', require('../controllers/im/imStdCostController').updateDoc);
router.put('/im_std_cost/docs/:id/submit', require('../controllers/im/imStdCostController').submitDoc);
router.put('/im_std_cost/docs/:id/approve', require('../controllers/im/imStdCostController').approveDoc);
router.put('/im_std_cost/docs/:id/reject', require('../controllers/im/imStdCostController').rejectDoc);
router.post('/im_std_cost/docs/:id/preview', require('../controllers/im/imStdCostController').previewJournal);
router.put('/im_std_cost/docs/:id/post', require('../controllers/im/imStdCostController').postDoc);
router.put('/im_std_cost/docs/:id/reverse', require('../controllers/im/imStdCostController').reverseDoc);
router.put('/im_std_cost/docs/:id/void', require('../controllers/im/imStdCostController').voidDoc);
router.delete('/im_std_cost/docs/:id', require('../controllers/im/imStdCostController').deleteDoc);
// ใบทบทวนค่าเผื่อสินค้าลดมูลค่า (ต้นทุน B4) — imNrvController.js
router.get('/im_nrv/my_pending', require('../controllers/im/imNrvController').fetchMyPending); // ต้องมาก่อน /:id
router.get('/im_nrv/balance', require('../controllers/im/imNrvController').fetchBalance);
router.post('/im_nrv/propose', require('../controllers/im/imNrvController').fetchProposal);
router.get('/im_nrv/docs', require('../controllers/im/imNrvController').fetchDocs);
router.get('/im_nrv/docs/:id', require('../controllers/im/imNrvController').fetchDoc);
router.post('/im_nrv/docs', require('../controllers/im/imNrvController').createDoc);
router.put('/im_nrv/docs/:id', require('../controllers/im/imNrvController').updateDoc);
router.put('/im_nrv/docs/:id/submit', require('../controllers/im/imNrvController').submitDoc);
router.put('/im_nrv/docs/:id/approve', require('../controllers/im/imNrvController').approveDoc);
router.put('/im_nrv/docs/:id/reject', require('../controllers/im/imNrvController').rejectDoc);
router.post('/im_nrv/docs/:id/preview', require('../controllers/im/imNrvController').previewJournal);
router.put('/im_nrv/docs/:id/post', require('../controllers/im/imNrvController').postDoc);
router.put('/im_nrv/docs/:id/reverse', require('../controllers/im/imNrvController').reverseDoc);
router.put('/im_nrv/docs/:id/void', require('../controllers/im/imNrvController').voidDoc);
router.delete('/im_nrv/docs/:id', require('../controllers/im/imNrvController').deleteDoc);
router.get('/im_landed_cost/my_pending', require('../controllers/im/imLandedCostController').fetchMyPending); // ต้องมาก่อน /:id
router.get('/im_landed_cost/ap_charges', require('../controllers/im/imLandedCostController').fetchApCharges);
router.get('/im_landed_cost/receipts', require('../controllers/im/imLandedCostController').fetchReceipts);
router.get('/im_landed_cost/receipt_lines', require('../controllers/im/imLandedCostController').fetchReceiptLines);
router.get('/im_landed_cost/docs', require('../controllers/im/imLandedCostController').fetchDocs);
router.get('/im_landed_cost/docs/:id', require('../controllers/im/imLandedCostController').fetchDoc);
router.post('/im_landed_cost/docs', require('../controllers/im/imLandedCostController').createDoc);
router.put('/im_landed_cost/docs/:id', require('../controllers/im/imLandedCostController').updateDoc);
router.put('/im_landed_cost/docs/:id/submit', require('../controllers/im/imLandedCostController').submitDoc);
router.put('/im_landed_cost/docs/:id/approve', require('../controllers/im/imLandedCostController').approveDoc);
router.put('/im_landed_cost/docs/:id/reject', require('../controllers/im/imLandedCostController').rejectDoc);
router.post('/im_landed_cost/docs/:id/preview', require('../controllers/im/imLandedCostController').previewJournal);
router.put('/im_landed_cost/docs/:id/post', require('../controllers/im/imLandedCostController').postDoc);
router.put('/im_landed_cost/docs/:id/reverse', require('../controllers/im/imLandedCostController').reverseDoc);
router.put('/im_landed_cost/docs/:id/void', require('../controllers/im/imLandedCostController').voidDoc);
router.delete('/im_landed_cost/docs/:id', require('../controllers/im/imLandedCostController').deleteDoc);
router.get('/im_stock_balance_by_item_report', imStockBalanceByItemReportController.getStockBalanceByItemReport);
router.get('/im_stock_aging_report', imStockAgingReportController.getStockAgingReport);
router.get('/im_consignment_settlement/pending', imConsignmentSettlementController.fetchPending);
router.get('/im_consignment_settlement/vendors', imConsignmentSettlementController.fetchVendors);
router.get('/im_consignment_settlement/stock', imConsignmentSettlementController.fetchStock);
router.get('/im_consignment_settlement/returns', imConsignmentSettlementController.fetchReturns);
router.get('/im_consignment_settlement/return_doc_types', imConsignmentSettlementController.fetchReturnDocTypes);
router.post('/im_consignment_settlement/preview', imConsignmentSettlementController.previewSettlement);
router.post('/im_consignment_settlement/return', imConsignmentSettlementController.createReturn);
router.get('/im_consignment_settlement/ap_doc_types', imConsignmentSettlementController.fetchApDocTypes);
router.post('/im_consignment_settlement', imConsignmentSettlementController.postSettlement);
router.get('/im_consignment_settlement', imConsignmentSettlementController.fetchSettled);
router.put('/im_consignment_settlement/:id/void', imConsignmentSettlementController.voidSettlement);
router.put('/im_consignment_settlement/:id/reverse', imConsignmentSettlementController.reverseSettlement);
router.put('/im_consignment_settlement/:id/post', imConsignmentSettlementController.repostSettlement);
router.delete('/im_consignment_settlement/:id', imConsignmentSettlementController.deleteSettlement);
// ขออนุมัติเกินวงเงินเครดิต (utils/creditCheck.js)
const imCredit = require('../controllers/sa/creditApprovalController').makeCreditHandlers('IM');
router.get('/im_transaction/credit_info', imCredit.creditInfo);
router.get('/im_transaction/credit_my_pending', imCredit.myPending);
router.put('/im_transaction/:id/credit_request', imCredit.request);
router.put('/im_transaction/:id/credit_approve', imCredit.approve);
router.put('/im_transaction/:id/credit_reject', imCredit.reject);
router.put('/im_transaction/:id/credit_withdraw', imCredit.withdraw);
// ซื้อเงินสด ('14') — ขออนุมัติจ่ายตามวงเงินอนุมัติจ่าย (controllers/im/imCashPurchase.js)
const imCashPurchase = require('../controllers/im/imCashPurchase');
router.get('/im_transaction/payment_my_pending', imCashPurchase.myPending);
router.put('/im_transaction/:id/payment_request', imCashPurchase.requestPayment);
router.put('/im_transaction/:id/payment_approve', imCashPurchase.approvePayment);
router.put('/im_transaction/:id/payment_reject', imCashPurchase.rejectPayment);
router.put('/im_transaction/:id/payment_withdraw', imCashPurchase.withdrawPayment);
router.get('/im_transaction',            imTransactionController.fetchRows);
router.get('/im_transaction/:id',        imTransactionController.fetchRow);
router.get('/im_transaction/:id/returnable_lines', imTransactionController.fetchReturnableLines);
router.put('/im_transaction/:id/inspection', require('../utils/poInspection').updateInspection); // ผลตรวจรับหลัง Post
router.post('/im_transaction',           imTransactionController.createTransaction);
router.post('/im_transaction/mo_issue', imTransactionController.createMoIssue); // '90' เบิกวัตถุดิบเข้าผลิตจากหน้าเบิก MO — แบ่งล็อตอัตโนมัติ, เกินแผนต้องมีเหตุผล
router.post('/im_transaction/mo_receipt', imTransactionController.createMoReceipt); // '95' รับสินค้าเข้าคลังจากการผลิต — คำนวณ unit_cost ให้อัตโนมัติจากนโยบายต้นทุนของ MO
router.put('/im_transaction/:id',        imTransactionController.updateTransaction);
router.put('/im_transaction/:id/post',   imTransactionController.postTransaction);
router.put('/im_transaction/:id/post_billing', imTransactionController.postBillingForGrn);
router.put('/im_transaction/:id/post_billing_ar', imTransactionController.postBillingForDln);
router.put('/im_transaction/:id/void',   imTransactionController.voidTransaction);
router.put('/im_transaction/:id/reverse_to_draft', imTransactionController.reverseToDraft);
router.delete('/im_transaction/:id',     imTransactionController.deleteTransaction);

// im_accounting_setting (โหมดบัญชีสินค้า PERPETUAL/PERIODIC ระดับบริษัท)
router.get('/im_accounting_setting/summary', imAccountingSettingController.getSummary);
router.get('/im_accounting_setting',  imAccountingSettingController.getSetting);
router.put('/im_accounting_setting',  rejectHeaderAccounts, imAccountingSettingController.upsertSetting);

// im_period_closing (ปิดงวดสต็อกสินค้าสำหรับโหมด PERIODIC — คำนวณ+โพสต์ COGS ครั้งเดียวต่องวด)
router.get('/im_period_closing/periods', imPeriodClosingController.fetchPeriods);
router.post('/im_period_closing/:periodId/undo', imPeriodClosingController.undoClose);
router.get('/im_period_closing/:periodId/preview', imPeriodClosingController.calculatePreview);
router.post('/im_period_closing/:periodId/confirm', imPeriodClosingController.confirmClose);

// im_opening_balance (ตั้งยอดคงเหลือ+มูลค่าสินค้าเริ่มต้น — ไม่ผ่าน GL, ไม่ผ่าน im_transaction)
router.get('/im_opening_balance/import/template',          imOpeningBalanceImportController.getTemplate);
router.get('/im_opening_balance/import/template/download', imOpeningBalanceImportController.downloadTemplate);
router.post('/im_opening_balance/import/validate',         imOpeningBalanceImportController.validateFile);
router.post('/im_opening_balance/import/confirm',          imOpeningBalanceImportController.confirmImport);
// นำเข้าหมวดสินค้า / หน่วยนับ + อัตราแปลงมาตรฐาน (2027-01-02) — kind = item_category | uom
const imMasterImportController = require('../controllers/im/imMasterImportController');
router.get('/im_master_import/:kind/template',           imMasterImportController.getTemplate);
router.get('/im_master_import/:kind/template/download',  imMasterImportController.downloadTemplate);
router.post('/im_master_import/:kind/validate',          imMasterImportController.validateFile);
router.post('/im_master_import/:kind/confirm',           imMasterImportController.confirmImport);
router.get('/im_opening_balance/batches',                  imOpeningBalanceImportController.fetchBatches);
router.get('/im_opening_balance/batch/:id',                imOpeningBalanceImportController.fetchBatch);
router.put('/im_opening_balance/batch/:id/reverse',        imOpeningBalanceImportController.reverseBatch);

// im_stock_count_running (เลขที่ใบตรวจนับอัตโนมัติ)
router.get('/im_stock_count_running/preview_code', imStockCountRunningController.previewCode);
router.get('/im_stock_count_running/summary',      imStockCountRunningController.getSummary);
router.get('/im_stock_count_running',              imStockCountRunningController.fetchConfig);
router.post('/im_stock_count_running',             imStockCountRunningController.saveConfig);

// im_stock_count (ใบตรวจนับสต็อก — Draft->Posted->Approved->Closed, ถอยทีละขั้น / ยกเลิก / ลบร่าง)
// Closed = บันทึกปรับยอดแล้ว สร้าง+โพสต์ im_transaction AJS ให้อัตโนมัติ
router.get('/im_stock_count/variance_report',   imStockCountController.fetchVarianceReport);
router.get('/im_stock_count/my_pending',        imStockCountController.fetchMyPending); // ต้องมาก่อน /:id
router.get('/im_stock_count',                   imStockCountController.fetchRows);
router.get('/im_stock_count/:id',               imStockCountController.fetchRow);
router.get('/im_stock_count/:id/lines',         imStockCountController.fetchLinesForRecording);
router.get('/im_stock_count/:id/summary',       imStockCountController.fetchSummary);
router.post('/im_stock_count',                  imStockCountController.addRow);
router.put('/im_stock_count/:id',               imStockCountController.updateHeader);
router.put('/im_stock_count/:id/resync',        imStockCountController.resyncLines);
router.put('/im_stock_count/:id/post',          imStockCountController.postCount);
router.put('/im_stock_count/:id/void',          imStockCountController.voidCount);
router.put('/im_stock_count/:id/print_count',   imStockCountController.incrementPrintCount);
router.put('/im_stock_count/:id/counts',        imStockCountController.updateCounts);
router.post('/im_stock_count/:id/lines',        imStockCountController.addLine);
router.delete('/im_stock_count/:id/lines/:lineId', imStockCountController.deleteLine);
router.put('/im_stock_count/:id/recount',       imStockCountController.recountLines);
router.put('/im_stock_count/:id/submit',        imStockCountController.submitCount);
router.put('/im_stock_count/:id/approve',       imStockCountController.approveCount);
router.put('/im_stock_count/:id/reject',        imStockCountController.rejectCount);
router.put('/im_stock_count/:id/close',         imStockCountController.closeCount);
router.put('/im_stock_count/:id/reverse',       imStockCountController.reverseCount);
router.delete('/im_stock_count/:id',            imStockCountController.deleteCount);
router.get('/im_stock_count/:id/export',        imStockCountController.exportExcel);
router.post('/im_stock_count/:id/import/validate', imStockCountController.importValidate);
router.post('/im_stock_count/:id/import/confirm',  imStockCountController.importConfirm);

// im_uom
router.get('/im_uom',        imUomController.fetchRows);
router.get('/im_uom/active', imUomController.fetchActiveRows);
router.get('/im_uom/:id/summary', require('../controllers/im/imUomSummaryController').fetchSummary);
router.get('/im_uom/:id',    imUomController.fetchRow);
router.post('/im_uom',       imUomController.addRow);
router.put('/im_uom/:id',    imUomController.updateRow);
router.delete('/im_uom/:id', imUomController.deleteRow);
router.get('/im_uom_standard_conversion',        imUomStdConvController.fetchRows);
router.post('/im_uom_standard_conversion',       imUomStdConvController.addRow);
router.put('/im_uom_standard_conversion/:id',    imUomStdConvController.updateRow);
router.delete('/im_uom_standard_conversion/:id', imUomStdConvController.deleteRow);

// im_price_group — กลุ่มราคา (ค้าปลีก/ค้าส่ง/ตัวแทนจำหน่าย/VIP) แยกจาก ar_customer_group/ap_vendor_group
router.get('/im_price_group',        imPriceGroupController.fetchRows);
router.get('/im_price_group/active', imPriceGroupController.fetchActiveRows);
router.get('/im_price_group/:id',    imPriceGroupController.fetchRow);
router.post('/im_price_group',       imPriceGroupController.addRow);
router.put('/im_price_group/:id',    imPriceGroupController.updateRow);
router.delete('/im_price_group/:id', imPriceGroupController.deleteRow);

// im_item_brand — ยี่ห้อสินค้า (2026-12-20) มิติยี่ห้อของรายงานวิเคราะห์การขาย
const imItemBrandController = require('../controllers/im/imItemBrandController');
router.get('/im_item_brand',        imItemBrandController.fetchRows);
router.get('/im_item_brand/active', imItemBrandController.fetchActiveRows);
router.get('/im_item_brand/:id',    imItemBrandController.fetchRow);
router.post('/im_item_brand',       imItemBrandController.addRow);
router.put('/im_item_brand/:id',    imItemBrandController.updateRow);
router.delete('/im_item_brand/:id', imItemBrandController.deleteRow);

// im_item_category
router.get('/im_item_category',        imItemCategoryController.fetchRows);
router.get('/im_item_category/active', imItemCategoryController.fetchActiveRows);
router.get('/im_item_category/:id/summary', require('../controllers/im/imItemCategoryToolsController').fetchSummary);
router.put('/im_item_category/:id/move',    require('../controllers/im/imItemCategoryToolsController').moveNode);
router.get('/im_item_category/:id',    imItemCategoryController.fetchRow);
router.post('/im_item_category',       imItemCategoryController.addRow);
router.put('/im_item_category/:id',    imItemCategoryController.updateRow);
router.delete('/im_item_category/:id', imItemCategoryController.deleteRow);

// im_item import
router.get('/im_item/import/template',          imItemImportController.getTemplate);
router.get('/im_item/import/template/download', imItemImportController.downloadTemplate);
router.post('/im_item/import/validate',         imItemImportController.validateFile);
router.post('/im_item/import/confirm',          imItemImportController.confirmImport);

// im_item
router.get('/im_item',        imItemController.fetchRows);
router.get('/im_item/:id/uoms', imItemController.fetchItemUoms);
router.get('/im_item/:id/summary', require('../controllers/im/imItemSummaryController').fetchSummary);
router.get('/im_item/:id',    imItemController.fetchRow);
router.post('/im_item',       imItemController.addRow);
router.put('/im_item/:id',    imItemController.updateRow);
router.delete('/im_item/:id', imItemController.deleteRow);

// im_item_running (auto-numbering settings)
router.get('/im_item_running/preview_code', imItemRunningController.previewCode);
router.get('/im_item_running/summary',      imItemRunningController.getSummary);
router.get('/im_item_running',              imItemRunningController.fetchConfig);
router.post('/im_item_running',             imItemRunningController.saveConfig);

// im_reset_master (เครื่องมือผู้พัฒนาระบบ — ล้างข้อมูลหลัก IM/MO; ธุรกรรมล้างที่ /api/sa/system_reset)
router.get('/im_reset_master/counts', imResetController.getCounts);
router.delete('/im_reset_master',     imResetController.resetMasterData);

// imPrintFormController — แบบฟอร์มพิมพ์ (ออกแบบ + พิมพ์ + ประวัติการพิมพ์)
router.get('/print_form_source',                 imPrintFormController.fetchSources);
router.get('/print_form_source/for_doc',          imPrintFormController.fetchForDoc);
router.get('/print_form_source/print_set',        imPrintFormController.fetchPrintSet);
router.post('/print_form_source/print_set/data',  imPrintFormController.fetchPrintSetData);
router.get('/print_form_source/print_set/auto',  imPrintFormController.fetchPrintSetAuto);
router.get('/print_form_source/print_set/settings',  imPrintFormController.fetchPrintSetSettings);
router.put('/print_form_source/print_set/settings',  imPrintFormController.savePrintSetSetting);
router.get('/print_form_source/:key/doc_types',  imPrintFormController.fetchDocTypes);
router.get('/print_form_source/:key/docs',       imPrintFormController.fetchDocs);
router.post('/print_form_source/:key/data',      imPrintFormController.fetchPrintData);
router.get('/print_form_log',                    imPrintFormController.fetchPrintLog);
router.get('/print_form',                        imPrintFormController.fetchForms);
router.get('/print_form/:id',                    imPrintFormController.fetchFormById);
router.post('/print_form',                       imPrintFormController.createForm);
router.put('/print_form/:id',                    imPrintFormController.updateForm);
router.post('/print_form/:id/duplicate',         imPrintFormController.duplicateForm);
router.delete('/print_form/:id',                 imPrintFormController.deleteForm);

module.exports = router;
