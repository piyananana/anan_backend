// controllers/so/soSalesTargetController.js — เป้าการขายและยอดขายเทียบเป้า (user 2026-12-19 รายงานวิเคราะห์การขาย ระยะ 3)
//
// ตาราง so_sales_target (สร้างอัตโนมัติครั้งแรกที่เรียก): เป้ายอดขายสุทธิ (ไม่รวม VAT สกุลเงินหลัก) รายเดือน
//   หนึ่งแถว = ปี × มิติ × รหัสในมิติ × เดือน · มิติ: company (ทั้งบริษัท dim_id NULL) | salesperson | territory | category | brand | branch | customer_group
//   ตั้งเป้าหลายมิติในปีเดียวกันได้ (แต่ละมิติเป็นชุดแยกกัน ไม่ต้องรวมกันได้เท่ากัน)
// ยอดจริง = v_sales_line.net_lc (ชุดเดียวกับรายงานวิเคราะห์การขาย) · พนักงานขายแบ่งตามสัดส่วน (v_sales_line_sp)
// มิติที่มีลำดับชั้น (เขตการขาย หมวดสินค้า): ยอดของรหัสลูกนับเข้ารหัสบรรพบุรุษที่ใกล้ที่สุดที่มีเป้า (รวมตัวเอง)
//   — ถ้าตั้งเป้าทั้งแม่และลูก ยอดของลูกนับที่ลูก แม่นับเฉพาะส่วนที่เหลือ · ไม่มีบรรพบุรุษที่มีเป้า = แถวของรหัสตัวเอง (ไม่มีเป้า)
//
// GET  /so/sales_target?year&dim — รหัสทั้งหมดของมิติ (ที่ใช้งานอยู่ หรือมีเป้า) + เป้า 12 เดือนของปีนี้และปีก่อน
//        + ยอดขายจริงปีก่อน 12 เดือนของรหัสเอง (prev_actual ไม่รวมรหัสลูก) สำหรับช่วยตั้งเป้า
// PUT  /so/sales_target {year, dim, rows: [{dim_id, months: [12]}]} — แทนที่เป้าทั้งชุดของปี × มิติ (transaction เดียว)
// GET  /so/sales_target_report?year&as_of&dim + ตัวกรองชุดเดียวกับรายงานตารางไขว้ (buildBase)
//        → rows: [{rk, code, name, name_en, level, has_target, target[12], actual[12], prev[12], prev_upto[12]}]
//        prev_upto = ยอดปีก่อนถึงวันเดียวกันของปีก่อน (ใช้เทียบช่วงเดียวกัน) · ไม่รวมเดือนหลัง as_of
'use strict';
const { httpStatus } = require('../../utils/httpStatus');
const { makeEnsureOnce } = require('../../utils/schemaOnce');
const { ensureSalesLineView } = require('../../utils/salesLine');
const { buildBase, DIMS } = require('./soSalesAnalysisController');

