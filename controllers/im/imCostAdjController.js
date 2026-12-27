// controllers/im/imCostAdjController.js — ใบปรับมูลค่าสินค้า (user 2026-12-22, project_inventory_costing_design B1)
//
// ปรับมูลค่าสินค้าคงเหลือโดยไม่เปลี่ยนจำนวน — ประเภทเอกสาร IM sys_doc_type '75' (เลขที่จากประเภทเอกสารนั้น)
// สถานะ: Draft (แก้ได้) → Submitted (คิวผู้อนุมัติของเมนู utils/docApproval.js kind IM_COST_ADJ) → Approved → Posted
//        ไม่มีผู้อนุมัติ + เมนูให้ผ่าน = Approved ทันทีตอนส่ง · Draft → Deleted · Posted → Void
// หนึ่งใบ = หนึ่งคลัง · บรรทัด = สินค้า + วิธี:
//   AMOUNT     ปรับมูลค่ารวม ± (บาท) — บวก: เพิ่มต่อหน่วยเท่ากันทุกแถว (ตามจำนวน) · ลบ: ลดตามสัดส่วนมูลค่า (ไม่ทำให้ต้นทุนติดลบ)
//   UNIT_COST  กำหนดต้นทุนต่อหน่วยใหม่ — ทุกแถวยอดคงเหลือ/ชั้นต้นทุนของสินค้าในคลังนี้เป็นค่านี้ · มูลค่าที่ปรับ = จำนวน × ใหม่ − มูลค่าเดิม
//   ใช้ได้กับ AVG / FIFO / SPECIFIC (ต้นทุนมาตรฐานใช้เอกสารปรับต้นทุนมาตรฐาน B5) · ต้องมีจำนวนคงเหลือ > 0 · มูลค่าหลังปรับไม่ติดลบ
// Post:
//   AVG → im_stock_balance.avg_unit_cost ของทุกตำแหน่ง/ล็อตในคลัง · FIFO/SPECIFIC → im_stock_layer.unit_cost ที่ยังเหลือ แล้วคิดยอดคงเหลือใหม่
//   เก็บค่าเดิม/ใหม่ทุกแถวใน im_cost_adj_log (ใช้ถอยกลับเป็นร่างแบบคืนค่าตรงตัว)
//   สร้างเอกสาร IM '75' (ระบบสร้าง, จำนวน 0 มูลค่า = ยอดปรับ) → รายงานสต็อก/บัญชีคุมสินค้า/กระทบยอดเห็นทันที
//   รายการบัญชี: Dr/Cr บัญชีสต็อก (คลัง → สินค้า → หมวด → ประเภทเอกสาร → บริษัท) กับ Cr/Dr บัญชีปรับมูลค่า
//   (บรรทัดเลือกเองได้ ไม่เลือก = "บัญชีผลต่าง" ของประเภทเอกสารที่หน้าตั้งค่าบัญชี IM) · ใช้ประเภทเอกสาร GL ของหน้าตั้งค่าบัญชี IM
// ถอยกลับเป็นร่าง: งวดยังเปิด และไม่มีการเคลื่อนไหวของสินค้าเหล่านั้นในคลังนี้หลังโพสต์ → คืนต้นทุนเดิมตรงตัว ลบเอกสาร IM และรายการบัญชี
// ยกเลิก (Void): ปรับมูลค่ากลับด้วยยอดเท่าเดิม ณ วันที่ยกเลิก กับยอดคงเหลือปัจจุบัน + รายการบัญชีกลับรายการ (เอกสาร IM เป็น Void)
//   สินค้าที่จ่ายออกหมดแล้วยกเลิกไม่ได้ (มูลค่าไปอยู่ในต้นทุนขายแล้ว) — ให้ทำใบปรับมูลค่าใบใหม่แทน
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const DA = require('../../utils/docApproval');
const { makeEnsureOnce } = require('../../utils/schemaOnce');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { reasonOf, userIdOf, sendErr, blk } = require('../../utils/docAction');
const { imClosedPeriodName, imClosedMessage } = require('../../utils/imClosingLock');
const { assertRequiredDims, assertRequiredBranch } = require('../../utils/glDims');
const { getBaseCurrency } = require('../../utils/baseCurrency');
const { today: todayYmd, ymd } = require('../../utils/dateUtil');
const { fetchSetupByDocCode } = require('./imGlAccountSetupController');

const KIND = 'IM_COST_ADJ';
const SYS_DOC_TYPE = '75';
const METHODS = ['AMOUNT', 'UNIT_COST'];
const POSTED_IM = ['Posted', 'Received', 'Delivered'];
const im = () => require('./imTransactionController');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const err = (status, message) => Object.assign(new Error(message), { status });

