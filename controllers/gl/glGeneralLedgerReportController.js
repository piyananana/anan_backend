const { httpStatus } = require('../../utils/httpStatus');
const { parseBranchIds, resolvePeriodRange } = require('../../utils/glReportRange');
// ดึงข้อมูลรายการเคลื่อนไหวสำหรับบัญชีแยกประเภท (GL Report)
const getGeneralLedgerTransactions = async (req, res) => {
    const { period_id, fiscal_year_id, account_from, account_to } = req.query;
    const branchIds = parseBranchIds(req.query);
    const client = await req.dbPool.connect();

    try {
        // ช่วงงวด: period_from_id..period_to_id (ใหม่) / period_id เดิม = งวดเดียว / ว่าง = ทุกงวดปกติของปี (ข้ามงวดยกยอด)
        let periodIds;
        if (fiscal_year_id) {
            const r = await resolvePeriodRange(client, req.query, 'single');
            if (!r || r.error) return res.json([]);
            periodIds = r.rangeIds;
        } else if (period_id) {
            periodIds = [parseInt(period_id)];
        } else {
            return res.status(400).json({ error: 'period_id or fiscal_year_id is required' });
        }
        if (periodIds.length === 0) return res.json([]);

        let sql = `
            SELECT
                d.account_id, a.account_code, a.account_name_thai, a.account_name_eng, a.normal_balance,
                COALESCE(d.branch_id, h.branch_id) AS branch_id, d.dim1_id, d.dim2_id, d.dim3_id, d.dim4_id, d.dim5_id,
                h.doc_date, doc.doc_code, h.doc_no, d.line_no,
                ref_doc.doc_code AS ref_doc_code, h.ref_doc_no, h.ref_doc_date,
                d.description, d.debit_lc, d.credit_lc
            FROM gl_entry_detail d
            JOIN gl_entry_header h ON d.header_id = h.id
            JOIN gl_account a ON d.account_id = a.id
            LEFT JOIN sa_module_document doc ON h.doc_id = doc.id
            LEFT JOIN sa_module_document ref_doc ON h.ref_doc_id = ref_doc.id
            WHERE h.period_id = ANY($1::int[])
              AND h.status = 'Posted'
        `;

        const params = [periodIds];

        // กรองช่วงรหัสบัญชี (From - To) โดยใช้ string comparison กับ account_code
        if (account_from) {
            params.push(account_from);
            sql += ` AND a.account_code >= $${params.length}`;
        }
        if (account_to) {
            params.push(account_to);
            sql += ` AND a.account_code <= $${params.length}`;
        }
        // สาขาของบรรทัด ถ้าว่างใช้ของหัวรายการ — ตรงกับยอดสะสม (sql/gl_balance_accum_trigger.sql)
        if (branchIds) {
            params.push(branchIds);
            sql += ` AND COALESCE(d.branch_id, h.branch_id) = ANY($${params.length}::int[])`;
        }
        if (req.query.account_id) {
            params.push(parseInt(req.query.account_id));
            sql += ` AND d.account_id = $${params.length}`;
        }

        // เรียงลำดับตาม รหัสบัญชี -> สาขา -> dim1 -> dim2 -> วันที่ -> เลขที่เอกสาร -> ลำดับ
        sql += ` ORDER BY a.account_code ASC, COALESCE(d.branch_id, h.branch_id) ASC, d.dim1_id ASC, d.dim2_id ASC, h.doc_date ASC, h.doc_no ASC, d.line_no ASC`;

        const result = await client.query(sql, params);
        res.json(result.rows);
    } catch (err) {
        console.error('Error in getGeneralLedgerTransactions:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally {
        client.release();
    }
};

// GET /gl_report_beginning_balance?fiscal_year_id=X&period_id=Y
// ยอดยกมา = สะสม gl_balance_accum ของทุกงวดที่มี period_number < งวดที่เลือก
const getReportBeginningBalance = async (req, res) => {
  const branchIds = parseBranchIds(req.query);
  const pool = req.dbPool;
  try {
    // ยอดยกมา = งวดยกยอด + งวดปกติก่อน "ตั้งแต่" (period_id เดิม = ก่อนงวดนั้น; ไม่ระบุ = งวดยกยอดเท่านั้น)
    const r = await resolvePeriodRange(pool, req.query, 'single');
    if (!r || r.error) return res.json([]);
    const periodIds = [...r.begIds, ...r.prevIds];
    if (periodIds.length === 0) return res.json([]);

    const result = await pool.query(
      `SELECT b.account_id, c.branch_id, c.dim1_id, c.dim2_id, c.dim3_id, c.dim4_id, c.dim5_id,
              SUM(b.debit_amount)  AS amount_dr,
              SUM(b.credit_amount) AS amount_cr
       FROM gl_balance_accum b
       JOIN gl_dim_combination c ON c.id = b.combo_id
       WHERE b.period_id = ANY($1::int[])
         AND ($2::int[] IS NULL OR c.branch_id = ANY($2::int[]))
         AND ($3::int IS NULL OR b.account_id = $3)
       GROUP BY b.account_id, c.branch_id, c.dim1_id, c.dim2_id, c.dim3_id, c.dim4_id, c.dim5_id
       HAVING SUM(b.debit_amount) > 0.001 OR SUM(b.credit_amount) > 0.001`,
      [periodIds, branchIds, req.query.account_id ? parseInt(req.query.account_id) : null]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(httpStatus(err)).json({ message: err.message });
  }
};

module.exports = {
    getGeneralLedgerTransactions,
    getReportBeginningBalance,
};