// controllers/vt/vatReportController.js — รายงานภาษีซื้อ / ภาษีขาย / สรุป ภ.พ.30 (user 2026-12-04, project_vt_redesign)
//
// ข้อมูลจาก vt_transaction (ตารางกลาง VAT ของ AR / AP / CM) — utils/vtSchema.js เพิ่มรหัสอัตราภาษี (แยก 0% / ยกเว้น),
// เลขที่สาขาตาม ภ.พ.20 และย้อนสร้างยอดขายอัตรา 0 ของเอกสารเก่า
//
//   GET /vt/vat_report/branches — สถานประกอบการ (สาขาที่มีเลขที่สาขาตาม ภ.พ.20) + เลขผู้เสียภาษีของบริษัท
//   GET /vt/vat_report?kind=OUTPUT|INPUT|SUMMARY&date_from&date_to&tax_branch_id(ว่าง/all = ทุกสาขา)&carry_forward
//     OUTPUT / INPUT: แถวต่อใบกำกับภาษี + อัตรา (7% / 0% / ยกเว้น) พร้อมป้ายตรวจข้อมูล
//       - ภาษีขาย: ไม่มีเลขผู้เสียภาษี / ไม่ครบ 13 หลัก (เฉพาะอัตราปกติ)
//       - ภาษีซื้อ: เลขผู้เสียภาษี, ไม่มีเลขที่ใบกำกับ, ใบกำกับเกิน 6 เดือน (ป้ายเตือน ยังรวมในรายงาน — ข้อ 5),
//         เลขใบกำกับซ้ำของผู้ขายเดียวกัน
//       - ใบที่ยกเลิกข้ามเดือน = รายการกลับในเดือนที่ยกเลิก (ป้าย "ยกเลิก")
//     SUMMARY: ช่องตามแบบ ภ.พ.30 + เทียบยอดเคลื่อนไหวบัญชีภาษีขาย/ภาษีซื้อใน GL + รายการบัญชีที่ไม่มีข้อมูลภาษี
//   สาขาของรายการ = สาขาของเอกสารต้นทาง → สาขาที่มีเลข ภ.พ.20 เอง / สาขาที่ให้ไปรวม / สำนักงานใหญ่ (ไม่ระบุสาขา)
'use strict';

const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');
const { ensureVtSchema } = require('../../utils/vtSchema');
const { loadCompany } = require('../../utils/printDataSources');

const n = (v) => Number(v) || 0;
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const digits = (s) => String(s || '').replace(/[^0-9]/g, '');
const monthNo = (s) => { const [y, m] = String(s).split('-').map(Number); return y * 12 + (m - 1); };

// ---------------------------------------------------------------------------------------------------------------
// สถานประกอบการ
// ---------------------------------------------------------------------------------------------------------------
const loadBranches = async (client) => {
    const rows = (await client.query(`
        SELECT id, branch_code, branch_name_thai, branch_name_eng, tax_branch_no, vat_branch_id, is_active
          FROM cd_branch ORDER BY tax_branch_no NULLS LAST, branch_code`).catch(() => ({ rows: [] }))).rows;
    const taxBranches = rows.filter((b) => b.tax_branch_no);
    const hq = taxBranches.find((b) => b.tax_branch_no === '00000') || null;
    const hqId = hq ? Number(hq.id) : null;
    // สาขาของเอกสาร → สถานประกอบการ (id) — ไม่ระบุ/ไม่ได้ตั้ง = สำนักงานใหญ่
    const effOf = new Map();
    for (const b of rows) effOf.set(Number(b.id), b.tax_branch_no ? Number(b.id) : (Number(b.vat_branch_id) || hqId));
    const eff = (branchId) => (branchId != null && effOf.has(Number(branchId)) ? effOf.get(Number(branchId)) : hqId);
    return { rows, taxBranches, hq, eff };
};

