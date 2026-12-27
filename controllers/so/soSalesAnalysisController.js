// controllers/so/soSalesAnalysisController.js — รายงานวิเคราะห์การขาย (ตารางไขว้) บน v_sales_line (utils/salesLine.js)
// user 2026-12-18 (ข้อเสนอรายงานวิเคราะห์การขาย ระยะ 1 รายงานที่ 1) — อ่านอย่างเดียว
//
// GET /so/sales_analysis
//   date_from, date_to (จำเป็น) · row_dim · col_dim (none/month/quarter/year/doc_type/branch)
//   ตัวกรอง: ลูกค้ามาตรฐาน AR (customer_code_from/to, customer_group_id CSV, salesperson_id, branch_ids, currency_codes)
//            สินค้า (item_code_from/to, item_ids, category_ids, brand_ids, item_types) · warehouse_ids · business_type_ids · territory_ids
//            · sources (IM,AR,IM_SHIP — ค่าตั้งต้นทุกแหล่ง) · include_free (ค่าตั้งต้น 1)
//   แถว: GROUPING SETS (แถว+คอลัมน์), (แถว), (คอลัมน์), () — จำนวนเอกสาร/ลูกค้าเป็นค่านับไม่ซ้ำ รวมข้ามช่องไม่ได้
//   จึงให้ฐานข้อมูลคิดยอดรวมแถว/คอลัมน์/ทั้งหมดเอง (g_row/g_col = 1 คือแถวรวม)
//
// GET /so/sales_analysis/lines — บรรทัดขายของแถวที่กด (drill_dim + drill_key, ตัวกรองชุดเดียวกัน) สูงสุด 2,000 บรรทัด
//
// พนักงานขาย: จัดแถวหรือกรองตามพนักงานขาย ใช้ v_sales_line_sp (แบ่งยอดตาม share_percent ของเอกสาร) — ยอดรวมทุกคน
// เท่ายอดขายจริง แต่จำนวนเอกสาร/ลูกค้านับซ้ำได้ถ้าเอกสารมีหลายคน
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureSalesLineView } = require('../../utils/salesLine');
const { imItemFilters, ints, strs } = require('../../utils/imReportFilter');

