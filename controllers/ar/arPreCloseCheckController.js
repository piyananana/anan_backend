// controllers/ar/arPreCloseCheckController.js
// ตรวจสอบสถานะก่อนปิดปี AR (หน้าจอแบบใหม่ user 2026-12-02, project_ar_redesign_parts ส่วนที่ 2)
//   GET /api/ar/year_end/pre_close_check?fiscal_year_id=12   (period_year=2025 แบบเดิมยังใช้ได้ = ปีปฏิทิน)
//   ช่วงปี = วันเริ่ม–วันสิ้นปีบัญชี (เดิมใช้ EXTRACT(YEAR) = ปีปฏิทิน ผิดเมื่อปีบัญชีไม่เริ่มมกราคม)
//   รายการตรวจ: เอกสารร่าง (ต้องแก้) · ใบวางบิลค้าง · มัดจำคงเหลือ · ใบลดหนี้ยังไม่ตัด · ปรับมูลค่า FX สิ้นปี
//              · ค่าเผื่อหนี้สงสัยจะสูญของปี · งวด AR ที่ยังเปิด (เตือน)
//   กระทบยอด ณ วันสิ้นปี แยกตามบัญชีลูกหนี้ที่เอกสาร AR ใช้ (ar_account_id) — เดิมรวมทุกบัญชีคุมยอด (รวม AP/สินค้า)
//     AR: ยอดเอกสารเพิ่มหนี้ − ตัดชำระ/ลดหนี้ที่ลงวันที่ถึงสิ้นปี − ใบลดหนี้ที่ยังไม่ตัด + ผลปรับมูลค่า FX ที่ยังไม่กลับรายการ ณ สิ้นปี
//     GL: ยอดสุทธิของบัญชีเดียวกันในงวดของปีบัญชีนี้ (รวมงวดยกยอด) — แบบเดียวกับงบดุล
const { httpStatus } = require('../../utils/httpStatus');
const { ymd } = require('../../utils/dateUtil');

const DR = ['10', '30', '35'];
const CN = ['50', '55'];

