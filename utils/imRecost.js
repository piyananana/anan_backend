// คำนวณต้นทุนจ่ายใหม่ตามลำดับวันที่ (ระยะ C2 ขั้นที่ 2 ของงานต้นทุนสินค้า, user 2026-12-23) — อ่านอย่างเดียว ไม่เขียนข้อมูล
// ใช้กับสินค้า AVG เท่านั้น (FIFO ไว้รอบถัดไป) ต่อสินค้า × คลัง:
//   ยอดตั้งต้น = จำนวน/มูลค่าที่บันทึกไว้ของทุกการเคลื่อนไหวก่อน fromDate (IM_STOCK_MOVES รวมยอดยกมา) — ถือว่าถูกแล้ว
//   แล้วเล่นการเคลื่อนไหวตั้งแต่ fromDate ใหม่ เรียงตาม วันที่ → เวลาที่โพสต์ (posted_at, เดิมใช้ updated_at) → เลขที่ภายใน
//   - รับเข้า (จำนวน > 0) และเอกสารปรับมูลค่า (จำนวน 0): มูลค่าตามที่บันทึก (ต้นทุนของเอกสารเอง)
//   - รับคืนจากลูกค้าที่อ้างบรรทัดจ่ายซึ่งต้นทุนต่อหน่วยเปลี่ยนในรอบนี้: ใช้ต้นทุนต่อหน่วยใหม่ของบรรทัดนั้น
//     (บรรทัดอ้างอิงที่ต้นทุนไม่เปลี่ยน ใช้มูลค่าตามที่บันทึก — ไม่แก้เศษปัดของเอกสารเดิมที่ไม่เกี่ยวกับการลงย้อนวันที่)
//   - จ่ายออก (จำนวน < 0): ต้นทุนเฉลี่ยของคลัง ณ จุดนั้น (คงเหลือ <= 0 ใช้ต้นทุนเดิมและติดธง NEG_STOCK)
//   - โอน: ฝั่งปลายทางรับด้วยต้นทุนใหม่ของฝั่งต้นทาง (ประมวลผลทุกคลังของสินค้าพร้อมกัน)
//   - เอกสารที่ยกเลิกแบบลงรายการกลับ: ทั้งรายการเดิมและรายการกลับใช้มูลค่าตามที่บันทึก (หักล้างกันเอง)
// ผลต่างของบรรทัด = มูลค่าใหม่ - มูลค่าที่บันทึก (ค่าบวกของบรรทัดจ่าย = ต้นทุนจ่ายลดลง มูลค่าสต็อกที่เหลือเพิ่มขึ้น)
//   - รับผลผลิตจากใบสั่งผลิต ('95' ใบสั่งผลิตแบบต้นทุนจริง เบิกแบบระบุเอง): ต้นทุนวัตถุดิบของใบสั่งผลิตคิดตามลำดับวันที่
//     (ใบเบิก '90' ที่อยู่ก่อนใบรับในลำดับวันที่ ด้วยต้นทุนใหม่) แทนใบเบิกที่โพสต์ก่อนใบรับด้วยต้นทุนเดิม
//     ต้นทุนรับต่อหน่วยเปลี่ยน = ผลต่างวัตถุดิบ × (1 + โสหุ้ย % ถ้าคิดโสหุ้ยแบบ %) ÷ จำนวนผลผลิตตามแผนรวม (หน่วยหลัก)
//     — สูตรเดียวกับ computeMoReceiptUnitCost (moHeaderController.js)
//     เบิกอัตโนมัติตามสูตร (Backflush, โสหุ้ย %): ฐานวัตถุดิบ = วัตถุดิบที่โพสต์ ÷ สัดส่วนรับ — หาสัดส่วนจากต้นทุนรับเดิม แล้วคูณกับผลต่างวัตถุดิบ
//     ใบสั่งผลิตแบบต้นทุนมาตรฐาน: รับด้วยต้นทุนมาตรฐานเสมอ (ถูกต้องอยู่แล้ว) ผลต่างของใบเบิกค้างใน WIP แล้วไปผลต่างตอนปิดใบสั่งผลิต
//   - ใบปรับมูลค่าแบบกำหนดต้นทุนต่อหน่วย ('75' UNIT_COST): ผลต่างใหม่ = จำนวนคงเหลือ ณ จุดนั้น × ต้นทุนที่กำหนด - มูลค่าใหม่ ณ จุดนั้น
//     เบิกอัตโนมัติตามสูตร + คิดต้นทุนแปรรูปตามชั่วโมง (ROUTING): ฐานวัตถุดิบ = วัตถุดิบที่โพสต์ ÷ สัดส่วนรับ ณ ใบรับนั้น
//     (สัดส่วน = ผลผลิตหลักที่รับสะสมถึงใบนี้ ÷ แผนผลผลิตหลัก — วิธีเดียวกับ planBackflush) ต้นทุนแปรรูปตามชั่วโมงไม่เปลี่ยน
// สินค้า FIFO คิดแยก (computeFifo)

const { IM_STOCK_MOVES, ensureOpeningTables } = require('./imReportFilter');

const r2 = (n) => { const v = Math.round((Number(n) || 0) * 100 + (n >= 0 ? 1e-9 : -1e-9)) / 100; return v === 0 ? 0 : v; };
const r4 = (n) => { const v = Math.round((Number(n) || 0) * 10000) / 10000; return v === 0 ? 0 : v; };
const EPS = 0.0000005;

