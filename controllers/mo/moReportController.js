// controllers/mo/moReportController.js — รายงาน MO 5 ตัว (user 2026-12-04, project_mo_redesign_parts ส่วนที่ 1)
//   แทนรายงานเดิมใน moHeaderController / moBomController / moWorkCenterController — ใช้ตัวกรองมาตรฐาน IM (utils/imReportFilter)
//   GET /mo_header/report/status         สถานะใบสั่งผลิต: หลายสถานะ/คลัง/สินค้าผลิต, เลยกำหนดเสร็จ, ความคืบหน้า 3 ด้าน
//   GET /mo_header/report/cost_variance  ต้นทุนตามแผนเทียบจริงต่อองค์ประกอบ (ข้อ 5) + รายละเอียดวัตถุดิบ (ข้อ 6)
//   GET /mo_header/report/wip_valuation  WIP ณ วันที่จากเอกสาร เทียบยอดบัญชีวันเดียวกัน + รายการบัญชีที่ไม่ได้มาจากใบสั่งผลิต (ข้อ 2)
//   GET /mo_bom/report/cost_rollup       ต้นทุนตามสูตร เลือกต้นทุนวัตถุดิบ 3 แบบ + เตือนไม่มีต้นทุน + เทียบต้นทุนมาตรฐาน (ข้อ 7-8)
//   GET /mo_work_center/report/efficiency ประสิทธิภาพศูนย์งานตามวันที่บันทึกเวลา (ข้อ 3) + GET .../efficiency/logs รายการบันทึกเวลา
// ต้นทุนแรงงาน/เครื่องจักร/โสหุ้ยใช้ต้นทุนที่ลงบัญชีจริงจากบันทึกเวลา (labor_cost/overhead_cost) ไม่นับที่กลับรายการ (ข้อ 1)
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { today, ymd } = require('../../utils/dateUtil');
const { imItemFilters, ints, strs } = require('../../utils/imReportFilter');
const { IM_EFFECTIVE_TX } = require('../im/imEffectiveTxSql');
const { ensureMoHeaderTable } = require('./moHeaderController');
const { ensureMoBomTable, computeBomRolledUpCost } = require('./moBomController');
const { ensureMoGlAccountSetupTable } = require('./moGlAccountSetupController');

const OPEN = ['Released', 'InProgress', 'Completed'];

// บันทึกเวลาที่ลงบัญชีแล้วและยังมีผล ณ วันที่ (กลับรายการด้วยรายการกลับหลังวันที่ = ยังมีผล ณ วันที่นั้น)
const LOG_ACTIVE = (l, d) => `${l}.gl_entry_id IS NOT NULL AND ${l}.log_date <= ${d}::date
    AND (${l}.reversed_at IS NULL OR (${l}.reversal_gl_entry_id IS NOT NULL AND ${l}.reversed_at::date > ${d}::date))`;

// ยอดของใบสั่งผลิตจากเอกสาร ณ วันที่ (h = mo_header, d = พารามิเตอร์วันที่)
const MO_AMOUNTS = (d) => `
    COALESCE((SELECT SUM(ABS(dt.qty) * COALESCE(dt.unit_cost, 0) * t.sign) FROM ${IM_EFFECTIVE_TX} t
               JOIN im_transaction_detail dt ON dt.header_id = t.id
              WHERE t.ref_mo_id = h.id AND dt.ref_mo_component_detail_id IS NOT NULL AND t.eff_date <= ${d}::date), 0) AS issued_value,
    COALESCE((SELECT SUM(ABS(dt.qty) * COALESCE(dt.mo_actual_unit_cost, dt.unit_cost, 0) * t.sign) FROM ${IM_EFFECTIVE_TX} t
               JOIN im_transaction_detail dt ON dt.header_id = t.id
              WHERE t.ref_mo_id = h.id AND dt.ref_mo_output_detail_id IS NOT NULL AND t.eff_date <= ${d}::date), 0) AS received_value,
    COALESCE((SELECT SUM(ABS(dt.qty) * t.sign) FROM ${IM_EFFECTIVE_TX} t
               JOIN im_transaction_detail dt ON dt.header_id = t.id
              WHERE t.ref_mo_id = h.id AND dt.ref_mo_output_detail_id IS NOT NULL AND t.eff_date <= ${d}::date), 0) AS received_base,
    COALESCE((SELECT SUM(ABS(dt.qty) * COALESCE(dt.mo_applied_overhead_unit_cost, 0) * t.sign) FROM ${IM_EFFECTIVE_TX} t
               JOIN im_transaction_detail dt ON dt.header_id = t.id
              WHERE t.ref_mo_id = h.id AND dt.ref_mo_output_detail_id IS NOT NULL AND t.eff_date <= ${d}::date), 0) AS receipt_overhead,
    COALESCE((SELECT SUM(l.labor_cost) FROM mo_operation_time_log l WHERE l.header_id = h.id AND ${LOG_ACTIVE('l', d)}), 0) AS log_labor,
    COALESCE((SELECT SUM(l.overhead_cost) FROM mo_operation_time_log l WHERE l.header_id = h.id AND ${LOG_ACTIVE('l', d)}), 0) AS log_overhead`;

