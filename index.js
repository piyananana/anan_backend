// index.js
const express = require('express');
const cors = require('cors');
require('dotenv').config();
const path = require('path');
const dbMiddleware = require('./middlewares/dbMiddleware'); 
const { authMiddleware } = require('./middlewares/authMiddleware');
const perm = require('./middlewares/permMiddleware');
const history = require('connect-history-api-fallback');

const app = express();
const port = process.env.PORT || 8888;
const host = '0.0.0.0'; // ฟังทุก interface

app.use(cors()); 
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

// *** เพิ่มการจัดการ Static Files สำหรับ Flutter Web ***
const flutterWebPath = path.join(__dirname, 'build', 'web');    // กำหนด path ไปยังโฟลเดอร์ build/web ของโปรเจกต์ Flutter ของคุณ
app.use(express.static(flutterWebPath));

app.use(dbMiddleware);
app.use(authMiddleware); // ตรวจ token ทุก /api ยกเว้นล็อกอิน/รายชื่อฐานข้อมูล/หน้าล็อกอิน — ผู้ใช้มาจาก token เท่านั้น
app.use(perm.permMiddleware); // ตรวจสิทธิ์ตามเมนู (config/permMap.json) — router ต้อง mount ผ่าน mountApi ด้านล่าง
app.use(require('./utils/permAudit').permAuditMiddleware); // คำขอเขียนสิทธิ์/ผู้ใช้ของ SA: ตั้งผู้เปลี่ยนให้ trigger บันทึก sa_perm_change_log

// *** เพิ่ม Middleware 'history' ก่อนการให้บริการไฟล์ static ***
// โดยให้แน่ใจว่าไฟล์ที่ถูกเรียกใช้ไม่ใช่เส้นทาง API
app.use(history({
    rewrites: [
        {
            from: /^\/api\/.*$/,
            to: function(context) {
                return context.parsedUrl.path;
            }
        }
    ]
}));

// *** ให้บริการไฟล์ Static ของ Flutter Web ***
app.get('/', (req, res) => {
    res.sendFile(path.join(flutterWebPath, 'index.html'));
});

// ROUTES — mountApi = app.use + ลงทะเบียนให้ตัวตรวจสิทธิ์รู้จัก route
const mountApi = (mount, router) => { perm.register(mount, router); app.use(mount, router); };
// cd = Common Data
const cdRoutes = require('./routes/cd');
mountApi('/api/cd', cdRoutes);
// ----------------

// gl = General Ledger
const glRoutes = require('./routes/gl');
mountApi('/api/gl', glRoutes);
// ----------------

// ar = Accounts Receivable
const arRoutes = require('./routes/ar');
mountApi('/api/ar', arRoutes);
// ----------------

// vt = VAT Transactions
const vtRoutes = require('./routes/vt');
mountApi('/api/vt', vtRoutes);
// ----------------

// ap = Accounts Payable
const apRoutes = require('./routes/ap');
mountApi('/api/ap', apRoutes);
// ----------------

// cm = Cash Management
const cmRoutes = require('./routes/cm');
mountApi('/api/cm', cmRoutes);
// ----------------

// im = Inventory Management
const imRoutes = require('./routes/im');
mountApi('/api/im', imRoutes);
// ----------------

// po = Purchasing (Purchase Order + Purchase Requisition, รวมกันเพราะ PR เป็นส่วนหนึ่งของ workflow จัดซื้อเดียวกัน
// — pr_transaction/* จึงย้ายมาอยู่ใต้ /api/po ด้วย ไม่มี /api/pr แยกต่างหากอีกต่อไป)
const poRoutes = require('./routes/po');
mountApi('/api/po', poRoutes);
// ----------------

// so = Sales (Sale Order) — มิเรอร์ po (Purchase Order) ฝั่งขาย
const soRoutes = require('./routes/so');
mountApi('/api/so', soRoutes);
// ----------------

// mo = Manufacturing (Manufacturing Order) — sys_module='61'
const moRoutes = require('./routes/mo');
mountApi('/api/mo', moRoutes);
// ----------------

