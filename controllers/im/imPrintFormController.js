// controllers/im/imPrintFormController.js — แบบฟอร์มพิมพ์กลาง (หน้าจอออกแบบ + หน้าจอพิมพ์)
// ฟอร์ม = im_print_form (+ ชุดสำเนา im_print_form_copy), ข้อมูลตามแหล่งข้อมูลใน utils/printDataSources.js,
// ประวัติการพิมพ์ = im_print_log — ตาราง/คำอธิบายอยู่ใน sql/print_form.sql (ระบบรันให้เองครั้งแรก)

const fs = require('fs');
const path = require('path');
const { SOURCES, loadCompany } = require('../../utils/printDataSources');
const { ORIGINS, ORIGIN_DOC_TYPES, candidates, srcModuleOf, VOID_STATUSES, PENDING_STATUSES, loadHead, buildItems, userInfo, canPrintMenus, nettingDocIds } = require('../../utils/printSet');

const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, '..', '..', 'sql', 'print_form.sql'), 'utf8');
const ensured = new Set();
const ensureSchema = async (pool) => {
    const dbName = pool.options?.database || pool.database;
    if (dbName && ensured.has(dbName)) return;
    await pool.query(SCHEMA_SQL);
    if (dbName && typeof pool.release !== 'function') ensured.add(dbName);
};

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const sendErr = (res, error, label) => {
    if (error.status) return res.status(error.status).json({ message: error.message });
    if (error.code === '23505') return res.status(400).json({ message: 'รหัสแบบฟอร์มซ้ำ' });
    console.error(label, error);
    res.status(500).json({ message: 'Internal server error' });
};

const getSource = (key) => {
    const src = SOURCES[key];
    if (!src) throw httpErr(400, `ไม่พบแหล่งข้อมูล ${key}`);
    return src;
};

const MODES = ['LASER', 'PREPRINTED'];
const numOr = (v, d) => (v === undefined || v === null || v === '' || isNaN(Number(v)) ? d : Number(v));

// โมดูลเจ้าของฟอร์ม — แต่ละโมดูลมีหน้าจอสร้างฟอร์มของตัวเอง (user 2026-12-10)
// แหล่งข้อมูลใช้ได้ในโมดูลที่มีประเภทเอกสารอยู่ในแหล่งนั้น (docTypes[].module)
const FORM_MODULES = ['IM', 'AR', 'AP', 'CM', 'PO', 'SO', 'MO', 'GL']; // GL = ใบสำคัญ GL (2026-12-13)
const srcModules = (src) => [...new Set(src.docTypes.map(t => t.module))];
const getModule = (v) => {
    const m = String(v || '').trim().toUpperCase();
    if (!FORM_MODULES.includes(m)) throw httpErr(400, `โมดูลไม่ถูกต้อง: ${v || '-'}`);
    return m;
};
const checkSourceModule = (src, module) => {
    if (!srcModules(src).includes(module)) throw httpErr(400, `แหล่งข้อมูล ${src.name_th} ใช้ในโมดูล ${module} ไม่ได้`);
};

// ── แหล่งข้อมูล ─────────────────────────────────────────────────────────────
// GET /print_form_source?module=AR — รายการแหล่งข้อมูล + ฟิลด์ (สำหรับหน้าจอออกแบบ) ระบุ module = เฉพาะแหล่งของโมดูลนั้น
const fetchSources = async (req, res) => {
    try {
        const module = req.query.module ? getModule(req.query.module) : null;
        res.status(200).json(Object.values(SOURCES).filter(s => !module || srcModules(s).includes(module)).map(s => ({
            key: s.key, name_th: s.name_th, name_en: s.name_en, party: s.party || 'customer', menu: s.menu || null,
            modules: srcModules(s), allow_draft: !!s.allowDraft, fields: s.fields,
        })));
    } catch (error) { sendErr(res, error, 'Error fetching print sources:'); }
};

// ประเภทเอกสารของแหล่งข้อมูลที่ผู้ใช้มีสิทธิ์ (sa_user_document)
const permittedDocTypes = async (db, src, userId) => {
    const rows = [];
    for (const t of src.docTypes) {
        const r = await db.query(`
            SELECT m.id, m.doc_code, m.doc_name_thai, m.doc_name_eng, m.sys_doc_type, $3::text AS module
              FROM sa_module_document m
              JOIN sa_user_document u ON u.doc_id = m.id
             WHERE u.user_id = $1 AND m.sys_module = $2 AND m.sys_doc_type = ANY($4::text[])
               AND m.is_active = TRUE AND m.is_doc_type = TRUE
             ORDER BY m.doc_code`, [userId, t.sys_module, t.module, t.sys_doc_types]);
        rows.push(...r.rows);
    }
    return rows;
};

// GET /print_form_source/:key/doc_types
const fetchDocTypes = async (req, res) => {
    try {
        const src = getSource(req.params.key);
        const userId = Number(req.headers.userid);
        if (!userId) throw httpErr(401, 'ต้องระบุ UserId');
        res.status(200).json(await permittedDocTypes(req.dbPool, src, userId));
    } catch (error) { sendErr(res, error, 'Error fetching print doc types:'); }
};

// จำนวนครั้งที่พิมพ์แล้ว + พิมพ์ล่าสุดต่อเอกสาร: Map(key → { cnt, last })
// นับแยกตามแหล่งข้อมูล (srcKey): เอกสารเดียวกันพิมพ์ได้หลายฟอร์ม เช่น IM 14 = ใบรับสินค้า + ใบสำคัญจ่าย (user 2026-12-30)
const printCounts = async (db, keys, srcKey) => {
    const pairs = keys.map(k => k.split(':')).filter(p => p.length === 2 && Number(p[1]));
    if (!pairs.length) return new Map();
    const r = await db.query(`
        SELECT DISTINCT ON (doc_module, record_id) doc_module || ':' || record_id AS key,
               print_no AS cnt, printed_at AS last, printed_by AS last_by
          FROM im_print_log
         WHERE (doc_module, record_id) IN (SELECT * FROM unnest($1::text[], $2::int[]))
           AND ($3::text IS NULL OR data_source = $3)
         ORDER BY doc_module, record_id, print_no DESC, id DESC`, [pairs.map(p => p[0]), pairs.map(p => Number(p[1])), srcKey || null]);
    return new Map(r.rows.map(x => [x.key, { cnt: Number(x.cnt), last: x.last, by: x.last_by }]));
};

const DOC_LIMIT = 2000;

// แหล่งข้อมูลที่จำกัดฟอร์มตามเนื้อหาเอกสาร (formKind + docKinds เช่น ใบรับเงินมัดจำ มี VAT = ฟอร์มใบกำกับภาษีเท่านั้น)
// เอกสารในรายการที่ใช้กับฟอร์มนี้ได้ (ไม่ระบุฟอร์ม = ทุกใบ)
const fitDocsToForm = async (db, src, rows, formId) => {
    if (!src.formKind || !formId || !rows.length) return rows;
    const form = (await db.query(`SELECT form_code, form_name_th, form_name_en FROM im_print_form WHERE id = $1`, [formId])).rows[0];
    if (!form) return rows;
    const kind = src.formKind(form);
    const kinds = await src.docKinds(db, rows.map(r => r.key));
    return rows.filter(r => kinds.get(r.key) === kind);
};
// ฟอร์มที่ใช้กับเอกสารนี้ได้
const fitFormsToDoc = async (db, src, key, forms) => {
    if (!src.formKind) return forms;
    const kind = (await src.docKinds(db, [key])).get(key);
    return forms.filter(f => src.formKind(f) === kind);
};

