// controllers/po/poVendorScorecardController.js — คะแนนผู้ขาย (user 2026-12-21 รายงานวิเคราะห์การจัดซื้อ ระยะ 3 ขั้นที่ 4)
//
// GET /po/vendor_scorecard?date_from&date_to[&by_quarter=1] + ตัวกรองผู้ขายมาตรฐาน AP (vendor_ids, กลุ่ม, ช่วงรหัส, สาขา, สกุลเงิน)
//   คืนตัวเลขดิบต่อ ผู้ขาย × ช่วง (ไตรมาส หรือ '' = ทั้งช่วง) — หน้าจอคิดคะแนนเองตามน้ำหนัก จึงรวมเป็นกลุ่มผู้ขายได้ถูกต้อง
//   ① ส่งตรงเวลา / ② ส่งครบ — บรรทัด PO ที่อนุมัติแล้ว วันที่ PO ในช่วง (สูตรเดียวกับรายงานการส่งมอบของผู้ขาย queryLines)
//        done = รับครบ/รับเกิน/ปิดก่อนครบ · complete = รับครบ/รับเกิน · otd_n = มีกำหนดส่ง และจบแล้วหรือเลยกำหนด · otd_ok = รับครบภายในกำหนด
//   ③ คุณภาพ — ใบรับจากผู้ขายในช่วง (สูตรเดียวกับรายงานผลการตรวจรับ queryLines): มูลค่าไม่ผ่าน · ใบรับ/ใบที่ตรวจแล้ว
//        + ส่งคืนสินค้า (IM '15' / AP '55') ตามกลุ่มสาเหตุของเหตุผล: กลุ่ม "การสั่งซื้อของเรา" (order) ไม่นับเป็นความผิดผู้ขาย
//          ส่งคืนที่ไม่ได้ระบุเหตุผลนับเป็นของผู้ขาย (ret_vendor) และแยกยอดไว้ (ret_noreason) ให้เห็น
//        ฐาน = ยอดซื้อสุทธิ (purch_net: บรรทัดซื้อ ไม่รวมเพิ่มหนี้)
//   ④ ราคา — สินค้าที่ซื้อจากผู้ขายตั้งแต่ 2 รายในช่วงเดียวกัน: ราคาเฉลี่ยของผู้ขาย เทียบราคาเฉลี่ยต่ำสุดของผู้ขายทุกราย (ไม่ขึ้นกับตัวกรองผู้ขาย)
//        price_best = Σ(ราคาต่ำสุด × จำนวน) · price_paid = Σ ยอดซื้อจริง ของสินค้าที่เทียบได้ → ดัชนี = best ÷ paid (100 = ถูกที่สุดเสมอ)
//        ใช้บรรทัดซื้อ sys_doc_type 10/11/12/14 ราคา = ยอดสุทธิ ÷ จำนวนหน่วยหลัก (สูตรเดียวกับรายงานแนวโน้มราคาซื้อ)
// GET/PUT /po/vendor_scorecard/setting — น้ำหนักคะแนนและเกณฑ์เกรด (ค่าของบริษัท หนึ่งแถว)
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { apReportFilters } = require('../../utils/apReportFilter');
const { ints, strs } = require('../../utils/imReportFilter');
const { ensurePurchaseLineView } = require('../../utils/purchaseLine');
const { ensurePoReturnReasonSchema } = require('../../utils/poReturnReason');
const { makeEnsureOnce } = require('../../utils/schemaOnce');
const delivery = require('./poVendorDeliveryController');
const inspection = require('./poReceivingInspectionController');

const DEFAULTS = { w_otd: 30, w_full: 25, w_quality: 30, w_price: 15, grade_a: 90, grade_b: 80, grade_c: 70, min_lines: 5 };

const ensureScorecardSetting = makeEnsureOnce([['po_scorecard_setting', 'min_lines']], async (db) => {
    await db.query(`CREATE TABLE IF NOT EXISTS po_scorecard_setting (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        w_otd NUMERIC(6,2) NOT NULL DEFAULT ${DEFAULTS.w_otd},
        w_full NUMERIC(6,2) NOT NULL DEFAULT ${DEFAULTS.w_full},
        w_quality NUMERIC(6,2) NOT NULL DEFAULT ${DEFAULTS.w_quality},
        w_price NUMERIC(6,2) NOT NULL DEFAULT ${DEFAULTS.w_price},
        grade_a NUMERIC(6,2) NOT NULL DEFAULT ${DEFAULTS.grade_a},
        grade_b NUMERIC(6,2) NOT NULL DEFAULT ${DEFAULTS.grade_b},
        grade_c NUMERIC(6,2) NOT NULL DEFAULT ${DEFAULTS.grade_c},
        min_lines INTEGER NOT NULL DEFAULT ${DEFAULTS.min_lines},
        updated_by VARCHAR(100),
        updated_at TIMESTAMP DEFAULT now())`);
});