// ยอดที่บันทึกก่อน fromDate ต่อสินค้า × คลัง
const baseline = async (db, fromDate, itemIds) => {
    await ensureOpeningTables(db);
    const rows = (await db.query(`
        SELECT m.item_id, m.warehouse_id, SUM(m.qty) AS qty, SUM(m.value) AS value
          FROM ${IM_STOCK_MOVES("($1::date - 1)")} m
         WHERE m.item_id = ANY($2::int[])
         GROUP BY m.item_id, m.warehouse_id`, [fromDate, itemIds])).rows;
    const map = new Map();
    for (const r of rows) map.set(`${r.item_id}|${r.warehouse_id}`, { qty: Number(r.qty) || 0, value: Number(r.value) || 0 });
    return map;
};

// การเคลื่อนไหวตั้งแต่ fromDate ของสินค้า AVG (ทุกคลัง) — แถวโอนแยกเป็นฝั่งออก (OUT) และฝั่งเข้า (IN)
const movements = async (db, fromDate, { itemIds = null } = {}) => {
    const rows = (await db.query(`
        WITH tx AS (
            SELECT t.id, t.doc_no, t.doc_date, t.warehouse_id, t.to_warehouse_id, t.status, t.void_date, t.ref_mo_id,
                   COALESCE(t.posted_at, t.updated_at, t.created_at) AS seq_at, d.sys_doc_type, d.doc_code
              FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE (t.status IN ('Posted', 'Received', 'Delivered') OR (t.status = 'Void' AND t.void_date IS NOT NULL))
               AND (t.doc_date >= $1::date OR (t.status = 'Void' AND t.void_date >= $1::date))
               AND d.sys_doc_type <> '79' -- ใบคำนวณต้นทุนใหม่เอง: คิดผ่าน prevAdjustments แทน
        ),
        ln AS (
            SELECT tx.*, dt.id AS detail_id, dt.line_no, dt.item_id, dt.qty, dt.total_value_lc AS value, dt.unit_cost,
                   dt.ref_im_transaction_detail_id AS ref_detail_id, dt.gl_mode, dt.to_gl_mode, dt.gl_account_id
              FROM tx
              JOIN im_transaction_detail dt ON dt.header_id = tx.id AND NOT COALESCE(dt.is_non_stock, FALSE)
              JOIN im_item i ON i.id = dt.item_id AND i.costing_method = 'AVG'
             WHERE ($2::int[] IS NULL OR dt.item_id = ANY($2::int[]))
        )
        -- รายการปกติ (ฝั่งคลังหลัก)
        SELECT ln.*, ln.warehouse_id AS wh, ln.doc_date AS eff_date, 1 AS sign, FALSE AS is_reversal, 'MAIN' AS side, ln.gl_mode AS line_mode
          FROM ln WHERE ln.doc_date >= $1::date
        UNION ALL
        -- โอน: ฝั่งปลายทาง
        SELECT ln.*, ln.to_warehouse_id, ln.doc_date, 1, FALSE, 'IN', COALESCE(ln.to_gl_mode, ln.gl_mode)
          FROM ln WHERE ln.sys_doc_type = '70' AND ln.to_warehouse_id IS NOT NULL AND ln.doc_date >= $1::date
        UNION ALL
        -- รายการกลับของเอกสารที่ยกเลิก (ณ วันที่ยกเลิก)
        SELECT ln.*, ln.warehouse_id, ln.void_date, -1, TRUE, 'MAIN', ln.gl_mode
          FROM ln WHERE ln.status = 'Void' AND ln.void_date >= $1::date
        UNION ALL
        SELECT ln.*, ln.to_warehouse_id, ln.void_date, -1, TRUE, 'IN', COALESCE(ln.to_gl_mode, ln.gl_mode)
          FROM ln WHERE ln.status = 'Void' AND ln.void_date >= $1::date AND ln.sys_doc_type = '70' AND ln.to_warehouse_id IS NOT NULL
        ORDER BY eff_date, seq_at, id, is_reversal, side DESC, line_no`,
        [fromDate, itemIds && itemIds.length ? itemIds : null])).rows;
    const out = [];
    for (const r of rows) {
        const qty = (Number(r.qty) || 0) * r.sign * (r.side === 'IN' ? -1 : 1);
        const value = (Number(r.value) || 0) * r.sign * (r.side === 'IN' ? -1 : 1);
        out.push({
            txn_id: r.id, detail_id: r.detail_id, doc_no: r.is_reversal ? `${r.doc_no} (VOID)` : r.doc_no, doc_code: r.doc_code,
            doc_date: r.eff_date, sys_doc_type: r.sys_doc_type, status: r.status, item_id: r.item_id, warehouse_id: Number(r.wh),
            side: r.side, is_reversal: r.is_reversal, qty, value, ref_detail_id: r.ref_detail_id, gl_mode: r.line_mode || null,
            src_warehouse_id: Number(r.warehouse_id), line_account_id: r.gl_account_id || null,
            ref_mo_id: r.ref_mo_id || null, seq_at: r.seq_at,
        });
    }
    return out;
};

