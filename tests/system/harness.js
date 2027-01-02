// tests/system/harness.js — ตัวช่วยทดสอบทั้งระบบบนฐานข้อมูลจริงแบบไม่เขียนข้อมูลถาวร
// - ทุกคำสั่งวิ่งบน connection เดียวใน transaction นอกสุด และ ROLLBACK ตอนจบเสมอ
// - pool.query แต่ละครั้งห่อด้วย SAVEPOINT (เลียนแบบ autocommit: คำสั่งที่ error ไม่ทำให้คำสั่งถัดไปพัง)
// - client.connect(): BEGIN/COMMIT/ROLLBACK -> SAVEPOINT/RELEASE/ROLLBACK TO
// - ทุกการเรียกเข้าคิวเดียว (กัน SAVEPOINT ซ้อนสลับกันเมื่อ controller ใช้ Promise.all)
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
require(path.join(ROOT, 'node_modules', 'dotenv')).config({ path: path.join(ROOT, '.env') });
const { Pool } = require(path.join(ROOT, 'node_modules', 'pg'));
const express = require(path.join(ROOT, 'node_modules', 'express'));

const DB = process.env.SYSTEST_DB || 'anandev';

async function openDb() {
  const pool = new Pool({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: DB, max: 1 });
  const c = await pool.connect();
  await c.query('BEGIN');
  await c.query(`SET LOCAL lock_timeout = '8s'`);
  await c.query(`SET LOCAL statement_timeout = '60s'`);
  let q = Promise.resolve();
  const run = (fn) => { const p = q.then(fn, fn); q = p.catch(() => {}); return p; };
  let sp = 0;
  const stats = { queries: 0, errors: 0 };
  const autoQuery = (sql, params) => run(async () => {
    const name = `aq${++sp}`;
    stats.queries++;
    await c.query(`SAVEPOINT ${name}`);
    try {
      const r = await c.query(sql, params);
      await c.query(`RELEASE SAVEPOINT ${name}`);
      return r;
    } catch (e) {
      stats.errors++;
      await c.query(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => {});
      await c.query(`RELEASE SAVEPOINT ${name}`).catch(() => {});
      throw e;
    }
  });
  const fake = {
    options: { database: DB + '_systest' },
    totalCount: 1, idleCount: 1, waitingCount: 0,
    query: (sql, params) => (typeof sql === 'object' && sql.text ? autoQuery(sql.text, sql.values) : autoQuery(sql, params)),
    connect: async () => {
      const stack = [];
      const client = {
        query: (sql, params) => {
          const text = typeof sql === 'object' && sql.text ? sql.text : sql;
          const vals = typeof sql === 'object' && sql.text ? sql.values : params;
          const t = typeof text === 'string' ? text.trim().replace(/;$/, '').toUpperCase() : '';
          if (t === 'BEGIN' || t.startsWith('BEGIN ') || t === 'START TRANSACTION') {
            return run(async () => { const n = `tx${++sp}`; stack.push(n); await c.query(`SAVEPOINT ${n}`); return { rows: [], rowCount: 0 }; });
          }
          if (t === 'COMMIT' || t === 'END') {
            return run(async () => { const n = stack.pop(); if (n) await c.query(`RELEASE SAVEPOINT ${n}`); return { rows: [], rowCount: 0 }; });
          }
          if (t === 'ROLLBACK') {
            return run(async () => { const n = stack.pop(); if (n) { await c.query(`ROLLBACK TO SAVEPOINT ${n}`); await c.query(`RELEASE SAVEPOINT ${n}`); } return { rows: [], rowCount: 0 }; });
          }
          if (!stack.length) return autoQuery(text, vals);
          return run(() => { stats.queries++; return c.query(text, vals); }).catch(e => { stats.errors++; throw e; });
        },
        release() {
          // คืน client ทั้งที่ transaction ค้าง = ยกเลิก (เหมือน pg ปิด connection)
          while (stack.length) { const n = stack.pop(); run(async () => { await c.query(`ROLLBACK TO SAVEPOINT ${n}`).catch(() => {}); await c.query(`RELEASE SAVEPOINT ${n}`).catch(() => {}); }); }
        },
        on() {}, removeListener() {},
      };
      return client;
    },
    on() {}, end: async () => {},
  };
  // ส่วนย่อยที่ต้องการแยกผล: savepoint ชื่อ แล้วย้อนกลับทั้งหมดหลังจบ
  const isolate = async (fn) => {
    const n = await run(async () => { const n = `iso${++sp}`; await c.query(`SAVEPOINT ${n}`); return n; });
    try { return await fn(); } finally {
      await run(async () => { await c.query(`ROLLBACK TO SAVEPOINT ${n}`).catch(() => {}); await c.query(`RELEASE SAVEPOINT ${n}`).catch(() => {}); });
    }
  };
  const close = async () => { await run(() => c.query('ROLLBACK')); c.release(); await pool.end(); };
  return { fake, raw: (sql, p) => autoQuery(sql, p), isolate, close, stats };
}