// มิติยี่ห้อ (2026-12-20) อ่าน im_item_brand — สร้างพร้อมตารางเป้า
const { ensureImItemBrandTable } = require('../im/imItemBrandController');
const ensureTargetTable = async (db) => { await ensureTargetTable0(db); await ensureImItemBrandTable(db); };
const ensureTargetTable0 = makeEnsureOnce([['so_sales_target', 'amount']], async (db) => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS so_sales_target (
            id SERIAL PRIMARY KEY,
            target_year SMALLINT NOT NULL,
            target_dim VARCHAR(20) NOT NULL,
            dim_id INTEGER,
            month SMALLINT NOT NULL CHECK (month BETWEEN 1 AND 12),
            amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
            created_by VARCHAR(100),
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_by VARCHAR(100),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ux_so_sales_target ON so_sales_target (target_year, target_dim, COALESCE(dim_id, 0), month);
        COMMENT ON TABLE so_sales_target IS 'เป้ายอดขายสุทธิ (ไม่รวม VAT) รายเดือน ตามปี × มิติ × รหัส';`);
});

// ตารางหลักของแต่ละมิติ — parent = มีลำดับชั้น
const MASTERS = {
    company: null,
    salesperson: { table: 'cd_salesperson', code: 'salesperson_code', name: 'salesperson_name_thai', en: 'salesperson_name_eng' },
    territory: { table: 'cd_sales_territory', code: 'territory_code', name: 'territory_name_thai', en: 'territory_name_eng', parent: true },
    category: { table: 'im_item_category', code: 'category_code', name: 'category_name_th', en: 'category_name_en', parent: true },
    brand: { table: 'im_item_brand', code: 'brand_code', name: 'brand_name_th', en: 'brand_name_en' },
    branch: { table: 'cd_branch', code: 'branch_code', name: 'branch_name_thai', en: 'branch_name_eng' },
    customer_group: { table: 'ar_customer_group', code: 'group_code', name: 'group_name_thai', en: 'group_name_eng' },
};
const dimOf = (d) => (Object.prototype.hasOwnProperty.call(MASTERS, d) ? d : null);
const yearOf = (y) => { const n = parseInt(y, 10); return n >= 2000 && n <= 2200 ? n : null; };
const pad = (n) => String(n).padStart(2, '0');
const zeros = () => Array(12).fill(0);
const r2 = (v) => Math.round(v * 100) / 100;

/** รหัสทั้งหมดของมิติ เรียงตามลำดับชั้น (แม่ก่อนลูก) พร้อม level — company = แถวเดียว */
const loadNodes = async (db, dim) => {
    const m = MASTERS[dim];
    if (!m) return [{ id: null, code: '', name: 'ทั้งบริษัท', name_en: 'Whole company', parent_id: null, level: 0, is_active: true }];
    const r = await db.query(`
        SELECT id, ${m.code} AS code, ${m.name} AS name, ${m.en} AS name_en, ${m.parent ? 'parent_id' : 'NULL::int AS parent_id'},
               COALESCE(is_active, true) AS is_active
          FROM ${m.table} ORDER BY ${m.code}, id`);
    const rows = r.rows;
    if (!m.parent) return rows.map(x => ({ ...x, level: 0 }));
    const byParent = new Map();
    const ids = new Set(rows.map(x => x.id));
    for (const x of rows) {
        const p = x.parent_id != null && ids.has(x.parent_id) ? x.parent_id : null;
        if (!byParent.has(p)) byParent.set(p, []);
        byParent.get(p).push(x);
    }
    const out = [], seen = new Set();
    const walk = (p, level) => {
        for (const x of byParent.get(p) || []) {
            if (seen.has(x.id)) continue; // กันวงวน
            seen.add(x.id);
            out.push({ ...x, level });
            walk(x.id, level + 1);
        }
    };
    walk(null, 0);
    for (const x of rows) if (!seen.has(x.id)) out.push({ ...x, level: 0 }); // วงวนที่ไม่มีราก
    return out;
};

const loadTargets = async (db, year, dim) => {
    const r = await db.query(`SELECT dim_id, month, amount FROM so_sales_target WHERE target_year = $1 AND target_dim = $2`, [year, dim]);
    const map = new Map();
    for (const x of r.rows) {
        const k = x.dim_id == null ? 'all' : String(x.dim_id);
        if (!map.has(k)) map.set(k, zeros());
        map.get(k)[x.month - 1] = Number(x.amount);
    }
    return map;
};

/** ยอดขายสุทธิรายเดือนต่อรหัสของมิติ (key = DIMS[dim].key หรือ 'all') ช่วง date_from..date_to + ยอดถึงวันที่ upto */
const actualByKeyMonth = async (db, q, dim, from, to, upto) => {
    await ensureSalesLineView(db);
    const dims = dim === 'company' ? [] : [dim];
    const { from: src, where, params, useSp } = buildBase({ ...q, date_from: from, date_to: to }, dims);
    const key = dim === 'company' ? `'all'` : DIMS[dim].key;
    const f = useSp ? ' * v.share_factor' : '';
    params.push(upto || to);
    const r = await db.query(`
        SELECT ${key} AS k, to_char(v.doc_date, 'YYYY-MM') AS ym,
               COALESCE(SUM(v.net_lc${f}), 0) AS net,
               COALESCE(SUM(v.net_lc${f}) FILTER (WHERE v.doc_date <= $${params.length}::date), 0) AS upto
          FROM ${src}
         WHERE ${where.join('\n           AND ')}
         GROUP BY 1, 2`, params);
    return r.rows;
};

/** แผนที่ รหัส → รหัสแม่ (มิติที่มีลำดับชั้น) */
const parentMap = (nodes) => new Map(nodes.map(n => [String(n.id), n.parent_id == null ? null : String(n.parent_id)]));
/** รหัสบรรพบุรุษที่ใกล้ที่สุด (รวมตัวเอง) ที่อยู่ในชุด targeted — ไม่มี = null */
const nearest = (k, parents, targeted) => {
    const seen = new Set();
    for (let x = k; x != null && !seen.has(x); x = parents.get(x)) {
        if (targeted.has(x)) return x;
        seen.add(x);
    }
    return null;
};

const fetchTargets = async (req, res) => {
    const year = yearOf(req.query.year), dim = dimOf(req.query.dim);
    if (!year || !dim) return res.status(400).json({ message: 'ต้องระบุปีและมิติของเป้า' });
    try {
        await ensureTargetTable(req.dbPool);
        const [nodes, cur, prev, act] = await Promise.all([
            loadNodes(req.dbPool, dim),
            loadTargets(req.dbPool, year, dim),
            loadTargets(req.dbPool, year - 1, dim),
            actualByKeyMonth(req.dbPool, {}, dim, `${year - 1}-01-01`, `${year - 1}-12-31`),
        ]);
        // ยอดปีก่อนของรหัสเอง (ไม่รวมรหัสลูก) — หน้าจอรวมรหัสลูกที่ยังไม่มีเป้าเองตามกติกาบรรพบุรุษที่ใกล้ที่สุด
        const prevAct = new Map();
        for (const a of act) {
            if (a.k == null) continue;
            const k = String(a.k), m = parseInt(a.ym.slice(5, 7), 10) - 1;
            if (!prevAct.has(k)) prevAct.set(k, zeros());
            prevAct.get(k)[m] += Number(a.net);
        }
        const rows = nodes
            .map(n => {
                const k = n.id == null ? 'all' : String(n.id);
                return {
                    dim_id: n.id, code: n.code, name: n.name, name_en: n.name_en, parent_id: n.parent_id, level: n.level, is_active: n.is_active,
                    months: cur.get(k) || null,
                    prev_target: prev.get(k) || null,
                    prev_actual: (prevAct.get(k) || zeros()).map(r2),
                };
            })
            .filter(r => r.is_active || r.months || r.prev_actual.some(v => v !== 0));
        const u = await req.dbPool.query(`SELECT MAX(updated_at) AS at, (ARRAY_AGG(updated_by ORDER BY updated_at DESC))[1] AS by
                                            FROM so_sales_target WHERE target_year = $1 AND target_dim = $2`, [year, dim]);
        res.json({ year, dim, hierarchical: !!MASTERS[dim]?.parent, updated_at: u.rows[0]?.at, updated_by: u.rows[0]?.by, rows });
    } catch (err) {
        console.error('sales_target:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

const saveTargets = async (req, res) => {
    const b = req.body || {};
    const year = yearOf(b.year), dim = dimOf(b.dim);
    if (!year || !dim) return res.status(400).json({ message: 'ต้องระบุปีและมิติของเป้า' });
    if (!Array.isArray(b.rows)) return res.status(400).json({ message: 'ไม่มีรายการเป้า' });
    const vals = [];
    for (const r of b.rows) {
        const id = dim === 'company' ? null : parseInt(r.dim_id, 10);
        if (dim !== 'company' && !(id > 0)) return res.status(400).json({ message: 'รหัสในมิติไม่ถูกต้อง' });
        if (!Array.isArray(r.months) || r.months.length !== 12) return res.status(400).json({ message: 'เป้าต้องมีครบ 12 เดือน' });
        for (let m = 0; m < 12; m++) {
            const v = Number(r.months[m] || 0);
            if (!Number.isFinite(v) || v < 0 || v >= 1e15) return res.status(400).json({ message: 'เป้าต้องเป็นตัวเลขไม่ติดลบ' });
            if (v > 0) vals.push([id, m + 1, r2(v)]);
        }
    }
    const user = req.headers.username || null;
    const client = await req.dbPool.connect();
    try {
        await ensureTargetTable(client);
        await client.query('BEGIN');
        if (MASTERS[dim]) {
            const ids = [...new Set(vals.map(v => v[0]))];
            const ok = await client.query(`SELECT COUNT(*)::int AS n FROM ${MASTERS[dim].table} WHERE id = ANY($1::int[])`, [ids]);
            if (ok.rows[0].n !== ids.length) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'พบรหัสที่ไม่มีในข้อมูลหลัก' }); }
        }
        await client.query(`DELETE FROM so_sales_target WHERE target_year = $1 AND target_dim = $2`, [year, dim]);
        if (vals.length) {
            await client.query(`
                INSERT INTO so_sales_target (target_year, target_dim, dim_id, month, amount, created_by, updated_by)
                SELECT $1, $2, x.dim_id, x.month, x.amount, $6, $6
                  FROM unnest($3::int[], $4::smallint[], $5::numeric[]) AS x(dim_id, month, amount)`,
                [year, dim, vals.map(v => v[0]), vals.map(v => v[1]), vals.map(v => v[2]), user]);
        }
        await client.query('COMMIT');
        res.json({ message: 'บันทึกเป้าการขายแล้ว', count: vals.length });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('sales_target save:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    } finally {
        client.release();
    }
};

const fetchTargetReport = async (req, res) => {
    const q = req.query;
    const year = yearOf(q.year), dim = dimOf(q.dim);
    if (!year || !dim) return res.status(400).json({ message: 'ต้องระบุปีและมิติของเป้า' });
    let asOf = /^\d{4}-\d{2}-\d{2}$/.test(q.as_of || '') ? q.as_of : `${year}-12-31`;
    if (asOf.slice(0, 4) !== String(year)) asOf = asOf.slice(0, 4) > String(year) ? `${year}-12-31` : `${year}-01-01`;
    // ปีก่อนถึงวันเดียวกัน — 29 ก.พ. → 28 ก.พ.
    const prevUpto = asOf.slice(5) === '02-29' ? `${year - 1}-02-28` : `${year - 1}${asOf.slice(4)}`;
    try {
        await ensureTargetTable(req.dbPool);
        const [nodes, targets, act] = await Promise.all([
            loadNodes(req.dbPool, dim),
            loadTargets(req.dbPool, year, dim),
            actualByKeyMonth(req.dbPool, q, dim, `${year - 1}-01-01`, asOf, prevUpto),
        ]);
        const hier = !!MASTERS[dim]?.parent;
        const parents = parentMap(nodes);
        const targeted = new Set([...targets.entries()].filter(([, m]) => m.some(v => v > 0)).map(([k]) => k));
        const info = new Map(nodes.map(n => [n.id == null ? 'all' : String(n.id), n]));
        const rows = new Map();
        const rowOf = (k) => {
            const key = k == null ? null : k;
            const id = key ?? '__null';
            if (!rows.has(id)) {
                const n = key == null ? null : info.get(key);
                rows.set(id, {
                    rk: key, code: n?.code ?? null, name: n?.name ?? null, name_en: n?.name_en ?? null, level: n?.level ?? 0,
                    has_target: key != null && targeted.has(key),
                    target: key != null && targets.has(key) ? targets.get(key) : zeros(),
                    actual: zeros(), prev: zeros(), prev_upto: zeros(),
                });
            }
            return rows.get(id);
        };
        for (const k of targeted) rowOf(k);
        for (const a of act) {
            const raw = a.k == null ? null : String(a.k);
            const k = raw == null ? null : (hier ? (nearest(raw, parents, targeted) ?? raw) : raw);
            const r = rowOf(k);
            const y = parseInt(a.ym.slice(0, 4), 10), m = parseInt(a.ym.slice(5, 7), 10) - 1;
            if (y === year) r.actual[m] += Number(a.net);
            else { r.prev[m] += Number(a.net); r.prev_upto[m] += Number(a.upto); }
        }
        const order = new Map(nodes.map((n, i) => [n.id == null ? 'all' : String(n.id), i]));
        const out = [...rows.values()]
            .map(r => ({ ...r, actual: r.actual.map(r2), prev: r.prev.map(r2), prev_upto: r.prev_upto.map(r2) }))
            .sort((a, b) => (a.rk == null) - (b.rk == null) || (order.get(a.rk) ?? 1e9) - (order.get(b.rk) ?? 1e9) || String(a.code).localeCompare(String(b.code)));
        res.json({ year, dim, as_of: asOf, prev_upto: prevUpto, hierarchical: hier, by_salesperson: dim === 'salesperson' || !!q.salesperson_id, has_targets: targeted.size > 0, rows: out });
    } catch (err) {
        console.error('sales_target_report:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchTargets, saveTargets, fetchTargetReport, ensureTargetTable };
