// รัน SQL อ่านอย่างเดียวบน anandev: node tests/system/q.js "SELECT ..."
require('dotenv').config({ path: __dirname + '/../../.env' });
const { Pool } = require('pg');
const p = new Pool({ host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.argv[3] || 'anandev' });
p.query(process.argv[2]).then(r => { const l = Array.isArray(r) ? r[r.length - 1] : r; console.table(l.rows); p.end(); }).catch(e => { console.error(e.message); p.end(); });
