// controllers/ap/apPaymentPolicyController.js — นโยบายการจ่าย (ApPaymentPolicyScreen) — ตรรกะอยู่ที่ utils/apPaymentPolicy.js
const { PRESETS, loadPaymentPolicy, savePaymentPolicy } = require('../../utils/apPaymentPolicy');

// GET /api/ap/ap_payment_policy — นโยบายปัจจุบัน + ชุดค่าเริ่มต้นของแต่ละระดับ
const fetchPolicy = async (req, res) => {
  try {
    res.json({ ...(await loadPaymentPolicy(req.dbPool)), presets: PRESETS });
  } catch (err) {
    console.error('ap fetchPolicy error:', err);
    res.status(500).json({ message: err.message });
  }
};

// PUT /api/ap/ap_payment_policy { control_level, no_approval_max_amount, allow_self_approve }
const savePolicy = async (req, res) => {
  try {
    const saved = await savePaymentPolicy(req.dbPool, req.body || {}, req.headers['username']);
    res.json({ ...saved, presets: PRESETS, message: 'บันทึกนโยบายการจ่ายสำเร็จ' });
  } catch (err) {
    console.error('ap savePolicy error:', err);
    res.status(500).json({ message: err.message });
  }
};

module.exports = { fetchPolicy, savePolicy };
