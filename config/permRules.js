// config/permRules.js — กฎตรวจสิทธิ์ตามเมนูที่เขียนเอง (ส่วนที่สร้างอัตโนมัติอยู่ใน config/permMap.json)
// user 2026-12-04 (project_system_review_2026_12 ข้อ 3):
//   GET อ่านได้ทุกคนที่ล็อกอิน ยกเว้นรายการอ่อนไหว (SENSITIVE_GET) · administrator ตรวจเหมือนผู้ใช้อื่น · developer ข้าม
//   พิมพ์/ส่งออกตรวจที่หน้าจออย่างเดียว · API ที่ไม่ได้จับคู่ = ปฏิเสธ · โหมด log/enforce ต่อฐานข้อมูล
// key = "<METHOD> /api/<module><path ของ express route>" ตรงตัวอักษรกับ routes/*.js
'use strict';

// เขียนข้อมูลได้ทุกคนที่ล็อกอิน — ข้อมูลของตัวเอง controller ใช้ผู้ใช้จาก token เอง
const EXEMPT = new Set([
  'POST /api/sa/auth/change_password/:id', // เปลี่ยนรหัสผ่านตัวเอง (ใช้ req.authUser)
  'PUT /api/sa/sa_favorite_menu',          // เมนูโปรดของตัวเอง
  'PUT /api/sa/sa_menu_help_note/:target', // หมายเหตุคู่มือหน้าจอ — controller ตรวจสิทธิ์แก้ไขของเมนูนั้นเอง
  'POST /api/sa/auth/login',               // PUBLIC อยู่แล้ว ใส่ไว้ให้ตารางครบ
  'POST /api/sa/auth/login/confirm',
  'POST /api/sa/auth/check_token',
  'POST /api/sa/auth/logout',
]);

