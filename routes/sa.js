// routes/sa.js
const express = require('express');
const router = express.Router();
const saAuthController = require('../controllers/sa/saAuthController');
const saBackupController = require('../controllers/sa/saBackupController');
const saCompanyController = require('../controllers/sa/saCompanyController');
const saDatabaseController = require('../controllers/sa/saDatabaseController');
const saGroupController = require('../controllers/sa/saGroupController');
const saGroupMenuController = require('../controllers/sa/saGroupMenuController');
const saPermToolsController = require('../controllers/sa/saPermToolsController');
const saAccessReviewController = require('../controllers/sa/saAccessReviewController');
const saGroupUserController = require('../controllers/sa/saGroupUserController');
const saMenuController = require('../controllers/sa/saMenuController');
const saModuleDocumentController = require('../controllers/sa/saModuleDocumentController');
const saPasswordPolicyController = require('../controllers/sa/saPasswordPolicyController');
const saDocNumberBranchController = require('../controllers/sa/saDocNumberBranchController');
const saUserBranchController = require('../controllers/sa/saUserBranchController');
const saUserController = require('../controllers/sa/saUserController');
const saMasterToolsController = require('../controllers/sa/saMasterToolsController');
const saUserDocumentController = require('../controllers/sa/saUserDocumentController');
const saUserMenuController = require('../controllers/sa/saUserMenuController');
const saModuleApproverController = require('../controllers/sa/saModuleApproverController');
const saSmtpConfigController     = require('../controllers/sa/saSmtpConfigController');
const saDashboardController      = require('../controllers/sa/saDashboardController');
const saFavoriteMenuController   = require('../controllers/sa/saFavoriteMenuController');
const saMenuHelpNoteController   = require('../controllers/sa/saMenuHelpNoteController');
const saLoginBrandingController  = require('../controllers/sa/saLoginBrandingController');
const saUserAuditLogController   = require('../controllers/sa/saUserAuditLogController');
const saSystemResetController = require('../controllers/sa/saSystemResetController');
const saAttachmentController     = require('../controllers/sa/saAttachmentController');
const saPermController           = require('../controllers/sa/saPermController');

const xlsx = require('xlsx'); // Import xlsx

// กำหนดที่เก็บไฟล์ชั่วคราวสำหรับอัปโหลด
const multer = require('multer');   // ใช้ multer สำหรับจัดการการอัปโหลดไฟล์
const fileUpload = multer({ dest: 'public/sa/' }); // กำหนดโฟลเดอร์ชั่วคราวสำหรับเก็บไฟล์ที่อัปโหลด

const path = require('path');    // ใช้ path สำหรับจัดการเส้นทางของไฟล์
const fs = require('fs');        // ใช้ fs สำหรับจัดการไฟล์
const uploadsDir = path.join(__dirname, '..', 'public', 'sa');  // ชื่อเต็มของโฟลเดอร์ที่เก็บไฟล์
if (!fs.existsSync(uploadsDir)) {   // ตรวจสอบว่า ถ้ายังไม่มีโฟลเดอร์นี้
    fs.mkdirSync(uploadsDir, { recursive: true }); // สร้างโฟลเดอร์ 'public/sa'
    console.log('Created uploads directory:', uploadsDir);
}
const imageStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, uploadsDir); // ไฟล์จะถูกเก็บในโฟลเดอร์ 'public/sa'
    },
    filename: function (req, file, cb) {
        const ext = path.extname(file.originalname);
        cb(null, 'company_logo_' + Date.now() + ext);   // ตั้งชื่อไฟล์ใหม่โดยไม่ให้ซ้ำกัน เช่น company_logo_timestamp.ext
    }
});
const imageUpload = multer({
    storage: imageStorage,
    limits: { fileSize: 5 * 1024 * 1024 }, // จำกัดขนาดไฟล์ 5MB
    fileFilter: (req, file, cb) => {
        const allowedTypes = ['image/jpeg', 'image/png', 'image/gif'];
        if (!allowedTypes.includes(file.mimetype)) {
            cb(new Error('Invalid file type. Only JPEG, PNG, GIF are allowed.'), false);
        } else {
            cb(null, true);
        }
    }
});

