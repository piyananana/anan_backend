// utils/printSet.js — ชุดพิมพ์ของธุรกรรม (user 2026-12-30, project_print_set D1-D11)
// กด "พิมพ์" ที่หน้าธุรกรรม = ฟอร์มของเอกสารเอง + ฟอร์มของเอกสารที่ระบบสร้าง/เชื่อมต่อจากเอกสารนั้น
//   - 1 เอกสาร = 1 ฟอร์ม (ผูกตามประเภทเอกสาร — defaultFormFor) ผู้ใช้เลือกได้แค่ว่าจะพิมพ์รายการไหน (D2)
//   - สิทธิ์ตรวจรายรายการ: can_print ของเมนูหน้าจอของเอกสารเจ้าของรายการ + สิทธิ์ประเภทเอกสาร (D1)
//   - ร่าง/รออนุมัติ/ยกเลิก = ดูตัวอย่างพร้อมลายน้ำเท่านั้น ไม่นับครั้ง (D3)
//   - เอกสารที่ทำต่อภายหลัง (ใบขอซื้อ → ใบสั่งซื้อ ฯลฯ) = ลิงก์ ไม่พิมพ์ (D9)
//   - เปิดจากเอกสารปลายทางได้รายการต้นทางเป็นรายการไม่ติ๊ก (D10)
//   - เช็ค = แสดงข้อมูล พิมพ์ที่หน้าพิมพ์เช็คเดิม (D11)
'use strict';

const { SOURCES } = require('./printDataSources');

// เอกสารต้นทางที่เปิดชุดพิมพ์ได้: ตาราง + โมดูลระบบ + หน้าจอเมนูของเอกสาร
const ORIGINS = {
    IM: { table: 'im_transaction', sys: '31', menus: ['ImTransactionScreen', 'MoIssueScreen', 'MoReceiptScreen'], name: ['สินค้าคงคลัง', 'Inventory'] },
    AR: { table: 'ar_transaction', sys: '11', menus: ['ArTransactionScreen'], name: ['ลูกหนี้', 'AR'] },
    AP: { table: 'ap_transaction', sys: '21', menus: ['ApTransactionScreen'], name: ['เจ้าหนี้', 'AP'] },
    CM: { table: 'cm_transaction', sys: '81', menus: ['CmTransactionScreen'], name: ['เงินสด/ธนาคาร', 'Cash'] },
    GL: { table: 'gl_entry_header', sys: '01', menus: ['GlEntryScreen'], name: ['บัญชีแยกประเภท', 'GL'] },
    PO: { table: 'po_transaction', sys: '51', menus: ['PoTransactionScreen'], name: ['ใบสั่งซื้อ', 'PO'] },
    PR: { table: 'pr_transaction', sys: '51', menus: ['PrTransactionScreen'], name: ['ใบขอซื้อ', 'PR'] },
    QT: { table: 'quote_transaction', sys: '41', menus: ['QuoteTransactionScreen'], name: ['ใบเสนอราคา', 'Quotation'] },
    SO: { table: 'so_transaction', sys: '41', menus: ['SoTransactionScreen'], name: ['ใบสั่งขาย', 'SO'] },
    MO: { table: 'mo_header', sys: '61', menus: ['MoHeaderScreen'], name: ['ใบสั่งผลิต', 'MO'] },
    NET: { table: 'ar_ap_netting', sys: null, menus: ['ArApNettingScreen', 'ApArNettingScreen'], name: ['หักกลบลบหนี้', 'Netting'] },
    // เอกสารต้นทุน IM: ไม่มีฟอร์มของตัวเอง พิมพ์ใบสำคัญ GL ที่เกิดจากการโพสต์ (D5)
    CADJ: { table: 'im_cost_adj', sys: '31', menus: ['ImCostAdjScreen'], name: ['ปรับมูลค่าสินค้า', 'Cost adjustment'], im: 'head' },
    LDC: { table: 'im_landed_cost', sys: '31', menus: ['ImLandedCostScreen'], name: ['ค่าใช้จ่ายนำเข้า', 'Landed cost'], im: 'head' },
    NRV: { table: 'im_nrv', sys: '31', menus: ['ImNrvScreen'], name: ['ทบทวนมูลค่าสุทธิที่จะได้รับ', 'NRV review'] },
    STC: { table: 'im_std_cost', sys: '31', menus: ['ImStdCostScreen'], name: ['ปรับต้นทุนมาตรฐาน', 'Standard cost revision'], im: 'im_std_cost_wh' },
    RCO: { table: 'im_recost', sys: '31', menus: ['ImRecostScreen'], name: ['คำนวณต้นทุนใหม่', 'Recost'], im: 'im_recost_wh' },
};
// โมดูลของแหล่งข้อมูลสำหรับหาแหล่งของเอกสาร (PR/QT ใช้ประเภทเอกสารของโมดูลจัดซื้อ/ขาย แต่ฟอร์มเป็นของ PO/SO)
const SRC_MODULE = { PR: 'PO', QT: 'SO' };
// แหล่งที่ไม่ใช่ฟอร์มหลักของเอกสาร (เป็นเอกสารพ่วง — ใส่เป็นรายการเชื่อมต่อเอง)
const NOT_SELF = new Set(['PAYMENT_VOUCHER', 'NETTING_CONFIRM', 'WHT_CERT', 'REMITTANCE_ADVICE', 'GL_VOUCHER']);
const VOID_STATUSES = ['Void', 'Voided', 'Cancelled', 'Canceled', 'Deleted', 'Rejected'];
const PENDING_STATUSES = ['Submitted', 'Pending', 'PendingApproval', 'Awaiting', 'WaitingApproval'];