const PRIMARY_OUTPUT = `LEFT JOIN LATERAL (
        SELECT o.output_item_id FROM mo_output_detail o WHERE o.header_id = h.id ORDER BY o.is_primary_output DESC, o.line_no LIMIT 1) po ON TRUE
    LEFT JOIN im_item it ON it.id = COALESCE(po.output_item_id, bh.parent_item_id)`;

const moFilters = (q, params, opts = {}) => {
    const where = [];
    if (q.date_from) { params.push(q.date_from); where.push(`h.doc_date >= $${params.length}::date`); }
    if (q.date_to) { params.push(q.date_to); where.push(`h.doc_date <= $${params.length}::date`); }
    const st = strs(q.statuses || q.status);
    if (st.length && !opts.noStatus) { params.push(st); where.push(`h.status = ANY($${params.length}::text[])`); }
    const wh = ints(q.warehouse_ids || q.warehouse_id);
    if (wh.length) { params.push(wh); where.push(`h.warehouse_id = ANY($${params.length}::int[])`); }
    where.push(...imItemFilters(q, params, 'it'));
    return where;
};

const num = (v) => Number(v) || 0;

// ─── 1. สถานะใบสั่งผลิต ─────────────────────────────────────────────────────────
const fetchStatusReport = async (req, res) => {
    const q = req.query;
    const asOf = q.as_of || today();
    const client = await req.dbPool.connect();
    try {
        await ensureMoHeaderTable(client);
        const params = [asOf];
        const where = [`h.status NOT IN ('Deleted')`, ...moFilters(q, params)];
        if (!strs(q.statuses || q.status).length) where.push(`h.status <> 'Cancelled'`);
        if (q.overdue_only === '1') where.push(`h.due_date < $1::date AND h.status IN ('Draft', 'Submitted', 'Released', 'InProgress')`);
        const r = await client.query(`
            SELECT h.id, h.doc_no, h.doc_date, h.due_date, h.status, h.order_qty, h.wip_balance_lc, h.costing_mode,
                   h.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
                   u.uom_code, u.uom_name_th, u.uom_name_en, it.id AS item_id, it.item_code, it.item_name_th, it.item_name_en,
                   COALESCE((SELECT SUM(c.planned_qty * c.conversion_factor) FROM mo_component_detail c WHERE c.header_id = h.id), 0) AS component_planned,
                   COALESCE((SELECT SUM(c.issued_qty * c.conversion_factor) FROM mo_component_detail c WHERE c.header_id = h.id), 0) AS component_issued,
                   COALESCE((SELECT SUM(o.planned_qty * o.conversion_factor) FROM mo_output_detail o WHERE o.header_id = h.id), 0) AS output_planned,
                   COALESCE((SELECT SUM(o.received_qty * o.conversion_factor) FROM mo_output_detail o WHERE o.header_id = h.id), 0) AS output_received,
                   COALESCE((SELECT SUM(o.received_qty) FROM mo_output_detail o WHERE o.header_id = h.id AND o.is_primary_output), 0) AS primary_received,
                   COALESCE((SELECT SUM(op.planned_labor_hours + op.planned_machine_hours) FROM mo_operation_detail op WHERE op.header_id = h.id), 0) AS hours_planned,
                   COALESCE((SELECT SUM(op.actual_labor_hours + op.actual_machine_hours) FROM mo_operation_detail op WHERE op.header_id = h.id), 0) AS hours_actual,
                   CASE WHEN h.due_date IS NOT NULL AND h.due_date < $1::date AND h.status IN ('Draft', 'Submitted', 'Released', 'InProgress')
                        THEN ($1::date - h.due_date) ELSE 0 END AS overdue_days
              FROM mo_header h
              LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
              LEFT JOIN im_uom u ON u.id = h.uom_id
              LEFT JOIN mo_bom_header bh ON bh.id = h.bom_header_id
              ${PRIMARY_OUTPUT}
             WHERE ${where.join(' AND ')}
             ORDER BY h.doc_date DESC, h.id DESC`, params);
        const pct = (a, b) => (num(b) > 0 ? Math.min(num(a) / num(b) * 100, 999) : null);
        res.json(r.rows.map(x => ({
            ...x,
            issue_pct: pct(x.component_issued, x.component_planned),
            hours_pct: pct(x.hours_actual, x.hours_planned),
            receive_pct: pct(x.output_received, x.output_planned),
        })));
    } catch (e) {
        console.error('MO status report error:', e);
        res.status(httpStatus(e)).json({ message: e.message });
    } finally { client.release(); }
};

