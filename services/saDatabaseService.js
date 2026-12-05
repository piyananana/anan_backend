// services/saDatabaseService.js
const { Pool } = require('pg');
require('dotenv').config();
const ddlFilter = require('../utils/ddlFilter');

// user 2026-12-05 (project_system_review_round2 ข้อ 4): ตั้งค่า pool ผ่าน .env + รับ error ของ pool
//   DB_POOL_MAX (ค่าเริ่ม 20) · DB_POOL_IDLE_MS (30000) · DB_STATEMENT_TIMEOUT_MS (300000 = 5 นาที, 0 = ไม่จำกัด)
//   ไม่มีตัวรับ error: PostgreSQL รีสตาร์ท/ตัด connection ที่ว่าง → node หยุดทำงานทั้งตัว
const num = (v, d) => (v === undefined || v === '' || isNaN(Number(v)) ? d : Number(v));
const POOL_MAX = num(process.env.DB_POOL_MAX, 20);
const POOL_IDLE_MS = num(process.env.DB_POOL_IDLE_MS, 30000);
const STATEMENT_TIMEOUT_MS = num(process.env.DB_STATEMENT_TIMEOUT_MS, 300000);
const onPoolError = (name) => (err) => console.error(`pg pool error (${name}):`, err.message);

// สร้าง pool สำหรับฐานข้อมูลหลัก (postgres) เพื่อใช้สำหรับ query รายชื่อ db ทั้งหมด
const masterPool = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: 'postgres', // ใช้ฐานข้อมูล postgres สำหรับการ query
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
});
masterPool.on('error', onPoolError('postgres'));

// Dictionary สำหรับเก็บ connection pool ของแต่ละ database
const pools = {};

async function getPool(databaseName) {
    if (!databaseName) {
        throw new Error('Database name is required.');
    }
    if (!pools[databaseName]) {
        const pool = new Pool({
            user: process.env.DB_USER,
            host: process.env.DB_HOST,
            database: databaseName,
            password: process.env.DB_PASSWORD,
            port: process.env.DB_PORT,
            max: POOL_MAX,
            idleTimeoutMillis: POOL_IDLE_MS,
            ...(STATEMENT_TIMEOUT_MS > 0 ? { statement_timeout: STATEMENT_TIMEOUT_MS } : {}),
        });
        pool.on('error', onPoolError(databaseName));
        // ข้าม ALTER/CREATE ... IF NOT EXISTS ที่มีอยู่แล้ว (ข้อ 1) — ไม่ต้องรอ lock ของตาราง
        pools[databaseName] = ddlFilter.install(pool);
        console.log(`Created connection pool for database: ${databaseName}`);
    }
    return pools[databaseName];
}

async function getDatabases() {
    const client = await masterPool.connect();
    try {
        const res = await client.query(`
            SELECT datname AS database_name
            FROM pg_database
            WHERE datistemplate = false AND datallowconn = true AND datname NOT IN ('postgres')
            ORDER BY datname;
        `);
        return res.rows.map(row => row.database_name);
    } finally {
        client.release();
    }
}

module.exports = {
    masterPool,
    getPool,
    getDatabases,
};