// GET /print_form_source/:key/docs?doc_ids=1,2&doc_no_from=&doc_no_to=&date_from=&date_to=&include_draft=1
// → { docs, truncated, limit } — เอกสารที่พิมพ์ได้ (เฉพาะประเภทเอกสารที่ผู้ใช้มีสิทธิ์) + จำนวนครั้งที่พิมพ์แล้ว
// เกิน 2,000 ใบ: ส่ง 2,000 ใบแรก + truncated = true ให้หน้าจอแจ้งให้แคบเงื่อนไข (เดิมตัดเงียบ)
// include_draft = เอกสารร่าง/รออนุมัติของแหล่งข้อมูลที่พิมพ์ร่างได้ (allowDraft) — is_draft = true
const fetchDocs = async (req, res) => {
    try {
        const src = getSource(req.params.key);
        const userId = Number(req.headers.userid);
        if (!userId) throw httpErr(401, 'ต้องระบุ UserId');
        await ensureSchema(req.dbPool);
        const allowed = (await permittedDocTypes(req.dbPool, src, userId)).map(d => d.id);
        const wanted = String(req.query.doc_ids || '').split(',').map(Number).filter(Boolean);
        const docIds = wanted.length ? allowed.filter(id => wanted.includes(id)) : allowed;
        if (!docIds.length) return res.status(200).json({ docs: [], truncated: false, limit: DOC_LIMIT });
        const rows = await src.listDocs(req.dbPool, {
            docIds, docNoFrom: req.query.doc_no_from || null, docNoTo: req.query.doc_no_to || null,
            dateFrom: req.query.date_from || null, dateTo: req.query.date_to || null,
            includeDraft: src.allowDraft && req.query.include_draft === '1', limit: DOC_LIMIT + 1,
        });
        const fitRows = await fitDocsToForm(req.dbPool, src, rows, Number(req.query.form_id) || null);
        const truncated = fitRows.length > DOC_LIMIT;
        const list = fitRows.slice(0, DOC_LIMIT);
        const counts = await printCounts(req.dbPool, list.map(r => r.key), src.key);
        res.status(200).json({
            truncated, limit: DOC_LIMIT,
            docs: list.map(r => ({ ...r, is_draft: !!r.is_draft, print_count: counts.get(r.key)?.cnt || 0, last_printed_at: counts.get(r.key)?.last || null })),
        });
    } catch (error) { sendErr(res, error, 'Error fetching print docs:'); }
};

// สิทธิ์เมนูพิมพ์ของแหล่งข้อมูล (ปุ่มพิมพ์ด่วนจากหน้าเอกสารใช้สิทธิ์ของเมนูพิมพ์นั้น) — developer ผ่านเสมอ
const hasMenu = async (db, userId, targetPath) => {
    if (!targetPath) return false;
    const r = await db.query(`
        SELECT (SELECT user_type FROM sa_user WHERE id = $1) = 'developer'
            OR EXISTS (SELECT 1 FROM sa_group_user gu
                         JOIN sa_group_menu gm ON gm.group_id::text = gu.group_id::text
                         JOIN sa_menu m ON m.id = gm.menu_id
                        WHERE gu.user_id = $1 AND m.target_path = $2 AND m.is_active = TRUE
                          AND COALESCE((to_jsonb(gm)->>'can_view')::boolean, TRUE)) AS ok`, [userId, targetPath]);
    return r.rows[0].ok === true;
};

// ฟอร์มเริ่มต้นของเอกสาร: ประเภทเอกสาร > ฟอร์มที่แหล่งข้อมูลแนะนำตามเนื้อหาเอกสาร (preferCode เช่น ใบรับเงินมัดจำมี/ไม่มี VAT)
// > เริ่มต้นของแหล่งข้อมูลในโมดูลของเอกสาร > เริ่มต้นของโมดูลอื่น > ฟอร์มแรก
// onlyIds = เลือกได้เฉพาะฟอร์มเหล่านี้ (แหล่งที่จำกัดฟอร์มตามเอกสาร) — null = ทุกฟอร์ม
const defaultFormFor = async (db, srcKey, docId, module, preferCode = '', onlyIds = null) => {
    if (onlyIds && !onlyIds.length) return null;
    const r = await db.query(`
        SELECT f.id FROM im_print_form f
          LEFT JOIN im_print_form_doc_default dd ON dd.form_id = f.id AND dd.doc_id = $2
         WHERE f.data_source = $1 AND f.is_active AND ($5::int[] IS NULL OR f.id = ANY($5::int[]))
         ORDER BY (dd.doc_id IS NOT NULL) DESC, (f.form_code = $4) DESC, (f.is_default AND f.module = $3) DESC, f.is_default DESC, (f.module = $3) DESC, f.form_code
         LIMIT 1`, [srcKey, docId || 0, module, preferCode || '', onlyIds]);
    return r.rows[0]?.id || null;
};

// หนังสือยืนยันการหักกลบลบหนี้ (module NET = ar_ap_netting) — ปุ่มพิมพ์ที่หน้าหักกลบ เมนู AR หรือ AP ก็ได้,
// สิทธิ์ประเภทเอกสารรับชำระ/จ่ายชำระที่ตั้งไว้ในการตั้งค่าหักกลบ อย่างใดอย่างหนึ่ง
const forNettingDoc = async (db, userId, id) => {
    const src = SOURCES.NETTING_CONFIRM;
    const n = (await db.query(`SELECT id, doc_no, status FROM ar_ap_netting WHERE id = $1`, [id]).catch(() => ({ rows: [] }))).rows[0];
    if (!n) throw httpErr(404, 'ไม่พบเอกสาร');
    const key = `NET:${id}`;
    const base = { source: src.key, source_name_th: src.name_th, source_name_en: src.name_en, menu: src.menu, key, doc_no: n.doc_no, status: n.status };
    if (!(await hasMenu(db, userId, 'ArApNettingScreen')) && !(await hasMenu(db, userId, 'ApArNettingScreen'))) {
        return { ...base, allowed: false, reason: 'NO_MENU' };
    }
    const allowed = (await permittedDocTypes(db, src, userId)).map(d => d.id);
    const row = allowed.length ? (await src.listDocs(db, { docIds: allowed, keys: [key] }))[0] : null;
    if (!row && ['Draft', 'Submitted', 'Approved', 'Posted'].includes(n.status)) return { ...base, allowed: false, reason: 'NO_DOC_TYPE' };
    const forms = (await db.query(`SELECT ${FORM_COLS} FROM im_print_form f WHERE f.data_source = $1 AND f.is_active ORDER BY f.form_code`, [src.key])).rows;
    return {
        ...base, allowed: true, printable: !!row, is_draft: false,
        print_count: (await printCounts(db, [key], src.key)).get(key)?.cnt || 0,
        forms, default_form_id: await defaultFormFor(db, src.key, null, 'AR'),
    };
};