const fetchBranches = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureVtSchema(client);
        const { taxBranches, rows } = await loadBranches(client);
        const company = (await client.query(`SELECT * FROM sa_company LIMIT 1`).catch(() => ({ rows: [] }))).rows[0] || {};
        res.json({
            tax_id: company.tax_id_number || '',
            branches: taxBranches.map((b) => ({
                id: b.id, branch_code: b.branch_code, branch_name_thai: b.branch_name_thai, branch_name_eng: b.branch_name_eng,
                tax_branch_no: b.tax_branch_no,
                members: rows.filter((x) => !x.tax_branch_no && Number(x.vat_branch_id) === Number(b.id)).map((x) => x.branch_code),
            })),
            unassigned: rows.filter((x) => !x.tax_branch_no && !x.vat_branch_id).map((x) => x.branch_code),
        });
    } catch (err) {
        console.error('VAT branches error:', err);
        res.status(httpStatus(err)).json({ message: err.message, error: err.message });
    } finally { client.release(); }
};

// ---------------------------------------------------------------------------------------------------------------
// รายการภาษี
// ---------------------------------------------------------------------------------------------------------------
const loadLines = async (client, { side, dateFrom, dateTo }) => (await client.query(`
    SELECT vt.*, vt.doc_date::text AS doc_date_s, vt.tax_invoice_date::text AS tax_invoice_date_s,
           s.doc_code, s.doc_name_thai, s.doc_name_eng, s.sys_doc_type,
           COALESCE(ar.branch_id, ap.branch_id, cm.branch_id) AS doc_branch_id,
           COALESCE(ar.status, ap.status, cm.status) AS src_status,
           COALESCE(ar.doc_date, ap.doc_date, cm.doc_date)::text AS src_doc_date,
           COALESCE(r.is_exempt, false) AS is_exempt
      FROM vt_transaction vt
      LEFT JOIN sa_module_document s ON s.id = vt.doc_id
      LEFT JOIN ar_transaction ar ON vt.module_code = 'AR' AND ar.id = vt.source_header_id
      LEFT JOIN ap_transaction ap ON vt.module_code = 'AP' AND ap.id = vt.source_header_id
      LEFT JOIN cm_transaction cm ON vt.module_code = 'CM' AND cm.id = vt.source_header_id
      LEFT JOIN LATERAL (SELECT bool_or(x.is_exempt) AS is_exempt FROM cd_vat_rate x WHERE x.vat_code = vt.vat_code) r ON true
     WHERE vt.is_voided = FALSE
       AND (vt.vat_type = $1 OR (vt.vat_type = 'VAT_DEFERRED' AND vt.module_code = $4))
       AND vt.doc_date BETWEEN $2::date AND $3::date
     ORDER BY COALESCE(vt.tax_invoice_date, vt.doc_date), COALESCE(vt.tax_invoice_no, vt.doc_no), vt.id`,
[side === 'OUTPUT' ? 'OUTPUT_VAT' : 'INPUT_VAT', dateFrom, dateTo, side === 'OUTPUT' ? 'AR' : 'AP'])).rows;

const categoryOf = (l) => (n(l.vat_rate) > 0 || n(l.vat_amount_lc) !== 0 ? 'STD' : (l.is_exempt ? 'EXEMPT' : 'ZERO'));

