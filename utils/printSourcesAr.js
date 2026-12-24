// แหล่งข้อมูลพิมพ์ของลูกหนี้ (AR) ที่แยกจาก printDataSources.js — helpers ส่งมาจาก printDataSources.js
// ใบรับเงินมัดจำ AR sys_doc_type 60 (user 2026-12-24): ฟอร์ม "ใบรับเงินมัดจำ/ใบกำกับภาษี" (มี VAT) และ "ใบรับเงินมัดจำ" (ไม่มี VAT / VAT รอตัด)
// หัวเอกสาร รายการ ยอดรวม ใช้ตัวโหลดของใบกำกับภาษี AR (SALES_INVOICE) แล้วเติมใบสั่งขายที่อ้างถึง วิธีรับชำระ ผู้รับเงิน
module.exports = (h) => {
  const {
    f, s, num, round2, ymdSql, docCond, limitSql, withCurrency, userDisplayName,
    SALES_INVOICE, paymentFields, PAY_BANK_COLS, PAY_BANK_JOIN,
  } = h;

  // ฟอร์มเริ่มต้นตามภาษีของเอกสาร (ถ้าไม่ได้ตั้งฟอร์มตามประเภทเอกสารไว้): มี VAT ที่ออกแล้ว = ใบกำกับภาษี
  const FORM_TAX = 'DEP_TAX_A4';
  const FORM_NOTAX = 'DEP_A4';

  // ฟิลด์ของใบกำกับภาษีที่ไม่ใช้กับใบรับเงินมัดจำ
  const DROP = new Set([
    'line_footer_text', 'linked_doc_no', 'linked_doc_date', 'warehouse_name', 'warehouse_name_en', 'warehouse_code',
    'free_label', 'free_label_en', 'receipt_no', 'receipt_date', 'cash_received', 'change_amount',
    'so_approver_code', 'so_approver_name', 'so_approve_date', 'due_date', 'credit_term', 'credit_term_en', 'credit_days',
  ]);

  // ประเภทภาษีของเอกสาร: Map(key → 'TAX' มี VAT ที่ออกใบกำกับภาษีแล้ว | 'NOTAX')
  const docKinds = async (db, keys) => {
    const ids = keys.filter(k => k.startsWith('AR:')).map(k => Number(k.split(':')[1])).filter(Boolean);
    const out = new Map(keys.map(k => [k, 'NOTAX']));
    if (!ids.length) return out;
    const r = await db.query(`SELECT header_id, COALESCE(SUM(vat_amount_fc) FILTER (WHERE NOT COALESCE(is_deferred_vat, false)), 0)::float AS v
         FROM ar_transaction_detail WHERE header_id = ANY($1::int[]) GROUP BY header_id`, [ids]);
    for (const x of r.rows) if (round2(num(x.v))) out.set(`AR:${x.header_id}`, 'TAX');
    return out;
  };

  const AR_DEPOSIT = {
    key: 'AR_DEPOSIT',
    name_th: 'ใบรับเงินมัดจำ',
    name_en: 'Deposit Receipt',
    party: 'customer',
    menu: 'ArPrintDepositScreen',
    docTypes: [{ module: 'AR', sys_module: '11', sys_doc_types: ['60'] }],
    fields: [
      ...SALES_INVOICE.fields.filter(x => x.group !== 'deposit' && !DROP.has(x.key)),
      f('prepared_by', 'ผู้รับเงิน (ผู้บันทึกเอกสาร)', 'Received by (document creator)', 'document'),
      f('vat_status', 'สถานะภาษี (มี VAT / ไม่มี VAT / VAT รอตัด)', 'VAT status', 'total'),
      f('deferred_vat_amount', 'ภาษีรอตัด (ยังไม่ออกใบกำกับภาษี)', 'Deferred VAT (no tax invoice yet)', 'total', 'money'),
    ],

    // พิมพ์ได้เฉพาะที่โพสต์แล้ว (ใบรับเงินมัดจำออกเมื่อรับเงินจริง)
    listDocs: async (db, opts) => {
      const p = [opts.docIds];
      return withCurrency(db, (await db.query(`
          SELECT 'AR:' || t.id AS key, 'AR' AS module, t.id, d.doc_code, d.sys_doc_type, t.doc_no, ${ymdSql('t.doc_date')} AS doc_date, t.status,
                 t.customer_code, COALESCE(NULLIF(t.bill_to_name, ''), t.customer_name_th) AS customer_name,
                 COALESCE(NULLIF(t.bill_to_name, ''), NULLIF(c.customer_name_en, ''), t.customer_name_th) AS customer_name_en,
                 t.total_amount_fc::float AS total_amount, t.currency_code
            FROM ar_transaction t JOIN sa_module_document d ON d.id = t.doc_id
            LEFT JOIN ar_customer c ON c.id = t.customer_id
           WHERE t.doc_id = ANY($1::int[]) AND t.status = 'Posted' ${docCond(p, 't', 'AR', opts)}
           ORDER BY t.doc_date, t.doc_no${limitSql(opts.keys, opts.limit)}`, p)).rows);
    },

    loadDocs: async (db, keys) => {
      const arKeys = keys.filter(k => k.startsWith('AR:'));
      const out = await SALES_INVOICE.loadDocs(db, arKeys);
      const ids = arKeys.map(k => Number(k.split(':')[1])).filter(Boolean);
      if (!ids.length) return out;
      const heads = (await db.query(`
          SELECT t.id, t.exchange_rate::float AS rate, t.created_by, t.ref_so_id, t.ref_so_doc_no,
                 so.doc_no AS so_doc_no, ${ymdSql('so.doc_date')} AS so_doc_date,
                 (SELECT COALESCE(SUM(x.vat_amount_fc) FILTER (WHERE NOT COALESCE(x.is_deferred_vat, false)), 0) FROM ar_transaction_detail x WHERE x.header_id = t.id)::float AS vat_out,
                 (SELECT COALESCE(SUM(x.vat_amount_fc) FILTER (WHERE COALESCE(x.is_deferred_vat, false)), 0) FROM ar_transaction_detail x WHERE x.header_id = t.id)::float AS vat_pend
            FROM ar_transaction t
            LEFT JOIN so_transaction so ON so.id = t.ref_so_id
           WHERE t.id = ANY($1::int[])`, [ids])).rows;
      const pays = (await db.query(`SELECT p.*, ${ymdSql('p.payment_date')} AS pay_date, ${PAY_BANK_COLS} FROM ar_transaction_payment p ${PAY_BANK_JOIN}
           WHERE p.header_id = ANY($1::int[]) ORDER BY p.header_id, p.line_no, p.id`, [ids])).rows;
      const whts = (await db.query(`SELECT * FROM ar_transaction_wht WHERE header_id = ANY($1::int[]) ORDER BY header_id, line_no, id`, [ids])).rows;
      const creators = [...new Set(heads.map(x => s(x.created_by)).filter(Boolean))];
      const users = creators.length ? (await db.query(`SELECT id, user_name, first_name, last_name FROM sa_user
           WHERE user_name = ANY($1::text[]) OR id::text = ANY($1::text[])`, [creators])).rows : [];
      const userOf = (v) => { const u = users.find(x => x.user_name === v || String(x.id) === v); return u ? userDisplayName(u) : v; };

      for (const x of heads) {
        const d = out.get(`AR:${x.id}`);
        if (!d) continue;
        const soNo = s(x.so_doc_no) || s(x.ref_so_doc_no);
        const vatOut = round2(num(x.vat_out)), vatPend = round2(num(x.vat_pend));
        Object.assign(d.header, {
          so_doc_no: soNo || s(d.header.so_doc_no), so_doc_date: x.so_doc_date || d.header.so_doc_date || '',
          ref_doc_no: s(d.header.ref_doc_no) || soNo, ref_doc_date: d.header.ref_doc_date || x.so_doc_date || '',
          prepared_by: userOf(s(x.created_by)),
          vat_status: vatOut ? 'มี VAT' : (vatPend ? 'VAT รอตัด' : 'ไม่มี VAT'),
          deferred_vat_amount: vatPend,
          ...paymentFields({ pays: pays.filter(p => p.header_id === x.id), whts: whts.filter(w => w.header_id === x.id), rate: x.rate }),
        });
      }
      return out;
    },

    // ฟอร์มที่ควรใช้เมื่อพิมพ์จากหน้าเอกสาร (ประเภทเอกสารที่ตั้งฟอร์มไว้ยังชนะ)
    preferFormCode: async (db, id) => ((await docKinds(db, [`AR:${id}`])).get(`AR:${id}`) === 'TAX' ? FORM_TAX : FORM_NOTAX),

    // จำกัดฟอร์มตามภาษีของเอกสาร (user 2026-12-24): ใบที่มี VAT (ออกใบกำกับภาษีแล้ว) พิมพ์ได้เฉพาะฟอร์มใบกำกับภาษี
    // ใบที่ไม่มี VAT / VAT รอตัด พิมพ์ได้เฉพาะฟอร์มที่ไม่ใช่ใบกำกับภาษี — ฟอร์มใบกำกับภาษี = ชื่อมีคำว่า "ใบกำกับภาษี" / "Tax Invoice" หรือรหัสมี TAX
    formKind: (form) => (/ใบกำกับภาษี/.test(s(form.form_name_th)) || /tax\s*invoice/i.test(s(form.form_name_en)) || /TAX/i.test(s(form.form_code)) ? 'TAX' : 'NOTAX'),
    docKinds,
    kindLabel: { TAX: 'ใบรับเงินมัดจำที่มี VAT (ใบกำกับภาษี)', NOTAX: 'ใบรับเงินมัดจำที่ไม่มี VAT / VAT รอตัด' },
  };

  return { AR_DEPOSIT };
};
