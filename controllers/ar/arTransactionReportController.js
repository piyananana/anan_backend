// controllers/ar/arTransactionReportController.js
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { ensureArDocSalesperson } = require('../../utils/docSalesperson');
const { arReportFilters, strs } = require('../../utils/arReportFilter');
// รายงานธุรกรรมลูกหนี้ — ยอดสรุปและรายละเอียดตามประเภทเอกสาร

const AR_TYPES = ['10', '30', '35', '50', '55', '60', '65', '80'];

const getTransactionReport = async (req, res) => {
    const {
        date_from, date_to,
        branch_id, customer_group_id, salesperson_id,
        customer_code_from, customer_code_to,
        sort_by,  // 'customer' | 'doc_type'
    } = req.query;

    const dateFrom = date_from || today();
    const dateTo   = date_to   || today();

    await ensureArDocSalesperson(req.dbPool);

    const client = await req.dbPool.connect();
    try {
        // Fixed params: $1=dateFrom, $2=dateTo, $3=AR_TYPES
        const params  = [dateFrom, dateTo, AR_TYPES];
        // ตัวกรองลูกค้ามาตรฐาน + สถานะ (statuses CSV ค่าตั้งต้น Posted) + ประเภทเอกสาร (sys_doc_types CSV) (2026-12-01)
        const filters = arReportFilters(req.query, params);
        const statuses = strs(req.query.statuses).filter(x => ['Posted', 'Draft', 'Void'].includes(x));
        params.push(statuses.length ? statuses : ['Posted']);
        filters.push(`t.status = ANY($${params.length}::text[])`);
        const types = strs(req.query.sys_doc_types).filter(x => AR_TYPES.includes(x));
        if (types.length) { params.push(types); filters.push(`d.sys_doc_type = ANY($${params.length}::text[])`); }

        const extraFilters = filters.length > 0
            ? 'AND ' + filters.join('\n              AND ')
            : '';

        // จัดเรียงใน SQL: customer เป็น primary, ภายใน customer sort ตาม sort_by
        const innerOrder = sort_by === 'doc_type'
            ? 'd.sys_doc_type ASC, t.doc_date ASC, t.doc_no ASC'
            : 't.doc_date ASC, t.doc_no ASC';

        const result = await client.query(`
            SELECT
                t.customer_id,
                t.customer_code,
                t.customer_name_th,
                c.customer_name_en,
                t.id           AS txn_id,
                t.doc_no,
                t.doc_date,
                t.ref_doc_no,
                t.total_amount_lc,
                t.before_vat_lc, t.vat_amount_lc, t.wht_amount_lc,
                t.currency_code, t.total_amount_fc, t.exchange_rate,
                t.status, t.branch_id,
                d.doc_code, d.doc_name_eng,
                d.doc_name_thai,
                d.sys_doc_type
            FROM ar_transaction t
            JOIN sa_module_document d  ON d.id = t.doc_id
            LEFT JOIN ar_customer   c  ON c.id = t.customer_id
            WHERE d.sys_doc_type  = ANY($3::text[])
              AND t.doc_date     >= $1::date
              AND t.doc_date     <= $2::date
              ${extraFilters}
            ORDER BY
                t.customer_code ASC,
                ${innerOrder}
        `, params);

        // จัดกลุ่มตาม customer
        const custMap = new Map();
        for (const row of result.rows) {
            const cid = row.customer_id;
            if (!custMap.has(cid)) {
                custMap.set(cid, {
                    customer_id:      cid,
                    customer_code:    row.customer_code,
                    customer_name_th: row.customer_name_th,
                    customer_name_en: row.customer_name_en,
                    inv_amount:  0,  // sys_doc_type = '10'
                    dn_amount:   0,  // '30','35'
                    cn_amount:   0,  // '50','55'
                    adv_amount:  0,  // '60'
                    ret_amount:  0,  // '65'
                    rec_amount:  0,  // '80'
                    transactions: [],
                });
            }
            const cust = custMap.get(cid);
            const amt  = Number(row.total_amount_lc || 0);
            const sdt  = row.sys_doc_type;

            if      (sdt === '10')               cust.inv_amount += amt;
            else if (sdt === '30' || sdt === '35') cust.dn_amount  += amt;
            else if (sdt === '50' || sdt === '55') cust.cn_amount  += amt;
            else if (sdt === '60')               cust.adv_amount += amt;
            else if (sdt === '65')               cust.ret_amount += amt;
            else if (sdt === '80')               cust.rec_amount += amt;

            cust.transactions.push({
                txn_id:        row.txn_id,
                doc_no:        row.doc_no,
                doc_date:      row.doc_date,
                ref_doc_no:    row.ref_doc_no || '',
                doc_name_thai: row.doc_name_thai,
                doc_name_eng:  row.doc_name_eng,
                doc_code:      row.doc_code,
                sys_doc_type:  sdt,
                status:        row.status,
                currency_code: row.currency_code,
                total_amount_fc: Number(row.total_amount_fc || 0),
                exchange_rate: Number(row.exchange_rate || 1),
                before_vat_lc: Number(row.before_vat_lc || 0),
                vat_amount_lc: Number(row.vat_amount_lc || 0),
                wht_amount_lc: Number(row.wht_amount_lc || 0),
                total_amount_lc: amt,
            });
        }

        res.json(Array.from(custMap.values()));
    } catch (err) {
        console.error('AR Transaction Report error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { getTransactionReport };