// GET /print_form_source/for_doc?module=IM&record_id=1 — กล่องพิมพ์ด่วนจากหน้าเอกสาร
// → { source, menu, allowed, reason?, key, doc_no, status, is_draft, printable, print_count, forms, default_form_id }
const fetchForDoc = async (req, res) => {
    try {
        const userId = Number(req.headers.userid);
        if (!userId) throw httpErr(401, 'ต้องระบุ UserId');
        await ensureSchema(req.dbPool);
        const module = String(req.query.module || 'IM').toUpperCase();
        const id = Number(req.query.record_id) || 0;
        if (module === 'NET') return res.status(200).json(await forNettingDoc(req.dbPool, userId, id));
        // PR = ใบขอซื้อ (pr_transaction, key "PR:id") ประเภทเอกสารอยู่ในโมดูลจัดซื้อ (51) ฟอร์มเป็นของโมดูล PO
        // QT = ใบเสนอราคา (quote_transaction, key "QT:id") ประเภทเอกสารอยู่ในโมดูลขาย (41) ฟอร์มเป็นของโมดูล SO
        // SO = ใบสั่งขาย (so_transaction, key "SO:id") โมดูลขาย (41)
        // MO = ใบสั่งผลิต (mo_header, key "MO:id") โมดูลผลิต (61) — 2026-12-28
        const table = { AR: 'ar_transaction', PO: 'po_transaction', PR: 'pr_transaction', QT: 'quote_transaction', SO: 'so_transaction', MO: 'mo_header' }[module] || 'im_transaction';
        const sysModule = { AR: '11', PO: '51', PR: '51', QT: '41', SO: '41', MO: '61' }[module] || '31';
        const srcModule = { PR: 'PO', QT: 'SO' }[module] || module;
        const doc = (await req.dbPool.query(`
            SELECT t.id, t.doc_id, t.doc_no, t.status, d.sys_doc_type FROM ${table} t JOIN sa_module_document d ON d.id = t.doc_id
             WHERE t.id = $1`, [id])).rows[0];
        if (!doc) throw httpErr(404, 'ไม่พบเอกสาร');
        // แหล่งข้อมูลแรกที่รองรับประเภทเอกสาร (IM '14' = ใบรับสินค้า; ใบสำคัญจ่ายพิมพ์จากเมนูของตัวเอง)
        // หนังสือหักกลบใช้ประเภทเอกสาร 80 เป็นสิทธิ์เท่านั้น ไม่ใช่แหล่งของใบเสร็จ/ใบจ่าย
        const src = Object.values(SOURCES).find(x => x.key !== 'PAYMENT_VOUCHER' && x.key !== 'NETTING_CONFIRM'
            && x.docTypes.some(t => t.module === srcModule && t.sys_module === sysModule && t.sys_doc_types.includes(doc.sys_doc_type)));
        if (!src) return res.status(200).json({ source: null, allowed: false, reason: 'NO_SOURCE' });
        const key = `${module}:${id}`;
        const base = { source: src.key, source_name_th: src.name_th, source_name_en: src.name_en, menu: src.menu, key, doc_no: doc.doc_no, status: doc.status };
        if (!(await hasMenu(req.dbPool, userId, src.menu))) return res.status(200).json({ ...base, allowed: false, reason: 'NO_MENU' });
        const allowed = (await permittedDocTypes(req.dbPool, src, userId)).map(d => d.id);
        if (!allowed.includes(doc.doc_id)) return res.status(200).json({ ...base, allowed: false, reason: 'NO_DOC_TYPE' });
        const row = (await src.listDocs(req.dbPool, { docIds: [doc.doc_id], keys: [key], includeDraft: !!src.allowDraft }))[0];
        const allForms = (await req.dbPool.query(`SELECT ${FORM_COLS} FROM im_print_form f WHERE f.data_source = $1 AND f.is_active ORDER BY f.form_code`, [src.key])).rows;
        const forms = await fitFormsToDoc(req.dbPool, src, key, allForms);
        const kind = src.formKind ? (await src.docKinds(req.dbPool, [key])).get(key) : null;
        res.status(200).json({
            ...base, allowed: true, printable: !!row, is_draft: !!row?.is_draft,
            print_count: (await printCounts(req.dbPool, [key], src.key)).get(key)?.cnt || 0,
            forms, default_form_id: await defaultFormFor(req.dbPool, src.key, doc.doc_id, srcModule,
                src.preferFormCode ? await src.preferFormCode(req.dbPool, id) : '', src.formKind ? forms.map(f => f.id) : null),
            // มีฟอร์มของแหล่งข้อมูล แต่ไม่มีฟอร์มที่ใช้กับเอกสารประเภทนี้ได้
            form_note: allForms.length && !forms.length && kind ? `ยังไม่มีแบบฟอร์มสำหรับ${src.kindLabel?.[kind] || 'เอกสารนี้'}` : null,
        });
    } catch (error) { sendErr(res, error, 'Error fetching print info for document:'); }
};

