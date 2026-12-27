// controllers/so/soPendingDeliveryReportController.js — รายงานขายสินค้าค้างส่ง (บรรทัด SO ที่ยังส่งสินค้าไม่ครบ)
// อ่านอย่างเดียว — ค้างส่ง = จำนวนสั่ง − จำนวนที่ส่งแล้ว (เอกสาร IM Posted/Delivered ที่อ้างอิงบรรทัด ลงวันที่ไม่เกิน ณ วันที่)
// เป็นหน่วยของบรรทัดใบสั่งขาย (สูตรเดียวกับ utils/imLineUom soDeliveredSql แต่จำกัดวันที่)
//
// ปรับใหม่ 2026-12-04 (project_so_redesign ข้อ 1-3, มิเรอร์ poPendingReceiptReportController):
//   - มูลค่าค้างส่ง (สกุลเงินเอกสาร + สกุลเงินหลักตามอัตราใบสั่งขาย), วันเลยกำหนด ณ วันที่, ใบส่งสินค้าร่างที่อ้างอิงบรรทัด
//   - ตัวกรองลูกค้ามาตรฐาน AR (ช่วงรหัส/กลุ่ม/สาขา/สกุลเงิน) + พนักงานขายของใบสั่งขาย + คลัง + สินค้า + เฉพาะเลยกำหนด
//   - คงเหลือในคลัง ณ วันที่ (คลังของใบสั่งขาย) จัดสรรให้บรรทัดที่ครบกำหนดก่อนได้ก่อน — คิดจากบรรทัดค้างส่งทั้งหมดของ
//     สินค้า/คลังนั้น (ไม่ใช่เฉพาะที่กรอง) เพื่อไม่ให้การกรองลูกค้าทำให้ดูเหมือนของพอ: stock_status ok / short / none
//   - ใบที่ติดรออนุมัติวงเงินเครดิต (credit_status 'Pending')
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { ensureSalespersonTable } = require('../../utils/docSalesperson');

const { today } = require('../../utils/dateUtil');
const { netUnitPriceSql, ensureSoPriceColumns } = require('../../utils/vatCalc');
const { arReportFilters } = require('../../utils/arReportFilter');
const { imItemFilters, IM_STOCK_MOVES, ensureOpeningTables, ints } = require('../../utils/imReportFilter');
const { BASE_CURRENCY_CODE_SQL } = require('../../utils/baseCurrency');

const deliveredAsOfSql = (sod, dateParam) => `COALESCE((
    SELECT SUM(CASE WHEN imd.uom_qty IS NOT NULL AND imd.uom_id IS NOT DISTINCT FROM ${sod}.uom_id THEN ABS(imd.uom_qty)
                    ELSE ABS(imd.qty) / NULLIF(${sod}.conversion_factor, 0) END)
      FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
     WHERE imd.ref_so_detail_id = ${sod}.id AND imt.status IN ('Posted', 'Delivered') AND imt.doc_date <= ${dateParam}::date
), 0)`;

const OPEN_SO = `('Approved','PartiallyDelivered','FullyDelivered')`;

// เงื่อนไขพนักงานขายของใบสั่งขาย (so_transaction_salesperson)
const soSalespersonSql = (so, param) => `EXISTS (SELECT 1 FROM so_transaction_salesperson xs WHERE xs.header_id = ${so}.id AND xs.salesperson_id = ${param})`;