// มิติ: key = รหัสสำหรับจัดกลุ่ม (text), code / name / name_en สำหรับแสดง, join = ตารางที่ต้องต่อเพิ่ม
const DIMS = {
    customer: { key: `v.customer_id::text`, code: `c.customer_code`, name: `c.customer_name_th`, en: `c.customer_name_en` },
    customer_group: { key: `c.customer_group_id::text`, code: `cg.group_code`, name: `cg.group_name_thai`, en: `cg.group_name_eng`, join: ['cg'] },
    business_type: { key: `c.business_type_id::text`, code: `bt.business_type_code`, name: `bt.business_type_name_thai`, en: `bt.business_type_name_eng`, join: ['bt'] },
    territory: { key: `c.sales_territory_id::text`, code: `tr.territory_code`, name: `tr.territory_name_thai`, en: `tr.territory_name_eng`, join: ['tr'] },
    province: { key: `ca.province`, code: `NULL::text`, name: `ca.province`, en: `ca.province`, join: ['ca'] },
    salesperson: { key: `v.salesperson_id::text`, code: `sp.salesperson_code`, name: `sp.salesperson_name_thai`, en: `sp.salesperson_name_eng`, join: ['sp'], sp: true },
    item: { key: `COALESCE(v.item_id::text, 'n:' || COALESCE(v.item_name, ''))`, code: `COALESCE(it.item_code, v.item_code)`, name: `COALESCE(it.item_name_th, v.item_name)`, en: `it.item_name_en` },
    category: { key: `it.category_id::text`, code: `cat.category_code`, name: `cat.category_name_th`, en: `cat.category_name_en`, join: ['cat'] },
    brand: { key: `it.brand_id::text`, code: `ib.brand_code`, name: `ib.brand_name_th`, en: `ib.brand_name_en`, join: ['ib'] },
    branch: { key: `v.branch_id::text`, code: `br.branch_code`, name: `br.branch_name_thai`, en: `br.branch_name_eng`, join: ['br'] },
    warehouse: { key: `v.warehouse_id::text`, code: `wh.warehouse_code`, name: `wh.warehouse_name_th`, en: `wh.warehouse_name_en`, join: ['wh'] },
    doc_type: { key: `v.doc_id::text`, code: `md.doc_code`, name: `md.doc_name_thai`, en: `md.doc_name_eng`, join: ['md'] },
    month: { key: `to_char(v.doc_date, 'YYYY-MM')`, code: `to_char(v.doc_date, 'YYYY-MM')`, name: `NULL::text`, en: `NULL::text` },
};
const COL_DIMS = {
    none: null,
    month: `to_char(v.doc_date, 'YYYY-MM')`,
    quarter: `to_char(v.doc_date, 'YYYY') || '-Q' || to_char(v.doc_date, 'Q')`,
    year: `to_char(v.doc_date, 'YYYY')`,
    doc_type: `md.doc_code`,
    branch: `br.branch_code`,
};
const JOINS = {
    cg: `LEFT JOIN ar_customer_group cg ON cg.id = c.customer_group_id`,
    bt: `LEFT JOIN cd_business_type bt ON bt.id = c.business_type_id`,
    tr: `LEFT JOIN cd_sales_territory tr ON tr.id = c.sales_territory_id`,
    ca: `LEFT JOIN LATERAL (SELECT NULLIF(TRIM(a.address_province), '') AS province FROM ar_customer_address a
                             WHERE a.customer_id = v.customer_id ORDER BY a.is_default DESC NULLS LAST, a.id LIMIT 1) ca ON true`,
    sp: `LEFT JOIN cd_salesperson sp ON sp.id = v.salesperson_id`,
    cat: `LEFT JOIN im_item_category cat ON cat.id = it.category_id`,
    ib: `LEFT JOIN im_item_brand ib ON ib.id = it.brand_id`,
    br: `LEFT JOIN cd_branch br ON br.id = v.branch_id`,
    wh: `LEFT JOIN im_warehouse wh ON wh.id = v.warehouse_id`,
    md: `LEFT JOIN sa_module_document md ON md.id = v.doc_id`,
};
const SOURCES = ['IM', 'AR', 'IM_SHIP'];
// บรรทัดขายต่ำกว่าทุน (รายงานกำไรขั้นต้น 2026-12-19): บรรทัดขาย (ไม่ใช่คืน/ลดหนี้) ที่ไม่ใช่ของแถม มีต้นทุนจาก IM และยอดสุทธิ < ต้นทุน
// — ของแถมตั้งใจให้ฟรีจึงไม่นับ (ดูต้นทุนของแถมแยก free_cost) · loss_only=1 กรองเฉพาะบรรทัดเหล่านี้
const LOSS_SQL = `(v.sign > 0 AND NOT v.is_free AND v.source = 'IM' AND v.net_lc < v.cost_lc)`;

