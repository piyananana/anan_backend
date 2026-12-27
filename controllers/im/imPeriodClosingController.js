// controllers/im/imPeriodClosingController.js — period-end closing entry for IM Periodic stock.
// True-up per inventory account (user-approved 2026-10-30): adjusts each inventory account that holds Periodic stock
// to the stock value at period end, closes every purchases account's net movement in the period, and books the
// difference as COGS (by item/category COGS account from the subledger, residual to the company default).
// See computeClosing below and project_im_mixed_accounting_mode memory.
// IM ส่วน 4 (user-approved 2026-12-03):
//   - มูลค่า ณ สิ้นงวดคิดจาก IM_STOCK_MOVES (ชุดเดียวกับรายงานสินค้าคงเหลือ ณ วันที่) — รองรับการยกเลิกหลังสิ้นงวดและยอดยกมา
//   - รายการงวดของปีพร้อมสถานะ, ถอยการปิดงวด (เหตุผล + งวด GL เปิด + งวด IM ยังไม่ล็อก, เก็บเลขที่ไว้ใช้ซ้ำ)
//   - หลังโพสต์ปิดงวด ห้ามบันทึก/ถอย/ยกเลิกเอกสาร IM ในงวดนั้น (utils/imClosingLock.js)
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { fetchSettingRow } = require('./imAccountingSettingController');
const { getBaseCurrency } = require('../../utils/baseCurrency');
const { resolveItemModes } = require('../../utils/imAccountingMode');
const { ensureImPriceColumns } = require('../../utils/vatCalc');
const { IM_STOCK_MOVES, ensureOpeningTables } = require('../../utils/imReportFilter');
const { IM_EFFECTIVE_TX } = require('./imEffectiveTxSql');
const { logReverse, getReverseHistory } = require('../../utils/reverseLog');
const { today: todayYmd, ymd } = require('../../utils/dateUtil');

// เลขที่เอกสาร: ตัวสร้างกลาง ข้ามเลขที่ใช้แล้ว (utils/docNumber.js, user 2026-11-29)
const generateDocNo = (client, docId, date, branchId = null) => require('../../utils/docNumber').generateDocNo(client, docId, date, branchId);

const ensureImPeriodClosingTable = async (client) => {
    await client.query(`
        CREATE TABLE IF NOT EXISTS im_period_closing (
            id              SERIAL PRIMARY KEY,
            period_id       INTEGER NOT NULL UNIQUE REFERENCES gl_posting_period(id),
            status          VARCHAR(20) NOT NULL DEFAULT 'Draft',
            beginning_value NUMERIC(18,4),
            purchases_value NUMERIC(18,4),
            ending_value    NUMERIC(18,4),
            cogs_value      NUMERIC(18,4),
            gl_entry_id     INTEGER REFERENCES gl_entry_header(id),
            calculated_at   TIMESTAMPTZ,
            posted_at       TIMESTAMPTZ,
            created_by      VARCHAR(100),
            posted_by       VARCHAR(100)
        )
    `);
    // รายละเอียดการปิดงวดแบบปรับยอดให้ตรง ณ ตอนโพสต์ — ไว้ตรวจย้อนหลัง
    await client.query(`ALTER TABLE im_period_closing ADD COLUMN IF NOT EXISTS detail_json JSONB`).catch(() => {});
    // ถอยการปิดงวด (2026-12-03): เลขที่ JV เก็บไว้ใช้ซ้ำเมื่อโพสต์ใหม่
    await client.query(`ALTER TABLE im_period_closing
        ADD COLUMN IF NOT EXISTS gl_doc_no   VARCHAR(50),
        ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS reversed_by VARCHAR(100)`).catch(() => {});
    // เบิกสินค้า Periodic ที่ลงบัญชีตอน Post แล้ว (imTransactionController เพิ่มคอลัมน์เดียวกัน) — ใช้ตอนคิดต้นทุนขาย
    await client.query(`ALTER TABLE im_transaction_detail ADD COLUMN IF NOT EXISTS periodic_gl_posted BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
};

const POSTED_STATUSES = `('Posted','Received','Delivered')`; // เอกสารที่ขยับสต็อกแล้ว
const COGS_TYPES = ['30', '31', '32', '33', '35', '40', '45', '60'];
// คอลัมน์บัญชีซื้อต่อประเภทเอกสาร (เพิ่ม 2026-12-07) — ฐานข้อมูลที่ยังไม่เปิดหน้าตั้งค่าบัญชี IM อาจยังไม่มี
const hasSetupPurchases = async (client) => (await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'im_gl_account_setup' AND column_name = 'purchases_account_id'`)).rows.length > 0;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const unitKey = (itemId, whId) => `${itemId}|${whId}`;
// คีย์ (บัญชี × สาขา) — สาขาว่าง = ''
const abKey = (acc, br) => `${acc}|${br ?? ''}`;
const abSplit = (k) => { const [a, b] = k.split('|'); return [Number(a), b === '' ? null : Number(b)]; };
const fmt = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ข้อตรวจก่อนปิดงวด: level = ok / warn / error, ข้อความสองภาษา, menu = เมนูที่เกี่ยวข้อง (หน้าจอเปิดได้)
const chk = (level, th, en, extra = {}) => ({ level, th, en, ...extra });

