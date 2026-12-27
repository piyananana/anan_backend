// controllers/cd/cdMasterToolsController.js
// ข้อมูลสรุปสำหรับหน้าจอข้อมูลทั่วไป (CD) แบบ B ของ IM (user 2026-11-29, project_cd_master_screens_redesign)
// + ข้อความบอกเหตุผลเมื่อลบไม่ได้ (เดิม FK ทำให้ขึ้น Internal server error)
const { httpStatus } = require('../../utils/httpStatus');
const { today } = require('../../utils/dateUtil');

const has = async (db, table) =>
    (await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${table}`])).rows[0].ok;
const hasCol = async (db, table, col) =>
    (await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`, [table, col])).rows.length > 0;
const num = (v, dp = 2) => { const f = 10 ** dp; return Math.round((Number(v) || 0) * f) / f; };
const yearRange = () => { const y = today().slice(0, 4); return [`${y}-01-01`, `${y}-12-31`]; };

// นับแถวที่อ้างอิง (ข้ามตาราง/คอลัมน์ที่ไม่มีในฐานข้อมูลนี้)
const countRef = async (db, table, col, id, extra = '') => {
    if (!(await has(db, table)) || !(await hasCol(db, table, col))) return 0;
    return Number((await db.query(`SELECT COUNT(*) n FROM ${table} WHERE ${col} = $1 ${extra}`, [id])).rows[0].n);
};

// refs = [[table, column, labelTh], ...] → ข้อความ "ลบไม่ได้ เพราะ…" หรือ null
const deleteBlock = async (db, id, refs, what) => {
    const parts = [];
    for (const [t, c, label] of refs) {
        const n = await countRef(db, t, c, id);
        if (n) parts.push(`${label} ${n.toLocaleString('en-US')} รายการ`);
    }
    return parts.length ? `ลบไม่ได้ เพราะมี${parts.join(', ')} ใช้${what}นี้อยู่ ให้หยุดใช้แทน` : null;
};

// ─── สาขา ──────────────────────────────────────────────────────────────────────
const BRANCH_DOCS = [
    ['gl_entry_header', 'GL'], ['ar_transaction', 'AR'], ['ap_transaction', 'AP'], ['im_transaction', 'IM'],
    ['so_transaction', 'SO'], ['quote_transaction', 'QT'], ['po_transaction', 'PO'], ['pr_transaction', 'PR'], ['mo_header', 'MO'],
];
const BRANCH_REFS = [
    ...BRANCH_DOCS.map(([t, m]) => [t, 'branch_id', `เอกสาร ${m}`]),
    ['gl_entry_detail', 'branch_id', 'บรรทัดรายการบัญชี'],
    ['im_warehouse', 'branch_id', 'คลังสินค้า'], ['cm_bank_account', 'branch_id', 'บัญชีธนาคาร'],
    ['sa_user_branch', 'branch_id', 'ผู้ใช้'], ['ar_collector', 'branch_id', 'ผู้วางบิล/เก็บเงิน'],
    ['sa_doc_number_branch', 'branch_id', 'เลขที่เอกสารของสาขา'], ['cm_doc_number_config', 'branch_id', 'เลขที่เอกสาร CM'],
];

const fetchBranchUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const out = new Map();
        const row = (id) => { if (!out.has(id)) out.set(id, { id, user_count: 0, warehouse_count: 0, bank_account_count: 0 }); return out.get(id); };
        for (const [t, k] of [['sa_user_branch', 'user_count'], ['im_warehouse', 'warehouse_count'], ['cm_bank_account', 'bank_account_count']]) {
            if (!(await has(db, t))) continue;
            for (const r of (await db.query(`SELECT branch_id id, COUNT(*) n FROM ${t} WHERE branch_id IS NOT NULL GROUP BY 1`)).rows) row(Number(r.id))[k] = Number(r.n);
        }
        res.json([...out.values()]);
    } catch (err) {
        console.error('Error fetching branch usage:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const fetchBranchSummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const [from, to] = yearRange();
        const docs = [];
        for (const [t, m] of BRANCH_DOCS) {
            if (!(await has(db, t)) || !(await hasCol(db, t, 'branch_id'))) continue;
            const n = Number((await db.query(`SELECT COUNT(*) n FROM ${t} WHERE branch_id = $1 AND doc_date BETWEEN $2::date AND $3::date
                  AND COALESCE(status,'') NOT IN ('Deleted')`, [id, from, to])).rows[0].n);
            if (n) docs.push({ module: m, count: n });
        }
        let users = 0; let defaultUsers = 0;
        if (await has(db, 'sa_user_branch')) {
            const u = (await db.query(`SELECT COUNT(*) n, COUNT(*) FILTER (WHERE is_default) d FROM sa_user_branch WHERE branch_id = $1`, [id])).rows[0];
            users = Number(u.n); defaultUsers = Number(u.d);
        }
        const warehouses = (await has(db, 'im_warehouse'))
            ? (await db.query(`SELECT warehouse_code, warehouse_name_th, warehouse_name_en, is_active FROM im_warehouse WHERE branch_id = $1 ORDER BY warehouse_code`, [id])).rows
            : [];
        const banks = (await has(db, 'cm_bank_account'))
            ? (await db.query(`SELECT account_code, account_name_th, account_name_en, is_active FROM cm_bank_account WHERE branch_id = $1 ORDER BY account_code`, [id])).rows
            : [];
        const docNumbers = await countRef(db, 'sa_doc_number_branch', 'branch_id', id);
        res.json({
            user_count: users, default_user_count: defaultUsers,
            warehouses, bank_accounts: banks, doc_number_count: docNumbers,
            docs, doc_total: docs.reduce((s, d) => s + d.count, 0),
        });
    } catch (err) {
        console.error('Error fetching branch summary:', err);
        res.status(httpStatus(err)).json({ error: err.message });
    }
};

const branchDeleteBlock = (db, id) => deleteBlock(db, id, BRANCH_REFS, 'สาขา');

module.exports = { has, hasCol, num, yearRange, countRef, deleteBlock, fetchBranchUsage, fetchBranchSummary, branchDeleteBlock };

