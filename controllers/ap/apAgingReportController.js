// controllers/ap/apAgingReportController.js
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { apReportFilters } = require('../../utils/apReportFilter');
// รายงานเจ้าหนี้คงค้างตามอายุหนี้ (AP Aging Report)

const getAgingReport = async (req, res) => {
    const {
        as_of_date,
        branch_id,
        vendor_group_id,
        vendor_code_from,
        vendor_code_to,
    } = req.query;

    const asOf   = as_of_date || today();
    const client = await req.dbPool.connect();
    try {
        // idempotent migration
        await client.query(
            `ALTER TABLE ap_vendor ADD COLUMN IF NOT EXISTS credit_limit NUMERIC(18,4) NOT NULL DEFAULT 0`
        ).catch(() => {});

        const params  = [asOf];
        const filters = [];

        // ตัวกรองผู้ขายมาตรฐาน (ช่วงรหัส หลายกลุ่ม ประเภท หลายสาขา สกุลเงิน) — utils/apReportFilter.js
        filters.push(...apReportFilters(req.query, params, { t: 't', v: 'v', code: 't.vendor_code' }));

        const extraFilters = filters.length > 0
            ? 'AND ' + filters.join('\n              AND ')
            : '';

        // ดึงธุรกรรม AP ที่ยังค้างชำระ: ตั้งหนี้(10) + เพิ่มหนี้(50) + เพิ่มหนี้ใบแจ้งหนี้(55 — เดิมตกหล่น)
        const result = await client.query(`
            SELECT
                -- ข้อมูลผู้ขาย
                t.vendor_id,
                t.vendor_code,
                t.vendor_name_th,
                v.vendor_name_en,
                v.vendor_type,
                v.vendor_group_id,
                vg.group_code      AS vendor_group_code,
                vg.group_name_thai AS vendor_group_name,
                COALESCE(v.credit_limit, 0) AS credit_limit,
                -- ข้อมูลเอกสาร
                t.doc_no,
                d.doc_code,
                d.doc_name_thai,
                d.sys_doc_type,
                t.doc_date,
                t.due_date,
                t.currency_code,
                t.balance_amount_lc,
                -- ข้อมูลสาขา
                t.branch_id,
                b.branch_code,
                b.branch_name_thai,
                -- ใบขออนุมัติจ่ายที่ยังไม่จ่าย (ร่าง/รออนุมัติ/อนุมัติแล้ว) ที่มีเอกสารนี้ — รายงานกำหนดชำระแสดงเป็นป้าย (2026-12-02)
                (SELECT r.run_number FROM ap_payment_run_detail rd JOIN ap_payment_run r ON r.id = rd.run_id
                  WHERE rd.ap_transaction_id = t.id AND r.status IN ('Draft', 'Submitted', 'Approved')
                  ORDER BY r.id DESC LIMIT 1) AS payment_run_no,
                -- จำนวนวันค้างชำระ (ลบถ้ายังไม่ถึงกำหนด)
                ($1::date - COALESCE(t.due_date, t.doc_date)::date) AS days_overdue
            FROM ap_transaction t
            JOIN sa_module_document d  ON t.doc_id   = d.id
            LEFT JOIN cd_branch b      ON b.id        = t.branch_id
            LEFT JOIN ap_vendor v      ON v.id        = t.vendor_id
            LEFT JOIN ap_vendor_group vg ON vg.id     = v.vendor_group_id
            WHERE t.status = 'Posted'
              AND t.balance_amount_lc > 0.005
              AND d.sys_module = '21'
              AND d.sys_doc_type IN ('10', '50', '55')
              AND t.doc_date <= $1::date
              ${extraFilters}
            ORDER BY t.vendor_code ASC, COALESCE(t.due_date, t.doc_date) ASC
        `, params);

        // จัดกลุ่มตามผู้ขาย
        const vendorMap = new Map();
        for (const row of result.rows) {
            const vid = row.vendor_id;
            if (!vendorMap.has(vid)) {
                vendorMap.set(vid, {
                    vendor_id:          vid,
                    vendor_code:        row.vendor_code,
                    vendor_name_th:     row.vendor_name_th,
                    vendor_name_en:     row.vendor_name_en,
                    vendor_type:        row.vendor_type,
                    vendor_group_id:    row.vendor_group_id,
                    vendor_group_code:  row.vendor_group_code,
                    vendor_group_name:  row.vendor_group_name,
                    credit_limit:       Number(row.credit_limit || 0),
                    invoices: [],
                });
            }
            vendorMap.get(vid).invoices.push({
                doc_no:            row.doc_no,
                doc_code:          row.doc_code,
                doc_name_thai:     row.doc_name_thai,
                sys_doc_type:      row.sys_doc_type,
                doc_date:          row.doc_date,
                due_date:          row.due_date,
                currency_code:     row.currency_code,
                balance_amount_lc: Number(row.balance_amount_lc),
                days_overdue:      Number(row.days_overdue),
                payment_run_no:    row.payment_run_no || null,
                branch_code:       row.branch_code,
                branch_name_thai:  row.branch_name_thai,
            });
        }

        res.json(Array.from(vendorMap.values()));
    } catch (err) {
        console.error('AP Aging Report error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { getAgingReport };
