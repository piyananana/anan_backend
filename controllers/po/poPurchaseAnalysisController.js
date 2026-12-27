// controllers/po/poPurchaseAnalysisController.js — รายงานวิเคราะห์การซื้อ (ตารางไขว้) บน v_purchase_line (utils/purchaseLine.js)
// user 2026-12-20 (ข้อเสนอรายงานวิเคราะห์การจัดซื้อ ระยะ 1 รายงานที่ 1) — อ่านอย่างเดียว มิเรอร์ soSalesAnalysisController
//
// GET /po/purchase_analysis
//   date_from, date_to (จำเป็น) · row_dim · col_dim (none/month/quarter/year/doc_type/branch/vendor)
//   ตัวกรอง: ผู้ขายมาตรฐาน AP (vendor_code_from/to, vendor_group_id CSV, vendor_types, branch_ids, currency_codes)
//            สินค้า (item_code_from/to, item_ids, category_ids, brand_ids, item_types) · warehouse_ids · business_type_ids
//            · sources (IM,AP,IM_RECV — ค่าตั้งต้นทุกแหล่ง) · line_kind (item = มีรหัสสินค้า / expense = ไม่มี)
//            · po_link (with = มี PO / without = ไม่มี PO) · include_free (ค่าตั้งต้น 1)
//   แถว: GROUPING SETS (แถว+คอลัมน์), (แถว), (คอลัมน์), () — จำนวนเอกสาร/ผู้ขายเป็นค่านับไม่ซ้ำ รวมข้ามช่องไม่ได้
//   จึงให้ฐานข้อมูลคิดยอดรวมแถว/คอลัมน์/ทั้งหมดเอง (g_row/g_col = 1 คือแถวรวม)
//
// GET /po/purchase_analysis/lines — บรรทัดซื้อของแถวที่กด (drill_dim + drill_key, ตัวกรองชุดเดียวกัน) สูงสุด 2,000 บรรทัด
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensurePurchaseLineView } = require('../../utils/purchaseLine');
const { imItemFilters, ints, strs } = require('../../utils/imReportFilter');
const { apReportFilters } = require('../../utils/apReportFilter');
const { netUnitPriceSql } = require('../../utils/vatCalc');
const { ensurePoReturnReasonSchema } = require('../../utils/poReturnReason');

