// นำเข้าหมวดสินค้า / หน่วยนับ (ใหม่ 2027-01-02) + ตรวจขั้นตรวจไฟล์ของผังบัญชี — ทั้ง flow ROLLBACK (ไฟล์ Excel สร้างในหน่วยความจำ)
'use strict';
const XLSX = require('xlsx');

const book = (sheets) => {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

module.exports = {
  name: 'นำเข้าหมวดสินค้า / หน่วยนับ + ขั้นตรวจผังบัญชี', module: 'IM',
  desc: 'template, validate, confirm ของหน้าจอนำเข้าใหม่ และแถวคำอธิบาย/ป้ายหัวบัญชีของผังบัญชี',
  async run(t) {
    const acc = (await t.q(`SELECT account_code FROM gl_account WHERE is_active AND is_normal_account ORDER BY account_code LIMIT 1`))[0].account_code;
    const hdrAcc = (await t.q(`SELECT account_code FROM gl_account WHERE is_active AND NOT is_normal_account ORDER BY account_code LIMIT 1`))[0].account_code;

    await t.step('หมวดสินค้า: template + ตรวจไฟล์ (แม่ต้องเป็น HEADER, HEADER ไม่มีบัญชี, บัญชีหัวบัญชีใช้ไม่ได้)', async () => {
      const tpl = t.ok(await t.api.get('/api/im/im_master_import/item_category/template'), 'template');
      t.expect(tpl.sheets[0].columns.every(c => c.label_en), 'มีคอลัมน์ที่ไม่มีป้ายอังกฤษ');
      const keys = tpl.sheets[0].columns.map(c => c.key);
      const row = (o) => keys.map(k => o[k] ?? '');
      const r = t.ok(await t.api.upload('/api/im/im_master_import/item_category/validate', book([['หมวดสินค้า', [keys, keys.map(k => `(${k})`),
        row({ category_code: 'SYSH', category_type: 'HEADER', category_name_th: 'หัวกลุ่มทดสอบ' }),
        row({ category_code: 'SYSC1', parent_code: 'SYSH', category_type: 'CATEGORY', category_name_th: 'หมวดทดสอบ 1', inventory_account_code: acc }),
        row({ category_code: 'SYSC2', parent_code: 'SYSC1', category_type: 'CATEGORY', category_name_th: 'หมวดใต้หมวด' }),
        row({ category_code: 'SYSH2', category_type: 'HEADER', category_name_th: 'หัวกลุ่มมีบัญชี', cogs_account_code: acc }),
        row({ category_code: 'SYSC3', parent_code: 'SYSH', category_type: 'CATEGORY', category_name_th: 'บัญชีหัว', revenue_account_code: hdrAcc }),
      ]]])), 'validate');
      const msgs = r.errors.flatMap(e => e.errors.map(x => x.message)).join(' | ');
      t.expect(r.data.length === 2, `พร้อมนำเข้า ${r.data.length} (ควร 2) — ${msgs}`);
      t.expect(/ต้องเป็นชนิด HEADER/.test(msgs) && /ไม่ใช้/.test(msgs) && /หัวบัญชี/.test(msgs), msgs);
      const c = t.ok(await t.api.post('/api/im/im_master_import/item_category/confirm', { rows: r.data }), 'confirm');
      const got = await t.q(`SELECT c.category_code, c.level, p.category_code parent FROM im_item_category c LEFT JOIN im_item_category p ON p.id = c.parent_id WHERE c.category_code IN ('SYSH','SYSC1') ORDER BY 1`);
      t.expect(c.imported === 2 && got.length === 2 && got.find(x => x.category_code === 'SYSC1').parent === 'SYSH' && got.find(x => x.category_code === 'SYSC1').level === 2, JSON.stringify({ c, got }));
      return `นำเข้า ${c.imported} / ผิด ${r.errors.length}`;
    });

    await t.step('หน่วยนับ: หน่วย + อัตราแปลง (คนละประเภทแปลงไม่ได้, อ้างหน่วยในไฟล์ได้)', async () => {
      const tpl = t.ok(await t.api.get('/api/im/im_master_import/uom/template'), 'template');
      const [u, c] = tpl.sheets;
      const uk = u.columns.map(x => x.key), ck = c.columns.map(x => x.key);
      const r = t.ok(await t.api.upload('/api/im/im_master_import/uom/validate', book([
        [u.name, [uk, ['SYSDZ', 'โหลทดสอบ', 'Test dozen', 'COUNT', '0', 'Y'], ['SYSPC', 'ชิ้นทดสอบ', 'Test piece', 'COUNT', '0', 'Y'], ['SYSKG', 'กก.ทดสอบ', '', 'WEIGHT', '3', 'Y'], ['SYSBAD', 'ผิด', '', 'COUNT', '9', '']]],
        [c.name, [ck, ['SYSDZ', 'SYSPC', '12'], ['SYSDZ', 'SYSKG', '1']]],
      ])), 'validate');
      const msgs = r.errors.flatMap(e => e.errors.map(x => x.message)).join(' | ');
      t.expect(r.data.filter(x => x.sheet === 'uoms').length === 3 && r.data.filter(x => x.sheet === 'conversions').length === 1, `data ${JSON.stringify(r.data)} — ${msgs}`);
      t.expect(/ทศนิยม/.test(msgs) && /คนละประเภท/.test(msgs), msgs);
      const cf = t.ok(await t.api.post('/api/im/im_master_import/uom/confirm', { rows: r.data }), 'confirm');
      const conv = (await t.q(`SELECT c.conversion_factor::float f FROM im_uom_standard_conversion c JOIN im_uom a ON a.id = c.from_uom_id JOIN im_uom b ON b.id = c.to_uom_id WHERE a.uom_code = 'SYSDZ' AND b.uom_code = 'SYSPC'`))[0];
      t.expect(cf.imported === 4 && conv && conv.f === 12, JSON.stringify({ cf, conv }));
      return `นำเข้า ${cf.imported}`;
    });

    await t.step('ผังบัญชี: แถวคำอธิบายของเทมเพลตไม่ถูกอ่านเป็นข้อมูล / ไม่มีชื่ออังกฤษ = ผิด / บัญชีแม่ต้องเป็นหัวบัญชี', async () => {
      const tpl = t.ok(await t.api.get('/api/gl/gl_account/import/template'), 'template');
      const cols = tpl.sheet.columns.map(c => c.key);
      const row = (o) => cols.map(k => o[k] ?? '');
      const r = t.ok(await t.api.upload('/api/gl/gl_account/import/validate', book([['ผังบัญชี', [cols, cols.map(k => `(${k})`),
        row({ account_code: 'SYSA1', account_name_thai: 'ทดสอบ', account_type: 'ASSET', normal_balance: 'DR' }),
        row({ account_code: 'SYSA2', account_name_thai: 'ทดสอบ 2', account_name_eng: 'Test 2', account_type: 'ASSET', normal_balance: 'DR', parent_account_code: acc }),
        row({ account_code: 'SYSA3', account_name_thai: 'ทดสอบ 3', account_name_eng: 'Test 3', account_type: 'ASSET', normal_balance: 'DR', dim_required_types: '' }),
      ]]])), 'validate');
      const msgs = r.errors.flatMap(e => e.errors.map(x => x.message)).join(' | ');
      t.expect(r.errors.length === 2 && r.data.length === 1, `ผิด ${r.errors.length} ผ่าน ${r.data.length} — ${msgs}`);
      t.expect(/อังกฤษ/.test(msgs) && /ต้องเป็นหัวบัญชี/.test(msgs), msgs);
      return msgs;
    });
  },
};
