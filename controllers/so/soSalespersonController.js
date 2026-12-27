// controllers/so/soSalespersonController.js — ผลงานพนักงานขายและค่าคอมมิชชั่น (user 2026-12-19 รายงานวิเคราะห์การขาย ระยะ 1 รายงานที่ 6)
// อ่านอย่างเดียว
//
// GET /so/sales_salesperson — หนึ่งแถวต่อพนักงานขาย (null = ไม่ระบุ)
//   ยอดขาย: v_sales_line_sp (แบ่งตามสัดส่วนในเอกสาร) ตัวกรองชุดเดียวกับรายงานตารางไขว้ (buildBase)
//   เก็บเงิน: ใบรับชำระ (sys_doc_type '80') Posted ที่วันที่อยู่ในช่วง × ยอดที่ตัดใบแจ้งหนี้ (ar_transaction_apply 'invoice')
//            แบ่งให้พนักงานขายตามสัดส่วนของใบแจ้งหนี้ (เอกสาร IM ที่สร้างใบนั้นก่อน แล้วใบแจ้งหนี้ ไม่มีใช้คนประจำลูกค้า)
//            collected = ยอดรวม VAT · collected_net = ไม่รวม VAT (ตามสัดส่วน subtotal/total ของใบแจ้งหนี้) ใช้คิดค่าคอม
//   ค้างชำระ: ใบแจ้งหนี้/เพิ่มหนี้ Posted ที่ยังมียอดคงเหลือ ณ วันนี้ (overdue = เลยกำหนดชำระแล้ว) แบ่งตามสัดส่วนเดียวกัน
//   ตัวกรองสินค้า/คลัง/แหล่งข้อมูลใช้กับยอดขายเท่านั้น (ใบรับชำระไม่มีสินค้า) ตัวกรองลูกค้า/สาขา/พนักงานขายใช้กับทุกส่วน
//   อัตราค่าคอม = cd_salesperson.commission_rate (%) — rate_in_effect = false ถ้าช่วงมีผลของอัตราไม่ทับช่วงรายงาน
//
// GET /so/sales_salesperson/receipts — รายการรับชำระของพนักงานขายหนึ่งคน (salesperson_key; ว่าง = ไม่ระบุ) สูงสุด 2,000 แถว
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureSalesLineView } = require('../../utils/salesLine');
const { ints, strs } = require('../../utils/imReportFilter');
const { buildBase } = require('./soSalesAnalysisController');

// สัดส่วนพนักงานขายของใบแจ้งหนี้ inv (alias) — กติกาเดียวกับ v_sales_line_sp
const INV_SHARE = (inv) => `
  CROSS JOIN LATERAL (
      SELECT x.salesperson_id,
             CASE WHEN SUM(x.pct) OVER () > 0 THEN x.pct / SUM(x.pct) OVER () ELSE 1.0 / COUNT(*) OVER () END AS share_factor
        FROM (
          SELECT p.salesperson_id, COALESCE(p.share_percent, 0) AS pct
            FROM im_transaction i JOIN im_transaction_salesperson p ON p.header_id = i.id
           WHERE i.linked_ar_transaction_id = ${inv}.id
          UNION ALL
          SELECT p.salesperson_id, COALESCE(p.share_percent, 0)
            FROM ar_transaction_salesperson p
           WHERE p.header_id = ${inv}.id
             AND NOT EXISTS (SELECT 1 FROM im_transaction i JOIN im_transaction_salesperson q ON q.header_id = i.id WHERE i.linked_ar_transaction_id = ${inv}.id)
          UNION ALL
          SELECT cc.salesperson_id, 100 FROM (SELECT 1) z LEFT JOIN ar_customer cc ON cc.id = ${inv}.customer_id
           WHERE NOT EXISTS (SELECT 1 FROM im_transaction i JOIN im_transaction_salesperson q ON q.header_id = i.id WHERE i.linked_ar_transaction_id = ${inv}.id)
             AND NOT EXISTS (SELECT 1 FROM ar_transaction_salesperson q WHERE q.header_id = ${inv}.id)
        ) x
  ) sh`;

