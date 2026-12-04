// scripts/checkPermMap.js — ทดสอบว่า API ทุกเส้นที่เขียนข้อมูลอยู่ในตารางสิทธิ์ (npm run test:perm)
// ผ่าน = ทุกเส้น POST/PUT/PATCH/DELETE อยู่ใน config/permMap.json หรือ EXEMPT หรือ UNUSED (config/permRules.js)
// เพิ่ม API ใหม่แล้ว: รัน node scripts/genPermMap.js ../anan ก่อน ถ้ายังไม่ผ่านให้ใส่ EXTRA ใน permRules.js
// user 2026-12-04 (project_system_review_2026_12 ข้อ 3)
'use strict';
const fs = require('fs');
const path = require('path');
const perm = require('../middlewares/permMiddleware');
const PERM_MAP = require('../config/permMap.json');
const { EXEMPT, EXTRA, UNUSED, SENSITIVE_GET } = require('../config/permRules');

// โหลด router จริงตามที่ index.js mount (ชื่อไฟล์ = โมดูล)
const dir = path.join(__dirname, '..', 'routes');
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.js'))) {
  perm.register(`/api/${path.basename(f, '.js')}`, require(path.join(dir, f)));
}
const routes = perm.allRoutes();
const keys = new Set(routes.map(r => r.key));
const errors = [];
for (const r of routes) {
  if (r.method === 'GET') continue;
  if (!PERM_MAP[r.key] && !EXEMPT.has(r.key) && !UNUSED.has(r.key)) errors.push(`ไม่มีในตารางสิทธิ์: ${r.key}`);
  if (PERM_MAP[r.key] && UNUSED.has(r.key)) errors.push(`อยู่ทั้งตารางสิทธิ์และ UNUSED: ${r.key}`);
}
for (const k of Object.keys(PERM_MAP)) if (!keys.has(k)) errors.push(`ตารางสิทธิ์มีเส้นที่ไม่มีแล้ว: ${k}`);
for (const k of [...EXEMPT, ...UNUSED, ...Object.keys(EXTRA), ...Object.keys(SENSITIVE_GET)]) {
  if (!keys.has(k)) errors.push(`permRules มีเส้นที่ไม่มีแล้ว: ${k}`);
}
// resolve() ต้องหา key เดียวกับที่ express ใช้ — ลองกับตัวอย่างจริง
const sample = (p) => p.replace(/:(\w+)/g, '1');
for (const r of routes) {
  const got = perm.resolve(r.method, `${r.key.split(' ')[1].replace(/^(\/api\/\w+).*/, '$1')}${sample(r.path)}`);
  if (!got) errors.push(`resolve ไม่เจอ: ${r.key}`);
}
const writes = routes.filter(r => r.method !== 'GET').length;
console.log(`routes ${routes.length}, writes ${writes}, mapped ${Object.keys(PERM_MAP).length}, exempt ${EXEMPT.size}, unused ${UNUSED.size}`);
if (errors.length) { errors.forEach(e => console.log('FAIL', e)); process.exit(1); }
console.log('PASS ตารางสิทธิ์ครบทุกเส้น');
process.exit(0);
