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
// ข้อจำกัดที่ยังไม่คิดตาม: ใบสั่งผลิตแบบต้นทุนมาตรฐาน / เบิกอัตโนมัติตามสูตร (Backflush) และใบปรับมูลค่าแบบกำหนดต้นทุนต่อหน่วย ใช้มูลค่าตามที่บันทึก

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
        const ok = h.costing_method !== 'STANDARD' && h.issue_method !== 'BACKFLUSH' && Number(h.total_planned) > 0;
        const oh = h.costing_mode === 'ROUTING' ? 0 : (Number(h.overhead_percent) || 0) / 100;
        out.set(h.id, { ok, factor: (1 + oh) / (Number(h.total_planned) || 1), ohShare: oh / (1 + oh), issues: [] });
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

// fromDate: 'YYYY-MM-DD' · itemIds / warehouseIds: จำกัดขอบเขต (ไม่ส่ง = ทุกสินค้า AVG / ทุกคลัง)
const computeRecost = async (db, { fromDate, itemIds = null, warehouseIds = null } = {}) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || ''))) throw Object.assign(new Error('กรุณาระบุวันที่เริ่มคำนวณ'), { status: 400 });
    const moves = await movements(db, fromDate, { itemIds });
    const items = [...new Set(moves.map(m => m.item_id))];
    if (!items.length) return { from_date: fromDate, groups: [], totals: { lines: 0, diff: 0 } };
    const base = await baseline(db, fromDate, items);
    const prev = await prevAdjustments(db, fromDate);
    const mos = await moContext(db, [...new Set(moves.filter(m => m.sys_doc_type === '95' && m.ref_mo_id && !m.is_reversal).map(m => m.ref_mo_id))]);
    const newMatOfDetail = new Map(); // detail_id ของใบเบิกผลิตในช่วง → มูลค่าวัตถุดิบใหม่ (บวก)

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
            const dUnit = (newMat - bookMat) * mo.factor;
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
