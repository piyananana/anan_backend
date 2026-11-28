// utils/cmBankFile.js — สร้างไฟล์โอนเงินตามรูปแบบที่บันทึกในหน้า "สร้างรูปแบบไฟล์โอนเงินผ่านธนาคาร" (user 2026-11-28)
// เดิมหน้าสร้างไฟล์อ่านคอลัมน์ด้วยชื่อ field/header/width แต่หน้ารูปแบบบันทึกเป็น field_code/column_label/length/...
// ทำให้ไฟล์ออกมาเป็นคอลัมน์ว่าง — ใช้ตัวสร้างนี้ทั้งตอนสร้างไฟล์จริงและตัวอย่างไฟล์ในหน้ารูปแบบ
//
// คอลัมน์: { field_code, column_label, length, align 'L'|'R', pad_char, date_format, decimal_places, constant_value }
//   ตัวคั่นว่าง = ความกว้างคงที่: ตัด/เติมให้ครบความยาวตามชิดและตัวเติม, จำนวนเงินไม่มีจุดทศนิยม (เช่น 186400.00 → 18640000)
//   มีตัวคั่น: ไม่เติมความยาว, จำนวนเงินมีจุดทศนิยม, ตัวคั่น "\t" = แท็บ, CSV ใส่เครื่องหมายคำพูดเมื่อจำเป็น
// ข้อมูลผู้รับเงิน (บัญชีธนาคาร): บัญชีในใบอนุมัติจ่ายถ้ามาจากใบอนุมัติจ่าย ไม่งั้นบัญชีหลักของผู้ขาย
const { ymd } = require('./dateUtil');

const DATE_FORMATS = ['YYYYMMDD', 'DDMMYYYY', 'MMDDYYYY', 'DD/MM/YYYY', 'YYYY-MM-DD', 'YYYYMM'];

const fmtDate = (v, f) => {
    if (!v) return '';
    const s = typeof v === 'string' ? v.slice(0, 10) : ymd(v);
    const [y, m, d] = s.split('-');
    switch (f || 'YYYYMMDD') {
        case 'DDMMYYYY': return `${d}${m}${y}`;
        case 'MMDDYYYY': return `${m}${d}${y}`;
        case 'DD/MM/YYYY': return `${d}/${m}/${y}`;
        case 'YYYY-MM-DD': return `${y}-${m}-${d}`;
        case 'YYYYMM': return `${y}${m}`;
        default: return `${y}${m}${d}`;
    }
};

const fmtAmount = (v, dp, fixed) => {
    const n = Number(v) || 0;
    const places = Number.isInteger(Number(dp)) ? Number(dp) : 2;
    const s = Math.abs(n).toFixed(places);
    const out = fixed ? s.replace('.', '') : s;
    return n < 0 ? `-${out}` : out;
};

const digitsOnly = (v) => String(v || '').replace(/[\s-]/g, '');

// ค่าของแต่ละฟิลด์ (ชื่อฟิลด์ตามหน้ารูปแบบ + ชื่อเดิมของหน้าสร้างไฟล์เพื่อรองรับรูปแบบเก่า)
const fieldValue = (col, p, i, fixed) => {
    switch (col.field_code || col.field || '') {
        case 'payment_date': return fmtDate(p.payment_date, col.date_format);
        case 'amount': case 'amount_lc': return fmtAmount(p.amount, col.decimal_places, fixed);
        case 'currency': case 'currency_code': return p.currency_code || '';
        case 'vendor_code': return p.payee_code || '';
        case 'vendor_name': case 'payee_name_th': return p.payee_name_th || '';
        case 'vendor_tax_id': return p.payee_tax_id || '';
        case 'bank_code': return p.payee_bank_code || '';
        case 'bank_branch_code': return p.payee_bank_branch || '';
        case 'account_number': case 'payee_bank_account_no': return digitsOnly(p.payee_account_number);
        case 'account_name': return p.payee_account_name || p.payee_name_th || '';
        case 'reference': return p.remark || p.ap_doc_no || '';
        case 'doc_number': case 'ap_doc_no': return p.ap_doc_no || '';
        case 'sequence': return String(i + 1);
        case 'company_code': return p.company_tax_id || '';
        case 'branch_code': return p.branch_code || '';
        case 'bank_own_account_no': return digitsOnly(p.bank_own_account_no);
        case 'check_no': return p.check_no || '';
        case 'check_date': return fmtDate(p.check_date, col.date_format);
        case 'constant': return col.constant_value || '';
        default: return '';
    }
};