// มิติ: key = รหัสสำหรับจัดกลุ่ม (text), code / name / en สำหรับแสดง, join = ตารางที่ต้องต่อเพิ่ม
// ส่งคืน IM '15' / AP '55' · ส่วนลดรับ IM '20' / AP '30' (สอดคล้อง MEASURES return_goods / disc_note)
const RET_ONLY = `CASE WHEN v.sys_doc_type IN ('15', '20', '30', '55') THEN `;
const DIMS = {
    vendor: { key: `v.vendor_id::text`, code: `vd.vendor_code`, name: `vd.vendor_name_th`, en: `vd.vendor_name_en` },
    vendor_group: { key: `vd.vendor_group_id::text`, code: `vg.group_code`, name: `vg.group_name_thai`, en: `vg.group_name_eng`, join: ['vg'] },
    business_type: { key: `vd.business_type_id::text`, code: `bt.business_type_code`, name: `bt.business_type_name_thai`, en: `bt.business_type_name_eng`, join: ['bt'] },
    item: { key: `COALESCE(v.item_id::text, 'n:' || COALESCE(v.item_name, ''))`, code: `COALESCE(it.item_code, v.item_code)`, name: `COALESCE(it.item_name_th, v.item_name)`, en: `it.item_name_en` },
    category: { key: `it.category_id::text`, code: `cat.category_code`, name: `cat.category_name_th`, en: `cat.category_name_en`, join: ['cat'] },
    brand: { key: `it.brand_id::text`, code: `ib.brand_code`, name: `ib.brand_name_th`, en: `ib.brand_name_en`, join: ['ib'] },
    expense_account: { key: `v.expense_account_id::text`, code: `ga.account_code`, name: `ga.account_name_thai`, en: `ga.account_name_eng`, join: ['ga'] },
    branch: { key: `v.branch_id::text`, code: `br.branch_code`, name: `br.branch_name_thai`, en: `br.branch_name_eng`, join: ['br'] },
    warehouse: { key: `v.warehouse_id::text`, code: `wh.warehouse_code`, name: `wh.warehouse_name_th`, en: `wh.warehouse_name_en`, join: ['wh'] },
    doc_type: { key: `v.doc_id::text`, code: `md.doc_code`, name: `md.doc_name_thai`, en: `md.doc_name_eng`, join: ['md'] },
    po_link: { key: `CASE WHEN v.po_id IS NULL THEN 'N' ELSE 'Y' END`, code: `NULL::text`,
               name: `CASE WHEN v.po_id IS NULL THEN 'ไม่ผ่านใบสั่งซื้อ' ELSE 'ผ่านใบสั่งซื้อ' END`,
               en: `CASE WHEN v.po_id IS NULL THEN 'Without PO' ELSE 'With PO' END` },
    month: { key: `to_char(v.doc_date, 'YYYY-MM')`, code: `to_char(v.doc_date, 'YYYY-MM')`, name: `NULL::text`, en: `NULL::text` },
    // ผู้บันทึกเอกสาร (ใบรับสินค้า IM หรือใบตั้งหนี้ AP ที่บันทึกเอง) — รายงานซื้อไม่ผ่านใบสั่งซื้อ
    creator: { key: `v.created_by`, code: `v.created_by`, name: `NULL::text`, en: `NULL::text` },
    // เหตุผลการส่งคืน/ลดหนี้ (ระยะ 3, utils/poReturnReason.js): หัว IM '15'/'20' ก่อน แล้ว AP '30'/'55'
    // บรรทัดที่ไม่ใช่ส่งคืน/ลดหนี้ → กลุ่ม '-' · ส่งคืน/ลดหนี้ที่ไม่ได้เลือกเหตุผล → NULL (ไม่ระบุ)
    reason: { key: `${RET_ONLY}rr.id::text ELSE '-' END`, code: `rr.reason_code`, name: `rr.reason_name_thai`, en: `rr.reason_name_eng`, join: ['rr'] },
    reason_cat: { key: `${RET_ONLY}rr.category ELSE '-' END`, code: `rr.category`, name: `NULL::text`, en: `NULL::text`, join: ['rr'] },
};
const COL_DIMS = {
    none: null,
    month: `to_char(v.doc_date, 'YYYY-MM')`,
    quarter: `to_char(v.doc_date, 'YYYY') || '-Q' || to_char(v.doc_date, 'Q')`,
    year: `to_char(v.doc_date, 'YYYY')`,
    doc_type: `md.doc_code`,
    branch: `br.branch_code`,
    // ผู้ขายเป็นคอลัมน์ (ABC สินค้า: หาสินค้าแหล่งเดียว — แถว = สินค้า × คอลัมน์ = ผู้ขาย) ไม่ได้แสดงในหน้าตารางไขว้
    vendor: `vd.vendor_code`,
};
const JOINS = {
    vg: `LEFT JOIN ap_vendor_group vg ON vg.id = vd.vendor_group_id`,
    bt: `LEFT JOIN cd_business_type bt ON bt.id = vd.business_type_id`,
    cat: `LEFT JOIN im_item_category cat ON cat.id = it.category_id`,
    ib: `LEFT JOIN im_item_brand ib ON ib.id = it.brand_id`,
    ga: `LEFT JOIN gl_account ga ON ga.id = v.expense_account_id`,
    br: `LEFT JOIN cd_branch br ON br.id = v.branch_id`,
    wh: `LEFT JOIN im_warehouse wh ON wh.id = v.warehouse_id`,
    md: `LEFT JOIN sa_module_document md ON md.id = v.doc_id`,
    rr: `LEFT JOIN im_transaction rit ON rit.id = v.im_transaction_id
        LEFT JOIN ap_transaction rat ON rat.id = v.ap_transaction_id
        LEFT JOIN po_return_reason rr ON rr.id = COALESCE(rit.po_return_reason_id, rat.po_return_reason_id)`,
};
const SOURCES = ['IM', 'AP', 'IM_RECV'];

