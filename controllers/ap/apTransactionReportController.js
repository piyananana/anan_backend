// controllers/ap/apTransactionReportController.js
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { apReportFilters, strs } = require('../../utils/apReportFilter');
// รายงานธุรกรรมเจ้าหนี้ — ยอดสรุปและรายละเอียดตามประเภทเอกสาร
// แบบใหม่ (user 2026-12-02, project_ap_redesign_parts ส่วนที่ 1): ตัวกรองผู้ขายมาตรฐาน, หลายสถานะ (ค่าตั้งต้น Posted),
//   หลายประเภทเอกสาร, ภาษีซื้อ/สกุลเงิน/เลขที่ใบกำกับผู้ขาย, รวมลด/เพิ่มหนี้ใบแจ้งหนี้ (35/55) ที่เดิมตกหล่น

// AP doc types: ตั้งหนี้(10) ลดหนี้(30,35) เพิ่มหนี้(50,55) จ่ายมัดจำ(60) รับคืนมัดจำ(65) จ่ายชำระ(80)
const AP_TYPES = ['10', '30', '35', '50', '55', '60', '65', '80'];

const getTransactionReport = async (req, res) => {
    const { date_from, date_to, sort_by } = req.query; // sort_by: 'vendor' | 'doc_type'

    const dateFrom = date_from || today();
    const dateTo   = date_to   || today();

    const client = await req.dbPool.connect();
    try {
        // Fixed params: $1=dateFrom, $2=dateTo, $3=AP_TYPES
        const params  = [dateFrom, dateTo, AP_TYPES];
        const filters = apReportFilters(req.query, params, { t: 't', v: 'v', code: 't.vendor_code' });
        const statuses = strs(req.query.statuses).filter(x => ['Posted', 'Draft', 'Void'].includes(x));
        params.push(statuses.length ? statuses : ['Posted']);
        filters.push(`t.status = ANY($${params.length}::text[])`);
        const types = strs(req.query.sys_doc_types).filter(x => AP_TYPES.includes(x));
        if (types.length) { params.push(types); filters.push(`d.sys_doc_type = ANY($${params.length}::text[])`); }

        const extraFilters = filters.length > 0 ? 'AND ' + filters.join('\n              AND ') : '';
        const innerOrder = sort_by === 'doc_type'
            ? 'd.sys_doc_type ASC, t.doc_date ASC, t.doc_no ASC'
            : 't.doc_date ASC, t.doc_no ASC';

        const result = await client.query(`
            SELECT
                t.vendor_id,
                t.vendor_code,
                t.vendor_name_th,
                v.vendor_name_en,
                t.id           AS txn_id,
                t.doc_no,
                t.doc_date,
                t.ref_doc_no,
                t.tax_invoice_no,
                t.total_amount_lc,
                t.before_vat_lc, t.vat_amount_lc, t.wht_amount_lc,
                t.currency_code, t.total_amount_fc, t.exchange_rate,
                t.status, t.branch_id,
                d.doc_code, d.doc_name_eng,
                d.doc_name_thai,
                d.sys_doc_type
            FROM ap_transaction t
            JOIN sa_module_document d  ON d.id = t.doc_id
            LEFT JOIN ap_vendor v      ON v.id = t.vendor_id
            WHERE d.sys_doc_type  = ANY($3::text[])
              AND t.doc_date     >= $1::date
              AND t.doc_date     <= $2::date
              ${extraFilters}
            ORDER BY
                t.vendor_code ASC,
                ${innerOrder}
        `, params);

        // จัดกลุ่มตาม vendor
        const vendorMap = new Map();
        for (const row of result.rows) {
            const vid = row.vendor_id;
            if (!vendorMap.has(vid)) {
                vendorMap.set(vid, {
                    vendor_id:      vid,
                    vendor_code:    row.vendor_code,
                    vendor_name_th: row.vendor_name_th,
                    vendor_name_en: row.vendor_name_en,
                    pi_amount:   0,  // '10'
                    cn_amount:   0,  // '30','35'
                    dn_amount:   0,  // '50','55'
                    adv_amount:  0,  // '60'
                    ret_amount:  0,  // '65'
                    pay_amount:  0,  // '80'
                    transactions: [],
                });
            }
            const vend = vendorMap.get(vid);
            const amt  = Number(row.total_amount_lc || 0);
            const sdt  = row.sys_doc_type;

            if      (sdt === '10')                 vend.pi_amount  += amt;
            else if (sdt === '30' || sdt === '35') vend.cn_amount  += amt;
            else if (sdt === '50' || sdt === '55') vend.dn_amount  += amt;
            else if (sdt === '60')                 vend.adv_amount += amt;
            else if (sdt === '65')                 vend.ret_amount += amt;
            else if (sdt === '80')                 vend.pay_amount += amt;

            vend.transactions.push({
                txn_id:          row.txn_id,
                doc_no:          row.doc_no,
                doc_date:        row.doc_date,
                ref_doc_no:      row.ref_doc_no || '',
                tax_invoice_no:  row.tax_invoice_no || '',
                doc_name_thai:   row.doc_name_thai,
                doc_name_eng:    row.doc_name_eng,
                doc_code:        row.doc_code,
                sys_doc_type:    sdt,
                status:          row.status,
                currency_code:   row.currency_code,
                total_amount_fc: Number(row.total_amount_fc || 0),
                exchange_rate:   Number(row.exchange_rate || 1),
                before_vat_lc:   Number(row.before_vat_lc || 0),
                vat_amount_lc:   Number(row.vat_amount_lc || 0),
                wht_amount_lc:   Number(row.wht_amount_lc || 0),
                total_amount_lc: amt,
            });
        }

        res.json(Array.from(vendorMap.values()));
    } catch (err) {
        console.error('AP Transaction Report error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { getTransactionReport };
