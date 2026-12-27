// controllers/ap/apPaymentPolicyController.js — นโยบายการจ่าย (ApPaymentPolicyScreen) — ตรรกะอยู่ที่ utils/apPaymentPolicy.js
const { httpStatus } = require('../../utils/httpStatus');
const { PRESETS, loadPaymentPolicy, savePaymentPolicy } = require('../../utils/apPaymentPolicy');

// GET /api/ap/ap_payment_policy — นโยบายปัจจุบัน + ชุดค่าเริ่มต้นของแต่ละระดับ + รายชื่อผู้ปล่อยจ่าย
const fetchPolicy = async (req, res) => {
  try {
    res.json({ ...(await loadPaymentPolicy(req.dbPool)), presets: PRESETS });
  } catch (err) {
    console.error('ap fetchPolicy error:', err);
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

// PUT /api/ap/ap_payment_policy { control_level, no_approval_max_amount, allow_self_approve,
//                                 require_releaser, bank_change_approval, bank_change_hold_days, releaser_ids }
const savePolicy = async (req, res) => {
  try {
    const saved = await savePaymentPolicy(req.dbPool, req.body || {}, req.headers['username']);
    res.json({ ...saved, presets: PRESETS, message: 'บันทึกนโยบายการจ่ายสำเร็จ' });
  } catch (err) {
    if (!err.status) console.error('ap savePolicy error:', err);
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

// GET /api/ap/ap_payment_policy/users — ผู้ใช้ที่ใช้งานอยู่ สำหรับเลือกผู้ปล่อยจ่าย
const fetchUsers = async (req, res) => {
  try {
    const rows = (await req.dbPool.query(`
      SELECT id, user_name, TRIM(COALESCE(first_name, '') || ' ' || COALESCE(last_name, '')) AS full_name
        FROM sa_user WHERE LOWER(COALESCE(status, 'active')) = 'active'
       ORDER BY user_name`)).rows;
    res.json(rows);
  } catch (err) {
    console.error('ap fetchUsers error:', err);
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

module.exports = { fetchPolicy, savePolicy, fetchUsers };
