// scripts/genSerial.js — ออกหมายเลขเครื่อง (สัญญาบำรุงรักษา) ให้ลูกค้า — รันที่เครื่องผู้พัฒนาเท่านั้น
// user 2026-12-20 (project_company_serial_ma)
//
// สร้างคู่กุญแจครั้งแรก (ครั้งเดียว — กุญแจลับต้องอยู่นอก repo และสำรองไว้ที่ปลอดภัย):
//   node scripts/genSerial.js --init-keys <โฟลเดอร์>
//   → <โฟลเดอร์>/anan_private.pem + พิมพ์กุญแจสาธารณะ ไปใส่ PUBLIC_KEY_B64 ใน utils/companySerial.js
//
// ออกหมายเลขเครื่อง:
//   node scripts/genSerial.js --key <ไฟล์กุญแจลับ> --tax 0105560123456 --name "บริษัท ... จำกัด" \
//        --start 2026-01-01 --end 2027-12-31 --issue 3
//   → พิมพ์หมายเลขเครื่อง, ตรวจซ้ำด้วยกุญแจสาธารณะในระบบ, บันทึกต่อท้าย issued_serials.csv ข้างไฟล์กุญแจ
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { issueSerial, verifySerial } = require('../utils/companySerial');

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
        const k = argv[i].slice(2);
        args[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    }
}
const die = (m) => { console.error(m); process.exit(1); };

if (args['init-keys']) {
    const dir = path.resolve(String(args['init-keys']));
    const file = path.join(dir, 'anan_private.pem');
    if (fs.existsSync(file)) die(`มีไฟล์กุญแจอยู่แล้ว: ${file} — ไม่สร้างทับ (กุญแจใหม่ทำให้หมายเลขเครื่องเดิมทุกรายใช้ไม่ได้)`);
    fs.mkdirSync(dir, { recursive: true });
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    console.log(`กุญแจลับ: ${file}  (สำรองไว้ที่ปลอดภัย ห้าม commit)`);
    console.log('กุญแจสาธารณะ (ใส่ PUBLIC_KEY_B64 ใน utils/companySerial.js):');
    console.log(publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
    process.exit(0);
}

for (const k of ['key', 'tax', 'start', 'end', 'issue']) if (!args[k] || args[k] === true) die(`ต้องระบุ --${k}`);
const keyFile = path.resolve(String(args.key));
if (!fs.existsSync(keyFile)) die(`ไม่พบไฟล์กุญแจลับ: ${keyFile}`);
const privateKey = crypto.createPrivateKey(fs.readFileSync(keyFile));

let serial;
try {
    serial = issueSerial({ taxId: args.tax, startDate: args.start, endDate: args.end, issueNo: args.issue }, privateKey);
} catch (e) { die(e.message); }

const check = verifySerial(serial, args.tax);
const fmt = (d) => d.split('-').reverse().join('/');
const days = Math.round((Date.parse(check.endDate || args.end) - Date.parse(check.startDate || args.start)) / 86400000) + 1;
console.log(`เลขผู้เสียภาษี   ${String(args.tax).replace(/\D/g, '')}`);
if (args.name && args.name !== true) console.log(`บริษัท          ${args.name}`);
console.log(`สัญญา           ${fmt(args.start)} - ${fmt(args.end)} (${days} วัน)`);
console.log(`ครั้งที่          ${args.issue}`);
console.log('');
console.log('หมายเลขเครื่อง:');
console.log(serial);
console.log('');
if (check.status !== 'verified') die('ตรวจซ้ำด้วยกุญแจสาธารณะในระบบ ... ไม่ผ่าน — กุญแจลับไม่คู่กับ PUBLIC_KEY_B64 ใน utils/companySerial.js');
console.log('ตรวจซ้ำด้วยกุญแจสาธารณะในระบบ ... ผ่าน');

const csv = path.join(path.dirname(keyFile), 'issued_serials.csv');
const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
if (!fs.existsSync(csv)) fs.writeFileSync(csv, '﻿issued_at,tax_id,company_name,start_date,end_date,issue_no,serial\n');
fs.appendFileSync(csv, [new Date().toISOString(), String(args.tax).replace(/\D/g, ''), args.name === true ? '' : args.name, args.start, args.end, args.issue, serial].map(q).join(',') + '\n');
console.log(`บันทึกลง ${csv} แล้ว`);
