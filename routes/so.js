// routes/so.js — Sales (Sale Order) — มิเรอร์ routes/po.js (po_transaction section) ทุกประการ
const express = require('express');
const router = express.Router();
const soTransactionController = require('../controllers/so/soTransactionController');
const soQuoteTransactionController = require('../controllers/so/soQuoteTransactionController');
const soQuoteSoStatusReportController = require('../controllers/so/soQuoteSoStatusReportController');
const soPendingDeliveryReportController = require('../controllers/so/soPendingDeliveryReportController');
const soBulkCloseController = require('../controllers/so/soBulkCloseController');
const soSalesAnalysisController = require('../controllers/so/soSalesAnalysisController');
const soSalespersonController = require('../controllers/so/soSalespersonController');
const soSalesPriceController = require('../controllers/so/soSalesPriceController');
const soSalesDiscountController = require('../controllers/so/soSalesDiscountController');
const soSalesRfmController = require('../controllers/so/soSalesRfmController');
const soSalesActivityController = require('../controllers/so/soSalesActivityController');
const soSalesReturnController = require('../controllers/so/soSalesReturnController');
const soSalesCollectionController = require('../controllers/so/soSalesCollectionController');
const soSalesTargetController = require('../controllers/so/soSalesTargetController');
const returnReason = require('../utils/returnReason');
const lostReason = require('../utils/lostReason');

// so_transaction (ใบสั่งขาย — Draft->Approved->[PartiallyDelivered/FullyDelivered คำนวณอัตโนมัติจาก DLN ที่อ้างอิง]
// ->Closed, กิ่ง Void แยกได้ แต่บล็อกถ้ามี DLN อ้างอิงแล้ว) deliverable_lines/closable_list ต้องมาก่อน /:id ด้านล่าง
router.get('/so_transaction/deliverable_lines', soTransactionController.fetchDeliverableLines);
router.get('/so_transaction/closable_list',     soBulkCloseController.fetchClosableList);
router.get('/so_transaction/close_log',         soBulkCloseController.fetchCloseLog);
router.post('/so_transaction/bulk_close',       soBulkCloseController.bulkClose);
router.get('/so_transaction/my_pending',        soTransactionController.fetchMyPending);
router.get('/so_transaction',                   soTransactionController.fetchRows);
const soCredit = require('../controllers/sa/creditApprovalController').makeCreditHandlers('SO');
// ต้องมาก่อน /so_transaction/:id
router.get('/so_transaction/credit_info', soCredit.creditInfo);
router.get('/so_transaction/credit_my_pending', soCredit.myPending);
router.get('/so_transaction/:id',               soTransactionController.fetchRow);
router.post('/so_transaction',                  soTransactionController.createTransaction);
router.put('/so_transaction/:id',               soTransactionController.updateTransaction);
router.put('/so_transaction/:id/submit',        soTransactionController.submitTransaction);
router.put('/so_transaction/:id/approve',       soTransactionController.approveTransaction);
router.put('/so_transaction/:id/reject',        soTransactionController.rejectTransaction);
router.put('/so_transaction/:id/close',         soTransactionController.closeTransaction);
router.put('/so_transaction/:id/void',          soTransactionController.voidTransaction);
router.put('/so_transaction/:id/reverse',      soTransactionController.reverseTransaction);
router.delete('/so_transaction/:id',            soTransactionController.deleteTransaction);

// quote_transaction (ใบเสนอราคา — ส่วนหนึ่งของ workflow สั่งขายเดียวกับ SO — Draft/Rejected->Submitted->
// Approved/Rejected->[PartiallyConverted/FullyConverted คำนวณอัตโนมัติจาก SO ที่อ้างอิง]->Closed, กิ่ง Void แยกได้
// แต่บล็อกถ้ามี SO อ้างอิงแล้ว) convertible_lines/my_pending ต้องมาก่อน /:id ด้านล่าง
router.get('/quote_transaction/convertible_lines', soQuoteTransactionController.fetchConvertibleLines);
router.get('/quote_transaction/expired_list',     soBulkCloseController.fetchExpiredQuotes);
router.get('/quote_transaction/my_pending',        soQuoteTransactionController.fetchMyPending);
router.get('/quote_transaction',                   soQuoteTransactionController.fetchRows);
router.get('/quote_transaction/:id',               soQuoteTransactionController.fetchRow);
router.post('/quote_transaction',                  soQuoteTransactionController.createTransaction);
router.put('/quote_transaction/:id',               soQuoteTransactionController.updateTransaction);
router.put('/quote_transaction/:id/submit',        soQuoteTransactionController.submitTransaction);
router.put('/quote_transaction/:id/approve',       soQuoteTransactionController.approveTransaction);
router.put('/quote_transaction/:id/reject',        soQuoteTransactionController.rejectTransaction);
router.put('/quote_transaction/:id/close',         soQuoteTransactionController.closeTransaction);
router.put('/quote_transaction/:id/void',          soQuoteTransactionController.voidTransaction);
router.put('/quote_transaction/:id/reverse',       soQuoteTransactionController.reverseTransaction);
router.delete('/quote_transaction/:id',            soQuoteTransactionController.deleteTransaction);

