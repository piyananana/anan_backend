// tests/system/smoke.js — เรียก GET ทุกเส้นของทุกโมดูล (อ่านอย่างเดียว ใน transaction ที่ rollback)
// ผล: status, เวลา, ข้อความ error → results/smoke.json
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('./harness');

const SKIP = /backup|restore|download|\/file\/|filename|export_db|dump|license_key|serial\/generate/i;
const GENERIC_Q = 'date_from=2026-01-01&date_to=2026-12-31&from_date=2026-01-01&to_date=2026-12-31&start_date=2026-01-01&end_date=2026-12-31'
  + '&as_of=2026-12-31&as_of_date=2026-12-31&date=2026-12-31&year=2026&month=12&fiscal_year=2026&period=12&page=1&limit=20&page_size=20';

(async () => {
  const db = await H.openDb();
  const { app, routers } = H.buildApp(db.fake);
  const { server, base } = await H.listen(app);
  const api = H.client(base);
  const routes = H.allRoutes(routers).filter(r => r.method === 'GET');
  const tables = new Set((await db.raw(`SELECT table_name FROM information_schema.tables WHERE table_schema='public'`)).rows.map(r => r.table_name));
  const idCache = {};
  const sampleId = async (tbl) => {
    if (!tbl || !tables.has(tbl)) return null;
    if (tbl in idCache) return idCache[tbl];
    try { idCache[tbl] = (await db.raw(`SELECT id FROM ${tbl} ORDER BY id DESC LIMIT 1`)).rows[0]?.id ?? null; } catch { idCache[tbl] = null; }
    return idCache[tbl];
  };
  const out = [];
  let i = 0;
  for (const r of routes) {
    i++;
    const full = r.mount + r.path;
    if (SKIP.test(r.path)) { out.push({ ...r, full, result: 'skip', status: null, ms: 0, note: 'ข้าม (ไฟล์/สำรองข้อมูล)' }); continue; }
    // แทนพารามิเตอร์: :id ใช้ id ล่าสุดของตารางที่ชื่อตรงกับส่วนก่อนหน้า
    const segs = r.path.split('/');
    let url = '';
    let paramNote = [];
    for (let k = 0; k < segs.length; k++) {
      const s = segs[k];
      if (!s.startsWith(':')) { url += (k ? '/' : '') + s; continue; }
      const name = s.slice(1).replace(/\?$/, '');
      let v = null;
      if (/id$/i.test(name)) {
        const prev = (segs[k - 1] || '').replace(/-/g, '_');
        const guess = [prev, `${r.module}_${prev}`, prev.replace(/s$/, ''), name.replace(/_?id$/i, '').replace(/([A-Z])/g, '_$1').toLowerCase()];
        for (const g of guess) { v = await sampleId(g); if (v != null) break; }
        if (v == null) { v = 1; paramNote.push(`${name}=1 (เดา)`); }
      } else if (/doc_?code|docType|type/i.test(name)) v = '10';
      else if (/sysModule/i.test(name)) v = '50';
      else v = '1';
      url += '/' + encodeURIComponent(v);
    }
    url = r.mount + url;
    let res = await api.get(url);
    let usedQ = false;
    if (res.status === 400) { const r2 = await api.get(url + (url.includes('?') ? '&' : '?') + GENERIC_Q); if (r2.status !== 400) { res = r2; usedQ = true; } }
    const msg = res.body && typeof res.body === 'object' && !Array.isArray(res.body) ? (res.body.message || res.body.error || '') : '';
    const rows = Array.isArray(res.body) ? res.body.length : (res.body && Array.isArray(res.body.rows) ? res.body.rows.length : (res.body && Array.isArray(res.body.data) ? res.body.data.length : null));
    const result = res.status >= 200 && res.status < 300 ? 'pass' : res.status === 0 || res.status >= 500 ? 'fail' : 'client';
    out.push({ ...r, full, url, result, status: res.status, ms: res.ms, rows, usedQ, note: [String(msg).slice(0, 300), ...paramNote].filter(Boolean).join(' | ') });
    if (i % 50 === 0) process.stdout.write(`${i}/${routes.length}\n`);
  }
  server.close();
  await db.close();
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'results', 'smoke.json'), JSON.stringify(out, null, 1));
  const sum = out.reduce((a, x) => (a[x.result] = (a[x.result] || 0) + 1, a), {});
  console.log('SMOKE', JSON.stringify(sum), 'db queries', db.stats.queries, 'db errors', db.stats.errors);
  process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
