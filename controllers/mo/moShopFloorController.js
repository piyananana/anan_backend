// controllers/mo/moShopFloorController.js — งานหน้าโรงงาน MO ส่วนที่ 2 (user 2026-12-04, project_mo_redesign_parts)
//
//   - fetchShopFloorList    GET  /mo_header/shop_floor/list?mode=issue|receipt|time|explode — รายการใบสั่งผลิตซ้ายของ 4 หน้า
//   - fetchShopFloorDetail  GET  /mo_header/:id/shop_floor — ใบสั่งผลิต + แหล่งสต็อกต่อส่วนประกอบ + ประวัติเบิก/รับ + บันทึกเวลา
//   - receiptPreview        POST /mo_header/:id/receipt_preview — ต้นทุนต่อหน่วยโดยประมาณ + วัตถุดิบที่จะตัดอัตโนมัติ (Backflush)
//   - fetchAvailability     GET  /mo_header/report/availability — วัตถุดิบพร้อมผลิต ทุกใบที่เปิดอยู่ (จัดสรรตามกำหนดเสร็จ)
//                                หรือทีละใบ (mo_id) + ของกำลังเข้าจากใบสั่งซื้อที่อนุมัติแล้ว
//   - planBackflush         ใช้ร่วมกับ imTransactionController.createMoReceipt
//
// Backflush (ตอบข้อ 1): ตอนรับสินค้าผลิต ยอดเบิกสะสมเป้าหมายของส่วนประกอบ = แผน × (ผลผลิตหลักที่รับสะสมรวมครั้งนี้ ÷
// ผลผลิตหลักตามแผน) ตัดเฉพาะส่วนที่ยังไม่ถึงเป้าหมาย (รวมที่เบิกเองไปแล้ว + ปัดเศษครั้งสุดท้ายให้พอดี) เกินแผน (รับเกินแผน)
// ต้องมีเหตุผลเดียวกับใบรับ
'use strict';

const { today } = require('../../utils/dateUtil');
const { ints } = require('../../utils/imReportFilter');
const { stockSources } = require('../../utils/moIssueAlloc');
const { moIssuedSql, moReceivedSql, poReceivedSql } = require('../../utils/imLineUom');
const { ensureMoHeaderTable, fetchRowById, computeMoReceiptUnitCost } = require('./moHeaderController');

const r6 = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;
const n = (v) => Number(v) || 0;
const sendErr = (res, status, message, extra = {}) => res.status(status).json({ error: message, message, ...extra });

// ---------------------------------------------------------------------------------------------------------------
// Backflush
// ---------------------------------------------------------------------------------------------------------------
/**
 * receipt = [{ output (แถว mo_output_detail), qty (หน่วยของบรรทัดผลผลิต) }]
 * คืน { ratioAfter, comps: [{ comp, issued, target, qty (หน่วยของส่วนประกอบ), over }] } — qty > 0 เฉพาะที่ต้องตัด
 */
const planBackflush = async (client, mo, receipt) => {
    const outs = (await client.query(`
        SELECT o.id, o.planned_qty, o.conversion_factor, o.is_primary_output, o.line_no, ${moReceivedSql('o')} AS received
          FROM mo_output_detail o WHERE o.header_id = $1 ORDER BY o.line_no`, [mo.id])).rows;
    // ผลผลิตหลัก — ไม่ได้ติ๊กไว้เลยถือบรรทัดแรก
    const primIds = new Set(outs.filter((o) => o.is_primary_output).map((o) => Number(o.id)));
    if (primIds.size === 0 && outs.length) primIds.add(Number(outs[0].id));
    let planned = 0, received = 0, now = 0;
    for (const o of outs) {
        if (!primIds.has(Number(o.id))) continue;
        planned += n(o.planned_qty) * (n(o.conversion_factor) || 1);
        received += n(o.received) * (n(o.conversion_factor) || 1);
    }
    for (const r of receipt) {
        if (primIds.has(Number(r.output.id))) now += n(r.qty) * (n(r.output.conversion_factor) || 1);
    }
    const ratioAfter = planned > 0 ? (received + now) / planned : 0;
    const comps = (await client.query(`
        SELECT c.*, ci.item_name_en, ${moIssuedSql('c')} AS issued FROM mo_component_detail c LEFT JOIN im_item ci ON ci.id = c.component_item_id WHERE c.header_id = $1 ORDER BY c.line_no`, [mo.id])).rows;
    const out = [];
    for (const c of comps) {
        const target = r6(n(c.planned_qty) * ratioAfter);
        const issued = r6(c.issued);
        const qty = now > 0 ? Math.max(0, r6(target - issued)) : 0;
        out.push({ comp: c, issued, target, qty, over: issued + qty > n(c.planned_qty) + 0.0001 });
    }
    return { ratioAfter, comps: out };
};