const readSetting = async (db) => {
    await ensureScorecardSetting(db);
    const r = (await db.query(`SELECT w_otd, w_full, w_quality, w_price, grade_a, grade_b, grade_c, min_lines, updated_by,
                                      to_char(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at FROM po_scorecard_setting WHERE id = 1`)).rows[0];
    const out = { ...DEFAULTS, updated_by: null, updated_at: null };
    if (r) for (const k of Object.keys(out)) if (r[k] != null) out[k] = k.startsWith('updated') ? r[k] : Number(r[k]);
    return out;
};

const fetchSetting = async (req, res) => {
    try { res.json(await readSetting(req.dbPool)); } catch (e) { console.error('scorecard setting:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

const updateSetting = async (req, res) => {
    const b = req.body || {};
    const n = (k, min, max) => { const v = Number(b[k]); return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v * 100) / 100)) : DEFAULTS[k]; };
    const s = {
        w_otd: n('w_otd', 0, 100), w_full: n('w_full', 0, 100), w_quality: n('w_quality', 0, 100), w_price: n('w_price', 0, 100),
        grade_a: n('grade_a', 0, 100), grade_b: n('grade_b', 0, 100), grade_c: n('grade_c', 0, 100), min_lines: Math.round(n('min_lines', 0, 1000)),
    };
    if (s.w_otd + s.w_full + s.w_quality + s.w_price <= 0) return res.status(400).json({ message: 'น้ำหนักรวมต้องมากกว่า 0' });
    if (!(s.grade_a >= s.grade_b && s.grade_b >= s.grade_c)) return res.status(400).json({ message: 'เกณฑ์เกรดต้องเรียง A ≥ B ≥ C' });
    try {
        await ensureScorecardSetting(req.dbPool);
        await req.dbPool.query(`
            INSERT INTO po_scorecard_setting (id, w_otd, w_full, w_quality, w_price, grade_a, grade_b, grade_c, min_lines, updated_by, updated_at)
            VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, now())
            ON CONFLICT (id) DO UPDATE SET w_otd = $1, w_full = $2, w_quality = $3, w_price = $4, grade_a = $5, grade_b = $6, grade_c = $7,
                   min_lines = $8, updated_by = $9, updated_at = now()`,
            [s.w_otd, s.w_full, s.w_quality, s.w_price, s.grade_a, s.grade_b, s.grade_c, s.min_lines, req.headers.username || null]);
        res.json(await readSetting(req.dbPool));
    } catch (e) { console.error('scorecard setting:', e); res.status(httpStatus(e)).json({ message: e.message }); }
};

// ไตรมาสของวันที่ 'YYYY-MM-DD' → 'YYYY-Qn'
const quarterOf = (ymd) => { const s = `${ymd ?? ''}`; if (s.length < 7) return ''; return `${s.slice(0, 4)}-Q${Math.floor((Number(s.slice(5, 7)) - 1) / 3) + 1}`; };
const EPS = 0.000001;