// POST /print_form_source/:key/data { keys: ['IM:1', ...], form_id, log: bool, copies: 'ต้นฉบับ, สำเนา' }
// ข้อมูลพิมพ์ตามลำดับ keys — log = true บันทึกประวัติการพิมพ์ (ปุ่มพิมพ์) / false = ดูตัวอย่าง (ไม่นับครั้ง)
// print_no = ครั้งที่ของการพิมพ์นี้ (ดูตัวอย่าง = ครั้งถัดไปที่จะเป็น), reprint_label ว่างเมื่อเป็นครั้งแรก
const fetchPrintData = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        const src = getSource(req.params.key);
        const userId = Number(req.headers.userid);
        if (!userId) throw httpErr(401, 'ต้องระบุ UserId');
        await ensureSchema(req.dbPool);
        const keys = [...new Set((Array.isArray(req.body.keys) ? req.body.keys : []).map(String))];
        if (!keys.length) throw httpErr(400, 'ไม่ได้เลือกเอกสาร');
        if (keys.length > 500) throw httpErr(400, 'พิมพ์ได้ครั้งละไม่เกิน 500 เอกสาร');

        const docs = await src.loadDocs(client, keys);
        // ตรวจสิทธิ์ประเภทเอกสาร + สถานะโพสต์แล้ว: ใช้ listDocs กรองเฉพาะเอกสารที่ขอ
        const allowed = (await permittedDocTypes(client, src, userId)).map(d => d.id);
        const okRows = new Map(allowed.length
            ? (await src.listDocs(client, { docIds: allowed, keys, includeDraft: !!src.allowDraft })).map(r => [r.key, r]) : []);
        const log = req.body.log === true;
        // ร่าง/รออนุมัติ: ดูตัวอย่างได้อย่างเดียว พิมพ์จริงได้หลังอนุมัติ/โพสต์ (D3 2026-12-30)
        const printable = keys.filter(k => docs.has(k) && okRows.has(k) && !(log && okRows.get(k).is_draft));
        if (!printable.length) {
            throw httpErr(400, log && keys.some(k => okRows.get(k)?.is_draft)
                ? 'เอกสารร่าง/รออนุมัติดูตัวอย่างได้อย่างเดียว พิมพ์จริงได้หลังอนุมัติหรือโพสต์'
                : 'ไม่มีเอกสารที่พิมพ์ได้ (ต้องโพสต์แล้วและมีสิทธิ์ประเภทเอกสาร)');
        }

        const reason = String(req.body.reason || '').trim();
        const formId = Number(req.body.form_id) || null;
        let formName = null;
        if (formId) formName = (await client.query(`SELECT form_name_th FROM im_print_form WHERE id = $1`, [formId])).rows[0]?.form_name_th || null;
        if (src.formKind && formId) {
            const fit = new Set((await fitDocsToForm(client, src, printable.map(key => ({ key })), formId)).map(r => r.key));
            const bad = printable.filter(k => !fit.has(k));
            if (bad.length) {
                const form = (await client.query(`SELECT form_code, form_name_th, form_name_en FROM im_print_form WHERE id = $1`, [formId])).rows[0];
                throw httpErr(400, `แบบฟอร์ม "${formName}" ใช้กับ${src.kindLabel?.[src.formKind(form)] || 'เอกสารอีกประเภท'}เท่านั้น — ${bad.map(k => docs.get(k).header.doc_no).join(', ')} ต้องพิมพ์ด้วยแบบฟอร์มอื่น`);
            }
        }

        await client.query('BEGIN');
        if (log) await client.query(`LOCK TABLE im_print_log IN SHARE ROW EXCLUSIVE MODE`);
        const counts = await printCounts(client, printable, src.key);
        // พิมพ์ซ้ำต้องใส่เหตุผล (เอกสารร่างไม่นับครั้ง จึงไม่ต้องใส่)
        const reprints = printable.filter(k => !okRows.get(k).is_draft && (counts.get(k)?.cnt || 0) > 0);
        if (log && reprints.length && !reason) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                code: 'REPRINT_REASON', message: 'เอกสารเคยพิมพ์แล้ว กรุณาระบุเหตุผลการพิมพ์ซ้ำ',
                doc_nos: reprints.map(k => docs.get(k).header.doc_no),
            });
        }
        const result = [];
        for (const key of printable) {
            const d = docs.get(key);
            const isDraft = !!okRows.get(key).is_draft;
            // ร่าง: ไม่บันทึกประวัติ ไม่นับครั้ง — พิมพ์ลายน้ำ "ร่าง" ทุกหน้า
            const printNo = isDraft ? 0 : (counts.get(key)?.cnt || 0) + 1;
            if (log && !isDraft) {
                const [module, id] = key.split(':');
                await client.query(`
                    INSERT INTO im_print_log (data_source, doc_module, record_id, doc_no, form_id, form_name, print_no, copies, printed_by, reason)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                    [src.key, module, Number(id), d.header.doc_no, formId, formName, printNo,
                     req.body.copies ? String(req.body.copies).slice(0, 200) : null, req.headers.username || null,
                     printNo > 1 ? reason.slice(0, 500) : null]);
            }
            result.push({
                key,
                header: {
                    ...d.header, print_no: printNo, is_draft: isDraft,
                    draft_label: isDraft ? watermarkFor(okRows.get(key).status) : '',
                    reprint_label: printNo > 1 ? `พิมพ์ซ้ำครั้งที่ ${printNo - 1}` : '',
                    reprint_label_en: printNo > 1 ? `Reprint #${printNo - 1}` : '',
                },
                lines: d.lines,
            });
        }
        await client.query('COMMIT');
        res.status(200).json({ company: await loadCompany(client), docs: result, skipped: keys.filter(k => !printable.includes(k)) });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        sendErr(res, error, 'Error fetching print data:');
    } finally {
        client.release();
    }
};

// ── ชุดพิมพ์จากหน้าธุรกรรม (user 2026-12-30, utils/printSet.js) ──────────────────────
// ลายน้ำของเอกสารที่พิมพ์จริงไม่ได้ (ดูตัวอย่างเท่านั้น)
const watermarkFor = (status) => (VOID_STATUSES.includes(status) ? 'ยกเลิก' : PENDING_STATUSES.includes(status) ? 'รออนุมัติ' : 'ร่าง');

// ประเมินรายการชุดพิมพ์: สิทธิ์ (D1), สถานะ พิมพ์จริง/ดูตัวอย่าง (D3), ฟอร์มที่ผูก (D2), ครั้งที่พิมพ์
// ตั้งค่าชุดพิมพ์ของประเภทเอกสารต้นทาง (ไม่มีแถว = ค่าระบบ)
const setSetting = async (db, head) => (await db.query(
    `SELECT auto_open, ticks FROM im_print_set_setting WHERE module = $1 AND doc_id = $2`, [head.module, head.doc_id || 0])).rows[0]
    || { auto_open: false, ticks: {} };
const isAdminUser = async (db, userId) => ['administrator', 'developer'].includes(String((await db.query(
    `SELECT user_type FROM sa_user WHERE id = $1`, [userId])).rows[0]?.user_type || '').toLowerCase());

const evaluateSet = async (db, userId, head) => {
    const { items, infos, links } = await buildItems(db, head);
    const setting = await setSetting(db, head);
    for (const it of items) {
        const t = setting.ticks?.[`${it.group}:${it.src.key}`];
        if (typeof t === 'boolean') it.checked = t;
    }
    const u = await userInfo(db, userId);
    const netDocs = await nettingDocIds(db);
    const formCache = new Map();
    const out = [];
    for (const it of items) {
        const src = it.src;
        const owner = it.owner;
        const menus = ORIGINS[owner.module].menus;
        let reason = null;
        if (!canPrintMenus(u, menus)) reason = 'NO_PRINT_RIGHT';
        else if (!u.developer && (owner.module === 'NET' ? !netDocs.some(d => u.docs.has(d)) : owner.doc_id && !u.docs.has(owner.doc_id))) reason = 'NO_DOC_TYPE';
        const docIds = it.listDocIds || netDocs;
        let row = (await src.listDocs(db, { docIds, keys: [it.key], includeDraft: false }).catch(() => []))[0];
        let mode = row && !row.is_draft ? 'print' : null;
        if (!mode) {
            row = (await src.listDocs(db, { docIds, keys: [it.key], includeDraft: true }).catch(() => []))[0] || row;
            if (row) mode = 'preview';
            else if ((await src.loadDocs(db, [it.key]).catch(() => new Map())).has(it.key)) mode = 'preview';
        }
        if (!mode) {
            if (it.probe) continue; // เอกสารพ่วงที่ไม่มีจริง (เช่น ไม่มีภาษีหัก ณ ที่จ่าย)
            mode = 'none';
        }
        const status = row?.status || owner.status;
        if (!formCache.has(src.key)) {
            formCache.set(src.key, (await db.query(`SELECT ${FORM_COLS} FROM im_print_form f WHERE f.data_source = $1 AND f.is_active ORDER BY f.form_code`, [src.key])).rows);
        }
        const forms = await fitFormsToDoc(db, src, it.key, formCache.get(src.key));
        const formId = forms.length ? await defaultFormFor(db, src.key, it.listDocIds?.[0] || null, it.docModule,
            src.preferFormCode ? await src.preferFormCode(db, it.recordId) : '', src.formKind ? forms.map(f => f.id) : null) : null;
        const form = forms.find(f => f.id === formId) || null;
        const cnt = (await printCounts(db, [it.key], src.key)).get(it.key);
        out.push({
            it, json: {
                key: it.key, source: src.key, group: it.group, checked: it.checked,
                title_th: it.title[0], title_en: it.title[1],
                doc_no: (src.key === 'GL_VOUCHER' ? it.glDocNo : null) || row?.doc_no || owner.doc_no, owner_doc_no: owner.doc_no,
                owner_module: owner.module, status,
                mode, allowed: !reason, reason,
                watermark: mode === 'preview' ? watermarkFor(status) : '',
                form: form ? { id: form.id, code: form.form_code, name_th: form.form_name_th, name_en: form.form_name_en || form.form_name_th } : null,
                form_note: form ? null : 'NO_FORM',
                print_count: cnt?.cnt || 0, last_printed_at: cnt?.last || null, last_printed_by: cnt?.by || null,
            },
        });
    }
    return { out, infos, links };
};