// การปิดงวดแบบปรับยอดให้ตรง (user-approved 2026-10-30, ดู project_im_mixed_accounting_mode):
// 1. มูลค่าสต็อก ณ วันสิ้นงวด ต่อ (สินค้า × คลัง) จาก IM_STOCK_MOVES ณ วันสิ้นงวด (แก้ 2026-12-03 — เดิมใช้ยอดปัจจุบัน
//    ลบเอกสารหลังสิ้นงวด ซึ่งพลาดเมื่อยกเลิกเอกสารหลังสิ้นงวด และนับยอดยกมาที่ตั้งหลังสิ้นงวด)
// 2. แต่ละสต็อกผูกกับบัญชีสต็อก: คลัง → สินค้า → หมวดสินค้า → ค่าเริ่มต้นของบริษัท
// 3. บัญชีสต็อกที่มีสต็อก Periodic อยู่ ปรับยอด GL ณ วันสิ้นงวดให้เท่ามูลค่าสต็อกของบัญชีนั้น (บัญชีที่มีแต่ Perpetual
//    แสดงในการกระทบยอดอย่างเดียว ไม่ปรับ)
// 4. ปิดยอดสุทธิในงวดของบัญชีซื้อสินค้าทุกบัญชี
// 5. ต้นทุนขาย = ซื้อสุทธิ − ส่วนที่ปรับเพิ่มบัญชีสต็อก — ลงตามบัญชีต้นทุนของสินค้าตามมูลค่าที่ขาย/เบิกจริงใน subledger
//    (บรรทัด Periodic ที่มีผลในงวด รวมรายการกลับของการยกเลิกที่ลงวันที่ในงวด) ส่วนที่เหลือลงบัญชีต้นทุนเริ่มต้นของบริษัท
// สาขา (วิธี 1, user-approved 2026-11-18): ทุกยอดคิดแยกต่อ (บัญชี × สาขา)
const computeClosing = async (client, periodId) => {
    const periodRes = await client.query(`
        SELECT id, period_name, period_start_date::text AS s, period_end_date::text AS e, im_status, gl_status
          FROM gl_posting_period WHERE id = $1`, [periodId]);
    if (periodRes.rows.length === 0) throw Object.assign(new Error('ไม่พบงวดบัญชี'), { status: 404 });
    const period = periodRes.rows[0];
    const setting = (await fetchSettingRow(client)) || {};
    const checks = [];
    const err = (th, en, extra) => checks.push(chk('error', th, en, extra));
    const warn = (th, en, extra) => checks.push(chk('warn', th, en, extra));

    // 1. มูลค่าสต็อก ณ วันสิ้นงวด
    await ensureOpeningTables(client);
    const valueAtEnd = {};
    const end = await client.query(`
        SELECT m.item_id, m.warehouse_id, SUM(m.value) AS v FROM ${IM_STOCK_MOVES('$1')} m GROUP BY 1, 2`, [period.e]);
    end.rows.forEach(r => { valueAtEnd[unitKey(r.item_id, r.warehouse_id)] = Number(r.v || 0); });

    // บรรทัดที่มีผลในงวด (รวมรายการกลับของการยกเลิกที่ลงวันที่ในงวด, sign = -1)
    const lines = (await client.query(`
        SELECT d.item_id, d.gl_mode, d.to_gl_mode, d.total_value_lc * t.sign AS total_value_lc, t.warehouse_id, t.to_warehouse_id,
               COALESCE(d.periodic_gl_posted, FALSE) AS periodic_gl_posted,
               t.doc_code, t.doc_no, t.status, t.is_reversal, md.sys_doc_type, t.branch_id
          FROM ${IM_EFFECTIVE_TX} t
          JOIN im_transaction_detail d ON d.header_id = t.id
          JOIN sa_module_document md ON md.id = t.doc_id
         WHERE t.eff_date BETWEEN $1 AND $2 AND NOT COALESCE(d.is_non_stock, FALSE)`, [period.s, period.e])).rows;

    const units = new Set(Object.keys(valueAtEnd).filter(k => Math.abs(valueAtEnd[k]) >= 0.005));
    for (const l of lines) {
        units.add(unitKey(l.item_id, l.warehouse_id));
        if (l.sys_doc_type === '70' && l.to_warehouse_id) units.add(unitKey(l.item_id, l.to_warehouse_id));
    }
    // โหมดปัจจุบันของแต่ละสต็อก — บรรทัดที่บันทึกโหมดไว้แล้วใช้โหมดตอน Post
    const currentMode = {};
    const byWh = {};
    for (const k of units) { const [i, w] = k.split('|'); (byWh[w] = byWh[w] || []).push(Number(i)); }
    for (const [w, ids] of Object.entries(byWh)) {
        const modes = await resolveItemModes(client, ids, Number(w));
        for (const i of ids) currentMode[unitKey(i, w)] = modes[i];
    }
    const periodicUnits = new Set(Object.keys(currentMode).filter(k => currentMode[k] === 'PERIODIC'));
    for (const l of lines) {
        l.eff_mode = l.gl_mode || currentMode[unitKey(l.item_id, l.warehouse_id)];
        if (l.eff_mode === 'PERIODIC') periodicUnits.add(unitKey(l.item_id, l.warehouse_id));
        if (l.sys_doc_type === '70' && l.to_warehouse_id) {
            const toMode = l.to_gl_mode || currentMode[unitKey(l.item_id, l.to_warehouse_id)];
            if (toMode === 'PERIODIC') periodicUnits.add(unitKey(l.item_id, l.to_warehouse_id));
        }
    }

    // 2. บัญชีสต็อกต่อสต็อก
    const itemIds = [...new Set([...units].map(k => Number(k.split('|')[0])).concat(lines.map(l => Number(l.item_id))))];
    const itemRows = itemIds.length ? (await client.query(`
        SELECT i.id, i.item_code, i.inventory_account_id AS i_inv, c.inventory_account_id AS c_inv,
               i.cogs_account_id AS i_cogs, c.cogs_account_id AS c_cogs
          FROM im_item i LEFT JOIN im_item_category c ON c.id = i.category_id
         WHERE i.id = ANY($1::int[])`, [itemIds])).rows : [];
    const itemMap = Object.fromEntries(itemRows.map(r => [r.id, r]));
    const whRows = (await client.query(`SELECT id, warehouse_code, inventory_account_id, branch_id FROM im_warehouse`)).rows;
    const whMap = Object.fromEntries(whRows.map(r => [r.id, r]));
    const pick = (...ids) => ids.map(Number).find(n => n > 0) || null;

    const inv = {}; // account_id -> { target, periodic_value, perpetual_value, has_periodic, byBranch }
    const missInv = [];
    for (const k of units) {
        const [i, w] = k.split('|').map(Number);
        const it = itemMap[i] || {};
        const acc = pick(whMap[w]?.inventory_account_id, it.i_inv, it.c_inv, setting.inventory_account_id);
        const v = valueAtEnd[k] || 0;
        const isPeriodic = periodicUnits.has(k);
        if (!acc) {
            if (Math.abs(v) >= 0.005 || isPeriodic) missInv.push(`${it.item_code || i}/${whMap[w]?.warehouse_code || w}`);
            continue;
        }
        const a = inv[acc] = inv[acc] || { target: 0, periodic_value: 0, perpetual_value: 0, has_periodic: false, byBranch: {}, periodic_units: 0 };
        a.target += v;
        const wb = whMap[w]?.branch_id ?? '';
        a.byBranch[wb] = (a.byBranch[wb] || 0) + v;
        if (isPeriodic) { a.periodic_value += v; a.has_periodic = true; a.periodic_units += 1; } else a.perpetual_value += v;
    }
    if (missInv.length) {
        const list = missInv.slice(0, 10).join(', ') + (missInv.length > 10 ? ` +${missInv.length - 10}` : '');
        err(`ไม่พบบัญชีสต็อกของสินค้า/คลัง ${list} — ตั้งค่าที่คลัง สินค้า หมวดสินค้า หรือหน้าโหมดบัญชีสินค้าคงคลัง`,
            `No inventory account for item/warehouse ${list} — set it on the warehouse, item, category or IM accounting setting`);
    }

    // 3. ยอด GL ณ วันสิ้นงวดของบัญชีสต็อก
    const invIds = Object.keys(inv).map(Number);
    const glBal = invIds.length ? (await client.query(`
        SELECT d.account_id, COALESCE(d.branch_id, h.branch_id) AS branch_id, SUM(d.debit_lc - d.credit_lc) AS bal
          FROM gl_entry_detail d JOIN gl_entry_header h ON h.id = d.header_id
         WHERE h.status = 'Posted' AND h.doc_date <= $1 AND d.account_id = ANY($2::int[])
         GROUP BY 1, 2`, [period.e, invIds])).rows : [];
    const glMap = {};
    const glByAb = {};
    for (const r of glBal) {
        glMap[r.account_id] = (glMap[r.account_id] || 0) + (Number(r.bal) || 0);
        glByAb[abKey(r.account_id, r.branch_id)] = Number(r.bal) || 0;
    }

    // 4. บัญชีซื้อสินค้าทุกบัญชีที่ตั้งไว้ — ยอดสุทธิในงวด
    const purIds = (await client.query(`
        SELECT purchases_account_id AS id FROM im_warehouse WHERE purchases_account_id IS NOT NULL
        UNION SELECT purchases_account_id FROM im_item WHERE purchases_account_id IS NOT NULL
        UNION SELECT purchases_account_id FROM im_item_category WHERE purchases_account_id IS NOT NULL
        UNION SELECT purchases_account_id FROM im_accounting_setting WHERE purchases_account_id IS NOT NULL${await hasSetupPurchases(client)
            ? ' UNION SELECT purchases_account_id FROM im_gl_account_setup WHERE purchases_account_id IS NOT NULL' : ''}`)).rows.map(r => r.id);
    const purBal = purIds.length ? (await client.query(`
        SELECT d.account_id, COALESCE(d.branch_id, h.branch_id) AS branch_id, SUM(d.debit_lc - d.credit_lc) AS bal
          FROM gl_entry_detail d JOIN gl_entry_header h ON h.id = d.header_id
         WHERE h.status = 'Posted' AND h.doc_date BETWEEN $1 AND $2 AND d.account_id = ANY($3::int[])
         GROUP BY 1, 2`, [period.s, period.e, purIds])).rows : [];

    // 5. ต้นทุนขาย/เบิกของบรรทัด Periodic ตาม subledger — บัญชี: สินค้า → หมวดสินค้า → ประเภทเอกสาร → ค่าเริ่มต้นของบริษัท
    const setupCogs = {};
    for (const code of [...new Set(lines.map(l => l.doc_code))]) {
        const r = await client.query(`SELECT cogs_account_id FROM im_gl_account_setup WHERE doc_code = $1`, [code]);
        setupCogs[code] = r.rows[0]?.cogs_account_id || null;
    }
    const subCogs = {};
    const missCogs = new Set();
    for (const l of lines) {
        // เบิกสินค้า Periodic ที่ลงบัญชีตอน Post แล้ว (Dr เบิกใช้ / Cr ซื้อ) — ยอดซื้อสุทธิลดลงแล้ว ไม่คิดเป็นต้นทุนขายซ้ำ
        if (l.eff_mode !== 'PERIODIC' || !COGS_TYPES.includes(l.sys_doc_type) || l.periodic_gl_posted) continue;
        const it = itemMap[l.item_id] || {};
        const acc = pick(it.i_cogs, it.c_cogs, setupCogs[l.doc_code], setting.cogs_account_id);
        if (!acc) { missCogs.add(it.item_code || l.item_id); continue; }
        const k = abKey(acc, l.branch_id);
        subCogs[k] = (subCogs[k] || 0) - Number(l.total_value_lc || 0);
    }
    if (missCogs.size) {
        const list = [...missCogs].slice(0, 10).join(', ');
        err(`ไม่พบบัญชีต้นทุนขายของ ${list}`, `No COGS account for ${list}`);
    }

    // สรุปรายการบัญชี (บวก = Dr, ลบ = Cr) ต่อ (บัญชี × สาขา)
    const net = {};
    const addNet = (acc, br, amt) => { if (acc && Math.abs(amt) >= 0.005) { const k = abKey(acc, br); net[k] = (net[k] || 0) + amt; } };
    const brResidual = {};
    const addRes = (br, amt) => { const k = br ?? ''; brResidual[k] = (brResidual[k] || 0) + amt; };
    let inventoryAdj = 0, glBefore = 0, ending = 0, periodicUnitCount = 0;
    let mixedWarned = false;
    const reconciliation = [];
    for (const [acc, a] of Object.entries(inv)) {
        const gl = glMap[acc] || 0;
        const diff = r2(a.target - gl);
        periodicUnitCount += a.periodic_units;
        reconciliation.push({
            account_id: Number(acc), gl_balance: r2(gl), stock_value: r2(a.target),
            periodic_value: r2(a.periodic_value), perpetual_value: r2(a.perpetual_value),
            difference: diff, adjusted: a.has_periodic,
        });
        if (!a.has_periodic) continue; // ข้อความเตือนของบัญชี Perpetual ใส่หลังได้รหัสบัญชี
        if (Math.abs(a.perpetual_value) >= 0.005 && !mixedWarned) {
            mixedWarned = true;
            warn('บัญชีสต็อกที่ปรับยอดมีสินค้า Perpetual ผสมอยู่ — ถ้าเอกสาร Perpetual ลงบัญชีสต็อกอื่น ส่วนต่างจะถูกรวมเป็นต้นทุนขาย',
                 'An adjusted inventory account also holds Perpetual stock — if Perpetual documents post to another account, the gap becomes COGS');
        }
        inventoryAdj += diff; glBefore += gl; ending += a.target;
        const brs = new Set([...Object.keys(a.byBranch),
            ...Object.keys(glByAb).filter(k => k.startsWith(`${acc}|`)).map(k => k.split('|')[1])]);
        for (const b of brs) {
            const br = b === '' ? null : Number(b);
            const d = r2((a.byBranch[b] || 0) - (glByAb[abKey(acc, br)] || 0));
            addNet(Number(acc), br, d);
            addRes(br, -d);
        }
    }
    let purchasesNet = 0;
    const purchasesLines = [];
    for (const r of purBal) {
        const bal = r2(r.bal);
        if (Math.abs(bal) < 0.005) continue;
        purchasesNet += bal;
        const pl = purchasesLines.find(p => p.account_id === r.account_id);
        if (pl) pl.amount = r2(pl.amount + bal); else purchasesLines.push({ account_id: r.account_id, amount: bal });
        addNet(r.account_id, r.branch_id ?? null, -bal);
        addRes(r.branch_id ?? null, bal);
    }
    inventoryAdj = r2(inventoryAdj); purchasesNet = r2(purchasesNet);
    const cogsTotal = r2(purchasesNet - inventoryAdj);
    let subTotal = 0;
    const cogsLines = [];
    for (const [k, amt] of Object.entries(subCogs)) {
        const v = r2(amt);
        if (Math.abs(v) < 0.005) continue;
        const [acc, br] = abSplit(k);
        subTotal += v;
        const cl = cogsLines.find(c => c.account_id === acc);
        if (cl) cl.amount = r2(cl.amount + v); else cogsLines.push({ account_id: acc, amount: v, source: 'SUBLEDGER' });
        addNet(acc, br, v);
        addRes(br, -v);
    }
    const residual = r2(cogsTotal - subTotal);
    const resBranches = Object.entries(brResidual).map(([b, v]) => [b === '' ? null : Number(b), r2(v)]).filter(([, v]) => Math.abs(v) >= 0.005);
    const needResidual = Math.abs(residual) >= 0.005 || resBranches.length > 0;
    if (needResidual && setting.cogs_account_id) {
        if (Math.abs(residual) >= 0.005) cogsLines.push({ account_id: Number(setting.cogs_account_id), amount: residual, source: 'RESIDUAL' });
        for (const [br, v] of resBranches) addNet(Number(setting.cogs_account_id), br, v);
    }

    // ข้อตรวจ (ร่าง / รับรอตั้งหนี้ / ส่งรอตั้งหนี้ / งวดก่อน / ตั้งค่า)
    const draft = Number((await client.query(
        `SELECT COUNT(*) FROM im_transaction WHERE status = 'Draft' AND doc_date BETWEEN $1 AND $2`, [period.s, period.e])).rows[0].count);
    if (draft > 0) err(`มีเอกสาร IM ร่างในงวดนี้ ${draft} ใบ — โพสต์หรือลบก่อนปิดงวด`,
        `${draft} draft IM document(s) in this period — post or delete them first`, { menu: 'ImTransactionScreen', count: draft });
    else checks.push(chk('ok', 'ไม่มีเอกสาร IM ร่างในงวด', 'No draft IM documents in the period'));
    const grUnbilled = lines.filter(l => !l.is_reversal && l.sys_doc_type === '12' && l.status === 'Received' && l.eff_mode === 'PERIODIC').length;
    if (grUnbilled > 0) err(`รับสินค้า (รอตั้งหนี้) ของสต็อก Periodic ยังไม่ Post AP/GL ${grUnbilled} บรรทัด — ยอดซื้อยังไม่ครบ`,
        `${grUnbilled} Periodic goods-received line(s) awaiting bill are not posted to AP/GL — purchases incomplete`, { menu: 'ImGrBillingReportScreen', count: grUnbilled });
    else checks.push(chk('ok', 'รับสินค้า (รอตั้งหนี้) ของสต็อก Periodic ตั้งหนี้ครบแล้ว', 'Periodic goods received awaiting bill are all billed'));
    const dlnUnbilled = lines.filter(l => !l.is_reversal && l.sys_doc_type === '32' && l.status === 'Delivered').length;
    if (dlnUnbilled > 0) warn(`ส่งสินค้า (รอตั้งหนี้) ยังไม่ออกใบแจ้งหนี้ ${dlnUnbilled} บรรทัด — ไม่กระทบต้นทุนขาย แต่รายได้ยังไม่ถูกบันทึก`,
        `${dlnUnbilled} delivery line(s) not yet invoiced — no COGS impact, revenue not yet recorded`, { menu: 'ImDlnBillingReportScreen', count: dlnUnbilled });
    const prevOpen = await client.query(`
        SELECT p.period_name FROM gl_posting_period p
         WHERE p.period_end_date < $1 AND p.im_status <> 'CLOSED'
           AND NOT EXISTS (SELECT 1 FROM im_period_closing c WHERE c.period_id = p.id AND c.status = 'Posted')
           AND EXISTS (SELECT 1 FROM im_transaction t WHERE t.period_id = p.id AND t.status IN ${POSTED_STATUSES})
         ORDER BY p.period_start_date LIMIT 1`, [period.s]);
    if (prevOpen.rows.length) warn(`งวดก่อนหน้า (${prevOpen.rows[0].period_name}) ยังไม่ได้ปิดงวดสต็อก — ต้นทุนของงวดนั้นจะถูกรวมในงวดนี้`,
        `Earlier period (${prevOpen.rows[0].period_name}) has no stock closing — its cost will be included in this period`);
    else checks.push(chk('ok', 'งวดก่อนหน้าปิดงวดสต็อกแล้ว', 'Earlier periods are closed'));
    const setMiss = [];
    if (!setting.closing_gl_doc_id) setMiss.push(['ประเภทเอกสาร GL ปิดงวด', 'closing GL document type']);
    if (needResidual && !setting.cogs_account_id) setMiss.push(['บัญชีต้นทุนขายเริ่มต้น', 'default COGS account']);
    if (setMiss.length) err(`ยังไม่ได้ตั้งค่า${setMiss.map(x => x[0]).join(' และ ')} ในหน้าโหมดบัญชีสินค้าคงคลัง`,
        `Set the ${setMiss.map(x => x[1]).join(' and ')} on the IM accounting setting`, { menu: 'ImAccountingSettingScreen' });
    else checks.push(chk('ok', 'ตั้งค่าประเภทเอกสาร GL ปิดงวดและบัญชีต้นทุนขายเริ่มต้นแล้ว', 'Closing GL document type and default COGS account are set'));

    const journal = Object.entries(net)
        .map(([k, amt]) => { const [acc, br] = abSplit(k); return { account_id: acc, branch_id: br, debit: amt > 0 ? r2(amt) : 0, credit: amt < 0 ? r2(-amt) : 0 }; })
        .filter(l => l.debit || l.credit);
    const reqBr = journal.filter(l => !l.branch_id).map(l => l.account_id);
    if (reqBr.length) {
        const codes = (await client.query(`SELECT account_code FROM gl_account WHERE branch_required AND id = ANY($1::int[]) ORDER BY 1`, [reqBr])).rows;
        if (codes.length) {
            const list = codes.map(c => c.account_code).join(', ');
            err(`บัญชี ${list} บังคับระบุสาขา — ตั้งสาขาให้คลังสินค้า/เอกสารที่เกี่ยวข้อง`,
                `Account ${list} requires a branch — set a branch on the related warehouses/documents`);
        }
    }
    const brCodes = Object.fromEntries((await client.query(
        `SELECT id, branch_code FROM cd_branch WHERE id = ANY($1::int[])`, [[...new Set(journal.map(l => l.branch_id).filter(Boolean))]])).rows
        .map(b => [b.id, b.branch_code]));
    journal.forEach(l => { l.branch_code = brCodes[l.branch_id] || ''; });

    const accIds = [...new Set([...journal.map(j => j.account_id), ...reconciliation.map(r => r.account_id),
        ...purchasesLines.map(p => p.account_id), ...cogsLines.map(c => c.account_id)])];
    const names = accIds.length ? Object.fromEntries((await client.query(
        `SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [accIds])).rows
        .map(r => [r.id, r])) : {};
    const named = (x) => ({ ...x, account_code: names[x.account_id]?.account_code || '', account_name_th: names[x.account_id]?.account_name_thai || '', account_name_en: names[x.account_id]?.account_name_eng || '' });
    const recon = reconciliation.map(named).sort((a, b) => a.account_code.localeCompare(b.account_code));
    for (const r of recon) {
        if (!r.adjusted && Math.abs(r.difference) >= 0.005) {
            warn(`บัญชี ${r.account_code} มีแต่สินค้า Perpetual และต่างกับมูลค่าสต็อก ${fmt(r.difference)} — ไม่ปรับในการปิดงวด กรุณาตรวจสอบ`,
                 `Account ${r.account_code} holds only Perpetual stock and differs from stock value by ${fmt(r.difference)} — not adjusted, please review`);
        }
    }

    // ข้อผิดพลาดก่อน เตือน แล้วผ่าน
    const order = { error: 0, warn: 1, ok: 2 };
    checks.sort((a, b) => order[a.level] - order[b.level]);
    return {
        period,
        beginning_value: r2(glBefore), purchases_value: purchasesNet, ending_value: r2(ending), cogs_value: cogsTotal,
        inventory_adjustment: inventoryAdj, subledger_cogs: r2(subTotal), residual_cogs: residual,
        periodic_units: periodicUnitCount, purchases_accounts: purchasesLines.length,
        reconciliation: recon,
        purchases: purchasesLines.map(named), cogs: cogsLines.map(named),
        journal: journal.map(named).sort((a, b) => (b.debit - a.debit) || a.account_code.localeCompare(b.account_code)
            || a.branch_code.localeCompare(b.branch_code)),
        checks,
        errors: checks.filter(c => c.level === 'error').map(c => c.th),
        warnings: checks.filter(c => c.level === 'warn').map(c => c.th),
    };
};

// มีสต็อก Periodic ที่ระดับใดระดับหนึ่งหรือไม่ — ไม่มีเลย = ไม่ต้องปิดงวด
const anyPeriodicMode = async (client) => {
    const r = await client.query(`
        SELECT EXISTS (SELECT 1 FROM im_accounting_setting WHERE inventory_accounting_mode = 'PERIODIC')
            OR EXISTS (SELECT 1 FROM im_item WHERE accounting_mode = 'PERIODIC')
            OR EXISTS (SELECT 1 FROM im_item_category WHERE accounting_mode = 'PERIODIC')
            OR EXISTS (SELECT 1 FROM im_warehouse WHERE accounting_mode = 'PERIODIC') AS any`).catch(() => ({ rows: [{ any: false }] }));
    return !!r.rows[0]?.any;
};

// GET /im_period_closing/periods?fiscal_year_id= — ปีบัญชี + งวดของปีพร้อมสถานะ
//   status: NOT_ENDED (ยังไม่สิ้นงวด) / NOT_NEEDED (ไม่มีสต็อก Periodic) / PENDING (รอปิด) / POSTED (ปิดแล้ว)
//   / LOCKED (ล็อกงวด IM โดยไม่ได้ปิดงวดสต็อก)
const fetchPeriods = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureImPeriodClosingTable(client);
        const years = (await client.query(`
            SELECT id, fy_code, description, year_start_date::text AS start_date, year_end_date::text AS end_date
              FROM gl_fiscal_year ORDER BY year_start_date DESC`)).rows;
        const today = todayYmd();
        const fy = years.find(y => String(y.id) === String(req.query.fiscal_year_id))
            || years.find(y => y.start_date <= today && y.end_date >= today) || years[0];
        if (!fy) return res.status(200).json({ years, fiscal_year_id: null, periods: [], any_periodic: false });
        const anyPeriodic = await anyPeriodicMode(client);
        const rows = (await client.query(`
            SELECT p.id, p.period_number, p.period_name, p.period_start_date::text AS start_date, p.period_end_date::text AS end_date,
                   p.gl_status, p.im_status,
                   c.id AS closing_id, c.status AS closing_status, c.cogs_value, c.purchases_value, c.ending_value,
                   c.posted_at, c.posted_by, c.gl_doc_no, h.doc_no AS gl_doc_no_live,
                   (SELECT COUNT(*) FROM im_transaction t WHERE t.doc_date BETWEEN p.period_start_date AND p.period_end_date
                       AND t.status IN ${POSTED_STATUSES})::int AS posted_docs,
                   (SELECT COUNT(*) FROM im_transaction t WHERE t.doc_date BETWEEN p.period_start_date AND p.period_end_date
                       AND t.status = 'Draft')::int AS draft_docs,
                   (SELECT COUNT(*) FROM sa_document_reverse_log l WHERE l.table_name = 'im_period_closing' AND l.record_id = c.id)::int AS reverse_count
              FROM gl_posting_period p
              LEFT JOIN im_period_closing c ON c.period_id = p.id
              LEFT JOIN gl_entry_header h ON h.id = c.gl_entry_id
             WHERE p.fiscal_year_id = $1
             ORDER BY p.period_start_date DESC`, [fy.id])).rows;
        const periods = rows.map(r => {
            let status;
            if (r.closing_status === 'Posted') status = 'POSTED';
            else if (r.im_status === 'CLOSED') status = 'LOCKED';
            else if (r.end_date >= today) status = 'NOT_ENDED';
            else if (!anyPeriodic) status = 'NOT_NEEDED';
            else status = 'PENDING';
            return {
                id: r.id, period_number: r.period_number, period_name: r.period_name, start_date: r.start_date, end_date: r.end_date,
                gl_status: r.gl_status, im_status: r.im_status, status,
                closing_id: r.closing_id, doc_no: r.gl_doc_no_live || r.gl_doc_no || null,
                cogs_value: r.cogs_value != null ? Number(r.cogs_value) : null,
                purchases_value: r.purchases_value != null ? Number(r.purchases_value) : null,
                ending_value: r.ending_value != null ? Number(r.ending_value) : null,
                posted_at: r.posted_at, posted_by: r.posted_by,
                posted_docs: r.posted_docs, draft_docs: r.draft_docs, reverse_count: r.reverse_count,
            };
        });
        res.status(200).json({ years, fiscal_year_id: fy.id, periods, any_periodic: anyPeriodic });
    } catch (error) {
        console.error('Error fetching im_period_closing periods:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// รายการบัญชีที่โพสต์จริง (งวดที่ปิดแล้ว)
const postedJournal = async (client, glEntryId) => {
    if (!glEntryId) return [];
    const r = await client.query(`
        SELECT d.account_id, d.branch_id, COALESCE(b.branch_code, '') AS branch_code, d.debit_lc AS debit, d.credit_lc AS credit,
               a.account_code, a.account_name_thai AS account_name_th, a.account_name_eng AS account_name_en
          FROM gl_entry_detail d
          JOIN gl_account a ON a.id = d.account_id
          LEFT JOIN cd_branch b ON b.id = d.branch_id
         WHERE d.header_id = $1 ORDER BY d.line_no`, [glEntryId]);
    return r.rows.map(x => ({ ...x, debit: Number(x.debit), credit: Number(x.credit) }));
};

// GET /im_period_closing/:periodId/preview — งวดที่ยังไม่ปิด: คำนวณสด / งวดที่ปิดแล้ว: ข้อมูล ณ ตอนโพสต์ + รายการบัญชีจริง
const calculatePreview = async (req, res) => {
    const { periodId } = req.params;
    await ensureImPriceColumns(req.dbPool); // is_non_stock
    const client = await req.dbPool.connect();
    try {
        await ensureImPeriodClosingTable(client);
        const existing = (await client.query(`
            SELECT c.*, h.doc_no AS live_doc_no, h.doc_date::text AS gl_doc_date
              FROM im_period_closing c LEFT JOIN gl_entry_header h ON h.id = c.gl_entry_id
             WHERE c.period_id = $1`, [periodId])).rows[0];
        const history = existing ? await getReverseHistory(client, 'im_period_closing', existing.id) : [];
        const period = (await client.query(`
            SELECT id, period_name, period_start_date::text AS s, period_end_date::text AS e, gl_status, im_status
              FROM gl_posting_period WHERE id = $1`, [periodId])).rows[0];
        if (!period) return res.status(404).json({ message: 'ไม่พบงวดบัญชี' });
        if (existing?.status === 'Posted') {
            const undoBlock = period.gl_status !== 'OPEN' ? { th: 'งวด GL ปิดแล้ว ถอยไม่ได้', en: 'The GL period is not open' }
                : period.im_status === 'CLOSED' ? { th: 'งวด IM ถูกล็อกแล้ว — ปลดล็อกที่หน้างวดบัญชีก่อน', en: 'The IM period is locked — unlock it on the posting period screen first' }
                : null;
            const d = existing.detail_json || {};
            return res.status(200).json({
                period_id: Number(periodId), period, already_posted: true, status: 'Posted',
                doc_no: existing.live_doc_no || existing.gl_doc_no, doc_date: existing.gl_doc_date || period.e,
                gl_entry_id: existing.gl_entry_id, posted_at: existing.posted_at, posted_by: existing.posted_by,
                beginning_value: Number(existing.beginning_value || 0), purchases_value: Number(existing.purchases_value || 0),
                ending_value: Number(existing.ending_value || 0), cogs_value: Number(existing.cogs_value || 0),
                inventory_adjustment: d.inventory_adjustment ?? 0, subledger_cogs: d.subledger_cogs ?? 0, residual_cogs: d.residual_cogs ?? 0,
                periodic_units: d.periodic_units ?? null, purchases_accounts: (d.purchases || []).length,
                reconciliation: d.reconciliation || [], purchases: d.purchases || [], cogs: d.cogs || [],
                journal: await postedJournal(client, existing.gl_entry_id),
                checks: d.checks || [], errors: [], warnings: d.warnings || [],
                undo_block: undoBlock, history,
            });
        }
        const c = await computeClosing(client, periodId);
        const { period: _p, ...rest } = c;
        res.status(200).json({
            period_id: Number(periodId), period, ...rest, already_posted: false, status: existing?.status || 'Draft',
            doc_no: existing?.gl_doc_no || null, doc_date: period.e, undo_block: null, history,
        });
    } catch (error) {
        console.error('Error calculating im_period_closing preview:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

const userIdOf = async (client, userName) => {
    if (!userName) return null;
    const r = await client.query(`SELECT id FROM sa_user WHERE user_name = $1 LIMIT 1`, [userName]);
    return r.rows[0]?.id || null;
};

const confirmClose = async (req, res) => {
    const { periodId } = req.params;
    const userName = req.headers.username || null;
    const en = req.body?.lang === 'en';
    await ensureImPriceColumns(req.dbPool); // is_non_stock
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImPeriodClosingTable(client);

        const periodRes = await client.query(`SELECT * FROM gl_posting_period WHERE id = $1 FOR UPDATE`, [periodId]);
        if (periodRes.rows.length === 0) throw Object.assign(new Error('ไม่พบงวดบัญชี'), { status: 404 });
        const period = periodRes.rows[0];
        const bad = (th, e) => Object.assign(new Error(en ? e : th), { status: 400 });
        if (period.im_status === 'CLOSED') throw bad('งวดนี้ถูกล็อกสำหรับ IM แล้ว', 'The IM period is locked');
        if (period.gl_status !== 'OPEN') throw bad('งวด GL ของงวดนี้ไม่เปิด โพสต์ไม่ได้', 'The GL period is not open');
        if (ymd(period.period_end_date) >= todayYmd()) throw bad('งวดนี้ยังไม่สิ้นงวด ปิดงวดสต็อกไม่ได้', 'The period has not ended yet');

        const existingRes = await client.query(`SELECT * FROM im_period_closing WHERE period_id = $1 FOR UPDATE`, [periodId]);
        if (existingRes.rows[0]?.status === 'Posted') throw bad('งวดนี้ถูกปิดงวดสต็อกไปแล้ว', 'This period is already closed');

        const setting = await fetchSettingRow(client);
        const c = await computeClosing(client, periodId);
        const errs = c.checks.filter(x => x.level === 'error');
        if (errs.length) throw Object.assign(new Error(errs.map(x => (en ? x.en : x.th)).join('\n')), { status: 400 });

        const description = `ปิดงวดสต็อกสินค้า (Periodic) งวด ${period.period_name}`;
        let glEntryId = null;
        let docNo = existingRes.rows[0]?.gl_doc_no || null; // เลขที่เดิมจากการถอย — ใช้ซ้ำ
        if (c.journal.length > 0) {
            const docDate = period.period_end_date;
            if (!docNo) docNo = await generateDocNo(client, setting.closing_gl_doc_id, docDate, null);
            if (!docNo) docNo = `IMCLOSE-${period.id}`;
            const createdByUserId = await userIdOf(client, userName);
            const totalDebit = r2(c.journal.reduce((s, l) => s + l.debit, 0));
            const totalCredit = r2(c.journal.reduce((s, l) => s + l.credit, 0));
            if (Math.abs(totalDebit - totalCredit) >= 0.005) throw new Error(`รายการปิดงวดไม่สมดุล (Dr ${totalDebit} / Cr ${totalCredit})`);

            const glHeaderRes = await client.query(`
                INSERT INTO gl_entry_header
                (doc_id, doc_no, doc_date, posting_date, period_id, description,
                 currency_id, exchange_rate, status, total_debit_lc, total_credit_lc, total_debit_fc, total_credit_fc, created_by, branch_id)
                VALUES ($1,$2,$3,$4,$5,$6,$10,1,'Posted',$7,$8,0,0,$9,$11)
                RETURNING id
            `, [setting.closing_gl_doc_id, docNo, docDate, docDate, periodId, description, totalDebit, totalCredit, createdByUserId,
                (await getBaseCurrency(client)).id,
                new Set(c.journal.map(l => l.branch_id ?? null)).size === 1 ? (c.journal[0].branch_id ?? null) : null]);
            glEntryId = glHeaderRes.rows[0].id;

            let lineNo = 1;
            for (const l of c.journal) {
                await client.query(`
                    INSERT INTO gl_entry_detail (header_id, line_no, account_id, description, debit_lc, credit_lc, debit_fc, credit_fc, branch_id)
                    VALUES ($1,$2,$3,$4,$5,$6,0,0,$7)
                `, [glEntryId, lineNo++, l.account_id, description, l.debit, l.credit, l.branch_id ?? null]);
            }
        }

        const detail = JSON.stringify({ reconciliation: c.reconciliation, purchases: c.purchases, cogs: c.cogs, warnings: c.warnings,
            checks: c.checks, periodic_units: c.periodic_units,
            inventory_adjustment: c.inventory_adjustment, subledger_cogs: c.subledger_cogs, residual_cogs: c.residual_cogs });
        const vals = [c.beginning_value, c.purchases_value, c.ending_value, c.cogs_value, glEntryId, userName, periodId, detail, docNo];
        if (existingRes.rows.length > 0) {
            await client.query(`
                UPDATE im_period_closing SET
                    status='Posted', beginning_value=$1, purchases_value=$2, ending_value=$3, cogs_value=$4,
                    gl_entry_id=$5, calculated_at=NOW(), posted_at=NOW(), posted_by=$6, detail_json=$8, gl_doc_no=$9,
                    reversed_at=NULL, reversed_by=NULL
                WHERE period_id = $7
            `, vals);
        } else {
            await client.query(`
                INSERT INTO im_period_closing
                (period_id, status, beginning_value, purchases_value, ending_value, cogs_value, gl_entry_id, calculated_at, posted_at, created_by, posted_by, detail_json, gl_doc_no)
                VALUES ($7,'Posted',$1,$2,$3,$4,$5,NOW(),NOW(),$6,$6,$8,$9)
            `, vals);
        }

        await client.query('COMMIT');
        res.status(200).json({
            period_id: Number(periodId), status: 'Posted', doc_no: glEntryId ? docNo : null,
            beginning_value: c.beginning_value, purchases_value: c.purchases_value, ending_value: c.ending_value, cogs_value: c.cogs_value,
            gl_entry_id: glEntryId,
        });
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error('Error confirming im_period_closing:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

// POST /im_period_closing/:periodId/undo { reason, lang } — ถอยการปิดงวด: ลบรายการบัญชี เก็บเลขที่ไว้ใช้ซ้ำ บันทึกประวัติ
//   ต้องมีเหตุผล งวด GL ยังเปิด และงวด IM ยังไม่ล็อก
const undoClose = async (req, res) => {
    const { periodId } = req.params;
    const reason = String(req.body?.reason || '').trim();
    const en = req.body?.lang === 'en';
    const userName = req.headers.username || null;
    if (!reason) return res.status(400).json({ message: en ? 'Please enter a reason' : 'กรุณาระบุเหตุผลการถอยการปิดงวด' });
    const client = await req.dbPool.connect();
    try {
        await client.query('BEGIN');
        await ensureImPeriodClosingTable(client);
        const bad = (th, e) => Object.assign(new Error(en ? e : th), { status: 400 });
        const period = (await client.query(`SELECT * FROM gl_posting_period WHERE id = $1 FOR UPDATE`, [periodId])).rows[0];
        if (!period) throw Object.assign(new Error('ไม่พบงวดบัญชี'), { status: 404 });
        const c = (await client.query(`SELECT * FROM im_period_closing WHERE period_id = $1 FOR UPDATE`, [periodId])).rows[0];
        if (!c || c.status !== 'Posted') throw bad('งวดนี้ยังไม่ได้ปิดงวดสต็อก', 'This period is not closed');
        if (period.gl_status !== 'OPEN') throw bad('งวด GL ปิดแล้ว ถอยไม่ได้', 'The GL period is not open');
        if (period.im_status === 'CLOSED') throw bad('งวด IM ถูกล็อกแล้ว — ปลดล็อกที่หน้างวดบัญชีก่อน', 'The IM period is locked — unlock it first');
        let docNo = c.gl_doc_no;
        if (c.gl_entry_id) {
            const h = (await client.query(`SELECT h.doc_no, p.gl_status FROM gl_entry_header h
                LEFT JOIN gl_posting_period p ON p.id = h.period_id WHERE h.id = $1`, [c.gl_entry_id])).rows[0];
            if (h && h.gl_status && h.gl_status !== 'OPEN') throw bad('งวดของรายการบัญชีปิดแล้ว ถอยไม่ได้', 'The journal period is not open');
            docNo = h?.doc_no || docNo;
        }
        await client.query(`
            UPDATE im_period_closing SET status = 'Reversed', gl_entry_id = NULL, gl_doc_no = $2, reversed_at = NOW(), reversed_by = $3
             WHERE id = $1`, [c.id, docNo, userName]);
        if (c.gl_entry_id) await client.query(`DELETE FROM gl_entry_header WHERE id = $1`, [c.gl_entry_id]);
        await logReverse(client, {
            sysModule: '31', tableName: 'im_period_closing', recordId: c.id, docNo,
            fromStatus: 'Posted', toStatus: 'Draft', reason, userId: await userIdOf(client, userName),
        });
        await client.query('COMMIT');
        res.status(200).json({ period_id: Number(periodId), status: 'Reversed', doc_no: docNo });
    } catch (error) {
        await client.query('ROLLBACK');
        if (!error.status) console.error('Error undoing im_period_closing:', error);
        res.status(httpStatus(error)).json({ message: error.message || 'Internal server error' });
    } finally { client.release(); }
};

module.exports = {
    ensureImPeriodClosingTable, computeClosing,
    fetchPeriods, calculatePreview, confirmClose, undoClose,
};