// ผลของใบคำนวณต้นทุนใหม่ที่โพสต์ไปแล้ว (im_recost) — เอกสาร IM '79' ไม่ถูกเล่นซ้ำ แต่ผลต่างของมันต้องอยู่ในมูลค่าที่บันทึก:
//   ใบที่วันที่ >= fromDate: บรรทัดต้นทางวันที่ >= fromDate → บวกเข้ามูลค่าที่บันทึกของบรรทัดนั้น · ต้นทางก่อน fromDate → บวกเข้ายอดตั้งต้น
//   ใบที่ยกเลิก โดยวันที่ใบ < fromDate <= วันที่ยกเลิก: ยอดตั้งต้นมีผลของใบอยู่แล้ว แต่รายการกลับอยู่ในช่วงที่ข้าม → หักออกจากยอดตั้งต้น
const prevAdjustments = async (db, fromDate) => {
    const lineAdj = new Map(), baseAdj = new Map();
    if (!(await db.query(`SELECT to_regclass('public.im_recost_line') AS t`)).rows[0].t) return { lineAdj, baseAdj };
    const rows = (await db.query(`
        SELECT l.src_detail_id, l.side, l.item_id, l.warehouse_id, l.diff, l.src_doc_date >= $1::date AS in_window,
               CASE WHEN h.status = 'Posted' AND h.doc_date >= $1::date THEN 1
                    WHEN h.status = 'Void' AND h.doc_date < $1::date AND h.void_date >= $1::date THEN -1 ELSE 0 END AS mode
          FROM im_recost_line l JOIN im_recost h ON h.id = l.header_id
         WHERE h.status IN ('Posted', 'Void')`, [fromDate])).rows;
    for (const r of rows) {
        const d = Number(r.diff) || 0;
        if (r.mode === 1 && r.in_window) {
            const k = `${r.src_detail_id}|${r.side}`;
            lineAdj.set(k, (lineAdj.get(k) || 0) + d);
        } else if (r.mode !== 0) {
            const k = `${r.item_id}|${r.warehouse_id}`;
            baseAdj.set(k, (baseAdj.get(k) || 0) + d * r.mode);
        }
    }
    return { lineAdj, baseAdj };
};

// ข้อมูลใบสั่งผลิตของใบรับผลผลิตในช่วง: วิธีคิดต้นทุน + ใบเบิกวัตถุดิบทั้งหมด (ทุกวิธีคิดต้นทุนของวัตถุดิบ) ด้วยมูลค่าตามที่บันทึก
const moContext = async (db, moIds) => {
    const out = new Map();
    if (!moIds.length) return out;
    for (const h of (await db.query(`
        SELECT h.id, h.costing_method, h.costing_mode, h.overhead_percent, h.issue_method,
               (SELECT SUM(o.planned_qty * COALESCE(o.conversion_factor, 1)) FROM mo_output_detail o WHERE o.header_id = h.id) AS total_planned
          FROM mo_header h WHERE h.id = ANY($1::int[])`, [moIds])).rows) {
        const backflush = h.issue_method === 'BACKFLUSH';
        const routing = h.costing_mode === 'ROUTING';
        const ok = h.costing_method !== 'STANDARD' && Number(h.total_planned) > 0;
        const oh = routing ? 0 : (Number(h.overhead_percent) || 0) / 100;
        out.set(h.id, { ok, backflush, routing, oh, tp: Number(h.total_planned) || 1, factor: (1 + oh) / (Number(h.total_planned) || 1), ohShare: oh / (1 + oh),
            issues: [], primPlanned: 0, receipts: [] });
    }
    // Backflush + ROUTING: แผนผลผลิตหลัก และใบรับผลผลิตหลักที่โพสต์ (หน่วยหลัก) — ใช้หาสัดส่วนรับ ณ แต่ละใบรับ
    const routingIds = [...out.entries()].filter(([, m]) => m.backflush && m.routing).map(([id]) => id);
    if (routingIds.length) {
        const outs = (await db.query(`
            SELECT o.id, o.header_id, o.planned_qty * COALESCE(o.conversion_factor, 1) AS planned, o.is_primary_output, o.line_no
              FROM mo_output_detail o WHERE o.header_id = ANY($1::int[]) ORDER BY o.header_id, o.line_no`, [routingIds])).rows;
        const prim = new Set();
        for (const id of routingIds) {
            const mine = outs.filter(o => o.header_id === id);
            const p = mine.filter(o => o.is_primary_output);
            for (const o of (p.length ? p : mine.slice(0, 1))) { prim.add(Number(o.id)); out.get(id).primPlanned += Number(o.planned) || 0; }
        }
        for (const r of (await db.query(`
            SELECT t.id AS txn_id, t.ref_mo_id, dt.ref_mo_output_detail_id AS out_id, dt.qty, COALESCE(t.posted_at, t.updated_at, t.created_at) AS seq_at
              FROM im_transaction t JOIN im_transaction_detail dt ON dt.header_id = t.id
             WHERE t.ref_mo_id = ANY($1::int[]) AND dt.ref_mo_output_detail_id IS NOT NULL AND t.status = 'Posted' AND dt.qty > 0`, [routingIds])).rows) {
            if (prim.has(Number(r.out_id))) out.get(r.ref_mo_id).receipts.push({ txn: r.txn_id, qty: Number(r.qty) || 0, seq: new Date(r.seq_at).getTime() });
        }
    }
    for (const r of (await db.query(`
        SELECT dt.id, t.ref_mo_id, ABS(dt.qty) * dt.unit_cost AS mat, t.doc_date, COALESCE(t.posted_at, t.updated_at, t.created_at) AS seq_at
          FROM im_transaction t JOIN im_transaction_detail dt ON dt.header_id = t.id
         WHERE t.ref_mo_id = ANY($1::int[]) AND dt.ref_mo_component_detail_id IS NOT NULL AND t.status = 'Posted'`, [moIds])).rows) {
        const m = out.get(r.ref_mo_id);
        if (m) m.issues.push({ id: r.id, mat: Number(r.mat) || 0, date: ymdLocal(r.doc_date), seq: new Date(r.seq_at).getTime() });
    }
    return out;
};