/** รวมเป็นแถวต่อใบกำกับ + อัตรา และใส่ป้ายตรวจข้อมูล */
const buildRows = async (client, lines, side) => {
    const map = new Map();
    for (const l of lines) {
        const cat = categoryOf(l);
        const docDate = l.doc_date_s;
        const k = `${l.module_code}|${l.source_header_id}|${docDate}|${cat}|${n(l.vat_rate)}|${l.tax_invoice_no || ''}`;
        if (!map.has(k)) {
            const reversal = l.src_status === 'Void' && !!l.src_doc_date && l.src_doc_date !== docDate;
            map.set(k, {
                module_code: l.module_code, source_header_id: l.source_header_id, doc_no: l.doc_no || '', doc_date: docDate,
                tax_invoice_no: l.tax_invoice_no || l.doc_no || '', has_invoice_no: !!(l.tax_invoice_no || '').trim(),
                tax_invoice_date: reversal ? docDate : (l.tax_invoice_date_s || docDate),
                original_date: l.tax_invoice_date_s || l.src_doc_date || docDate,
                entity_name: l.entity_name || '', entity_tax_id: l.entity_tax_id || '', entity_branch_code: l.entity_branch_code || '',
                doc_code: l.doc_code, doc_name_thai: l.doc_name_thai, doc_name_eng: l.doc_name_eng,
                category: cat, vat_rate: n(l.vat_rate), base_amount: 0, vat_amount: 0,
                doc_branch_id: l.doc_branch_id, reversal, deferred: l.vat_type === 'VAT_DEFERRED', flags: [],
            });
        }
        const r = map.get(k);
        r.base_amount = r2(r.base_amount + n(l.base_amount_lc));
        r.vat_amount = r2(r.vat_amount + n(l.vat_amount_lc));
    }
    const rows = [...map.values()];
    rows.sort((a, b) => (a.tax_invoice_date || '').localeCompare(b.tax_invoice_date || '') || a.tax_invoice_no.localeCompare(b.tax_invoice_no));

    // เลขใบกำกับซื้อซ้ำของผู้ขายเดียวกัน (ทุกช่วงเวลา ไม่นับรายการกลับ/ยกเลิก)
    const dupKeys = new Set();
    if (side === 'INPUT') {
        const d = (await client.query(`
            SELECT COALESCE(NULLIF(regexp_replace(COALESCE(entity_tax_id, ''), '[^0-9]', '', 'g'), ''), UPPER(TRIM(entity_name))) AS ek,
                   UPPER(TRIM(tax_invoice_no)) AS inv
              FROM vt_transaction
             WHERE is_voided = FALSE AND vat_type IN ('INPUT_VAT', 'VAT_DEFERRED') AND COALESCE(tax_invoice_no, '') <> '' AND vat_amount_lc > 0
             GROUP BY 1, 2 HAVING COUNT(DISTINCT module_code || ':' || source_header_id) > 1`)).rows;
        for (const x of d) dupKeys.add(`${x.ek}|${x.inv}`);
    }
    for (const r of rows) {
        const tid = digits(r.entity_tax_id);
        if (!r.reversal && (side === 'INPUT' || r.category === 'STD')) {
            if (!tid) r.flags.push('NO_TAX_ID');
            else if (tid.length !== 13) r.flags.push('BAD_TAX_ID');
        }
        if (side === 'INPUT' && !r.reversal) {
            if (!r.has_invoice_no) r.flags.push('NO_INVOICE_NO');
            if (r.original_date && monthNo(r.doc_date) - monthNo(r.original_date) > 6) r.flags.push('OVER_6M');
            const ek = tid || String(r.entity_name).trim().toUpperCase();
            if (r.vat_amount > 0 && dupKeys.has(`${ek}|${String(r.tax_invoice_no).trim().toUpperCase()}`)) r.flags.push('DUP_INVOICE');
        }
        if (r.reversal) r.flags.push('VOID_REVERSAL');
        else if (r.base_amount < 0) r.flags.push('CREDIT');
    }
    rows.forEach((r, i) => { r.seq = i + 1; });
    await attachDescriptions(client, rows);
    return rows;
};

// ช่อง "รายละเอียด" ของรายงานแบบฟอร์ม: ชื่อสินค้า/บริการในเอกสาร (ไม่ซ้ำ ตามลำดับบรรทัด) — ไม่มีบรรทัด = คำอธิบายหัวเอกสาร
const attachDescriptions = async (client, rows) => {
    const src = { AR: ['ar_transaction', 'ar_transaction_detail', 'COALESCE(NULLIF(TRIM(d.item_name), \'\'), NULLIF(TRIM(d.description), \'\'))'],
        AP: ['ap_transaction', 'ap_transaction_detail', 'COALESCE(NULLIF(TRIM(d.item_name), \'\'), NULLIF(TRIM(d.description), \'\'))'],
        CM: ['cm_transaction', 'cm_transaction_detail', 'NULLIF(TRIM(d.description), \'\')'] };
    const desc = new Map();
    for (const [mod, [head, det, name]] of Object.entries(src)) {
        const ids = [...new Set(rows.filter((r) => r.module_code === mod).map((r) => Number(r.source_header_id)))];
        if (!ids.length) continue;
        const q = await client.query(`
            SELECT h.id, COALESCE((SELECT string_agg(x.nm, ', ' ORDER BY x.ln) FROM (
                       SELECT ${name} AS nm, MIN(d.id) AS ln FROM ${det} d WHERE d.header_id = h.id GROUP BY 1) x WHERE x.nm IS NOT NULL),
                   NULLIF(TRIM(h.description), '')) AS d
              FROM ${head} h WHERE h.id = ANY($1::int[])`, [ids]);
        for (const x of q.rows) desc.set(`${mod}:${x.id}`, x.d || '');
    }
    for (const r of rows) r.description = desc.get(`${r.module_code}:${r.source_header_id}`) || '';
};