// FROM + WHERE ร่วมของทั้งสอง endpoint — คืน { from, where, params, sp }
const buildBase = (q, dims) => {
    const useSp = dims.some(d => d === 'salesperson') || !!q.salesperson_id;
    const params = [q.date_from, q.date_to];
    const where = [`v.doc_date BETWEEN $1::date AND $2::date`];
    const need = new Set(['cg']);
    for (const d of dims) for (const j of (DIMS[d]?.join || [])) need.add(j);
    if (dims.includes('doc_type') || q.col_dim === 'doc_type') need.add('md');
    if (q.col_dim === 'branch') need.add('br');

    const add = (sql, val) => { params.push(val); where.push(sql.replace(/\?/g, `$${params.length}`)); };
    const br = ints(q.branch_ids ?? q.branch_id);
    if (br.length) add(`v.branch_id = ANY(?::int[])`, br);
    const grp = ints(q.customer_group_id);
    if (grp.length) add(`c.customer_group_id = ANY(?::int[])`, grp);
    if (q.customer_code_from) add(`c.customer_code >= ?`, q.customer_code_from);
    if (q.customer_code_to) add(`c.customer_code <= ?`, q.customer_code_to);
    const cids = ints(q.customer_ids);
    if (cids.length) add(`v.customer_id = ANY(?::int[])`, cids);
    const cur = strs(q.currency_codes ?? q.currency_code);
    if (cur.length) add(`v.currency_id IN (SELECT id FROM cd_currency WHERE currency_code = ANY(?::text[]))`, cur);
    if (q.salesperson_id) add(`v.salesperson_id = ?`, parseInt(q.salesperson_id, 10));
    const bt = ints(q.business_type_ids);
    if (bt.length) add(`c.business_type_id = ANY(?::int[])`, bt);
    const trs = ints(q.territory_ids);
    if (trs.length) add(`c.sales_territory_id IN (WITH RECURSIVE x AS (SELECT id FROM cd_sales_territory WHERE id = ANY(?::int[])
                                 UNION SELECT t.id FROM cd_sales_territory t JOIN x ON t.parent_id = x.id) SELECT id FROM x)`, trs);
    const wh = ints(q.warehouse_ids);
    if (wh.length) add(`v.warehouse_id = ANY(?::int[])`, wh);
    const src = strs(q.sources).filter(s => SOURCES.includes(s));
    if (src.length) add(`v.source = ANY(?::text[])`, src);
    if (q.include_free === '0') where.push(`NOT v.is_free`);
    if (q.loss_only === '1') where.push(LOSS_SQL);
    const itemConds = imItemFilters(q, params, 'it');
    // กรองสินค้าแล้ว บรรทัดที่ไม่มีรหัสสินค้า (งานบริการใน AR) ไม่เข้าเงื่อนไขใด ๆ จึงตกไปเอง
    where.push(...itemConds);

    const from = `${useSp ? 'v_sales_line_sp' : 'v_sales_line'} v
        LEFT JOIN ar_customer c ON c.id = v.customer_id
        LEFT JOIN im_item it ON it.id = v.item_id
        ${[...need].map(j => JOINS[j]).join('\n        ')}`;
    return { from, where, params, useSp };
};

// ยอดตามพนักงานขาย = ยอดบรรทัด × สัดส่วน
const measures = (useSp) => {
    const f = useSp ? ' * v.share_factor' : '';
    return `
        ROUND(SUM(v.qty_base${f}), 4) AS qty,
        ROUND(SUM(v.gross_lc${f}), 2) AS gross,
        ROUND(SUM(v.discount_lc${f}), 2) AS discount,
        ROUND(SUM(v.net_lc${f}), 2) AS net,
        ROUND(SUM(v.vat_lc${f}), 2) AS vat,
        ROUND(SUM(v.cost_lc${f}), 2) AS cost,
        ROUND(SUM(v.net_lc${f}) FILTER (WHERE v.sign < 0), 2) AS return_net,
        ROUND(SUM(v.cost_lc${f}) FILTER (WHERE v.is_free), 2) AS free_cost,
        COUNT(DISTINCT v.source || ':' || COALESCE(v.im_transaction_id, v.ar_transaction_id)) FILTER (WHERE v.sign > 0) AS docs,
        COUNT(DISTINCT v.customer_id) AS customers,
        COUNT(*) FILTER (WHERE ${LOSS_SQL}) AS loss_lines,
        ROUND(SUM((v.net_lc - v.cost_lc)${f}) FILTER (WHERE ${LOSS_SQL}), 2) AS loss_amt`;
};

const badRequest = (res, msg) => res.status(400).json({ message: msg });