// ใบปรับมูลค่าสินค้า (imCostAdjController) ของเอกสาร IM '75': วิธีปรับ + ต้นทุนที่กำหนด + บัญชีปรับมูลค่าของบรรทัด
const costAdjInfo = async (db, txnIds) => {
    const out = new Map();
    if (!txnIds.length || !(await db.query(`SELECT to_regclass('public.im_cost_adj_line') AS t`)).rows[0].t) return out;
    for (const r of (await db.query(`
        SELECT h.im_transaction_id, l.item_id, l.method, l.new_unit_cost, l.account_id
          FROM im_cost_adj h JOIN im_cost_adj_line l ON l.header_id = h.id
         WHERE h.im_transaction_id = ANY($1::int[])`, [txnIds])).rows) out.set(`${r.im_transaction_id}|${r.item_id}`, r);
    return out;
};

// fromDate: 'YYYY-MM-DD' · itemIds / warehouseIds: จำกัดขอบเขต (ไม่ส่ง = ทุกสินค้า AVG / ทุกคลัง)
const computeAvg = async (db, { fromDate, itemIds = null, warehouseIds = null } = {}) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || ''))) throw Object.assign(new Error('กรุณาระบุวันที่เริ่มคำนวณ'), { status: 400 });
    const moves = await movements(db, fromDate, { itemIds });
    const items = [...new Set(moves.map(m => m.item_id))];
    if (!items.length) return { from_date: fromDate, groups: [], totals: { lines: 0, diff: 0 } };
    const base = await baseline(db, fromDate, items);
    const prev = await prevAdjustments(db, fromDate);
    const mos = await moContext(db, [...new Set(moves.filter(m => m.sys_doc_type === '95' && m.ref_mo_id && !m.is_reversal).map(m => m.ref_mo_id))]);
    const newMatOfDetail = new Map(); // detail_id ของใบเบิกผลิตในช่วง → มูลค่าวัตถุดิบใหม่ (บวก)
    const adjInfo = await costAdjInfo(db, [...new Set(moves.filter(m => m.sys_doc_type === '75').map(m => m.txn_id))]);

    const state = new Map(); // item|wh → { qty, value (คิดใหม่), bookValue (ตามที่บันทึก) }
    const st = (item, wh) => {
        const k = `${item}|${wh}`;
        if (!state.has(k)) {
            const b = base.get(k) || { qty: 0, value: 0 };
            const v = b.value + (prev.baseAdj.get(k) || 0);
            state.set(k, { qty: b.qty, value: v, bookValue: v, startQty: b.qty, startValue: v });
        }
        return state.get(k);
    };
    const newUnitOfDetail = new Map(); // detail_id → ต้นทุนต่อหน่วยใหม่ของบรรทัดจ่าย (ใช้กับรับคืน/ฝั่งปลายทางโอน)
    const changedUnit = new Set(); // detail_id ของบรรทัดจ่ายที่ต้นทุนต่อหน่วยเปลี่ยน
    const lines = [];
    for (const m of moves) {
        const origValue = m.value;
        if (!m.is_reversal) m.value += prev.lineAdj.get(`${m.detail_id}|${m.side}`) || 0; // ปรับโดยใบคำนวณใหม่ก่อนหน้า
        const s = st(m.item_id, m.warehouse_id);
        let newValue = m.value, flag = null, ohDiff = 0;
        if (m.is_reversal || m.status === 'Void') {
            // ยกเลิกแบบลงรายการกลับ: ใช้มูลค่าตามที่บันทึก
        } else if (m.side === 'IN') {
            // ฝั่งปลายทางโอน: ตามต้นทุนใหม่ของฝั่งต้นทางเมื่อเปลี่ยนเท่านั้น
            if (changedUnit.has(m.detail_id)) newValue = m.qty * newUnitOfDetail.get(m.detail_id);
        } else if (m.qty < -EPS) {
            if (s.qty > EPS) {
                const avg = s.value / s.qty;
                newValue = m.qty * avg;
            } else {
                flag = 'NEG_STOCK';
            }
            newUnitOfDetail.set(m.detail_id, m.qty ? newValue / m.qty : 0);
            if (Math.abs(newValue - m.value) >= 0.005) changedUnit.add(m.detail_id);
        } else if (m.sys_doc_type === '75' && Math.abs(m.qty) <= EPS) {
            // ใบปรับมูลค่า: แบบกำหนดต้นทุนต่อหน่วย คิดผลต่างใหม่จากยอด ณ จุดนั้น · แบบจำนวนเงิน ใช้ยอดตามที่บันทึก
            const a = adjInfo.get(`${m.txn_id}|${m.item_id}`);
            if (a) m.line_account_id = m.line_account_id || a.account_id;
            if (a?.method === 'UNIT_COST' && a.new_unit_cost != null && s.qty > EPS) newValue = s.qty * Number(a.new_unit_cost) - s.value;
        } else if (m.qty > EPS && m.ref_detail_id && changedUnit.has(Number(m.ref_detail_id))) {
            newValue = m.qty * newUnitOfDetail.get(Number(m.ref_detail_id));
        } else if (m.qty > EPS && m.sys_doc_type === '95' && mos.get(m.ref_mo_id)?.ok) {
            // รับผลผลิต: วัตถุดิบตามลำดับวันที่ (ใหม่) เทียบกับวัตถุดิบที่ใบรับใช้จริงตอนโพสต์ (ใบเบิกที่โพสต์ก่อน, มูลค่าเดิม)
            const mo = mos.get(m.ref_mo_id);
            const rDate = m.doc_date instanceof Date ? ymdLocal(m.doc_date) : String(m.doc_date).slice(0, 10);
            const rSeq = new Date(m.seq_at).getTime();
            let bookMat = 0, newMat = 0;
            for (const is of mo.issues) {
                if (is.seq < rSeq) bookMat += is.mat;
                if (is.date < rDate || (is.date === rDate && is.seq < rSeq)) newMat += newMatOfDetail.has(is.id) ? newMatOfDetail.get(is.id) : is.mat;
            }
            // Backflush: ฐานวัตถุดิบ = วัตถุดิบที่โพสต์ × k (k = 1 ÷ สัดส่วนรับ ไม่ได้เก็บไว้ → หาจากต้นทุนรับเดิม = ฐาน × (1+โสหุ้ย) ÷ แผนรวม)
            let k = 1;
            if (mo.backflush && mo.routing) {
                // ต้นทุนรับ = (วัตถุดิบ ÷ สัดส่วนรับ + ต้นทุนแปรรูปตามชั่วโมง) ÷ แผนรวม — ส่วนแปรรูปไม่ขึ้นกับวัตถุดิบ จึงใช้ k = 1 ÷ สัดส่วนรับ
                const recv = mo.receipts.filter(x => x.txn === m.txn_id || x.seq < rSeq).reduce((a, x) => a + x.qty, 0);
                const ratio = mo.primPlanned > EPS ? recv / mo.primPlanned : 0;
                k = ratio > 0.000001 ? 1 / ratio : 0;
            } else if (mo.backflush) k = bookMat > EPS ? ((origValue / m.qty) * mo.tp / (1 + mo.oh)) / bookMat : 0;
            const dUnit = (newMat - bookMat) * k * mo.factor;
            if (Math.abs(dUnit) > 0.0000005) {
                newValue = origValue + m.qty * dUnit;
                ohDiff = m.qty * dUnit * mo.ohShare; // ส่วนโสหุ้ย % ที่ปันเข้างาน (ลงบัญชีโสหุ้ยที่ปันเข้างาน ไม่ใช่ WIP)
            }
        }
        if (m.sys_doc_type === '90' && m.qty < -EPS && !m.is_reversal) newMatOfDetail.set(m.detail_id, Math.abs(newValue));
        s.qty += m.qty;
        s.value += newValue;
        s.bookValue += m.value;
        const diff = newValue - m.value;
        lines.push({ ...m, new_value: newValue, diff, flag, oh_diff: ohDiff,
            book_unit: Math.abs(m.qty) > EPS ? m.value / m.qty : null, new_unit: Math.abs(m.qty) > EPS ? newValue / m.qty : null });
    }

    // สรุปต่อสินค้า × คลัง — เฉพาะกลุ่มที่มีผลต่าง ≥ 0.01
    const meta = new Map((await db.query(`
        SELECT i.id, i.item_code, i.item_name_th, i.item_name_en FROM im_item i WHERE i.id = ANY($1::int[])`, [items])).rows.map(r => [r.id, r]));
    const whIds = [...new Set(lines.map(l => l.warehouse_id))];
    const whMeta = new Map((await db.query(`SELECT id, warehouse_code, warehouse_name_th, warehouse_name_en FROM im_warehouse WHERE id = ANY($1::int[])`, [whIds]))
        .rows.map(r => [r.id, r]));
    const groups = [];
    for (const [k, s] of state.entries()) {
        const [item, wh] = k.split('|').map(Number);
        if (warehouseIds && warehouseIds.length && !warehouseIds.includes(wh)) continue;
        const gl = lines.filter(l => l.item_id === item && l.warehouse_id === wh);
        const changed = gl.filter(l => Math.abs(l.diff) >= 0.005);
        if (!changed.length) continue;
        const it = meta.get(item) || {}, w = whMeta.get(wh) || {};
        groups.push({
            item_id: item, item_code: it.item_code, item_name_th: it.item_name_th, item_name_en: it.item_name_en,
            warehouse_id: wh, warehouse_code: w.warehouse_code, warehouse_name_th: w.warehouse_name_th, warehouse_name_en: w.warehouse_name_en,
            start_qty: r4(s.startQty), start_value: r2(s.startValue),
            end_qty: r4(s.qty), book_end_value: r2(s.bookValue), new_end_value: r2(s.value), end_diff: r2(s.value - s.bookValue),
            lines: gl.map(l => ({
                txn_id: l.txn_id, detail_id: l.detail_id, doc_no: l.doc_no, doc_code: l.doc_code,
                doc_date: l.doc_date instanceof Date ? ymdLocal(l.doc_date) : String(l.doc_date).slice(0, 10),
                sys_doc_type: l.sys_doc_type, side: l.side, gl_mode: l.gl_mode, qty: r4(l.qty),
                book_value: r2(l.value), new_value: r2(l.new_value), diff: r2(l.diff),
                book_unit: l.book_unit == null ? null : r4(l.book_unit), new_unit: l.new_unit == null ? null : r4(l.new_unit), flag: l.flag,
                src_warehouse_id: l.src_warehouse_id, line_account_id: l.line_account_id, ref_mo_id: l.ref_mo_id, oh_diff: r2(l.oh_diff),
            })),
        });
    }
    groups.sort((a, b) => String(a.item_code).localeCompare(String(b.item_code)) || String(a.warehouse_code).localeCompare(String(b.warehouse_code)));
    const allLines = groups.flatMap(g => g.lines.filter(l => Math.abs(l.diff) >= 0.005));
    return {
        from_date: fromDate, groups,
        totals: { groups: groups.length, lines: allLines.length, diff: r2(allLines.reduce((a, l) => a + l.diff, 0)),
            end_diff: r2(groups.reduce((a, g) => a + g.end_diff, 0)) },
    };
};

