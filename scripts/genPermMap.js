// scripts/genPermMap.js — สร้างตารางจับคู่ API (เขียนข้อมูล) → หน้าจอเมนู (target_path) จากโค้ด Flutter
// ใช้: node scripts/genPermMap.js <path ไปยังโปรเจกต์ Flutter>   (เช่น ../anan) · -v = รายการที่ยังไม่จับคู่
// หาว่าทำไมหน้าจอได้สิทธิ์เส้นหนึ่ง: WHY="PUT /api/sa/sa_user/:id" node scripts/genPermMap.js ../anan
// ผล: config/permMap.json — ตรวจทานแล้ว commit; กฎที่สร้างอัตโนมัติไม่ได้ให้ใส่ใน config/permRules.js
// user 2026-12-04 (project_system_review_2026_12 ข้อ 3): backend ตรวจสิทธิ์ตามเมนู
'use strict';
const fs = require('fs');
const path = require('path');

const FLUTTER = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'anan'));
const LIB = path.join(FLUTTER, 'lib');
const ROUTES = path.join(__dirname, '..', 'routes');
const OUT = path.join(__dirname, '..', 'config', 'permMap.json');
const WRITE = ['post', 'put', 'delete', 'patch'];

// ── 1. เส้นทาง backend ─────────────────────────────────────────────────────────
const routes = []; // { method, mod, path, key, segs }
for (const f of fs.readdirSync(ROUTES).filter(f => f.endsWith('.js'))) {
  const mod = path.basename(f, '.js');
  const src = fs.readFileSync(path.join(ROUTES, f), 'utf8').replace(/^\s*\/\/.*$/gm, ''); // ข้ามบรรทัดที่ comment ไว้
  for (const m of src.matchAll(/router\.(get|post|put|delete|patch)\(\s*'([^']+)'/g)) {
    const method = m[1].toUpperCase();
    routes.push({ method, mod, path: m[2], key: `${method} /api/${mod}${m[2]}`, segs: m[2].split('/').filter(Boolean) });
  }
}

// ── 2. ไฟล์ Dart ───────────────────────────────────────────────────────────────
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.dart') ? [path.join(d, e.name)] : []);
const files = walk(LIB);
const src = new Map(files.map(f => [f, fs.readFileSync(f, 'utf8')]));
const rel = (f) => path.relative(LIB, f).replace(/\\/g, '/');

const importsOf = new Map();
for (const f of files) {
  const out = [];
  for (const m of src.get(f).matchAll(/^\s*(?:import|export)\s+'([^']+)'([^;]*);/gm)) {
    let p = m[1];
    if (p.startsWith('dart:') || (p.startsWith('package:') && !p.startsWith('package:anan/'))) continue;
    // import ... show ชื่อฟังก์ชัน/ค่าคงที่ (ตัวพิมพ์เล็ก) อย่างเดียว = ไม่ได้ใช้ widget/class ในไฟล์นั้น — ไม่นับว่าเข้าถึง
    const show = m[2].match(/\bshow\s+([\w\s,]+)/);
    if (show && show[1].split(',').map(x => x.trim()).filter(Boolean).every(x => /^[a-z_]/.test(x))) continue;
    p = p.startsWith('package:anan/') ? path.join(LIB, p.slice('package:anan/'.length)) : path.resolve(path.dirname(f), p);
    if (src.has(p)) out.push(p);
  }
  importsOf.set(f, out);
}
const classFile = new Map();
for (const f of files) for (const m of src.get(f).matchAll(/^(?:abstract\s+)?class\s+(\w+)/gm)) classFile.set(m[1], f);

