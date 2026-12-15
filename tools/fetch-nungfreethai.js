#!/usr/bin/env node
/**
 * fetch-nungfreethai.js
 * สร้าง / อัปเดต playlist JSON (movie) จาก nungfreethai.com พร้อม metadata จาก TMDB
 * โครงสร้างเว็บ / flags / วิธีดึง stream ดูใน lib/mv18k-movie.js (เว็บตระกูลเดียวกับ 037hd4k.com)
 */

const { runMv18kMovie } = require('./lib/mv18k-movie');

runMv18kMovie({
  scriptName: 'fetch-nungfreethai.js',
  scriptDir: __dirname,
  origin: 'https://www.nungfreethai.com',
  screenSelector: '#rv-screen',
}).catch((err) => {
  console.error(`\n❌ Error: ${err.message}`);
  process.exit(1);
});