// quote_so_status_report (ติดตามสถานะใบเสนอราคา/ใบสั่งขายคู่กัน — อ่านอย่างเดียว)
router.get('/quote_so_status_report', soQuoteSoStatusReportController.fetchReport);

// so_pending_delivery_report (การสั่งขายและสินค้าค้างส่ง — อ่านอย่างเดียว)
router.get('/so_pending_delivery_report', soPendingDeliveryReportController.fetchReport);

// sales_analysis (วิเคราะห์การขายแบบตารางไขว้ บน v_sales_line — อ่านอย่างเดียว) lines ต้องมาก่อน (ไม่มี /:id แต่เรียงไว้ชัด)
router.get('/sales_analysis/lines', soSalesAnalysisController.fetchLines);
router.get('/sales_analysis', soSalesAnalysisController.fetchReport);
router.get('/sales_daily', soSalesAnalysisController.fetchDaily);
// ผลงานพนักงานขายและค่าคอมมิชชั่น (อ่านอย่างเดียว) — receipts ก่อน
router.get('/sales_salesperson/receipts', soSalespersonController.fetchReceipts);
router.get('/sales_salesperson', soSalespersonController.fetchSalesperson);
router.get('/sales_price_check', soSalesPriceController.fetchPriceCheck);
router.get('/sales_discount', soSalesDiscountController.fetchDiscount);
router.get('/sales_rfm', soSalesRfmController.fetchRfm);
router.get('/sales_activity', soSalesActivityController.fetchActivity);
router.get('/sales_returns', soSalesReturnController.fetchReturns);
router.get('/sales_returns/lines', soSalesReturnController.fetchReturnLines);
router.get('/sales_collection', soSalesCollectionController.fetchCollection);
router.get('/sales_collection/invoices', soSalesCollectionController.fetchCollectionInvoices);
// เป้าการขาย (ระยะ 3) — ตั้งเป้ารายเดือนตามมิติ + รายงานยอดขายเทียบเป้า
router.get('/sales_target', soSalesTargetController.fetchTargets);
router.put('/sales_target', soSalesTargetController.saveTargets);
router.get('/sales_target_report', soSalesTargetController.fetchTargetReport);
// เหตุผลการคืนสินค้า/ลดหนี้ (ระยะ 3) — ใช้ในใบรับคืน/ลดหนี้ IM '35'/'40' และ AR '50'/'55'
router.get('/return_reason', returnReason.fetchReasons);
router.post('/return_reason', returnReason.addReason);
router.put('/return_reason/:id', returnReason.updateReason);
router.delete('/return_reason/:id', returnReason.deleteReason);
// เหตุผลที่ไม่ได้งาน (ใบเสนอราคาที่ปิดโดยยังสั่งไม่ครบ) — utils/lostReason.js
router.get('/lost_reason', lostReason.fetchReasons);
router.post('/lost_reason', lostReason.addReason);
router.put('/lost_reason/:id', lostReason.updateReason);
router.delete('/lost_reason/:id', lostReason.deleteReason);

// ขออนุมัติเกินวงเงินเครดิต (utils/creditCheck.js) — ตรวจตอนส่งอนุมัติใบสั่งขาย
router.put('/so_transaction/:id/credit_request', soCredit.request);
router.put('/so_transaction/:id/credit_approve', soCredit.approve);
router.put('/so_transaction/:id/credit_reject', soCredit.reject);
router.put('/so_transaction/:id/credit_withdraw', soCredit.withdraw);

module.exports = router;