// ─── 2. ต้นทุนตามแผนเทียบจริง ────────────────────────────────────────────────────
// แผน = ปรับตามสัดส่วนผลผลิตที่รับได้จริง (รับแล้ว ÷ แผน — ยังไม่รับเลย = ทั้งใบ)
//   วัตถุดิบ = จำนวนตามแผนของใบสั่งผลิต (หน่วยหลัก) × ต้นทุนมาตรฐานของสินค้า
//   ROUTING: แรงงาน = ชั่วโมงแรงงานตามแผน × อัตราค่าแรง · เครื่องจักร+โสหุ้ย = ชั่วโมงเครื่องจักรตามแผน × (อัตราเครื่องจักร + โสหุ้ย)
//   OVERHEAD_PERCENT: โสหุ้ย = วัตถุดิบตามแผน × % โสหุ้ย
// จริง = เบิกวัตถุดิบ (มูลค่าที่ตัดสต็อก) + บันทึกเวลาที่ลงบัญชี + โสหุ้ยที่ปันตอนรับสินค้า (OVERHEAD_PERCENT)
const fetchCostVarianceReport = async (req, res) => {
    const q = req.query;
    const asOf = q.as_of || today();
    const detail = q.view === 'detail';
    const client = await req.dbPool.connect();
    try {
        await ensureMoHeaderTable(client);
        const params = [asOf];
        const where = [`h.status NOT IN ('Deleted', 'Cancelled', 'Draft', 'Submitted')`, ...moFilters(q, params)];
        if (q.costing_method) { params.push(q.costing_method); where.push(`h.costing_method = $${params.length}`); }
        const r = await client.query(`
            SELECT h.id, h.doc_no, h.doc_date, h.status, h.costing_method, h.costing_mode, h.overhead_percent, h.order_qty,
                   h.conversion_factor, u.uom_code, u.uom_name_th, u.uom_name_en, w.warehouse_code,
                   it.id AS item_id, it.item_code, it.item_name_th, it.item_name_en,
                   COALESCE((SELECT SUM(o.planned_qty * o.conversion_factor) FROM mo_output_detail o WHERE o.header_id = h.id), 0) AS output_planned_base,
                   COALESCE((SELECT SUM(c.planned_qty * c.conversion_factor * COALESCE(ci.standard_cost, 0))
                               FROM mo_component_detail c JOIN im_item ci ON ci.id = c.component_item_id WHERE c.header_id = h.id), 0) AS plan_material_full,
                   COALESCE((SELECT SUM(op.planned_labor_hours * wc.labor_rate_per_hour)
                               FROM mo_operation_detail op JOIN mo_work_center wc ON wc.id = op.work_center_id WHERE op.header_id = h.id), 0) AS plan_labor_full,
                   COALESCE((SELECT SUM(op.planned_machine_hours * (wc.machine_rate_per_hour + wc.overhead_rate_per_hour))
                               FROM mo_operation_detail op JOIN mo_work_center wc ON wc.id = op.work_center_id WHERE op.header_id = h.id), 0) AS plan_overhead_full,
                   COALESCE((SELECT SUM(ABS(dt.qty) * (dt.unit_cost - COALESCE(dt.mo_actual_unit_cost, dt.unit_cost)) * t.sign) FROM ${IM_EFFECTIVE_TX} t
                               JOIN im_transaction_detail dt ON dt.header_id = t.id
                              WHERE t.ref_mo_id = h.id AND dt.ref_mo_output_detail_id IS NOT NULL AND t.eff_date <= $1::date), 0) AS variance_posted,
                   ${MO_AMOUNTS('$1')}
              FROM mo_header h
              LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
              LEFT JOIN im_uom u ON u.id = h.uom_id
              LEFT JOIN mo_bom_header bh ON bh.id = h.bom_header_id
              ${PRIMARY_OUTPUT}
             WHERE ${where.join(' AND ')}
             ORDER BY h.doc_date DESC, h.id DESC`, params);

        const rows = r.rows.map(x => {
            const plannedOut = num(x.output_planned_base);
            const received = num(x.received_base);
            const ratio = received > 0 && plannedOut > 0 ? received / plannedOut : 1;
            const routing = x.costing_mode === 'ROUTING';
            const planMat = num(x.plan_material_full) * ratio;
            const planLab = routing ? num(x.plan_labor_full) * ratio : 0;
            const planOh = routing ? num(x.plan_overhead_full) * ratio : planMat * num(x.overhead_percent) / 100;
            const actMat = num(x.issued_value);
            const actLab = num(x.log_labor);
            const actOh = num(x.log_overhead) + num(x.receipt_overhead);
            const planTotal = planMat + planLab + planOh;
            const actTotal = actMat + actLab + actOh;
            const recvOrderUnit = received / (num(x.conversion_factor) || 1);
            return {
                id: x.id, doc_no: x.doc_no, doc_date: ymd(x.doc_date), status: x.status, costing_method: x.costing_method, costing_mode: x.costing_mode,
                warehouse_code: x.warehouse_code, uom_code: x.uom_code, uom_name_th: x.uom_name_th, uom_name_en: x.uom_name_en, order_qty: num(x.order_qty),
                item_id: x.item_id, item_code: x.item_code, item_name_th: x.item_name_th, item_name_en: x.item_name_en,
                received_qty: recvOrderUnit, plan_ratio: ratio,
                plan_material: planMat, plan_labor: planLab, plan_overhead: planOh, plan_total: planTotal,
                actual_material: actMat, actual_labor: actLab, actual_overhead: actOh, actual_total: actTotal,
                variance: actTotal - planTotal, variance_pct: planTotal > 0 ? (actTotal - planTotal) / planTotal * 100 : null,
                actual_unit_cost: recvOrderUnit > 0 ? actTotal / recvOrderUnit : null,
                variance_posted: num(x.variance_posted),
                missing_std_cost: num(x.plan_material_full) === 0,
            };
        });

        // รายละเอียดวัตถุดิบ: จำนวนตามแผนเทียบเบิกจริง แยกผลต่างจำนวน (× ต้นทุนมาตรฐาน) กับผลต่างราคา
        if (detail && rows.length) {
            const ratioOf = new Map(rows.map(x => [x.id, x.plan_ratio]));
            const c = await client.query(`
                SELECT c.header_id, c.id, c.line_no, c.component_item_id, ci.item_code, ci.item_name_th, ci.item_name_en, bu.uom_code AS base_uom_code, bu.uom_name_th AS base_uom_name_th, bu.uom_name_en AS base_uom_name_en,
                       c.planned_qty * c.conversion_factor AS planned_base, COALESCE(ci.standard_cost, 0) AS std_cost,
                       COALESCE((SELECT SUM(ABS(dt.qty) * t.sign) FROM ${IM_EFFECTIVE_TX} t JOIN im_transaction_detail dt ON dt.header_id = t.id
                                  WHERE dt.ref_mo_component_detail_id = c.id AND t.eff_date <= $2::date), 0) AS issued_base,
                       COALESCE((SELECT SUM(ABS(dt.qty) * COALESCE(dt.unit_cost, 0) * t.sign) FROM ${IM_EFFECTIVE_TX} t JOIN im_transaction_detail dt ON dt.header_id = t.id
                                  WHERE dt.ref_mo_component_detail_id = c.id AND t.eff_date <= $2::date), 0) AS issued_value
                  FROM mo_component_detail c
                  JOIN im_item ci ON ci.id = c.component_item_id
                  LEFT JOIN im_uom bu ON bu.id = ci.base_uom_id
                 WHERE c.header_id = ANY($1::int[])
                 ORDER BY c.header_id, c.line_no`, [rows.map(x => x.id), asOf]);
            const byMo = new Map();
            for (const x of c.rows) {
                const ratio = ratioOf.get(x.header_id) || 1;
                const plannedQty = num(x.planned_base) * ratio;
                const issued = num(x.issued_base);
                const std = num(x.std_cost);
                const value = num(x.issued_value);
                const comp = {
                    item_id: x.component_item_id, item_code: x.item_code, item_name_th: x.item_name_th, item_name_en: x.item_name_en,
                    uom_code: x.base_uom_code, uom_name_th: x.base_uom_name_th, uom_name_en: x.base_uom_name_en, planned_qty: plannedQty, issued_qty: issued, std_cost: std,
                    planned_value: plannedQty * std, actual_value: value,
                    actual_unit_cost: issued > 0 ? value / issued : null,
                    qty_variance: (issued - plannedQty) * std,
                    price_variance: value - issued * std,
                };
                if (!byMo.has(x.header_id)) byMo.set(x.header_id, []);
                byMo.get(x.header_id).push(comp);
            }
            for (const x of rows) x.components = byMo.get(x.id) || [];
        }
        res.json(rows);
    } catch (e) {
        console.error('MO cost/variance report error:', e);
        res.status(httpStatus(e)).json({ message: e.message });
    } finally { client.release(); }
};

