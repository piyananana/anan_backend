// IM: นำเข้ายอดยกมาสินค้า (user 2027-01-02, project_import_review_2027_01) — ทั้ง flow ROLLBACK
//   ตรวจล็อตของสินค้าไม่ติดตามล็อต / Serial บังคับและรวมแถว / ลงทะเบียน im_serial / ถอยชุด AVG ระดับคลัง / ถอยแล้วลบซีเรียล
'use strict';
const OB = require('../../../controllers/im/imOpeningBalanceImportController');

const DATE = '2026-12-15';
const near = (a, b, e = 0.01) => Math.abs(Number(a) - Number(b)) < e;

// แผ่นงานจำลองแบบ readSheet (คอลัมน์ตามเทมเพลต)
const sheetOf = (rows) => {
  const keys = ['item_code', 'warehouse_code', 'location_code', 'lot_no', 'serial_no', 'qty', 'unit_cost'];
  return {
    rows: rows.map(r => keys.map(k => r[k] ?? '')),
    rowNums: rows.map((_, i) => i + 3),
    cell: (row, k) => { const i = keys.indexOf(k); return i < 0 ? '' : String(row[i] ?? '').trim(); },
    raw: () => '',
  };
};

module.exports = {
  name: 'นำเข้ายอดยกมาสินค้า: ล็อต / Serial / ถอยชุด AVG ระดับคลัง', module: 'IM',
  desc: 'ตรวจความถูกต้องของการนำเข้ายอดยกมาหลังปรับปรุง 2027-01-02',
  async run(t) {
    const wh = (await t.q(`SELECT id, warehouse_code FROM im_warehouse WHERE warehouse_code = 'W09'`))[0];
    const items = await t.q(`SELECT i.id, i.item_code FROM im_item i WHERE i.costing_method = 'AVG' AND i.item_type = 'STOCK' AND i.is_active
        AND NOT i.is_lot_tracked AND NOT EXISTS (SELECT 1 FROM im_stock_balance b WHERE b.item_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM im_transaction_detail d WHERE d.item_id = i.id) ORDER BY i.id LIMIT 2`);
    const [A, S] = items;
    let locA, locB;
    await t.step('เตรียม: ตำแหน่ง 2 ตำแหน่งในคลัง W09 + สินค้าคุม Serial (AVG)', async () => {
      t.expect(wh && A && S, 'ไม่พบคลัง/สินค้าทดสอบ');
      locA = (await t.q(`INSERT INTO im_location (warehouse_id, location_code, location_name, location_type, is_active, level) VALUES ($1,'OBT-A','OBT-A','BIN',TRUE,1) RETURNING id`, [wh.id]))[0].id;
      locB = (await t.q(`INSERT INTO im_location (warehouse_id, location_code, location_name, location_type, is_active, level) VALUES ($1,'OBT-B','OBT-B','BIN',TRUE,1) RETURNING id`, [wh.id]))[0].id;
      await t.q(`UPDATE im_item SET is_serial_tracked = TRUE WHERE id = $1`, [S.id]);
      return `${A.item_code} / ${S.item_code} (Serial)`;
    });

    await t.step('ตรวจไฟล์: ล็อตของสินค้าไม่ติดตามล็อต / Serial บังคับ / Serial ซ้ำ / รวมแถว Serial', async () => {
      const db = { query: (s, p) => t.q(s, p).then(rows => ({ rows })) };
      const r = await OB.validateRows(db, sheetOf([
        { item_code: A.item_code, warehouse_code: 'W09', location_code: 'OBT-A', lot_no: 'L1', qty: 1, unit_cost: 10 },
        { item_code: S.item_code, warehouse_code: 'W09', location_code: 'OBT-A', qty: 1, unit_cost: 50 },
        { item_code: S.item_code, warehouse_code: 'W09', location_code: 'OBT-A', serial_no: 'SN-T1', qty: 1, unit_cost: 50 },
        { item_code: S.item_code, warehouse_code: 'W09', location_code: 'OBT-A', serial_no: 'SN-T2', qty: 1, unit_cost: 60 },
        { item_code: S.item_code, warehouse_code: 'W09', location_code: 'OBT-A', serial_no: 'SN-T2', qty: 1, unit_cost: 60 },
      ]));
      const msgs = r.errors.flatMap(e => e.errors.map(x => x.message));
      t.expect(msgs.some(m => /ไม่ได้ติดตามล็อต/.test(m)), `ไม่เตือนล็อต: ${msgs.join(' | ')}`);
      t.expect(msgs.some(m => /ต้องระบุ Serial/.test(m)), `ไม่บังคับ Serial: ${msgs.join(' | ')}`);
      t.expect(msgs.some(m => /ซ้ำกับแถว/.test(m)), `ไม่จับ Serial ซ้ำ: ${msgs.join(' | ')}`);
      const s = r.data.find(x => x.item_id === S.id);
      t.expect(s && s.qty === 2 && s.serials.length === 2 && near(s.unit_cost, 55), `แถวรวม Serial ${JSON.stringify(s)}`);
      return `${r.errors.length} แถวผิด / แถวรวม Serial qty ${s.qty} ต้นทุน ${s.unit_cost}`;
    });

    let b1, b2;
    const row = (item, loc, code, qty, cost, extra = {}) => ({ item_id: item.id, item_code: item.item_code, warehouse_id: wh.id, warehouse_code: 'W09',
      location_id: loc, location_code: code, lot_no: null, serial_no: null, qty, unit_cost: cost, ...extra });
    await t.step('AVG: ชุด 1 ตำแหน่ง A 10@10, ชุด 2 ตำแหน่ง B 5@20 -> ต้นทุนคลัง 13.33', async () => {
      b1 = t.ok(await t.api.post('/api/im/im_opening_balance/import/confirm', { import_date: DATE, mode: 'add', rows: [row(A, locA, 'OBT-A', 10, 10)] }), 'batch 1');
      b2 = t.ok(await t.api.post('/api/im/im_opening_balance/import/confirm', { import_date: DATE, mode: 'add', rows: [row(A, locB, 'OBT-B', 5, 20)] }), 'batch 2');
      const w = (await t.q(`SELECT SUM(qty_on_hand)::float q, SUM(qty_on_hand * avg_unit_cost)::float v FROM im_stock_balance WHERE item_id = $1 AND warehouse_id = $2`, [A.id, wh.id]))[0];
      t.expect(near(w.q, 15) && near(w.v, 200), `คลัง qty ${w.q} มูลค่า ${w.v}`);
      return `${b1.batch_no}, ${b2.batch_no}: 15 ชิ้น มูลค่า 200`;
    });

    await t.step('ถอยชุด 2 -> คลังกลับเป็น 10 ชิ้น ต้นทุน 10 (เดิมถอยไม่ได้ / มูลค่าเพี้ยน)', async () => {
      t.ok(await t.api.put(`/api/im/im_opening_balance/batch/${b2.batch_id}/reverse`, { reason: 'test' }), 'reverse 2');
      const rows = await t.q(`SELECT location_id, qty_on_hand::float q, avg_unit_cost::float a FROM im_stock_balance WHERE item_id = $1 AND warehouse_id = $2 ORDER BY location_id`, [A.id, wh.id]);
      const a = rows.find(r => r.location_id === locA), b = rows.find(r => r.location_id === locB);
      t.expect(a && near(a.q, 10) && near(a.a, 10, 0.0001), `ตำแหน่ง A ${JSON.stringify(a)}`);
      t.expect(!b || near(b.q, 0), `ตำแหน่ง B ${JSON.stringify(b)}`);
      t.ok(await t.api.put(`/api/im/im_opening_balance/batch/${b1.batch_id}/reverse`, { reason: 'test' }), 'reverse 1');
      const left = (await t.q(`SELECT COALESCE(SUM(qty_on_hand), 0)::float q FROM im_stock_balance WHERE item_id = $1`, [A.id]))[0].q;
      t.expect(near(left, 0), `หลังถอยชุด 1 เหลือ ${left}`);
      return 'ตำแหน่ง A 10 @ 10.0000';
    });

    let b3;
    await t.step('Serial: ตั้งยอด SN-T1, SN-T2 -> ยอด 2 และทะเบียนซีเรียลอยู่ในคลัง', async () => {
      b3 = t.ok(await t.api.post('/api/im/im_opening_balance/import/confirm', { import_date: DATE, mode: 'add',
        rows: [row(S, locA, 'OBT-A', 2, 55, { serials: ['SN-T1', 'SN-T2'] })] }), 'serial batch');
      const s = await t.q(`SELECT serial_no, status, warehouse_id, location_id FROM im_serial WHERE item_id = $1 ORDER BY serial_no`, [S.id]);
      t.expect(s.length === 2 && s.every(x => x.status === 'IN_STOCK' && x.warehouse_id === wh.id && x.location_id === locA), JSON.stringify(s));
      const bad = await t.api.post('/api/im/im_opening_balance/import/confirm', { import_date: DATE, mode: 'add',
        rows: [row(S, locB, 'OBT-B', 1, 55, { serials: ['SN-T1'] })] });
      t.expect(bad.status === 400 && /อยู่ในคลังแล้ว/.test(bad.body.message || ''), `Serial ซ้ำกับที่อยู่ในคลัง HTTP ${bad.status} ${JSON.stringify(bad.body)}`);
      const rep = await t.api.post('/api/im/im_opening_balance/import/confirm', { import_date: DATE, mode: 'replace',
        rows: [row(S, locA, 'OBT-A', 1, 55, { serials: ['SN-T9'] })] });
      t.expect(rep.status === 400 && /ทับยอดเดิมไม่ได้/.test(rep.body.message || ''), `ทับยอดสินค้า Serial HTTP ${rep.status} ${JSON.stringify(rep.body)}`);
      const mism = await t.api.post('/api/im/im_opening_balance/import/confirm', { import_date: DATE, mode: 'add',
        rows: [row(S, locB, 'OBT-B', 3, 55, { serials: ['SN-T7'] })] });
      t.expect(mism.status === 400 && /ไม่เท่ากับจำนวน Serial/.test(mism.body.message || ''), `จำนวนไม่เท่า Serial HTTP ${mism.status}`);
      return `${b3.batch_no}: ${s.map(x => x.serial_no).join(', ')}`;
    });

    await t.step('ถอยชุด Serial -> ทะเบียนซีเรียลถูกลบ ยอดเป็น 0', async () => {
      t.ok(await t.api.put(`/api/im/im_opening_balance/batch/${b3.batch_id}/reverse`, { reason: 'test' }), 'reverse serial');
      const s = await t.q(`SELECT count(*)::int n FROM im_serial WHERE item_id = $1`, [S.id]);
      const q = (await t.q(`SELECT COALESCE(SUM(qty_on_hand), 0)::float q FROM im_stock_balance WHERE item_id = $1`, [S.id]))[0].q;
      t.expect(s[0].n === 0 && near(q, 0), `ซีเรียลเหลือ ${s[0].n}, ยอด ${q}`);
    });
  },
};