/** ต้นทุนวัตถุดิบที่เบิกเข้าใบสั่งผลิตแล้ว (Posted) */
const postedMaterial = async (client, moId) => n((await client.query(`
    SELECT COALESCE(SUM(ABS(imd.qty) * imd.unit_cost), 0) AS v
      FROM im_transaction_detail imd JOIN im_transaction imt ON imt.id = imd.header_id
     WHERE imt.ref_mo_id = $1 AND imd.ref_mo_component_detail_id IS NOT NULL AND imt.status = 'Posted'`, [moId])).rows[0].v);

/** ต้นทุนวัตถุดิบเทียบเต็มแผนของใบ Backflush (ดู computeMoReceiptUnitCost.materialBasis) */
const backflushMaterialBasis = (material, ratioAfter) => (ratioAfter > 0.000001 ? material / ratioAfter : material);

// ---------------------------------------------------------------------------------------------------------------
// รายการซ้าย
// ---------------------------------------------------------------------------------------------------------------
const MODE_STATUS = {
    issue: ['Released', 'InProgress', 'Completed'],
    receipt: ['Released', 'InProgress', 'Completed'],
    time: ['Released', 'InProgress', 'Completed'],
    explode: ['Draft', 'Submitted', 'Rejected', 'Released', 'InProgress'],
};