// ไฟล์แนบท้ายรายการ (generic, ใช้ร่วมกันได้ทุกโมดูล) — ใช้ memoryStorage แทน diskStorage เพราะปลายทางบน disk เป็น
// dynamic (แยกตาม database/module_code/entity_id ซึ่งอยู่ใน req.body) ต่างจาก company logo ที่ปลายทางคงที่รู้ล่วงหน้า
// ได้ตั้งแต่ตอนตั้งค่า route — ให้ controller เขียนไฟล์เองหลัง multer parse body ครบแล้ว
const attachmentUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 }, // 15MB — ใหญ่กว่า logo (5MB) เพราะ PDF สแกนหลายหน้าไฟล์ใหญ่กว่ารูปโลโก้มาก
    fileFilter: (req, file, cb) => {
        const allowedTypes = ['image/jpeg', 'image/png', 'application/pdf'];
        if (!allowedTypes.includes(file.mimetype)) {
            cb(new Error('Invalid file type. Only JPEG, PNG, PDF are allowed.'), false);
        } else {
            cb(null, true);
        }
    }
});

// Define routes for System Administration (SA)
// These routes handle CRUD operations for system administration tasks such as managing users, roles, and permissions
//
// Auth routes (public)
router.post('/auth/login', saAuthController.login);
router.post('/auth/login/confirm', saAuthController.confirmLogin);
router.post('/auth/check_token', saAuthController.checkToken);
router.post('/auth/logout', saAuthController.logout);
router.get('/databases', saDatabaseController.getDatabases);

// Auth routes (protected)
router.post('/auth/change_password/:id', saAuthController.changePassword);

// For saBackupController
router.get('/backup/overview', saAuthController.requireAdmin, saBackupController.getOverview);
router.post('/backup/keep/:type', saAuthController.requireAdmin, saBackupController.setKeep);
router.get('/backup/schedules', saAuthController.requireAdmin, saBackupController.getSchedules);
// router.get('/backup/schedules/status/:id', saAuthController.requireAdmin, saBackupController.getScheduleStatus);
router.post('/backup/schedules/:id', saAuthController.requireAdmin, saBackupController.updateSchedule);
router.post('/backup/schedules/:id/start', saAuthController.requireAdmin, saBackupController.startSchedule);
router.post('/backup/schedules/:id/stop', saAuthController.requireAdmin, saBackupController.stopSchedule);
router.get('/backup/files/:scheduleType', saAuthController.requireAdmin, saBackupController.getBackupFiles);
router.post('/backup/restore', saAuthController.requireAdmin, saBackupController.restoreBackup);
router.get('/backup/files/download/:filename', saAuthController.requireAdmin, saBackupController.downloadBackupFile);
router.delete('/backup/files/:filename', saAuthController.requireAdmin, saBackupController.deleteBackupFile);
router.post('/backup/instant/start', saAuthController.requireAdmin, saBackupController.startInstantBackup);
router.post('/backup/instant/stop', saAuthController.requireAdmin, saBackupController.stopInstantBackup);
router.get('/backup/instant/status', saAuthController.requireAdmin, saBackupController.checkInstantBackupStatus);
router.post('/backup/instant/restore', saAuthController.requireAdmin, saBackupController.restoreFromInstantBackup);
router.post('/backup/restore-from-upload', saAuthController.requireAdmin, fileUpload.single('backupFile'), saBackupController.restoreFromUpload);

// For saCompanyController
router.get('/sa_company/summary', saMasterToolsController.fetchCompanySummary);
router.get('/sa_company/serial_log', saCompanyController.fetchSerialLog);
router.post('/sa_company/serial/verify', saCompanyController.verifyCompanySerial);
router.get('/sa_company', saCompanyController.getCompanyInfo);
router.post('/sa_company', imageUpload.single('logo'), saCompanyController.createCompanyInfo);
router.put('/sa_company/:id', imageUpload.single('logo'), saCompanyController.updateCompanyInfo);

// For saGroupController
router.get('/sa_group', saGroupController.getAllGroup);
router.get('/sa_group/usage', saMasterToolsController.fetchGroupUsage);
router.get('/sa_group/:id/summary', saMasterToolsController.fetchGroupSummary);
router.get('/sa_group/:id', saGroupController.getGroupById);
router.post('/sa_group', saGroupController.createGroup);
router.put('/sa_group/:id', saGroupController.updateGroup);
router.delete('/sa_group/:id', saGroupController.deleteGroup);