const sumBy = (rows, cat) => rows.filter((r) => !cat || r.category === cat).reduce((a, r) => ({
    base: r2(a.base + r.base_amount), vat: r2(a.vat + r.vat_amount), count: a.count + 1,
}), { base: 0, vat: 0, count: 0 });

const filterBranch = (rows, br, taxBranchId) => {
    if (!taxBranchId || !br.taxBranches.length) return rows;
    return rows.filter((r) => br.eff(r.doc_branch_id) === Number(taxBranchId));
};

// ---------------------------------------------------------------------------------------------------------------
// เทียบยอดบัญชีภาษีใน GL
// ---------------------------------------------------------------------------------------------------------------
const vatAccounts = async (client, col) => {
    const tabs = (await client.query(`SELECT DISTINCT table_name FROM information_schema.columns WHERE column_name = $1`, [col])).rows.map((r) => r.table_name);
    const ids = new Set();
    for (const t of tabs) {
        if (!/^[a-z_0-9]+$/.test(t)) continue;
        for (const r of (await client.query(`SELECT DISTINCT ${col} AS id FROM ${t} WHERE ${col} IS NOT NULL`).catch(() => ({ rows: [] }))).rows) ids.add(Number(r.id));
    }
    return [...ids];
};

const glReconcile = async (client, { dateFrom, dateTo, br, taxBranchId, outputRows, inputRows }) => {
    const outAcc = await vatAccounts(client, 'vat_output_account_id');
    const inAcc = await vatAccounts(client, 'vat_input_account_id');
    const all = [...new Set([...outAcc, ...inAcc])];
    const outVat = r2(outputRows.reduce((s, r) => s + r.vat_amount, 0));
    const inVat = r2(inputRows.reduce((s, r) => s + r.vat_amount, 0));
    if (!all.length) return { accounts: [], unmatched: [] };
    let branchIds = null;
    if (taxBranchId && br.taxBranches.length) branchIds = br.rows.filter((b) => br.eff(b.id) === Number(taxBranchId)).map((b) => Number(b.id));
    const includeNull = !branchIds || (br.hq && Number(br.hq.id) === Number(taxBranchId));
    const branchSql = (p) => (branchIds ? ` AND (h.branch_id = ANY($${p}::int[])${includeNull ? ' OR h.branch_id IS NULL' : ''})` : '');

    const mv = (await client.query(`
        SELECT d.account_id AS id, SUM(d.debit_lc - d.credit_lc) AS dr
          FROM gl_entry_detail d JOIN gl_entry_header h ON h.id = d.header_id
         WHERE d.account_id = ANY($1::int[]) AND h.status = 'Posted' AND h.doc_date BETWEEN $2::date AND $3::date${branchSql(4)}
         GROUP BY d.account_id`, branchIds ? [all, dateFrom, dateTo, branchIds] : [all, dateFrom, dateTo])).rows;
    const accName = new Map((await client.query(`SELECT id, account_code, account_name_thai, account_name_eng FROM gl_account WHERE id = ANY($1::int[])`, [all])).rows
        .map((a) => [Number(a.id), a]));
    const glOf = (ids, sign) => r2(mv.filter((m) => ids.includes(Number(m.id))).reduce((s, m) => s + n(m.dr) * sign, 0));
    const accounts = [
        { side: 'OUTPUT', report: outVat, gl: glOf(outAcc, -1), accounts: outAcc.map((id) => accName.get(id)).filter(Boolean) },
        { side: 'INPUT', report: inVat, gl: glOf(inAcc, 1), accounts: inAcc.map((id) => accName.get(id)).filter(Boolean) },
    ].map((x) => ({ ...x, diff: r2(x.report - x.gl) }));

    // รายการบัญชีบนบัญชีภาษีที่ไม่ได้มาจากเอกสารที่มีข้อมูลภาษีในช่วงนี้ (ลงบัญชีตรง / เอกสารไม่มีข้อมูลภาษี)
    const params = [all, dateFrom, dateTo, outAcc];
    if (branchIds) params.push(branchIds);
    const unmatched = (await client.query(`
        WITH src AS (
            SELECT DISTINCT module_code, source_header_id FROM vt_transaction WHERE doc_date BETWEEN $2::date AND $3::date),
        gls AS (
            SELECT x.gl_entry_id AS id FROM src JOIN ar_transaction x ON src.module_code = 'AR' AND x.id = src.source_header_id
            UNION SELECT x.void_gl_entry_id FROM src JOIN ar_transaction x ON src.module_code = 'AR' AND x.id = src.source_header_id
            UNION SELECT x.gl_entry_id FROM src JOIN ap_transaction x ON src.module_code = 'AP' AND x.id = src.source_header_id
            UNION SELECT x.void_gl_entry_id FROM src JOIN ap_transaction x ON src.module_code = 'AP' AND x.id = src.source_header_id
            UNION SELECT x.gl_entry_id FROM src JOIN cm_transaction x ON src.module_code = 'CM' AND x.id = src.source_header_id
            UNION SELECT x.void_gl_entry_id FROM src JOIN cm_transaction x ON src.module_code = 'CM' AND x.id = src.source_header_id),
        docs AS (SELECT DISTINCT doc_no FROM vt_transaction WHERE doc_date BETWEEN $2::date AND $3::date AND doc_no IS NOT NULL)
        SELECT h.id, h.doc_no, h.doc_date::text AS doc_date, h.ref_doc_no, h.description, a.account_code,
               SUM(d.debit_lc - d.credit_lc) AS dr, (d.account_id = ANY($4::int[])) AS is_output
          FROM gl_entry_detail d JOIN gl_entry_header h ON h.id = d.header_id JOIN gl_account a ON a.id = d.account_id
         WHERE d.account_id = ANY($1::int[]) AND h.status = 'Posted' AND h.doc_date BETWEEN $2::date AND $3::date
           AND NOT EXISTS (SELECT 1 FROM gls WHERE gls.id = h.id)
           AND NOT EXISTS (SELECT 1 FROM docs WHERE docs.doc_no = COALESCE(h.ref_doc_no, ''))${branchSql(5)}
         GROUP BY h.id, a.account_code, d.account_id
         HAVING SUM(d.debit_lc - d.credit_lc) <> 0
         ORDER BY h.doc_date, h.doc_no LIMIT 200`, params)).rows
        .map((u) => ({ id: u.id, doc_no: u.doc_no, doc_date: u.doc_date, ref_doc_no: u.ref_doc_no, description: u.description,
            account_code: u.account_code, side: u.is_output ? 'OUTPUT' : 'INPUT', amount: r2(u.is_output ? -n(u.dr) : n(u.dr)) }));
    return { accounts, unmatched };
};