const fetchShopFloorList = async (req, res) => {
    const q = req.query;
    const mode = MODE_STATUS[q.mode] ? q.mode : 'issue';
    const client = await req.dbPool.connect();
    try {
        await ensureMoHeaderTable(client);
        const params = [MODE_STATUS[mode], today()];
        const where = [`h.status = ANY($1::text[])`];
        const wh = ints(q.warehouse_ids);
        if (wh.length) { params.push(wh); where.push(`h.warehouse_id = ANY($${params.length}::int[])`); }
        if (q.due_to) { params.push(q.due_to); where.push(`(h.due_date IS NULL OR h.due_date <= $${params.length}::date)`); }
        if (q.search) {
            params.push(`%${String(q.search).toUpperCase()}%`);
            where.push(`(UPPER(h.doc_no) LIKE $${params.length} OR UPPER(COALESCE(pi.item_code,'')) LIKE $${params.length}
                         OR UPPER(COALESCE(pi.item_name_th,'')) LIKE $${params.length} OR UPPER(COALESCE(pi.item_name_en,'')) LIKE $${params.length})`);
        }
        if (mode === 'time') where.push(`h.costing_mode = 'ROUTING' AND EXISTS (SELECT 1 FROM mo_operation_detail op WHERE op.header_id = h.id)`);
        if (mode === 'explode') {
            where.push(`EXISTS (SELECT 1 FROM mo_component_detail c JOIN mo_bom_header bh ON bh.parent_item_id = c.component_item_id AND bh.is_active
                         WHERE c.header_id = h.id)`);
        }
        const r = await client.query(`
            SELECT h.id, h.doc_no, h.status, h.doc_date::text AS doc_date, h.due_date::text AS due_date, h.order_qty,
                   h.issue_method, h.costing_mode, h.warehouse_id,
                   w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, u.uom_code, u.uom_name_th, u.uom_name_en,
                   pi.item_code, pi.item_name_th, pi.item_name_en,
                   CASE WHEN h.due_date < $2::date AND h.status NOT IN ('Completed') THEN $2::date - h.due_date ELSE 0 END AS overdue_days,
                   (SELECT COUNT(*) FROM mo_component_detail c WHERE c.header_id = h.id) AS comp_count,
                   (SELECT COUNT(*) FROM mo_component_detail c WHERE c.header_id = h.id AND c.planned_qty - c.issued_qty > 0.0001) AS comp_open,
                   (SELECT AVG(LEAST(c.issued_qty / NULLIF(c.planned_qty, 0), 1)) FROM mo_component_detail c WHERE c.header_id = h.id AND c.planned_qty > 0) AS issue_ratio,
                   (SELECT SUM(o.planned_qty) FROM mo_output_detail o WHERE o.header_id = h.id AND o.is_primary_output) AS out_planned,
                   (SELECT SUM(o.received_qty) FROM mo_output_detail o WHERE o.header_id = h.id AND o.is_primary_output) AS out_received,
                   (SELECT SUM(o.planned_qty) FROM mo_output_detail o WHERE o.header_id = h.id) AS out_planned_all,
                   (SELECT SUM(o.received_qty) FROM mo_output_detail o WHERE o.header_id = h.id) AS out_received_all,
                   (SELECT SUM(op.planned_labor_hours) FROM mo_operation_detail op WHERE op.header_id = h.id) AS labor_planned,
                   (SELECT SUM(op.actual_labor_hours) FROM mo_operation_detail op WHERE op.header_id = h.id) AS labor_actual,
                   (SELECT COUNT(*) FROM mo_operation_detail op WHERE op.header_id = h.id) AS op_count,
                   (SELECT COUNT(*) FROM mo_operation_detail op WHERE op.header_id = h.id AND op.status = 'Done') AS op_done,
                   (SELECT COUNT(*) FROM mo_component_detail c JOIN mo_bom_header bh ON bh.parent_item_id = c.component_item_id AND bh.is_active
                     WHERE c.header_id = h.id) AS sub_count,
                   (SELECT COUNT(*) FROM mo_header ch WHERE ch.parent_mo_id = h.id AND ch.status NOT IN ('Cancelled', 'Deleted')) AS child_count
              FROM mo_header h
              LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
              LEFT JOIN im_uom u ON u.id = h.uom_id
              LEFT JOIN mo_bom_header bh ON bh.id = h.bom_header_id
              LEFT JOIN im_item pi ON pi.id = bh.parent_item_id
             WHERE ${where.join(' AND ')}
             ORDER BY h.due_date NULLS LAST, h.doc_no`, params);
        res.status(200).json(r.rows.map((x) => {
            const planned = x.out_planned != null ? n(x.out_planned) : n(x.out_planned_all);
            const received = x.out_planned != null ? n(x.out_received) : n(x.out_received_all);
            return {
                ...x,
                comp_count: n(x.comp_count), comp_open: n(x.comp_open), issue_pct: Math.round(n(x.issue_ratio) * 100),
                out_planned: planned, out_received: received, receive_pct: planned > 0 ? Math.round(Math.min(received / planned, 9.99) * 100) : 0,
                labor_planned: n(x.labor_planned), labor_actual: n(x.labor_actual),
                labor_pct: n(x.labor_planned) > 0 ? Math.round(n(x.labor_actual) / n(x.labor_planned) * 100) : 0,
                op_count: n(x.op_count), op_done: n(x.op_done), sub_count: n(x.sub_count), child_count: n(x.child_count),
                overdue_days: n(x.overdue_days),
            };
        }));
    } catch (error) {
        console.error('Error fetching MO shop floor list:', error);
        sendErr(res, 500, error.message || 'Internal server error');
    } finally { client.release(); }
};