// แอป express แบบเดียวกับ index.js แต่ใช้ pool ปลอม + ผู้ใช้ที่กำหนด (ไม่ผ่าน JWT)
const { _stampBody: stampBody } = require(path.join(ROOT, 'middlewares', 'authMiddleware'));
const permRegistered = new Set(); // permMiddleware.register ครั้งเดียวต่อ process (router เป็น singleton)
function buildApp(fake, user = { id: 1, userName: 'sys01', userType: 'developer' }, { perm = false } = {}) {
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use((req, res, next) => {
    req.dbPool = fake;
    req.authUser = user; req.userId = user.id;
    req.headers['userid'] = String(user.id);
    req.headers['username'] = user.userName;
    req.headers['x-database-name'] = DB;
    stampBody(req.body, user); // เหมือน authMiddleware: created_by/updated_by มาจากผู้ใช้ที่ล็อกอิน
    next();
  });
  const mods = ['cd', 'gl', 'ar', 'vt', 'ap', 'cm', 'im', 'po', 'so', 'mo', 'sa'];
  const routers = [];
  // perm: ใส่ permMiddleware แบบ index.js (จำลองโหมด enforce — ดู run_flows SYSTEST_PERM)
  const P = perm ? require(path.join(ROOT, 'middlewares', 'permMiddleware')) : null;
  if (P) app.use(P.permMiddleware);
  for (const m of mods) { const r = require(path.join(ROOT, 'routes', m)); routers.push({ mount: `/api/${m}`, router: r }); if (P && !permRegistered.has(m)) { permRegistered.add(m); P.register(`/api/${m}`, r); } app.use(`/api/${m}`, r); }
  app.use((err, req, res, next) => res.status(err.status || 500).json({ message: err.message }));
  return { app, routers };
}

function allRoutes(routers) {
  const out = [];
  for (const { mount, router } of routers) for (const layer of router.stack) {
    const route = layer.route; if (!route) continue;
    for (const m of Object.keys(route.methods).filter(m => route.methods[m] && m !== '_all')) out.push({ method: m.toUpperCase(), mount, path: route.path, module: mount.split('/').pop() });
  }
  return out;
}

async function listen(app) {
  return new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res({ server: s, base: `http://127.0.0.1:${s.address().port}` })); });
}

// เรียก API แบบหน้าจอเรียก
function client(base) {
  const call = async (method, url, body, { timeout = 90000 } = {}) => {
    const t0 = Date.now();
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body), signal: ctl.signal });
      const ct = r.headers.get('content-type') || '';
      let data = null;
      if (ct.includes('json')) data = await r.json().catch(() => null); else { const b = await r.arrayBuffer(); data = { _bytes: b.byteLength, _type: ct }; }
      return { status: r.status, body: data, ms: Date.now() - t0 };
    } catch (e) { return { status: 0, body: { message: e.name === 'AbortError' ? 'TIMEOUT' : e.message }, ms: Date.now() - t0 }; }
    finally { clearTimeout(to); }
  };
  // อัปโหลดไฟล์แบบ multipart (field "file") — ทดสอบหน้าจอนำเข้า (2027-01-02)
  const upload = async (url, buffer, filename = 'test.xlsx') => {
    const fd = new FormData();
    fd.append('file', new Blob([buffer]), filename);
    const r = await fetch(base + url, { method: 'POST', body: fd });
    const data = await r.json().catch(() => null);
    return { status: r.status, body: data };
  };
  return { get: (u) => call('GET', u), post: (u, b) => call('POST', u, b), put: (u, b) => call('PUT', u, b), del: (u) => call('DELETE', u), call, upload };
}

module.exports = { openDb, buildApp, allRoutes, listen, client, ROOT, DB };