const ensureCostAdjSchema = makeEnsureOnce([['im_cost_adj_log', 'phase'], ['im_cost_adj', 'kept_gl_doc_no']], async (db) => {
    await im().ensureImTransactionTable(db);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_cost_adj (
            id               SERIAL PRIMARY KEY,
            doc_id           INTEGER NOT NULL REFERENCES sa_module_document(id),
            doc_code         VARCHAR(20),
            doc_no           VARCHAR(30) NOT NULL,
            doc_date         DATE NOT NULL,
            warehouse_id     INTEGER NOT NULL REFERENCES im_warehouse(id),
            branch_id        INTEGER,
            description      TEXT,
            status           VARCHAR(20) NOT NULL DEFAULT 'Draft',
            approval_mode    VARCHAR(10) DEFAULT 'ALL',
            submitted_at     TIMESTAMPTZ, submitted_by VARCHAR(100),
            approved_at      TIMESTAMPTZ, approved_by VARCHAR(100),
            posted_at        TIMESTAMPTZ, posted_by VARCHAR(100),
            im_transaction_id INTEGER,
            kept_gl_doc_no   VARCHAR(50),
            void_reason      TEXT, voided_by VARCHAR(100), voided_at TIMESTAMPTZ, void_date DATE,
            created_by       VARCHAR(100), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_by       VARCHAR(100), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_im_cost_adj_doc_no ON im_cost_adj (doc_id, doc_no)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_cost_adj_line (
            id             SERIAL PRIMARY KEY,
            header_id      INTEGER NOT NULL REFERENCES im_cost_adj(id) ON DELETE CASCADE,
            line_no        INTEGER NOT NULL,
            item_id        INTEGER NOT NULL REFERENCES im_item(id),
            method         VARCHAR(10) NOT NULL DEFAULT 'AMOUNT',
            amount         NUMERIC(18,2),
            new_unit_cost  NUMERIC(18,4),
            account_id     INTEGER REFERENCES gl_account(id),
            description    TEXT,
            qty            NUMERIC(20,6),
            value_before   NUMERIC(18,2),
            value_delta    NUMERIC(18,2),
            avg_before     NUMERIC(18,4),
            avg_after      NUMERIC(18,4))`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_im_cost_adj_line_header ON im_cost_adj_line(header_id)`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS im_cost_adj_log (
            id         SERIAL PRIMARY KEY,
            header_id  INTEGER NOT NULL REFERENCES im_cost_adj(id) ON DELETE CASCADE,
            line_id    INTEGER,
            target     VARCHAR(10) NOT NULL,
            target_id  INTEGER NOT NULL,
            qty        NUMERIC(20,6),
            old_cost   NUMERIC(18,6),
            new_cost   NUMERIC(18,6),
            phase      VARCHAR(10) NOT NULL DEFAULT 'POST',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
});

// ── ต้นทุนปัจจุบันของสินค้า × คลัง ─────────────────────────────────────────
// rows: แถวที่ถือต้นทุน (ยอดคงเหลือ AVG หรือชั้นต้นทุน FIFO/SPECIFIC) ที่มีจำนวน > 0
// sourceDocId: เฉพาะชั้นต้นทุน FIFO/SPECIFIC ที่เกิดจากเอกสาร IM ใบนั้น (ใบปันต้นทุนแฝง — ปันเข้าชั้นของใบรับที่เลือก)
const costState = async (db, itemId, warehouseId, { lock = false, sourceDocId = null } = {}) => {
    const item = (await db.query(`SELECT id, item_code, item_name_th, item_name_en, costing_method, item_type, is_active FROM im_item WHERE id = $1`, [itemId])).rows[0];
    if (!item) throw err(400, `ไม่พบสินค้า id=${itemId}`);
    const layered = ['FIFO', 'SPECIFIC'].includes(item.costing_method);
    const rows = layered
        ? (await db.query(`SELECT id, location_id, lot_no, remaining_qty AS qty, unit_cost AS cost FROM im_stock_layer
                            WHERE item_id = $1 AND warehouse_id = $2 AND remaining_qty > 0 AND voided_date IS NULL${sourceDocId ? ' AND source_doc_id = $3 AND source_doc_type <> \'OPBAL\'' : ''}
                            ORDER BY id${lock ? ' FOR UPDATE' : ''}`, sourceDocId ? [itemId, warehouseId, sourceDocId] : [itemId, warehouseId])).rows
        : (await db.query(`SELECT id, location_id, lot_no, qty_on_hand AS qty, avg_unit_cost AS cost FROM im_stock_balance
                            WHERE item_id = $1 AND warehouse_id = $2 AND qty_on_hand > 0 ORDER BY id${lock ? ' FOR UPDATE' : ''}`, [itemId, warehouseId])).rows;
    for (const r of rows) { r.qty = Number(r.qty); r.cost = Number(r.cost); }
    const qty = rows.reduce((s, r) => s + r.qty, 0);
    const value = r2(rows.reduce((s, r) => s + r.qty * r.cost, 0));
    return { item, layered, target: layered ? 'LAYER' : 'BALANCE', rows, qty, value, avg: qty > 0 ? r4(value / qty) : 0 };
};

// ยอดปรับ + ต้นทุนใหม่ต่อแถว (ยังไม่เขียน)
const planLine = (state, line) => {
    const { item, rows, qty, value } = state;
    if (item.item_type && item.item_type !== 'STOCK') throw err(400, `${item.item_code}: ไม่ใช่สินค้าที่นับสต็อก`);
    if (item.costing_method === 'STANDARD') throw err(400, `${item.item_code}: สินค้าต้นทุนมาตรฐาน ใช้เอกสารปรับต้นทุนมาตรฐานแทน`);
    if (qty <= 0.0000005) throw err(400, `${item.item_code}: ไม่มีจำนวนคงเหลือในคลังนี้ ปรับมูลค่าไม่ได้`);
    let delta, costs;
    if (line.method === 'UNIT_COST') {
        const c = Number(line.new_unit_cost);
        if (!Number.isFinite(c) || c < 0) throw err(400, `${item.item_code}: ต้นทุนต่อหน่วยใหม่ไม่ถูกต้อง`);
        costs = rows.map(() => r4(c));
        delta = r2(qty * c - value);
    } else {
        delta = r2(line.amount);
        if (!Number.isFinite(delta)) throw err(400, `${item.item_code}: ยอดปรับไม่ถูกต้อง`);
        if (value + delta < -0.005) throw err(400, `${item.item_code}: ลดมูลค่าได้ไม่เกินมูลค่าคงเหลือ ${value.toFixed(2)}`);
        // บวก = เพิ่มต่อหน่วยเท่ากันทุกแถว · ลบ = ลดตามสัดส่วนมูลค่า (ต้นทุนไม่ติดลบ)
        costs = delta >= 0 || value <= 0
            ? rows.map((r) => r4(r.cost + delta / qty))
            : rows.map((r) => r4(r.cost * (1 + delta / value)));
    }
    if (Math.abs(delta) < 0.005) throw err(400, `${item.item_code}: ไม่มีผลต่างมูลค่า`);
    if (costs.some((c) => c < 0)) throw err(400, `${item.item_code}: ต้นทุนหลังปรับติดลบ`);
    return { delta, costs, avgAfter: r4((value + delta) / qty) };
};

// เขียนต้นทุนใหม่ + log · คืน ตำแหน่ง/ล็อตที่ต้องคิดยอดคงเหลือใหม่ (FIFO/SPECIFIC)
// logTable: ตาราง log ของเอกสาร (โครงเดียวกับ im_cost_adj_log) — ใบปันต้นทุนแฝงใช้ im_landed_cost_log
const applyCosts = async (client, { headerId, lineId, phase, state, costs, warehouseId, userName, logTable = 'im_cost_adj_log' }) => {
    const touched = new Map();
    for (let i = 0; i < state.rows.length; i++) {
        const r = state.rows[i];
        if (Math.abs(costs[i] - r.cost) < 0.000001) continue;
        if (state.layered) {
            await client.query(`UPDATE im_stock_layer SET unit_cost = $1 WHERE id = $2`, [costs[i], r.id]);
            touched.set(`${r.location_id ?? ''}|${r.lot_no ?? ''}`, { locationId: r.location_id, lotNo: r.lot_no });
        } else {
            await client.query(`UPDATE im_stock_balance SET avg_unit_cost = $1, updated_at = NOW(), updated_by = $3 WHERE id = $2`, [costs[i], r.id, userName]);
        }
        await client.query(`INSERT INTO ${logTable} (header_id, line_id, target, target_id, qty, old_cost, new_cost, phase) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [headerId, lineId, state.target, r.id, r.qty, r.cost, costs[i], phase]);
    }
    for (const t of touched.values()) {
        await im().recomputeBalanceFromLayers(client, { itemId: state.item.id, warehouseId, locationId: t.locationId, lotNo: t.lotNo, updatedBy: userName });
    }
};

const openPeriodFor = async (db, date) => {
    const p = (await db.query(`SELECT id FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' AND im_status = 'OPEN' LIMIT 1`, [date])).rows[0];
    if (!p) throw err(400, `ไม่พบงวดบัญชี (GL/IM) ที่เปิดอยู่ สำหรับวันที่ ${date}`);
    const closed = await imClosedPeriodName(db, date);
    if (closed) throw err(400, imClosedMessage(closed));
    return p.id;
};

const accountName = async (db, ids) => {
    const list = [...new Set(ids.filter(Boolean).map(Number))];
    if (!list.length) return new Map();
    const r = await db.query(`SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [list]);
    return new Map(r.rows.map((x) => [x.id, x]));
};

// รายการบัญชีของใบ (ยอดปรับต่อบรรทัด) — ใช้ทั้งตัวอย่างและตอนโพสต์
const buildJournal = async (db, header, plans) => {
    const setup = await fetchSetupByDocCode(db, header.doc_code);
    if (!setup) throw err(400, `ยังไม่ได้ตั้งค่าบัญชีของประเภทเอกสาร ${header.doc_code} (หน้าตั้งค่าบัญชี IM)`);
    const byAcc = new Map();
    const add = (acc, amt, desc) => {
        const k = `${acc}|${desc}`;
        byAcc.set(k, { account_id: acc, description: desc, amount: r2((byAcc.get(k)?.amount || 0) + amt) });
    };
    for (const p of plans) {
        const inv = await im().resolveInventoryAccount(db, p.item.id, header.warehouse_id, setup.inventory_account_id);
        const counter = Number(p.line.account_id) || Number(setup.variance_account_id) || null;
        if (!counter) throw err(400, `${p.item.item_code}: ยังไม่ได้เลือกบัญชีปรับมูลค่า (บรรทัด หรือ "บัญชีผลต่าง" ของประเภทเอกสาร ${header.doc_code} ที่หน้าตั้งค่าบัญชี IM)`);
        add(inv, p.delta, `ปรับมูลค่าสินค้า ${header.doc_no}`);
        add(counter, -p.delta, `ปรับมูลค่าสินค้า ${header.doc_no}`);
    }
    const lines = [...byAcc.values()].filter((l) => Math.abs(l.amount) >= 0.005)
        .map((l) => ({ account_id: l.account_id, description: l.description, debit_lc: l.amount > 0 ? l.amount : 0, credit_lc: l.amount < 0 ? -l.amount : 0 }))
        .sort((a, b) => b.debit_lc - a.debit_lc);
    return { setup, lines };
};

const journalJson = async (db, lines) => {
    const nm = await accountName(db, lines.map((l) => l.account_id));
    return lines.map((l) => {
        const a = nm.get(Number(l.account_id)) || {};
        return { account_code: a.account_code || '', account_name_th: a.account_name_thai || '', account_name_en: a.account_name_eng || '',
            description: l.description || '', debit: r2(l.debit_lc), credit: r2(l.credit_lc) };
    });
};

// ── อ่าน ────────────────────────────────────────────────────────────────────
const HEADER_SQL = `
    SELECT h.*, to_char(h.doc_date, 'YYYY-MM-DD') AS doc_date_txt, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en,
           md.doc_name_thai, md.doc_name_eng, t.doc_no AS im_doc_no, g.doc_no AS gl_doc_no, t.gl_entry_id, t.void_gl_entry_id, vg.doc_no AS void_gl_doc_no,
           (SELECT COUNT(*) FROM im_cost_adj_line l WHERE l.header_id = h.id)::int AS line_count,
           (SELECT COALESCE(SUM(COALESCE(l.value_delta, l.amount, 0)), 0) FROM im_cost_adj_line l WHERE l.header_id = h.id) AS total_delta
      FROM im_cost_adj h
      LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
      LEFT JOIN sa_module_document md ON md.id = h.doc_id
      LEFT JOIN im_transaction t ON t.id = h.im_transaction_id
      LEFT JOIN gl_entry_header g ON g.id = t.gl_entry_id
      LEFT JOIN gl_entry_header vg ON vg.id = t.void_gl_entry_id`;

const loadLines = async (db, id) => (await db.query(`
    SELECT l.*, i.item_code, i.item_name_th, i.item_name_en, i.costing_method, u.uom_code, u.uom_name_th, u.uom_name_en, a.account_code, a.account_name_thai, a.account_name_eng
      FROM im_cost_adj_line l JOIN im_item i ON i.id = l.item_id
      LEFT JOIN im_uom u ON u.id = i.base_uom_id
      LEFT JOIN gl_account a ON a.id = l.account_id
     WHERE l.header_id = $1 ORDER BY l.line_no`, [id])).rows;

const fetchDocs = async (req, res) => {
    try {
        await ensureCostAdjSchema(req.dbPool);
        // หน้ารายการมาตรฐาน (OrderDocListWidget): ช่วงวันที่ + include_deleted=1 (หน้าจอกรองสถานะเอง)
        const q = req.query;
        const p = [], w = [];
        if (q.date_from) { p.push(`${q.date_from}`.slice(0, 10)); w.push(`h.doc_date >= $${p.length}::date`); }
        if (q.date_to) { p.push(`${q.date_to}`.slice(0, 10)); w.push(`h.doc_date <= $${p.length}::date`); }
        if (q.include_deleted !== '1') w.push(`h.status <> 'Deleted'`);
        const r = await req.dbPool.query(`${HEADER_SQL} ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY h.doc_date DESC, h.id DESC LIMIT 5000`, p);
        res.json(r.rows);
    } catch (e) { console.error('cost_adj docs:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ต่อบรรทัด: ต้นทุนปัจจุบัน (ร่าง/รออนุมัติ) หรือค่าที่โพสต์แล้ว
const fullDoc = async (db, id) => {
    const h = (await db.query(`${HEADER_SQL} WHERE h.id = $1`, [id])).rows[0];
    if (!h) return null;
    const lines = await loadLines(db, id);
    if (!['Posted', 'Void'].includes(h.status)) {
        for (const l of lines) {
            const s = await costState(db, l.item_id, h.warehouse_id);
            l.cur_qty = s.qty; l.cur_value = s.value; l.cur_avg = s.avg;
            try { const p = planLine(s, l); l.calc_delta = p.delta; l.calc_avg_after = p.avgAfter; } catch (e) { l.calc_error = e.message; }
        }
    }
    return { ...h, lines, approvals: await DA.loadApprovals(db, KIND, Number(id)), ...(await computeBlocks(db, h)),
        reverse_history: await getReverseHistory(db, 'im_cost_adj', id) };
};

const fetchDoc = async (req, res) => {
    try {
        await ensureCostAdjSchema(req.dbPool);
        await DA.ensureDocApprovalSchema(req.dbPool);
        const d = await fullDoc(req.dbPool, req.params.id);
        if (!d) return res.status(404).json({ message: 'ไม่พบใบปรับมูลค่าสินค้า' });
        res.json(d);
    } catch (e) { console.error('cost_adj doc:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// GET /im_cost_adj/item_costs?warehouse_id&item_ids — ต้นทุนปัจจุบันสำหรับหน้าจอร่าง
const fetchItemCosts = async (req, res) => {
    const wh = Number(req.query.warehouse_id);
    const ids = `${req.query.item_ids || ''}`.split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 500);
    if (!wh) return res.status(400).json({ message: 'ต้องระบุคลัง' });
    try {
        const out = [];
        for (const id of ids) {
            const s = await costState(req.dbPool, id, wh);
            out.push({ item_id: id, item_code: s.item.item_code, costing_method: s.item.costing_method, qty: s.qty, value: s.value, avg: s.avg, rows: s.rows.length });
        }
        res.json(out);
    } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── บันทึกร่าง ──────────────────────────────────────────────────────────────
const cleanLines = (lines) => {
    if (!Array.isArray(lines) || lines.length === 0) throw err(400, 'กรุณาเพิ่มรายการสินค้าอย่างน้อย 1 รายการ');
    const seen = new Set();
    return lines.map((l, i) => {
        const itemId = parseInt(l.item_id, 10);
        if (!itemId) throw err(400, `บรรทัด ${i + 1}: กรุณาเลือกสินค้า`);
        if (seen.has(itemId)) throw err(400, `บรรทัด ${i + 1}: สินค้าซ้ำในใบเดียวกัน`);
        seen.add(itemId);
        const method = METHODS.includes(l.method) ? l.method : 'AMOUNT';
        const amount = method === 'AMOUNT' ? Number(l.amount) : null;
        const cost = method === 'UNIT_COST' ? Number(l.new_unit_cost) : null;
        if (method === 'AMOUNT' && (!Number.isFinite(amount) || Math.abs(amount) < 0.005)) throw err(400, `บรรทัด ${i + 1}: กรุณาระบุยอดปรับ (บวก = เพิ่มมูลค่า ลบ = ลดมูลค่า)`);
        if (method === 'UNIT_COST' && (!Number.isFinite(cost) || cost < 0)) throw err(400, `บรรทัด ${i + 1}: กรุณาระบุต้นทุนต่อหน่วยใหม่`);
        return { item_id: itemId, method, amount: amount == null ? null : r2(amount), new_unit_cost: cost == null ? null : r4(cost),
            account_id: parseInt(l.account_id, 10) || null, description: `${l.description ?? ''}`.trim() || null };
    });
};

const writeLines = async (client, id, lines) => {
    await client.query(`DELETE FROM im_cost_adj_line WHERE header_id = $1`, [id]);
    let n = 1;
    for (const l of lines) {
        await client.query(`INSERT INTO im_cost_adj_line (header_id, line_no, item_id, method, amount, new_unit_cost, account_id, description) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [id, n++, l.item_id, l.method, l.amount, l.new_unit_cost, l.account_id, l.description]);
    }
};

const txn = async (req, res, work, status = 200) => {
    const client = await req.dbPool.connect();
    try {
        await ensureCostAdjSchema(client);
        await DA.ensureDocApprovalSchema(client);
        await client.query('BEGIN');
        const id = await work(client);
        await client.query('COMMIT');
        if (id === 'deleted') return res.json({ message: 'Deleted' });
        res.status(status).json(await fullDoc(req.dbPool, id));
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error('cost_adj:', e);
        res.status(httpStatus(e)).json({ message: e.message });
    } finally { client.release(); }
};

const createDoc = (req, res) => txn(req, res, async (client) => {
    const b = req.body || {};
    const user = req.headers.username || null;
    const doc = (await client.query(`SELECT id, doc_code, sys_doc_type FROM sa_module_document WHERE id = $1 AND is_active = true`, [b.doc_id])).rows[0];
    if (!doc || doc.sys_doc_type !== SYS_DOC_TYPE) throw err(400, 'กรุณาเลือกประเภทเอกสารปรับมูลค่าสินค้า');
    if (!b.warehouse_id) throw err(400, 'กรุณาเลือกคลัง');
    if (!b.doc_date) throw err(400, 'กรุณาระบุวันที่');
    const lines = cleanLines(b.lines);
    const wh = (await client.query(`SELECT branch_id FROM im_warehouse WHERE id = $1`, [b.warehouse_id])).rows[0];
    if (!wh) throw err(400, 'ไม่พบคลัง');
    let docNo = b.doc_no && b.doc_no !== 'AUTO' ? `${b.doc_no}`.trim() : null;
    if (!docNo) docNo = await im().generateDocNo(client, doc.id, `${b.doc_date}`.slice(0, 10), b.branch_id || wh.branch_id || null);
    if (!docNo) throw err(400, 'ออกเลขที่อัตโนมัติไม่ได้ ตรวจการตั้งเลขที่ของประเภทเอกสาร');
    const id = (await client.query(`
        INSERT INTO im_cost_adj (doc_id, doc_code, doc_no, doc_date, warehouse_id, branch_id, description, created_by, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id`,
        [doc.id, doc.doc_code, docNo, `${b.doc_date}`.slice(0, 10), b.warehouse_id, b.branch_id || wh.branch_id || null, `${b.description ?? ''}`.trim() || null, user])).rows[0].id;
    await writeLines(client, id, lines);
    return id;
}, 201);

const updateDoc = (req, res) => txn(req, res, async (client) => {
    const b = req.body || {};
    const h = (await client.query(`SELECT * FROM im_cost_adj WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!h) throw err(404, 'ไม่พบใบปรับมูลค่าสินค้า');
    if (h.status !== 'Draft') throw err(400, 'แก้ไขได้เฉพาะใบที่เป็นร่าง');
    if (!b.warehouse_id || !b.doc_date) throw err(400, 'กรุณาระบุคลังและวันที่');
    const lines = cleanLines(b.lines);
    await client.query(`UPDATE im_cost_adj SET doc_date = $1, warehouse_id = $2, branch_id = COALESCE($3, branch_id), description = $4, updated_by = $5, updated_at = NOW() WHERE id = $6`,
        [`${b.doc_date}`.slice(0, 10), b.warehouse_id, b.branch_id || null, `${b.description ?? ''}`.trim() || null, req.headers.username || null, h.id]);
    await writeLines(client, h.id, lines);
    return h.id;
});

// ── อนุมัติ ─────────────────────────────────────────────────────────────────
const lockHeader = async (client, id) => {
    const h = (await client.query(`SELECT * FROM im_cost_adj WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!h) throw err(404, 'ไม่พบใบปรับมูลค่าสินค้า');
    h.doc_date = ymd(h.doc_date);
    return h;
};

// ตรวจว่าโพสต์ได้ทุกบรรทัด (ไม่เขียน) — ใช้ตอนส่ง/อนุมัติ เพื่อไม่ให้ผ่านอนุมัติแล้วโพสต์ไม่ได้
const planAll = async (db, h, { lock = false } = {}) => {
    const lines = await loadLines(db, h.id);
    if (!lines.length) throw err(400, 'ไม่มีรายการ');
    const plans = [];
    for (const l of lines) {
        const state = await costState(db, l.item_id, h.warehouse_id, { lock });
        plans.push({ line: l, item: state.item, state, ...planLine(state, l) });
    }
    return plans;
};

const submitDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Draft') throw err(400, 'ส่งขออนุมัติได้เฉพาะใบที่เป็นร่าง');
    await planAll(client, h);
    const user = req.headers.username || null;
    const q = await DA.buildQueue(client, { kind: KIND, recordId: h.id, menuId: req.body?.menu_id, docCode: h.doc_code });
    const st = q.count === 0 ? 'Approved' : 'Submitted';
    await client.query(`UPDATE im_cost_adj SET status = $1::varchar, approval_mode = $2, submitted_at = NOW(), submitted_by = $3::varchar,
                               approved_at = CASE WHEN $1::varchar = 'Approved' THEN NOW() END, approved_by = CASE WHEN $1::varchar = 'Approved' THEN $3::varchar END,
                               updated_by = $3, updated_at = NOW() WHERE id = $4`, [st, q.mode, user, h.id]);
    return h.id;
});

const approveDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Submitted') throw err(400, 'อนุมัติได้เฉพาะใบที่รออนุมัติ');
    const done = await DA.approveStep(client, { kind: KIND, recordId: h.id, userId: Number(req.headers.userid) || null, mode: h.approval_mode, remarks: req.body?.remarks });
    if (done) await client.query(`UPDATE im_cost_adj SET status = 'Approved', approved_at = NOW(), approved_by = $1, updated_by = $1, updated_at = NOW() WHERE id = $2`, [req.headers.username || null, h.id]);
    return h.id;
});

const rejectDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Submitted') throw err(400, 'ไม่อนุมัติได้เฉพาะใบที่รออนุมัติ');
    await DA.rejectStep(client, { kind: KIND, recordId: h.id, userId: Number(req.headers.userid) || null, remarks: req.body?.remarks });
    await client.query(`UPDATE im_cost_adj SET status = 'Draft', updated_by = $1, updated_at = NOW() WHERE id = $2`, [req.headers.username || null, h.id]);
    return h.id;
});

