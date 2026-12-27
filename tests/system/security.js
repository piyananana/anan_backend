// tests/system/security.js — ทดสอบการล็อกอิน (JWT + session) และสิทธิ์ตามเมนู ผ่าน middleware จริง (ROLLBACK ทั้งหมด)
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('./harness');
const jwt = require(path.join(H.ROOT, 'node_modules', 'jsonwebtoken'));
const express = require(path.join(H.ROOT, 'node_modules', 'express'));

(async () => {
  const db = await H.openDb();
  const { authMiddleware } = require(path.join(H.ROOT, 'middlewares', 'authMiddleware'));
  const perm = require(path.join(H.ROOT, 'middlewares', 'permMiddleware'));
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { if (req.header('X-Database-Name')) req.dbPool = db.fake; next(); });
  app.use(authMiddleware);
  app.use(perm.permMiddleware);
  for (const m of ['cd', 'gl', 'ar', 'vt', 'ap', 'cm', 'im', 'po', 'so', 'mo', 'sa']) { const r = require(path.join(H.ROOT, 'routes', m)); perm.register(`/api/${m}`, r); app.use(`/api/${m}`, r); }
  app.use((err, req, res, next) => res.status(500).json({ message: err.message }));
  const { server, base } = await H.listen(app);
  const call = async (method, url, { token, dbName = H.DB, body } = {}) => {
    const h = { 'Content-Type': 'application/json' };
    if (dbName) h['X-Database-Name'] = dbName;
    if (token) h.Authorization = `Bearer ${token}`;
    const r = await fetch(base + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    let b = null; try { b = await r.json(); } catch {}
    return { status: r.status, body: b };
  };
  const out = [];
  const check = async (name, fn) => {
    try { const d = await fn(); out.push({ name, result: 'pass', detail: d || '' }); }
    catch (e) { out.push({ name, result: 'fail', detail: e.message }); }
  };
  const expectStatus = (r, s) => { if (r.status !== s) throw new Error(`ได้ HTTP ${r.status} (คาด ${s}) ${JSON.stringify(r.body).slice(0, 160)}`); return `HTTP ${r.status}${r.body?.code ? ' ' + r.body.code : ''}`; };
  const secret = process.env.JWT_SECRET;

  await check('ไม่มี token → 401', async () => expectStatus(await call('GET', '/api/gl/gl_account'), 401));
  await check('token ปลอม (ลายเซ็นผิด) → 401', async () => expectStatus(await call('GET', '/api/gl/gl_account', { token: jwt.sign({ id: 1, userName: 'sys01' }, 'wrong-secret') }), 401));
  await check('token หมดอายุ → 401', async () => expectStatus(await call('GET', '/api/gl/gl_account', { token: jwt.sign({ id: 1, userName: 'sys01', exp: Math.floor(Date.now() / 1000) - 60 }, secret) }), 401));
  await check('token ที่ไม่ใช่ session ปัจจุบัน (ถูกล็อกอินซ้อน) → 401', async () => expectStatus(await call('GET', '/api/gl/gl_account', { token: jwt.sign({ id: 1, userName: 'sys01', dbName: H.DB, n: Math.random() }, secret) }), 401));
  await check('token ของฐานข้อมูลอื่น → 401', async () => expectStatus(await call('GET', '/api/gl/gl_account', { token: jwt.sign({ id: 1, userName: 'sys01', dbName: 'otherdb' }, secret) }), 401));
  await check('ไม่ระบุฐานข้อมูล → 401', async () => expectStatus(await call('GET', '/api/gl/gl_account', { dbName: null, token: jwt.sign({ id: 1 }, secret) }), 401));
  await check('หน้าล็อกอินเรียกรายชื่อฐานข้อมูลได้โดยไม่ต้องล็อกอิน', async () => { const r = await call('GET', '/api/sa/databases', { dbName: null }); if (r.status >= 500 || r.status === 401) throw new Error(`HTTP ${r.status}`); return `HTTP ${r.status}`; });

  // ผู้ใช้ทดสอบที่ไม่มีสิทธิ์เมนูใดเลย + โหมด enforce (ทั้งหมดใน transaction ที่ rollback)
  const u = (await db.raw(`INSERT INTO sa_user (user_name, password_hash, user_type, status, first_name, last_name) VALUES ('systest_noperm', 'x', 'user', 'active', 'sys', 'test') RETURNING id`)).rows[0];
  const tok = jwt.sign({ id: u.id, userName: 'systest_noperm', userType: 'user', dbName: H.DB }, secret, { expiresIn: '10m' });
  await db.raw(`INSERT INTO sa_user_session (user_id, session_token) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET session_token = EXCLUDED.session_token`, [u.id, tok]);
  await perm.ensurePermSchema(db.fake);
  await db.raw(`INSERT INTO sa_perm_setting (id, mode) VALUES (1, 'enforce') ON CONFLICT (id) DO UPDATE SET mode = 'enforce'`);
  perm.clearDb(H.DB);

  await check('ผู้ใช้ที่ล็อกอินถูกต้องอ่านข้อมูลทั่วไปได้ (GET)', async () => expectStatus(await call('GET', '/api/gl/gl_account', { token: tok }), 200));
  await check('ผู้ใช้ไม่มีสิทธิ์ บันทึกสมุดรายวัน → 403 (โหมด enforce)', async () => expectStatus(await call('POST', '/api/gl/gl_entry', { token: tok, body: { header: {}, details: [] } }), 403));
  await check('ผู้ใช้ไม่มีสิทธิ์ แก้ผู้ใช้อื่น → 403', async () => expectStatus(await call('PUT', '/api/sa/sa_user/1', { token: tok, body: { user_type: 'developer' } }), 403));
  await check('ผู้ใช้ไม่มีสิทธิ์ ลบใบตั้งหนี้ → 403', async () => expectStatus(await call('DELETE', '/api/ap/ap_transaction/1', { token: tok }), 403));
  await check('ผู้ใช้ไม่มีสิทธิ์ อ่านข้อมูลอ่อนไหว (SENSITIVE_GET) → 403', async () => {
    const { SENSITIVE_GET } = require(path.join(H.ROOT, 'config', 'permRules'));
    const key = Object.keys(SENSITIVE_GET).find(k => !k.includes(':'));
    if (!key) return 'ไม่มีเส้นอ่อนไหวที่ไม่มีพารามิเตอร์';
    const url = key.split(' ')[1];
    return `${url} ` + expectStatus(await call('GET', url, { token: tok }), 403);
  });
  await check('ถูกปฏิเสธแล้วมีบันทึกใน sa_perm_denial_log', async () => {
    await new Promise(r => setTimeout(r, 300));
    const n = (await db.raw(`SELECT COUNT(*)::int n FROM sa_perm_denial_log WHERE user_id = $1`, [u.id])).rows[0].n;
    if (n < 3) throw new Error(`พบ ${n} รายการ`); return `${n} รายการ`;
  });
  await check('ปลอม created_by ในข้อมูลที่ส่ง ระบบใช้ผู้ใช้จาก token', async () => {
    const { _stampBody } = require(path.join(H.ROOT, 'middlewares', 'authMiddleware'));
    const b = { created_by: 'sys01', updated_by: 1 }; _stampBody(b, { id: 99, userName: 'me' });
    if (b.created_by !== 'me' || b.updated_by !== 99) throw new Error(JSON.stringify(b)); return 'created_by → me, updated_by → 99';
  });
  // ค่าที่ส่งเข้าช่องค้นหา (ทดสอบ SQL injection แบบพื้นฐาน)
  const inj = encodeURIComponent(`' OR '1'='1' --`);
  for (const u2 of ['/api/ar/ar_customer', '/api/ap/ap_vendor', '/api/im/im_item', '/api/gl/gl_entry', '/api/ar/ar_transaction', '/api/ap/ap_transaction']) {
    await check(`ช่องค้นหา ${u2} ไม่พังเมื่อใส่อักขระพิเศษ`, async () => {
      const r = await call('GET', `${u2}?search=${inj}&q=${inj}&keyword=${inj}&doc_no=${inj}`, { token: tok });
      if (r.status >= 500) throw new Error(`HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
      return `HTTP ${r.status}`;
    });
  }
  // โหมด log (ค่าเริ่มต้นของ anandev) = ไม่บล็อก
  const realMode = (await db.raw(`SELECT mode FROM sa_perm_setting WHERE id=1`)).rows[0]?.mode;
  server.close();
  await db.close();
  fs.writeFileSync(path.join(__dirname, 'results', 'security.json'), JSON.stringify({ checks: out }, null, 1));
  for (const x of out) console.log(x.result.padEnd(5), x.name, '—', x.detail);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
