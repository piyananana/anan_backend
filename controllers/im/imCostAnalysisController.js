// controllers/im/imCostAnalysisController.js — วิเคราะห์ต้นทุนสินค้า ระยะ A (user 2026-12-22, project_inventory_costing_design)
// อ่านอย่างเดียว ไม่เปลี่ยนตัวเลขใด ๆ
//
// A1  GET /im/cost_recon?as_of_date[&account_ids]  กระทบยอดสต็อกกับบัญชีสินค้าคงเหลือใน GL ณ วันที่
//   ฝั่งสต็อก: รายการเคลื่อนไหวที่มีผลถึงวันที่ (เอกสาร IM + ฝั่งรับของการโอน + ยอดยกมานำเข้า) ผูกบัญชีสต็อก
//     คลัง → สินค้า → หมวดสินค้า → ประเภทเอกสาร IM → ค่าตั้งต้นของบริษัท (ลำดับเดียวกับ resolveInventoryAccount ตอน Post)
//     โหมดบัญชีของบรรทัด = gl_mode ที่บันทึกตอน Post (ไม่มี = สินค้า → หมวด → คลัง → ค่าตั้งต้นของบริษัท)
//   ฝั่ง GL: รายการบัญชีที่ Post แล้ว วันที่เอกสาร ≤ วันที่ ในบัญชีสต็อกทุกบัญชีที่ตั้งไว้ (คลัง/สินค้า/หมวด/ประเภทเอกสาร/บริษัท)
//     แต่ละรายการ GL ผูกกลับเอกสาร IM: gl_entry_id / void_gl_entry_id ของ IM หรือของใบ AP/AR ที่ IM สร้าง
//     · รายการปิดงวด Periodic (im_period_closing) · ที่เหลือ = GL ที่ไม่ได้มาจากเอกสารสินค้า (ยกมา BF, JV, AP ลงบัญชีสต็อกตรง)
//   สะพาน (ต่อบัญชี, รวมกันเท่าผลต่างพอดี): GL − สต็อก =
//       Σ(GL − สต็อก) ของเอกสาร Perpetual            ← ผลต่างรายเอกสาร (ควรเป็น 0)
//     − มูลค่ายอดยกมานำเข้าโหมด Perpetual              ← นำเข้าไม่ลง GL (ต้องตั้งยอดยกมาใน GL เอง)
//     − มูลค่าสต็อก Periodic                           ← สต็อก Periodic เข้า GL เฉพาะตอนปิดงวด
//     + รายการปิดงวด Periodic
//     + GL ของเอกสาร Periodic ที่ลงบัญชีนี้ (บัญชีนี้ถูกตั้งเป็นบัญชีสต็อก และเป็นบัญชีซื้อของ Periodic ด้วย)
//     + GL ที่ไม่ได้มาจากเอกสารสินค้า
//   docs: รายการประกอบของแต่ละส่วน (เอกสารที่ผลต่างไม่เป็น 0, รายการ GL อื่น, ชุดยอดยกมา, รายการปิดงวด) สูงสุด 3,000 แถว
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { IM_EFFECTIVE_TX } = require('./imEffectiveTxSql');
const { ensureOpeningTables, ints } = require('../../utils/imReportFilter');
const { fetchDefaultMode } = require('../../utils/imAccountingMode');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DOC_LIMIT = 3000;

// บัญชีสต็อกที่ตั้งไว้ทุกระดับ
const INV_ACCOUNTS_SQL = `
    SELECT inventory_account_id AS id FROM im_warehouse WHERE inventory_account_id IS NOT NULL
    UNION SELECT inventory_account_id FROM im_item WHERE inventory_account_id IS NOT NULL
    UNION SELECT inventory_account_id FROM im_item_category WHERE inventory_account_id IS NOT NULL
    UNION SELECT inventory_account_id FROM im_gl_account_setup WHERE inventory_account_id IS NOT NULL
    UNION SELECT inventory_account_id FROM im_accounting_setting WHERE inventory_account_id IS NOT NULL`;