// ─── 3. งานระหว่างผลิต ณ วันที่ ─────────────────────────────────────────────────
const fetchWipValuationReport = async (req, res) => {
    const q = req.query;
    const asOf = q.as_of || q.date_to || today();
    const client = await req.dbPool.connect();
    try {
        await ensureMoHeaderTable(client);
        await ensureMoGlAccountSetupTable(client);
        const params = [asOf];
        const where = [`h.doc_date <= $1::date`, `h.status NOT IN ('Draft', 'Submitted', 'Deleted', 'Rejected')`,
            `(h.close_date IS NULL OR h.close_date > $1::date)`, ...moFilters({ ...q, date_from: null, date_to: null }, params, { noStatus: true })];
        const r = await client.query(`
            SELECT h.id, h.doc_no, h.doc_date, h.due_date, h.status, h.wip_balance_lc,
                   w.warehouse_code, it.id AS item_id, it.item_code, it.item_name_th, it.item_name_en,
                   (SELECT MAX(t.eff_date) FROM ${IM_EFFECTIVE_TX} t WHERE t.ref_mo_id = h.id AND t.eff_date <= $1::date) AS last_move_date,
                   ${MO_AMOUNTS('$1')}
              FROM mo_header h
              LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
              LEFT JOIN mo_bom_header bh ON bh.id = h.bom_header_id
              ${PRIMARY_OUTPUT}
             WHERE ${where.join(' AND ')}
             ORDER BY h.doc_date, h.id`, params);
        const dayNo = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
        const asNo = dayNo(ymd(asOf));
        const lines = r.rows.map(x => {
            const conv = num(x.log_labor) + num(x.log_overhead) + num(x.receipt_overhead);
            const wip = num(x.issued_value) + conv - num(x.received_value);
            return {
                id: x.id, doc_no: x.doc_no, doc_date: ymd(x.doc_date), status: x.status, warehouse_code: x.warehouse_code,
                item_id: x.item_id, item_code: x.item_code, item_name_th: x.item_name_th, item_name_en: x.item_name_en,
                issued_value: num(x.issued_value), conversion_value: conv, received_value: num(x.received_value),
                wip_as_of: Math.round(wip * 100) / 100, current_wip: num(x.wip_balance_lc),
                age_days: asNo - dayNo(ymd(x.doc_date)),
                last_move_date: x.last_move_date ? ymd(x.last_move_date) : null,
            };
        }).filter(x => Math.abs(x.wip_as_of) > 0.005 || q.include_zero === '1');

        // บัญชี WIP ที่ใบสั่งผลิตใช้ + ของ MOI/MOR ที่ตั้งค่าใน IM — ยอดบัญชี ณ วันเดียวกัน
        const acc = await client.query(`
            SELECT DISTINCT a.id, a.account_code, a.account_name_thai, a.account_name_eng FROM gl_account a
             WHERE a.id IN (SELECT wip_account_id FROM mo_gl_account_setup
                            UNION SELECT s.wip_account_id FROM im_gl_account_setup s
                              JOIN sa_module_document d ON d.doc_code = s.doc_code
                             WHERE d.sys_module = '31' AND d.sys_doc_type IN ('90', '95'))
             ORDER BY a.account_code`);
        const ids = acc.rows.map(a => a.id);
        let glBalance = null;
        let unrelated = [];
        if (ids.length) {
            glBalance = num((await client.query(`
                SELECT COALESCE(SUM(ged.debit_lc - ged.credit_lc), 0) AS b FROM gl_entry_detail ged
                  JOIN gl_entry_header geh ON geh.id = ged.header_id
                 WHERE ged.account_id = ANY($1::int[]) AND geh.status = 'Posted' AND geh.posting_date <= $2::date`, [ids, asOf])).rows[0].b);
            // รายการในบัญชี WIP ที่ไม่ได้มาจากใบสั่งผลิต: ไม่ใช่รายการบัญชีของเอกสาร IM ที่อ้างอิงใบสั่งผลิต และไม่ใช่รายการที่ใบสั่งผลิตลงเอง
            // (บันทึกเวลา/ปิดใบ — ref_doc_no = เลขที่ใบสั่งผลิต)
            unrelated = (await client.query(`
                SELECT geh.id AS gl_entry_id, geh.doc_no, geh.posting_date, COALESCE(ged.description, geh.description) AS description,
                       a.account_code, ged.debit_lc, ged.credit_lc
                  FROM gl_entry_detail ged
                  JOIN gl_entry_header geh ON geh.id = ged.header_id
                  JOIN gl_account a ON a.id = ged.account_id
                 WHERE ged.account_id = ANY($1::int[]) AND geh.status = 'Posted' AND geh.posting_date <= $2::date
                   AND geh.id NOT IN (SELECT x.gid FROM (
                           SELECT t.gl_entry_id AS gid FROM im_transaction t WHERE t.ref_mo_id IS NOT NULL AND t.gl_entry_id IS NOT NULL
                           UNION SELECT t.void_gl_entry_id FROM im_transaction t WHERE t.ref_mo_id IS NOT NULL AND t.void_gl_entry_id IS NOT NULL) x)
                   AND NOT EXISTS (SELECT 1 FROM mo_header m WHERE m.doc_no = geh.ref_doc_no AND m.doc_id = geh.ref_doc_id)
                 ORDER BY geh.posting_date, geh.id
                 LIMIT 500`, [ids, asOf])).rows.map(x => ({ ...x, posting_date: ymd(x.posting_date) }));
        }
        const total = Math.round(lines.reduce((s, x) => s + x.wip_as_of, 0) * 100) / 100;
        res.json({
            as_of: ymd(asOf), lines, total_mo_wip: total,
            accounts: acc.rows, gl_balance: glBalance,
            difference: glBalance != null ? Math.round((glBalance - total) * 100) / 100 : null,
            unrelated,
        });
    } catch (e) {
        console.error('MO WIP valuation report error:', e);
        res.status(httpStatus(e)).json({ message: e.message });
    } finally { client.release(); }
};

