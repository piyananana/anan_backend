// controllers/im/imStockCountRunningController.js
// เลขที่ใบตรวจนับอัตโนมัติ (im_stock_count.count_no) — รูปแบบเดียวกับ im_item_running/ar_customer_running
// redesign 2026-12-03 (IM ส่วนที่ 2 ข้อ 18): ข้ามเลขที่ใช้แล้ว (เหมือน utils/docNumber.js) + ส่วนวันที่ใช้วันที่ตรวจนับ
'use strict';

const { today } = require('../../utils/dateUtil');
const { dateSuffix } = require('../../utils/docNumber');

const ensureImStockCountRunningTable = async (client) => {
    await client.query(`
        CREATE TABLE IF NOT EXISTS im_stock_count_running (
            id                    SERIAL PRIMARY KEY,
            is_auto_numbering     BOOLEAN     NOT NULL DEFAULT true,
            format_prefix         VARCHAR(20) NOT NULL DEFAULT 'CNT',
            format_separator      VARCHAR(5)  NOT NULL DEFAULT '-',
            format_suffix_date    VARCHAR(10) NOT NULL DEFAULT '',
            running_length        SMALLINT    NOT NULL DEFAULT 6,
            next_running_number   INTEGER     NOT NULL DEFAULT 1,
            created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            created_by            VARCHAR(100),
            updated_by            VARCHAR(100)
        )
    `);
};

// date = วันที่ตรวจนับ ('YYYY-MM-DD' หรือ Date) ไม่ส่ง = วันนี้; num ไม่ส่ง = ลำดับถัดไปที่ตั้งไว้
const formatCountNo = (config, date = null, num = null) => {
    let code = config.format_prefix || '';
    if (config.format_suffix_date) code += dateSuffix(config.format_suffix_date, date || today());
    if (config.format_separator) code += config.format_separator;
    code += String(num ?? config.next_running_number).padStart(Number(config.running_length) || 6, '0');
    return code;
};

const hasCountTable = async (client) =>
    (await client.query(`SELECT to_regclass('public.im_stock_count') IS NOT NULL AS ok`)).rows[0].ok;

// ลำดับแรกตั้งแต่ start ที่เลขที่ยังไม่มีใบตรวจนับใช้ (สแกนสูงสุด MAX_SCAN เลข แล้วคืน start ถ้าหาไม่เจอ)
const MAX_SCAN = 10000;
const findFreeNumber = async (client, config, date, start) => {
    const s = Math.max(1, Number(start) || 1);
    if (!(await hasCountTable(client))) return s;
    const BATCH = 500;
    for (let offset = 0; offset < MAX_SCAN; offset += BATCH) {
        const batch = Array.from({ length: BATCH }, (_, i) => formatCountNo(config, date, s + offset + i).toUpperCase());
        const used = new Set((await client.query(
            `SELECT UPPER(count_no) AS c FROM im_stock_count WHERE UPPER(count_no) = ANY($1::text[])`, [batch])).rows.map(r => r.c));
        const i = batch.findIndex(c => !used.has(c));
        if (i >= 0) return s + offset + i;
    }
    return s;
};

