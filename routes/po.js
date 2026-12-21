// routes/po.js — Purchasing (Purchase Order)
const express = require('express');
const router = express.Router();
const poTransactionController = require('../controllers/po/poTransactionController');
const poReplenishmentController = require('../controllers/po/poReplenishmentController');
const poPrTransactionController = require('../controllers/po/poPrTransactionController');
const poPrPoStatusReportController = require('../controllers/po/poPrPoStatusReportController');
const poPendingReceiptReportController = require('../controllers/po/poPendingReceiptReportController');
const poBulkCloseController = require('../controllers/po/poBulkCloseController');
const poPurchaseAnalysisController = require('../controllers/po/poPurchaseAnalysisController');
const poVendorDeliveryController = require('../controllers/po/poVendorDeliveryController');
const poPurchaseProcessController = require('../controllers/po/poPurchaseProcessController');
const poReturnReason = require('../utils/poReturnReason');

// po_transaction (ใบสั่งซื้อ — Draft->Approved->[PartiallyReceived/FullyReceived คำนวณอัตโนมัติจาก GRN ที่อ้างอิง]
// ->Closed, กิ่ง Void แยกได้ แต่บล็อกถ้ามี GRN อ้างอิงแล้ว) receivable_lines/closable_list ต้องมาก่อน /:id ด้านล่าง
router.get('/po_transaction/receivable_lines', poTransactionController.fetchReceivableLines);
router.get('/po_transaction/closable_list',    poBulkCloseController.fetchClosableList);
router.get('/po_transaction/close_log',        poBulkCloseController.fetchCloseLog);
router.post('/po_transaction/bulk_close',      poBulkCloseController.bulkClose);
router.get('/po_transaction/my_pending',       poTransactionController.fetchMyPending);
router.get('/po_transaction',                  poTransactionController.fetchRows);
router.get('/po_transaction/:id',              poTransactionController.fetchRow);
router.post('/po_transaction',                 poTransactionController.createTransaction);
router.put('/po_transaction/:id',              poTransactionController.updateTransaction);
router.put('/po_transaction/:id/submit',       poTransactionController.submitTransaction);
router.put('/po_transaction/:id/approve',      poTransactionController.approveTransaction);
router.put('/po_transaction/:id/reject',       poTransactionController.rejectTransaction);
router.put('/po_transaction/:id/close',        poTransactionController.closeTransaction);
router.put('/po_transaction/:id/void',         poTransactionController.voidTransaction);
router.put('/po_transaction/:id/reverse',      poTransactionController.reverseTransaction);
router.delete('/po_transaction/:id',           poTransactionController.deleteTransaction);

// po_replenishment (ใบแนะนำสั่งซื้อเพื่อเติมสต็อก — อ่านอย่างเดียว)
router.get('/po_replenishment/suggestions', poReplenishmentController.fetchSuggestions);

// pr_transaction (ใบขอซื้อ — ย้ายมารวมกับ po.js เพราะ PR เป็นส่วนหนึ่งของ workflow จัดซื้อเดียวกับ PO, เดิมอยู่
// routes/pr.js แยกต่างหาก — Draft/Rejected->Submitted->Approved/Rejected->[PartiallyConverted/FullyConverted
// คำนวณอัตโนมัติจาก PO ที่อ้างอิง]->Closed, กิ่ง Void แยกได้ แต่บล็อกถ้ามี PO อ้างอิงแล้ว)
// convertible_lines/my_pending ต้องมาก่อน /:id ด้านล่าง
router.get('/pr_transaction/convertible_lines', poPrTransactionController.fetchConvertibleLines);
router.get('/pr_transaction/my_pending',        poPrTransactionController.fetchMyPending);
router.get('/pr_transaction',                   poPrTransactionController.fetchRows);
router.get('/pr_transaction/:id',               poPrTransactionController.fetchRow);
router.post('/pr_transaction',                  poPrTransactionController.createTransaction);
router.put('/pr_transaction/:id',               poPrTransactionController.updateTransaction);
router.put('/pr_transaction/:id/submit',        poPrTransactionController.submitTransaction);
router.put('/pr_transaction/:id/approve',       poPrTransactionController.approveTransaction);
router.put('/pr_transaction/:id/reject',        poPrTransactionController.rejectTransaction);
router.put('/pr_transaction/:id/close',         poPrTransactionController.closeTransaction);
router.put('/pr_transaction/:id/void',          poPrTransactionController.voidTransaction);
router.put('/pr_transaction/:id/reverse',       poPrTransactionController.reverseTransaction);
router.delete('/pr_transaction/:id',            poPrTransactionController.deleteTransaction);

// pr_po_status_report (ติดตามสถานะใบขอซื้อ/ใบสั่งซื้อคู่กัน — อ่านอย่างเดียว)
router.get('/pr_po_status_report', poPrPoStatusReportController.fetchReport);

// po_pending_receipt_report (จัดซื้อสินค้าค้างรับ — อ่านอย่างเดียว)
router.get('/po_pending_receipt_report', poPendingReceiptReportController.fetchReport);

// purchase_analysis (วิเคราะห์การซื้อแบบตารางไขว้ บน v_purchase_line — อ่านอย่างเดียว) lines ต้องมาก่อน
router.get('/purchase_analysis/lines', poPurchaseAnalysisController.fetchLines);
router.get('/purchase_analysis', poPurchaseAnalysisController.fetchReport);
router.get('/purchase_daily', poPurchaseAnalysisController.fetchDaily);
router.get('/purchase_price', poPurchaseAnalysisController.fetchPrice);
router.get('/vendor_delivery', poVendorDeliveryController.fetchReport);
router.get('/receiving_inspection', require('../controllers/po/poReceivingInspectionController').fetchReport); // ผลการตรวจรับ (ระยะ 3)
// คะแนนผู้ขาย (ระยะ 3) — /setting ต้องมาก่อน path อื่นที่ขึ้นต้นเหมือนกัน
router.get('/vendor_scorecard/setting', require('../controllers/po/poVendorScorecardController').fetchSetting);
router.put('/vendor_scorecard/setting', require('../controllers/po/poVendorScorecardController').updateSetting);
router.get('/vendor_scorecard', require('../controllers/po/poVendorScorecardController').fetchReport);
router.get('/price_match', poPurchaseAnalysisController.fetchPriceMatch);
router.get('/cycle_time', poPurchaseProcessController.fetchCycleTime);
router.get('/payment_terms', poPurchaseProcessController.fetchPaymentTerms);
router.get('/commitments', poPurchaseProcessController.fetchCommitments);
// เหตุผลการส่งคืนสินค้าให้ผู้ขาย (ระยะ 3) — utils/poReturnReason.js
router.get('/return_reason', poReturnReason.fetchReasons);
router.post('/return_reason', poReturnReason.addReason);
router.put('/return_reason/:id', poReturnReason.updateReason);
router.delete('/return_reason/:id', poReturnReason.deleteReason);

module.exports = router;