const fetchReport = async (req, res) => {
    const q = req.query;
    const asOf = q.as_of || today();

    const client = await req.dbPool.connect();
    try {
        await ensureSoPriceColumns(client);
        await ensureOpeningTables(client);
        await ensureSalespersonTable(client, 'so_transaction_salesperson', 'so_transaction', 'header_id');
        const params = [asOf];
        const where = [`so.status IN ${OPEN_SO}`, `so.doc_date <= $1::date`];
        const dateCond = (val, sql) => { if (val) { params.push(val); where.push(sql.replace('?', `$${params.length}`)); } };
        dateCond(q.so_date_from, `so.doc_date >= ?::date`);
        dateCond(q.so_date_to, `so.doc_date <= ?::date`);
        dateCond(q.due_date_from, `so.due_date >= ?::date`);
        dateCond(q.due_date_to, `so.due_date <= ?::date`);
        const cids = ints(q.customer_ids);
        if (cids.length) { params.push(cids); where.push(`so.customer_id = ANY($${params.length}::int[])`); }
        // พนักงานขายของใบสั่งขาย — ไม่ส่ง salesperson_id ให้ arReportFilters (ตัวนั้นใช้ตาราง AR)
        const { salesperson_id: sp, ...qNoSp } = q;
        where.push(...arReportFilters(qNoSp, params, { t: 'so', c: 'c', code: 'so.customer_code', currency: 'so.currency_code', branch: 'so.branch_id' }));
        if (sp) { params.push(parseInt(sp, 10)); where.push(soSalespersonSql('so', `$${params.length}`)); }
        const wh = ints(q.warehouse_ids);
        if (wh.length) { params.push(wh); where.push(`so.warehouse_id = ANY($${params.length}::int[])`); }
        where.push(...imItemFilters(q, params, 'ii'));
        if (q.overdue_only === '1' || q.overdue_only === 'true') where.push(`so.due_date < $1::date`);

        const result = await client.query(`
            SELECT
                so.id AS so_id, so.doc_no AS so_doc_no, so.doc_date AS so_doc_date, so.due_date, so.status AS so_status,
                so.credit_status,
                COALESCE(so.currency_code, ${BASE_CURRENCY_CODE_SQL}) AS currency_code, so.exchange_rate,
                so.branch_id, so.customer_id,
                sod.id AS so_detail_id, sod.line_no, sod.item_id, sod.item_code, sod.item_name, ii.item_name_en,
                sod.qty_ordered, sod.conversion_factor, ${netUnitPriceSql('sod.unit_price_fc', 'sod', 'so')} AS unit_price_fc,
                ${deliveredAsOfSql('sod', '$1')} AS qty_delivered,
                uu.uom_code, uu.uom_name_th, uu.uom_name_en,
                COALESCE(c.customer_code, so.customer_code) AS customer_code,
                COALESCE(c.customer_name_th, so.customer_name_th) AS customer_name_th, c.customer_name_en,
                so.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                (SELECT string_agg(sp.salesperson_code || ' ' || COALESCE(sp.salesperson_name_thai, ''), ', ' ORDER BY xs.is_primary DESC, xs.line_no)
                   FROM so_transaction_salesperson xs JOIN cd_salesperson sp ON sp.id = xs.salesperson_id
                  WHERE xs.header_id = so.id) AS salesperson_names,
                (SELECT string_agg(sp.salesperson_code || ' ' || COALESCE(NULLIF(sp.salesperson_name_eng, ''), sp.salesperson_name_thai, ''), ', ' ORDER BY xs.is_primary DESC, xs.line_no)
                   FROM so_transaction_salesperson xs JOIN cd_salesperson sp ON sp.id = xs.salesperson_id
                  WHERE xs.header_id = so.id) AS salesperson_names_en,
                CASE WHEN so.due_date IS NOT NULL AND so.due_date < $1::date THEN ($1::date - so.due_date) ELSE 0 END AS overdue_days,
                (SELECT string_agg(DISTINCT imt.doc_no, ', ')
                   FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
                  WHERE imd.ref_so_detail_id = sod.id
                    AND imt.status NOT IN ('Posted', 'Received', 'Delivered', 'Void', 'Deleted')) AS draft_dln_docs
            FROM so_transaction_detail sod
            JOIN so_transaction so ON so.id = sod.header_id
            LEFT JOIN im_item ii ON ii.id = sod.item_id
            LEFT JOIN im_uom uu ON uu.id = COALESCE(sod.uom_id, ii.base_uom_id)
            LEFT JOIN ar_customer c ON c.id = so.customer_id
            LEFT JOIN im_warehouse w ON w.id = so.warehouse_id
            WHERE ${where.join(' AND ')}
        `, params);

        const rows = [];
        for (const r of result.rows) {
            const out = (Number(r.qty_ordered) || 0) - (Number(r.qty_delivered) || 0);
            if (out <= 0.0000001) continue;
            const fc = Math.round(out * (Number(r.unit_price_fc) || 0) * 100) / 100;
            rows.push({ ...r, qty_outstanding: out, outstanding_value_fc: fc, outstanding_value_lc: Math.round(fc * (Number(r.exchange_rate) || 1) * 100) / 100 });
        }

        // จัดสรรคงเหลือในคลังให้บรรทัดค้างส่งทั้งหมดของสินค้า/คลังเดียวกัน ตามวันครบกำหนด (ไม่มีวัน = ท้ายสุด) แล้ววันที่/เลขที่ใบ
        if (rows.length) {
            const items = [...new Set(rows.map(r => r.item_id))];
            const whs = [...new Set(rows.map(r => r.warehouse_id).filter(Boolean))];
            const stock = await client.query(`
                SELECT m.item_id, m.warehouse_id, SUM(m.qty)::float8 AS qty FROM ${IM_STOCK_MOVES('$1')} m
                 WHERE m.item_id = ANY($2::int[]) AND m.warehouse_id = ANY($3::int[]) GROUP BY m.item_id, m.warehouse_id`, [asOf, items, whs]);
            const demand = await client.query(`
                SELECT sod.id, sod.item_id, so.warehouse_id,
                       GREATEST(sod.qty_ordered - ${deliveredAsOfSql('sod', '$1')}, 0) * sod.conversion_factor AS need_base
                  FROM so_transaction_detail sod JOIN so_transaction so ON so.id = sod.header_id
                 WHERE so.status IN ${OPEN_SO} AND so.doc_date <= $1::date
                   AND sod.item_id = ANY($2::int[]) AND so.warehouse_id = ANY($3::int[])
                 ORDER BY so.due_date NULLS LAST, so.doc_date, so.id, sod.line_no`, [asOf, items, whs]);
            const left = new Map(stock.rows.map(s => [`${s.item_id}|${s.warehouse_id}`, Math.max(Number(s.qty) || 0, 0)]));
            const onHand = new Map(left);
            const alloc = new Map();
            for (const d of demand.rows) {
                const k = `${d.item_id}|${d.warehouse_id}`;
                const need = Number(d.need_base) || 0;
                if (need <= 0.0000001) continue;
                const avail = left.get(k) || 0;
                const got = Math.min(avail, need);
                left.set(k, avail - got);
                alloc.set(d.id, { got, need });
            }
            for (const r of rows) {
                const k = `${r.item_id}|${r.warehouse_id}`;
                const f = Number(r.conversion_factor) || 1;
                const a = alloc.get(r.so_detail_id) || { got: 0, need: r.qty_outstanding * f };
                r.on_hand_base = onHand.get(k) || 0;
                r.allocated_qty = a.got / f;
                r.short_qty = Math.max((a.need - a.got) / f, 0);
                r.stock_status = a.need - a.got <= 0.0000001 ? 'ok' : (a.got > 0.0000001 ? 'short' : 'none');
            }
        }

        const sortAsc = q.sort_due_date !== 'desc';
        rows.sort((a, b) => {
            const da = a.due_date ? new Date(a.due_date).getTime() : Infinity;
            const db = b.due_date ? new Date(b.due_date).getTime() : Infinity;
            if (da !== db) return sortAsc ? da - db : db - da;
            return (a.so_doc_no || '').localeCompare(b.so_doc_no || '') || a.line_no - b.line_no;
        });
        const filtered = q.stock_ok_only === '1' || q.stock_ok_only === 'true' ? rows.filter(r => r.stock_status === 'ok') : rows;
        res.status(200).json(filtered);
    } catch (error) {
        console.error('Error fetching SO pending delivery report:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

module.exports = { fetchReport, soSalespersonSql };