// หน้าจอเพิ่มเติมที่สคริปต์หาไม่เจอ (เรียกผ่านตัวแปร/ฟังก์ชันช่วยที่ประกอบ path ตอนรัน)
// ค่า = รายชื่อ target_path หรือ { sameAs: key } = ใช้หน้าจอเดียวกับ key นั้น
const EXTRA = {
  // เหตุผลการคืนสินค้า — เรียกจากฟังก์ชันระดับไฟล์ใน so_return_reason_screen.dart (ตัวสร้างตารางไม่เห็น)
  'POST /api/so/return_reason': ['SoReturnReasonScreen'],
  'PUT /api/so/return_reason/:id': ['SoReturnReasonScreen'],
  'DELETE /api/so/return_reason/:id': ['SoReturnReasonScreen'],
  // เหตุผลที่ไม่ได้งาน — หน้าจอเดียวกัน (SoLostReasonScreen) url มาจาก SoReasonKind.lost
  'POST /api/so/lost_reason': ['SoLostReasonScreen'],
  'PUT /api/so/lost_reason/:id': ['SoLostReasonScreen'],
  'DELETE /api/so/lost_reason/:id': ['SoLostReasonScreen'],
  // เหตุผลการส่งคืนสินค้าให้ผู้ขาย — หน้าจอเดียวกัน (PoReturnReasonScreen) url มาจาก SoReasonKind.poRet
  'POST /api/po/return_reason': ['PoReturnReasonScreen'],
  'PUT /api/po/return_reason/:id': ['PoReturnReasonScreen'],
  'DELETE /api/po/return_reason/:id': ['PoReturnReasonScreen'],
  // ล้างข้อมูลหลัก (sa_master_reset_view ประกอบ path จากพารามิเตอร์)
  'DELETE /api/ap/ap_reset_master': ['ApResetScreen'],
  'DELETE /api/ar/ar_reset_master': ['ArResetScreen'],
  'DELETE /api/gl/gl_reset_master': ['GlResetScreen'],
  'DELETE /api/im/im_reset_master': ['ImResetScreen'],
  // ตั้งค่าบัญชี GL (sa_gl_setup_kit บันทึกด้วย POST <baseUrl>/<doc_code>)
  'POST /api/ap/ap_gl_account_setup/:doc_code': ['ApGlAccountSetupScreen'],
  'POST /api/ar/ar_gl_account_setup/:doc_code': ['ArGlAccountSetupScreen'],
  'POST /api/mo/mo_gl_account_setup/:doc_code': ['MoGlAccountSetupScreen'],
  'POST /api/cm/cm_transaction_gl_setup/:doc_code': ['CmTransactionGlSetupScreen'],
  // จ่ายชำระทีละหลายราย (_send(method, path) ต่อท้าย batches/:id)
  'DELETE /api/ap/ap_bulk_payment/batches/:id': ['ApBulkPaymentScreen'],
  'PUT /api/ap/ap_bulk_payment/batches/:id/submit': ['ApBulkPaymentScreen'],
  'PUT /api/ap/ap_bulk_payment/batches/:id/approve': ['ApBulkPaymentScreen'],
  'PUT /api/ap/ap_bulk_payment/batches/:id/reject': ['ApBulkPaymentScreen'],
  'PUT /api/ap/ap_bulk_payment/batches/:id/reverse': ['ApBulkPaymentScreen'],
  'POST /api/ap/ap_bulk_payment/batches/:id/preview': ['ApBulkPaymentScreen'],
  'PUT /api/ap/ap_bulk_payment/batches/:id/pay': ['ApBulkPaymentScreen'],
  // ประเภทภาษีหัก ณ ที่จ่าย (service ใช้ตัวแปร _base แบบ getter)
  'POST /api/cd/cd_wht_type': ['CdWhtTypeScreen'],
  'PUT /api/cd/cd_wht_type/:id': ['CdWhtTypeScreen'],
  // กระทบยอดธนาคาร: เคลียร์เอง/ยกเลิกเคลียร์ (_docPath เลือก cm_receipt/cm_payment)
  'PUT /api/cm/cm_receipt/:id/clear': ['CmBankReconcileScreen'],
  'PUT /api/cm/cm_receipt/:id/unclear': ['CmBankReconcileScreen'],
  'PUT /api/cm/cm_payment/:id/clear': ['CmBankReconcileScreen'],
  'PUT /api/cm/cm_payment/:id/unclear': ['CmBankReconcileScreen'],
  // รายงานทบทวนสิทธิ์ผู้ใช้ (service เรียก Uri.parse(_base) ไม่มี path ต่อท้าย)
  'GET /api/sa/access_review': ['SaAccessReviewReportScreen'],
  // สมุดรายวัน GL (เลือก http.post/http.put เก็บในตัวแปร)
  'POST /api/gl/gl_entry': { sameAs: 'DELETE /api/gl/gl_entry/:id' },
  'PUT /api/gl/gl_entry/:id': { sameAs: 'DELETE /api/gl/gl_entry/:id' },
  // ขออนุมัติวงเงิน/จ่ายเงินของเอกสาร IM (sa_credit_approval_service, im_payment_approval_panel ประกอบ path)
  ...Object.fromEntries(['credit_request', 'credit_approve', 'credit_reject', 'credit_withdraw',
    'payment_request', 'payment_approve', 'payment_reject', 'payment_withdraw']
    .map(a => [`PUT /api/im/im_transaction/:id/${a}`, { sameAs: 'PUT /api/im/im_transaction/:id/post' }])),
  // ขออนุมัติเกินวงเงินของใบแจ้งหนี้ AR / ใบสั่งขาย SO (sa_credit_approval_service ประกอบ path '$base/$path/$id/$action')
  // เดิมได้สิทธิ์จาก url ตัวแปรล้วนที่ผูกทุกเส้น 3 segment — ปิดแล้ว 2026-12-20 จึงผูกตรงกับหน้าจอเอกสาร
  ...Object.fromEntries(['credit_request', 'credit_approve', 'credit_reject', 'credit_withdraw'].flatMap(a => [
    [`PUT /api/ar/ar_transaction/:id/${a}`, ['ArTransactionScreen']],
    [`PUT /api/so/so_transaction/:id/${a}`, ['SoTransactionScreen']],
  ])),
  'DELETE /api/cm/cm_reset_master': ['CmResetScreen'],
  // ดึงบัญชี GL มาแสดง (POST แต่อ่านอย่างเดียว) — หน้าจอ MO เปิดเอกสาร IM แบบดูอย่างเดียว (showImDocViewForMo) ก็เรียก
  'POST /api/im/im_transaction/gl_accounts': ['ImTransactionScreen', 'MoExplodeSubAssemblyScreen', 'MoIssueScreen',
    'MoMaterialAvailabilityScreen', 'MoOperationTimeLogScreen', 'MoReceiptScreen'],
};