// ─── 4. ต้นทุนตามสูตรการผลิต ─────────────────────────────────────────────────────
// cost_basis: standard (ต้นทุนมาตรฐาน) / average (ต้นทุนเฉลี่ยของคงเหลือทุกคลัง) / last_purchase (ราคารับซื้อล่าสุดจาก IM 10-14)
const costMap = async (client, basis) => {
    if (basis === 'average') {
        const r = await client.query(`
            SELECT item_id, SUM(COALESCE(total_value, qty_on_hand * avg_unit_cost)) / NULLIF(SUM(qty_on_hand), 0) AS c
              FROM im_stock_balance WHERE qty_on_hand > 0 GROUP BY item_id`);
        return new Map(r.rows.map(x => [Number(x.item_id), num(x.c)]));
    }
    if (basis === 'last_purchase') {
        const r = await client.query(`
            SELECT DISTINCT ON (dt.item_id) dt.item_id, dt.unit_cost AS c
              FROM im_transaction_detail dt
              JOIN im_transaction t ON t.id = dt.header_id
              JOIN sa_module_document d ON d.id = t.doc_id
             WHERE d.sys_doc_type IN ('10', '11', '12', '13', '14') AND t.status IN ('Posted', 'Received')
               AND dt.qty > 0 AND COALESCE(dt.unit_cost, 0) > 0
             ORDER BY dt.item_id, t.doc_date DESC, t.id DESC`);
        return new Map(r.rows.map(x => [Number(x.item_id), num(x.c)]));
    }
    return null; // มาตรฐาน: computeBomRolledUpCost ใช้ standard_cost เอง
};

