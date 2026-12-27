// controllers/ap/apPreCloseCheckController.js
// ตรวจสอบสถานะก่อนปิดปี AP (หน้าจอแบบใหม่ user 2026-12-02, project_ap_redesign_parts ส่วนที่ 2 — แบบเดียวกับ AR)
//   GET /api/ap/year_end/pre_close_check?fiscal_year_id=12   (period_year=2025 แบบเดิมยังใช้ได้ = ปีปฏิทิน)
//   ช่วงปี = วันเริ่ม–วันสิ้นปีบัญชี (เดิมใช้ EXTRACT(YEAR) = ปีปฏิทิน)
//   รายการตรวจ: เอกสารร่าง (ต้องแก้) · ใบขออนุมัติจ่าย/ชุดจ่ายที่ยังไม่จ่าย · มัดจำจ่ายคงเหลือ · ใบลดหนี้ยังไม่ตัด
//              · ปรับมูลค่า FX สิ้นปี · งวด AP ที่ยังเปิด (เตือน)
//   กระทบยอด ณ วันสิ้นปี แยกตามบัญชีเจ้าหนี้ที่เอกสาร AP ใช้ (ap_account_id)
//     เดิม: ยอดคงค้างปัจจุบันของ 10/50 เทียบยอด GL ทุกปีรวมกัน (นับยอดยกมาซ้ำ, ไม่นับ 55/ลดหนี้ยังไม่ตัด, ไม่ใช่ ณ สิ้นปี)
//     AP: ตั้งหนี้/เพิ่มหนี้ − ตัดชำระ/ลดหนี้ที่ลงวันที่ถึงสิ้นปี − ใบลดหนี้ที่ยังไม่ตัด + ผลปรับมูลค่า FX ที่ยังไม่กลับรายการ ณ สิ้นปี
//     GL: ยอดเครดิตสุทธิของบัญชีเดียวกันในงวดของปีบัญชีนี้ (รวมงวดยกยอด) — แบบเดียวกับงบดุล
const { httpStatus } = require('../../utils/httpStatus');
const { ymd } = require('../../utils/dateUtil');