// ---------------------------------------------------------------------------------------------------------------
// รายละเอียดฝั่งขวา
// ---------------------------------------------------------------------------------------------------------------
const fetchShopFloorDetail = async (req, res) => {
    const id = Number(req.params.id);
    const client = await req.dbPool.connect();
    try {
        await ensureMoHeaderTable(client);
        const mo = await fetchRowById(req.dbPool, id);
        if (!mo) return sendErr(res, 404, 'ไม่พบใบสั่งผลิต');

        // ส่วนประกอบ: แหล่งสต็อกในคลังของใบสั่งผลิต (ล็อต/ตำแหน่ง/Serial) เป็นหน่วยหลัก + ข้อมูลสินค้า
        const itemIds = [...new Set([...mo.components.map((c) => c.component_item_id), ...mo.outputs.map((o) => o.output_item_id)])];
        const items = new Map((await client.query(`
            SELECT i.id, i.is_lot_tracked, i.is_serial_tracked, i.costing_method, i.base_uom_id,
                   bu.uom_code AS base_uom_code, bu.uom_name_th AS base_uom_name_th, bu.uom_name_en AS base_uom_name_en
              FROM im_item i LEFT JOIN im_uom bu ON bu.id = i.base_uom_id WHERE i.id = ANY($1::int[])`, [itemIds])).rows.map((r) => [Number(r.id), r]));
        const components = [];
        for (const c of mo.components) {
            const it = items.get(Number(c.component_item_id)) || {};
            const sources = await stockSources(client, c.component_item_id, mo.warehouse_id, c.location_id || null);
            const onHandBase = sources.reduce((a, s) => a + s.qty, 0);
            const value = sources.reduce((a, s) => a + s.qty * s.avg_unit_cost, 0);
            components.push({
                ...c, is_lot_tracked: it.is_lot_tracked === true, is_serial_tracked: it.is_serial_tracked === true || it.costing_method === 'SPECIFIC',
                base_uom_code: it.base_uom_code, base_uom_name_th: it.base_uom_name_th, base_uom_name_en: it.base_uom_name_en,
                on_hand_base: r6(onHandBase), on_hand_qty: r6(onHandBase / (n(c.conversion_factor) || 1)),
                avg_unit_cost: onHandBase > 0 ? value / onHandBase : 0,
                sources: sources.map((s) => ({ key: s.key, location_id: s.location_id, location_code: s.location_code, lot_no: s.lot_no,
                    serial_no: s.serial_no, qty_base: r6(s.qty), first_date: s.first_date })),
            });
        }
        const outputs = mo.outputs.map((o) => {
            const it = items.get(Number(o.output_item_id)) || {};
            return { ...o, is_lot_tracked: it.is_lot_tracked === true, is_serial_tracked: it.is_serial_tracked === true || it.costing_method === 'SPECIFIC' };
        });
        const operations = (await client.query(`
            SELECT op.id, wc.labor_rate_per_hour, wc.machine_rate_per_hour, wc.overhead_rate_per_hour
              FROM mo_operation_detail op JOIN mo_work_center wc ON wc.id = op.work_center_id WHERE op.header_id = $1`, [id])).rows;
        const rates = new Map(operations.map((o) => [Number(o.id), o]));

        // ประวัติเบิก/รับของใบนี้ (ทุกสถานะ ยกเว้นลบ) — มูลค่า = Σ |จำนวน| × ต้นทุน
        const history = (await client.query(`
            SELECT t.id, t.doc_no, t.doc_date::text AS doc_date, t.status, t.created_by, d.sys_doc_type, d.doc_code,
                   t.description,
                   COALESCE(SUM(ABS(dt.qty) * dt.unit_cost), 0) AS value_lc,
                   string_agg(DISTINCT dt.lot_no, ', ') AS lots,
                   string_agg(DISTINCT dt.mo_over_reason, ' / ') AS over_reasons,
                   string_agg(DISTINCT dt.item_code, ', ') AS items
              FROM im_transaction t
              JOIN sa_module_document d ON d.id = t.doc_id
              LEFT JOIN im_transaction_detail dt ON dt.header_id = t.id
             WHERE t.ref_mo_id = $1 AND t.status <> 'Deleted'
             GROUP BY t.id, d.sys_doc_type, d.doc_code
             ORDER BY t.doc_date DESC, t.id DESC`, [id])).rows.map((h) => ({ ...h, value_lc: n(h.value_lc) }));

        const timeLogs = (await client.query(`
            SELECT l.*, l.log_date::text AS log_date, rg.doc_no AS reversal_gl_doc_no,
                   op.operation_name, wc.work_center_code
              FROM mo_operation_time_log l
              LEFT JOIN gl_entry_header rg ON rg.id = l.reversal_gl_entry_id
              LEFT JOIN mo_operation_detail op ON op.id = l.operation_id
              LEFT JOIN mo_work_center wc ON wc.id = op.work_center_id
             WHERE l.header_id = $1
             ORDER BY l.log_date DESC, l.id DESC`, [id])).rows;

        res.status(200).json({
            ...mo, components, outputs,
            operations: mo.operations.map((op) => ({ ...op, ...(rates.get(Number(op.id)) || {}) })),
            history, time_logs: timeLogs,
        });
    } catch (error) {
        console.error('Error fetching MO shop floor detail:', error);
        sendErr(res, 500, error.message || 'Internal server error');
    } finally { client.release(); }
};

