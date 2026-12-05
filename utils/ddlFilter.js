// utils/ddlFilter.js — ข้ามคำสั่ง DDL แบบ "IF NOT EXISTS" ที่เป้าหมายมีอยู่แล้ว (ครอบ pool.query / client.query)
// user 2026-12-05 (project_system_review_round2 ข้อ 1): หลายหน้าจอรัน ALTER TABLE ... ADD COLUMN IF NOT EXISTS ทุกคำขอ
// คำสั่งนี้ขอ lock แบบ ACCESS EXCLUSIVE ก่อนตรวจว่ามีคอลัมน์ — ถ้ามีคนอ่านตารางอยู่ (เช่น รายงานยาว) คำสั่งจะรอ
// และคนที่อ่านตารางหลังจากนั้นต้องต่อคิวทั้งหมด ตัวกรองนี้ดู catalog ที่จำไว้แล้วตอบกลับทันทีโดยไม่ส่งไปฐานข้อมูล
//
// ข้ามเฉพาะเมื่อ "ทุกคำสั่ง" ในข้อความเป็นหนึ่งใน:
//   ALTER TABLE [IF EXISTS] t ADD [COLUMN] IF NOT EXISTS c ..., ADD [COLUMN] IF NOT EXISTS d ...   (ทุกคอลัมน์มีแล้ว)
//   CREATE TABLE IF NOT EXISTS t (...)                                                          (มีตารางแล้ว)
//   CREATE [UNIQUE] INDEX [CONCURRENTLY] IF NOT EXISTS i ON ...                                 (มี index แล้ว)
// คำสั่งอื่นปนอยู่ (DROP, ALTER COLUMN, ADD CONSTRAINT, UPDATE ...) = ส่งไปฐานข้อมูลตามเดิมทั้งก้อน
//
// catalog อ่านจาก connection แยก (เห็นเฉพาะที่ commit แล้ว) — DDL ใน transaction ที่ rollback จึงไม่ทำให้จำผิด
// เมื่อมี DDL ถูกส่งจริง จะอ่าน catalog ใหม่ในครั้งถัดไป
'use strict';

const RELOAD_MIN_MS = 1000;
const SKIPPED = Object.freeze({ command: 'SKIP', rowCount: 0, rows: [], fields: [] });

const norm = (id) => id.replace(/"/g, '').replace(/^public\./i, '').toLowerCase();

// แยกด้วย ; หรือ , ระดับบนสุด (ไม่นับในวงเล็บ / string / comment)
const splitTop = (s, sep) => {
  const out = []; let depth = 0, q = null, cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map(x => x.trim()).filter(Boolean);
};

const ID = '("?[\\w.]+"?)';
// คืนรายการเป้าหมาย [{kind, table, column?/index?}] หรือ null ถ้ามีคำสั่งที่ไม่ใช่ DDL แบบ IF NOT EXISTS
const parse = (text) => {
  if (typeof text !== 'string' || !/IF\s+NOT\s+EXISTS/i.test(text)) return null;
  const clean = text.replace(/--[^\n]*/g, '');
  const targets = [];
  for (const st of splitTop(clean, ';')) {
    let m = st.match(new RegExp(`^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${ID}\\s+([\\s\\S]+)$`, 'i'));
    if (m) {
      const table = norm(m[1]);
      for (const sub of splitTop(m[2], ',')) {
        const c = sub.match(new RegExp(`^ADD\\s+(?:COLUMN\\s+)?IF\\s+NOT\\s+EXISTS\\s+${ID}\\s`, 'i'));
        if (!c) return null;
        targets.push({ kind: 'column', table, column: norm(c[1]) });
      }
      continue;
    }
    m = st.match(new RegExp(`^CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${ID}\\s*\\(`, 'i'));
    if (m) { targets.push({ kind: 'table', table: norm(m[1]) }); continue; }
    m = st.match(new RegExp(`^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?IF\\s+NOT\\s+EXISTS\\s+${ID}\\s+ON\\s`, 'i'));
    if (m) { targets.push({ kind: 'index', index: norm(m[1]) }); continue; }
    return null;
  }
  return targets.length ? targets : null;
};

// ── catalog ต่อ pool ─────────────────────────────────────────────────────────────
const install = (pool) => {
  if (pool.__ddlFilter) return pool;
  // อ่าน catalog ด้วย connection แยกนอก pool — ถ้าใช้ pool แล้ว connection ถูกยืมหมด (แต่ละตัวรอ catalog อยู่) จะค้างกันเอง
  const { Client } = require('pg');
  const state = { cols: null, tables: null, indexes: null, stale: true, loadedAt: 0, loading: null, skipped: 0 };

  const load = async () => {
    if (state.loading) return state.loading;
    state.loading = (async () => {
      // pg-pool เก็บ password แบบ non-enumerable — spread แล้วหาย ต้องใส่เอง
      const cl = new Client({ ...pool.options, password: pool.options.password, statement_timeout: 30000 });
      await cl.connect();
      let c, t, i;
      try {
        c = await cl.query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`);
        t = await cl.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);
        i = await cl.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`);
      } finally { await cl.end().catch(() => {}); }
      state.cols = new Set(c.rows.map(r => `${r.table_name}.${r.column_name}`));
      state.tables = new Set(t.rows.map(r => r.tablename));
      state.indexes = new Set(i.rows.map(r => r.indexname));
      state.stale = false; state.loadedAt = Date.now();
    })().finally(() => { state.loading = null; });
    return state.loading;
  };

  const exists = (x) => (x.kind === 'column' ? state.cols.has(`${x.table}.${x.column}`)
    : x.kind === 'table' ? state.tables.has(x.table) : state.indexes.has(x.index));

  // true = ข้ามได้; false = ต้องส่งจริง (และให้อ่าน catalog ใหม่ครั้งหน้า)
  const canSkip = async (text) => {
    const targets = parse(text);
    if (!targets) return false;
    try {
      if (!state.cols || (state.stale && Date.now() - state.loadedAt >= RELOAD_MIN_MS)) await load();
    } catch (e) { // อ่าน catalog ไม่ได้ = ทำตามเดิม
      if (!state.warned) { state.warned = true; console.error('ddlFilter: cannot read catalog:', e.message); }
      return false;
    }
    if (targets.every(exists)) { state.skipped++; return true; }
    state.stale = true;
    return false;
  };

  const wrap = (orig) => function (text, ...rest) {
    const sql = typeof text === 'string' ? text : text?.text;
    const cb = typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1] : null;
    if (!sql || !/IF\s+NOT\s+EXISTS/i.test(sql)) return orig(text, ...rest);
    // pool.query เรียก client.query แบบ callback — ข้ามได้ก็ตอบ callback เอง ไม่ได้ก็ส่งต่อแบบเดิม
    if (cb) { canSkip(sql).then(skip => (skip ? cb(null, SKIPPED) : orig(text, ...rest))); return undefined; }
    return canSkip(sql).then(skip => (skip ? SKIPPED : orig(text, ...rest)));
  };

  // pool.query ก็ส่งผ่าน client.query ของ connection ใน pool จึงครอบที่ client อย่างเดียวพอ
  pool.on('connect', (client) => {
    if (client.__ddlFilter) return;
    client.__ddlFilter = true;
    client.query = wrap(client.query.bind(client));
  });
  pool.__ddlFilter = state;
  return pool;
};

module.exports = { install, parse, _splitTop: splitTop };