// ---------------------------------------------------------------------------------------------------------------
// GET /vt/vat_report
// ---------------------------------------------------------------------------------------------------------------
const getVatReport = async (req, res) => {
    const q = req.query;
    const kind = String(q.kind || (q.vat_type === 'INPUT_VAT' ? 'INPUT' : q.vat_type === 'OUTPUT_VAT' ? 'OUTPUT' : '')).toUpperCase();
    if (!['OUTPUT', 'INPUT', 'SUMMARY'].includes(kind)) return res.status(400).json({ message: 'kind is required (OUTPUT | INPUT | SUMMARY)' });
    const dateFrom = q.date_from || today();
    const dateTo = q.date_to || today();
    const taxBranchId = q.tax_branch_id && q.tax_branch_id !== 'all' ? Number(q.tax_branch_id) : null;
    const client = await req.dbPool.connect();
    try {
        await ensureVtSchema(client);
        const br = await loadBranches(client);
        const side = async (s) => filterBranch(await buildRows(client, await loadLines(client, { side: s, dateFrom, dateTo }), s), br, taxBranchId);
        const branch = taxBranchId ? br.taxBranches.find((b) => Number(b.id) === taxBranchId) || null : null;
        const head = {
            kind, date_from: dateFrom, date_to: dateTo,
            branch: branch ? { id: branch.id, branch_code: branch.branch_code, branch_name_thai: branch.branch_name_thai,
                branch_name_eng: branch.branch_name_eng, tax_branch_no: branch.tax_branch_no } : null,
            has_tax_branches: br.taxBranches.length > 0,
        };
        if (kind !== 'SUMMARY') {
            const rows = await side(kind);
            const flagged = (f) => rows.filter((r) => r.flags.includes(f));
            const c = await loadCompany(client);
            return res.json({
                ...head, rows,
                company: { name: c.company_name, name_en: c.company_name_en, address1: c.company_address1, address2: c.company_address2, tax_id: c.company_tax_id },
                totals: { all: sumBy(rows), std: sumBy(rows, 'STD'), zero: sumBy(rows, 'ZERO'), exempt: sumBy(rows, 'EXEMPT') },
                checks: {
                    no_tax_id: flagged('NO_TAX_ID').length, bad_tax_id: flagged('BAD_TAX_ID').length,
                    no_invoice_no: flagged('NO_INVOICE_NO').length,
                    over_6m: flagged('OVER_6M').length, over_6m_vat: r2(flagged('OVER_6M').reduce((s, r) => s + r.vat_amount, 0)),
                    dup_invoice: flagged('DUP_INVOICE').length, credit: flagged('CREDIT').length, void_reversal: flagged('VOID_REVERSAL').length,
                },
                entities: new Set(rows.map((r) => digits(r.entity_tax_id) || r.entity_name)).size,
            });
        }
        const out = await side('OUTPUT');
        const inp = await side('INPUT');
        const o = { all: sumBy(out), std: sumBy(out, 'STD'), zero: sumBy(out, 'ZERO'), exempt: sumBy(out, 'EXEMPT') };
        const i = sumBy(inp);
        const carry = r2(q.carry_forward);
        const net = r2(o.all.vat - i.vat);
        const pp30 = {
            b1_sales: o.all.base, b2_zero: o.zero.base, b3_exempt: o.exempt.base, b4_taxable: o.std.base, b5_output_vat: o.all.vat,
            b6_purchase: i.base, b7_input_vat: i.vat,
            b8_payable: net > 0 ? net : 0, b9_overpaid: net < 0 ? r2(-net) : 0, b10_carry_forward: carry,
            b11_net_payable: r2(Math.max(0, net - carry)), b12_net_overpaid: r2(Math.max(0, carry - net)),
            output_count: o.all.count, input_count: i.count,
        };
        const gl = await glReconcile(client, { dateFrom, dateTo, br, taxBranchId, outputRows: out, inputRows: inp });
        // กำหนดยื่น ภ.พ.30: ภายในวันที่ 15 ของเดือนถัดไป (ยื่นออนไลน์ขยายได้) — ข้อมูลประกอบ
        const [y, m] = String(dateTo).split('-').map(Number);
        const due = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-15`;
        res.json({
            ...head, pp30, gl, due_date: due,
            checks: {
                output_tax_id: out.filter((r) => r.flags.includes('NO_TAX_ID') || r.flags.includes('BAD_TAX_ID')).length,
                input_tax_id: inp.filter((r) => r.flags.includes('NO_TAX_ID') || r.flags.includes('BAD_TAX_ID')).length,
                over_6m: inp.filter((r) => r.flags.includes('OVER_6M')).length,
                dup_invoice: inp.filter((r) => r.flags.includes('DUP_INVOICE')).length,
            },
        });
    } catch (err) {
        console.error('VAT Report error:', err);
        res.status(httpStatus(err)).json({ message: err.message, error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { getVatReport, fetchBranches };