const fetchCostRecon = async (req, res) => {
    const q = req.query;
    const asOf = `${q.as_of_date || ''}`.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return res.status(400).json({ message: 'ต้องระบุวันที่' });
    const accFilter = ints(q.account_ids);
    try {
        const db = req.dbPool;
        await ensureOpeningTables(db);
        const defMode = await fetchDefaultMode(db);
        const company = (await db.query(`SELECT inventory_account_id FROM im_accounting_setting ORDER BY id LIMIT 1`).catch(() => ({ rows: [] }))).rows[0] || {};

        // ── ฝั่งสต็อก: ต่อ (บัญชี × เอกสาร/ชุดยอดยกมา × โหมด)
        const stock = (await db.query(`
            WITH mv AS (
                SELECT t.id AS txn_id, t.is_reversal, NULL::int AS batch_id, t.doc_no, t.eff_date, md.doc_code, md.sys_doc_type,
                       t.warehouse_id AS wh, dt.item_id, dt.total_value_lc * t.sign AS value, dt.gl_mode AS line_mode
                  FROM ${IM_EFFECTIVE_TX} t
                  JOIN sa_module_document md ON md.id = t.doc_id
                  JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
                 WHERE t.eff_date <= $1::date
                UNION ALL
                SELECT t.id, t.is_reversal, NULL, t.doc_no, t.eff_date, md.doc_code, md.sys_doc_type,
                       t.to_warehouse_id, dt.item_id, -dt.total_value_lc * t.sign, dt.to_gl_mode
                  FROM ${IM_EFFECTIVE_TX} t
                  JOIN sa_module_document md ON md.id = t.doc_id
                  JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
                 WHERE t.eff_date <= $1::date AND md.sys_doc_type = '70' AND t.to_warehouse_id IS NOT NULL
                UNION ALL
                SELECT NULL, FALSE, b.id, 'OB-' || LPAD(b.id::text, 6, '0'), b.import_date, NULL, 'OB',
                       od.warehouse_id, od.item_id, ROUND(od.qty * od.unit_cost, 2), NULL
                  FROM im_opening_balance_batch b
                  JOIN im_opening_balance_batch_detail od ON od.batch_id = b.id
                 WHERE b.reversed_at IS NULL AND od.replaced_by_batch_id IS NULL AND b.import_date <= $1::date)
            SELECT COALESCE(w.inventory_account_id, i.inventory_account_id, c.inventory_account_id, s.inventory_account_id, $2::int) AS account_id,
                   COALESCE(mv.line_mode, i.accounting_mode, c.accounting_mode, w.accounting_mode, $3) AS mode,
                   mv.txn_id, mv.is_reversal, mv.batch_id, mv.doc_no, mv.eff_date::text AS doc_date, mv.doc_code, mv.sys_doc_type,
                   SUM(mv.value) AS value
              FROM mv
              LEFT JOIN im_item i ON i.id = mv.item_id
              LEFT JOIN im_item_category c ON c.id = i.category_id
              LEFT JOIN im_warehouse w ON w.id = mv.wh
              LEFT JOIN im_gl_account_setup s ON s.doc_code = mv.doc_code
             GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9`, [asOf, company.inventory_account_id || null, defMode])).rows;

        // ── ฝั่ง GL: รายการในบัญชีสต็อก + ผูกกลับเอกสาร IM
        const gl = (await db.query(`
            WITH acc AS (${INV_ACCOUNTS_SQL}),
            link AS (
                SELECT t.gl_entry_id AS h, t.id AS txn_id, FALSE AS rev FROM im_transaction t WHERE t.gl_entry_id IS NOT NULL
                UNION ALL SELECT t.void_gl_entry_id, t.id, TRUE FROM im_transaction t WHERE t.void_gl_entry_id IS NOT NULL
                UNION ALL SELECT a.gl_entry_id, t.id, FALSE FROM im_transaction t JOIN ap_transaction a ON a.id = t.linked_ap_transaction_id WHERE a.gl_entry_id IS NOT NULL
                UNION ALL SELECT a.void_gl_entry_id, t.id, TRUE FROM im_transaction t JOIN ap_transaction a ON a.id = t.linked_ap_transaction_id WHERE a.void_gl_entry_id IS NOT NULL
                UNION ALL SELECT a.gl_entry_id, t.id, FALSE FROM im_transaction t JOIN ar_transaction a ON a.id = t.linked_ar_transaction_id WHERE a.gl_entry_id IS NOT NULL
                UNION ALL SELECT a.void_gl_entry_id, t.id, TRUE FROM im_transaction t JOIN ar_transaction a ON a.id = t.linked_ar_transaction_id WHERE a.void_gl_entry_id IS NOT NULL),
            lk AS (SELECT DISTINCT ON (h) h, txn_id, rev FROM link ORDER BY h, rev)
            SELECT d.account_id, h.id AS gl_id, h.doc_no AS gl_doc_no, h.doc_date::text AS doc_date, h.ref_doc_no, md.doc_code AS gl_doc_code,
                   lk.txn_id, lk.rev, (pc.id IS NOT NULL) AS is_closing, SUM(d.debit_lc - d.credit_lc) AS amount
              FROM gl_entry_detail d
              JOIN gl_entry_header h ON h.id = d.header_id
              LEFT JOIN sa_module_document md ON md.id = h.doc_id
              LEFT JOIN lk ON lk.h = h.id
              LEFT JOIN im_period_closing pc ON pc.gl_entry_id = h.id
             WHERE h.status = 'Posted' AND h.doc_date <= $1::date AND d.account_id IN (SELECT id FROM acc)
             GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9`, [asOf])).rows;

        // ── รวมต่อบัญชี
        const A = new Map();
        const acc = (id) => {
            const k = id ?? 0;
            if (!A.has(k)) A.set(k, { account_id: id, stock: 0, stock_perpetual: 0, stock_periodic: 0, gl: 0,
                doc_diff: 0, opening_perpetual: 0, periodic_stock: 0, closing_gl: 0, periodic_gl: 0, other_gl: 0, docs: new Map() });
            return A.get(k);
        };
        const docKey = (txn, rev) => `${txn}|${rev ? 1 : 0}`;
        // เอกสารที่มีบรรทัด Periodic (ทุกบัญชี) — GL ของเอกสารเหล่านี้ลงบัญชีซื้อ ไม่ใช่บัญชีสต็อกของบรรทัด
        const periodicTxn = new Set(stock.filter((s) => s.mode === 'PERIODIC' && s.txn_id).map((s) => docKey(s.txn_id, s.is_reversal)));
        for (const s of stock) {
            const a = acc(s.account_id);
            const v = Number(s.value) || 0;
            a.stock += v;
            if (s.mode === 'PERIODIC') { a.stock_periodic += v; a.periodic_stock += v; continue; }
            a.stock_perpetual += v;
            if (s.batch_id) { a.opening_perpetual += v; a.docs.set(`OB${s.batch_id}`, { kind: 'opening', doc_no: s.doc_no, doc_date: s.doc_date, stock: v, gl: 0 }); continue; }
            const k = docKey(s.txn_id, s.is_reversal);
            const d = a.docs.get(k) || { kind: 'doc', txn_id: s.txn_id, doc_no: s.doc_no + (s.is_reversal ? ' (VOID)' : ''), doc_date: s.doc_date,
                doc_code: s.doc_code, sys_doc_type: s.sys_doc_type, stock: 0, gl: 0, gl_doc_no: null };
            d.stock += v;
            a.docs.set(k, d);
        }
        for (const g of gl) {
            const a = acc(g.account_id);
            const v = Number(g.amount) || 0;
            a.gl += v;
            if (g.is_closing) { a.closing_gl += v; a.docs.set(`GC${g.gl_id}`, { kind: 'closing', gl_doc_no: g.gl_doc_no, doc_no: g.gl_doc_no, doc_date: g.doc_date, stock: 0, gl: v }); continue; }
            if (g.txn_id) {
                const k = docKey(g.txn_id, g.rev);
                const d = a.docs.get(k);
                if (d && d.kind === 'doc') { d.gl += v; d.gl_doc_no = d.gl_doc_no ? `${d.gl_doc_no}, ${g.gl_doc_no}` : g.gl_doc_no; continue; }
                if (periodicTxn.has(k)) {
                    a.periodic_gl += v;
                    const p = a.docs.get(`P${k}`) || { kind: 'periodic_gl', txn_id: g.txn_id, doc_no: g.ref_doc_no || g.gl_doc_no, doc_date: g.doc_date, stock: 0, gl: 0, gl_doc_no: g.gl_doc_no };
                    p.gl += v;
                    a.docs.set(`P${k}`, p);
                    continue;
                }
                // เอกสาร IM ที่บรรทัดเป็น Periodic แต่มี GL เข้าบัญชีสต็อก (เช่น โอนข้ามโหมด) หรือบัญชีสต็อกต่างจากที่ระบบคาด
                a.docs.set(k, { kind: 'doc', txn_id: g.txn_id, doc_no: g.ref_doc_no || g.gl_doc_no, doc_date: g.doc_date, stock: 0, gl: v, gl_doc_no: g.gl_doc_no, mismatch: true });
                continue;
            }
            a.other_gl += v;
            a.docs.set(`GO${g.gl_id}`, { kind: 'other_gl', gl_doc_no: g.gl_doc_no, doc_no: g.gl_doc_no, doc_date: g.doc_date, ref_doc_no: g.ref_doc_no,
                gl_doc_code: g.gl_doc_code, stock: 0, gl: v });
        }

        // ── ชื่อบัญชี + ผลต่างรายเอกสาร + จำกัดรายการ
        const ids = [...A.values()].map((a) => a.account_id).filter(Boolean);
        const names = ids.length ? (await db.query(`SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [ids])).rows : [];
        const nm = new Map(names.map((n) => [n.id, n]));
        // เอกสาร Periodic ที่ไม่มี GL ในบัญชีสต็อกถูกตัดออกตั้งแต่ต้น (ไม่อยู่ใน docs) — ผลต่างรายเอกสารคิดเฉพาะ Perpetual
        const accounts = [], docs = [];
        let truncated = false;
        for (const a of A.values()) {
            if (accFilter.length && !accFilter.includes(a.account_id)) continue;
            let docDiff = 0;
            const list = [];
            for (const d of a.docs.values()) {
                if (d.kind === 'doc') {
                    const diff = d.gl - d.stock;
                    docDiff += diff;
                    if (Math.abs(diff) < 0.005) continue;
                }
                list.push({ ...d, account_id: a.account_id, stock: r2(d.stock), gl: r2(d.gl), diff: r2(d.gl - d.stock) });
            }
            a.doc_diff = docDiff;
            const n = nm.get(a.account_id) || {};
            const row = {
                account_id: a.account_id, account_code: n.account_code || null, account_name_thai: n.account_name_thai || null, account_name_eng: n.account_name_eng || null,
                stock: r2(a.stock), stock_perpetual: r2(a.stock_perpetual), stock_periodic: r2(a.stock_periodic), gl: r2(a.gl), diff: r2(a.gl - a.stock),
                doc_diff: r2(a.doc_diff), opening_perpetual: r2(-a.opening_perpetual), periodic_stock: r2(-a.periodic_stock), closing_gl: r2(a.closing_gl), periodic_gl: r2(a.periodic_gl), other_gl: r2(a.other_gl),
            };
            if (Math.abs(row.stock) < 0.005 && Math.abs(row.gl) < 0.005 && list.length === 0) continue;
            accounts.push(row);
            list.sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff));
            for (const d of list) { if (docs.length >= DOC_LIMIT) { truncated = true; break; } docs.push(d); }
        }
        accounts.sort((x, y) => `${x.account_code ?? 'zzz'}`.localeCompare(`${y.account_code ?? 'zzz'}`));

        // ปิดงวด Periodic ล่าสุด ณ วันที่ (ข้อมูลประกอบ)
        const lastClose = (await db.query(`
            SELECT p.period_name, p.period_end_date::text AS end_date FROM im_period_closing pc JOIN gl_posting_period p ON p.id = pc.period_id
             WHERE pc.status = 'Posted' AND p.period_end_date <= $1::date ORDER BY p.period_end_date DESC LIMIT 1`, [asOf]).catch(() => ({ rows: [] }))).rows[0] || null;
        res.json({ as_of: asOf, default_mode: defMode, last_closing: lastClose, truncated, accounts, docs });
    } catch (err) {
        console.error('cost_recon:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};


// A2  GET /im/cost_variance?date_from&date_to  ที่มาของยอดในบัญชีผลต่างต้นทุน
//   บัญชีผลต่าง = variance_account_id ที่ตั้งไว้ที่ประเภทเอกสาร IM / หมวดสินค้า / ประเภทเอกสารใบสั่งผลิต
//   หนึ่งแถวต่อ (รายการ GL × บัญชี) ที่ Post แล้วในช่วงวันที่ ผูกกลับเอกสาร IM (ของ IM เอง หรือใบ AP/AR ที่ IM สร้าง)
//   ที่มา (source):
//     invoice    ราคาใบแจ้งหนี้ต่างจากใบรับ — ใบตั้งหนี้ AP ของใบรับ '10' / '12'
//     cn_dn      ส่งคืน / ส่วนลดรับ / เพิ่มหนี้ภายหลัง — IM '15' '20' '25'
//     standard   รับสินค้าที่ต้นทุนมาตรฐานต่างจากราคาซื้อ — IM '10' '11' '12' '14' (รายการของ IM เอง หรือ AP ของ '11' '14')
//     production ผลต่างการผลิต — IM '90' '95' หรือรายการปิดใบสั่งผลิต
//     count      ตรวจนับ — IM '80'
//     other_doc  เอกสาร IM อื่น · manual = รายการ GL ที่ไม่ได้มาจากเอกสารสินค้า (JV ฯลฯ)
//   ยอด = เดบิต − เครดิต (บวก = ต้นทุนเพิ่ม/ค่าใช้จ่าย, ลบ = ต้นทุนลด)
const VARIANCE_SOURCES = ['invoice', 'cn_dn', 'standard', 'production', 'count', 'other_doc', 'manual'];
const fetchCostVariance = async (req, res) => {
    const q = req.query;
    const from = `${q.date_from || ''}`.slice(0, 10), to = `${q.date_to || ''}`.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    try {
        const db = req.dbPool;
        const hasMo = (await db.query(`SELECT to_regclass('public.mo_gl_account_setup') IS NOT NULL AS a, to_regclass('public.mo_header') IS NOT NULL AS b`)).rows[0];
        const rows = (await db.query(`
            WITH va AS (
                SELECT variance_account_id AS id FROM im_gl_account_setup WHERE variance_account_id IS NOT NULL
                UNION SELECT variance_account_id FROM im_item_category WHERE variance_account_id IS NOT NULL
                ${hasMo.a ? 'UNION SELECT variance_account_id FROM mo_gl_account_setup WHERE variance_account_id IS NOT NULL' : ''}),
            link AS (
                SELECT t.gl_entry_id AS h, t.id AS txn_id, 'IM' AS via FROM im_transaction t WHERE t.gl_entry_id IS NOT NULL
                UNION ALL SELECT t.void_gl_entry_id, t.id, 'IM' FROM im_transaction t WHERE t.void_gl_entry_id IS NOT NULL
                UNION ALL SELECT a.gl_entry_id, t.id, 'AP' FROM im_transaction t JOIN ap_transaction a ON a.id = t.linked_ap_transaction_id WHERE a.gl_entry_id IS NOT NULL
                UNION ALL SELECT a.void_gl_entry_id, t.id, 'AP' FROM im_transaction t JOIN ap_transaction a ON a.id = t.linked_ap_transaction_id WHERE a.void_gl_entry_id IS NOT NULL
                UNION ALL SELECT a.gl_entry_id, t.id, 'AR' FROM im_transaction t JOIN ar_transaction a ON a.id = t.linked_ar_transaction_id WHERE a.gl_entry_id IS NOT NULL),
            lk AS (SELECT DISTINCT ON (h) h, txn_id, via FROM link ORDER BY h, via)
            SELECT h.id AS gl_id, h.doc_no AS gl_doc_no, h.doc_date::text AS doc_date, h.ref_doc_no, h.description AS gl_description,
                   d.account_id, ac.account_code, ac.account_name_thai, ac.account_name_eng,
                   lk.via, t.id AS im_id, t.doc_no AS im_doc_no, md.sys_doc_type, md.doc_code,
                   t.vendor_id, COALESCE(v.vendor_code, t.vendor_code) AS vendor_code, COALESCE(v.vendor_name_th, t.vendor_name_th) AS vendor_name_th, v.vendor_name_en,
                   ${hasMo.b ? 'mo.id' : 'NULL::int'} AS mo_id, ${hasMo.b ? 'mo.doc_no' : 'NULL::text'} AS mo_doc_no,
                   SUM(d.debit_lc - d.credit_lc) AS amount
              FROM gl_entry_detail d
              JOIN gl_entry_header h ON h.id = d.header_id
              JOIN gl_account ac ON ac.id = d.account_id
              LEFT JOIN lk ON lk.h = h.id
              LEFT JOIN im_transaction t ON t.id = lk.txn_id
              LEFT JOIN sa_module_document md ON md.id = t.doc_id
              LEFT JOIN ap_vendor v ON v.id = t.vendor_id
              ${hasMo.b ? 'LEFT JOIN mo_header mo ON mo.close_gl_entry_id = h.id' : ''}
             WHERE h.status = 'Posted' AND h.doc_date BETWEEN $1::date AND $2::date AND d.account_id IN (SELECT id FROM va)
             GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20
             ORDER BY h.doc_date, h.doc_no`, [from, to])).rows;
        const sourceOf = (r) => {
            if (r.mo_id) return 'production';
            if (!r.im_id) return 'manual';
            const s = r.sys_doc_type;
            if (['15', '20', '25'].includes(s)) return 'cn_dn';
            if (['10', '12'].includes(s)) return r.via === 'AP' ? 'invoice' : 'standard';
            if (['11', '14'].includes(s)) return 'standard';
            if (['90', '95'].includes(s)) return 'production';
            if (s === '80') return 'count';
            return 'other_doc';
        };
        res.json({ rows: rows.map((r) => ({ ...r, amount: r2(r.amount), source: sourceOf(r) })) });
    } catch (err) {
        console.error('cost_variance:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

// A3  GET /im/cost_health?date_from&date_to[&threshold=20][&warehouse_ids]  ตรวจสุขภาพต้นทุน
//   รายการที่ควรตรวจ (เอกสาร Posted/Received/Delivered ในช่วงวันที่ เฉพาะสินค้าที่นับสต็อก):
//     zero_cost     จ่ายออกที่ต้นทุน 0 (ไม่ใช่ของแถม) — ต้นทุนขาย/เบิกต่ำเกินจริง
//     negative_cost ต้นทุนต่อหน่วยติดลบ ในบรรทัดเอกสาร หรือยอดคงเหลือ/ชั้นต้นทุนปัจจุบัน
//     receipt_jump  รับเข้าที่ต้นทุนต่อหน่วยต่างจากต้นทุนเฉลี่ยก่อนรับเกินเกณฑ์ % (เฉพาะเมื่อมียอดคงเหลือเดิม)
//     receipt_std   สินค้าต้นทุนมาตรฐาน: ราคาที่รับ (ราคาตามเอกสาร) ต่างจากต้นทุนมาตรฐานเกินเกณฑ์ %
//     backdated     เอกสารลงย้อนวันที่ — มีการจ่ายออกของสินค้า × คลังเดียวกันที่วันที่หลังกว่าแต่ Post ก่อน
//                   (ลำดับ Post ใช้เวลาแก้ไขล่าสุดของเอกสาร updated_at) ต้นทุนของการจ่ายนั้นอาจไม่สะท้อนเอกสารนี้
//     location_spread ยอดคงเหลือปัจจุบัน: สินค้าเดียวกันในคลังเดียวกัน ต้นทุนเฉลี่ยต่างกันระหว่างตำแหน่ง/ล็อตเกินเกณฑ์ %
//   แถว: check, severity (high / medium), วันที่, เอกสาร, สินค้า, คลัง, ค่าที่พบ, ค่าที่เทียบ, ผลกระทบโดยประมาณ (บาท)
const HEALTH_LIMIT = 2000;
const fetchCostHealth = async (req, res) => {
    const q = req.query;
    const from = `${q.date_from || ''}`.slice(0, 10), to = `${q.date_to || ''}`.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    const thr = Math.min(1000, Math.max(1, Number(q.threshold) || 20)) / 100;
    let wh = ints(q.warehouse_ids);
    try {
        const db = req.dbPool;
        // สาขา = คลังของสาขานั้น (ตัดกับคลังที่เลือก)
        const br = ints(q.branch_ids);
        if (br.length) {
            const ids = (await db.query(`SELECT id FROM im_warehouse WHERE branch_id = ANY($1::int[])`, [br])).rows.map((r) => r.id);
            wh = wh.length ? wh.filter((w) => ids.includes(w)) : ids;
            if (!wh.length) wh = [0];
        }
        const p = [from, to, thr, wh.length ? wh : null, HEALTH_LIMIT];
        const base = `
              FROM im_transaction t
              JOIN sa_module_document md ON md.id = t.doc_id
              JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
              JOIN im_item i ON i.id = dt.item_id
              LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
             WHERE t.status IN ('Posted', 'Received', 'Delivered') AND t.doc_date BETWEEN $1::date AND $2::date
               AND ($4::int[] IS NULL OR t.warehouse_id = ANY($4::int[])) AND $3::numeric > 0`;
        const cols = `t.id AS im_id, t.doc_no, t.doc_date::text AS doc_date, md.sys_doc_type, md.doc_code, dt.item_id, i.item_code, i.item_name_th, i.item_name_en,
                       i.costing_method, t.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, dt.lot_no`;
        const rows = [];
        const run = async (check, severity, sql) => { for (const r of (await db.query(sql, p)).rows) rows.push({ check, severity, ...r }); };
        await run('zero_cost', 'high', `
            SELECT ${cols}, ABS(dt.qty) AS qty, dt.unit_cost AS found, dt.balance_avg_cost_before AS compare,
                   ROUND(ABS(dt.qty) * COALESCE(NULLIF(dt.balance_avg_cost_before, 0), i.standard_cost, 0), 2) AS impact
            ${base} AND dt.qty < 0 AND COALESCE(dt.unit_cost, 0) = 0 AND NOT COALESCE(dt.is_free, FALSE)
             ORDER BY t.doc_date LIMIT $5`);
        await run('negative_cost', 'high', `
            SELECT ${cols}, dt.qty, dt.unit_cost AS found, NULL::numeric AS compare, ROUND(ABS(dt.qty * dt.unit_cost), 2) AS impact
            ${base} AND dt.unit_cost < 0 ORDER BY t.doc_date LIMIT $5`);
        await run('negative_cost', 'high', `
            SELECT NULL::int AS im_id, NULL AS doc_no, NULL AS doc_date, NULL AS sys_doc_type, NULL AS doc_code, b.item_id, i.item_code, i.item_name_th, i.item_name_en,
                   i.costing_method, b.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, b.lot_no,
                   b.qty_on_hand AS qty, b.avg_unit_cost AS found, NULL::numeric AS compare, ROUND(ABS(b.qty_on_hand * b.avg_unit_cost), 2) AS impact
              FROM im_stock_balance b JOIN im_item i ON i.id = b.item_id LEFT JOIN im_warehouse w ON w.id = b.warehouse_id
             WHERE b.avg_unit_cost < 0 AND ($4::int[] IS NULL OR b.warehouse_id = ANY($4::int[])) AND $1::date <= $2::date AND $3::numeric > 0 LIMIT $5`);
        await run('receipt_jump', 'medium', `
            SELECT ${cols}, dt.qty, dt.unit_cost AS found, dt.balance_avg_cost_before AS compare,
                   ROUND(dt.qty * (dt.unit_cost - dt.balance_avg_cost_before), 2) AS impact
            ${base} AND dt.qty > 0 AND COALESCE(dt.balance_qty_before, 0) > 0 AND dt.balance_avg_cost_before > 0 AND i.costing_method <> 'STANDARD'
               AND ABS(dt.unit_cost / dt.balance_avg_cost_before - 1) > $3
             ORDER BY ABS(dt.unit_cost / dt.balance_avg_cost_before - 1) DESC LIMIT $5`);
        await run('receipt_std', 'medium', `
            SELECT ${cols}, dt.qty, ROUND(COALESCE(NULLIF(dt.billed_unit_cost, 0), dt.unit_cost_fc * COALESCE(t.exchange_rate, 1), dt.unit_cost), 4) AS found,
                   i.standard_cost AS compare,
                   ROUND(dt.qty * (COALESCE(NULLIF(dt.billed_unit_cost, 0), dt.unit_cost_fc * COALESCE(t.exchange_rate, 1), dt.unit_cost) - i.standard_cost), 2) AS impact
            ${base} AND dt.qty > 0 AND i.costing_method = 'STANDARD' AND i.standard_cost > 0 AND md.sys_doc_type IN ('10', '11', '12', '14')
               AND ABS(COALESCE(NULLIF(dt.billed_unit_cost, 0), dt.unit_cost_fc * COALESCE(t.exchange_rate, 1), dt.unit_cost) / i.standard_cost - 1) > $3
             LIMIT $5`);
        await run('backdated', 'medium', `
            SELECT ${cols}, dt.qty, NULL::numeric AS found, NULL::numeric AS compare, NULL::numeric AS impact,
                   x.doc_no AS later_doc_no, x.doc_date::text AS later_doc_date, x.n AS later_count
              FROM im_transaction t
              JOIN sa_module_document md ON md.id = t.doc_id
              JOIN im_transaction_detail dt ON dt.header_id = t.id AND NOT COALESCE(dt.is_non_stock, FALSE)
              JOIN im_item i ON i.id = dt.item_id
              LEFT JOIN im_warehouse w ON w.id = t.warehouse_id
              CROSS JOIN LATERAL (
                  SELECT MIN(t2.doc_no) AS doc_no, MIN(t2.doc_date) AS doc_date, COUNT(DISTINCT t2.id) AS n
                    FROM im_transaction t2 JOIN im_transaction_detail d2 ON d2.header_id = t2.id
                   WHERE t2.status IN ('Posted', 'Received', 'Delivered') AND t2.id <> t.id AND d2.item_id = dt.item_id AND t2.warehouse_id = t.warehouse_id
                     AND d2.qty < 0 AND t2.doc_date > t.doc_date AND t2.updated_at < t.updated_at) x
             WHERE t.status IN ('Posted', 'Received', 'Delivered') AND t.doc_date BETWEEN $1::date AND $2::date
               AND ($4::int[] IS NULL OR t.warehouse_id = ANY($4::int[])) AND x.n > 0 AND $3::numeric > 0
             ORDER BY t.doc_date LIMIT $5`);
        await run('location_spread', 'medium', `
            SELECT NULL::int AS im_id, NULL AS doc_no, NULL AS doc_date, NULL AS sys_doc_type, NULL AS doc_code, s.item_id, i.item_code, i.item_name_th, i.item_name_en,
                   i.costing_method, s.warehouse_id, w.warehouse_code, w.warehouse_name_th, w.warehouse_name_en, NULL AS lot_no,
                   s.qty, s.max_cost AS found, s.min_cost AS compare, ROUND(s.value - s.qty * s.min_cost, 2) AS impact, s.n AS rows_count
              FROM (SELECT item_id, warehouse_id, SUM(qty_on_hand) AS qty, SUM(qty_on_hand * avg_unit_cost) AS value,
                           MAX(avg_unit_cost) AS max_cost, MIN(avg_unit_cost) AS min_cost, COUNT(*) AS n
                      FROM im_stock_balance WHERE qty_on_hand > 0 AND ($4::int[] IS NULL OR warehouse_id = ANY($4::int[]))
                     GROUP BY 1, 2 HAVING COUNT(*) > 1) s
              JOIN im_item i ON i.id = s.item_id LEFT JOIN im_warehouse w ON w.id = s.warehouse_id
             WHERE i.costing_method IN ('AVG', 'STANDARD') AND s.min_cost > 0 AND s.max_cost / s.min_cost - 1 > $3 AND $1::date <= $2::date
             ORDER BY s.max_cost / s.min_cost DESC LIMIT $5`);
        res.json({ threshold_pct: thr * 100, limit: HEALTH_LIMIT, rows: rows.map((r) => ({ ...r, impact: r.impact == null ? null : r2(r.impact) })) });
    } catch (err) {
        console.error('cost_health:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchCostRecon, fetchCostVariance, fetchCostHealth, VARIANCE_SOURCES };
