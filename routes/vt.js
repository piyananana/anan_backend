// routes/vt.js
const express = require('express');
const router = express.Router();
const vatReportController = require('../controllers/vt/vatReportController');

// รายงานภาษีซื้อ / ภาษีขาย
router.get('/vat_report/branches', vatReportController.fetchBranches); // สถานประกอบการตาม ภ.พ.20 (2026-12-04)
router.get('/vat_report', vatReportController.getVatReport);

module.exports = router;