// FROM + WHERE ร่วมของทั้งสอง endpoint — คืน { from, where, params }
const buildBase = (q, dims) => {
    const params = [q.date_from, q.date_to];
    const where = [`v.doc_date BETWEEN $1::date AND $2::date`];
    const need = new Set();
    for (const d of dims) for (const j of (DIMS[d]?.join || [])) need.add(j);
    if (dims.includes('doc_type') || q.col_dim === 'doc_type') need.add('md');
    if (q.col_dim === 'branch') need.add('br');
    const rids = ints(q.reason_ids);
    if (rids.length || q.with_reason === '1') need.add('rr');

    const add = (sql, val) => { params.push(val); where.push(sql.replace(/\?/g, `$${params.length}`)); };
    // ผู้ขายมาตรฐาน AP: สาขาของบรรทัดซื้อ · สกุลเงินกรองแยกด้วย currency_id (วิวไม่มี currency_code)
    where.push(...apReportFilters(q, params, { t: null, v: 'vd', branch: 'v.branch_id', currency: null }));
    const cur = strs(q.currency_codes ?? q.currency_code);
    if (cur.length) add(`v.currency_id IN (SELECT id FROM cd_currency WHERE currency_code = ANY(?::text[]))`, cur);
    const vids = ints(q.vendor_ids);
    if (vids.length) add(`v.vendor_id = ANY(?::int[])`, vids);
    const bt = ints(q.business_type_ids);
    if (bt.length) add(`vd.business_type_id = ANY(?::int[])`, bt);
    const wh = ints(q.warehouse_ids);
    if (wh.length) add(`v.warehouse_id = ANY(?::int[])`, wh);
    const src = strs(q.sources).filter(s => SOURCES.includes(s));
    if (src.length) add(`v.source = ANY(?::text[])`, src);
    if (q.line_kind === 'item') where.push(`v.item_id IS NOT NULL`);
    if (q.line_kind === 'expense') where.push(`v.item_id IS NULL`);
    if (q.po_link === 'with') where.push(`v.po_id IS NOT NULL`);
    if (q.po_link === 'without') where.push(`v.po_id IS NULL`);
    if (q.include_free === '0') where.push(`NOT v.is_free`);
    // กรองเหตุผล — เหลือเฉพาะส่งคืน/ลดหนี้ที่มีเหตุผลนั้น
    if (rids.length) add(`rr.id = ANY(?::int[])`, rids);
    // กรองสินค้าแล้ว บรรทัดค่าใช้จ่ายที่ไม่มีรหัสสินค้าไม่เข้าเงื่อนไขใด ๆ จึงตกไปเอง
    where.push(...imItemFilters(q, params, 'it'));

    const from = `v_purchase_line v
        LEFT JOIN ap_vendor vd ON vd.id = v.vendor_id
        LEFT JOIN im_item it ON it.id = v.item_id
        ${[...need].map(j => JOINS[j]).join('\n        ')}`;
    return { from, where, params };
};