// sa = System Administration
const saRoutes = require('./routes/sa');
const saPasswordPolicyController = require('./controllers/sa/saPasswordPolicyController');
const saBackupService = require('./services/saBackupService');
const saDatabaseService = require('./services/saDatabaseService');
const { dropLegacyTables } = require('./utils/legacyCleanup');
const { ensureChildIndexes } = require('./utils/ensureIndexes');
mountApi('/api/sa', saRoutes);
// ----------------

app.use('/public', express.static(path.join(__dirname, 'public')));

// Error handling middleware
app.use((err, req, res, next) => {
    console.error(err.stack);
    const status = err.status || err.statusCode || 500;
    const message = err.type === 'entity.too.large'
        ? 'ข้อมูลมีขนาดใหญ่เกินไป กรุณาแบ่งนำเข้าเป็นชุดย่อย'
        : (err.message || 'เกิดข้อผิดพลาดภายในระบบ');
    res.status(status).json({ message });
});

const startServer = async (databaseName) => {
    try {
        await saPasswordPolicyController.ensureDefaultPolicyExists(databaseName);
        await saBackupService.stopAllJobs();        // ยกเลิก job ที่กำลังรันอยู่ทั้งหมดก่อน
        // await saBackupService.setupAllJobs(databaseName);
        var allDatabases = await saDatabaseService.getDatabases();
        console.log('All databases:', allDatabases);
        allDatabases.forEach(async dbName => {
            console.log(`- ${dbName}`);
            // นโยบายรหัสผ่านทุกฐานข้อมูล (ฐานที่เปิดด้วย node index.js ทำไปแล้วด้านบน)
            if (dbName !== databaseName) {
                await saPasswordPolicyController.ensureDefaultPolicyExists(dbName).catch(() => {});
            }
            await saBackupService.setupAllJobs(dbName);
            // ตารางเดิมที่เลิกใช้ (utils/legacyCleanup.js) — ลบครั้งเดียว ฐานที่ลบแล้วไม่ทำอะไร
            try {
                const dropped = await dropLegacyTables(await saDatabaseService.getPool(dbName));
                if (dropped.length) console.log(`  dropped legacy tables in ${dbName}: ${dropped.join(', ')}`);
            } catch (e) { console.error(`legacyCleanup ${dbName}:`, e.message); }
            // หนังสือรับรองหัก ณ ที่จ่าย (50 ทวิ) + เลขที่อัตโนมัติ — sql/ap_wht_certificate.sql
            try {
                await require('./controllers/ap/apWhtCertificateController').ensureWhtCertSchema(await saDatabaseService.getPool(dbName));
            } catch (e) { console.error(`ensureWhtCertSchema ${dbName}:`, e.message); }
            // ต้นทุนเฉลี่ยระดับสินค้า × คลัง (utils/imAvgWarehouse.js) — ย้ายข้อมูลครั้งเดียว เก็บค่าก่อน/หลังใน im_avg_wh_migration_log
            try {
                const m = await require('./utils/imAvgWarehouse').migrateAvgToWarehouse(await saDatabaseService.getPool(dbName));
                if (m) console.log(`  AVG cost per item x warehouse in ${dbName}: ${m.groups} item-warehouse, ${m.rows} rows`);
            } catch (e) { console.error(`migrateAvgToWarehouse ${dbName}:`, e.message); }
            // index ของคอลัมน์ที่โยงรายการลูกกับเอกสารแม่ (utils/ensureIndexes.js) — สร้างเฉพาะที่ยังไม่มี
            try {
                const created = await ensureChildIndexes(await saDatabaseService.getPool(dbName));
                if (created.length) console.log(`  created indexes in ${dbName}: ${created.length}`);
            } catch (e) { console.error(`ensureIndexes ${dbName}:`, e.message); }
        })
        app.listen(port, host, () => {
            console.log(`Server for ANAN is running on http://${host}:${port}`);
            console.log('Time Zone:', process.env.TZ || 'Not set');
            console.log(`Connected to database: ${databaseName}`);
        });
    } catch (error) {
        console.error('Failed to start server:', error);
        process.exit(1);
    }
};

const databaseFromCommandLine = process.argv[2];
const defaultDatabaseName = databaseFromCommandLine || process.env.DB_NAME;

if (!defaultDatabaseName) {
    console.error('Error: No database name provided. Please run with a database name, e.g., node index.js yourdbname');
    process.exit(1);
}

startServer(defaultDatabaseName);