// GET /im_stock_count_running
const fetchConfig = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImStockCountRunningTable(client);
        const result = await client.query(`SELECT * FROM im_stock_count_running ORDER BY id LIMIT 1`);
        if (result.rows.length === 0) return res.status(404).json({ message: 'No config found' });
        res.status(200).json(result.rows[0]);
    } catch (error) {
        console.error('Error fetching im_stock_count_running:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// GET /im_stock_count_running/preview_code?date=
const previewCode = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImStockCountRunningTable(client);
        const result = await client.query(`SELECT * FROM im_stock_count_running ORDER BY id LIMIT 1`);
        if (result.rows.length === 0) return res.status(404).json({ message: 'No config found' });
        const config = result.rows[0];
        if (!config.is_auto_numbering) return res.status(400).json({ message: 'Auto-numbering is not enabled' });
        const date = req.query.date || today();
        const num = await findFreeNumber(client, config, date, config.next_running_number);
        res.status(200).json({ count_no: formatCountNo(config, date, num) });
    } catch (error) {
        console.error('Error previewing count no:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// GET /im_stock_count_running/summary?prefix=&separator=&suffix_date=&length=&next=&date=
//   ค่าที่ส่งมาแทนค่าที่บันทึกไว้ (ดูผลของรูปแบบที่กำลังแก้ได้ก่อนบันทึก)
//   next_code = เลขที่จะออกจริง (ข้ามเลขที่ใช้แล้ว), requested_code = เลขตามลำดับที่ตั้ง, last = ใบล่าสุด, total = ใบที่ไม่ถูกลบ
const getSummary = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImStockCountRunningTable(client);
        const saved = (await client.query(`SELECT * FROM im_stock_count_running ORDER BY id LIMIT 1`)).rows[0] || {};
        const q = req.query;
        const config = {
            format_prefix: q.prefix !== undefined ? String(q.prefix).toUpperCase() : (saved.format_prefix ?? 'CNT'),
            format_separator: q.separator !== undefined ? String(q.separator) : (saved.format_separator ?? '-'),
            format_suffix_date: q.suffix_date !== undefined ? String(q.suffix_date) : (saved.format_suffix_date ?? ''),
            running_length: Math.min(10, Math.max(1, Number(q.length ?? saved.running_length ?? 6) || 6)),
            next_running_number: Math.max(1, Number(q.next ?? saved.next_running_number ?? 1) || 1),
        };
        const date = q.date || today();
        const free = await findFreeNumber(client, config, date, config.next_running_number);
        let last = null, total = 0;
        if (await hasCountTable(client)) {
            last = (await client.query(`
                SELECT count_no, to_char(count_date, 'YYYY-MM-DD') AS count_date, status FROM im_stock_count
                 WHERE status <> 'Deleted' ORDER BY created_at DESC, id DESC LIMIT 1`)).rows[0] || null;
            total = (await client.query(`SELECT COUNT(*)::int AS n FROM im_stock_count WHERE status <> 'Deleted'`)).rows[0].n;
        }
        res.status(200).json({
            next_code: formatCountNo(config, date, free),
            requested_code: formatCountNo(config, date, config.next_running_number),
            skipped: free !== config.next_running_number,
            last, total,
        });
    } catch (error) {
        console.error('Error fetching im_stock_count_running summary:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// POST /im_stock_count_running (upsert)
const saveConfig = async (req, res) => {
    const {
        is_auto_numbering, format_prefix, format_separator,
        format_suffix_date, running_length, next_running_number,
    } = req.body;
    const userName = req.headers['username'] || 'system';
    const client = await req.dbPool.connect();
    try {
        await ensureImStockCountRunningTable(client);
        const existing = await client.query(`SELECT id FROM im_stock_count_running LIMIT 1`);
        let result;
        if (existing.rows.length === 0) {
            result = await client.query(
                `INSERT INTO im_stock_count_running
                    (is_auto_numbering, format_prefix, format_separator,
                     format_suffix_date, running_length, next_running_number,
                     created_by, updated_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
                 RETURNING *`,
                [is_auto_numbering, format_prefix, format_separator,
                 format_suffix_date, running_length, next_running_number, userName]
            );
        } else {
            result = await client.query(
                `UPDATE im_stock_count_running SET
                    is_auto_numbering   = $1,  format_prefix       = $2,
                    format_separator    = $3,  format_suffix_date  = $4,
                    running_length      = $5,  next_running_number = $6,
                    updated_by = $7, updated_at = NOW()
                 WHERE id = $8
                 RETURNING *`,
                [is_auto_numbering, format_prefix, format_separator,
                 format_suffix_date, running_length, next_running_number,
                 userName, existing.rows[0].id]
            );
        }
        res.status(200).json(result.rows[0]);
    } catch (error) {
        console.error('Error saving im_stock_count_running:', error);
        res.status(500).json({ message: 'Internal server error' });
    } finally { client.release(); }
};

// ใช้ภายใน imStockCountController (ภายใน transaction ตอนสร้างใบตรวจนับ) — date = วันที่ตรวจนับ
// ข้ามเลขที่ที่มีใบตรวจนับใช้แล้ว แล้วเลื่อนตัวนับไปหลังเลขที่ออกจริง
// ไม่ได้เปิด auto-numbering คืน null ให้ผู้เรียกใช้ 'CNT-000001' จาก id แทน
const generateNextCode = async (client, date = null) => {
    await ensureImStockCountRunningTable(client);
    const result = await client.query(`SELECT * FROM im_stock_count_running ORDER BY id LIMIT 1 FOR UPDATE`);
    if (result.rows.length === 0 || !result.rows[0].is_auto_numbering) return null;
    const config = result.rows[0];
    const num = await findFreeNumber(client, config, date, config.next_running_number);
    await client.query(`UPDATE im_stock_count_running SET next_running_number = $2 WHERE id = $1`, [config.id, num + 1]);
    return formatCountNo(config, date, num);
};

module.exports = { ensureImStockCountRunningTable, fetchConfig, saveConfig, previewCode, getSummary, generateNextCode };
