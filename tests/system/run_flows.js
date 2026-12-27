// tests/system/run_flows.js — integration test ตามกระบวนการธุรกิจ (เรียก API แบบหน้าจอ) ทุก flow ROLLBACK
// ไฟล์ flow: tests/system/flows/*.js  →  module.exports = { name, module, run: async (t) => {...} }
//   t.api.get/post/put/del(url, body) → { status, body, ms }
//   t.q(sql, params) → rows   (อ่าน/เตรียมข้อมูลบน transaction เดียวกัน — ย้อนกลับตอนจบ)
//   await t.step('ชื่อขั้น', async () => { ...; t.expect(cond, 'ข้อความเมื่อผิด'); return 'รายละเอียด' })
//   options: { critical:false } = ไม่หยุดขั้นถัดไปเมื่อไม่ผ่าน, { independent:true } = รันแม้ขั้นก่อนหน้าไม่ผ่าน
//   t.ok(res, 'ชื่อ') → ตรวจ status 2xx แล้วคืน body
// node tests/system/run_flows.js [ชื่อไฟล์ flow ...]
// SYSTEST_PERM=enforce → รันด้วยผู้ใช้ประเภท administrator ที่มีสิทธิ์ครบทุกเมนู + permMiddleware โหมด enforce
//   รายการที่ถูกปฏิเสธ (sa_perm_denial_log ใน transaction) = เส้นที่ตารางจับคู่ยังไม่ครอบคลุม (H3 2026-12-27)
'use strict';
const fs = require('fs');
const path = require('path');
const H = require('./harness');

class Fail extends Error {}

async function runFlow(file) {
  const def = require(file);
  const db = await H.openDb();
  const permSim = process.env.SYSTEST_PERM === 'enforce';
  let user;
  if (permSim) {
    const P = require(path.join(H.ROOT, 'middlewares', 'permMiddleware'));
    await P.ensurePermSchema(db.fake);
    const u = (await db.raw(`INSERT INTO sa_user (user_name, password_hash, user_type, status, first_name, last_name)
      VALUES ('systest_full', 'x', $1, 'active', 'sys', 'full') RETURNING id`, [process.env.SYSTEST_PERM_TYPE || 'administrator'])).rows[0];
    await db.raw(`INSERT INTO sa_user_menu (user_id, menu_id, can_view, can_create, can_edit, can_delete, can_approve)
      SELECT $1, id, TRUE, TRUE, TRUE, TRUE, TRUE FROM sa_menu WHERE is_active AND is_system IS NOT TRUE`, [u.id]);
    await db.raw(`INSERT INTO sa_perm_setting (id, mode) VALUES (1, 'enforce') ON CONFLICT (id) DO UPDATE SET mode = 'enforce'`);
    P.clearDb(H.DB);
    user = { id: u.id, userName: 'systest_full', userType: process.env.SYSTEST_PERM_TYPE || 'administrator' };
  }
  const { app } = H.buildApp(db.fake, user, { perm: permSim });
  const { server, base } = await H.listen(app);
  const api = H.client(base);
  const steps = [];
  let stop = false;
  const t = {
    api,
    q: async (sql, p) => (await db.raw(sql, p)).rows,
    expect(cond, msg) { if (!cond) throw new Fail(msg); },
    ok(res, what = 'API') {
      if (!res || res.status < 200 || res.status >= 300) throw new Fail(`${what}: HTTP ${res && res.status} ${JSON.stringify(res && res.body && (res.body.message || res.body.error || res.body)).slice(0, 400)}`);
      return res.body;
    },
    async step(name, fn, { critical = true, independent = false } = {}) {
      if (stop && !independent) { steps.push({ name, result: 'skip', detail: 'ข้ามเพราะขั้นก่อนหน้าไม่ผ่าน' }); return undefined; }
      const t0 = Date.now();
      try {
        const v = await fn();
        steps.push({ name, result: 'pass', detail: typeof v === 'string' ? v : '', ms: Date.now() - t0 });
        return v;
      } catch (e) {
        steps.push({ name, result: 'fail', detail: (e instanceof Fail ? '' : 'EXCEPTION: ') + String(e.message || e).slice(0, 600), ms: Date.now() - t0 });
        if (critical) stop = true;
        return undefined;
      }
    },
    note(name, detail) { steps.push({ name, result: 'info', detail }); },
  };
  const t0 = Date.now();
  try { await def.run(t); } catch (e) { steps.push({ name: 'flow', result: 'fail', detail: 'EXCEPTION: ' + String(e.stack || e).slice(0, 800) }); }
  let denials = [];
  if (permSim) {
    await new Promise(res => setTimeout(res, 200)); // logDenial ไม่ await
    denials = (await db.raw(`SELECT method, route_key, action, reason, screens, count(*)::int n FROM sa_perm_denial_log
      WHERE username = 'systest_full' GROUP BY 1,2,3,4,5 ORDER BY 2`)).rows;
  }
  server.close();
  await db.close();
  return { denials, file: path.basename(file), name: def.name, module: def.module, desc: def.desc || '', ms: Date.now() - t0, steps,
    result: steps.some(s => s.result === 'fail') ? 'fail' : 'pass' };
}

if (require.main === module) {
  (async () => {
    const dir = path.join(__dirname, 'flows');
    const pick = process.argv.slice(2);
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.js') && !f.startsWith('_') && (!pick.length || pick.some(p => f.includes(p)))).sort();
    const out = [];
    for (const f of files) {
      const r = await runFlow(path.join(dir, f));
      out.push(r);
      console.log(`${r.result.toUpperCase()} ${f} (${r.ms} ms)`);
      for (const s of r.steps) console.log(`   ${s.result.padEnd(4)} ${s.name}${s.detail ? ' — ' + s.detail : ''}`);
      for (const d of r.denials || []) console.log(`   DENY ${d.reason} ${d.route_key} [${d.action}] screens=${d.screens || '-'} x${d.n}`);
    }
    fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
    const name = pick.length ? `flows_${pick.join('_').replace(/[^\w]/g, '')}.json` : 'flows.json';
    fs.writeFileSync(path.join(__dirname, 'results', name), JSON.stringify(out, null, 1));
    process.exit(0);
  })().catch(e => { console.error(e); process.exit(1); });
}
module.exports = { runFlow };