const fetchReport = async (req, res) => {
    const q = req.query;
    if (!q.date_from || !q.date_to) return res.status(400).json({ message: 'ต้องระบุช่วงวันที่' });
    const byQ = q.by_quarter === '1';
    // ตัวกรองผู้ขายเท่านั้น (ไม่ส่งตัวกรองสินค้า/คลังต่อ — คะแนนเป็นของผู้ขายทั้งราย)
    const vq = {};
    for (const k of ['date_from', 'date_to', 'vendor_ids', 'vendor_group_id', 'vendor_types', 'vendor_code_from', 'vendor_code_to', 'branch_ids', 'branch_id', 'currency_codes', 'currency_code']) {
        if (q[k] != null && q[k] !== '') vq[k] = q[k];
    }
    try {
        const db = req.dbPool;
        const asOf = today();
        const acc = new Map(); // key vendor|bucket → ตัวเลขดิบ
        const get = (vid, bucket) => {
            const k = `${vid}|${bucket}`;
            if (!acc.has(k)) {
                acc.set(k, { vendor_id: vid, bucket, po_lines: 0, done: 0, complete: 0, otd_n: 0, otd_ok: 0, late_n: 0, late_sum: 0,
                    receipts: 0, inspected: 0, failed: 0, rej_val: 0, rec_val: 0, purch_net: 0, ret_vendor: 0, ret_ours: 0, ret_noreason: 0,
                    price_best: 0, price_paid: 0, price_items: 0, _docs: new Map() });
            }
            return acc.get(k);
        };

        // ①② การส่งมอบ
        const d = await delivery.queryLines(db, vq);
        for (const l of d.rows) {
            if (l.vendor_id == null) continue;
            const a = get(l.vendor_id, byQ ? quarterOf(l.po_date) : '');
            const ord = Number(l.qty_ordered) || 0, rec = Number(l.qty_received) || 0, ot = Number(l.qty_on_time) || 0;
            const status = rec > ord + EPS ? 'over' : rec >= ord - EPS ? 'full' : l.po_status === 'Closed' ? 'short' : 'open';
            const done = status !== 'open', complete = status === 'full' || status === 'over';
            a.po_lines++;
            if (done) a.done++;
            if (complete) a.complete++;
            if (l.promised_date && (done || asOf > l.promised_date)) {
                a.otd_n++;
                if (ot >= ord - EPS) a.otd_ok++;
                else {
                    const end = done ? (l.last_date || l.promised_date) : asOf;
                    const late = Math.round((new Date(end) - new Date(l.promised_date)) / 86400000);
                    if (late > 0) { a.late_n++; a.late_sum += late; }
                }
            }
        }

        // ③ ผลตรวจรับ
        const ins = await inspection.queryLines(db, vq);
        for (const l of ins.rows) {
            if (l.vendor_id == null) continue;
            const a = get(l.vendor_id, byQ ? quarterOf(l.doc_date) : '');
            const cost = Number(l.unit_cost_lc) || 0;
            a.rej_val += (Number(l.rejected_base) || 0) * cost;
            a.rec_val += (Number(l.qty_base) || 0) * cost;
            a._docs.set(l.im_id, l.inspection_result);
        }

        // ③ ส่งคืน + ยอดซื้อ · ④ ราคา — v_purchase_line
        await ensurePurchaseLineView(db);
        await ensurePoReturnReasonSchema(db);
        const params = [vq.date_from, vq.date_to];
        const where = [`v.doc_date BETWEEN $1::date AND $2::date`, `v.vendor_id IS NOT NULL`];
        where.push(...apReportFilters(vq, params, { t: null, v: 'vd', branch: 'v.branch_id', currency: null }));
        const cur = strs(vq.currency_codes ?? vq.currency_code);
        if (cur.length) { params.push(cur); where.push(`v.currency_id IN (SELECT id FROM cd_currency WHERE currency_code = ANY($${params.length}::text[]))`); }
        const vids = ints(vq.vendor_ids);
        if (vids.length) { params.push(vids); where.push(`v.vendor_id = ANY($${params.length}::int[])`); }
        const bucketSql = byQ ? `to_char(v.doc_date, 'YYYY') || '-Q' || to_char(v.doc_date, 'Q')` : `''`;
        const pr = await db.query(`
            SELECT v.vendor_id, ${bucketSql} AS bucket,
                   COALESCE(SUM(v.net_lc) FILTER (WHERE v.sign > 0 AND v.sys_doc_type NOT IN ('25', '35', '50')), 0) AS purch_net,
                   COALESCE(-SUM(v.net_lc) FILTER (WHERE v.sys_doc_type IN ('15', '55') AND rr.category IS DISTINCT FROM 'order'), 0) AS ret_vendor,
                   COALESCE(-SUM(v.net_lc) FILTER (WHERE v.sys_doc_type IN ('15', '55') AND rr.category = 'order'), 0) AS ret_ours,
                   COALESCE(-SUM(v.net_lc) FILTER (WHERE v.sys_doc_type IN ('15', '55') AND rr.id IS NULL), 0) AS ret_noreason
              FROM v_purchase_line v
              LEFT JOIN ap_vendor vd ON vd.id = v.vendor_id
              LEFT JOIN im_transaction rit ON rit.id = v.im_transaction_id
              LEFT JOIN ap_transaction rat ON rat.id = v.ap_transaction_id
              LEFT JOIN po_return_reason rr ON rr.id = COALESCE(rit.po_return_reason_id, rat.po_return_reason_id)
             WHERE ${where.join(' AND ')}
             GROUP BY 1, 2`, params);
        for (const r of pr.rows) {
            const a = get(r.vendor_id, r.bucket);
            a.purch_net += Number(r.purch_net); a.ret_vendor += Number(r.ret_vendor); a.ret_ours += Number(r.ret_ours); a.ret_noreason += Number(r.ret_noreason);
        }
        // ราคา: ราคาเฉลี่ยต่อ สินค้า × ผู้ขาย × ช่วง เทียบราคาต่ำสุดของช่วงนั้น (ผู้ขายทุกราย) — เก็บเฉพาะผู้ขายที่ผ่านตัวกรอง
        const pp = [vq.date_from, vq.date_to];
        // ตัวกรองผู้ขายใช้ตอนเลือกแถวผลลัพธ์เท่านั้น (ราคาต่ำสุดยังเทียบกับผู้ขายทุกราย) · ไม่กรองสาขา/สกุลเงิน
        const pw = apReportFilters(vq, pp, { t: null, v: 'vd', branch: null, currency: null });
        if (vids.length) { pp.push(vids); pw.push(`l.vendor_id = ANY($${pp.length}::int[])`); }
        const pv = await db.query(`
            WITH l AS (
                SELECT v.vendor_id, v.item_id, ${bucketSql} AS bucket, SUM(v.net_lc) AS net, SUM(v.qty_base) AS qty
                  FROM v_purchase_line v
                 WHERE v.doc_date BETWEEN $1::date AND $2::date AND v.vendor_id IS NOT NULL AND v.item_id IS NOT NULL
                   AND v.sign > 0 AND v.qty_base > 0 AND v.net_lc > 0 AND v.sys_doc_type IN ('10', '11', '12', '14')
                 GROUP BY 1, 2, 3),
            b AS (SELECT item_id, bucket, MIN(net / qty) AS best, COUNT(*) AS vendors FROM l GROUP BY 1, 2)
            SELECT l.vendor_id, l.bucket, SUM(b.best * l.qty) AS price_best, SUM(l.net) AS price_paid, COUNT(*)::int AS price_items
              FROM l JOIN b ON b.item_id = l.item_id AND b.bucket = l.bucket AND b.vendors > 1
              LEFT JOIN ap_vendor vd ON vd.id = l.vendor_id
             ${pw.length ? `WHERE ${pw.join(' AND ')}` : ''}
             GROUP BY 1, 2`, pp);
        for (const r of pv.rows) {
            const a = get(r.vendor_id, r.bucket);
            a.price_best += Number(r.price_best); a.price_paid += Number(r.price_paid); a.price_items += r.price_items;
        }

        // ข้อมูลผู้ขาย + ปัดตัวเลข
        const ids = [...new Set([...acc.values()].map((a) => a.vendor_id))];
        const vend = ids.length ? (await db.query(`
            SELECT v.id, v.vendor_code, v.vendor_name_th, v.vendor_name_en, v.vendor_group_id, g.group_code, g.group_name_thai, g.group_name_eng
              FROM ap_vendor v LEFT JOIN ap_vendor_group g ON g.id = v.vendor_group_id WHERE v.id = ANY($1::int[])`, [ids])).rows : [];
        const vmap = new Map(vend.map((v) => [v.id, v]));
        const r2 = (x) => Math.round(x * 100) / 100;
        const rows = [...acc.values()].map((a) => {
            const docs = [...a._docs.values()];
            const v = vmap.get(a.vendor_id) || {};
            const { _docs, ...rest } = a;
            return {
                ...rest, receipts: docs.length, inspected: docs.filter((x) => x != null).length, failed: docs.filter((x) => x === 'fail').length,
                rej_val: r2(a.rej_val), rec_val: r2(a.rec_val), purch_net: r2(a.purch_net), ret_vendor: r2(a.ret_vendor), ret_ours: r2(a.ret_ours),
                ret_noreason: r2(a.ret_noreason), price_best: r2(a.price_best), price_paid: r2(a.price_paid),
                vendor_code: v.vendor_code, vendor_name_th: v.vendor_name_th, vendor_name_en: v.vendor_name_en,
                vendor_group_id: v.vendor_group_id, group_code: v.group_code, group_name_thai: v.group_name_thai, group_name_eng: v.group_name_eng,
            };
        }).sort((x, y) => `${x.vendor_code}${x.bucket}`.localeCompare(`${y.vendor_code}${y.bucket}`));
        res.json({ as_of: asOf, truncated: d.truncated || ins.truncated, setting: await readSetting(db), rows });
    } catch (err) {
        console.error('vendor_scorecard:', err);
        res.status(httpStatus(err)).json({ message: err.message });
    }
};

module.exports = { fetchReport, fetchSetting, updateSetting, ensureScorecardSetting };