// รายงานทบทวนสิทธิ์ผู้ใช้ (ผู้ตรวจสอบระบบ) + กฎแบ่งแยกหน้าที่
router.get('/access_review', saAccessReviewController.getAccessReview);
router.get('/access_review/changes', saAccessReviewController.getChanges);
router.post('/access_review/sod_rule', saAccessReviewController.createSodRule);
router.put('/access_review/sod_rule/:id', saAccessReviewController.updateSodRule);
router.delete('/access_review/sod_rule/:id', saAccessReviewController.deleteSodRule);

// For saGroupMenuController
router.get('/sa_group_menu/overview', saPermToolsController.groupMenuOverview);
router.post('/sa_group_menu/:groupId/push_members', saPermToolsController.pushGroupToMembers);
router.put('/sa_group_menu/:groupId', saGroupMenuController.updateGroupMenu);
router.delete('/sa_group_menu/:groupId', saGroupMenuController.deleteGroupMenu);

// For saGroupUserController
router.get('/sa_group_user/:groupId', saGroupUserController.getGroupUsers);
router.get('/sa_group_user/only/:groupId', saGroupUserController.getGroupOnlyUsers);
router.post('/sa_group_user/:groupId/:userId', saGroupUserController.createGroupUserByUserId);
router.delete('/sa_group_user/:groupId', saGroupUserController.deleteGroupUsers);
router.delete('/sa_group_user/:groupId/:userId', saGroupUserController.deleteGroupUserByUserId);

// For saMenuController
// Read routes: inject role so filtering works, but do not require developer
router.get('/sa_menu', saAuthController.injectUserRole, saMenuController.getAllMenu);
router.get('/sa_menu/user/:userId', saAuthController.injectUserRole, saMenuController.getMenuByUserId);
router.get('/sa_menu/group/:groupId', saMenuController.getMenuByGroupId);
router.get('/sa_menu/content/:id', saMenuController.getMenuContentById);
// Write routes: require developer
router.get('/sa_menu/export', saAuthController.requireDeveloper, saMenuController.exportMenu);
router.post('/sa_menu', saAuthController.requireDeveloper, saMenuController.createMenu);
router.post('/sa_menu/import', saAuthController.requireDeveloper, fileUpload.single('excelFile'), saMenuController.importMenu);
router.get('/sa_menu/:id/summary', saAuthController.requireDeveloper, saMenuController.getMenuSummary);
router.put('/sa_menu/:id/move', saAuthController.requireDeveloper, saMenuController.moveMenu);
router.put('/sa_menu/:id', saAuthController.requireDeveloper, saMenuController.updateMenu);
// /all ต้องมาก่อน /:id — เดิมอยู่หลัง ทำให้ DELETE /sa_menu/all ถูกจับเป็น id='all'
router.delete('/sa_menu/all', saAuthController.requireDeveloper, saMenuController.deleteAllMenu);
router.delete('/sa_menu/:id', saAuthController.requireDeveloper, saMenuController.deleteMenu);
// ตั้งค่ารูปแบบ/คำอธิบายการอนุมัติ + การ์ดประเภทเอกสาร — ใช้จากหน้าจอ sa_module_approver_screen (ระดับ admin/user ไม่ใช่ developer)
router.put('/sa_menu/:id/approval_config', saMenuController.updateMenuApprovalConfig);
router.get('/sa_menu/:menuId/doc_types', saMenuController.getMenuDocTypes);
router.post('/sa_menu/:menuId/doc_types', saMenuController.addMenuDocType);
router.delete('/sa_menu/:menuId/doc_types/:docType', saMenuController.deleteMenuDocType);

// For saModuleDocumentController
router.get('/sa_module_document/usage', saMasterToolsController.fetchModuleDocUsage);
router.get('/sa_module_document/:id/summary', saMasterToolsController.fetchModuleDocSummary);
router.post('/sa_module_document/:id/use_next_free', saMasterToolsController.moduleDocUseNextFree);
router.get('/sa_module_document', saModuleDocumentController.fetchRows);
router.get('/sa_module_document/user/:userId', saModuleDocumentController.fetchRowsByUserId);
router.get('/sa_module_document/module_user/:docCode/:userId', saModuleDocumentController.fetchRowsByModuleUserId);
router.get('/sa_module_document/sys_module_user/:sysModule/:userId', saModuleDocumentController.fetchRowsBySysModuleUserId);
router.post('/sa_module_document', saModuleDocumentController.addRow);
router.put('/sa_module_document/:id', saModuleDocumentController.updateRow);
router.delete('/sa_module_document/:id', saModuleDocumentController.deleteRow);
router.get('/sa_module_document/export', saModuleDocumentController.exportDataExcel);

