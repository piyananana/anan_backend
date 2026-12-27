// ทดสอบซ้ำเส้นที่ smoke เดาพารามิเตอร์ผิด ด้วยค่าจริง
const fs = require('fs'); const path = require('path'); const H = require('./harness');
(async () => {
  const db = await H.openDb(); const { app } = H.buildApp(db.fake); const { server, base } = await H.listen(app); const api = H.client(base);
  const g = (await db.raw(`SELECT id FROM sa_group LIMIT 1`)).rows[0]?.id;
  const fy = (await db.raw(`SELECT fiscal_year_id FROM gl_posting_period WHERE '2026-12-15' BETWEEN period_start_date AND period_end_date`)).rows[0]?.fiscal_year_id;
  const sch = (await db.raw(`SELECT id FROM ap_payment_schedule LIMIT 1`).catch(() => ({ rows: [] }))).rows[0]?.id;
  const urls = [`/api/sa/sa_group_user/${g}`, `/api/sa/sa_group_user/only/${g}`, `/api/gl/gl_year_end_closing/${fy}`, `/api/gl/gl_year_end_closing/999999`,
    `/api/ap/ap_payment_plan/proposal`, sch ? `/api/ap/ap_payment_plan/proposal?schedule_id=${sch}&pay_date=2026-12-31` : null, `/api/sa/sa_password_policy`].filter(Boolean);
  const out = [];
  for (const u of urls) { const r = await api.get(u); out.push({ url: u, status: r.status, ms: r.ms, msg: (r.body && r.body.message) || '' }); console.log(r.status, r.ms, u, (r.body && r.body.message) || ''); }
  fs.writeFileSync(path.join(__dirname, 'results', 'retest.json'), JSON.stringify(out, null, 1));
  server.close(); await db.close(); process.exit(0);
})();