const DR = ['10', '50', '55'];   // ตั้งหนี้ / เพิ่มหนี้ → เพิ่มเจ้าหนี้
const CN = ['30', '35'];         // ลดหนี้ → ลดเจ้าหนี้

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
            SELECT t.id, t.doc_no, t.doc_date, t.vendor_code, t.vendor_name_th, t.total_amount_lc, d.doc_code, d.doc_name_thai
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.status = 'Draft' AND d.sys_module = '21' AND t.doc_date BETWEEN $1::date AND $2::date
             ORDER BY t.doc_date, t.doc_no`, [start, end]);
        // 2. ใบขออนุมัติจ่าย / ชุดจ่ายที่ยังไม่จ่าย (ร่าง/รออนุมัติ/อนุมัติแล้ว)
        const openRuns = await rows(`
            SELECT r.id, r.run_number AS doc_no, r.run_date AS doc_date, r.status, r.total_amount_lc, 'run' AS kind
              FROM ap_payment_run r
             WHERE r.status IN ('Draft', 'Submitted', 'Approved') AND r.run_date <= $1::date
             ORDER BY r.run_date, r.run_number`, [end]).catch(() => []);
        const openBatches = await rows(`
            SELECT b.id, b.batch_no AS doc_no, b.payment_date AS doc_date, b.status, b.total_amount_lc, 'bulk' AS kind
              FROM ap_bulk_payment b
             WHERE b.status IN ('Draft', 'Submitted', 'Approved') AND b.payment_date <= $1::date
             ORDER BY b.payment_date, b.batch_no`, [end]).catch(() => []);
        // 3. มัดจำจ่ายคงเหลือ
        const openAdv = await rows(`
            SELECT t.id, t.doc_no, t.doc_date, t.vendor_code, t.vendor_name_th, t.balance_amount_lc, d.doc_name_thai
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE d.sys_doc_type = '60' AND t.status NOT IN ('Void', 'Deleted', 'Draft')
               AND t.balance_amount_lc > 0.005 AND t.doc_date <= $1::date
             ORDER BY t.doc_date, t.doc_no`, [end]);
        // 4. ใบลดหนี้ที่ยังไม่ตัดกับใบตั้งหนี้
        const openCn = await rows(`
            SELECT t.id, t.doc_no, t.doc_date, t.vendor_code, t.vendor_name_th, t.balance_amount_lc
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE d.sys_doc_type = ANY($2::text[]) AND t.status = 'Posted' AND t.balance_amount_lc > 0.005 AND t.doc_date <= $1::date
             ORDER BY t.doc_date, t.doc_no`, [end, CN]);
        // 5. ปรับมูลค่า FX สิ้นปี — จำเป็นเมื่อมีเจ้าหนี้สกุลเงินต่างประเทศคงค้าง ณ สิ้นปี
        const foreign = (await client.query(`
            SELECT COUNT(*)::int AS n
              FROM ap_transaction t JOIN sa_module_document d ON d.id = t.doc_id
              JOIN cd_currency cur ON cur.currency_code = t.currency_code
             WHERE d.sys_doc_type = ANY($2::text[]) AND t.status = 'Posted' AND t.balance_amount_lc > 0.005
               AND t.doc_date <= $1::date AND cur.base_currency_flag IS NOT TRUE`, [end, DR])).rows[0].n;
        const reval = await rows(`
            SELECT r.id, r.reval_date, r.method, r.status, r.total_fx_gain_loss, h.doc_no AS gl_doc_no FROM ap_fx_revaluation r LEFT JOIN gl_entry_header h ON h.id = r.gl_entry_id
             WHERE r.status = 'Posted' AND r.reval_date BETWEEN ($1::date - INTERVAL '31 days') AND $1::date
             ORDER BY r.reval_date DESC`, [end]).catch(() => []);
        // 6. งวด AP ที่ยังเปิด
        const openPeriods = fy.id
            ? await rows(`SELECT period_name FROM gl_posting_period WHERE fiscal_year_id = $1 AND COALESCE(ap_status, 'OPEN') = 'OPEN' ORDER BY period_start_date`, [fy.id]).catch(() => [])
            : [];

        // 7. กระทบยอด ณ สิ้นปี แยกบัญชีเจ้าหนี้
        const apRows = await rows(`
            WITH applied AS (
                SELECT a.applied_to_id AS id, SUM(a.applied_amount_lc) AS amt
                  FROM ap_transaction_apply a JOIN ap_transaction p ON p.id = a.transaction_id
                 WHERE a.apply_type IN ('invoice', 'cn') AND p.status IN ('Posted', 'Paid') AND p.doc_date <= $1::date
                 GROUP BY a.applied_to_id
            ), used AS (
                SELECT a.transaction_id AS id, SUM(a.applied_amount_lc) AS amt
                  FROM ap_transaction_apply a
                 WHERE a.apply_type IN ('invoice', 'cn') AND a.applied_date <= $1::date
                 GROUP BY a.transaction_id
            ), reval AS (
                -- fx_gain_loss ของ AP = ยอดหลังปรับ − ยอดเดิม (บวก = เจ้าหนี้เพิ่ม)
                SELECT dt.invoice_id AS id, SUM(dt.fx_gain_loss) AS amt
                  FROM ap_fx_revaluation_detail dt JOIN ap_fx_revaluation h ON h.id = dt.revaluation_id
                 WHERE h.status = 'Posted' AND h.reval_date <= $1::date AND (h.reversal_date IS NULL OR h.reversal_date > $1::date)
                 GROUP BY dt.invoice_id
            )
            SELECT t.ap_account_id,
                   SUM(CASE WHEN d.sys_doc_type = ANY($2::text[])
                            THEN t.total_amount_lc - COALESCE(ap.amt, 0) + COALESCE(rv.amt, 0)
                            ELSE -(t.total_amount_lc - COALESCE(us.amt, 0)) END) AS ap_balance
              FROM ap_transaction t
              JOIN sa_module_document d ON d.id = t.doc_id
              LEFT JOIN applied ap ON ap.id = t.id
              LEFT JOIN used us ON us.id = t.id
              LEFT JOIN reval rv ON rv.id = t.id
             WHERE t.status IN ('Posted', 'Paid') AND t.doc_date <= $1::date
               AND d.sys_doc_type = ANY($3::text[]) AND t.ap_account_id IS NOT NULL
             GROUP BY t.ap_account_id`, [end, DR, [...DR, ...CN]]);
        const accIds = apRows.map(r => r.ap_account_id);
        const glRows = accIds.length === 0 ? [] : await rows(`
            SELECT d.account_id, SUM(d.credit_lc - d.debit_lc) AS gl_balance
              FROM gl_entry_detail d
              JOIN gl_entry_header h ON h.id = d.header_id AND h.status = 'Posted'
              JOIN gl_posting_period p ON p.id = h.period_id
             WHERE d.account_id = ANY($1::int[])
               AND ${fy.id ? 'p.fiscal_year_id = $2' : 'h.doc_date BETWEEN $2::date AND $3::date'}
             GROUP BY d.account_id`, fy.id ? [accIds, fy.id] : [accIds, start, end]);
        const accInfo = accIds.length === 0 ? [] : await rows(
            `SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [accIds]);
        const glMap = new Map(glRows.map(r => [r.account_id, Number(r.gl_balance)]));
        const reconcile = apRows.map(r => {
            const a = accInfo.find(x => x.id === r.ap_account_id) || {};
            const ap = Number(r.ap_balance || 0), gl = glMap.get(r.ap_account_id) || 0;
            return { account_id: r.ap_account_id, account_code: a.account_code || '', account_name_thai: a.account_name_thai || '', account_name_eng: a.account_name_eng || '',
                     ap_balance: ap, gl_balance: gl, diff: ap - gl };
        }).sort((x, y) => x.account_code.localeCompare(y.account_code));
        const apTotal = reconcile.reduce((s, r) => s + r.ap_balance, 0);
        const glTotal = reconcile.reduce((s, r) => s + r.gl_balance, 0);

        res.json({
            fiscal_year_id: fy.id, fy_code: fy.fy_code, year_start: start, year_end: end,
            draft_count: drafts.length, draft_docs: drafts,
            open_run_count: openRuns.length + openBatches.length, open_run_docs: [...openRuns, ...openBatches],
            open_advance_count: openAdv.length, open_advance_docs: openAdv,
            open_cn_count: openCn.length, open_cn_docs: openCn,
            foreign_open_count: foreign, fx_revaluations: reval,
            open_ap_periods: openPeriods.map(p => p.period_name),
            reconcile,
            ap_module_balance: apTotal, gl_ap_balance: glTotal, reconcile_diff: Math.abs(apTotal - glTotal),
            can_proceed: drafts.length === 0,
        });
    } catch (err) {
        console.error('AP preCloseCheck error:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { preCloseCheck };