const fetchMyPending = async (req, res) => {
    const userId = Number(req.headers.userid);
    if (!userId) return res.status(401).json({ message: 'ต้องระบุ UserId' });
    try {
        await ensureCostAdjSchema(req.dbPool);
        await DA.ensureDocApprovalSchema(req.dbPool);
        const r = await req.dbPool.query(`
            SELECT h.id, h.doc_no, h.doc_date, w.warehouse_name_th, h.description, h.submitted_by,
                   (SELECT COALESCE(SUM(l.amount), 0) FROM im_cost_adj_line l WHERE l.header_id = h.id) AS total_amount
              FROM im_cost_adj h LEFT JOIN im_warehouse w ON w.id = h.warehouse_id
             WHERE h.status = 'Submitted' AND ${DA.myTurnSql('h', '$1', '$2')}
             ORDER BY h.submitted_at DESC NULLS LAST, h.id DESC`, [KIND, userId]);
        res.json(r.rows);
    } catch (e) { console.error('cost_adj my_pending:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ── ตัวอย่างรายการบัญชี / โพสต์ ─────────────────────────────────────────────
const previewJournal = async (req, res) => {
    try {
        await ensureCostAdjSchema(req.dbPool);
        const h = (await req.dbPool.query(`SELECT * FROM im_cost_adj WHERE id = $1`, [req.params.id])).rows[0];
        if (!h) return res.status(404).json({ message: 'ไม่พบใบปรับมูลค่าสินค้า' });
        h.doc_date = ymd(h.doc_date);
        const t = h.im_transaction_id ? (await req.dbPool.query(`SELECT gl_entry_id, void_gl_entry_id FROM im_transaction WHERE id = $1`, [h.im_transaction_id])).rows[0] : null;
        const glLines = async (gid) => gid ? (await req.dbPool.query(`SELECT account_id, description, debit_lc, credit_lc FROM gl_entry_detail WHERE header_id = $1 ORDER BY line_no`, [gid])).rows : [];
        if (t?.gl_entry_id) {
            return res.json({ posted: true, journal: await journalJson(req.dbPool, await glLines(t.gl_entry_id)),
                void_journal: t.void_gl_entry_id ? await journalJson(req.dbPool, await glLines(t.void_gl_entry_id)) : null });
        }
        const plans = await planAll(req.dbPool, h);
        const { lines } = await buildJournal(req.dbPool, h, plans);
        res.json({ posted: false, journal: await journalJson(req.dbPool, lines) });
    } catch (e) { res.status(httpStatus(e)).json({ message: e.message }); }
};

const insertGl = async (client, { setup, h, lines, docDate, periodId, imId, description, keptNo }) => {
    try {
        await assertRequiredDims(client, lines, [null, null, null, null, null]);
        await assertRequiredBranch(client, lines, h.branch_id);
    } catch (e) { throw err(400, e.message); }
    if (!setup.gl_doc_id) throw err(400, `ยังไม่ได้ตั้งค่าประเภทเอกสาร GL ของ ${h.doc_code} (หน้าตั้งค่าบัญชี IM)`);
    const glNo = keptNo || await im().generateDocNo(client, setup.gl_doc_id, docDate, h.branch_id) || `GL-${h.doc_no}`;
    const dr = r2(lines.reduce((s, l) => s + l.debit_lc, 0)), cr = r2(lines.reduce((s, l) => s + l.credit_lc, 0));
    const gid = (await client.query(`
        INSERT INTO gl_entry_header (doc_id, doc_no, doc_date, posting_date, period_id, description, currency_id, exchange_rate, status,
                                     total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc, ref_doc_id, ref_doc_no, external_source_id, ref_doc_date, branch_id)
        VALUES ($1,$2,$3,$3,$4,$5,$6,1,'Posted',$7,$8,0,0,$9,$10,$11,$12,$13) RETURNING id`,
        [setup.gl_doc_id, glNo, docDate, periodId, description, (await getBaseCurrency(client)).id, dr, cr, h.doc_id, h.doc_no, imId, h.doc_date, h.branch_id || null])).rows[0].id;
    let n = 1;
    for (const l of lines) {
        await client.query(`INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc, branch_id) VALUES ($1,$2,$3,$4,$5,$6,0,0,$7)`,
            [gid, n++, l.account_id, l.description, l.debit_lc, l.credit_lc, h.branch_id || null]);
    }
    return gid;
};

const postDoc = (req, res) => txn(req, res, async (client) => {
    const h = await lockHeader(client, req.params.id);
    if (h.status !== 'Approved') throw err(400, 'โพสต์ได้เฉพาะใบที่อนุมัติแล้ว');
    const user = req.headers.username || null;
    const periodId = await openPeriodFor(client, h.doc_date);
    const plans = await planAll(client, h, { lock: true });
    const { setup, lines: glLines } = await buildJournal(client, h, plans);
    // เอกสาร IM '75' (ระบบสร้าง) — จำนวน 0 มูลค่า = ยอดปรับ
    const total = r2(plans.reduce((s, p) => s + p.delta, 0));
    const imId = (await client.query(`
        INSERT INTO im_transaction (doc_id, doc_no, doc_code, doc_date, period_id, warehouse_id, description, status, total_qty, total_value_lc, branch_id, created_by, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'Posted',0,$8,$9,$10,$10) RETURNING id`,
        [h.doc_id, h.doc_no, h.doc_code, h.doc_date, periodId, h.warehouse_id, h.description || 'ปรับมูลค่าสินค้า', total, h.branch_id || null, user])).rows[0].id;
    let n = 1;
    for (const p of plans) {
        await applyCosts(client, { headerId: h.id, lineId: p.line.id, phase: 'POST', state: p.state, costs: p.costs, warehouseId: h.warehouse_id, userName: user });
        await client.query(`
            INSERT INTO im_transaction_detail (header_id, line_no, item_id, item_code, item_name, system_qty, counted_qty, qty, unit_cost, total_value_lc,
                                               balance_qty_before, balance_avg_cost_before, description, gl_mode, gl_account_id)
            VALUES ($1,$2,$3,$4,$5,$6,$6,0,$7,$8,$6,$9,$10,'PERPETUAL',$11)`,
            [imId, n++, p.item.id, p.item.item_code, p.item.item_name_th, p.state.qty, p.avgAfter, p.delta, p.state.avg, p.line.description, p.line.account_id || null]);
        await client.query(`UPDATE im_cost_adj_line SET qty = $1, value_before = $2, value_delta = $3, avg_before = $4, avg_after = $5 WHERE id = $6`,
            [p.state.qty, p.state.value, p.delta, p.state.avg, p.avgAfter, p.line.id]);
    }
    const gid = await insertGl(client, { setup, h, lines: glLines, docDate: h.doc_date, periodId, imId,
        description: `ปรับมูลค่าสินค้า ${h.doc_no}${h.description ? ` ${h.description}` : ''}`, keptNo: h.kept_gl_doc_no });
    await client.query(`UPDATE im_transaction SET gl_entry_id = $1 WHERE id = $2`, [gid, imId]);
    await client.query(`UPDATE im_cost_adj SET status = 'Posted', im_transaction_id = $1, kept_gl_doc_no = NULL, posted_at = NOW(), posted_by = $2, updated_by = $2, updated_at = NOW() WHERE id = $3`,
        [imId, user, h.id]);
    return h.id;
});

// ── ถอย / ยกเลิก / ลบ ───────────────────────────────────────────────────────
// การเคลื่อนไหวของสินค้าในใบนี้ ที่คลังนี้ หลังโพสต์ (เอกสาร IM อื่นที่บันทึก/แก้หลังเวลาโพสต์)
const laterMovements = async (db, h) => (await db.query(`
    SELECT string_agg(DISTINCT t.doc_no, ', ') AS docs
      FROM im_transaction t JOIN im_transaction_detail d ON d.header_id = t.id
     WHERE t.id <> $2 AND t.status IN ('Posted', 'Received', 'Delivered', 'Void') AND t.updated_at > $3
       AND (t.warehouse_id = $4 OR t.to_warehouse_id = $4)
       AND d.item_id IN (SELECT item_id FROM im_cost_adj_line WHERE header_id = $1)`,
    [h.id, h.im_transaction_id, h.posted_at, h.warehouse_id])).rows[0].docs;

const computeBlocks = async (db, h) => {
    const out = { reverse_block: null, void_block: null, delete_block: null };
    const voided = blk('VOIDED', 'ใบนี้ถูกยกเลิกหรือลบแล้ว');
    switch (h.status) {
        case 'Draft':
            out.reverse_block = blk('NOT_REVERSIBLE', 'ถอยได้เฉพาะใบที่ส่งขออนุมัติ อนุมัติ หรือโพสต์แล้ว');
            out.void_block = blk('NOT_POSTED', 'ใบที่ยังไม่โพสต์ให้ลบแทนการยกเลิก');
            break;
        case 'Submitted':
        case 'Approved':
            out.void_block = blk('NOT_POSTED', 'ใบที่ยังไม่โพสต์ให้ถอยเป็นร่างแล้วลบ');
            break;
        case 'Posted': {
            const d = ymd(h.doc_date);
            const p = (await db.query(`SELECT 1 FROM gl_posting_period WHERE $1::date BETWEEN period_start_date AND period_end_date AND gl_status = 'OPEN' AND im_status = 'OPEN'`, [d])).rows[0];
            const closed = p ? await imClosedPeriodName(db, d) : null;
            const later = await laterMovements(db, h);
            out.reverse_block = !p ? blk('PERIOD_CLOSED', 'งวดบัญชีของใบนี้ปิดแล้ว ใช้ยกเลิกแทน')
                : closed ? blk('IM_CLOSED', imClosedMessage(closed), closed)
                : later ? blk('LATER_MOVEMENT', `มีการเคลื่อนไหวของสินค้าหลังโพสต์ (${later}) คืนค่าตรงตัวไม่ได้ ใช้ยกเลิกแทน`, later) : null;
            break;
        }
        default: out.reverse_block = voided; out.void_block = voided;
    }
    if (h.status !== 'Draft') out.delete_block = ['Void', 'Deleted'].includes(h.status) ? voided : blk('NOT_DRAFT', 'ลบได้เฉพาะร่าง');
    return out;
};

const reasonAction = (kind, label, work) => async (req, res) => {
    const reason = reasonOf(req);
    if (!reason) return sendErr(res, 400, `กรุณาระบุเหตุผล${label}`);
    const client = await req.dbPool.connect();
    try {
        await ensureCostAdjSchema(client);
        await DA.ensureDocApprovalSchema(client);
        await client.query('BEGIN');
        const h = await lockHeader(client, req.params.id);
        const b = (await computeBlocks(client, h))[kind];
        if (b) { await client.query('ROLLBACK'); return sendErr(res, 400, b.message, { code: b.code, ref: b.ref }); }
        const user = req.headers.username || null;
        const to = await work(client, h, { reason, user });
        await logReverse(client, { sysModule: '31', tableName: 'im_cost_adj', recordId: Number(h.id), docNo: h.doc_no, fromStatus: h.status, toStatus: to, reason, userId: userIdOf(req) });
        await client.query('COMMIT');
        if (to === 'Deleted') return res.json({ message: 'Deleted' });
        res.json(await fullDoc(req.dbPool, h.id));
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (!e.status) console.error(`cost_adj ${kind}:`, e);
        sendErr(res, httpStatus(e), e.message);
    } finally { client.release(); }
};

// Posted → Draft: คืนต้นทุนเดิมตรงตัวจาก log แล้วลบเอกสาร IM + รายการบัญชี (เก็บเลขที่ GL ไว้ใช้ซ้ำ)
const undoPost = async (client, h, user) => {
    const logs = (await client.query(`SELECT * FROM im_cost_adj_log WHERE header_id = $1 AND phase = 'POST' ORDER BY id DESC`, [h.id])).rows;
    const touched = new Map();
    for (const g of logs) {
        if (g.target === 'LAYER') {
            const l = (await client.query(`UPDATE im_stock_layer SET unit_cost = $1 WHERE id = $2 RETURNING item_id, location_id, lot_no`, [g.old_cost, g.target_id])).rows[0];
            if (l) touched.set(`${l.item_id}|${l.location_id ?? ''}|${l.lot_no ?? ''}`, l);
        } else {
            await client.query(`UPDATE im_stock_balance SET avg_unit_cost = $1, updated_at = NOW(), updated_by = $3 WHERE id = $2`, [g.old_cost, g.target_id, user]);
        }
    }
    for (const t of touched.values()) {
        await im().recomputeBalanceFromLayers(client, { itemId: t.item_id, warehouseId: h.warehouse_id, locationId: t.location_id, lotNo: t.lot_no, updatedBy: user });
    }
    await client.query(`DELETE FROM im_cost_adj_log WHERE header_id = $1`, [h.id]);
    let kept = null;
    if (h.im_transaction_id) {
        const t = (await client.query(`SELECT gl_entry_id FROM im_transaction WHERE id = $1`, [h.im_transaction_id])).rows[0];
        if (t?.gl_entry_id) {
            kept = (await client.query(`SELECT doc_no FROM gl_entry_header WHERE id = $1`, [t.gl_entry_id])).rows[0]?.doc_no || null;
            await client.query(`UPDATE im_transaction SET gl_entry_id = NULL WHERE id = $1`, [h.im_transaction_id]);
            await client.query(`DELETE FROM gl_entry_header WHERE id = $1`, [t.gl_entry_id]);
        }
        await client.query(`DELETE FROM im_transaction WHERE id = $1`, [h.im_transaction_id]);
    }
    await client.query(`UPDATE im_cost_adj_line SET qty = NULL, value_before = NULL, value_delta = NULL, avg_before = NULL, avg_after = NULL WHERE header_id = $1`, [h.id]);
    return kept;
};

const reverseDoc = reasonAction('reverse_block', 'การถอยเอกสาร', async (client, h, { user }) => {
    const kept = h.status === 'Posted' ? await undoPost(client, h, user) : null;
    await DA.skipPending(client, KIND, h.id);
    await client.query(`
        UPDATE im_cost_adj SET status = 'Draft', im_transaction_id = NULL, kept_gl_doc_no = COALESCE($1, kept_gl_doc_no), submitted_at = NULL, submitted_by = NULL,
               approved_at = NULL, approved_by = NULL, posted_at = NULL, posted_by = NULL, updated_by = $2, updated_at = NOW() WHERE id = $3`, [kept, user, h.id]);
    return 'Draft';
});

// Posted → Void: ปรับกลับด้วยยอดเท่าเดิม ณ วันนี้ กับยอดคงเหลือปัจจุบัน + รายการบัญชีกลับรายการ
const voidDoc = reasonAction('void_block', 'การยกเลิก', async (client, h, { reason, user }) => {
    const voidDate = todayYmd();
    const periodId = await openPeriodFor(client, voidDate);
    const lines = await loadLines(client, h.id);
    for (const l of lines) {
        const state = await costState(client, l.item_id, h.warehouse_id, { lock: true });
        if (state.qty <= 0.0000005) throw err(400, `${l.item_code}: ไม่มีจำนวนคงเหลือแล้ว (มูลค่าที่ปรับไปอยู่ในต้นทุนขายแล้ว) ยกเลิกไม่ได้ ให้ทำใบปรับมูลค่าใบใหม่แทน`);
        const plan = planLine(state, { method: 'AMOUNT', amount: -Number(l.value_delta) });
        await applyCosts(client, { headerId: h.id, lineId: l.id, phase: 'VOID', state, costs: plan.costs, warehouseId: h.warehouse_id, userName: user });
    }
    const t = (await client.query(`SELECT * FROM im_transaction WHERE id = $1 FOR UPDATE`, [h.im_transaction_id])).rows[0];
    let revId = null;
    if (t?.gl_entry_id) {
        const orig = (await client.query(`SELECT * FROM gl_entry_header WHERE id = $1`, [t.gl_entry_id])).rows[0];
        const lines2 = (await client.query(`SELECT account_id, description, debit_lc, credit_lc FROM gl_entry_detail WHERE header_id = $1 ORDER BY line_no`, [t.gl_entry_id])).rows
            .map((x) => ({ account_id: x.account_id, description: `[ยกเลิก] ${x.description || ''}`, debit_lc: Number(x.credit_lc), credit_lc: Number(x.debit_lc) }));
        revId = await insertGl(client, { setup: { gl_doc_id: orig.doc_id }, h, lines: lines2, docDate: voidDate, periodId, imId: t.id,
            description: `[ยกเลิก ${h.doc_no}] ${reason}` });
    }
    await client.query(`UPDATE im_transaction SET status = 'Void', void_reason = $1, voided_by = $2, voided_at = NOW(), void_date = $3, void_gl_entry_id = $4, updated_by = $2, updated_at = NOW() WHERE id = $5`,
        [reason, user, voidDate, revId, h.im_transaction_id]);
    await client.query(`UPDATE im_cost_adj SET status = 'Void', void_reason = $1, voided_by = $2, voided_at = NOW(), void_date = $3, updated_by = $2, updated_at = NOW() WHERE id = $4`,
        [reason, user, voidDate, h.id]);
    return 'Void';
});

const deleteDoc = reasonAction('delete_block', 'การลบ', async (client, h, { user }) => {
    await client.query(`UPDATE im_cost_adj SET status = 'Deleted', updated_by = $1, updated_at = NOW() WHERE id = $2`, [user, h.id]);
    return 'Deleted';
});

module.exports = {
    SYS_DOC_TYPE, KIND, ensureCostAdjSchema,
    // ใช้ร่วมกับใบปันต้นทุนแฝง (imLandedCostController.js)
    costState, applyCosts, openPeriodFor, insertGl, journalJson, accountName,
    fetchDocs, fetchDoc, fetchItemCosts, fetchMyPending, createDoc, updateDoc, submitDoc, approveDoc, rejectDoc,
    previewJournal, postDoc, reverseDoc, voidDoc, deleteDoc,
};
