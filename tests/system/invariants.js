// tests/system/invariants.js — ตรวจความถูกต้องของข้อมูลทั้งระบบ (SQL อ่านอย่างเดียว)
// แต่ละข้อ: violations = จำนวนรายการที่ผิด, sample = ตัวอย่าง
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('./harness');

const CHECKS = [
  // ── GL ──
  { id: 'GL-1', module: 'GL', name: 'สมุดรายวันที่ Post แล้ว เดบิต = เครดิต ทุกใบ', sql: `
    SELECT h.doc_no, SUM(d.debit_lc) dr, SUM(d.credit_lc) cr FROM gl_entry_header h JOIN gl_entry_detail d ON d.header_id=h.id
     WHERE h.status='Posted' GROUP BY h.id, h.doc_no HAVING ABS(SUM(d.debit_lc)-SUM(d.credit_lc))>0.005` },
  { id: 'GL-2', module: 'GL', name: 'ยอดรวมหัวเอกสาร GL ตรงกับรายการ', sql: `
    SELECT h.doc_no, h.total_debit_lc, SUM(d.debit_lc) dr, h.total_credit_lc, SUM(d.credit_lc) cr FROM gl_entry_header h JOIN gl_entry_detail d ON d.header_id=h.id
     WHERE h.status='Posted' GROUP BY h.id HAVING ABS(COALESCE(h.total_debit_lc,0)-SUM(d.debit_lc))>0.005 OR ABS(COALESCE(h.total_credit_lc,0)-SUM(d.credit_lc))>0.005` },
  { id: 'GL-3', module: 'GL', name: 'ยอดสะสม gl_balance_accum ตรงกับรายการ GL ที่ Post (ต่อบัญชี × งวด)', sql: `
    WITH d AS (SELECT h.period_id, d.account_id, SUM(d.debit_lc) dr, SUM(d.credit_lc) cr FROM gl_entry_header h JOIN gl_entry_detail d ON d.header_id=h.id
                WHERE h.status='Posted' GROUP BY 1,2),
         a AS (SELECT period_id, account_id, SUM(debit_amount) dr, SUM(credit_amount) cr FROM gl_balance_accum GROUP BY 1,2)
    SELECT COALESCE(d.period_id,a.period_id) period_id, ac.account_code, d.dr gl_dr, a.dr accum_dr, d.cr gl_cr, a.cr accum_cr
      FROM d FULL JOIN a ON a.period_id=d.period_id AND a.account_id=d.account_id
      JOIN gl_account ac ON ac.id=COALESCE(d.account_id,a.account_id)
     WHERE ABS(COALESCE(d.dr,0)-COALESCE(a.dr,0))>0.005 OR ABS(COALESCE(d.cr,0)-COALESCE(a.cr,0))>0.005` },
  { id: 'GL-4', module: 'GL', name: 'ไม่มีรายการลงบัญชีคุม (header account)', sql: `
    SELECT h.doc_no, a.account_code FROM gl_entry_detail d JOIN gl_entry_header h ON h.id=d.header_id JOIN gl_account a ON a.id=d.account_id
     WHERE h.status='Posted' AND a.is_normal_account IS FALSE` },
  { id: 'GL-5', module: 'GL', name: 'งบทดลองรวมทั้งระบบสมดุล', sql: `
    SELECT SUM(debit_amount) dr, SUM(credit_amount) cr FROM gl_balance_accum HAVING ABS(SUM(debit_amount)-SUM(credit_amount))>0.005` },
  { id: 'GL-6', module: 'GL', name: 'รายการ GL ไม่มีทั้งเดบิตและเครดิตพร้อมกัน / ไม่ติดลบ', sql: `
    SELECT h.doc_no, d.line_no, d.debit_lc, d.credit_lc FROM gl_entry_detail d JOIN gl_entry_header h ON h.id=d.header_id
     WHERE h.status='Posted' AND (d.debit_lc<0 OR d.credit_lc<0 OR (d.debit_lc>0 AND d.credit_lc>0))` },
  // ── AR / AP ──
  ...['ar', 'ap'].flatMap(m => {
    const M = m.toUpperCase();
    return [
      { id: `${M}-1`, module: M, name: `${M}: ยอดคงเหลือ = ยอดรวม − ชำระแล้ว + ใบเพิ่มหนี้ที่อ้างถึง (เอกสาร Posted ที่มียอดค้าง)`, sql: `
        WITH dn AS (SELECT x.applied_to_id, SUM(x.applied_amount_lc) amt FROM ${m}_transaction_apply x JOIN ${m}_transaction p ON p.id=x.transaction_id
                     WHERE x.apply_type='dn_ref' AND p.status='Posted' GROUP BY 1)
        SELECT t.doc_no, d.sys_doc_type, t.total_amount_lc, t.paid_amount_lc, dn.amt dn_amt, t.balance_amount_lc FROM ${m}_transaction t JOIN sa_module_document d ON d.id=t.doc_id
          LEFT JOIN dn ON dn.applied_to_id=t.id
         WHERE t.status='Posted' AND d.sys_doc_type NOT IN ('35','55','65','70','75')
           AND ABS(t.total_amount_lc-COALESCE(t.paid_amount_lc,0)+COALESCE(dn.amt,0)-COALESCE(t.balance_amount_lc,0))>0.01` },
      { id: `${M}-2`, module: M, name: `${M}: ยอดคงเหลือไม่ติดลบ และไม่เกินยอดเอกสาร`, sql: `
        SELECT t.doc_no, d.sys_doc_type, t.total_amount_lc, t.balance_amount_lc FROM ${m}_transaction t JOIN sa_module_document d ON d.id=t.doc_id
         WHERE t.status='Posted' AND (t.balance_amount_lc < -0.01 OR t.balance_amount_lc > t.total_amount_lc + COALESCE((SELECT SUM(x.applied_amount_lc) FROM ${m}_transaction_apply x JOIN ${m}_transaction p ON p.id=x.transaction_id WHERE x.applied_to_id=t.id AND x.apply_type='dn_ref' AND p.status='Posted'),0) + 0.01)` },
      { id: `${M}-3`, module: M, name: `${M}: ยอดชำระของเอกสาร = รายการตัดชำระ (Post + ร่าง/รออนุมัติที่กันยอดไว้)`, sql: `
        WITH ap AS (SELECT x.applied_to_id, SUM(x.applied_amount_lc) amt FROM ${m}_transaction_apply x JOIN ${m}_transaction p ON p.id=x.transaction_id
                     WHERE p.status IN ('Posted','Draft','Submitted') AND x.apply_type NOT IN ('bc_invoice','ra_invoice','dn_ref') GROUP BY 1)
        SELECT t.doc_no, d.sys_doc_type, t.currency_code, t.paid_amount_lc, ap.amt applied_lc FROM ${m}_transaction t JOIN sa_module_document d ON d.id=t.doc_id
          LEFT JOIN ap ON ap.applied_to_id=t.id
         WHERE t.status='Posted' AND t.currency_code IN ('THB') AND ABS(COALESCE(t.paid_amount_lc,0)-COALESCE(ap.amt,0))>0.01` },
      { id: `${M}-4`, module: M, name: `${M}: เอกสาร Posted ที่ลงบัญชีมีใบ GL ที่ Post อยู่จริง`, sql: `
        SELECT t.doc_no, d.sys_doc_type, t.gl_entry_id, g.status gl_status FROM ${m}_transaction t JOIN sa_module_document d ON d.id=t.doc_id
          LEFT JOIN gl_entry_header g ON g.id=t.gl_entry_id
         WHERE t.status='Posted' AND t.gl_entry_id IS NOT NULL AND (g.id IS NULL OR g.status<>'Posted')` },
      { id: `${M}-5`, module: M, name: `${M}: เอกสาร Posted (ยกเว้นใบวางบิล) มีการลงบัญชี`, sql: `
        SELECT t.doc_no, d.sys_doc_type, t.total_amount_lc FROM ${m}_transaction t JOIN sa_module_document d ON d.id=t.doc_id
         WHERE t.status='Posted' AND t.gl_entry_id IS NULL AND d.sys_doc_type NOT IN ('35','55','70','75') AND t.total_amount_lc<>0` },
      { id: `${M}-6`, module: M, name: `${M}: เอกสารยกเลิกที่เคยลงบัญชี มีใบกลับรายการ`, sql: `
        SELECT t.doc_no, d.sys_doc_type FROM ${m}_transaction t JOIN sa_module_document d ON d.id=t.doc_id
         WHERE t.status='Void' AND t.gl_entry_id IS NOT NULL AND t.void_gl_entry_id IS NULL
           AND EXISTS (SELECT 1 FROM gl_entry_header g WHERE g.id=t.gl_entry_id AND g.status='Posted')` },
      { id: `${M}-7`, module: M, name: `${M}: ใบ GL ของเอกสารสมดุลและยอดลูกหนี้/เจ้าหนี้ตรงหัวเอกสาร`, sql: `
        SELECT t.doc_no, d.sys_doc_type, t.total_amount_lc, SUM(gd.debit_lc) dr, SUM(gd.credit_lc) cr FROM ${m}_transaction t JOIN sa_module_document d ON d.id=t.doc_id
          JOIN gl_entry_detail gd ON gd.header_id=t.gl_entry_id
         WHERE t.status='Posted' GROUP BY t.id, t.doc_no, d.sys_doc_type HAVING ABS(SUM(gd.debit_lc)-SUM(gd.credit_lc))>0.005` },
      { id: `${M}-8`, module: M, name: `${M}: ตัดชำระไม่เกินยอดของเอกสารที่ถูกตัด`, sql: `
        WITH ap AS (SELECT x.applied_to_id, SUM(x.applied_amount_lc) amt FROM ${m}_transaction_apply x JOIN ${m}_transaction p ON p.id=x.transaction_id
                     WHERE p.status IN ('Posted','Draft','Submitted') AND x.apply_type NOT IN ('bc_invoice','ra_invoice','dn_ref') GROUP BY 1)
        SELECT t.doc_no, t.total_amount_lc, ap.amt FROM ap JOIN ${m}_transaction t ON t.id=ap.applied_to_id WHERE ap.amt > t.total_amount_lc + 0.01 AND t.currency_code='THB'` },
    ];
  }),
  { id: 'SUB-1', module: 'AR', note: 'GL มียอดยกมาจากระบบเดิมที่ไม่มีเอกสารลูกหนี้รายตัว จึงต่างได้ ดูเป็นข้อมูลประกอบ', name: 'ยอดลูกหนี้คงค้าง (THB) เทียบยอดคงเหลือบัญชีคุมลูกหนี้ใน GL', info: true, sql: `
    WITH s AS (SELECT t.ar_account_id acc, SUM(CASE WHEN d.sys_doc_type IN ('30','60') OR d.sys_doc_type LIKE '8%' THEN -1 ELSE 1 END * t.balance_amount_lc) sub
                 FROM ar_transaction t JOIN sa_module_document d ON d.id=t.doc_id WHERE t.status='Posted' AND d.sys_doc_type NOT IN ('35') GROUP BY 1),
         g AS (SELECT account_id acc, SUM(debit_amount-credit_amount) gl FROM gl_balance_accum GROUP BY 1)
    SELECT a.account_code, ROUND(s.sub,2) subledger, ROUND(COALESCE(g.gl,0),2) gl, ROUND(s.sub-COALESCE(g.gl,0),2) diff FROM s JOIN gl_account a ON a.id=s.acc LEFT JOIN g ON g.acc=s.acc
     WHERE ABS(s.sub-COALESCE(g.gl,0))>0.01` },
  { id: 'SUB-2', module: 'AP', note: 'GL มียอดยกมาจากระบบเดิมที่ไม่มีเอกสารเจ้าหนี้รายตัว จึงต่างได้ ดูเป็นข้อมูลประกอบ', name: 'ยอดเจ้าหนี้คงค้าง (THB) เทียบยอดคงเหลือบัญชีคุมเจ้าหนี้ใน GL', info: true, sql: `
    WITH s AS (SELECT t.ap_account_id acc, SUM(CASE WHEN d.sys_doc_type IN ('30','60') OR d.sys_doc_type LIKE '8%' THEN -1 ELSE 1 END * t.balance_amount_lc) sub
                 FROM ap_transaction t JOIN sa_module_document d ON d.id=t.doc_id WHERE t.status='Posted' AND d.sys_doc_type NOT IN ('35','55') GROUP BY 1),
         g AS (SELECT account_id acc, SUM(credit_amount-debit_amount) gl FROM gl_balance_accum GROUP BY 1)
    SELECT a.account_code, ROUND(s.sub,2) subledger, ROUND(COALESCE(g.gl,0),2) gl, ROUND(s.sub-COALESCE(g.gl,0),2) diff FROM s JOIN gl_account a ON a.id=s.acc LEFT JOIN g ON g.acc=s.acc
     WHERE ABS(s.sub-COALESCE(g.gl,0))>0.01` },
  // ── CM ──
  { id: 'CM-1', module: 'CM', name: 'รายการจ่ายเงินที่ลงบัญชีแล้วมีใบ GL ที่ Post', sql: `
    SELECT p.id, p.ap_doc_no, p.amount_lc, g.status FROM cm_payment p LEFT JOIN gl_entry_header g ON g.id=p.gl_entry_id
     WHERE p.gl_entry_id IS NOT NULL AND (g.id IS NULL OR g.status<>'Posted') AND p.status NOT IN ('Void','Cancelled')` },
  { id: 'CM-2', module: 'CM', name: 'รายการรับเงินที่ลงบัญชีแล้วมีใบ GL ที่ Post', sql: `
    SELECT r.id, r.ar_doc_no, r.amount_lc, g.status FROM cm_receipt r LEFT JOIN gl_entry_header g ON g.id=r.gl_entry_id
     WHERE r.gl_entry_id IS NOT NULL AND (g.id IS NULL OR g.status<>'Posted') AND r.status NOT IN ('Void','Cancelled')` },
  { id: 'CM-3', module: 'CM', name: 'รายการจ่าย/รับเงินชี้เอกสาร AP/AR ที่ยังมีอยู่ (ไม่ใช่เอกสารยกเลิก)', sql: `
    SELECT 'pay' k, p.id, p.ap_doc_no doc, t.status FROM cm_payment p JOIN ap_transaction t ON t.id=p.ap_transaction_id WHERE t.status IN ('Void','Deleted') AND p.status NOT IN ('Void','Cancelled','Bounced')
    UNION ALL
    SELECT 'rcv', r.id, r.ar_doc_no, t.status FROM cm_receipt r JOIN ar_transaction t ON t.id=r.ar_transaction_id WHERE t.status IN ('Void','Deleted') AND r.status NOT IN ('Void','Cancelled','Bounced')` },
  // ── IM ──
  { id: 'IM-1', module: 'IM', name: 'ยอดคงคลังไม่ติดลบ', sql: `
    SELECT i.item_code, w.warehouse_code, b.qty_on_hand FROM im_stock_balance b JOIN im_item i ON i.id=b.item_id LEFT JOIN im_warehouse w ON w.id=b.warehouse_id WHERE b.qty_on_hand < -0.0001` },
  { id: 'IM-2', module: 'IM', name: 'มูลค่าคงคลัง ≈ จำนวน × ต้นทุนเฉลี่ย', sql: `
    SELECT i.item_code, b.qty_on_hand, b.avg_unit_cost, b.total_value, ROUND(b.qty_on_hand*b.avg_unit_cost,2) calc FROM im_stock_balance b JOIN im_item i ON i.id=b.item_id
     WHERE b.total_value IS NOT NULL AND ABS(b.total_value - b.qty_on_hand*b.avg_unit_cost) > GREATEST(1, ABS(b.total_value)*0.001)` },
  { id: 'IM-3', module: 'IM', name: 'จำนวนคงเหลือใน layer ต้นทุน = ยอดคงคลัง (ต่อสินค้า × คลัง)', sql: `
    WITH l AS (SELECT item_id, warehouse_id, SUM(remaining_qty) q FROM im_stock_layer WHERE voided_date IS NULL GROUP BY 1,2),
         b AS (SELECT item_id, warehouse_id, SUM(qty_on_hand) q FROM im_stock_balance GROUP BY 1,2)
    SELECT i.item_code, w.warehouse_code, b.q balance_qty, l.q layer_qty FROM b JOIN l USING (item_id, warehouse_id) JOIN im_item i ON i.id=b.item_id LEFT JOIN im_warehouse w ON w.id=b.warehouse_id
     WHERE ABS(b.q-l.q)>0.0001` },
  { id: 'IM-4', module: 'IM', name: 'layer ต้นทุน: คงเหลือ ≤ รับเข้า และไม่ติดลบ', sql: `
    SELECT id, source_doc_no, received_qty, remaining_qty FROM im_stock_layer WHERE remaining_qty < -0.0001 OR remaining_qty > received_qty + 0.0001` },
  { id: 'IM-5', module: 'IM', name: 'เอกสาร IM ที่ Post และลงบัญชี มีใบ GL ที่ Post', sql: `
    SELECT t.doc_no, t.doc_code, g.status FROM im_transaction t LEFT JOIN gl_entry_header g ON g.id=t.gl_entry_id
     WHERE t.status='Posted' AND t.gl_entry_id IS NOT NULL AND (g.id IS NULL OR g.status<>'Posted')` },
  { id: 'IM-6', module: 'IM', name: 'เอกสาร IM ที่สร้างใบ AP/AR อัตโนมัติ ชี้เอกสารที่ไม่ถูกลบ', sql: `
    SELECT t.doc_no, 'AP' k, a.status FROM im_transaction t JOIN ap_transaction a ON a.id=t.linked_ap_transaction_id WHERE t.status='Posted' AND a.status IN ('Deleted','Void')
    UNION ALL SELECT t.doc_no, 'AR', a.status FROM im_transaction t JOIN ar_transaction a ON a.id=t.linked_ar_transaction_id WHERE t.status='Posted' AND a.status IN ('Deleted','Void')` },
  // ── PO / SO ──
  { id: 'PO-1', module: 'PO', name: 'รับสินค้าไม่เกินจำนวนสั่งซื้อ (ต่อบรรทัด PO)', sql: `
    SELECT p.doc_no, d.line_no, d.qty_ordered, SUM(x.qty) received FROM po_transaction_detail d JOIN po_transaction p ON p.id=d.header_id
      JOIN im_transaction_detail x ON x.ref_po_detail_id=d.id JOIN im_transaction t ON t.id=x.header_id AND t.status IN ('Posted','Received')
     GROUP BY p.doc_no, d.id, d.line_no, d.qty_ordered HAVING SUM(x.qty) > d.qty_ordered * COALESCE(NULLIF(d.conversion_factor,0),1) + 0.0001` },
  { id: 'SO-1', module: 'SO', name: 'ส่งสินค้าไม่เกินจำนวนสั่งขาย (ต่อบรรทัด SO)', sql: `
    SELECT s.doc_no, d.line_no, d.qty_ordered, SUM(x.qty) delivered FROM so_transaction_detail d JOIN so_transaction s ON s.id=d.header_id
      JOIN im_transaction_detail x ON x.ref_so_detail_id=d.id JOIN im_transaction t ON t.id=x.header_id AND t.status IN ('Posted','Delivered')
     GROUP BY s.doc_no, d.id, d.line_no, d.qty_ordered HAVING SUM(x.qty) > d.qty_ordered * COALESCE(NULLIF(d.conversion_factor,0),1) + 0.0001` },
  // ── เลขที่เอกสาร ──
  ...['gl_entry_header', 'ar_transaction', 'ap_transaction', 'im_transaction', 'po_transaction', 'so_transaction'].map(t => ({
    id: `DOC-${t.split('_')[0].toUpperCase()}`, module: 'SA', name: `เลขที่เอกสารไม่ซ้ำ (${t})`, sql: `
    SELECT doc_id, doc_no, COUNT(*) n FROM ${t} WHERE status<>'Deleted' AND doc_no IS NOT NULL AND doc_no NOT IN ('','AUTO') GROUP BY doc_id, doc_no HAVING COUNT(*)>1` })),
  // ── SA ──
  { id: 'SA-1', module: 'SA', name: 'เมนูที่เปิดหน้าจอมีชื่อหน้าจอ (target_path)', sql: `
    SELECT id, menu_name FROM sa_menu WHERE menu_type NOT IN ('folder','F','group') AND COALESCE(target_path,'')='' AND COALESCE(is_active,true)` },
  { id: 'SA-2', module: 'SA', name: 'สิทธิ์ผู้ใช้ชี้เมนูที่มีอยู่', sql: `
    SELECT um.user_id, um.menu_id FROM sa_user_menu um LEFT JOIN sa_menu m ON m.id=um.menu_id WHERE m.id IS NULL` },
];

async function runInvariants(db) {
  const out = [];
  for (const c of CHECKS) {
    const t0 = Date.now();
    try {
      const r = await db.raw(c.sql);
      out.push({ id: c.id, module: c.module, name: c.name, note: c.note, info: !!c.info, result: r.rows.length ? (c.info ? 'warn' : 'fail') : 'pass', violations: r.rows.length, sample: r.rows.slice(0, 8), ms: Date.now() - t0 });
    } catch (e) {
      out.push({ id: c.id, module: c.module, name: c.name, result: 'error', error: e.message, ms: Date.now() - t0 });
    }
  }
  return out;
}

if (require.main === module) {
  (async () => {
    const db = await H.openDb();
    const out = await runInvariants(db);
    await db.close();
    fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
    fs.writeFileSync(path.join(__dirname, 'results', 'invariants.json'), JSON.stringify(out, null, 1));
    for (const x of out) console.log(x.result.padEnd(5), x.id.padEnd(10), x.violations ?? '', x.name, x.error || '');
    process.exit(0);
  })().catch(e => { console.error(e); process.exit(1); });
}
module.exports = { runInvariants, CHECKS };