const fetchReport = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return badRequest(res, 'ต้องระบุช่วงวันที่');
    const rowDim = DIMS[q.row_dim] ? q.row_dim : 'customer';
    const colDim = Object.prototype.hasOwnProperty.call(COL_DIMS, q.col_dim) ? q.col_dim : 'none';
    try {
        await ensureSalesLineView(req.dbPool);
        const { from, where, params, useSp } = buildBase({ ...q, col_dim: colDim }, [rowDim]);
        const d = DIMS[rowDim];
        const colKey = COL_DIMS[colDim] || `''`;
        // คีย์แถว/คอลัมน์คำนวณในชั้นในก่อน แล้วจึง GROUPING SETS ด้วยชื่อคอลัมน์ — คอลัมน์ "ไม่แยก" เป็นค่าคงที่ และ
        // แถว/คอลัมน์ที่เป็นนิพจน์เดียวกัน (เดือน × เดือน) ใช้ใน GROUP BY ตรง ๆ ไม่ได้
        const none = colDim === 'none';
        const r = await req.dbPool.query(`
            SELECT rk, MIN(rcode) AS rcode, MIN(rname) AS rname, MIN(rname_en) AS rname_en,
                   ${none ? `''::text` : 'ck'} AS ck, GROUPING(rk) AS g_row, ${none ? '1' : 'GROUPING(ck)'} AS g_col,
                   ${measures(useSp)}
              FROM (SELECT v.*, ${d.key} AS rk, ${d.code}::text AS rcode, ${d.name}::text AS rname, ${d.en}::text AS rname_en,
                           ${colKey}::text AS ck
                      FROM ${from}
                     WHERE ${where.join('\n                       AND ')}) v
             GROUP BY GROUPING SETS (${none ? '(rk), ()' : '(rk, ck), (rk), (ck), ()'})
             ORDER BY g_row, rk NULLS LAST, ck`, params);
        res.json({ row_dim: rowDim, col_dim: colDim, by_salesperson: useSp, rows: r.rows });
    } catch (err) {
        console.error('sales_analysis:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const fetchLines = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return badRequest(res, 'ต้องระบุช่วงวันที่');
    const dim = DIMS[q.drill_dim] ? q.drill_dim : null;
    try {
        await ensureSalesLineView(req.dbPool);
        const { from, where, params, useSp } = buildBase(q, dim ? [dim] : []);
        if (dim) {
            if (q.drill_key === undefined || q.drill_key === '') where.push(`${DIMS[dim].key} IS NULL`);
            else { params.push(String(q.drill_key)); where.push(`${DIMS[dim].key} = $${params.length}`); }
        }
        const f = useSp ? ' * v.share_factor' : '';
        const r = await req.dbPool.query(`
            SELECT v.source, v.doc_date, v.doc_no, v.ar_doc_no, v.sys_doc_type, v.im_transaction_id, v.ar_transaction_id,
                   c.customer_code, c.customer_name_th, c.customer_name_en,
                   COALESCE(it.item_code, v.item_code) AS item_code, COALESCE(it.item_name_th, v.item_name) AS item_name, it.item_name_en,
                   v.is_free, ROUND(v.qty_base${f}, 4) AS qty, ROUND(v.gross_lc${f}, 2) AS gross, ROUND(v.discount_lc${f}, 2) AS discount,
                   ROUND(v.net_lc${f}, 2) AS net, ROUND(v.cost_lc${f}, 2) AS cost
              FROM ${from}
             WHERE ${where.join('\n               AND ')}
             ORDER BY v.doc_date, v.doc_no
             LIMIT 2000`, params);
        res.json(r.rows);
    } catch (err) {
        console.error('sales_analysis/lines:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// GET /so/sales_daily — รายวันขายและประวัติการขาย (user 2026-12-19 รายงานที่ 4): บรรทัดขายทุกบรรทัดของช่วงวันที่
// พร้อมหน่วย/ราคาต่อหน่วยตามเอกสาร ส่วนลดบรรทัด/ท้ายบิล ภาษี ต้นทุน ของแถม และพนักงานขาย — หน้าจอจัดกลุ่มรายวัน/ตามเอกสาร/
// ตามสินค้า/ตามลูกค้าเองโดยไม่ต้องเรียกใหม่ · สูงสุด DAILY_LIMIT บรรทัด (truncated = true ถ้าเกิน)
const DAILY_LIMIT = 20000;
const fetchDaily = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return badRequest(res, 'ต้องระบุช่วงวันที่');
    try {
        await ensureSalesLineView(req.dbPool);
        const { from, where, params, useSp } = buildBase(q, []);
        const f = useSp ? ' * v.share_factor' : '';
        // พนักงานขายของเอกสาร: แบ่งตามสัดส่วนแล้ว = คนของแถวนั้น · ไม่งั้นทุกคนในเอกสาร (IM ก่อน AR) หรือคนประจำลูกค้า
        const spCol = useSp
            ? `(SELECT s.salesperson_code FROM cd_salesperson s WHERE s.id = v.salesperson_id)`
            : `COALESCE((SELECT string_agg(s.salesperson_code, ', ' ORDER BY x.is_primary DESC, s.salesperson_code)
                           FROM (SELECT p.salesperson_id, p.is_primary FROM im_transaction_salesperson p WHERE p.header_id = v.im_transaction_id
                                 UNION ALL
                                 SELECT p.salesperson_id, p.is_primary FROM ar_transaction_salesperson p
                                  WHERE p.header_id = v.ar_transaction_id
                                    AND NOT EXISTS (SELECT 1 FROM im_transaction_salesperson z WHERE z.header_id = v.im_transaction_id)) x
                           JOIN cd_salesperson s ON s.id = x.salesperson_id),
                        (SELECT s.salesperson_code FROM cd_salesperson s WHERE s.id = c.salesperson_id))`;
        params.push(DAILY_LIMIT + 1);
        const r = await req.dbPool.query(`
            SELECT v.source, to_char(v.doc_date, 'YYYY-MM-DD') AS doc_date, v.doc_no, v.ar_doc_no, v.sys_doc_type,
                   v.source || ':' || COALESCE(v.im_transaction_id, v.ar_transaction_id) AS doc_key,
                   md.doc_code, md.doc_name_thai AS doc_name, md.doc_name_eng AS doc_name_en,
                   v.customer_id, c.customer_code, c.customer_name_th, c.customer_name_en,
                   COALESCE(it.item_code, v.item_code) AS item_code, COALESCE(it.item_name_th, v.item_name) AS item_name, it.item_name_en,
                   v.is_free, v.unit_code, (SELECT xu.uom_name_th FROM im_uom xu WHERE xu.uom_code = v.unit_code LIMIT 1) AS unit_name_th,
                   (SELECT xu.uom_name_en FROM im_uom xu WHERE xu.uom_code = v.unit_code LIMIT 1) AS unit_name_en,
                   ROUND(v.qty_doc${f}, 6) AS qty, ROUND(v.qty_base${f}, 6) AS qty_base,
                   ROUND(v.gross_lc${f}, 2) AS gross, ROUND(v.line_discount_lc${f}, 2) AS line_discount,
                   ROUND(v.bill_discount_lc${f}, 2) AS bill_discount, ROUND(v.discount_lc${f}, 2) AS discount,
                   ROUND(v.net_lc${f}, 2) AS net, ROUND(v.vat_lc${f}, 2) AS vat, ROUND(v.cost_lc${f}, 2) AS cost,
                   ${spCol} AS salesperson
              FROM ${from}
              LEFT JOIN sa_module_document md ON md.id = v.doc_id
             WHERE ${where.join('\n               AND ')}
             ORDER BY v.doc_date, v.doc_no, v.source, COALESCE(v.im_detail_id, v.ar_detail_id)
             LIMIT $${params.length}`, params);
        const truncated = r.rows.length > DAILY_LIMIT;
        res.json({ by_salesperson: useSp, truncated, limit: DAILY_LIMIT, rows: truncated ? r.rows.slice(0, DAILY_LIMIT) : r.rows });
    } catch (err) {
        console.error('sales_daily:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchReport, fetchLines, fetchDaily, buildBase, DIMS };