// AVG + FIFO รวมเป็นผลเดียว · fifo_layers = จำนวนคงเหลือใหม่ของชั้นต้นทุน FIFO · skipped = กลุ่ม FIFO ที่ไม่คิด (เหตุผล)
const computeRecost = async (db, opts = {}) => {
    const a = await computeAvg(db, opts);
    const f = await computeFifo(db, opts.fromDate);
    const groups = [...a.groups.map(g => ({ costing: 'AVG', ...g, lines: g.lines.map(l => ({ ...l, costing: 'AVG' })) })), ...f.groups]
        .sort((x, y) => String(x.item_code).localeCompare(String(y.item_code)) || String(x.warehouse_code).localeCompare(String(y.warehouse_code)));
    const allLines = groups.flatMap(g => g.lines.filter(l => Math.abs(l.diff) >= 0.005));
    return {
        from_date: opts.fromDate, groups, fifo_layers: f.fifo_layers, skipped: f.skipped,
        totals: { groups: groups.length, lines: allLines.length, diff: r2(allLines.reduce((x, l) => x + l.diff, 0)),
            end_diff: r2(groups.reduce((x, g) => x + g.end_diff, 0)) },
    };
};

// ── FIFO (C2 ส่วนต่อ, user 2026-12-23 "ทำข้อ 1 ต่อ") ─────────────────────────────────────────────────────────────
// เล่นการตัดชั้นต้นทุนใหม่ตามลำดับวันที่ ต่อสินค้า × คลัง × ตำแหน่ง × ล็อต:
//   จำนวนตั้งต้นของทุกชั้น (ไม่ถูกยกเลิก) = รับ - การตัดที่ยังไม่ถูกคืนของเอกสารที่ลงวันที่ก่อน fromDate
//   ชั้นที่ลงวันที่ก่อน fromDate พร้อมใช้ตั้งแต่ต้น · ชั้นในช่วงพร้อมใช้ ณ วันที่ชั้น/เวลาที่โพสต์ของเอกสารต้นทาง
//   จ่ายออกในช่วงตัดชั้นเรียงตาม วันที่ชั้น → id (แบบเดียวกับตอนโพสต์) · มูลค่าใหม่ = Σ จำนวนที่ตัด × ต้นทุนชั้น
// ผลตอนโพสต์ (imRecostController): ตั้งจำนวนคงเหลือของแต่ละชั้นเป็นค่าที่เล่นได้ (fifo_layers) แล้วคิดยอดคงเหลือใหม่
//   ไม่แก้ประวัติการตัดชั้น (im_stock_layer_consumption) ของเอกสารเดิม
// ข้ามทั้งกลุ่มสินค้า × คลัง (แจ้งใน skipped) เมื่อ: มีการโอน / คืนสินค้าฝากขาย / ใบปรับมูลค่า ปันต้นทุนแฝง ในช่วง ·
//   ชั้นไม่พอให้ตัด · จำนวนคงเหลือที่เล่นได้ไม่ตรงกับปัจจุบัน · มีใบคำนวณใหม่ FIFO ที่โพสต์แล้วและเริ่มคำนวณหลังวันที่นี้
// เอกสารที่ยกเลิกไม่นำมาเล่น (ชั้นที่สร้างถูกยกเลิก การตัดถูกคืน)
const FIFO_SKIP_TYPES = { '70': 'TRANSFER', '16': 'CONSIGN_RETURN', '75': 'COST_ADJ', '76': 'LANDED_COST' };