// ---------------------------------------------------------------------------------------------------------------
// ประมาณต้นทุนรับสินค้าผลิต + วัตถุดิบที่จะตัดอัตโนมัติ (ไม่บันทึกอะไร)
// body: { lines: [{ ref_mo_output_detail_id, qty }] }
// ---------------------------------------------------------------------------------------------------------------
const receiptPreview = async (req, res) => {
    const id = Number(req.params.id);
    const client = await req.dbPool.connect();
    try {
        await ensureMoHeaderTable(client);
        const mo = (await client.query(`SELECT * FROM mo_header WHERE id = $1`, [id])).rows[0];
        if (!mo) return sendErr(res, 404, 'ไม่พบใบสั่งผลิต');
        const receipt = [];
        for (const l of req.body?.lines || []) {
            const output = (await client.query(`SELECT * FROM mo_output_detail WHERE id = $1 AND header_id = $2`, [l.ref_mo_output_detail_id, id])).rows[0];
            if (output) receipt.push({ output, qty: Math.max(0, n(l.qty)) });
        }
        const backflush = mo.issue_method === 'BACKFLUSH';
        let materialBasis = null;
        const bfRows = [];
        let shortCount = 0;
        if (backflush) {
            const plan = await planBackflush(client, mo, receipt);
            let est = 0;
            for (const p of plan.comps) {
                const sources = await stockSources(client, p.comp.component_item_id, mo.warehouse_id, p.comp.location_id || null);
                const onHandBase = sources.reduce((a, s) => a + s.qty, 0);
                const avg = onHandBase > 0 ? sources.reduce((a, s) => a + s.qty * s.avg_unit_cost, 0) / onHandBase : 0;
                const cf = n(p.comp.conversion_factor) || 1;
                const needBase = p.qty * cf;
                const short = Math.max(0, r6(needBase - onHandBase));
                if (short > 0) shortCount++;
                est += needBase * avg;
                const perUnit = n(p.comp.planned_qty) / Math.max(n(mo.order_qty), 0.000001);
                bfRows.push({
                    component_detail_id: p.comp.id, item_code: p.comp.item_code, item_name: p.comp.item_name, item_name_en: p.comp.item_name_en, uom_id: p.comp.uom_id,
                    per_unit: perUnit, qty: p.qty, issued: p.issued, planned: n(p.comp.planned_qty),
                    on_hand_qty: r6(onHandBase / cf), short_qty: r6(short / cf), over: p.over,
                });
            }
            materialBasis = backflushMaterialBasis(await postedMaterial(client, id) + est, plan.ratioAfter);
        }
        const lines = [];
        for (const r of receipt) {
            const c = await computeMoReceiptUnitCost(client, { moHeader: mo, outputDetail: r.output, materialBasis }).catch((e) => ({ error: e.message }));
            const cf = n(r.output.conversion_factor) || 1;
            const received = n((await client.query(`SELECT ${moReceivedSql('o')} AS v FROM mo_output_detail o WHERE o.id = $1`, [r.output.id])).rows[0].v);
            lines.push({
                ref_mo_output_detail_id: r.output.id, qty: r.qty,
                // ต้นทุนคืนเป็นต่อหน่วยหลัก → ต่อหน่วยของบรรทัดผลผลิต
                unit_cost: c.error ? null : r6(c.unitCost * cf), actual_unit_cost: c.error ? null : r6(c.actualUnitCost * cf),
                error: c.error || null,
                over: received + r.qty > n(r.output.planned_qty) + 0.0001,
                remaining: r6(n(r.output.planned_qty) - received),
            });
        }
        res.status(200).json({ backflush, lines, backflush_lines: bfRows, short_count: shortCount, costing_method: mo.costing_method });
    } catch (error) {
        console.error('Error previewing MO receipt:', error);
        sendErr(res, 500, error.message || 'Internal server error');
    } finally { client.release(); }
};