// For saPasswordPolicyController
router.get('/sa_policy', saPasswordPolicyController.getPasswordPolicy); // L1: getPolicy เป็นฟังก์ชันภายใน (คืนค่า ไม่ตอบ res) ทำให้คำขอค้าง
router.get('/sa_password_policy', saPasswordPolicyController.getPasswordPolicy);
router.put('/sa_password_policy/:policy', saPasswordPolicyController.updatePolicy);

// For saDocNumberBranchController
router.get('/sa_doc_number_branch/overview', saMasterToolsController.docNumberBranchOverview);
router.get('/sa_doc_number_branch', saDocNumberBranchController.fetchByBranch);
router.put('/sa_doc_number_branch/:branchId/:docId', saDocNumberBranchController.upsertSingle);
router.delete('/sa_doc_number_branch/:branchId/:docId', saDocNumberBranchController.deleteSingle);
router.get('/sa_doc_number_branch/reset_list', saAuthController.requireAdmin, saMasterToolsController.docResetList);
router.post('/sa_doc_number_branch/reset_preview', saAuthController.requireAdmin, saMasterToolsController.docResetPreview);
router.post('/sa_doc_number_branch/reset_many', saAuthController.requireAdmin, saMasterToolsController.docResetMany);

// For saUserBranchController
router.get('/sa_user_branch/:userId', saUserBranchController.getBranchesByUserId);
router.put('/sa_user_branch/:userId', saUserBranchController.updateBranchesByUserId);

// For saUserController — inject role for all user CRUD
router.get('/sa_user', saAuthController.injectUserRole, saUserController.getAllUser);
router.get('/sa_user/usage', saMasterToolsController.fetchUserUsage);
router.get('/sa_user/:id/summary', saMasterToolsController.fetchUserSummary);
router.post('/sa_user', saAuthController.injectUserRole, saUserController.createUser);
router.put('/sa_user/:id', saAuthController.injectUserRole, saUserController.updateUser);
router.delete('/sa_user/:id', saAuthController.injectUserRole, saUserController.deleteUser);

// For saUserDocumentController
router.get('/sa_user_document/overview', saPermToolsController.userDocOverview);
router.put('/sa_user_document/:userId', saUserDocumentController.updateRowsByUserId);
router.delete('/sa_user_document/:userId', saUserDocumentController.deleteRowsByUserId);

// For saUserMenuController
router.get('/sa_user_menu/overview', saPermToolsController.userMenuOverview);
router.post('/sa_user_menu/:userId/pull_groups', saPermToolsController.pullGroupsToUser);
router.put('/sa_user_menu/:userId', saUserMenuController.updateUserMenu);
router.delete('/sa_user_menu/:userId', saUserMenuController.deleteUserMenu);

// For saModuleApproverController
router.get('/sa_module_approver/overview', saPermToolsController.approverOverview);
router.get('/sa_module_approver/by_menu/:menuId', saModuleApproverController.fetchByMenu);
router.put('/sa_module_approver/reorder',         saModuleApproverController.reorder);

// For saSmtpConfigController
router.get('/sa_smtp_config',  saSmtpConfigController.getConfig);
router.put('/sa_smtp_config',  saSmtpConfigController.upsertConfig);

// For saDashboardController
router.get('/dashboard/stats',   saDashboardController.getStats);
router.get('/dashboard/db_size', saDashboardController.getDbSize);
router.get('/dashboard/home_kpi', saDashboardController.getHomeKpi);

// เมนูโปรดของผู้ใช้ (หน้าหลัก)
router.get('/sa_favorite_menu', saFavoriteMenuController.getFavorites);
router.put('/sa_favorite_menu', saFavoriteMenuController.saveFavorites);
// หมายเหตุบริษัทในแผงคู่มือหน้าจอ (controller ตรวจสิทธิ์แก้ไขของเมนูนั้นเอง)
router.get('/sa_menu_help_note/:target', saMenuHelpNoteController.getNote);
router.put('/sa_menu_help_note/:target', saMenuHelpNoteController.saveNote);