const computeFifo = async (db, fromDate) => {
    const rows = (await db.query(`
        SELECT t.id AS txn_id, t.doc_no, t.doc_date, COALESCE(t.posted_at, t.updated_at, t.created_at) AS seq_at, t.warehouse_id, t.to_warehouse_id,
               d.sys_doc_type, d.doc_code, dt.id AS detail_id, dt.line_no, dt.item_id, dt.qty, dt.total_value_lc AS value,
               dt.location_id, dt.lot_no, dt.gl_mode, dt.gl_account_id, t.ref_mo_id
          FROM im_transaction t JOIN sa_module_document d ON d.id = t.doc_id
          JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
          JOIN im_item i ON i.id = dt.item_id AND i.costing_method = 'FIFO'
         WHERE t.status IN ('Posted', 'Received', 'Delivered') AND t.doc_date >= $1::date AND d.sys_doc_type <> '79'
         ORDER BY t.doc_date, seq_at, t.id, dt.line_no`, [fromDate])).rows;
    const empty = { groups: [], fifo_layers: [], skipped: [] };
    if (!rows.length) return empty;
    const prev = await prevAdjustments(db, fromDate); // ผลของใบคำนวณใหม่ที่โพสต์แล้วอยู่ในมูลค่าที่บันทึกของบรรทัด
    const items = [...new Set(rows.map(r => r.item_id))];
    const skip = new Map(); // item|wh → reason
    const gk = (i, w) => `${i}|${w}`;
    for (const r of rows) {
        const why = FIFO_SKIP_TYPES[r.sys_doc_type];
        if (why) { skip.set(gk(r.item_id, r.warehouse_id), why); if (r.to_warehouse_id) skip.set(gk(r.item_id, r.to_warehouse_id), why); }
    }
    // ใบคำนวณใหม่ FIFO ที่โพสต์แล้วและเริ่มคำนวณหลังวันที่นี้ — การกระจายชั้นของใบนั้นไม่อยู่ในประวัติการตัด
    if ((await db.query(`SELECT to_regclass('public.im_recost_line') AS t`)).rows[0].t) {
        for (const r of (await db.query(`
            SELECT DISTINCT l.item_id, l.warehouse_id FROM im_recost_line l JOIN im_recost h ON h.id = l.header_id
             WHERE h.status = 'Posted' AND to_jsonb(l)->>'costing' = 'FIFO' AND h.from_date > $1::date`, [fromDate])).rows) skip.set(gk(r.item_id, r.warehouse_id), 'PRIOR_RECOST');
    }
    const layers = (await db.query(`
        SELECT l.id, l.item_id, l.warehouse_id, l.location_id, l.lot_no, l.layer_date, l.received_qty, l.remaining_qty, l.unit_cost, l.source_doc_id,
               COALESCE(t.posted_at, t.updated_at, t.created_at, l.created_at) AS seq_at,
               l.received_qty - COALESCE((SELECT SUM(c.qty) FROM im_stock_layer_consumption c JOIN im_transaction ct ON ct.id = c.header_id
                                           WHERE c.layer_id = l.id AND c.reversed_date IS NULL AND ct.doc_date < $1::date), 0) AS start_qty
          FROM im_stock_layer l LEFT JOIN im_transaction t ON t.id = l.source_doc_id AND l.source_doc_type <> 'OPBAL'
         WHERE l.item_id = ANY($2::int[]) AND l.voided_date IS NULL AND l.serial_no IS NULL`, [fromDate, items])).rows;
    const keyOf = (o) => `${o.item_id}|${o.warehouse_id}|${o.location_id || 0}|${o.lot_no || ''}`;
    const avail = new Map(); // key → [{layer, qty}]
    const pending = []; // ชั้นในช่วง: เพิ่มเมื่อถึงเวลา
    for (const l of layers) {
        l.start_qty = Number(l.start_qty) || 0; l.unit_cost = Number(l.unit_cost) || 0;
        l.date = ymdLocal(l.layer_date); l.seq = new Date(l.seq_at).getTime();
        l.qty = l.date < fromDate ? l.start_qty : 0;
        if (l.date >= fromDate) pending.push(l);
        if (!avail.has(keyOf(l))) avail.set(keyOf(l), []);
        avail.get(keyOf(l)).push(l);
    }
    pending.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.seq - b.seq || a.id - b.id));
    let pi = 0;
    const lines = [];
    for (const r of rows) {
        const date = ymdLocal(r.doc_date), seq = new Date(r.seq_at).getTime();
        while (pi < pending.length && (pending[pi].date < date || (pending[pi].date === date && pending[pi].seq <= seq))) { pending[pi].qty = pending[pi].start_qty; pi++; }
        const g = gk(r.item_id, r.warehouse_id);
        const qty = Number(r.qty) || 0, value = (Number(r.value) || 0) + (prev.lineAdj.get(`${r.detail_id}|MAIN`) || 0);
        if (qty >= -EPS || skip.has(g)) continue; // รับเข้า = ชั้นต้นทุน (ปล่อยเมื่อถึงเวลา) · กลุ่มที่ข้าม
        let need = -qty, newValue = 0;
        const list = (avail.get(keyOf(r)) || []).filter(l => l.qty > EPS)
            .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
        for (const l of list) {
            if (need <= EPS) break;
            const take = Math.min(l.qty, need);
            l.qty -= take; need -= take; newValue -= take * l.unit_cost;
        }
        if (need > EPS) { skip.set(g, 'SHORT_LAYERS'); continue; }
        lines.push({ ...r, qty, value, new_value: newValue });
    }
    while (pi < pending.length) { pending[pi].qty = pending[pi].start_qty; pi++; }
    // ต้องตรงกับคงเหลือปัจจุบันต่อกลุ่ม
    const byGroup = new Map();
    for (const l of layers) {
        const g = gk(l.item_id, l.warehouse_id);
        const x = byGroup.get(g) || { replay: 0, now: 0, nowValue: 0, newValue: 0 };
        x.replay += l.qty; x.now += Number(l.remaining_qty) || 0;
        x.nowValue += (Number(l.remaining_qty) || 0) * l.unit_cost; x.newValue += l.qty * l.unit_cost;
        byGroup.set(g, x);
    }
    for (const [g, x] of byGroup.entries()) if (!skip.has(g) && Math.abs(x.replay - x.now) > 0.000001) skip.set(g, 'QTY_MISMATCH');

    const groupsOut = [], fifoLayers = [];
    const meta = new Map((await db.query(`SELECT id, item_code, item_name_th, item_name_en FROM im_item WHERE id = ANY($1::int[])`, [items])).rows.map(r => [r.id, r]));
    const whIds = [...new Set([...byGroup.keys(), ...skip.keys()].map(g => Number(g.split('|')[1])))];
    const whMeta = new Map((await db.query(`SELECT id, warehouse_code, warehouse_name_th, warehouse_name_en FROM im_warehouse WHERE id = ANY($1::int[])`, [whIds])).rows.map(r => [r.id, r]));
    for (const [g, x] of byGroup.entries()) {
        if (skip.has(g)) continue;
        const [item, wh] = g.split('|').map(Number);
        const gl = lines.filter(l => l.item_id === item && Number(l.warehouse_id) === wh);
        if (!gl.some(l => Math.abs(l.new_value - l.value) >= 0.005)) continue;
        for (const l of layers) {
            if (l.item_id === item && Number(l.warehouse_id) === wh && Math.abs(l.qty - (Number(l.remaining_qty) || 0)) > 0.000001) {
                fifoLayers.push({ layer_id: l.id, item_id: item, warehouse_id: wh, location_id: l.location_id, lot_no: l.lot_no,
                    old_remaining: Number(l.remaining_qty), new_remaining: r4(l.qty), unit_cost: l.unit_cost });
            }
        }
        const it = meta.get(item) || {}, w = whMeta.get(wh) || {};
        groupsOut.push({
            item_id: item, item_code: it.item_code, item_name_th: it.item_name_th, item_name_en: it.item_name_en, costing: 'FIFO',
            warehouse_id: wh, warehouse_code: w.warehouse_code, warehouse_name_th: w.warehouse_name_th, warehouse_name_en: w.warehouse_name_en,
            start_qty: null, start_value: null, end_qty: r4(x.now), book_end_value: r2(x.nowValue), new_end_value: r2(x.newValue), end_diff: r2(x.newValue - x.nowValue),
            lines: gl.map(l => ({
                txn_id: l.txn_id, detail_id: l.detail_id, doc_no: l.doc_no, doc_code: l.doc_code, doc_date: ymdLocal(l.doc_date),
                sys_doc_type: l.sys_doc_type, side: 'MAIN', gl_mode: l.gl_mode, qty: r4(l.qty), book_value: r2(l.value), new_value: r2(l.new_value),
                diff: r2(l.new_value - l.value), book_unit: r4(l.value / l.qty), new_unit: r4(l.new_value / l.qty), flag: null,
                src_warehouse_id: wh, line_account_id: l.gl_account_id || null, ref_mo_id: l.ref_mo_id || null, oh_diff: 0, costing: 'FIFO',
            })),
        });
    }
    const skipped = [...skip.entries()].map(([g, reason]) => {
        const [item, wh] = g.split('|').map(Number);
        return { item_id: item, item_code: meta.get(item)?.item_code, warehouse_id: wh, warehouse_code: whMeta.get(wh)?.warehouse_code, reason };
    });
    return { groups: groupsOut, fifo_layers: fifoLayers, skipped };
};

