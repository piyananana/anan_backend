// index.js
const express = require('express');
const cors = require('cors');
require('dotenv').config();
const path = require('path');
const dbMiddleware = require('./middlewares/dbMiddleware'); 
const { authMiddleware } = require('./middlewares/authMiddleware');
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

// ROUTES
// cd = Common Data
const cdRoutes = require('./routes/cd');
app.use('/api/cd', cdRoutes);
// ----------------

// gl = General Ledger
const glRoutes = require('./routes/gl');
app.use('/api/gl', glRoutes);
// ----------------

// ar = Accounts Receivable
const arRoutes = require('./routes/ar');
app.use('/api/ar', arRoutes);
// ----------------

// vt = VAT Transactions
const vtRoutes = require('./routes/vt');
app.use('/api/vt', vtRoutes);
// ----------------

// ap = Accounts Payable
const apRoutes = require('./routes/ap');
app.use('/api/ap', apRoutes);
// ----------------

// cm = Cash Management
const cmRoutes = require('./routes/cm');
app.use('/api/cm', cmRoutes);
// ----------------

// im = Inventory Management
const imRoutes = require('./routes/im');
app.use('/api/im', imRoutes);
// ----------------

// po = Purchasing (Purchase Order + Purchase Requisition, รวมกันเพราะ PR เป็นส่วนหนึ่งของ workflow จัดซื้อเดียวกัน
// — pr_transaction/* จึงย้ายมาอยู่ใต้ /api/po ด้วย ไม่มี /api/pr แยกต่างหากอีกต่อไป)
const poRoutes = require('./routes/po');
app.use('/api/po', poRoutes);
// ----------------

// so = Sales (Sale Order) — มิเรอร์ po (Purchase Order) ฝั่งขาย
const soRoutes = require('./routes/so');
app.use('/api/so', soRoutes);
// ----------------

// mo = Manufacturing (Manufacturing Order) — sys_module='61'
const moRoutes = require('./routes/mo');
app.use('/api/mo', moRoutes);
// ----------------

// sa = System Administration
const saRoutes = require('./routes/sa');
const saPasswordPolicyController = require('./controllers/sa/saPasswordPolicyController');
const saBackupService = require('./services/saBackupService');
const saDatabaseService = require('./services/saDatabaseService');
const { dropLegacyTables } = require('./utils/legacyCleanup');
app.use('/api/sa', saRoutes);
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