// GET /print_form_source/print_set?module=IM&record_id=1
// → { origin, items: [...], infos: [เช็ค], links: [เอกสารต่อเนื่อง] }
const fetchPrintSet = async (req, res) => {
    try {
        const userId = Number(req.headers.userid);
        if (!userId) throw httpErr(401, 'ต้องระบุ UserId');
        await ensureSchema(req.dbPool);
        const module = String(req.query.module || '').toUpperCase();
        if (!ORIGINS[module]) throw httpErr(400, `โมดูลไม่ถูกต้อง: ${module || '-'}`);
        const head = await loadHead(req.dbPool, module, Number(req.query.record_id) || 0);
        if (!head) throw httpErr(404, 'ไม่พบเอกสาร');
        const { out, infos, links } = await evaluateSet(req.dbPool, userId, head);
        res.status(200).json({
            origin: { module, record_id: head.id, doc_no: head.doc_no, status: head.status, doc_name_th: head.doc_name[0], doc_name_en: head.doc_name[1] },
            items: out.map(x => x.json), infos, links,
        });
    } catch (error) { sendErr(res, error, 'Error fetching print set:'); }
};

// POST /print_form_source/print_set/data { module, record_id, items: [{ source, key, copies }], log, reason }
// ทุกรายการใน transaction เดียว: ประเมินชุดใหม่ที่ server (สิทธิ์/สถานะ/ฟอร์มล่าสุด) → พิมพ์ซ้ำต้องมีเหตุผล (D7) →
// บันทึก log ทุกรายการ → ข้อมูลพิมพ์ ถ้ารายการใดโหลดไม่ได้ ยกเลิกทั้งชุด
const fetchPrintSetData = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        const userId = Number(req.headers.userid);
        if (!userId) throw httpErr(401, 'ต้องระบุ UserId');
        await ensureSchema(req.dbPool);
        const module = String(req.body.module || '').toUpperCase();
        if (!ORIGINS[module]) throw httpErr(400, `โมดูลไม่ถูกต้อง: ${module || '-'}`);
        const head = await loadHead(client, module, Number(req.body.record_id) || 0);
        if (!head) throw httpErr(404, 'ไม่พบเอกสาร');
        const want = Array.isArray(req.body.items) ? req.body.items : [];
        if (!want.length) throw httpErr(400, 'ไม่ได้เลือกรายการที่จะพิมพ์');
        const log = req.body.log === true;
        const reason = String(req.body.reason || '').trim();
        const { out } = await evaluateSet(client, userId, head);
        const picked = [];
        for (const w of want) {
            const x = out.find(o => o.json.source === String(w.source) && o.json.key === String(w.key));
            if (!x) throw httpErr(400, `รายการ ${w.source} ${w.key} ไม่อยู่ในชุดพิมพ์ของเอกสารนี้แล้ว — เปิดกล่องพิมพ์ใหม่`);
            const j = x.json;
            if (!j.allowed) throw httpErr(403, `ไม่มีสิทธิ์พิมพ์ "${j.title_th}" ${j.doc_no}`);
            if (!j.form) throw httpErr(400, `"${j.title_th}" ยังไม่ได้ผูกแบบฟอร์ม — แจ้งผู้ดูแลระบบ`);
            if (j.mode === 'none') throw httpErr(400, `"${j.title_th}" ${j.doc_no} สถานะ ${j.status} พิมพ์ไม่ได้`);
            if (log && j.mode !== 'print') throw httpErr(400, `"${j.title_th}" ${j.doc_no} เป็น${j.watermark} ดูตัวอย่างได้อย่างเดียว`);
            picked.push({ ...x, copies: w.copies ? String(w.copies).slice(0, 200) : null });
        }
        await client.query('BEGIN');
        if (log) await client.query(`LOCK TABLE im_print_log IN SHARE ROW EXCLUSIVE MODE`);
        const counts = new Map();
        for (const p of picked) counts.set(`${p.json.source}|${p.json.key}`, (await printCounts(client, [p.json.key], p.json.source)).get(p.json.key)?.cnt || 0);
        const reprints = picked.filter(p => p.json.mode === 'print' && counts.get(`${p.json.source}|${p.json.key}`) > 0);
        if (log && reprints.length && !reason) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                code: 'REPRINT_REASON', message: 'มีเอกสารที่เคยพิมพ์แล้ว กรุณาระบุเหตุผลการพิมพ์ซ้ำ',
                doc_nos: reprints.map(p => `${p.json.title_th} ${p.json.doc_no}`),
            });
        }
        const result = [];
        for (const p of picked) {
            const j = p.json;
            const d = (await p.it.src.loadDocs(client, [j.key])).get(j.key);
            if (!d) throw httpErr(400, `โหลดข้อมูล "${j.title_th}" ${j.doc_no} ไม่ได้ — ยกเลิกการพิมพ์ทั้งชุด`);
            const isDraft = j.mode !== 'print';
            const printNo = isDraft ? 0 : counts.get(`${j.source}|${j.key}`) + 1;
            if (log) {
                const [m, id] = j.key.split(':');
                await client.query(`
                    INSERT INTO im_print_log (data_source, doc_module, record_id, doc_no, form_id, form_name, print_no, copies, printed_by, reason)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                    [j.source, m, Number(id), d.header.doc_no || j.doc_no, j.form.id, j.form.name_th, printNo, p.copies,
                     req.headers.username || null, printNo > 1 ? reason.slice(0, 500) : null]);
            }
            result.push({
                source: j.source, key: j.key, form_id: j.form.id,
                doc: {
                    key: j.key,
                    header: {
                        ...d.header, print_no: printNo, is_draft: isDraft, draft_label: isDraft ? j.watermark : '',
                        reprint_label: printNo > 1 ? `พิมพ์ซ้ำครั้งที่ ${printNo - 1}` : '',
                        reprint_label_en: printNo > 1 ? `Reprint #${printNo - 1}` : '',
                    },
                    lines: d.lines,
                },
            });
        }
        await client.query('COMMIT');
        res.status(200).json({ company: await loadCompany(client), items: result });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        sendErr(res, error, 'Error fetching print set data:');
    } finally { client.release(); }
};