const fetchCostRollupReport = async (req, res) => {
    const q = req.query;
    const basis = ['average', 'last_purchase'].includes(q.cost_basis) ? q.cost_basis : 'standard';
    const tol = Number.isFinite(Number(q.tolerance_pct)) && q.tolerance_pct !== undefined ? Number(q.tolerance_pct) : 5;
    const client = await req.dbPool.connect();
    try {
        await ensureMoBomTable(client);
        const params = [];
        const where = [];
        if (q.active_only !== '0') where.push('h.is_active = true');
        if (q.bom_header_id) { params.push(q.bom_header_id); where.push(`h.id = $${params.length}`); }
        where.push(...imItemFilters(q, params, 'it'));
        const ids = await client.query(`
            SELECT h.id, it.standard_cost FROM mo_bom_header h JOIN im_item it ON it.id = h.parent_item_id
             ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
             ORDER BY it.item_code, h.bom_version`, params);
        const costs = await costMap(client, basis);
        const rows = [];
        for (const x of ids.rows) {
            try {
                const c = await computeBomRolledUpCost(client, x.id, new Set(), costs);
                const std = num(x.standard_cost);
                const diffPct = std > 0 ? (c.baseUnitCost - std) / std * 100 : null;
                rows.push({ ...c, parentStandardCost: std, diffPct, outOfTolerance: diffPct == null ? std === 0 : Math.abs(diffPct) > tol });
            } catch (err) {
                rows.push({ bomHeaderId: x.id, error: err.message });
            }
        }
        const out = q.missing_only === '1' ? rows.filter(r => r.error || r.missingCost > 0) : rows;
        res.json({ cost_basis: basis, tolerance_pct: tol, rows: out });
    } catch (e) {
        console.error('BOM cost rollup report error:', e);
        res.status(httpStatus(e)).json({ message: e.message });
    } finally { client.release(); }
};