// ── 3. หน้าจอเมนู: target_path → class → ไฟล์ ────────────────────────────────
const menuSrc = src.get(path.join(LIB, 'sa', 'models', 'sa_menu.dart')).replace(/^\s*\/\/.*$/gm, '');
const screens = []; // { target, cls, file }
for (const m of menuSrc.matchAll(/'(\w+)':\s*\(context\)\s*=>\s*(?:const\s+)?(\w+)\(/g)) {
  const file = classFile.get(m[2]);
  if (file) screens.push({ target: m[1], cls: m[2], file });
  else console.warn('no class file for', m[1], m[2]);
}
const rootFiles = new Set(screens.map(s => s.file));
const HUBS = new Set(['sa/models/sa_menu.dart', 'main.dart', 'sa/screens/sa_home_screen.dart'].map(p => path.join(LIB, p)));

// ── 4. จุดเรียก API เขียนข้อมูลในแต่ละไฟล์ (แยกตามเมธอด) ───────────────────
const MOD = { Sa: 'sa', Gl: 'gl', Cd: 'cd', Ar: 'ar', Cm: 'cm', Vt: 'vt', Ap: 'ap', Im: 'im', Po: 'po', So: 'so', Mo: 'mo' };
// ตัวแปรใดในไฟล์ชี้ไป AppConfig.apiXx
const baseVars = (s) => {
  const v = {};
  for (const m of s.matchAll(/(\w+)\s*=\s*AppConfig\.api(\w+)/g)) if (MOD[m[2]]) v[m[1]] = { mod: MOD[m[2]], prefix: '' };
  // ตัวแปรที่ต่อ path ไว้แล้ว เช่น _base = '${AppConfig.apiSa}/perm'
  for (const m of s.matchAll(/(\w+)\s*=\s*'\$\{AppConfig\.api(\w+)\}(\/[^'$]*)'/g)) if (MOD[m[2]]) v[m[1]] = { mod: MOD[m[2]], prefix: m[3] };
  return v;
};
// แปลงสตริง URL → { mod, segs } (segment ที่เป็นตัวแปร = null)
const parseUrl = (lit, vars) => {
  let mod = null, rest = null;
  let m = lit.match(/^\$\{AppConfig\.api(\w+)\}(.*)$/);
  if (m && MOD[m[1]]) { mod = MOD[m[1]]; rest = m[2]; }
  if (!mod) {
    m = lit.match(/^\$\{?(\w+)\}?(\/.*)?$/);
    if (m && vars[m[1]]) { mod = vars[m[1]].mod; rest = vars[m[1]].prefix + (m[2] || ''); }
  }
  if (!mod) return null;
  rest = rest.split('?')[0];
  const segs = rest.split('/').filter(Boolean).map(s => (/\$/.test(s) ? null : s));
  return { mod, segs };
};
const matchRoutes = (method, u) => {
  const cand = routes.filter(r => r.method === method && r.mod === u.mod && r.segs.length === u.segs.length &&
    r.segs.every((rs, i) => rs.startsWith(':') || u.segs[i] === null || rs === u.segs[i]));
  // เลือกที่ literal ตรงมากที่สุด
  const score = (r) => r.segs.reduce((a, rs, i) => a + (!rs.startsWith(':') && rs === u.segs[i] ? 1 : 0), 0);
  const best = Math.max(...cand.map(score), -1);
  return cand.filter(r => score(r) === best);
};

const unresolved = [];
// คืน [{ fn, keys:Set }] ต่อไฟล์ — fn = ชื่อเมธอด (สำหรับไฟล์ service) หรือ '*'
const callsOf = new Map();
for (const f of files) {
  const s = src.get(f);
  if (!/http\.(get|post|put|delete|patch)\(|MultipartRequest\(/.test(s)) continue;
  const vars = baseVars(s);
  // แบ่งเป็นเมธอดตามหัวฟังก์ชันที่ขึ้นบรรทัดด้วยชนิดผลลัพธ์
  const heads = [...s.matchAll(/^\s{2}(?:static\s+)?(?:Future|Stream|void|[A-Z]\w*)(?:<[^\n{]*?>)?\??\s+(\w+)\s*\(/gm)];
  const chunks = heads.length ? heads.map((h, i) => ({ fn: h[1], body: s.slice(h.index, i + 1 < heads.length ? heads[i + 1].index : s.length) }))
    : [{ fn: '*', body: s }];
  const out = [];
  for (const c of chunks) {
    const keys = new Set();
    const calls = [...c.body.matchAll(/http\.(get|post|put|delete|patch)\(|MultipartRequest\(\s*'(GET|POST|PUT|PATCH)'/g)];
    if (!calls.length) { out.push({ fn: c.fn, keys, body: c.body }); continue; } // อาจเรียกเมธอดช่วย
    // ตัวแปรท้องถิ่นที่เก็บ url: final url = '...';
    const local = {};
    for (const m of c.body.matchAll(/(\w+)\s*=\s*(?:Uri\.parse\()?'([^']*)'/g)) local[m[1]] = m[2];
    for (const call of calls) {
      const method = (call[1] || call[2]).toUpperCase();
      const after = c.body.slice(call.index, call.index + 400);
      let lit = (after.match(/'(\$[^']*)'/) || [])[1];
      if (!lit) { const v = (after.match(/\(\s*(?:Uri\.parse\(\s*)?(\w+)/) || [])[1]; if (v && local[v]) lit = local[v]; }
      if (!lit) { // url สร้างก่อนเรียก: หา Uri.parse('...') ล่าสุดก่อนหน้าในเมธอด
        const before = c.body.slice(0, call.index);
        const all = [...before.matchAll(/'(\$\{?\w+(?:\.\w+)?\}?\/[^']*)'/g)];
        if (all.length) lit = all[all.length - 1][1];
      }
      const u = lit && parseUrl(lit, vars);
      // url ที่ทุก segment เป็นตัวแปร (ฟังก์ชันช่วยแบบ soPost(path, ...)) ระบุเส้นไม่ได้ — ไม่จับคู่กับทุกเส้นที่ยาวเท่ากัน
      // เส้นจริงมาจากสตริง path ที่หน้าจอส่งเข้า (literalKeys) · user 2026-12-20 ปิดช่องโหว่ soPost ผูกทุก POST /api/so/*
      if (u && u.segs.length && u.segs.every(x => x === null)) continue;
      const hit = u ? matchRoutes(method, u) : [];
      if (!hit.length) { unresolved.push(`${rel(f)}#${c.fn} ${method} ${lit || '?'}`); continue; }
      hit.forEach(r => keys.add(r.key));
    }
    out.push({ fn: c.fn, keys, body: c.body });
  }
  // เมธอดที่เรียกเมธอดช่วยในไฟล์เดียวกัน (เช่น submit → _approvalPut) ได้ API ของเมธอดช่วยด้วย
  for (let changed = true; changed;) {
    changed = false;
    for (const a of out) for (const b of out) {
      if (a === b || !b.keys.size || !new RegExp(`\\b${b.fn}\\s*\\(`).test(a.body)) continue;
      for (const k of b.keys) if (!a.keys.has(k)) { a.keys.add(k); changed = true; }
    }
  }
  const keep = out.filter(x => x.keys.size).map(({ fn, keys }) => ({ fn, keys }));
  if (keep.length) callsOf.set(f, keep);
}
// ทุกไฟล์ที่ไม่ใช่ service: ค่าคงที่สตริงที่เป็น path ของ API (เช่น 'im_stock_count/$id/post' ส่งเข้าฟังก์ชันช่วย)
const resMods = new Map(); // ชื่อทรัพยากร (segment แรก) → Set(mod)
for (const r of routes) if (r.segs[0]) (resMods.get(r.segs[0]) || resMods.set(r.segs[0], new Set()).get(r.segs[0])).add(r.mod);
const literalKeys = (f) => {
  const s = src.get(f);
  const fileMods = new Set([...s.matchAll(/AppConfig\.api(\w+)/g)].map(m => MOD[m[1]]).filter(Boolean));
  const keys = new Set();
  // segment อาจมี ${d['id']} (มี ' ข้างใน) จึงจับ ${...} เป็นก้อน
  for (const m of s.matchAll(/'\/?([a-z][a-z0-9_]*)((?:\/(?:[^'\s?$\/]|\$\{[^}]*\}|\$\w+)*)*)(?:\?[^']*)?'/g)) {
    const mods = resMods.get(m[1]);
    if (!mods) continue;
    const segs = [m[1], ...m[2].split('/').filter(Boolean).map(x => (/\$/.test(x) ? null : x))];
    for (const mod of mods) {
      if (mods.size > 1 && fileMods.size && !fileMods.has(mod)) continue;
      for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) matchRoutes(method, { mod, segs }).forEach(r => keys.add(r.key));
    }
  }
  return keys;
};

// ── 5. ไฟล์ service: class → { method → keys } ─────────────────────────────────
const svc = new Map(); // className → Map(fn → keys)
for (const [f, list] of callsOf) {
  const cls = (src.get(f).match(/^class\s+(\w+)/m) || [])[1];
  if (!cls || !/Service$|Api$|Repository$/.test(cls)) continue;
  const m = new Map(list.map(x => [x.fn, x.keys]));
  svc.set(cls, { file: f, fns: m });
}
const svcFiles = new Set([...svc.values()].map(v => v.file));

// ไฟล์ s เรียกเมธอด fn ของ service cls จริงหรือไม่ — ต้องเรียกผ่านตัวแปรที่เป็น cls หรือ cls() / Provider<cls>
// (ชื่อเมธอดทั่วไปอย่าง update/save ซ้ำกับของอย่างอื่นได้ จึงไม่นับ .fn( ลอย ๆ — กันหน้าจอได้สิทธิ์เกินจริง)
const recvCache = new Map();
const receivers = (s, cls) => {
  const k = cls + '\u0000' + s.length + s.slice(0, 64);
  if (recvCache.has(k)) return recvCache.get(k);
  const names = new Set();
  for (const m of s.matchAll(new RegExp(`\\b${cls}\\??\\s+(\\w+)\\s*[=;,)]`, 'g'))) names.add(m[1]);
  for (const m of s.matchAll(new RegExp(`(\\w+)\\s*=\\s*(?:const\\s+)?${cls}\\(`, 'g'))) names.add(m[1]);
  for (const m of s.matchAll(new RegExp(`\\b${cls}\\??\\s+get\\s+(\\w+)`, 'g'))) names.add(m[1]);       // Cls get _svc => ...
  for (const m of s.matchAll(new RegExp(`(\\w+)\\s*=\\s*(?:Provider\\.of|context\\.(?:read|watch))<${cls}>`, 'g'))) names.add(m[1]);
  names.delete('get');
  // ตัวแปรที่รับต่อ: final svc = _svc;
  for (let i = 0; i < 2 && names.size; i++) {
    for (const m of s.matchAll(new RegExp(`(\\w+)\\s*=\\s*(?:${[...names].join('|')})\\s*;`, 'g'))) names.add(m[1]);
  }
  recvCache.set(k, names);
  return names;
};
const callsSvc = (s, cls, fn) => {
  const tail = `\\s*\\.\\s*${fn}(?![\\w$])`;
  if (new RegExp(`\\b${cls}\\(\\)${tail}|<${cls}>\\([^)]*\\)${tail}`).test(s)) return true;
  const names = [...receivers(s, cls)];
  return names.length > 0 && new RegExp(`\\b(?:${names.join('|')})${tail}`).test(s);
};

// ── 6. หน้าจอ → ไฟล์ที่เข้าถึง (หยุดที่หน้าจออื่นและไฟล์ศูนย์รวม) → API ─────
// import ที่ใช้แค่เปิดเอกสารแบบดูอย่างเดียว (เช่น รายงานกดดูใบสั่งขาย: XxxDetailWidget(..., viewOnly: true)) ไม่นับว่าเข้าถึง
// — ไม่งั้นหน้ารายงานได้สิทธิ์บันทึก/อนุมัติ/ยกเลิกเอกสารไปด้วย · user 2026-12-20
const classesOf = new Map(files.map(f => [f, [...src.get(f).matchAll(/^(?:abstract\s+)?class\s+(\w+)/gm)].map(m => m[1])]));
const viewOnlyEdge = (f, i) => {
  const s = src.get(f).replace(/^\s*(?:import|export)\s.*$/gm, '');
  const used = classesOf.get(i).filter(c => new RegExp(`\\b${c}\\b`).test(s));
  if (!used.length) return false;
  return used.every(c => {
    const uses = [...s.matchAll(new RegExp(`\\b${c}\\b`, 'g'))];
    // ทุกที่ที่อ้างถึงต้องเป็นการสร้าง widget ที่ส่ง viewOnly: true (ไม่ใช่ชนิดตัวแปร/เรียก static)
    // ช่วงอาร์กิวเมนต์ = ถึง widget ตัวถัดไป (กัน ternary A(viewOnly: true) : B(...) นับข้ามตัว)
    return uses.every(u => {
      const rest = s.slice(u.index);
      const m = rest.match(/^\w+\s*\(([\s\S]{0,400}?)(?=\b[A-Z]\w*Widget\s*\(|;)/);
      return !!m && /\bviewOnly:\s*true\b/.test(m[1]);
    });
  });
};
const map = {}; // key → Set(target)
const add = (k, t, f) => {
  (map[k] ||= new Set()).add(t);
  if (process.env.WHY && k === process.env.WHY) console.log('WHY', t, '<=', f && rel(f));
};
for (const sc of screens) {
  const seen = new Set([sc.file]);
  const q = [sc.file];
  while (q.length) {
    const f = q.shift();
    for (const i of importsOf.get(f) || []) {
      if (seen.has(i) || HUBS.has(i) || (rootFiles.has(i) && i !== sc.file) || viewOnlyEdge(f, i)) continue;
      seen.add(i); q.push(i);
    }
  }
  for (const f of seen) {
    const s = src.get(f);
    if (callsOf.has(f) && !svcFiles.has(f)) for (const c of callsOf.get(f)) c.keys.forEach(k => add(k, sc.target, f));
    if (!svcFiles.has(f)) literalKeys(f).forEach(k => add(k, sc.target, f));
    for (const [cls, v] of svc) {
      if (!seen.has(v.file) || f === v.file || !new RegExp(`\\b${cls}\\b`).test(s)) continue;
      for (const [fn, keys] of v.fns) if (callsSvc(s, cls, fn)) keys.forEach(k => add(k, sc.target, f));
    }
  }
}

// ── 7. รวมกฎที่เขียนเอง แล้วเขียนผล (เฉพาะเส้นเขียนข้อมูล + GET อ่อนไหว) ──────
const { EXEMPT, EXTRA, SENSITIVE_GET } = require('../config/permRules');
const result = {};
// เส้นใน EXEMPT ไม่ต้องจับคู่ (middleware ปล่อยผ่านก่อนดูตาราง) — ไม่ใส่ในตารางเพื่อไม่ให้ดูเหมือนผูกกับทุกหน้าจอ
const wanted = routes.filter(r => (WRITE.includes(r.method.toLowerCase()) && !EXEMPT.has(r.key)) || SENSITIVE_GET[r.key]);
for (const r of wanted) if (map[r.key]) result[r.key] = new Set(map[r.key]);
for (const [k, v] of Object.entries(EXTRA)) {
  if (!routes.some(r => r.key === k)) { console.warn('EXTRA: no such route', k); continue; }
  const list = Array.isArray(v) ? v : [...(result[v.sameAs] || [])];
  if (!list.length) console.warn('EXTRA: empty', k);
  list.forEach(t => (result[k] ||= new Set()).add(t));
}
const targets = new Set(screens.map(s => s.target));
for (const [k, set] of Object.entries(result)) for (const t of set) if (!targets.has(t)) console.warn('unknown screen', t, 'in', k);
const sorted = Object.fromEntries(Object.keys(result).sort().map(k => [k, [...result[k]].sort()]));
fs.writeFileSync(OUT, JSON.stringify(sorted, null, 1) + '\n');

const writes = routes.filter(r => r.method !== 'GET' && !EXEMPT.has(r.key));
const missing = writes.filter(r => !sorted[r.key]).map(r => r.key);
const sensMissing = Object.keys(SENSITIVE_GET).filter(k => routes.some(r => r.key === k) && !sorted[k]);
console.log(`screens ${screens.length}, write routes ${writes.length} (+${EXEMPT.size} exempt), mapped ${writes.length - missing.length}, unmapped ${missing.length}; sensitive GET unmapped ${sensMissing.length}`);
if (process.argv.includes('-v')) {
  console.log('\n# unmapped write routes (no screen calls it = denied)'); missing.forEach(x => console.log(x));
  console.log('\n# sensitive GET unmapped'); sensMissing.forEach(x => console.log(x));
  // เส้นที่หน้าแรก/ไฟล์ศูนย์รวมเรียก (ไม่ผูกกับเมนูใด) — ต้องอยู่ใน EXEMPT หรือ SENSITIVE self ไม่งั้นถูกปฏิเสธ
  const seen = new Set(HUBS); const q = [...HUBS];
  while (q.length) for (const i of importsOf.get(q.shift()) || []) if (!seen.has(i) && !rootFiles.has(i)) { seen.add(i); q.push(i); }
  const hub = new Set();
  for (const f of seen) {
    if (callsOf.has(f) && !svcFiles.has(f)) callsOf.get(f).forEach(c => c.keys.forEach(k => hub.add(k)));
    if (!svcFiles.has(f)) literalKeys(f).forEach(k => hub.add(k));
    for (const [cls, v] of svc) if (seen.has(v.file) && f !== v.file && new RegExp(`\\b${cls}\\b`).test(src.get(f)))
      for (const [fn, keys] of v.fns) if (callsSvc(src.get(f), cls, fn)) keys.forEach(k => hub.add(k));
  }
  console.log('\n# called from home/main (no menu)');
  [...hub].filter(k => (!k.startsWith('GET') && !EXEMPT.has(k)) || SENSITIVE_GET[k]).sort().forEach(k => console.log(k));
}
