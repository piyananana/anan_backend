// scripts/checkSalesLine.js — ตรวจวิว v_sales_line (utils/salesLine.js) กับรายงานภาษีขายและรายได้ใน GL (อ่านอย่างเดียว
// ยกเว้นสร้าง/อัปเดตวิวและดัชนี ซึ่งรายงานก็ทำเองตอนเปิดครั้งแรก)
// ใช้: node scripts/checkSalesLine.js <ชื่อฐานข้อมูล>   — รันก่อนใช้รายงานวิเคราะห์การขายกับฐานข้อมูลใหม่ และหลังแก้ SQL ของวิว
// ผ่าน = ยอดสุทธิของวิว = ฐานภาษีขายของเอกสารขาย = รายได้ใน GL ทุกเอกสาร, บรรทัด IM ต่อครบ, แบ่งพนักงานขายแล้วยอดเท่าเดิม
// ส่วน "VAT report vs view" จะเห็นใบรับเงินมัดจำ ('60') / คืนมัดจำ ('65') — ไม่ใช่ยอดขาย ไม่ต้องแก้
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { Pool } = require('pg');
const { ensureSalesLineView } = require('../utils/salesLine');
const p = new Pool({ user: process.env.DB_USER, host: process.env.DB_HOST, database: process.argv[2] || process.env.DB_NAME, password: process.env.DB_PASSWORD, port: process.env.DB_PORT });
const show = (t, rows) => { console.log('\n## ' + t); for (const r of rows) console.log(JSON.stringify(r)); if (!rows.length) console.log('(none)'); };
(async () => {
  await ensureSalesLineView(p);
  const q = async (s, a) => (await p.query(s, a)).rows;
  show('summary by source / sys_doc_type', await q(`SELECT source, sys_doc_type, count(*) n, sum(qty_base) qty, sum(gross_lc) gross, sum(discount_lc) disc, sum(net_lc) net, sum(vat_lc) vat, round(sum(cost_lc),2) cost, round(sum(net_lc-cost_lc),2) gp FROM v_sales_line GROUP BY ROLLUP(1,2) ORDER BY 1,2`));
  // 1. VAT report: AR output VAT base per AR doc (not voided) vs view net per AR doc
  show('VAT report vs view (per AR doc, differences only)', await q(`
    WITH vt AS (SELECT source_header_id id, sum(base_amount_lc) base, sum(vat_amount_lc) vat FROM vt_transaction WHERE module_code='AR' AND vat_type='OUTPUT_VAT' AND NOT is_voided GROUP BY 1),
         v AS (SELECT ar_transaction_id id, sum(net_lc) net, sum(vat_lc) vat FROM v_sales_line WHERE ar_transaction_id IS NOT NULL GROUP BY 1)
    SELECT COALESCE(v.id, vt.id) ar_id, a.doc_no, s.sys_doc_type, a.status, vt.base vt_base, v.net view_net, vt.vat vt_vat, v.vat view_vat
      FROM v FULL JOIN vt ON vt.id=v.id LEFT JOIN ar_transaction a ON a.id=COALESCE(v.id, vt.id) LEFT JOIN sa_module_document s ON s.id=a.doc_id
     WHERE COALESCE(vt.base,0) <> COALESCE(v.net,0) OR COALESCE(vt.vat,0) <> COALESCE(v.vat,0) ORDER BY 2`));
  show('VAT report vs view totals', await q(`SELECT (SELECT sum(base_amount_lc) FROM vt_transaction WHERE module_code='AR' AND vat_type='OUTPUT_VAT' AND NOT is_voided) vt_base_all,
     (SELECT sum(vt.base_amount_lc) FROM vt_transaction vt JOIN ar_transaction a ON a.id=vt.source_header_id JOIN sa_module_document s ON s.id=a.doc_id
       WHERE vt.module_code='AR' AND vt.vat_type='OUTPUT_VAT' AND NOT vt.is_voided AND s.sys_doc_type IN ('10','30','35','50','55') AND a.status='Posted') vt_base_sales_docs,
     (SELECT sum(net_lc) FROM v_sales_line) view_net`));
  // 2. GL revenue: per AR doc, credit-debit on revenue accounts of its lines + discount account of its doc type
  show('GL revenue vs view (per AR doc, differences only)', await q(`
    WITH v AS (SELECT ar_transaction_id id, sum(net_lc) net FROM v_sales_line WHERE ar_transaction_id IS NOT NULL GROUP BY 1),
    acc AS (SELECT DISTINCT a.id, x.acc FROM ar_transaction a JOIN sa_module_document s ON s.id=a.doc_id
              CROSS JOIN LATERAL (SELECT d.revenue_account_id acc FROM ar_transaction_detail d WHERE d.header_id=a.id
                                  UNION SELECT g.discount_account_id FROM ar_gl_account_setup g WHERE g.doc_code=s.doc_code) x
             WHERE a.id IN (SELECT id FROM v) AND x.acc IS NOT NULL),
    gl AS (SELECT a.id, sum(e.credit_lc - e.debit_lc) rev FROM ar_transaction a JOIN gl_entry_detail e ON e.header_id=a.gl_entry_id
             JOIN acc ON acc.id=a.id AND acc.acc=e.account_id GROUP BY 1)
    SELECT v.id, a.doc_no, v.net view_net, gl.rev gl_rev FROM v JOIN ar_transaction a ON a.id=v.id LEFT JOIN gl ON gl.id=v.id
     WHERE COALESCE(gl.rev,0) <> v.net ORDER BY 2`));
  show('GL revenue totals', await q(`
    WITH acc AS (SELECT DISTINCT a.id, x.acc FROM ar_transaction a JOIN sa_module_document s ON s.id=a.doc_id
              CROSS JOIN LATERAL (SELECT d.revenue_account_id acc FROM ar_transaction_detail d WHERE d.header_id=a.id
                                  UNION SELECT g.discount_account_id FROM ar_gl_account_setup g WHERE g.doc_code=s.doc_code) x
             WHERE a.id IN (SELECT ar_transaction_id FROM v_sales_line) AND x.acc IS NOT NULL)
    SELECT (SELECT sum(e.credit_lc-e.debit_lc) FROM ar_transaction a JOIN gl_entry_detail e ON e.header_id=a.gl_entry_id JOIN acc ON acc.id=a.id AND acc.acc=e.account_id) gl_rev,
           (SELECT sum(net_lc) FROM v_sales_line) view_net`));
  // 3. line integrity
  show('IM-linked lines with no IM line / IM lines not reaching the view', await q(`
    SELECT 'ar line without im line' k, count(*) FROM v_sales_line WHERE source='IM' AND im_detail_id IS NULL
    UNION ALL SELECT 'im line of linked doc missing', count(*) FROM im_transaction t JOIN im_transaction_detail d ON d.header_id=t.id JOIN ar_transaction a ON a.id=t.linked_ar_transaction_id AND a.status='Posted'
      WHERE NOT EXISTS (SELECT 1 FROM v_sales_line v WHERE v.im_detail_id=d.id)
    UNION ALL SELECT 'item name mismatch', count(*) FROM v_sales_line v JOIN ar_transaction_detail d ON d.id=v.ar_detail_id WHERE v.source='IM' AND COALESCE(d.description,'') <> COALESCE(v.item_name,'')
    UNION ALL SELECT 'view cost vs IM total_value (IM docs)', round(sum(v.cost_lc) + (SELECT sum(d.total_value_lc) FROM im_transaction t JOIN sa_module_document s ON s.id=t.doc_id JOIN im_transaction_detail d ON d.header_id=t.id
         WHERE (s.sys_doc_type IN ('31','32','33','35','40','45') AND t.status='Posted') OR (s.sys_doc_type='30' AND t.status='Posted') OR (s.sys_doc_type='32' AND t.status='Delivered')), 4) FROM v_sales_line v`));
  show('salesperson split keeps totals', await q(`SELECT (SELECT sum(net_lc) FROM v_sales_line) line_net, (SELECT round(sum(sp_net_lc),2) FROM v_sales_line_sp) sp_net,
     (SELECT count(*) FROM v_sales_line) lines, (SELECT count(DISTINCT (source, COALESCE(ar_detail_id, im_detail_id))) FROM v_sales_line_sp) sp_lines`));
  await p.end();
})().catch(e => { console.error(e); process.exit(1); });