const tableExists = async (db, t) => !!(await db.query('SELECT to_regclass($1) AS t', [`public.${t}`])).rows[0].t;
const num = (v) => (v == null ? null : Number(v) || null);

// หัวเอกสาร (ทุกคอลัมน์ผ่าน to_jsonb เพื่อไม่ต้องรู้ชื่อคอลัมน์ของทุกตาราง) + ประเภทเอกสารระบบ
const loadHead = async (db, module, id) => {
    const o = ORIGINS[module];
    if (!o || !id) return null;
    const r = (await db.query(`
        SELECT to_jsonb(t) AS j, d.sys_doc_type, d.sys_module, d.doc_name_thai, d.doc_name_eng
          FROM ${o.table} t LEFT JOIN sa_module_document d ON d.id = (to_jsonb(t)->>'doc_id')::int
         WHERE t.id = $1`, [id])).rows[0];
    if (!r) return null;
    const j = r.j;
    return {
        module, id, j, doc_id: num(j.doc_id), doc_no: j.doc_no || `#${id}`, status: j.status || '',
        sys_doc_type: r.sys_doc_type || '', sys_module: r.sys_module || o.sys || '',
        doc_name: [r.doc_name_thai || o.name[0], r.doc_name_eng || r.doc_name_thai || o.name[1]],
    };
};

// แหล่งข้อมูลฟอร์มหลักของเอกสาร (ไม่มี = ใช้ใบสำคัญ GL ของเอกสารนั้น)
const selfSource = (head) => {
    const m = SRC_MODULE[head.module] || head.module;
    if (head.module === 'NET') return SOURCES.NETTING_CONFIRM;
    if (head.module === 'GL') return SOURCES.GL_VOUCHER;
    // AP/CM: ใบสำคัญจ่าย (จ่ายมัดจำ/จ่ายชำระ/รายจ่าย/เงินสดย่อย) — แหล่งเดียวกับใบสำคัญจ่ายซื้อเงินสด IM '14' (D5)
    if (['AP', 'CM'].includes(head.module) && SOURCES.PAYMENT_VOUCHER.docTypes.some(t => t.module === m
        && t.sys_module === head.sys_module && t.sys_doc_types.includes(head.sys_doc_type))) return SOURCES.PAYMENT_VOUCHER;
    return Object.values(SOURCES).find(s => !NOT_SELF.has(s.key)
        && s.docTypes.some(t => t.module === m && t.sys_module === head.sys_module && t.sys_doc_types.includes(head.sys_doc_type))) || null;
};

// โมดูลของประเภทเอกสารในแหล่งข้อมูล (ใช้หาฟอร์มเริ่มต้นตามโมดูล)
const srcModuleOf = (src, sysModule, sysDocType) =>
    src.docTypes.find(t => t.sys_module === sysModule && t.sys_doc_types.includes(sysDocType))?.module || src.docTypes[0]?.module || 'IM';

