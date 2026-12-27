// ตรวจเมนูในฐานข้อมูล ↔ หน้าจอที่ลงทะเบียนใน Flutter (Menu._staticWidgetBuilders) และคู่มือ
const fs = require('fs'); const path = require('path'); const H = require('./harness');
(async () => {
  const db = await H.openDb();
  const reg = JSON.parse(fs.readFileSync(path.join(__dirname, 'results', 'fe_registry.json'), 'utf8'));
  const keys = new Set(reg.keys), help = new Set(reg.help);
  const menus = (await db.raw(`SELECT m.id, m.menu_name, m.target_path, m.is_active, p.menu_name parent FROM sa_menu m LEFT JOIN sa_menu p ON p.id=m.parent_id WHERE m.menu_type='widget' ORDER BY m.id`)).rows;
  const active = menus.filter(m => m.is_active);
  const noTarget = active.filter(m => !m.target_path);
  const unregistered = active.filter(m => m.target_path && !keys.has(m.target_path));
  const used = new Set(active.map(m => m.target_path));
  const orphanScreens = reg.keys.filter(k => !used.has(k));
  const out = { totalMenus: menus.length, activeMenus: active.length, registered: reg.keys.length, helpEntries: reg.help.length,
    noTarget, unregistered, orphanScreens, noHelp: reg.keys.filter(k => !help.has(k)) };
  fs.writeFileSync(path.join(__dirname, 'results', 'fe_menu.json'), JSON.stringify(out, null, 1));
  console.log('active', active.length, 'noTarget', noTarget.length, 'unregistered', unregistered.length, unregistered.map(m => m.id + ':' + m.target_path).join(' '));
  console.log('screens not on any active menu', orphanScreens.length, orphanScreens.join(' '));
  await db.close(); process.exit(0);
})();