// ─── 5. ประสิทธิภาพศูนย์งาน ─────────────────────────────────────────────────────
// ขั้นตอนที่มีบันทึกเวลา (ลงบัญชีแล้ว ไม่กลับรายการ) ในช่วงวันที่: ชั่วโมงตามแผนของขั้นตอน เทียบชั่วโมงจริงสะสมถึงวันสิ้นสุด
// + ชั่วโมง/ต้นทุนที่บันทึกในช่วง (ต้นทุนที่ลงบัญชีจริง)
const logRange = (params, q) => {
    const where = [`l.gl_entry_id IS NOT NULL`, `l.reversed_at IS NULL`];
    if (q.date_from) { params.push(q.date_from); where.push(`l.log_date >= $${params.length}::date`); }
    if (q.date_to) { params.push(q.date_to); where.push(`l.log_date <= $${params.length}::date`); }
    const wc = ints(q.work_center_ids);
    if (wc.length) { params.push(wc); where.push(`op.work_center_id = ANY($${params.length}::int[])`); }
    const wh = ints(q.warehouse_ids);
    if (wh.length) { params.push(wh); where.push(`h.warehouse_id = ANY($${params.length}::int[])`); }
    return where;
};

const fetchEfficiencyReport = async (req, res) => {
    const q = req.query;
    const client = await req.dbPool.connect();
    try {
        await ensureMoHeaderTable(client);
        const params = [];
        const where = logRange(params, q);
        const r = await client.query(`
            WITH logs AS (
                SELECT l.*, op.work_center_id FROM mo_operation_time_log l
                  JOIN mo_operation_detail op ON op.id = l.operation_id
                  JOIN mo_header h ON h.id = l.header_id
                 WHERE ${where.join(' AND ')}
            ),
            ops AS (SELECT DISTINCT operation_id FROM logs)
            SELECT wc.id, wc.work_center_code, wc.work_center_name_th, wc.work_center_name_en, wc.is_active,
                   COUNT(DISTINCT op.header_id) AS mo_count, COUNT(op.id) AS operation_count,
                   COALESCE(SUM(op.planned_labor_hours), 0) AS planned_labor_hours,
                   COALESCE(SUM(op.actual_labor_hours), 0) AS actual_labor_hours,
                   COALESCE(SUM(op.planned_machine_hours), 0) AS planned_machine_hours,
                   COALESCE(SUM(op.actual_machine_hours), 0) AS actual_machine_hours,
                   (SELECT COALESCE(SUM(labor_hours), 0) FROM logs WHERE logs.work_center_id = wc.id) AS period_labor_hours,
                   (SELECT COALESCE(SUM(machine_hours), 0) FROM logs WHERE logs.work_center_id = wc.id) AS period_machine_hours,
                   (SELECT COALESCE(SUM(labor_cost), 0) FROM logs WHERE logs.work_center_id = wc.id) AS period_labor_cost,
                   (SELECT COALESCE(SUM(overhead_cost), 0) FROM logs WHERE logs.work_center_id = wc.id) AS period_overhead_cost,
                   (SELECT COUNT(*) FROM logs WHERE logs.work_center_id = wc.id) AS log_count
              FROM mo_work_center wc
              LEFT JOIN mo_operation_detail op ON op.work_center_id = wc.id AND op.id IN (SELECT operation_id FROM ops)
             GROUP BY wc.id
             ORDER BY wc.work_center_code`, params);
        res.json(r.rows.map(x => ({
            ...x,
            labor_utilization_pct: num(x.planned_labor_hours) > 0 ? num(x.actual_labor_hours) / num(x.planned_labor_hours) * 100 : null,
            machine_utilization_pct: num(x.planned_machine_hours) > 0 ? num(x.actual_machine_hours) / num(x.planned_machine_hours) * 100 : null,
            period_cost: num(x.period_labor_cost) + num(x.period_overhead_cost),
        })).filter(x => q.include_idle === '1' || Number(x.log_count) > 0));
    } catch (e) {
        console.error('Work center efficiency report error:', e);
        res.status(httpStatus(e)).json({ message: e.message });
    } finally { client.release(); }
};

