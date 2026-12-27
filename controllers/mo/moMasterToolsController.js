// controllers/mo/moMasterToolsController.js
// ข้อมูลสรุปสำหรับหน้าจอข้อมูลหลัก MO แบบ B ของ IM (user 2026-11-29, project_mo_master_screens_redesign)
//   GET /mo_work_center/usage          จำนวนสูตร/ขั้นตอน/ใบสั่งผลิตที่ยังไม่ปิด ต่อศูนย์งาน (การ์ดแผงซ้าย)
//   GET /mo_work_center/:id/summary    สูตรที่ใช้ (ต้นทุนแปรรูปต่อรอบตามอัตราปัจจุบัน) + ใบสั่งผลิตที่ยังไม่ปิด + ประสิทธิภาพปีนี้
// ต้นทุนแปรรูปต่อขั้นตอน = แรงงาน×ค่าแรง + เครื่องจักร×(ค่าเครื่องจักร+ค่าโสหุ้ย) + ติดตั้ง×ค่าแรง (เหมือน computeBomRolledUpCost)
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');

const has = async (db, table) =>
    (await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${table}`])).rows[0].ok;

const num = (v, dp = 2) => { const f = 10 ** dp; return Math.round((Number(v) || 0) * f) / f; };

// ใบสั่งผลิตที่ยังไม่ปิด = ไม่ใช่ ปิดแล้ว / ยกเลิก / ลบแล้ว
const OPEN_MO = `h.status NOT IN ('Closed', 'Cancelled', 'Deleted')`;

const fetchWorkCenterUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const out = new Map();
        const row = (id) => { if (!out.has(id)) out.set(id, { id, bom_count: 0, operation_count: 0, open_mo_count: 0 }); return out.get(id); };
        if (await has(db, 'mo_bom_operation_detail')) {
            for (const r of (await db.query(`SELECT work_center_id id, COUNT(DISTINCT bom_header_id) b, COUNT(*) o FROM mo_bom_operation_detail GROUP BY 1`)).rows) {
                Object.assign(row(Number(r.id)), { bom_count: Number(r.b), operation_count: Number(r.o) });
            }
        }
        if (await has(db, 'mo_operation_detail')) {
            for (const r of (await db.query(`SELECT d.work_center_id id, COUNT(DISTINCT h.id) n FROM mo_operation_detail d JOIN mo_header h ON h.id = d.header_id
                  WHERE ${OPEN_MO} GROUP BY 1`)).rows) {
                row(Number(r.id)).open_mo_count = Number(r.n);
            }
        }
        res.json([...out.values()]);
    } catch (err) {
        console.error('Error fetching work center usage:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const fetchWorkCenterSummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const wc = (await db.query(`SELECT * FROM mo_work_center WHERE id = $1`, [id])).rows[0];
        if (!wc) return res.status(404).json({ error: 'Not found' });
        const labor = Number(wc.labor_rate_per_hour) || 0;
        const machine = Number(wc.machine_rate_per_hour) || 0;
        const overhead = Number(wc.overhead_rate_per_hour) || 0;

        // สูตรที่ใช้ศูนย์งานนี้ (ทุกขั้นตอน)
        let boms = [];
        if (await has(db, 'mo_bom_operation_detail')) {
            boms = (await db.query(`
                SELECT op.bom_header_id, op.line_no, op.operation_name, op.standard_labor_hours, op.standard_machine_hours, op.setup_hours,
                       h.bom_version, h.is_active, h.bom_qty, h.costing_mode, i.item_code, i.item_name_th, i.item_name_en, u.uom_code
                  FROM mo_bom_operation_detail op
                  JOIN mo_bom_header h ON h.id = op.bom_header_id
                  LEFT JOIN im_item i ON i.id = h.parent_item_id
                  LEFT JOIN im_uom u ON u.id = h.output_uom_id
                 WHERE op.work_center_id = $1
                 ORDER BY h.is_active DESC, i.item_code, h.bom_version, op.line_no`, [id])).rows.map((r) => {
                const lh = Number(r.standard_labor_hours) || 0;
                const mh = Number(r.standard_machine_hours) || 0;
                const sh = Number(r.setup_hours) || 0;
                return {
                    bom_header_id: r.bom_header_id, bom_version: r.bom_version, is_active: r.is_active, costing_mode: r.costing_mode,
                    item_code: r.item_code, item_name_th: r.item_name_th, item_name_en: r.item_name_en,
                    bom_qty: Number(r.bom_qty) || 0, uom_code: r.uom_code, operation_name: r.operation_name,
                    labor_hours: lh, machine_hours: mh, setup_hours: sh,
                    cost: num(lh * labor + mh * (machine + overhead) + sh * labor),
                };
            });
        }

        // ใบสั่งผลิตที่ยังไม่ปิด + ประสิทธิภาพปีนี้ (ชั่วโมงแรงงานจริง / วางแผน ของใบสั่งผลิตปีนี้ที่ไม่ยกเลิก)
        let openMos = []; let eff = null; let planned = 0; let actual = 0;
        if (await has(db, 'mo_operation_detail')) {
            openMos = (await db.query(`
                SELECT h.id, h.doc_no, h.status, to_char(h.doc_date,'YYYY-MM-DD') AS doc_date, i.item_code, i.item_name_th, i.item_name_en,
                       SUM(d.planned_labor_hours) AS planned_labor, SUM(d.actual_labor_hours) AS actual_labor,
                       SUM(d.planned_machine_hours) AS planned_machine, SUM(d.actual_machine_hours) AS actual_machine
                  FROM mo_operation_detail d JOIN mo_header h ON h.id = d.header_id
                  LEFT JOIN mo_bom_header b ON b.id = h.bom_header_id
                  LEFT JOIN im_item i ON i.id = b.parent_item_id
                 WHERE d.work_center_id = $1 AND ${OPEN_MO}
                 GROUP BY h.id, i.item_code, i.item_name_th, i.item_name_en
                 ORDER BY h.doc_date DESC, h.id DESC LIMIT 20`, [id])).rows.map((r) => ({
                id: r.id, doc_no: r.doc_no, status: r.status, doc_date: r.doc_date,
                item_code: r.item_code, item_name_th: r.item_name_th, item_name_en: r.item_name_en,
                planned_labor: num(r.planned_labor), actual_labor: num(r.actual_labor),
                planned_machine: num(r.planned_machine), actual_machine: num(r.actual_machine),
            }));
            const y = today().slice(0, 4);
            const e = (await db.query(`
                SELECT COALESCE(SUM(d.planned_labor_hours),0) p, COALESCE(SUM(d.actual_labor_hours),0) a
                  FROM mo_operation_detail d JOIN mo_header h ON h.id = d.header_id
                 WHERE d.work_center_id = $1 AND h.status NOT IN ('Cancelled', 'Deleted', 'Draft')
                   AND h.doc_date BETWEEN $2::date AND $3::date`, [id, `${y}-01-01`, `${y}-12-31`])).rows[0];
            planned = Number(e.p); actual = Number(e.a);
            eff = planned > 0 ? num(actual / planned * 100, 1) : null;
        }
        const openPlanned = openMos.reduce((s, m) => s + m.planned_labor, 0);
        const openActual = openMos.reduce((s, m) => s + m.actual_labor, 0);

        res.json({
            rate_total: num(labor + machine + overhead),
            boms,
            bom_count: new Set(boms.map((b) => b.bom_header_id)).size,
            active_bom_count: new Set(boms.filter((b) => b.is_active).map((b) => b.bom_header_id)).size,
            operation_count: boms.length,
            open_mos: openMos,
            open_mo_count: openMos.length,
            open_planned_hours: num(openPlanned), open_actual_hours: num(openActual),
            year_planned_hours: num(planned), year_actual_hours: num(actual), year_efficiency_pct: eff,
        });
    } catch (err) {
        console.error('Error fetching work center summary:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

// ลบศูนย์งานไม่ได้เมื่อสูตรหรือใบสั่งผลิตใช้อยู่ — คืนข้อความบอกเหตุผล (null = ลบได้)
const workCenterDeleteBlock = async (db, id) => {
    const parts = [];
    if (await has(db, 'mo_bom_operation_detail')) {
        const n = Number((await db.query(`SELECT COUNT(DISTINCT bom_header_id) n FROM mo_bom_operation_detail WHERE work_center_id = $1`, [id])).rows[0].n);
        if (n) parts.push(`สูตรการผลิต ${n} สูตร`);
    }
    if (await has(db, 'mo_operation_detail')) {
        const n = Number((await db.query(`SELECT COUNT(DISTINCT header_id) n FROM mo_operation_detail WHERE work_center_id = $1`, [id])).rows[0].n);
        if (n) parts.push(`ใบสั่งผลิต ${n} ใบ`);
    }
    return parts.length ? `ลบไม่ได้ เพราะ${parts.join(' และ')}ใช้ศูนย์งานนี้อยู่ ให้ปิดใช้งานแทน` : null;
};

module.exports = { fetchWorkCenterUsage, fetchWorkCenterSummary, workCenterDeleteBlock, has, num, OPEN_MO };

// ─── สูตรการผลิต ────────────────────────────────────────────────────────────────
//   GET /mo_bom/costs          ต้นทุนต่อหน่วยตามสูตร (ไล่ลึก) + ต้นทุนมาตรฐานของสินค้า + มีสูตรย่อย + ใช้ในสูตรแม่ (การ์ดแผงซ้าย)
//   GET /mo_bom/:id/summary    ต้นทุนไล่ลึก + ต้นทุนแต่ละขั้นตอน + เวอร์ชันอื่น + สูตรแม่ + ใบสั่งผลิตที่ใช้สูตร
// ต้นทุนคิดด้วย computeBomRolledUpCost ตัวเดียวกับรายงานต้นทุนสูตรการผลิต
const bomCost = async (client, id) => {
    const { computeBomRolledUpCost } = require('./moBomController');
    try { return { ok: await computeBomRolledUpCost(client, id) }; } catch (e) { return { error: e.message }; }
};

const fetchBomCosts = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        const boms = (await client.query(`
            SELECT h.id, h.parent_item_id, i.standard_cost FROM mo_bom_header h LEFT JOIN im_item i ON i.id = h.parent_item_id`)).rows;
        const usedIn = new Map((await client.query(`
            SELECT d.component_item_id id, COUNT(DISTINCT d.bom_header_id) n FROM mo_bom_detail d
              JOIN mo_bom_header h ON h.id = d.bom_header_id AND h.is_active GROUP BY 1`)).rows.map((r) => [Number(r.id), Number(r.n)]));
        const out = [];
        for (const b of boms) {
            const c = await bomCost(client, b.id);
            out.push({
                id: b.id,
                unit_cost: c.ok ? num(c.ok.unitCost, 4) : null,
                error: c.error || null,
                standard_cost: b.standard_cost == null ? null : Number(b.standard_cost),
                has_sub: c.ok ? c.ok.breakdown.some((x) => x.is_sub_assembly) : false,
                used_in_count: usedIn.get(Number(b.parent_item_id)) || 0,
            });
        }
        res.json(out);
    } catch (err) {
        console.error('Error fetching bom costs:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

const fetchBomSummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    const client = await req.dbPool.connect();
    try {
        const h = (await client.query(`
            SELECT h.*, i.item_code, i.standard_cost FROM mo_bom_header h LEFT JOIN im_item i ON i.id = h.parent_item_id WHERE h.id = $1`, [id])).rows[0];
        if (!h) return res.status(404).json({ error: 'Not found' });
        const c = await bomCost(client, id);
        const cost = c.ok;

        // ต้นทุนแต่ละขั้นตอน (ตามอัตราศูนย์งานปัจจุบัน)
        const ops = (await client.query(`
            SELECT op.line_no, op.work_center_id, wc.work_center_code, wc.labor_rate_per_hour, wc.machine_rate_per_hour, wc.overhead_rate_per_hour,
                   op.standard_labor_hours, op.standard_machine_hours, op.setup_hours
              FROM mo_bom_operation_detail op JOIN mo_work_center wc ON wc.id = op.work_center_id
             WHERE op.bom_header_id = $1 ORDER BY op.line_no`, [id])).rows.map((o) => {
            const l = Number(o.labor_rate_per_hour) || 0, m = Number(o.machine_rate_per_hour) || 0, oh = Number(o.overhead_rate_per_hour) || 0;
            return {
                line_no: o.line_no, work_center_id: o.work_center_id, work_center_code: o.work_center_code,
                cost: num(Number(o.standard_labor_hours) * l + Number(o.standard_machine_hours) * (m + oh) + Number(o.setup_hours) * l),
                zero_rate: l + m + oh === 0,
            };
        });

        // เวอร์ชันอื่นของสินค้าเดียวกัน
        const others = [];
        for (const v of (await client.query(`
            SELECT h.id, h.bom_version, h.is_active, (SELECT COUNT(*) FROM mo_bom_detail d WHERE d.bom_header_id = h.id) AS component_count
              FROM mo_bom_header h WHERE h.parent_item_id = $1 AND h.id <> $2 ORDER BY h.bom_version`, [h.parent_item_id, id])).rows) {
            const vc = await bomCost(client, v.id);
            others.push({ id: v.id, bom_version: v.bom_version, is_active: v.is_active, component_count: Number(v.component_count),
                unit_cost: vc.ok ? num(vc.ok.unitCost, 4) : null });
        }

        // สูตรแม่ที่ใช้สินค้านี้เป็นส่วนประกอบ
        const parents = (await client.query(`
            SELECT DISTINCT ON (ph.id) ph.id, ph.bom_version, ph.is_active, pi.item_code, pi.item_name_th, pi.item_name_en,
                   d.quantity_per, d.component_bom_header_id
              FROM mo_bom_detail d JOIN mo_bom_header ph ON ph.id = d.bom_header_id
              LEFT JOIN im_item pi ON pi.id = ph.parent_item_id
             WHERE d.component_item_id = $1
             ORDER BY ph.id`, [h.parent_item_id])).rows.map((p) => ({
            id: p.id, bom_version: p.bom_version, is_active: p.is_active, item_code: p.item_code,
            item_name_th: p.item_name_th, item_name_en: p.item_name_en, quantity_per: Number(p.quantity_per),
            pinned_here: Number(p.component_bom_header_id) === id,
        }));

        // ใบสั่งผลิตที่ใช้สูตรนี้
        let moTotal = 0; let moOpen = 0; let mos = [];
        if (await has(client, 'mo_header')) {
            moTotal = Number((await client.query(`SELECT COUNT(*) n FROM mo_header WHERE bom_header_id = $1 AND status <> 'Deleted'`, [id])).rows[0].n);
            moOpen = Number((await client.query(`SELECT COUNT(*) n FROM mo_header h WHERE h.bom_header_id = $1 AND ${OPEN_MO}`, [id])).rows[0].n);
            mos = (await client.query(`
                SELECT h.id, h.doc_no, h.status, h.order_qty, to_char(h.doc_date,'YYYY-MM-DD') AS doc_date
                  FROM mo_header h WHERE h.bom_header_id = $1 AND ${OPEN_MO}
                 ORDER BY h.doc_date DESC, h.id DESC LIMIT 10`, [id])).rows.map((m) => ({ ...m, order_qty: Number(m.order_qty) }));
        }

        res.json({
            cost_error: c.error || null,
            material_cost: cost ? num(cost.materialCost) : null,
            conversion_cost: cost ? num(cost.conversionCost) : null,
            total_cost: cost ? num(cost.totalCost) : null,
            unit_cost: cost ? num(cost.unitCost, 4) : null,
            breakdown: cost ? cost.breakdown.map((b) => ({ unit_cost: num(b.unit_cost, 4), line_total: num(b.line_total), is_sub_assembly: b.is_sub_assembly })) : [],
            operations: ops,
            standard_cost: h.standard_cost == null ? null : Number(h.standard_cost),
            other_versions: others,
            parents,
            mo_total: moTotal,
            mo_open_count: moOpen,
            open_mos: mos,
        });
    } catch (err) {
        console.error('Error fetching bom summary:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    } finally { client.release(); }
};

Object.assign(module.exports, { fetchBomCosts, fetchBomSummary });