// GET /print_form_source/print_set/auto?module=IM&record_id=1 → { auto_open } — หน้าจอเรียกหลังโพสต์ (D6)
const fetchPrintSetAuto = async (req, res) => {
    try {
        await ensureSchema(req.dbPool);
        const module = String(req.query.module || '').toUpperCase();
        if (!ORIGINS[module]) throw httpErr(400, `โมดูลไม่ถูกต้อง: ${module || '-'}`);
        const head = await loadHead(req.dbPool, module, Number(req.query.record_id) || 0);
        if (!head) throw httpErr(404, 'ไม่พบเอกสาร');
        res.status(200).json({ auto_open: (await setSetting(req.dbPool, head)).auto_open === true });
    } catch (error) { sendErr(res, error, 'Error fetching print set auto:'); }
};

// GET /print_form_source/print_set/settings — หน้าตั้งค่าชุดพิมพ์: ทุกประเภทเอกสารของทุกต้นทาง + รายการที่อาจอยู่ในชุด + ค่าที่ตั้งไว้
const fetchPrintSetSettings = async (req, res) => {
    try {
        await ensureSchema(req.dbPool);
        const db = req.dbPool;
        const saved = new Map((await db.query(`SELECT module, doc_id, auto_open, ticks, updated_by, updated_at FROM im_print_set_setting`)).rows
            .map(r => [`${r.module}|${r.doc_id}`, r]));
        const docs = (await db.query(`
            SELECT id, sys_module, sys_doc_type, doc_code, doc_name_thai, doc_name_eng, is_active
              FROM sa_module_document WHERE is_doc_type ORDER BY sys_module, sys_doc_type, doc_code`)).rows;
        const forms = new Map((await db.query(`SELECT id, form_code, form_name_th, form_name_en FROM im_print_form`)).rows.map(r => [r.id, r]));
        const rows = [];
        const push = async (module, d) => {
            const items = candidates(module, d.sys_module, d.sys_doc_type);
            const s0 = saved.get(`${module}|${d.id}`);
            for (const it of items) {
                if (it.group !== 'self') continue;
                const src = SOURCES[it.source];
                const fid = await defaultFormFor(db, it.source, d.id, srcModuleOf(src, d.sys_module, d.sys_doc_type));
                const fm = forms.get(fid);
                if (fm) Object.assign(it, { form_code: fm.form_code, form_name_th: fm.form_name_th, form_name_en: fm.form_name_en });
            }
            rows.push({
                module, module_name_th: ORIGINS[module].name[0], module_name_en: ORIGINS[module].name[1],
                doc_id: d.id, sys_doc_type: d.sys_doc_type, doc_code: d.doc_code, doc_name_th: d.doc_name_thai, doc_name_en: d.doc_name_eng || d.doc_name_thai,
                is_active: d.is_active !== false, items,
                auto_open: s0?.auto_open === true, ticks: s0?.ticks || {}, updated_by: s0?.updated_by || null, updated_at: s0?.updated_at || null,
            });
        };
        for (const [module, [sm, types, except = []]] of Object.entries(ORIGIN_DOC_TYPES)) {
            for (const d of docs) {
                if (d.sys_module !== sm || (types && !types.includes(d.sys_doc_type)) || except.includes(d.sys_doc_type)) continue;
                await push(module, d);
            }
        }
        // หักกลบลบหนี้ไม่มีประเภทเอกสาร = แถวเดียว doc_id 0
        await push('NET', { id: 0, sys_module: '', sys_doc_type: '', doc_code: 'NET', doc_name_thai: 'หักกลบลบหนี้', doc_name_eng: 'AR/AP netting', is_active: true });
        res.status(200).json({ rows, can_edit: await isAdminUser(db, Number(req.headers.userid)) });
    } catch (error) { sendErr(res, error, 'Error fetching print set settings:'); }
};