const preCloseCheck = async (req, res) => {
    const { fiscal_year_id, period_year } = req.query;
    const client = await req.dbPool.connect();
    try {
        let fy;
        if (fiscal_year_id) {
            fy = (await client.query(`SELECT id, fy_code, year_start_date, year_end_date FROM gl_fiscal_year WHERE id = $1`, [fiscal_year_id])).rows[0];
            if (!fy) return res.status(404).json({ error: 'fiscal year not found' });
        } else if (period_year) {
            const y = parseInt(period_year, 10);
            fy = { id: null, fy_code: String(y), year_start_date: `${y}-01-01`, year_end_date: `${y}-12-31` };
        } else {
            return res.status(400).json({ error: 'fiscal_year_id is required' });
        }
        const start = ymd(fy.year_start_date), end = ymd(fy.year_end_date);
        const rows = (sql, p) => client.query(sql, p).then(r => r.rows);

        // 1. เอกสารร่างในปี
        const drafts = await rows(`
            SELECT t.id, t.doc_no, t.doc_date, t.customer_code, t.customer_name_th, t.total_amount_lc, d.doc_code, d.doc_name_thai
              FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.status = 'Draft' AND d.sys_module = '11' AND t.doc_date BETWEEN $1::date AND $2::date
             ORDER BY t.doc_date, t.doc_no`, [start, end]);
        // 2. ใบวางบิลค้าง
        const openBc = await rows(`
            SELECT t.id, t.doc_no, t.doc_date, t.customer_code, t.customer_name_th, t.balance_amount_lc
              FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE d.sys_doc_type = '70' AND t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND t.doc_date <= $1::date
             ORDER BY t.doc_date, t.doc_no`, [end]);
        // 3. มัดจำคงเหลือ
        const openAdv = await rows(`
            SELECT t.id, t.doc_no, t.doc_date, t.customer_code, t.customer_name_th, t.balance_amount_lc, d.doc_name_thai
              FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE d.sys_doc_type IN ('60', '65') AND t.status NOT IN ('Void', 'Deleted', 'Draft')
               AND t.balance_amount_lc > 0.005 AND t.doc_date <= $1::date
             ORDER BY t.doc_date, t.doc_no`, [end]);
        // 4. ใบลดหนี้ที่ยังไม่ตัดกับใบแจ้งหนี้
        const openCn = await rows(`
            SELECT t.id, t.doc_no, t.doc_date, t.customer_code, t.customer_name_th, t.balance_amount_lc
              FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE d.sys_doc_type = ANY($2::text[]) AND t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND t.doc_date <= $1::date
             ORDER BY t.doc_date, t.doc_no`, [end, CN]);
        // 5. ปรับมูลค่า FX สิ้นปี — จำเป็นเมื่อมีหนี้สกุลเงินต่างประเทศคงค้าง ณ สิ้นปี
        const foreign = (await client.query(`
            SELECT COUNT(*)::int AS n
              FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
              JOIN cd_currency cur ON cur.currency_code = t.currency_code
             WHERE d.sys_doc_type = ANY($2::text[]) AND t.status = 'Posted' AND t.balance_amount_lc > 0.005
               AND t.doc_date <= $1::date AND cur.base_currency_flag IS NOT TRUE`, [end, DR])).rows[0].n;
        const reval = await rows(`
            SELECT id, reval_date, method, status, total_fx_gain_loss FROM ar_fx_revaluation
             WHERE status = 'Posted' AND reval_date BETWEEN ($1::date - INTERVAL '31 days') AND $1::date
             ORDER BY reval_date DESC`, [end]).catch(() => []);
        // 6. ค่าเผื่อหนี้สงสัยจะสูญของปี
        const allowance = await rows(`
            SELECT id, run_date, status, total_allowance, adjustment_amount FROM ar_allowance_run
             WHERE status = 'Posted' AND run_date BETWEEN $1::date AND $2::date ORDER BY run_date DESC`, [start, end]).catch(() => []);
        // 7. งวด AR ที่ยังเปิด
        const openPeriods = fy.id
            ? await rows(`SELECT period_name FROM gl_posting_period WHERE fiscal_year_id = $1 AND COALESCE(ar_status, 'OPEN') = 'OPEN' ORDER BY period_start_date`, [fy.id]).catch(() => [])
            : [];

        // 8. กระทบยอด ณ สิ้นปี แยกบัญชีลูกหนี้
        const arRows = await rows(`
            WITH applied AS (
                SELECT a.applied_to_id AS id, SUM(a.applied_amount_lc) AS amt
                  FROM ar_transaction_apply a JOIN ar_transaction p ON p.id = a.transaction_id
                 WHERE a.apply_type IN ('invoice', 'cn') AND p.status IN ('Posted', 'Paid') AND p.doc_date <= $1::date
                 GROUP BY a.applied_to_id
            ), used AS (
                SELECT a.transaction_id AS id, SUM(a.applied_amount_lc) AS amt
                  FROM ar_transaction_apply a
                 WHERE a.apply_type IN ('invoice', 'cn') AND a.applied_date <= $1::date
                 GROUP BY a.transaction_id
            ), reval AS (
                SELECT dt.invoice_id AS id, SUM(dt.fx_gain_loss) AS amt
                  FROM ar_fx_revaluation_detail dt JOIN ar_fx_revaluation h ON h.id = dt.revaluation_id
                 WHERE h.status = 'Posted' AND h.reval_date <= $1::date AND (h.reversal_date IS NULL OR h.reversal_date > $1::date)
                 GROUP BY dt.invoice_id
            )
            SELECT t.ar_account_id,
                   SUM(CASE WHEN d.sys_doc_type = ANY($2::text[])
                            THEN t.total_amount_lc - COALESCE(ap.amt, 0) + COALESCE(rv.amt, 0)
                            ELSE -(t.total_amount_lc - COALESCE(us.amt, 0)) END) AS ar_balance
              FROM ar_transaction t
              JOIN sa_module_document d ON d.id = t.doc_id
              LEFT JOIN applied ap ON ap.id = t.id
              LEFT JOIN used us ON us.id = t.id
              LEFT JOIN reval rv ON rv.id = t.id
             WHERE t.status IN ('Posted', 'Paid') AND t.doc_date <= $1::date
               AND d.sys_doc_type = ANY($3::text[]) AND t.ar_account_id IS NOT NULL
             GROUP BY t.ar_account_id`, [end, DR, [...DR, ...CN]]);
        const accIds = arRows.map(r => r.ar_account_id);
        const glRows = accIds.length === 0 ? [] : await rows(`
            SELECT d.account_id, SUM(d.debit_lc - d.credit_lc) AS gl_balance
              FROM gl_entry_detail d
              JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
              JOIN gl_posting_period p ON p.id = h.period_id
             WHERE d.account_id = ANY($1::int[])
               AND ${fy.id ? 'p.fiscal_year_id = $2' : 'h.doc_date BETWEEN $2::date AND $3::date'}
             GROUP BY d.account_id`, fy.id ? [accIds, fy.id] : [accIds, start, end]);
        const accInfo = accIds.length === 0 ? [] : await rows(
            `SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [accIds]);
        const glMap = new Map(glRows.map(r => [r.account_id, Number(r.gl_balance)]));
        const reconcile = arRows.map(r => {
            const a = accInfo.find(x => x.id === r.ar_account_id) || {};
            const ar = Number(r.ar_balance || 0), gl = glMap.get(r.ar_account_id) || 0;
            return { account_id: r.ar_account_id, account_code: a.account_code || '', account_name_thai: a.account_name_thai || '', account_name_eng: a.account_name_eng || '',
                     ar_balance: ar, gl_balance: gl, diff: ar - gl };
        }).sort((x, y) => x.account_code.localeCompare(y.account_code));
        const arTotal = reconcile.reduce((s, r) => s + r.ar_balance, 0);
        const glTotal = reconcile.reduce((s, r) => s + r.gl_balance, 0);

        res.json({
            fiscal_year_id: fy.id, fy_code: fy.fy_code, year_start: start, year_end: end,
            draft_count: drafts.length, draft_docs: drafts,
            open_bc_count: openBc.length, open_bc_docs: openBc,
            open_advance_count: openAdv.length, open_advance_docs: openAdv,
            open_cn_count: openCn.length, open_cn_docs: openCn,
            foreign_open_count: foreign, fx_revaluations: reval,
            allowance_runs: allowance,
            open_ar_periods: openPeriods.map(p => p.period_name),
            reconcile,
            ar_module_balance: arTotal, gl_ar_balance: glTotal, reconcile_diff: Math.abs(arTotal - glTotal),
            can_proceed: drafts.length === 0,
        });
    } catch (err) {
        console.error('preCloseCheck error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { preCloseCheck };