const MEASURES = `
        ROUND(SUM(v.qty_base), 4) AS qty,
        ROUND(SUM(v.gross_lc), 2) AS gross,
        ROUND(SUM(v.discount_lc), 2) AS discount,
        ROUND(SUM(v.net_lc), 2) AS net,
        ROUND(SUM(v.vat_lc), 2) AS vat,
        ROUND(SUM(v.net_lc) FILTER (WHERE v.sign < 0), 2) AS return_net,
        ROUND(SUM(v.net_lc) FILTER (WHERE NOT v.is_billed), 2) AS unbilled_net,
        ROUND(SUM(v.net_lc) FILTER (WHERE v.po_id IS NOT NULL), 2) AS po_net,
        ROUND(SUM(v.net_lc) FILTER (WHERE v.item_id IS NULL), 2) AS expense_net,
        COUNT(DISTINCT v.source || ':' || COALESCE(v.im_transaction_id, v.ap_transaction_id)) FILTER (WHERE v.sign > 0) AS docs,
        COUNT(DISTINCT v.vendor_id) AS vendors,
        -- ส่วนลด/ส่งคืน/เพิ่มหนี้ (ระยะ 2): ยอดซื้อก่อนส่วนลดของบรรทัดซื้อ · ส่วนลดรับภายหลัง IM '20' / AP '30' ·
        -- ส่งคืน IM '15' / ลดหนี้ AP '55' · เพิ่มหนี้ IM '25' / AP '35','50' — ยอดส่วนลด/ส่งคืนเป็นบวก
        ROUND(SUM(v.gross_lc) FILTER (WHERE v.sign > 0 AND v.sys_doc_type NOT IN ('25', '35', '50')), 2) AS purch_gross,
        ROUND(SUM(v.net_lc) FILTER (WHERE v.sign > 0 AND v.sys_doc_type NOT IN ('25', '35', '50')), 2) AS purch_net,
        ROUND(-SUM(v.net_lc) FILTER (WHERE v.sys_doc_type IN ('20', '30')), 2) AS disc_note,
        ROUND(-SUM(v.net_lc) FILTER (WHERE v.sys_doc_type IN ('15', '55')), 2) AS return_goods,
        ROUND(-SUM(v.qty_base) FILTER (WHERE v.sys_doc_type IN ('15', '55')), 4) AS return_qty,
        COUNT(DISTINCT v.source || ':' || COALESCE(v.im_transaction_id, v.ap_transaction_id)) FILTER (WHERE v.sys_doc_type IN ('15', '55')) AS return_docs,
        ROUND(SUM(v.net_lc) FILTER (WHERE v.sys_doc_type IN ('25', '35', '50')), 2) AS debit_note,
        COUNT(DISTINCT v.source || ':' || COALESCE(v.im_transaction_id, v.ap_transaction_id)) FILTER (WHERE v.sign > 0 AND v.po_id IS NULL) AS docs_no_po`;

const badRequest = (res, msg) => res.status(400).json({ message: msg });