// ตัวกรองฝั่งลูกค้าของใบแจ้งหนี้ (เก็บเงิน / ค้างชำระ) — ชื่อพารามิเตอร์เดียวกับ buildBase
const custWhere = (q, params, inv) => {
    const where = [];
    const add = (sql, val) => { params.push(val); where.push(sql.replace(/\?/g, `$${params.length}`)); };
    const br = ints(q.branch_ids ?? q.branch_id);
    if (br.length) add(`${inv}.branch_id = ANY(?::int[])`, br);
    const grp = ints(q.customer_group_id);
    if (grp.length) add(`c.customer_group_id = ANY(?::int[])`, grp);
    if (q.customer_code_from) add(`c.customer_code >= ?`, q.customer_code_from);
    if (q.customer_code_to) add(`c.customer_code <= ?`, q.customer_code_to);
    const cids = ints(q.customer_ids);
    if (cids.length) add(`${inv}.customer_id = ANY(?::int[])`, cids);
    const cur = strs(q.currency_codes ?? q.currency_code);
    if (cur.length) add(`${inv}.currency_id IN (SELECT id FROM cd_currency WHERE currency_code = ANY(?::text[]))`, cur);
    const bt = ints(q.business_type_ids);
    if (bt.length) add(`c.business_type_id = ANY(?::int[])`, bt);
    const trs = ints(q.territory_ids);
    if (trs.length) add(`c.sales_territory_id IN (WITH RECURSIVE x AS (SELECT id FROM cd_sales_territory WHERE id = ANY(?::int[])
                                 UNION SELECT t.id FROM cd_sales_territory t JOIN x ON t.parent_id = x.id) SELECT id FROM x)`, trs);
    if (q.salesperson_id) add(`sh.salesperson_id = ?`, parseInt(q.salesperson_id, 10));
    return where;
};

const badRequest = (res, msg) => res.status(400).json({ message: msg });