// สิทธิ์ที่ต้องมีต่อคำขอ: view / create / edit / delete / approve
// ค่าเริ่มต้น: GET=view, POST=create, PUT/PATCH=edit, DELETE=delete — ด้านล่างคือข้อยกเว้น (ตรวจตามลำดับ)
const ACTION_RULES = [
  // อนุมัติ / ปฏิเสธ
  [/\/(approve|reject|credit_approve|credit_reject|payment_approve|payment_reject)$/, 'approve'],
  // POST ที่อ่านอย่างเดียว (ตรวจไฟล์ ดูตัวอย่าง ประมวลรายงาน ดึงข้อมูลพิมพ์)
  [/\/(validate|preview|reset_preview|receipt_preview|check|parse|verify_close_approver)$/, 'view'],
  [/^\/gl_financial_report_engine$/, 'view'],
  [/^\/print_form_source\/:key\/data$/, 'view'],
  [/^\/cm_check_print\/log$/, 'view'], // บันทึกประวัติการพิมพ์เช็ค — การพิมพ์ตรวจที่หน้าจอ
  [/^\/attachment$/, 'edit'],          // แนบไฟล์ในเอกสาร = แก้เอกสาร
  [/^\/ap_wht_certificate\/:id\/cancel$/, 'delete'], // ยกเลิกหนังสือรับรอง 50 ทวิ = สิทธิ์ลบ
  [/^\/ap_wht_filing\/:id\/receipt$/, 'edit'],       // บันทึกใบเสร็จของกรมสรรพากร = สิทธิ์แก้ไข
  [/^\/ap_wht_filing\/:id\/cancel$/, 'delete'],       // ยกเลิกแบบยื่น = สิทธิ์ลบ
];
const actionOf = (method, routePath) => {
  for (const [re, a] of ACTION_RULES) if (re.test(routePath)) return a;
  return { GET: 'view', POST: 'create', PUT: 'edit', PATCH: 'edit', DELETE: 'delete' }[method] || 'edit';
};

// GET ที่ต้องมีสิทธิ์ดูในเมนูที่เกี่ยวข้อง (นอกนั้นอ่านได้ทุกคนที่ล็อกอิน)
// self = ชื่อพารามิเตอร์ที่ถ้าเท่ากับผู้ใช้จาก token ให้ผ่านเสมอ (ข้อมูลของตัวเอง)
const SENSITIVE_GET = {
  'GET /api/sa/backup/overview': {}, 'GET /api/sa/backup/schedules': {},
  'GET /api/sa/backup/files/:scheduleType': {}, 'GET /api/sa/backup/files/download/:filename': {},
  'GET /api/sa/backup/instant/status': {},
  'GET /api/sa/sa_group': {}, 'GET /api/sa/sa_group/usage': {}, 'GET /api/sa/sa_group/:id/summary': {},
  'GET /api/sa/sa_group/:id': {}, 'GET /api/sa/sa_group_menu/overview': {},
  'GET /api/sa/sa_group_user/:groupId': {}, 'GET /api/sa/sa_group_user/only/:groupId': {},
  'GET /api/sa/sa_menu/group/:groupId': {},
  'GET /api/sa/sa_menu/user/:userId': { self: 'userId' },
  'GET /api/sa/sa_module_document/user/:userId': { self: 'userId' },
  'GET /api/sa/sa_module_document/module_user/:docCode/:userId': { self: 'userId' },
  'GET /api/sa/sa_module_document/sys_module_user/:sysModule/:userId': { self: 'userId' },
  'GET /api/sa/sa_user_branch/:userId': { self: 'userId' },
  'GET /api/sa/sa_user': {}, 'GET /api/sa/sa_user/usage': {}, 'GET /api/sa/sa_user/:id/summary': { self: 'id' },
  'GET /api/sa/sa_user_document/overview': {}, 'GET /api/sa/sa_user_menu/overview': {},
  'GET /api/sa/sa_module_approver/overview': {},
  'GET /api/sa/sa_smtp_config': {},
  'GET /api/sa/user_audit_log': {}, 'GET /api/sa/user_audit_log/stats': {},
  'GET /api/sa/user_audit_log/users': {}, 'GET /api/sa/user_audit_log/counts': {},
  'GET /api/sa/system_reset/counts': {},
  'GET /api/sa/access_review': {}, 'GET /api/sa/access_review/changes': {},
};

// เส้นที่ยังเก็บไว้แต่ไม่มีหน้าจอใดเรียก — ไม่จับคู่ = ปฏิเสธผู้ใช้ทุกคนยกเว้น developer
// ชุดทดสอบ scripts/checkPermMap.js ยอมให้เส้นในรายการนี้ไม่มีหน้าจอ ส่วนเส้นใหม่ที่ไม่ได้จับคู่ = ทดสอบไม่ผ่าน
// ว่างอยู่: 13 เส้นที่เคยอยู่ที่นี่ถูกลบออกจาก routes แล้ว (user 2026-12-04)
const UNUSED = new Set([]);

module.exports = { EXEMPT, EXTRA, ACTION_RULES, actionOf, SENSITIVE_GET, UNUSED };