// ── สร้างรายการชุดพิมพ์ ────────────────────────────────────────────────────────
// item = { key, src, group, title:[th,en], owner: head ของเอกสารเจ้าของ, listDocIds, docModule, recordId, checked }
const buildItems = async (db, head) => {
    const items = [];
    const infos = [];
    const links = [];
    const seen = new Set();
    const add = (it) => {
        const k = `${it.src.key}|${it.key}`;
        if (seen.has(k)) return;
        seen.add(k);
        items.push(it);
    };
    const docItem = (h, src, group, checked) => src && add({
        key: `${h.module}:${h.id}`, src, group, owner: h, listDocIds: [h.doc_id], checked,
        docModule: srcModuleOf(src, h.sys_module, h.sys_doc_type), recordId: h.id,
        title: [src.name_th, src.name_en],
    });
    // ใบสำคัญ GL ของเอกสาร h (เจ้าของ = h)
    const glItem = async (h, group, checked, glId = num(h.j.gl_entry_id)) => {
        if (!glId) return;
        const g = await loadHead(db, 'GL', glId);
        if (!g) return;
        add({
            key: `GL:${glId}`, src: SOURCES.GL_VOUCHER, group, owner: h, listDocIds: [g.doc_id], checked,
            docModule: 'GL', recordId: glId, glDocNo: g.doc_no,
            title: [`ใบสำคัญ GL ของ ${h.doc_no}`, `GL voucher of ${h.doc_no}`],
        });
    };
    // หนังสือรับรองหัก ณ ที่จ่ายของเอกสารจ่าย AP/CM (มีภาษีหักเท่านั้น — listDocs กรองเอง)
    const whtItem = async (h, group, checked) => {
        const src = 'AP' === h.module ? 'AP' : 'CM';
        let certIds = [];
        if (await tableExists(db, 'ap_wht_certificate')) {
            certIds = (await db.query(`SELECT id FROM ap_wht_certificate WHERE source = $1 AND header_id = $2 AND cancelled_at IS NULL ORDER BY id`,
                [src, h.id])).rows.map(r => r.id);
        }
        const keys = certIds.length ? certIds.map(id => `WHT:${id}`) : [`W${src}:${h.id}`];
        for (const key of keys) {
            add({
                key, src: SOURCES.WHT_CERT, group, owner: h, listDocIds: [h.doc_id], checked,
                docModule: src, recordId: h.id, title: [SOURCES.WHT_CERT.name_th, SOURCES.WHT_CERT.name_en], probe: true,
            });
        }
    };
    // รายการจ่ายเงิน (cm_payment) ของเอกสาร: โอน = หนังสือแจ้งการโอน, เช็ค = ข้อมูลเช็ค
    const payments = async (h, col, group) => {
        if (!(await tableExists(db, 'cm_payment'))) return;
        const rows = (await db.query(`
            SELECT id, payment_method_type, check_no, ${'check_date'}::text AS check_date, amount_lc::float AS amount, status
              FROM cm_payment WHERE ${col} = $1 AND COALESCE(status, '') NOT IN ('Void', 'Voided', 'Cancelled') ORDER BY id`, [h.id])).rows;
        for (const p of rows) {
            if (p.payment_method_type === 'CHECK' || p.check_no) {
                infos.push({ kind: 'CHECK', payment_id: p.id, check_no: p.check_no || '', check_date: p.check_date || '', amount: p.amount, menu: 'CmCheckPrintScreen' });
            } else if (p.payment_method_type === 'TRANSFER') {
                add({
                    key: `CMP:${p.id}`, src: SOURCES.REMITTANCE_ADVICE, group, owner: h, listDocIds: [h.doc_id], checked: true,
                    docModule: h.module, recordId: p.id, title: [SOURCES.REMITTANCE_ADVICE.name_th, SOURCES.REMITTANCE_ADVICE.name_en], probe: true,
                });
            }
        }
    };
    const nettingOf = async (h, col, group, checked) => {
        if (!(await tableExists(db, 'ar_ap_netting'))) return;
        const ids = (await db.query(`SELECT id FROM ar_ap_netting WHERE ${col} = $1 ORDER BY id`, [h.id])).rows.map(r => r.id);
        for (const id of ids) {
            const n = await loadHead(db, 'NET', id);
            if (n) add({
                key: `NET:${id}`, src: SOURCES.NETTING_CONFIRM, group, owner: n, listDocIds: null, checked,
                docModule: 'AR', recordId: id, title: [SOURCES.NETTING_CONFIRM.name_th, SOURCES.NETTING_CONFIRM.name_en],
            });
        }
    };
    const linkRows = async (sql, params, module) => {
        for (const r of (await db.query(sql, params).catch(() => ({ rows: [] }))).rows) {
            links.push({ module, record_id: r.id, doc_no: r.doc_no, status: r.status, menus: ORIGINS[module].menus });
        }
    };

    // 1) ฟอร์มของเอกสารเอง
    const self = selfSource(head);
    if (head.module === 'GL') {
        add({
            key: `GL:${head.id}`, src: SOURCES.GL_VOUCHER, group: 'self', owner: head, listDocIds: [head.doc_id], checked: true,
            docModule: 'GL', recordId: head.id, title: [SOURCES.GL_VOUCHER.name_th, SOURCES.GL_VOUCHER.name_en],
        });
    } else if (head.module === 'NET') {
        add({
            key: `NET:${head.id}`, src: SOURCES.NETTING_CONFIRM, group: 'self', owner: head, listDocIds: null, checked: true,
            docModule: 'AR', recordId: head.id, title: [SOURCES.NETTING_CONFIRM.name_th, SOURCES.NETTING_CONFIRM.name_en],
        });
    } else if (head.module === 'AR' && head.sys_doc_type === '65') {
        // คืนเงินมัดจำ: หนังสือแจ้งการจ่ายของรายการจ่ายเงิน (cm_payment.ar_transaction_id)
        if (await tableExists(db, 'cm_payment')) {
            for (const p of (await db.query(`SELECT id FROM cm_payment WHERE ar_transaction_id = $1 AND COALESCE(status, '') NOT IN ('Void', 'Voided', 'Cancelled') ORDER BY id`, [head.id])).rows) {
                add({
                    key: `CMP:${p.id}`, src: SOURCES.REMITTANCE_ADVICE, group: 'self', owner: head, listDocIds: [head.doc_id], checked: true,
                    docModule: 'AR', recordId: p.id, title: [SOURCES.REMITTANCE_ADVICE.name_th, SOURCES.REMITTANCE_ADVICE.name_en],
                });
            }
        }
    } else if (self) {
        docItem(head, self, 'self', true);
    } else if (num(head.j.gl_entry_id)) {
        // ไม่มีฟอร์มของตัวเอง (AP/CM, เอกสารต้นทุน IM) = ใบสำคัญ GL ของเอกสารเป็นฟอร์มหลัก (D5)
        await glItem(head, 'self', true);
    }

    // 2) เอกสารที่ส่งต่อ / เชื่อมต่อ
    const j = head.j;
    if (head.module === 'IM') {
        // ใบสำคัญ GL ของเอกสารนี้ก่อน (บางรายการใช้ใบสำคัญร่วมกับ AR/AP — เจ้าของ = เอกสารที่เปิดอยู่)
        await glItem(head, 'linked', false);
        // ซื้อเงินสด: ใบสำคัญจ่าย (แหล่ง PAYMENT_VOUCHER ใช้ key ของ IM) เจ้าของ = ใบจ่ายชำระ AP
        const payId = num(j.linked_ap_payment_id);
        const pay = payId ? await loadHead(db, 'AP', payId) : null;
        if (head.sys_doc_type === '14') {
            add({
                key: `IM:${head.id}`, src: SOURCES.PAYMENT_VOUCHER, group: 'linked', owner: pay || head, listDocIds: [head.doc_id], checked: true,
                docModule: 'IM', recordId: head.id, title: [SOURCES.PAYMENT_VOUCHER.name_th, SOURCES.PAYMENT_VOUCHER.name_en],
            });
        }
        if (pay) { await whtItem(pay, 'linked', true); await payments(pay, 'ap_transaction_id', 'linked'); }
        const apId = num(j.linked_ap_transaction_id);
        const ap = apId ? await loadHead(db, 'AP', apId) : null;
        if (ap) await glItem(ap, 'linked', false);
        if (pay) await glItem(pay, 'linked', false);
        const arId = num(j.linked_ar_transaction_id);
        const ar = arId ? await loadHead(db, 'AR', arId) : null;
        if (ar) await glItem(ar, 'linked', false);
        const rcId = num(j.linked_ar_receipt_id);
        const rc = rcId ? await loadHead(db, 'AR', rcId) : null;
        if (rc) { docItem(rc, selfSource(rc), 'linked', false); await glItem(rc, 'linked', false); }
        // เอกสารอ้างอิงต้นทาง (ลิงก์)
        if (num(j.ref_po_id)) await linkRows(`SELECT id, doc_no, status FROM po_transaction WHERE id = $1`, [num(j.ref_po_id)], 'PO');
        if (num(j.ref_so_id)) await linkRows(`SELECT id, doc_no, status FROM so_transaction WHERE id = $1`, [num(j.ref_so_id)], 'SO');
        if (num(j.ref_mo_id)) await linkRows(`SELECT id, doc_no, status FROM mo_header WHERE id = $1`, [num(j.ref_mo_id)], 'MO');
        if (num(j.ref_im_transaction_id)) await linkRows(`SELECT id, doc_no, status FROM im_transaction WHERE id = $1`, [num(j.ref_im_transaction_id)], 'IM');
    } else if (head.module === 'AR') {
        // ต้นทางที่สร้างเอกสารนี้อัตโนมัติ (IM ขาย/ลดหนี้/ขายเงินสด) — ไม่ติ๊ก (D10)
        for (const r of (await db.query(`SELECT id FROM im_transaction WHERE linked_ar_transaction_id = $1 OR linked_ar_receipt_id = $1 ORDER BY id`, [head.id])).rows) {
            const im = await loadHead(db, 'IM', r.id);
            if (im) docItem(im, selfSource(im), 'origin', false);
        }
        if (head.sys_doc_type === '80') await nettingOf(head, 'ar_transaction_id', 'linked', true);
        await glItem(head, head.sys_doc_type === '65' || self ? 'linked' : 'self', false);
    } else if (head.module === 'AP') {
        for (const r of (await db.query(`SELECT id FROM im_transaction WHERE linked_ap_transaction_id = $1 OR linked_ap_payment_id = $1 ORDER BY id`, [head.id])).rows) {
            const im = await loadHead(db, 'IM', r.id);
            if (!im) continue;
            docItem(im, selfSource(im), 'origin', false);
            if (im.sys_doc_type === '14' && num(im.j.linked_ap_payment_id) === head.id) {
                // ใบจ่ายของซื้อเงินสด: ใบสำคัญจ่ายของ IM (มีรายการสินค้า) แทนใบสำคัญจ่ายของใบจ่ายชำระเอง
                const dup = items.findIndex(i => i.src.key === 'PAYMENT_VOUCHER' && i.key === `AP:${head.id}`);
                if (dup >= 0) { items.splice(dup, 1); seen.delete(`PAYMENT_VOUCHER|AP:${head.id}`); }
                add({
                    key: `IM:${im.id}`, src: SOURCES.PAYMENT_VOUCHER, group: dup >= 0 ? 'self' : 'linked', owner: head, listDocIds: [im.doc_id], checked: true,
                    docModule: 'IM', recordId: im.id, title: [SOURCES.PAYMENT_VOUCHER.name_th, SOURCES.PAYMENT_VOUCHER.name_en],
                });
            }
        }
        if (['60', '80'].includes(head.sys_doc_type)) {
            await whtItem(head, 'linked', true);
            await payments(head, 'ap_transaction_id', 'linked');
            await nettingOf(head, 'ap_transaction_id', 'linked', true);
        }
    } else if (head.module === 'CM') {
        if (head.sys_doc_type === '20') await whtItem(head, 'linked', true);
        await payments(head, 'cm_transaction_id', 'linked');
    } else if (head.module === 'NET') {
        const arId = num(j.ar_transaction_id), apId = num(j.ap_transaction_id);
        const ar = arId ? await loadHead(db, 'AR', arId) : null;
        const ap = apId ? await loadHead(db, 'AP', apId) : null;
        if (ar) await glItem(ar, 'linked', false);
        if (ap) await glItem(ap, 'linked', false);
    } else if (head.module === 'PR') {
        await linkRows(`SELECT id, doc_no, status FROM po_transaction WHERE ref_pr_id = $1 ORDER BY id`, [head.id], 'PO');
    } else if (head.module === 'PO') {
        await linkRows(`SELECT id, doc_no, status FROM im_transaction WHERE ref_po_id = $1 ORDER BY id`, [head.id], 'IM');
        if (num(j.ref_pr_id)) await linkRows(`SELECT id, doc_no, status FROM pr_transaction WHERE id = $1`, [num(j.ref_pr_id)], 'PR');
    } else if (head.module === 'QT') {
        await linkRows(`SELECT id, doc_no, status FROM so_transaction WHERE ref_quote_id = $1 ORDER BY id`, [head.id], 'SO');
    } else if (head.module === 'SO') {
        await linkRows(`SELECT id, doc_no, status FROM im_transaction WHERE ref_so_id = $1 ORDER BY id`, [head.id], 'IM');
        if (num(j.ref_quote_id)) await linkRows(`SELECT id, doc_no, status FROM quote_transaction WHERE id = $1`, [num(j.ref_quote_id)], 'QT');
    } else if (head.module === 'MO') {
        await linkRows(`SELECT id, doc_no, status FROM im_transaction WHERE ref_mo_id = $1 ORDER BY id`, [head.id], 'IM');
    } else if (ORIGINS[head.module].im) {
        // เอกสารต้นทุน: รายการ IM ที่เกิดจากการโพสต์ (ต่อเอกสาร หรือ ต่อคลัง) → ใบสำคัญ GL ของแต่ละรายการ = ฟอร์มหลัก
        const im = ORIGINS[head.module].im;
        const imIds = im === 'head' ? [num(j.im_transaction_id)].filter(Boolean)
            : (await db.query(`SELECT im_transaction_id AS id FROM ${im} WHERE header_id = $1 AND im_transaction_id IS NOT NULL ORDER BY id`, [head.id])).rows.map(r => r.id);
        for (const id of imIds) {
            const t = await loadHead(db, 'IM', id);
            if (!t) continue;
            await glItem(head, 'self', true, num(t.j.gl_entry_id));
            links.push({ module: 'IM', record_id: t.id, doc_no: t.doc_no, status: t.status, menus: ORIGINS.IM.menus });
        }
    }
    if (['AP', 'CM'].includes(head.module) && items.every(i => i.key !== `GL:${num(j.gl_entry_id)}`)) await glItem(head, 'linked', false);
    return { items, infos, links };
};

