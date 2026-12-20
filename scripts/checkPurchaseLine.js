// scripts/checkPurchaseLine.js — ตรวจวิว v_purchase_line (utils/purchaseLine.js) กับรายงานภาษีซื้อและบัญชีพักรอใบกำกับ (GR/IR)
// (อ่านอย่างเดียว ยกเว้นสร้าง/อัปเดตวิวและดัชนี ซึ่งรายงานก็ทำเองตอนเปิดครั้งแรก)
// ใช้: node scripts/checkPurchaseLine.js <ชื่อฐานข้อมูล>   — รันก่อนใช้รายงานวิเคราะห์การจัดซื้อกับฐานข้อมูลใหม่ และหลังแก้ SQL ของวิว
// ผ่าน = ยอดสุทธิของวิวต่อใบ AP = ฐานภาษีซื้อของใบนั้น (ใบที่มี VAT), แถว IM_RECV '10' = เครดิต GR/IR ของเอกสารรับสินค้า,
//        บรรทัด IM ต่อครบ
// ส่วน "VAT report vs view" จะเห็นใบจ่ายมัดจำ ('60') / รับคืนมัดจำ ('65') — ไม่ใช่ยอดซื้อ ไม่ต้องแก้
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { Pool } = require('pg');
const { ensurePurchaseLineView } = require('../utils/purchaseLine');
const p = new Pool({ user: process.env.DB_USER, host: process.env.DB_HOST, database: process.argv[2] || process.env.DB_NAME, password: process.env.DB_PASSWORD, port: process.env.DB_PORT });
const show = (t, rows) => { console.log('\n## ' + t); for (const r of rows) console.log(JSON.stringify(r)); if (!rows.length) console.log('(none)'); };
(async () => {
  await ensurePurchaseLineView(p);
  const q = async (s, a) => (await p.query(s, a)).rows;
  show('summary by source / sys_doc_type', await q(`SELECT source, sys_doc_type, count(*) n, sum(qty_base) qty, sum(gross_lc) gross, sum(discount_lc) disc, sum(net_lc) net, sum(vat_lc) vat, round(sum(stock_value_lc),2) stock FROM v_purchase_line GROUP BY ROLLUP(1,2) ORDER BY 1,2`));
  // 1. VAT report: AP input VAT base per AP doc (signed, not voided) vs view net per AP doc — only docs that have VAT lines
  show('VAT report vs view (per AP doc with VAT lines, differences only)', await q(`
    WITH vt AS (SELECT source_header_id id, sum(base_amount_lc) base, sum(vat_amount_lc) vat FROM vt_transaction WHERE module_code='AP' AND vat_type='INPUT_VAT' AND NOT is_voided GROUP BY 1),
         v AS (SELECT ap_transaction_id id, sum(net_lc) net, sum(vat_lc) vat FROM v_purchase_line WHERE ap_transaction_id IS NOT NULL GROUP BY 1)
    SELECT COALESCE(v.id, vt.id) ap_id, a.doc_no, s.sys_doc_type, a.status, vt.base vt_base, v.net view_net, vt.vat vt_vat, v.vat view_vat
      FROM v FULL JOIN vt ON vt.id=v.id LEFT JOIN ap_transaction a ON a.id=COALESCE(v.id, vt.id) LEFT JOIN sa_module_document s ON s.id=a.doc_id
     WHERE vt.id IS NOT NULL AND (abs(COALESCE(vt.base,0)) <> abs(COALESCE(v.net,0)) OR abs(COALESCE(vt.vat,0)) <> abs(COALESCE(v.vat,0))) ORDER BY 2`));
  show('AP docs in view with no VAT lines (expected: NOVAT/exempt/old docs)', await q(`
    SELECT v.ap_transaction_id, v.ap_doc_no, min(v.vat_type) vat_type, sum(v.net_lc) net FROM v_purchase_line v
     WHERE v.ap_transaction_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM vt_transaction vt WHERE vt.module_code='AP' AND vt.source_header_id=v.ap_transaction_id AND NOT vt.is_voided)
     GROUP BY 1,2 ORDER BY 2`));
  show('AP subtotal vs view (per Posted AP purchase doc, differences only)', await q(`
    WITH v AS (SELECT ap_transaction_id id, sum(net_lc) net FROM v_purchase_line WHERE ap_transaction_id IS NOT NULL GROUP BY 1)
    SELECT a.id, a.doc_no, s.sys_doc_type, a.before_vat_lc, a.subtotal_lc, v.net FROM ap_transaction a JOIN sa_module_document s ON s.id=a.doc_id
      LEFT JOIN v ON v.id=a.id
     WHERE a.status='Posted' AND s.sys_doc_type IN ('10','30','35','50','55') AND abs(COALESCE(v.net,0)) <> abs(COALESCE(a.before_vat_lc, a.subtotal_lc, 0))`));
  // 2. IM_RECV '10': GR/IR credit of the receipt's GL entry vs view gross (GR/IR is set at entered price before discount)
  show('GR/IR credit vs view gross (IM 10, differences only)', await q(`
    WITH v AS (SELECT im_transaction_id id, sum(gross_lc) gross, sum(net_lc) net FROM v_purchase_line WHERE source='IM_RECV' AND sys_doc_type='10' GROUP BY 1),
    gl AS (SELECT t.id, sum(e.credit_lc - e.debit_lc) grir FROM im_transaction t JOIN gl_entry_detail e ON e.header_id=t.gl_entry_id
             WHERE e.account_id IN (SELECT grir_account_id FROM im_gl_account_setup WHERE grir_account_id IS NOT NULL) GROUP BY 1)
    SELECT v.id, t.doc_no, v.gross view_gross, v.net view_net, gl.grir FROM v JOIN im_transaction t ON t.id=v.id LEFT JOIN gl ON gl.id=v.id
     WHERE COALESCE(gl.grir,0) <> v.gross ORDER BY 2`));
  // 3. line integrity
  show('line integrity', await q(`
    SELECT 'ap line without im line' k, count(*) FROM v_purchase_line WHERE source='IM' AND im_detail_id IS NULL
    UNION ALL SELECT 'im line of linked doc missing', count(*) FROM im_transaction t JOIN im_transaction_detail d ON d.header_id=t.id JOIN ap_transaction a ON a.id=t.linked_ap_transaction_id AND a.status='Posted'
      WHERE NOT EXISTS (SELECT 1 FROM v_purchase_line v WHERE v.im_detail_id=d.id)
    UNION ALL SELECT 'item name mismatch', count(*) FROM v_purchase_line v JOIN ap_transaction_detail d ON d.id=v.ap_detail_id WHERE v.source='IM' AND COALESCE(d.description,'') NOT IN (COALESCE(v.item_name,''), COALESCE(v.item_code,''))
    UNION ALL SELECT 'manual AP lines on GR/IR (excluded)', count(*) FROM ap_transaction_detail d JOIN ap_transaction a ON a.id=d.header_id AND a.status='Posted'
      WHERE d.expense_account_id IN (SELECT grir_account_id FROM im_gl_account_setup WHERE grir_account_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM im_transaction i WHERE i.linked_ap_transaction_id=a.id)
    UNION ALL SELECT 'lines with po', count(*) FROM v_purchase_line WHERE po_id IS NOT NULL
    UNION ALL SELECT 'lines', count(*) FROM v_purchase_line`));
  await p.end();
})().catch(e => { console.error(e); process.exit(1); });