// PUT /print_form_source/print_set/settings { module, doc_id, auto_open, ticks: { "<group>:<source>": bool } | null }
// ผู้ดูแลระบบตั้งค่าชุดพิมพ์ของประเภทเอกสาร — ticks null/ว่าง + auto_open false = กลับไปใช้ค่าระบบ (ลบแถว)
const savePrintSetSetting = async (req, res) => {
    try {
        const userId = Number(req.headers.userid);
        if (!userId) throw httpErr(401, 'ต้องระบุ UserId');
        await ensureSchema(req.dbPool);
        if (!(await isAdminUser(req.dbPool, userId))) throw httpErr(403, 'เฉพาะผู้ดูแลระบบตั้งค่าชุดพิมพ์ได้');
        const module = String(req.body.module || '').toUpperCase();
        if (!ORIGINS[module]) throw httpErr(400, `โมดูลไม่ถูกต้อง: ${module || '-'}`);
        const docId = Number(req.body.doc_id) || 0;
        if (module === 'NET' ? docId !== 0 : !(await req.dbPool.query(`SELECT 1 FROM sa_module_document WHERE id = $1 AND is_doc_type`, [docId])).rowCount) {
            throw httpErr(400, 'ไม่พบประเภทเอกสาร');
        }
        const auto = req.body.auto_open === true;
        const ticks = {};
        if (req.body.ticks && typeof req.body.ticks === 'object') {
            for (const [k, v] of Object.entries(req.body.ticks)) {
                if (/^(self|linked|origin):[A-Z_]{2,40}$/.test(k) && typeof v === 'boolean') ticks[k] = v;
            }
        }
        if (!auto && !Object.keys(ticks).length) {
            await req.dbPool.query(`DELETE FROM im_print_set_setting WHERE module = $1 AND doc_id = $2`, [module, docId]);
        } else {
            await req.dbPool.query(`
                INSERT INTO im_print_set_setting (module, doc_id, auto_open, ticks, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, NOW())
                ON CONFLICT (module, doc_id) DO UPDATE SET auto_open = EXCLUDED.auto_open, ticks = EXCLUDED.ticks,
                       updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
                [module, docId, auto, JSON.stringify(ticks), req.headers.username || null]);
        }
        res.status(200).json({ auto_open: auto, ticks });
    } catch (error) { sendErr(res, error, 'Error saving print set setting:'); }
};

// GET /print_form_log?module=IM&record_id=1 — ประวัติการพิมพ์ของเอกสาร
const fetchPrintLog = async (req, res) => {
    try {
        await ensureSchema(req.dbPool);
        const r = await req.dbPool.query(`
            SELECT id, data_source, doc_module, record_id, doc_no, form_name, print_no, copies, printed_by, printed_at, reason
              FROM im_print_log WHERE doc_module = $1 AND record_id = $2 ORDER BY print_no DESC, id DESC`,
            [String(req.query.module || ''), Number(req.query.record_id) || 0]);
        res.status(200).json(r.rows);
    } catch (error) { sendErr(res, error, 'Error fetching print log:'); }
};

// ── แบบฟอร์ม ────────────────────────────────────────────────────────────────
const FORM_COLS = `f.id, f.form_code, f.form_name_th, f.form_name_en, f.module, f.data_source, f.print_mode, f.paper_size,
    f.paper_width_mm::float AS paper_width_mm, f.paper_height_mm::float AS paper_height_mm,
    f.offset_x_mm::float AS offset_x_mm, f.offset_y_mm::float AS offset_y_mm,
    f.is_default, f.is_active, f.remark, f.updated_by, f.updated_at`;

// GET /print_form?module=&data_source=&active=1 — รายการฟอร์ม (ไม่รวม layout/รูป)
// module = หน้าจอสร้างฟอร์มของโมดูล / ไม่ระบุ = ทุกโมดูล (หน้าจอพิมพ์ใช้ได้ทุกฟอร์มของแหล่งข้อมูล)
const fetchForms = async (req, res) => {
    try {
        await ensureSchema(req.dbPool);
        const p = [];
        let where = 'WHERE 1=1';
        if (req.query.module) { p.push(getModule(req.query.module)); where += ` AND f.module = $${p.length}`; }
        if (req.query.data_source) { p.push(req.query.data_source); where += ` AND f.data_source = $${p.length}`; }
        if (req.query.active === '1') where += ' AND f.is_active';
        const r = await req.dbPool.query(`
            SELECT ${FORM_COLS}, (SELECT COUNT(*)::int FROM im_print_form_copy c WHERE c.form_id = f.id) AS copy_count,
                   lg.print_count, lg.last_printed_at,
                   COALESCE((SELECT array_agg(dd.doc_id ORDER BY dd.doc_id) FROM im_print_form_doc_default dd WHERE dd.form_id = f.id), '{}') AS default_doc_ids
              FROM im_print_form f
              LEFT JOIN LATERAL (SELECT COUNT(*)::int AS print_count, MAX(printed_at) AS last_printed_at
                                   FROM im_print_log l WHERE l.form_id = f.id) lg ON TRUE
              ${where} ORDER BY f.data_source, f.is_default DESC, f.form_code`, p);
        res.status(200).json(r.rows);
    } catch (error) { sendErr(res, error, 'Error fetching print forms:'); }
};

const loadForm = async (db, id) => {
    const f = (await db.query(`SELECT ${FORM_COLS}, f.layout_json FROM im_print_form f WHERE f.id = $1`, [id])).rows[0];
    if (!f) return null;
    f.default_doc_ids = (await db.query(`SELECT doc_id FROM im_print_form_doc_default WHERE form_id = $1 ORDER BY doc_id`, [id])).rows.map(r => r.doc_id);
    f.copies = (await db.query(`
        SELECT id, copy_no, copy_name_th, copy_name_en, bg_image,
               bg_offset_x_mm::float AS bg_offset_x_mm, bg_offset_y_mm::float AS bg_offset_y_mm,
               bg_scale::float AS bg_scale, bg_rotate_deg::float AS bg_rotate_deg
          FROM im_print_form_copy WHERE form_id = $1 ORDER BY copy_no`, [id])).rows;
    return f;
};

// GET /print_form/:id — ฟอร์มเต็ม (layout + ชุดสำเนาพร้อมรูป)
const fetchFormById = async (req, res) => {
    try {
        await ensureSchema(req.dbPool);
        const f = await loadForm(req.dbPool, Number(req.params.id));
        if (!f) return res.status(404).json({ message: 'ไม่พบแบบฟอร์ม' });
        res.status(200).json(f);
    } catch (error) { sendErr(res, error, 'Error fetching print form:'); }
};

const validateForm = (b, module) => {
    const code = String(b.form_code || '').trim();
    const name = String(b.form_name_th || '').trim();
    if (!code) throw httpErr(400, 'กรุณาระบุรหัสแบบฟอร์ม');
    if (!name) throw httpErr(400, 'กรุณาระบุชื่อแบบฟอร์ม');
    checkSourceModule(getSource(b.data_source), module);
    const mode = MODES.includes(b.print_mode) ? b.print_mode : 'LASER';
    const w = numOr(b.paper_width_mm, 0), h = numOr(b.paper_height_mm, 0);
    if (w < 20 || h < 20 || w > 1000 || h > 1000) throw httpErr(400, 'ขนาดกระดาษไม่ถูกต้อง (20-1000 มม.)');
    const copies = Array.isArray(b.copies) ? b.copies : [];
    if (!copies.length) throw httpErr(400, 'ต้องมีชุดสำเนาอย่างน้อย 1 ชุด');
    if (copies.length > 10) throw httpErr(400, 'ชุดสำเนาได้ไม่เกิน 10 ชุด');
    copies.forEach((c, i) => { if (!String(c.copy_name_th || '').trim()) throw httpErr(400, `กรุณาระบุชื่อสำเนาที่ ${i + 1}`); });
    const layout = b.layout_json && typeof b.layout_json === 'object' ? b.layout_json : { elements: [] };
    if (!Array.isArray(layout.elements)) layout.elements = [];
    return { code, name, mode, w, h, copies, layout };
};

const saveCopies = async (client, formId, copies) => {
    await client.query(`DELETE FROM im_print_form_copy WHERE form_id = $1`, [formId]);
    let i = 0;
    for (const c of copies) {
        await client.query(`
            INSERT INTO im_print_form_copy (form_id, copy_no, copy_name_th, copy_name_en, bg_image,
                   bg_offset_x_mm, bg_offset_y_mm, bg_scale, bg_rotate_deg)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [formId, ++i, String(c.copy_name_th).trim(), String(c.copy_name_en || '').trim() || null, c.bg_image || null,
             numOr(c.bg_offset_x_mm, 0), numOr(c.bg_offset_y_mm, 0), numOr(c.bg_scale, 1) || 1, numOr(c.bg_rotate_deg, 0)]);
    }
};

// ฟอร์มเริ่มต้นต่อประเภทเอกสาร — ประเภทเอกสารต้องอยู่ในแหล่งข้อมูลของฟอร์ม และเป็นของโมดูลเจ้าของฟอร์ม;
// ย้ายจากฟอร์มอื่นมาได้ (1 ฟอร์มต่อประเภท)
const saveDocDefaults = async (client, formId, source, docIds, module) => {
    if (!Array.isArray(docIds)) return;
    const src = getSource(source);
    const ids = [...new Set(docIds.map(Number).filter(Boolean))];
    if (ids.length) {
        const ok = new Set();
        for (const t of src.docTypes.filter(x => x.module === module)) {
            (await client.query(`SELECT id FROM sa_module_document WHERE id = ANY($1::int[]) AND sys_module = $2 AND sys_doc_type = ANY($3::text[])`,
                [ids, t.sys_module, t.sys_doc_types])).rows.forEach(r => ok.add(r.id));
        }
        const bad = ids.filter(id => !ok.has(id));
        if (bad.length) throw httpErr(400, 'ประเภทเอกสารไม่อยู่ในแหล่งข้อมูลของแบบฟอร์ม');
    }
    await client.query(`DELETE FROM im_print_form_doc_default WHERE form_id = $1 OR doc_id = ANY($2::int[])`, [formId, ids]);
    for (const id of ids) await client.query(`INSERT INTO im_print_form_doc_default (doc_id, form_id) VALUES ($1, $2)`, [id, formId]);
};

// ฟอร์มเริ่มต้นของแหล่งข้อมูล (ใช้เมื่อประเภทเอกสารไม่ได้กำหนดฟอร์ม) มีได้ 1 ฟอร์มต่อแหล่งข้อมูลต่อโมดูล
const clearOtherDefaults = async (client, formId, source, module) => {
    await client.query(`UPDATE im_print_form SET is_default = FALSE WHERE data_source = $1 AND module = $3 AND id <> $2 AND is_default`,
        [source, formId, module]);
};

// POST /print_form { module, ... } — module = โมดูลของหน้าจอสร้างฟอร์ม (เปลี่ยนภายหลังไม่ได้)
const createForm = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureSchema(req.dbPool);
        const module = getModule(req.body.module);
        const v = validateForm(req.body, module);
        const b = req.body;
        const user = req.headers.username || null;
        await client.query('BEGIN');
        const r = await client.query(`
            INSERT INTO im_print_form (form_code, form_name_th, form_name_en, data_source, print_mode, paper_size,
                   paper_width_mm, paper_height_mm, offset_x_mm, offset_y_mm, layout_json, is_default, is_active, remark,
                   created_by, updated_by, module)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16) RETURNING id`,
            [v.code, v.name, String(b.form_name_en || '').trim() || null, b.data_source, v.mode, b.paper_size || 'CUSTOM',
             v.w, v.h, numOr(b.offset_x_mm, 0), numOr(b.offset_y_mm, 0), JSON.stringify(v.layout),
             !!b.is_default, b.is_active !== false, b.remark || null, user, module]);
        const id = r.rows[0].id;
        await saveCopies(client, id, v.copies);
        if (b.is_default) await clearOtherDefaults(client, id, b.data_source, module);
        await saveDocDefaults(client, id, b.data_source, b.default_doc_ids, module);
        await client.query('COMMIT');
        res.status(201).json(await loadForm(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        sendErr(res, error, 'Error creating print form:');
    } finally { client.release(); }
};

// PUT /print_form/:id — แทนที่ทั้งฟอร์ม (รวมชุดสำเนา)
const updateForm = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureSchema(req.dbPool);
        const id = Number(req.params.id);
        // โมดูลคงตามที่สร้าง — แหล่งข้อมูลใหม่ต้องใช้ในโมดูลเดิมได้
        const cur = (await client.query(`SELECT module FROM im_print_form WHERE id = $1`, [id])).rows[0];
        if (!cur) throw httpErr(404, 'ไม่พบแบบฟอร์ม');
        const module = cur.module;
        const v = validateForm(req.body, module);
        const b = req.body;
        await client.query('BEGIN');
        const r = await client.query(`
            UPDATE im_print_form SET form_code=$2, form_name_th=$3, form_name_en=$4, data_source=$5, print_mode=$6, paper_size=$7,
                   paper_width_mm=$8, paper_height_mm=$9, offset_x_mm=$10, offset_y_mm=$11, layout_json=$12,
                   is_default=$13, is_active=$14, remark=$15, updated_by=$16, updated_at=NOW()
             WHERE id = $1`,
            [id, v.code, v.name, String(b.form_name_en || '').trim() || null, b.data_source, v.mode, b.paper_size || 'CUSTOM',
             v.w, v.h, numOr(b.offset_x_mm, 0), numOr(b.offset_y_mm, 0), JSON.stringify(v.layout),
             !!b.is_default, b.is_active !== false, b.remark || null, req.headers.username || null]);
        if (!r.rowCount) throw httpErr(404, 'ไม่พบแบบฟอร์ม');
        await saveCopies(client, id, v.copies);
        if (b.is_default) await clearOtherDefaults(client, id, b.data_source, module);
        // เปลี่ยนแหล่งข้อมูล: ประเภทเอกสารเดิมไม่ตรงแหล่งใหม่ → ไม่ส่ง default_doc_ids มาก็ล้างทิ้ง
        await saveDocDefaults(client, id, b.data_source, Array.isArray(b.default_doc_ids) ? b.default_doc_ids : [], module);
        await client.query('COMMIT');
        res.status(200).json(await loadForm(req.dbPool, id));
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        sendErr(res, error, 'Error updating print form:');
    } finally { client.release(); }
};