// ─── ธนาคาร ─────────────────────────────────────────────────────────────────────
const fetchBankUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const out = new Map();
        const row = (id) => { if (!out.has(id)) out.set(id, { id, branch_count: 0, company_account_count: 0 }); return out.get(id); };
        if (await has(db, 'cd_bank_branch')) {
            for (const r of (await db.query(`SELECT bank_id id, COUNT(*) n FROM cd_bank_branch GROUP BY 1`)).rows) row(Number(r.id)).branch_count = Number(r.n);
        }
        if (await has(db, 'cm_bank_account')) {
            for (const r of (await db.query(`SELECT bank_id id, COUNT(*) n FROM cm_bank_account WHERE bank_id IS NOT NULL GROUP BY 1`)).rows) row(Number(r.id)).company_account_count = Number(r.n);
        }
        res.json([...out.values()]);
    } catch (err) { console.error('Error fetching bank usage:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

const fetchBankSummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const accounts = (await has(db, 'cm_bank_account'))
            ? (await db.query(`SELECT account_code, account_name_th, account_name_en, account_number, account_type, is_check_account, is_active
                  FROM cm_bank_account WHERE bank_id = $1 ORDER BY account_code`, [id])).rows : [];
        let pdc = { n: 0, a: 0 };
        if (await has(db, 'cm_post_dated_check')) {
            pdc = (await db.query(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) a FROM cm_post_dated_check WHERE bank_id = $1 AND status = 'Holding'`, [id])).rows[0];
        }
        res.json({ accounts, pdc_holding_count: Number(pdc.n), pdc_holding_amount: num(pdc.a) });
    } catch (err) { console.error('Error fetching bank summary:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

const bankDeleteBlock = (db, id) => deleteBlock(db, id, [
    ['cm_bank_account', 'bank_id', 'บัญชีธนาคารของบริษัท'], ['cm_post_dated_check', 'bank_id', 'เช็คลงวันที่ล่วงหน้า'],
], 'ธนาคาร');

// ─── ประเภทธุรกิจ ────────────────────────────────────────────────────────────────
const fetchBusinessTypeUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const out = new Map();
        const row = (id) => { if (!out.has(id)) out.set(id, { id, customer_count: 0, vendor_count: 0 }); return out.get(id); };
        for (const [t, k] of [['ar_customer', 'customer_count'], ['ap_vendor', 'vendor_count']]) {
            if (!(await has(db, t))) continue;
            for (const r of (await db.query(`SELECT business_type_id id, COUNT(*) n FROM ${t} WHERE business_type_id IS NOT NULL GROUP BY 1`)).rows) row(Number(r.id))[k] = Number(r.n);
        }
        res.json([...out.values()]);
    } catch (err) { console.error('Error fetching business type usage:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

const fetchBusinessTypeSummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const side = async (t, code, th, en, grpT, grpCol) => {
            if (!(await has(db, t))) return { total: 0, active: 0, rows: [] };
            const c = (await db.query(`SELECT COUNT(*) n, COUNT(*) FILTER (WHERE is_active) a FROM ${t} WHERE business_type_id = $1`, [id])).rows[0];
            const g = await has(db, grpT);
            const rows = (await db.query(`SELECT x.${code} AS code, x.${th} AS name_th, x.${en} AS name_en, x.is_active, ${g ? 'g.group_code' : 'NULL'} AS group_code
                  FROM ${t} x ${g ? `LEFT JOIN ${grpT} g ON g.id = x.${grpCol}` : ''} WHERE x.business_type_id = $1 ORDER BY x.${code} LIMIT 20`, [id])).rows;
            return { total: Number(c.n), active: Number(c.a), rows };
        };
        const customers = await side('ar_customer', 'customer_code', 'customer_name_th', 'customer_name_en', 'ar_customer_group', 'customer_group_id');
        const vendors = await side('ap_vendor', 'vendor_code', 'vendor_name_th', 'vendor_name_en', 'ap_vendor_group', 'vendor_group_id');
        res.json({ customers, vendors });
    } catch (err) { console.error('Error fetching business type summary:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

const businessTypeDeleteBlock = (db, id) => deleteBlock(db, id, [
    ['ar_customer', 'business_type_id', 'ลูกค้า'], ['ap_vendor', 'business_type_id', 'ผู้ขาย'],
], 'ประเภทธุรกิจ');

// ─── เขตการขาย ──────────────────────────────────────────────────────────────────
const fetchTerritoryUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const out = new Map();
        const row = (id) => { if (!out.has(id)) out.set(id, { id, salesperson_count: 0, customer_count: 0 }); return out.get(id); };
        if (await has(db, 'cd_salesperson_territory')) {
            for (const r of (await db.query(`SELECT territory_id id, COUNT(DISTINCT salesperson_id) n FROM cd_salesperson_territory GROUP BY 1`)).rows) row(Number(r.id)).salesperson_count = Number(r.n);
        }
        if (await hasCol(db, 'ar_customer', 'sales_territory_id')) {
            for (const r of (await db.query(`SELECT sales_territory_id id, COUNT(*) n FROM ar_customer WHERE sales_territory_id IS NOT NULL GROUP BY 1`)).rows) row(Number(r.id)).customer_count = Number(r.n);
        }
        res.json([...out.values()]);
    } catch (err) { console.error('Error fetching territory usage:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

const fetchTerritorySummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const ids = (await db.query(`
            WITH RECURSIVE t AS (SELECT id FROM cd_sales_territory WHERE id = $1
                UNION ALL SELECT c.id FROM cd_sales_territory c JOIN t ON c.parent_id = t.id)
            SELECT id FROM t`, [id])).rows.map((r) => Number(r.id));
        const salespeople = (await has(db, 'cd_salesperson_territory'))
            ? (await db.query(`SELECT s.salesperson_code, s.salesperson_name_thai, s.salesperson_name_eng, s.salesperson_type, s.is_active, st.is_primary,
                       to_char(st.effective_date_from,'YYYY-MM-DD') AS date_from, to_char(st.effective_date_to,'YYYY-MM-DD') AS date_to
                  FROM cd_salesperson_territory st JOIN cd_salesperson s ON s.id = st.salesperson_id
                 WHERE st.territory_id = $1 ORDER BY s.salesperson_code`, [id])).rows : [];
        const spAll = (await has(db, 'cd_salesperson_territory'))
            ? Number((await db.query(`SELECT COUNT(DISTINCT salesperson_id) n FROM cd_salesperson_territory WHERE territory_id = ANY($1::int[])`, [ids])).rows[0].n) : 0;
        let cuDirect = 0; let cuAll = 0;
        if (await hasCol(db, 'ar_customer', 'sales_territory_id')) {
            cuDirect = Number((await db.query(`SELECT COUNT(*) n FROM ar_customer WHERE sales_territory_id = $1`, [id])).rows[0].n);
            cuAll = Number((await db.query(`SELECT COUNT(*) n FROM ar_customer WHERE sales_territory_id = ANY($1::int[])`, [ids])).rows[0].n);
        }
        res.json({ sub_count: ids.length - 1, salespeople, salesperson_count: salespeople.length, salesperson_count_all: spAll,
            customer_count: cuDirect, customer_count_all: cuAll });
    } catch (err) { console.error('Error fetching territory summary:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

const territoryDeleteBlock = (db, id) => deleteBlock(db, id, [
    ['cd_sales_territory', 'parent_id', 'เขตย่อย'], ['ar_customer', 'sales_territory_id', 'ลูกค้า'],
    ['cd_salesperson_territory', 'territory_id', 'พนักงานขายในเขต'],
], 'เขตการขาย');

// ─── พนักงานขาย ─────────────────────────────────────────────────────────────────
// ยอดขาย = ส่วนแบ่งก่อน VAT (share_amount) ของเอกสาร AR ที่ Post แล้ว: ตั้งหนี้/เพิ่มหนี้ (+), ลดหนี้ (−)
const AR_SALES_SIGN = `CASE WHEN d.sys_doc_type IN ('10','30','35') THEN 1 WHEN d.sys_doc_type IN ('50','55') THEN -1 ELSE 0 END`;

const fetchSalespersonUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const out = new Map();
        const row = (id) => { if (!out.has(id)) out.set(id, { id, customer_count: 0, territory_count: 0, territory_ids: [], main_territory_code: null }); return out.get(id); };
        if (await has(db, 'ar_customer_salesperson')) {
            for (const r of (await db.query(`SELECT salesperson_id id, COUNT(DISTINCT customer_id) n FROM ar_customer_salesperson GROUP BY 1`)).rows) row(Number(r.id)).customer_count = Number(r.n);
        }
        if (await has(db, 'cd_salesperson_territory')) {
            for (const r of (await db.query(`SELECT st.salesperson_id id, st.territory_id, st.is_primary, t.territory_code
                  FROM cd_salesperson_territory st JOIN cd_sales_territory t ON t.id = st.territory_id ORDER BY st.is_primary DESC, t.territory_code`)).rows) {
                const x = row(Number(r.id));
                x.territory_count += 1; x.territory_ids.push(Number(r.territory_id));
                if (r.is_primary && !x.main_territory_code) x.main_territory_code = r.territory_code;
            }
        }
        res.json([...out.values()]);
    } catch (err) { console.error('Error fetching salesperson usage:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

const fetchSalespersonSummary = async (req, res) => {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid id' });
    try {
        const db = req.dbPool;
        const d0 = today();
        let sales = { a: 0, n: 0 };
        if (await has(db, 'ar_transaction_salesperson')) {
            sales = (await db.query(`
                SELECT COALESCE(SUM(sp.share_amount * ${AR_SALES_SIGN}),0) a, COUNT(DISTINCT t.id) FILTER (WHERE ${AR_SALES_SIGN} <> 0) n
                  FROM ar_transaction_salesperson sp JOIN ar_transaction t ON t.id = sp.header_id
                  JOIN sa_module_document d ON d.id = t.doc_id
                 WHERE sp.salesperson_id = $1 AND t.status = 'Posted' AND t.doc_date BETWEEN $2::date AND $3::date`,
                [id, `${d0.slice(0, 7)}-01`, d0])).rows[0];
        }
        let customers = []; let cuTotal = 0; let cuPrimary = 0;
        if (await has(db, 'ar_customer_salesperson')) {
            const c = (await db.query(`SELECT COUNT(DISTINCT customer_id) n, COUNT(DISTINCT customer_id) FILTER (WHERE is_primary) p FROM ar_customer_salesperson WHERE salesperson_id = $1`, [id])).rows[0];
            cuTotal = Number(c.n); cuPrimary = Number(c.p);
            customers = (await db.query(`
                SELECT c.customer_code, c.customer_name_th, c.customer_name_en, c.is_active, cs.is_primary, cs.share_percent, t.territory_code
                  FROM ar_customer_salesperson cs JOIN ar_customer c ON c.id = cs.customer_id
                  LEFT JOIN cd_sales_territory t ON t.id = c.sales_territory_id
                 WHERE cs.salesperson_id = $1 ORDER BY c.customer_code LIMIT 20`, [id])).rows
                .map((r) => ({ ...r, share_percent: r.share_percent == null ? null : Number(r.share_percent) }));
        }
        res.json({ month_sales: num(sales.a), month_doc_count: Number(sales.n), customers, customer_count: cuTotal, primary_customer_count: cuPrimary });
    } catch (err) { console.error('Error fetching salesperson summary:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

const salespersonDeleteBlock = (db, id) => deleteBlock(db, id, [
    ['ar_customer', 'salesperson_id', 'ลูกค้า'], ['ar_customer_salesperson', 'salesperson_id', 'ลูกค้า (ผู้ดูแลหลายคน)'],
    ['ar_transaction_salesperson', 'salesperson_id', 'เอกสาร AR'], ['im_transaction_salesperson', 'salesperson_id', 'เอกสาร IM'],
    ['so_transaction_salesperson', 'salesperson_id', 'ใบสั่งขาย'], ['quote_transaction_salesperson', 'salesperson_id', 'ใบเสนอราคา'],
], 'พนักงานขาย');

// ─── สกุลเงิน ───────────────────────────────────────────────────────────────────
const CUR_DOCS = [['ap_transaction', 'AP'], ['ar_transaction', 'AR'], ['im_transaction', 'IM'], ['cm_transaction', 'CM'],
    ['po_transaction', 'PO'], ['pr_transaction', 'PR'], ['so_transaction', 'SO'], ['quote_transaction', 'QT']];

const fetchCurrencyUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const [from, to] = yearRange();
        const out = new Map();
        const row = (code) => { if (!out.has(code)) out.set(code, { currency_code: code, docs: {}, doc_total: 0, customer_count: 0, vendor_count: 0, bank_accounts: [] }); return out.get(code); };
        for (const [t, m] of CUR_DOCS) {
            if (!(await has(db, t)) || !(await hasCol(db, t, 'currency_code'))) continue;
            for (const r of (await db.query(`SELECT currency_code c, COUNT(*) n FROM ${t} WHERE currency_code IS NOT NULL AND doc_date BETWEEN $1::date AND $2::date
                  AND COALESCE(status,'') <> 'Deleted' GROUP BY 1`, [from, to])).rows) {
                const x = row(r.c); x.docs[m] = Number(r.n); x.doc_total += Number(r.n);
            }
        }
        for (const [t, k] of [['ar_customer', 'customer_count'], ['ap_vendor', 'vendor_count']]) {
            if (!(await has(db, t))) continue;
            for (const r of (await db.query(`SELECT currency_code c, COUNT(*) n FROM ${t} WHERE currency_code IS NOT NULL GROUP BY 1`)).rows) row(r.c)[k] = Number(r.n);
        }
        if (await has(db, 'cm_bank_account')) {
            for (const r of (await db.query(`SELECT currency_code c, account_code FROM cm_bank_account WHERE currency_code IS NOT NULL ORDER BY account_code`)).rows) row(r.c).bank_accounts.push(r.account_code);
        }
        res.json([...out.values()]);
    } catch (err) { console.error('Error fetching currency usage:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

const currencyDeleteBlock = async (db, id) => {
    const cur = (await db.query(`SELECT currency_code, base_currency_flag FROM cd_currency WHERE id = $1`, [id])).rows[0];
    if (!cur) return null;
    if (cur.base_currency_flag) return 'ลบไม่ได้ เพราะเป็นสกุลเงินหลักของระบบ';
    const parts = [];
    let docs = 0;
    for (const [t] of CUR_DOCS) {
        if (await has(db, t) && await hasCol(db, t, 'currency_id')) docs += await countRef(db, t, 'currency_id', id);
        else if (await has(db, t) && await hasCol(db, t, 'currency_code')) docs += await countRef(db, t, 'currency_code', cur.currency_code);
    }
    docs += await countRef(db, 'gl_entry_header', 'currency_id', id);
    if (docs) parts.push(`เอกสาร ${docs.toLocaleString('en-US')} รายการ`);
    for (const [t, c, label] of [['ar_customer', 'currency_code', 'ลูกค้า'], ['ap_vendor', 'currency_code', 'ผู้ขาย'], ['cm_bank_account', 'currency_code', 'บัญชีธนาคาร']]) {
        const n = await countRef(db, t, c, cur.currency_code);
        if (n) parts.push(`${label} ${n} รายการ`);
    }
    const pl = await countRef(db, 'im_price_list', 'currency_id', id);
    if (pl) parts.push(`รายการราคา ${pl} รายการ`);
    return parts.length ? `ลบไม่ได้ เพราะมี${parts.join(', ')} ใช้สกุลเงินนี้อยู่ ให้หยุดใช้แทน` : null;
};

// ─── อัตรา VAT ──────────────────────────────────────────────────────────────────
const VAT_LINES = [['ar_transaction_detail', 'ar_transaction', 'AR'], ['ap_transaction_detail', 'ap_transaction', 'AP'],
    ['im_transaction_detail', 'im_transaction', 'IM'], ['cm_transaction_detail', 'cm_transaction', 'CM'],
    ['po_transaction_detail', 'po_transaction', 'PO'], ['so_transaction_detail', 'so_transaction', 'SO'], ['quote_transaction_detail', 'quote_transaction', 'QT']];

const fetchVatUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const [from, to] = yearRange();
        const out = new Map();
        const row = (code) => { if (!out.has(code)) out.set(code, { vat_code: code, item_count: 0, lines: {}, line_total: 0 }); return out.get(code); };
        if (await hasCol(db, 'im_item', 'default_vat_type')) {
            for (const r of (await db.query(`SELECT default_vat_type c, COUNT(*) n FROM im_item WHERE default_vat_type IS NOT NULL GROUP BY 1`)).rows) row(r.c).item_count = Number(r.n);
        }
        for (const [dt, ht, m] of VAT_LINES) {
            if (!(await has(db, dt)) || !(await hasCol(db, dt, 'vat_type'))) continue;
            for (const r of (await db.query(`SELECT d.vat_type c, COUNT(*) n FROM ${dt} d JOIN ${ht} h ON h.id = d.header_id
                  WHERE d.vat_type IS NOT NULL AND h.doc_date BETWEEN $1::date AND $2::date AND COALESCE(h.status,'') <> 'Deleted' GROUP BY 1`, [from, to])).rows) {
                const x = row(r.c); x.lines[m] = Number(r.n); x.line_total += Number(r.n);
            }
        }
        const items = (await has(db, 'im_item')) ? Number((await db.query(`SELECT COUNT(*) n FROM im_item`)).rows[0].n) : 0;
        res.json({ item_total: items, rows: [...out.values()] });
    } catch (err) { console.error('Error fetching vat usage:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

const vatDeleteBlock = async (db, id) => {
    const v = (await db.query(`SELECT vat_code FROM cd_vat_rate WHERE id = $1`, [id])).rows[0];
    if (!v) return null;
    let lines = 0;
    for (const [dt] of VAT_LINES) if (await hasCol(db, dt, 'vat_type')) lines += await countRef(db, dt, 'vat_type', v.vat_code);
    const items = await countRef(db, 'im_item', 'default_vat_type', v.vat_code);
    const parts = [];
    if (lines) parts.push(`บรรทัดเอกสาร ${lines.toLocaleString('en-US')} รายการ`);
    if (items) parts.push(`สินค้า ${items.toLocaleString('en-US')} รายการ (ค่าตั้งต้น)`);
    return parts.length ? `ลบไม่ได้ เพราะมี${parts.join(', ')} ใช้ประเภทภาษีนี้อยู่ ให้หยุดใช้หรือใส่วันสิ้นสุดแทน` : null;
};

// ─── ภาษีหัก ณ ที่จ่าย ───────────────────────────────────────────────────────────
const WHT_TABLES = [['ap_transaction_wht', 'ap_transaction', 'AP'], ['ar_transaction_wht', 'ar_transaction', 'AR'],
    ['cm_transaction_wht', 'cm_transaction', 'CM'], ['im_transaction_wht', 'im_transaction', 'IM']];

const fetchWhtUsage = async (req, res) => {
    try {
        const db = req.dbPool;
        const [from, to] = yearRange();
        const out = new Map();
        const row = (id) => { if (!out.has(id)) out.set(id, { id, by_module: {}, count: 0, wht_amount: 0, base_amount: 0 }); return out.get(id); };
        for (const [wt, ht, m] of WHT_TABLES) {
            if (!(await has(db, wt))) continue;
            for (const r of (await db.query(`SELECT w.wht_type_id id, COUNT(*) n, COALESCE(SUM(w.wht_amount_lc),0) a, COALESCE(SUM(w.base_amount_lc),0) b
                  FROM ${wt} w JOIN ${ht} h ON h.id = w.header_id
                 WHERE w.wht_type_id IS NOT NULL AND h.doc_date BETWEEN $1::date AND $2::date AND COALESCE(h.status,'') NOT IN ('Deleted','Voided','Void','Cancelled')
                 GROUP BY 1`, [from, to])).rows) {
                const x = row(Number(r.id)); x.by_module[m] = Number(r.n); x.count += Number(r.n);
                x.wht_amount = num(x.wht_amount + Number(r.a)); x.base_amount = num(x.base_amount + Number(r.b));
            }
        }
        res.json([...out.values()]);
    } catch (err) { console.error('Error fetching wht usage:', err); res.status(httpStatus(err)).json({ error: err.message }); }
};

// ar/im_transaction_wht ตั้ง ON DELETE SET NULL — ลบประเภทแล้วเอกสารจะหลุดการอ้างอิง จึงต้องกันไว้ทุกตาราง
const whtDeleteBlock = (db, id) => deleteBlock(db, id, WHT_TABLES.map(([wt, , m]) => [wt, 'wht_type_id', `รายการหัก ณ ที่จ่ายในเอกสาร ${m}`]), 'ประเภทภาษี');

Object.assign(module.exports, {
    fetchBankUsage, fetchBankSummary, bankDeleteBlock,
    fetchBusinessTypeUsage, fetchBusinessTypeSummary, businessTypeDeleteBlock,
    fetchTerritoryUsage, fetchTerritorySummary, territoryDeleteBlock,
    fetchSalespersonUsage, fetchSalespersonSummary, salespersonDeleteBlock,
    fetchCurrencyUsage, currencyDeleteBlock,
    fetchVatUsage, vatDeleteBlock,
    fetchWhtUsage, whtDeleteBlock,
});