// ตั้งค่าหน้าล็อกอิน (ใช้ร่วมทุกฐานข้อมูล) — GET สาธารณะ, PUT เฉพาะผู้พัฒนาระบบ; โลโก้ ≤ 1MB (ตรวจใน controller), พื้นหลัง ≤ 3MB
saLoginBrandingController.ensureDirs();
const brandingUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, saLoginBrandingController.IMAGE_DIR),
        filename: (req, file, cb) => cb(null, `login_${file.fieldname === 'logo' ? 'logo' : 'bg'}_${Date.now()}${path.extname(file.originalname).toLowerCase()}`),
    }),
    limits: { fileSize: 3 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (!['image/jpeg', 'image/png'].includes(file.mimetype)) return cb(new Error('Only PNG or JPG images are allowed.'), false);
        cb(null, true);
    },
}).fields([{ name: 'logo', maxCount: 1 }, { name: 'background', maxCount: 1 }]);
router.get('/login_branding', saLoginBrandingController.getBranding);
router.put('/login_branding', saAuthController.requireDeveloper, (req, res, next) => brandingUpload(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.code === 'LIMIT_FILE_SIZE' ? 'ไฟล์ใหญ่เกิน 3 MB' : err.message });
    next();
}), saLoginBrandingController.saveBranding);

// For saUserAuditLogController
router.get('/user_audit_log',              saAuthController.injectUserRole, saUserAuditLogController.getList);
router.get('/user_audit_log/stats',        saAuthController.injectUserRole, saUserAuditLogController.getStats);
router.get('/user_audit_log/users',        saAuthController.injectUserRole, saUserAuditLogController.getUsers);
router.get('/user_audit_log/counts',       saAuthController.requireDeveloper, saUserAuditLogController.getCounts);
router.delete('/user_audit_log/reset',     saAuthController.requireDeveloper, saUserAuditLogController.deleteLog);

// For saSystemResetController — ล้างธุรกรรมทุกโมดูลเพื่อเริ่มต้นใหม่ (ผู้พัฒนาระบบเท่านั้น)
router.get('/system_reset/counts', saAuthController.requireDeveloper, saSystemResetController.getCounts);
router.post('/system_reset',       saAuthController.requireDeveloper, saSystemResetController.resetAll);

// ตรวจสิทธิ์ตามเมนูที่ backend — หน้าตรวจตารางจับคู่ + โหมด log/enforce (developer เท่านั้น, user 2026-12-04)
router.get('/perm/overview', saAuthController.requireDeveloper, saPermController.getOverview);
router.get('/perm/denials',  saAuthController.requireDeveloper, saPermController.getDenials);
router.put('/perm/setting',  saAuthController.requireDeveloper, saPermController.updateSetting);

// For saAttachmentController — ไฟล์แนบท้ายรายการ (generic, ใช้ร่วมกันได้ทุกโมดูล) — batch ต้องมาก่อน route เปล่า
// ด้านล่างไม่ได้ เพราะเป็นคนละ path segment (/attachment/batch vs /attachment) จึงไม่ชนกัน
// ห่อ attachmentUpload.single ด้วย error handler ของตัวเอง เพราะ error จาก fileFilter/limits ของ multer (เช่น
// ประเภทไฟล์ไม่ถูกต้อง, ไฟล์ใหญ่เกิน) จะหลุดไปเจอ error handler กลางของแอปซึ่งตอบ 500 เสมอ ไม่ใช่ 400 ที่ควรจะเป็น
router.post('/attachment', (req, res, next) => {
    attachmentUpload.single('file')(req, res, (err) => {
        if (err) return res.status(400).json({ message: err.message || 'อัปโหลดไฟล์ล้มเหลว' });
        next();
    });
}, saAttachmentController.uploadAttachment);
router.get('/attachment/batch',  saAttachmentController.fetchByEntities);
router.get('/attachment',        saAttachmentController.fetchByEntity);
router.delete('/attachment/:id', saAttachmentController.deleteAttachment);

module.exports = router;