// POST /print_form/:id/duplicate { form_code, form_name_th } — คัดลอกทั้งฟอร์มรวมชุดสำเนา/รูป (ไม่เป็นฟอร์มเริ่มต้น)
const duplicateForm = async (req, res) => {
    const client = await req.dbPool.connect();
    try {
        await ensureSchema(req.dbPool);
        const id = Number(req.params.id);
        const code = String(req.body.form_code || '').trim();
        if (!code) throw httpErr(400, 'กรุณาระบุรหัสแบบฟอร์ม');
        await client.query('BEGIN');
        const r = await client.query(`
            INSERT INTO im_print_form (form_code, form_name_th, form_name_en, data_source, print_mode, paper_size,
                   paper_width_mm, paper_height_mm, offset_x_mm, offset_y_mm, layout_json, is_default, is_active, remark,
                   created_by, updated_by, module)
            SELECT $2, COALESCE(NULLIF($3, ''), form_name_th), form_name_en, data_source, print_mode, paper_size,
                   paper_width_mm, paper_height_mm, offset_x_mm, offset_y_mm, layout_json, FALSE, is_active, remark, $4, $4, module
              FROM im_print_form WHERE id = $1 RETURNING id`,
            [id, code, String(req.body.form_name_th || '').trim(), req.headers.username || null]);
        if (!r.rowCount) throw httpErr(404, 'ไม่พบแบบฟอร์ม');
        const newId = r.rows[0].id;
        await client.query(`
            INSERT INTO im_print_form_copy (form_id, copy_no, copy_name_th, copy_name_en, bg_image,
                   bg_offset_x_mm, bg_offset_y_mm, bg_scale, bg_rotate_deg)
            SELECT $2, copy_no, copy_name_th, copy_name_en, bg_image, bg_offset_x_mm, bg_offset_y_mm, bg_scale, bg_rotate_deg
              FROM im_print_form_copy WHERE form_id = $1`, [id, newId]);
        await client.query('COMMIT');
        res.status(201).json(await loadForm(req.dbPool, newId));
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        sendErr(res, error, 'Error duplicating print form:');
    } finally { client.release(); }
};

// DELETE /print_form/:id — ประวัติการพิมพ์เก็บไว้ (form_id = NULL, ชื่อฟอร์มยังอยู่ใน form_name)
const deleteForm = async (req, res) => {
    try {
        await ensureSchema(req.dbPool);
        const r = await req.dbPool.query(`DELETE FROM im_print_form WHERE id = $1`, [Number(req.params.id)]);
        if (!r.rowCount) return res.status(404).json({ message: 'ไม่พบแบบฟอร์ม' });
        res.status(200).json({ message: 'ลบแบบฟอร์มแล้ว' });
    } catch (error) { sendErr(res, error, 'Error deleting print form:'); }
};

module.exports = {
    fetchSources, fetchDocTypes, fetchDocs, fetchForDoc, fetchPrintData, fetchPrintLog, fetchPrintSet, fetchPrintSetData, fetchPrintSetAuto, fetchPrintSetSettings, savePrintSetSetting,
    fetchForms, fetchFormById, createForm, updateForm, duplicateForm, deleteForm,
};