// ── รายการที่อาจอยู่ในชุดพิมพ์ของประเภทเอกสาร (หน้าตั้งค่าชุดพิมพ์ — ตั้งได้โดยไม่ต้องมีเอกสาร) ──────────
// ประเภทเอกสารของแต่ละต้นทาง: [sys_module, sys_doc_types | null = ทุกประเภท, ยกเว้น]
const ORIGIN_DOC_TYPES = {
    IM: ['31', null, ['75', '76', '77', '78', '79', '85']], AR: ['11', null], AP: ['21', null], CM: ['81', null], GL: ['01', null],
    PO: ['51', ['10']], PR: ['51', ['05']], QT: ['41', ['05']], SO: ['41', ['10']], MO: ['61', ['10']],
    CADJ: ['31', ['75']], LDC: ['31', ['76']], NRV: ['31', ['77']], STC: ['31', ['78']], RCO: ['31', ['79']],
};
// เอกสาร IM ที่สร้างเอกสาร AR/AP แต่ละประเภทอัตโนมัติ (ต้นทาง D10)
const IM_ORIGIN = {
    AR: { 10: ['30', '31', '32', '33'], 30: ['45'], 35: ['45'], 50: ['35', '40'], 55: ['35', '40'], 80: ['33'] },
    AP: { 10: ['10', '11', '12', '13', '14'], 30: ['20', '25'], 35: ['25'], 50: ['15', '20'], 55: ['15', '20'], 80: ['14'] },
};
// ตามลำดับเดียวกับ buildItems: key = "<group>:<source>" (ค่าเดียวกับที่ตั้งค่าติ๊กใช้), checked = ค่าระบบ
const candidates = (module, sysModule, sysDocType) => {
    const out = [];
    const seen = new Set();
    const add = (group, src, checked) => {
        if (!src) return;
        const key = `${group}:${src.key}`;
        if (seen.has(key) || (src.key === 'GL_VOUCHER' && out.some(o => o.source === 'GL_VOUCHER'))) return;
        seen.add(key);
        out.push({ key, group, source: src.key, name_th: src.name_th, name_en: src.name_en, checked });
    };
    const S = SOURCES;
    const sel = (m, sm, t) => selfSource({ module: m, sys_module: sm, sys_doc_type: t });
    const self = ['GL', 'NET'].includes(module) ? null : sel(module, sysModule, sysDocType);
    const noForm = ['PO', 'PR', 'QT', 'SO', 'MO'].includes(module);
    if (module === 'GL') add('self', S.GL_VOUCHER, true);
    else if (module === 'NET') add('self', S.NETTING_CONFIRM, true);
    else if (module === 'AR' && sysDocType === '65') add('self', S.REMITTANCE_ADVICE, true);
    else if (self) add('self', self, true);
    else if (!noForm) add('self', S.GL_VOUCHER, true);
    if (module === 'IM') {
        add('linked', S.GL_VOUCHER, false);
        if (sysDocType === '14') { add('linked', S.PAYMENT_VOUCHER, true); add('linked', S.WHT_CERT, true); add('linked', S.REMITTANCE_ADVICE, true); }
        if (sysDocType === '33') add('linked', sel('AR', '11', '80'), false);
    } else if (module === 'AR') {
        for (const t of IM_ORIGIN.AR[sysDocType] || []) add('origin', sel('IM', '31', t), false);
        if (sysDocType === '80') add('linked', S.NETTING_CONFIRM, true);
        add('linked', S.GL_VOUCHER, false);
    } else if (module === 'AP') {
        for (const t of IM_ORIGIN.AP[sysDocType] || []) add('origin', sel('IM', '31', t), false);
        if (['60', '80'].includes(sysDocType)) { add('linked', S.WHT_CERT, true); add('linked', S.REMITTANCE_ADVICE, true); add('linked', S.NETTING_CONFIRM, true); }
        add('linked', S.GL_VOUCHER, false);
    } else if (module === 'CM') {
        if (sysDocType === '20') add('linked', S.WHT_CERT, true);
        if (['20', '25', '30', '40', '50'].includes(sysDocType)) add('linked', S.REMITTANCE_ADVICE, true);
        add('linked', S.GL_VOUCHER, false);
    } else if (module === 'NET') {
        add('linked', S.GL_VOUCHER, false);
    }
    return out;
};