const fetchReport = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return badRequest(res, 'ต้องระบุช่วงวันที่');
    const rowDim = DIMS[q.row_dim] ? q.row_dim : 'vendor';
    const colDim = Object.prototype.hasOwnProperty.call(COL_DIMS, q.col_dim) ? q.col_dim : 'none';
    try {
        await ensurePurchaseLineView(req.dbPool);
        await ensurePoReturnReasonSchema(req.dbPool);
        const { from, where, params } = buildBase({ ...q, col_dim: colDim }, [rowDim]);
        const d = DIMS[rowDim];
        const colKey = COL_DIMS[colDim] || `''`;
        // คีย์แถว/คอลัมน์คำนวณในชั้นในก่อน แล้วจึง GROUPING SETS ด้วยชื่อคอลัมน์ (เหตุผลเดียวกับวิเคราะห์การขาย)
        const none = colDim === 'none';
        const r = await req.dbPool.query(`
            SELECT rk, MIN(rcode) AS rcode, MIN(rname) AS rname, MIN(rname_en) AS rname_en,
                   ${none ? `''::text` : 'ck'} AS ck, GROUPING(rk) AS g_row, ${none ? '1' : 'GROUPING(ck)'} AS g_col,
                   ${MEASURES}
              FROM (SELECT v.*, ${d.key} AS rk, ${d.code}::text AS rcode, ${d.name}::text AS rname, ${d.en}::text AS rname_en,
                           ${colKey}::text AS ck
                      FROM ${from}
                     WHERE ${where.join('\n                       AND ')}) v
             GROUP BY GROUPING SETS (${none ? '(rk), ()' : '(rk, ck), (rk), (ck), ()'})
             ORDER BY g_row, rk NULLS LAST, ck`, params);
        res.json({ row_dim: rowDim, col_dim: colDim, rows: r.rows });
    } catch (err) {
        console.error('purchase_analysis:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const fetchLines = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return badRequest(res, 'ต้องระบุช่วงวันที่');
    const dim = DIMS[q.drill_dim] ? q.drill_dim : null;
    try {
        await ensurePurchaseLineView(req.dbPool);
        await ensurePoReturnReasonSchema(req.dbPool);
        const { from, where, params } = buildBase({ ...q, with_reason: '1' }, dim ? [dim] : []);
        if (dim) {
            if (q.drill_key === undefined || q.drill_key === '') where.push(`${DIMS[dim].key} IS NULL`);
            else { params.push(String(q.drill_key)); where.push(`${DIMS[dim].key} = $${params.length}`); }
        }
        const r = await req.dbPool.query(`
            SELECT v.source, to_char(v.doc_date, 'YYYY-MM-DD') AS doc_date, v.doc_no, v.ap_doc_no, v.sys_doc_type, v.im_transaction_id, v.ap_transaction_id, v.is_billed,
                   vd.vendor_code, vd.vendor_name_th, vd.vendor_name_en,
                   COALESCE(it.item_code, v.item_code) AS item_code, COALESCE(it.item_name_th, v.item_name) AS item_name, it.item_name_en,
                   v.is_free, v.unit_code, (SELECT xu.uom_name_th FROM im_uom xu WHERE xu.uom_code = v.unit_code LIMIT 1) AS unit_name_th,
                   (SELECT xu.uom_name_en FROM im_uom xu WHERE xu.uom_code = v.unit_code LIMIT 1) AS unit_name_en, ROUND(v.qty_base, 4) AS qty, ROUND(v.qty_doc, 4) AS qty_doc,
                   ROUND(v.gross_lc, 2) AS gross, ROUND(v.discount_lc, 2) AS discount, ROUND(v.net_lc, 2) AS net,
                   v.po_id, po.doc_no AS po_doc_no,
                   rr.reason_code, rr.reason_name_thai AS reason_name, rr.reason_name_eng AS reason_name_en
              FROM ${from}
              LEFT JOIN po_transaction po ON po.id = v.po_id
             WHERE ${where.join('\n               AND ')}
             ORDER BY v.doc_date, v.doc_no
             LIMIT 2000`, params);
        res.json(r.rows);
    } catch (err) {
        console.error('purchase_analysis/lines:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// GET /po/purchase_daily — รายวันซื้อและประวัติการซื้อ (user 2026-12-20 รายงานที่ 3): บรรทัดซื้อทุกบรรทัดของช่วงวันที่
// พร้อมหน่วย/จำนวนตามเอกสาร ส่วนลด ภาษี เลขที่ใบสั่งซื้อ และสถานะตั้งหนี้ — หน้าจอจัดกลุ่มรายวัน/ตามเอกสาร/ตามสินค้า/
// ตามผู้ขายเองโดยไม่ต้องเรียกใหม่ · สูงสุด DAILY_LIMIT บรรทัด (truncated = true ถ้าเกิน)
const DAILY_LIMIT = 20000;
const fetchDaily = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return badRequest(res, 'ต้องระบุช่วงวันที่');
    try {
        await ensurePurchaseLineView(req.dbPool);
        await ensurePoReturnReasonSchema(req.dbPool);
        const { from, where, params } = buildBase(q, []);
        params.push(DAILY_LIMIT + 1);
        const r = await req.dbPool.query(`
            SELECT v.source, to_char(v.doc_date, 'YYYY-MM-DD') AS doc_date, v.doc_no, v.ap_doc_no, v.sys_doc_type, v.is_billed,
                   v.source || ':' || COALESCE(v.im_transaction_id, v.ap_transaction_id) AS doc_key,
                   md.doc_code, md.doc_name_thai AS doc_name, md.doc_name_eng AS doc_name_en,
                   v.vendor_id, vd.vendor_code, vd.vendor_name_th, vd.vendor_name_en,
                   COALESCE(it.item_code, v.item_code) AS item_code, COALESCE(it.item_name_th, v.item_name) AS item_name, it.item_name_en,
                   v.is_free, v.unit_code, (SELECT xu.uom_name_th FROM im_uom xu WHERE xu.uom_code = v.unit_code LIMIT 1) AS unit_name_th,
                   (SELECT xu.uom_name_en FROM im_uom xu WHERE xu.uom_code = v.unit_code LIMIT 1) AS unit_name_en,
                   ROUND(v.qty_doc, 6) AS qty, ROUND(v.qty_base, 6) AS qty_base,
                   ROUND(v.gross_lc, 2) AS gross, ROUND(v.discount_lc, 2) AS discount,
                   ROUND(v.net_lc, 2) AS net, ROUND(v.vat_lc, 2) AS vat,
                   po.doc_no AS po_doc_no, ga.account_code AS expense_account_code
              FROM ${from}
              LEFT JOIN sa_module_document md ON md.id = v.doc_id
              LEFT JOIN po_transaction po ON po.id = v.po_id
              LEFT JOIN gl_account ga ON ga.id = v.expense_account_id
             WHERE ${where.join('\n               AND ')}
             ORDER BY v.doc_date, v.doc_no, v.source, COALESCE(v.im_detail_id, v.ap_detail_id)
             LIMIT $${params.length}`, params);
        const truncated = r.rows.length > DAILY_LIMIT;
        res.json({ truncated, limit: DAILY_LIMIT, rows: truncated ? r.rows.slice(0, DAILY_LIMIT) : r.rows });
    } catch (err) {
        console.error('purchase_daily:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// GET /po/purchase_price — แนวโน้มราคาซื้อและเทียบผู้ขาย (user 2026-12-20 รายงานที่ 4)
//   ราคาต่อหน่วยหลัก = ยอดสุทธิ (หลังส่วนลด ก่อน VAT บาท) ÷ จำนวนหน่วยหลัก — เฉพาะบรรทัดซื้อสินค้า (ไม่รวมส่งคืน/ลดหนี้/
//   เพิ่มหนี้ ของแถม และบรรทัดยอดหรือจำนวน 0) ตัวกรองชุดเดียวกับตารางไขว้
//   pairs:  สินค้า × ผู้ขาย — ครั้ง จำนวน ยอด ราคาเฉลี่ย ต่ำสุด สูงสุด ราคาแรก/ล่าสุดในช่วง วันที่ซื้อล่าสุด
//   items:  สินค้า — รหัส ชื่อ หน่วยหลัก ต้นทุนมาตรฐาน ราคาเฉลี่ยรวม ราคาล่าสุด (ทุกผู้ขาย) และราคาก่อนหน้า
//   months: สินค้า × เดือน — ราคาเฉลี่ย (สำหรับแนวโน้ม)
const fetchPrice = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return badRequest(res, 'ต้องระบุช่วงวันที่');
    try {
        await ensurePurchaseLineView(req.dbPool);
        await ensurePoReturnReasonSchema(req.dbPool);
        const { from, where, params } = buildBase({ ...q, line_kind: 'item', include_free: '0' }, []);
        // เฉพาะเอกสารซื้อ (IM รับสินค้า '10','11','12','14' / AP ใบตั้งหนี้ '10') — เพิ่มหนี้ ('25', AP '35','50') เป็นการปรับราคา
        // ย้อนหลัง จำนวนในเอกสารไม่ใช่จำนวนที่ซื้อ จึงไม่นับเป็นราคาต่อหน่วย
        where.push(`v.sign > 0`, `v.qty_base > 0`, `v.net_lc > 0`, `v.sys_doc_type IN ('10', '11', '12', '14')`);
        const base = `
            WITH l AS (
                SELECT v.item_id, v.vendor_id, v.doc_date, v.net_lc, v.qty_base,
                       COALESCE(v.im_detail_id, v.ap_detail_id) AS line_id,
                       v.net_lc / v.qty_base AS price
                  FROM ${from}
                 WHERE ${where.join('\n                   AND ')})`;
        const [pairs, items, months] = await Promise.all([
            req.dbPool.query(`${base}
                SELECT l.item_id, l.vendor_id, vd.vendor_code, vd.vendor_name_th, vd.vendor_name_en,
                       COUNT(*)::int AS n, ROUND(SUM(l.qty_base), 4) AS qty, ROUND(SUM(l.net_lc), 2) AS net,
                       ROUND(SUM(l.net_lc) / SUM(l.qty_base), 4) AS avg_price,
                       ROUND(MIN(l.price), 4) AS min_price, ROUND(MAX(l.price), 4) AS max_price,
                       ROUND((ARRAY_AGG(l.price ORDER BY l.doc_date, l.line_id))[1], 4) AS first_price,
                       ROUND((ARRAY_AGG(l.price ORDER BY l.doc_date DESC, l.line_id DESC))[1], 4) AS last_price,
                       to_char(MAX(l.doc_date), 'YYYY-MM-DD') AS last_date
                  FROM l LEFT JOIN ap_vendor vd ON vd.id = l.vendor_id
                 GROUP BY l.item_id, l.vendor_id, vd.vendor_code, vd.vendor_name_th, vd.vendor_name_en`, params),
            req.dbPool.query(`${base}
                SELECT l.item_id, it.item_code, it.item_name_th, it.item_name_en, u.uom_code AS base_uom, u.uom_name_th AS base_uom_name_th, u.uom_name_en AS base_uom_name_en, it.standard_cost,
                       COUNT(*)::int AS n, COUNT(DISTINCT l.vendor_id)::int AS vendors,
                       ROUND(SUM(l.qty_base), 4) AS qty, ROUND(SUM(l.net_lc), 2) AS net,
                       ROUND(SUM(l.net_lc) / SUM(l.qty_base), 4) AS avg_price,
                       ROUND((ARRAY_AGG(l.price ORDER BY l.doc_date DESC, l.line_id DESC))[1], 4) AS last_price,
                       ROUND((ARRAY_AGG(l.price ORDER BY l.doc_date DESC, l.line_id DESC))[2], 4) AS prev_price,
                       ROUND((ARRAY_AGG(l.price ORDER BY l.doc_date, l.line_id))[1], 4) AS first_price,
                       to_char(MAX(l.doc_date), 'YYYY-MM-DD') AS last_date
                  FROM l JOIN im_item it ON it.id = l.item_id
                  LEFT JOIN im_uom u ON u.id = it.base_uom_id
                 GROUP BY l.item_id, it.item_code, it.item_name_th, it.item_name_en, u.uom_code, u.uom_name_th, u.uom_name_en, it.standard_cost
                 ORDER BY it.item_code`, params),
            req.dbPool.query(`${base}
                SELECT l.item_id, to_char(l.doc_date, 'YYYY-MM') AS ym, ROUND(SUM(l.net_lc) / SUM(l.qty_base), 4) AS avg_price,
                       ROUND(SUM(l.qty_base), 4) AS qty
                  FROM l GROUP BY 1, 2 ORDER BY 1, 2`, params),
        ]);
        res.json({ items: items.rows, pairs: pairs.rows, months: months.rows });
    } catch (err) {
        console.error('purchase_price:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// GET /po/price_match — ราคาไม่ตรงกัน PO / รับสินค้า / ใบแจ้งหนี้ (user 2026-12-21 ระยะ 2 รายงานที่ 1)
//   บรรทัดรับสินค้า ('10','11','12','14') ที่อ้างบรรทัดใบสั่งซื้อ ในช่วงวันที่ (วันที่ตั้งหนี้ / วันที่รับถ้ายังไม่ตั้งหนี้)
//   ราคาต่อหน่วยหลัก บาท ก่อน VAT หลังส่วนลด: PO = ราคาสุทธิบรรทัด PO ÷ ตัวคูณหน่วย × อัตรา PO · รับ = ราคาที่กรอกในใบรับ ·
//   ใบแจ้งหนี้ = ยอดบรรทัดใบตั้งหนี้ (ว่างถ้ายังไม่ตั้งหนี้) — ผลต่างจากอัตราแลกเปลี่ยนรวมอยู่ในผลต่างราคา
//   จำนวน: สั่ง (หน่วยหลัก) เทียบรับสะสมของบรรทัด PO ทั้งหมด
const fetchPriceMatch = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return badRequest(res, 'ต้องระบุช่วงวันที่');
    try {
        await ensurePurchaseLineView(req.dbPool);
        await ensurePoReturnReasonSchema(req.dbPool);
        const { from, where, params } = buildBase({ ...q, line_kind: 'item' }, []);
        where.push(`v.po_detail_id IS NOT NULL`, `v.sys_doc_type IN ('10', '11', '12', '14')`, `v.qty_base > 0`);
        const r = await req.dbPool.query(`
            SELECT v.source, v.is_billed, to_char(v.doc_date, 'YYYY-MM-DD') AS doc_date, v.doc_no, v.ap_doc_no, v.sys_doc_type,
                   v.im_transaction_id, v.vendor_id, vd.vendor_code, vd.vendor_name_th, vd.vendor_name_en,
                   v.item_id, COALESCE(it.item_code, v.item_code) AS item_code, COALESCE(it.item_name_th, v.item_name) AS item_name, it.item_name_en,
                   u.uom_code AS base_uom, u.uom_name_th AS base_uom_name_th, u.uom_name_en AS base_uom_name_en, v.is_free, ROUND(v.qty_base, 4) AS qty,
                   po.id AS po_id, po.doc_no AS po_doc_no, to_char(po.doc_date, 'YYYY-MM-DD') AS po_date,
                   ROUND(${netUnitPriceSql('pod.unit_price_fc', 'pod', 'po')} / NULLIF(COALESCE(pod.conversion_factor, 1), 0) * COALESCE(po.exchange_rate, 1), 6) AS po_price,
                   ROUND(v.recv_net_lc / v.qty_base, 6) AS recv_price,
                   CASE WHEN v.is_billed THEN ROUND(v.net_lc / v.qty_base, 6) END AS bill_price,
                   ROUND(pod.qty_ordered * COALESCE(pod.conversion_factor, 1), 4) AS po_qty_base,
                   ROUND(COALESCE((SELECT SUM(ABS(x.qty)) FROM im_transaction_detail x JOIN im_transaction xt ON xt.id = x.header_id
                                    WHERE x.ref_po_detail_id = pod.id AND xt.status IN ('Posted', 'Received')), 0), 4) AS po_recv_base,
                   po.currency_code AS po_currency, po.exchange_rate AS po_rate
              FROM ${from}
              JOIN po_transaction_detail pod ON pod.id = v.po_detail_id
              JOIN po_transaction po ON po.id = pod.header_id
              LEFT JOIN im_uom u ON u.id = it.base_uom_id
             WHERE ${where.join('\n               AND ')}
             ORDER BY v.doc_date, v.doc_no
             LIMIT 20001`, params);
        const truncated = r.rows.length > 20000;
        res.json({ truncated, limit: 20000, rows: truncated ? r.rows.slice(0, 20000) : r.rows });
    } catch (err) {
        console.error('price_match:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchReport, fetchLines, fetchDaily, fetchPrice, fetchPriceMatch, buildBase, DIMS };