// วันที่ของ pg (DATE → Date เวลาเที่ยงคืนท้องถิ่น) เป็น YYYY-MM-DD โดยไม่เลื่อนเขตเวลา
const ymdLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// เอกสารที่โพสต์ทีหลังแต่ลงวันที่ก่อนเอกสารที่โพสต์ไปแล้วของสินค้า AVG × คลังเดียวกัน (ตั้งแต่ fromDate) — ใช้แนะนำวันที่เริ่มคำนวณ
const backdatedDocs = async (db, { fromDate = '1900-01-01' } = {}) => (await db.query(`
    WITH m AS (
        SELECT t.id, t.doc_no, t.doc_date, COALESCE(t.posted_at, t.updated_at, t.created_at) AS seq_at, dt.item_id, t.warehouse_id AS wh,
               t.backdate_confirmed_by
          FROM im_transaction t
          JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
          JOIN im_item i ON i.id = dt.item_id AND i.costing_method = 'AVG'
         WHERE t.status IN ('Posted', 'Received', 'Delivered') AND t.doc_date >= $1::date)
    SELECT a.id, a.doc_no, to_char(a.doc_date, 'YYYY-MM-DD') AS doc_date, a.backdate_confirmed_by, COUNT(DISTINCT b.id)::int AS later_count
      FROM m a JOIN m b ON b.item_id = a.item_id AND b.wh = a.wh AND b.doc_date > a.doc_date AND b.seq_at < a.seq_at
     GROUP BY a.id, a.doc_no, a.doc_date, a.backdate_confirmed_by
     ORDER BY a.doc_date, a.doc_no`, [fromDate])).rows;

module.exports = { computeRecost, backdatedDocs };