// รายการบันทึกเวลาของศูนย์งาน (กดแถวในรายงาน)
const fetchEfficiencyLogs = async (req, res) => {
    const q = req.query;
    const client = await req.dbPool.connect();
    try {
        await ensureMoHeaderTable(client);
        const params = [];
        const where = logRange(params, { ...q, work_center_ids: q.work_center_id });
        const r = await client.query(`
            SELECT l.id, l.log_date, l.labor_hours, l.machine_hours, l.labor_cost, l.overhead_cost, l.gl_doc_no,
                   h.id AS mo_id, h.doc_no AS mo_doc_no, op.operation_name, op.line_no,
                   COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), l.created_by) AS created_by_name
              FROM mo_operation_time_log l
              JOIN mo_operation_detail op ON op.id = l.operation_id
              JOIN mo_header h ON h.id = l.header_id
              LEFT JOIN sa_user u ON u.user_name = l.created_by
             WHERE ${where.join(' AND ')}
             ORDER BY l.log_date, l.id`, params);
        res.json(r.rows.map(x => ({ ...x, log_date: ymd(x.log_date) })));
    } catch (e) {
        console.error('Work center efficiency logs error:', e);
        res.status(httpStatus(e)).json({ message: e.message });
    } finally { client.release(); }
};

module.exports = { fetchStatusReport, fetchCostVarianceReport, fetchWipValuationReport, fetchCostRollupReport, fetchEfficiencyReport, fetchEfficiencyLogs };