const fetchSalesperson = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return badRequest(res, 'ต้องระบุช่วงวันที่');
    try {
        const db = req.dbPool;
        await ensureSalesLineView(db);
        // ยอดขาย
        const s = buildBase(q, ['salesperson']);
        const sales = db.query(`
            SELECT v.salesperson_id,
                   ROUND(SUM(v.net_lc * v.share_factor), 2) AS net,
                   ROUND(SUM(v.cost_lc * v.share_factor), 2) AS cost,
                   ROUND(SUM(v.net_lc * v.share_factor) FILTER (WHERE v.sign < 0), 2) AS return_net,
                   COUNT(DISTINCT v.source || ':' || COALESCE(v.im_transaction_id, v.ar_transaction_id)) FILTER (WHERE v.sign > 0) AS docs,
                   COUNT(DISTINCT v.customer_id) AS customers,
                   COUNT(*) FILTER (WHERE v.sign > 0 AND NOT v.is_free AND v.source = 'IM' AND v.net_lc < v.cost_lc) AS loss_lines
              FROM ${s.from}
             WHERE ${s.where.join(' AND ')}
             GROUP BY v.salesperson_id`, s.params);
        // เก็บเงิน
        const cp = [q.date_from, q.date_to];
        const cw = custWhere(q, cp, 'inv');
        const coll = db.query(`
            SELECT sh.salesperson_id,
                   ROUND(SUM(a.applied_amount_lc * sh.share_factor), 2) AS collected,
                   ROUND(SUM(a.applied_amount_lc * CASE WHEN COALESCE(inv.total_amount_lc, 0) <> 0
                                                        THEN COALESCE(inv.subtotal_lc, 0) / inv.total_amount_lc ELSE 1 END * sh.share_factor), 2) AS collected_net,
                   COUNT(DISTINCT r.id) AS receipts
              FROM ar_transaction r
              JOIN sa_module_document rs ON rs.id = r.doc_id AND rs.sys_doc_type = '80'
              JOIN ar_transaction_apply a ON a.transaction_id = r.id AND a.apply_type = 'invoice'
              JOIN ar_transaction inv ON inv.id = a.applied_to_id
              LEFT JOIN ar_customer c ON c.id = inv.customer_id
              ${INV_SHARE('inv')}
             WHERE r.status = 'Posted' AND r.doc_date BETWEEN $1::date AND $2::date
               ${cw.map(w => `AND ${w}`).join(' ')}
             GROUP BY sh.salesperson_id`, cp);
        // ค้างชำระ ณ วันนี้
        const op = [];
        const ow = custWhere(q, op, 'inv');
        const open = db.query(`
            SELECT sh.salesperson_id,
                   ROUND(SUM(inv.balance_amount_lc * sh.share_factor), 2) AS outstanding,
                   ROUND(SUM(inv.balance_amount_lc * sh.share_factor) FILTER (WHERE inv.due_date < CURRENT_DATE), 2) AS overdue
              FROM ar_transaction inv
              JOIN sa_module_document s ON s.id = inv.doc_id AND s.sys_doc_type IN ('10', '30', '35')
              LEFT JOIN ar_customer c ON c.id = inv.customer_id
              ${INV_SHARE('inv')}
             WHERE inv.status = 'Posted' AND COALESCE(inv.balance_amount_lc, 0) > 0
               ${ow.map(w => `AND ${w}`).join(' ')}
             GROUP BY sh.salesperson_id`, op);
        const [a, b, o] = await Promise.all([sales, coll, open]);
        const m = new Map();
        const row = (id) => {
            const k = id == null ? 'null' : String(id);
            if (!m.has(k)) m.set(k, { salesperson_id: id ?? null });
            return m.get(k);
        };
        for (const r of a.rows) Object.assign(row(r.salesperson_id), r);
        for (const r of b.rows) Object.assign(row(r.salesperson_id), r);
        for (const r of o.rows) Object.assign(row(r.salesperson_id), r);
        const ids = [...m.values()].map(r => r.salesperson_id).filter(x => x != null);
        const sp = ids.length ? (await db.query(`
            SELECT id, salesperson_code, salesperson_name_thai, salesperson_name_eng, COALESCE(commission_rate, 0) AS commission_rate,
                   effective_date_from, effective_date_to, is_active,
                   (COALESCE(effective_date_from, '-infinity'::date) <= $2::date AND COALESCE(effective_date_to, 'infinity'::date) >= $1::date) AS rate_in_effect
              FROM cd_salesperson WHERE id = ANY($3::int[])`, [q.date_from, q.date_to, ids])).rows : [];
        const byId = new Map(sp.map(x => [x.id, x]));
        const rows = [...m.values()].map(r => {
            const x = byId.get(r.salesperson_id) || {};
            return {
                ...r,
                salesperson_code: x.salesperson_code ?? null,
                salesperson_name: x.salesperson_name_thai ?? null,
                salesperson_name_en: x.salesperson_name_eng ?? null,
                commission_rate: x.commission_rate ?? 0,
                rate_in_effect: r.salesperson_id == null ? false : x.rate_in_effect !== false,
                is_active: x.is_active ?? null,
            };
        }).sort((p, n) => String(p.salesperson_code ?? '~').localeCompare(String(n.salesperson_code ?? '~')));
        res.json({ rows });
    } catch (err) {
        console.error('sales_salesperson:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const fetchReceipts = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return badRequest(res, 'ต้องระบุช่วงวันที่');
    try {
        const params = [q.date_from, q.date_to];
        const where = custWhere(q, params, 'inv');
        if (q.salesperson_key === undefined || q.salesperson_key === '') where.push('sh.salesperson_id IS NULL');
        else { params.push(parseInt(q.salesperson_key, 10)); where.push(`sh.salesperson_id = $${params.length}`); }
        const r = await req.dbPool.query(`
            SELECT to_char(r.doc_date, 'YYYY-MM-DD') AS doc_date, r.doc_no, inv.doc_no AS invoice_no, to_char(inv.doc_date, 'YYYY-MM-DD') AS invoice_date,
                   to_char(inv.due_date, 'YYYY-MM-DD') AS due_date, (r.doc_date - inv.due_date) AS days_late,
                   c.customer_code, c.customer_name_th, c.customer_name_en,
                   ROUND(sh.share_factor * 100, 2) AS share_pct,
                   ROUND(a.applied_amount_lc * sh.share_factor, 2) AS collected,
                   ROUND(a.applied_amount_lc * CASE WHEN COALESCE(inv.total_amount_lc, 0) <> 0
                                                    THEN COALESCE(inv.subtotal_lc, 0) / inv.total_amount_lc ELSE 1 END * sh.share_factor, 2) AS collected_net
              FROM ar_transaction r
              JOIN sa_module_document rs ON rs.id = r.doc_id AND rs.sys_doc_type = '80'
              JOIN ar_transaction_apply a ON a.transaction_id = r.id AND a.apply_type = 'invoice'
              JOIN ar_transaction inv ON inv.id = a.applied_to_id
              LEFT JOIN ar_customer c ON c.id = inv.customer_id
              ${INV_SHARE('inv')}
             WHERE r.status = 'Posted' AND r.doc_date BETWEEN $1::date AND $2::date
               ${where.map(w => `AND ${w}`).join(' ')}
             ORDER BY r.doc_date, r.doc_no, inv.doc_no
             LIMIT 2000`, params);
        res.json(r.rows);
    } catch (err) {
        console.error('sales_salesperson/receipts:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchSalesperson, fetchReceipts, INV_SHARE, custWhere };