// ── สิทธิ์ ───────────────────────────────────────────────────────────────────
const userInfo = async (db, userId) => {
    const u = (await db.query(`SELECT user_type FROM sa_user WHERE id = $1`, [userId])).rows[0];
    const menus = new Set((await db.query(`
        SELECT DISTINCT m.target_path FROM sa_user_menu um JOIN sa_menu m ON m.id = um.menu_id AND m.is_active = TRUE
         WHERE um.user_id = $1 AND COALESCE(um.can_print, FALSE) AND COALESCE(um.can_view, TRUE)`, [userId])).rows.map(r => r.target_path));
    const docs = new Set((await db.query(`SELECT doc_id FROM sa_user_document WHERE user_id = $1`, [userId])).rows.map(r => Number(r.doc_id)));
    return { developer: u?.user_type === 'developer', menus, docs };
};
const canPrintMenus = (u, menus) => u.developer || menus.some(m => u.menus.has(m));
// รายการหักกลบ: สิทธิ์ประเภทเอกสารรับ/จ่ายชำระที่ตั้งไว้ในแหล่งหนังสือยืนยัน อย่างใดอย่างหนึ่ง (ตามหน้าหักกลบเดิม)
const nettingDocIds = async (db) => (await db.query(`
    SELECT id FROM sa_module_document WHERE is_active AND is_doc_type AND ((sys_module = '11' AND sys_doc_type = '80') OR (sys_module = '21' AND sys_doc_type = '80'))`)).rows.map(r => r.id);

module.exports = { ORIGINS, ORIGIN_DOC_TYPES, candidates, srcModuleOf, VOID_STATUSES, PENDING_STATUSES, loadHead, buildItems, userInfo, canPrintMenus, nettingDocIds };