// ---------------------------------------------------------------------------------------------------------------
// วัตถุดิบพร้อมผลิต
// query: warehouse_ids, due_to, mo_id (ทีละใบ = ใช้คงเหลือทั้งหมดของคลังให้ใบนั้น), include_draft=1, incoming=1 (default)
// ---------------------------------------------------------------------------------------------------------------
const fetchAvailability = async (req, res) => {
    const q = req.query;
    const single = Number(q.mo_id) || null;
    const withIncoming = q.incoming !== '0';
    const client = await req.dbPool.connect();
    try {
        await ensureMoHeaderTable(client);
        const params = [];
        const where = [];
        if (single) { params.push(single); where.push(`h.id = $${params.length}`); }
        else {
            const st = ['Released', 'InProgress', 'Completed'];
            if (q.include_draft === '1') st.push('Draft', 'Submitted', 'Rejected');
            params.push(st); where.push(`h.status = ANY($${params.length}::text[])`);
            const wh = ints(q.warehouse_ids);
            if (wh.length) { params.push(wh); where.push(`h.warehouse_id = ANY($${params.length}::int[])`); }
            if (q.due_to) { params.push(q.due_to); where.push(`(h.due_date IS NULL OR h.due_date <= $${params.length}::date)`); }
        }
        const lines = (await client.query(`
            SELECT h.id AS mo_id, h.doc_no, h.status, h.due_date::text AS due_date, h.doc_date, h.warehouse_id,
                   w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                   pi.item_code AS mo_item_code, pi.item_name_th AS mo_item_name_th, pi.item_name_en AS mo_item_name_en,
                   c.id AS component_detail_id, c.line_no, c.component_item_id AS item_id, c.item_code, i.item_name_th, i.item_name_en,
                   c.planned_qty, ${moIssuedSql('c')} AS issued, c.conversion_factor, c.uom_id,
                   u.uom_code, u.uom_name_th, u.uom_name_en, i.base_uom_id,
                   bu.uom_code AS base_uom_code, bu.uom_name_th AS base_uom_name_th, bu.uom_name_en AS base_uom_name_en
              FROM mo_header h
              JOIN mo_component_detail c ON c.header_id = h.id
              JOIN im_item i ON i.id = c.component_item_id
              LEFT JOIN im_uom u ON u.id = c.uom_id
              LEFT JOIN im_uom bu ON bu.id = i.base_uom_id
              LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
              LEFT JOIN mo_bom_header bh ON bh.id = h.bom_header_id
              LEFT JOIN im_item pi ON pi.id = bh.parent_item_id
             WHERE ${where.join(' AND ')} AND COALESCE(i.item_type, 'STOCK') = 'STOCK'
             ORDER BY h.due_date NULLS LAST, h.doc_date, h.id, c.line_no`, params)).rows;

        const keyOf = (itemId, whId) => `${itemId}|${whId}`;
        const keys = [...new Set(lines.map((l) => keyOf(l.item_id, l.warehouse_id)))];
        const itemIds = [...new Set(lines.map((l) => Number(l.item_id)))];
        const whIds = [...new Set(lines.map((l) => Number(l.warehouse_id)))];
        const onHand = new Map();
        const incoming = new Map();
        if (keys.length) {
            for (const b of (await client.query(`
                SELECT item_id, warehouse_id, SUM(qty_on_hand) AS q FROM im_stock_balance
                 WHERE item_id = ANY($1::int[]) AND warehouse_id = ANY($2::int[]) GROUP BY 1, 2`, [itemIds, whIds])).rows) {
                onHand.set(keyOf(b.item_id, b.warehouse_id), n(b.q));
            }
            if (withIncoming) {
                // ของกำลังเข้า = ค้างรับของบรรทัดใบสั่งซื้อที่อนุมัติแล้ว (หน่วยหลัก) เรียงตามกำหนดรับ
                const po = await client.query(`
                    SELECT pod.item_id, po.warehouse_id, po.doc_no, po.due_date::text AS due_date,
                           (pod.qty_ordered - ${poReceivedSql('pod')}) * COALESCE(NULLIF(pod.conversion_factor, 0), 1) AS q
                      FROM po_transaction_detail pod JOIN po_transaction po ON po.id = pod.header_id
                     WHERE po.status IN ('Approved', 'PartiallyReceived')
                       AND pod.item_id = ANY($1::int[]) AND po.warehouse_id = ANY($2::int[])
                     ORDER BY po.due_date NULLS LAST, po.doc_no`, [itemIds, whIds]).catch(() => ({ rows: [] }));
                for (const p of po.rows) {
                    if (n(p.q) <= 0.000001) continue;
                    const k = keyOf(p.item_id, p.warehouse_id);
                    if (!incoming.has(k)) incoming.set(k, []);
                    incoming.get(k).push({ doc_no: p.doc_no, due_date: p.due_date, qty: n(p.q) });
                }
            }
        }

        // จัดสรร: ทุกใบ = ใบที่กำหนดเสร็จก่อนได้คงเหลือก่อน แล้วค่อยได้ของกำลังเข้า / ทีละใบ = คงเหลือทั้งหมดเป็นของใบนั้น
        const pool = new Map([...onHand]);
        const inPool = new Map([...incoming].map(([k, v]) => [k, v.map((x) => ({ ...x }))]));
        const rows = [];
        for (const l of lines) {
            const cf = n(l.conversion_factor) || 1;
            const needLine = r6(n(l.planned_qty) - n(l.issued));
            if (needLine <= 0.000001) continue;
            const k = keyOf(l.item_id, l.warehouse_id);
            const needBase = needLine * cf;
            const avail = pool.get(k) || 0;
            const alloc = Math.min(avail, needBase);
            pool.set(k, avail - alloc);
            let short = r6(needBase - alloc);
            let incomingCover = 0;
            const poDocs = [];
            if (short > 0.000001) {
                for (const p of inPool.get(k) || []) {
                    if (short - incomingCover <= 0.000001) break;
                    if (p.qty <= 0.000001) continue;
                    const take = Math.min(p.qty, short - incomingCover);
                    p.qty -= take;
                    incomingCover += take;
                    poDocs.push({ doc_no: p.doc_no, due_date: p.due_date, qty: r6(take / cf) });
                }
            }
            const status = short <= 0.000001 ? 'ok' : (incomingCover >= short - 0.000001 ? 'wait_po' : 'short');
            rows.push({
                ...l, issued: n(l.issued), planned_qty: n(l.planned_qty),
                need_qty: needLine, allocated_qty: r6(alloc / cf), short_qty: r6(short / cf), short_base: short,
                incoming_qty: r6(incomingCover / cf), po_docs: poDocs, status,
                on_hand_qty: r6((onHand.get(k) || 0) / cf),
            });
        }

        // สรุปต่อใบสั่งผลิต + ต่อวัตถุดิบ
        const mos = new Map();
        for (const r of rows) {
            if (!mos.has(r.mo_id)) mos.set(r.mo_id, { mo_id: r.mo_id, doc_no: r.doc_no, due_date: r.due_date, status: r.status, short: 0, wait: 0 });
            const m = mos.get(r.mo_id);
            if (r.status === 'short') m.short++;
            if (r.status === 'wait_po') m.wait++;
        }
        const itemsMap = new Map();
        for (const r of rows) {
            const k = keyOf(r.item_id, r.warehouse_id);
            if (!itemsMap.has(k)) {
                itemsMap.set(k, {
                    item_id: r.item_id, item_code: r.item_code, item_name_th: r.item_name_th, item_name_en: r.item_name_en,
                    warehouse_id: r.warehouse_id, warehouse_code: r.warehouse_code, base_uom_id: r.base_uom_id,
                    base_uom_code: r.base_uom_code, base_uom_name_th: r.base_uom_name_th, base_uom_name_en: r.base_uom_name_en,
                    on_hand_base: r6(onHand.get(k) || 0), need_base: 0, short_base: 0, incoming_base: 0, mo_count: 0, short_mo_count: 0,
                    first_short_due: null, po: (incoming.get(k) || []).map((p) => ({ doc_no: p.doc_no, due_date: p.due_date, qty_base: r6(p.qty) })),
                });
            }
            const it = itemsMap.get(k);
            const cf = n(r.conversion_factor) || 1;
            it.need_base = r6(it.need_base + r.need_qty * cf);
            it.mo_count++;
            if (r.status !== 'ok') {
                it.short_mo_count++;
                if (!it.first_short_due || (r.due_date && r.due_date < it.first_short_due)) it.first_short_due = r.due_date;
            }
        }
        for (const it of itemsMap.values()) {
            const inc = (incoming.get(keyOf(it.item_id, it.warehouse_id)) || []).reduce((a, p) => a + p.qty, 0);
            it.incoming_base = r6(inc);
            it.short_base = r6(Math.max(0, it.need_base - it.on_hand_base));
            // ส่วนที่ต้องขอซื้อเพิ่ม = ขาดหลังหักของกำลังเข้า
            it.to_buy_base = r6(Math.max(0, it.short_base - inc));
        }
        const moList = [...mos.values()];
        res.status(200).json({
            single: !!single,
            rows,
            items: [...itemsMap.values()].sort((a, b) => (b.short_base - a.short_base) || String(a.item_code).localeCompare(String(b.item_code))),
            summary: {
                mo_count: moList.length,
                ready_count: moList.filter((m) => m.short === 0 && m.wait === 0).length,
                wait_count: moList.filter((m) => m.short === 0 && m.wait > 0).length,
                short_items: [...itemsMap.values()].filter((i) => i.short_base > 0.000001).length,
                to_buy_items: [...itemsMap.values()].filter((i) => i.to_buy_base > 0.000001).length,
                incoming_items: [...itemsMap.values()].filter((i) => i.short_base > 0.000001 && i.incoming_base > 0.000001).length,
                short_mo_count: moList.filter((m) => m.short > 0 || m.wait > 0).length,
            },
        });
    } catch (error) {
        console.error('Error fetching MO material availability:', error);
        sendErr(res, 500, error.message || 'Internal server error');
    } finally { client.release(); }
};

module.exports = { planBackflush, postedMaterial, backflushMaterialBasis, fetchShopFloorList, fetchShopFloorDetail, receiptPreview, fetchAvailability };