const fit = (val, col) => {
    const len = Number(col.length) > 0 ? Number(col.length) : 0;
    if (!len) return val;
    const pad = (col.pad_char || ' ').charAt(0) || ' ';
    const s = String(val);
    if (s.length >= len) return (col.align === 'R') ? s.slice(s.length - len) : s.slice(0, len);
    return col.align === 'R' ? s.padStart(len, pad) : s.padEnd(len, pad);
};

const delimOf = (fmt) => {
    const d = fmt.delimiter == null ? '' : String(fmt.delimiter);
    return d === '\\t' ? '\t' : d;
};

const quote = (v, d) => (d === ',' && /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** fmt = แถว cm_bank_file_format (columns เป็น array หรือ JSON), rows = รายการจ่ายที่เตรียมข้อมูลแล้ว (enrichPayments) */
const renderBankFile = (fmt, rows) => {
    const columns = Array.isArray(fmt.columns) ? fmt.columns : JSON.parse(fmt.columns || '[]');
    const d = delimOf(fmt);
    const fixed = d === '';
    const lines = [];
    if (fmt.has_header) {
        const parts = columns.map((c) => c.column_label || c.header || c.field_code || c.field || '');
        lines.push(fixed ? parts.map((v, i) => fit(v, { ...columns[i], align: 'L', pad_char: ' ' })).join('') : parts.map((v) => quote(v, d)).join(d));
    }
    rows.forEach((p, i) => {
        const parts = columns.map((c) => fieldValue(c, p, i, fixed));
        lines.push(fixed ? parts.map((v, j) => fit(v, columns[j])).join('') : parts.map((v) => quote(v, d)).join(d));
    });
    if (fmt.has_footer) {
        const total = rows.reduce((s, p) => s + (Number(p.amount) || 0), 0);
        const sep = fixed ? ' ' : d;
        lines.push(['TOTAL', rows.length, total.toFixed(2)].join(sep));
    }
    return lines;
};

// เตรียมข้อมูลของรายการจ่าย (cm_payment) สำหรับสร้างไฟล์: ผู้รับเงิน บัญชีรับโอน ธนาคาร บริษัท
const enrichPayments = async (db, ids, baseCode) => {
    const has = async (t) => (await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`])).rows[0].ok;
    const vb = await has('ap_vendor_bank_account');
    const rd = await has('ap_payment_run_detail');
    const company = (await has('sa_company'))
        ? (await db.query(`SELECT tax_id_number FROM sa_company ORDER BY id LIMIT 1`)).rows[0] : null;
    const rows = (await db.query(`
        SELECT p.*,
               ba.account_number AS bank_own_account_no, br.branch_code,
               v.tax_id AS payee_tax_id,
               COALESCE(${rd ? 'rdx.bank_name' : 'NULL'}, ${vb ? 'vbx.bank_name' : 'NULL'}) AS payee_bank_name,
               COALESCE(${rd ? 'rdx.bank_branch_name' : 'NULL'}, ${vb ? 'vbx.branch_name' : 'NULL'}) AS payee_bank_branch,
               COALESCE(${rd ? 'rdx.account_number' : 'NULL'}, ${vb ? 'vbx.account_number' : 'NULL'}) AS payee_account_number,
               COALESCE(${rd ? 'rdx.account_name' : 'NULL'}, ${vb ? 'vbx.account_name' : 'NULL'}) AS payee_account_name
          FROM cm_payment p
          LEFT JOIN cm_bank_account ba ON ba.id = p.bank_account_id
          LEFT JOIN cd_branch br ON br.id = ba.branch_id
          LEFT JOIN ap_vendor v ON p.payee_type = 'VENDOR' AND v.id = p.payee_id
          ${rd ? `LEFT JOIN LATERAL (SELECT d.bank_name, d.bank_branch_name, d.account_number, d.account_name
                     FROM ap_payment_run_detail d WHERE d.run_id = p.ap_payment_run_id AND d.vendor_id = p.payee_id
                      AND COALESCE(d.account_number,'') <> '' LIMIT 1) rdx ON p.ap_payment_run_id IS NOT NULL` : ''}
          ${vb ? `LEFT JOIN LATERAL (SELECT b.bank_name, b.branch_name, b.account_number, b.account_name
                     FROM ap_vendor_bank_account b WHERE b.vendor_id = v.id
                    ORDER BY b.is_default DESC NULLS LAST, b.id LIMIT 1) vbx ON TRUE` : ''}
         WHERE p.id = ANY($1::int[])
         ORDER BY p.payment_date, p.id`, [ids])).rows;
    // รหัสธนาคารของผู้รับ: จับคู่ชื่อธนาคารที่ผู้ขายกรอกกับ cd_bank (รหัส / ชื่อย่อ / ชื่อไทย / ชื่ออังกฤษ)
    const banks = (await has('cd_bank')) ? (await db.query(`SELECT bank_code, short_name, bank_name_thai, bank_name_eng FROM cd_bank`)).rows : [];
    const norm = (s) => String(s || '').trim().toLowerCase();
    const bankCodeOf = (name) => {
        const n = norm(name);
        if (!n) return '';
        const hit = banks.find((b) => [b.bank_code, b.short_name, b.bank_name_thai, b.bank_name_eng].some((x) => norm(x) === n))
            || banks.find((b) => norm(b.bank_name_thai).includes(n) || (n.length > 3 && n.includes(norm(b.bank_name_thai).replace(/ จำกัด.*$/, ''))));
        return hit ? hit.bank_code : '';
    };
    return rows.map((p) => {
        const fc = p.currency_code && p.currency_code !== baseCode && p.amount_fc != null;
        return {
            ...p,
            currency_code: p.currency_code || baseCode,
            amount: Number(fc ? p.amount_fc : p.amount_lc) || 0,
            payee_bank_code: bankCodeOf(p.payee_bank_name),
            company_tax_id: company?.tax_id_number || '',
        };
    });
};

// ข้อมูลตัวอย่างของหน้ารูปแบบไฟล์ (ไม่ใช่ข้อมูลจริง)
const SAMPLE_ROWS = (baseCode) => [
    { payment_date: ymd(new Date()), amount: 186400, currency_code: baseCode, payee_code: 'V00021', payee_name_th: 'บริษัท ตัวอย่างการค้า จำกัด',
      payee_tax_id: '0105551234567', payee_bank_code: 'KBANK', payee_bank_branch: '', payee_account_number: '123-4-56789-0',
      payee_account_name: 'บจ. ตัวอย่างการค้า', ap_doc_no: 'PPY2611-0027', remark: '', company_tax_id: '0105500000000',
      branch_code: 'HQ', bank_own_account_no: '001-3-24438-9', check_no: '', check_date: null },
    { payment_date: ymd(new Date()), amount: 96400, currency_code: baseCode, payee_code: 'V00008', payee_name_th: 'บริษัท สยามตัวอย่าง จำกัด',
      payee_tax_id: '0105549876543', payee_bank_code: 'BBL', payee_bank_branch: '', payee_account_number: '012-3-45678-9',
      payee_account_name: 'บจ. สยามตัวอย่าง', ap_doc_no: 'PPY2611-0031', remark: '', company_tax_id: '0105500000000',
      branch_code: 'HQ', bank_own_account_no: '001-3-24438-9', check_no: '', check_date: null },
];

module.exports = { renderBankFile, enrichPayments, SAMPLE_ROWS, DATE_FORMATS };
