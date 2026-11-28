// controllers/cm/cmBankFileExportController.js
const { ymd } = require('../../utils/dateUtil');
const { getBaseCurrencyCode } = require('../../utils/baseCurrency');
const { renderBankFile, enrichPayments } = require('../../utils/cmBankFile');
'use strict';

// GET: payments available to export for a bank account
const getPayments = async (req, res) => {
    const { bank_account_id, date_from, date_to, status } = req.query;
    if (!bank_account_id) return res.status(400).json({ error: 'ต้องระบุ bank_account_id' });

    const client = await req.dbPool.connect();
    try {
        const params = [bank_account_id];
        const wheres = ['p.bank_account_id=$1'];
        if (date_from) { params.push(date_from); wheres.push(`p.payment_date>=$${params.length}`); }
        if (date_to)   { params.push(date_to);   wheres.push(`p.payment_date<=$${params.length}`); }
        if (status && status !== 'All') { params.push(status); wheres.push(`p.status=$${params.length}`); }

        const r = await client.query(`
            SELECT p.id, p.ap_doc_no, p.payment_date, p.payment_method_type AS payment_method,
                   p.payee_name_th,
                   p.check_no, p.check_date,
                   p.amount_lc, p.currency_code, p.status,
                   ba.account_code AS bank_account_code,
                   ba.account_name_th AS bank_account_name,
                   cb.short_name AS bank_short_name
            FROM cm_payment p
            LEFT JOIN cm_bank_account ba ON ba.id = p.bank_account_id
            LEFT JOIN cd_bank         cb ON cb.id = ba.bank_id
            WHERE ${wheres.join(' AND ')}
            ORDER BY p.payment_date DESC, p.id DESC`,
            params);
        res.json(r.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
    finally { client.release(); }
};

// POST: generate export file content
const generateFile = async (req, res) => {
    const { format_id, payment_ids } = req.body;
    if (!format_id || !payment_ids || !payment_ids.length) {
        return res.status(400).json({ error: 'ต้องระบุ format_id และ payment_ids' });
    }

    const client = await req.dbPool.connect();
    try {
        // รูปแบบไฟล์ตามที่บันทึกในหน้ารูปแบบ — สร้างด้วย utils/cmBankFile.js (ตัวเดียวกับตัวอย่างไฟล์ในหน้ารูปแบบ)
        const fmtRes = await client.query(`SELECT * FROM cm_bank_file_format WHERE id=$1`, [format_id]);
        if (!fmtRes.rows.length) return res.status(404).json({ error: 'ไม่พบ format' });
        const fmt = fmtRes.rows[0];
        const baseCode = await getBaseCurrencyCode(client);
        const payments = await enrichPayments(client, payment_ids, baseCode);
        const lines = renderBankFile(fmt, payments);
        const missing = payments.filter((p) => !String(p.payee_account_number || '').trim()).length;

        const content  = lines.join('\r\n');
        const filename = `payment_export_${Date.now()}.${fmt.file_extension || 'txt'}`;
        res.json({ content, filename, format_name: fmt.format_name, row_count: payments.length, missing_account_count: missing });
    } catch (err) { res.status(500).json({ error: err.message }); }
    finally { client.release(); }
};

module.exports = { getPayments, generateFile };
