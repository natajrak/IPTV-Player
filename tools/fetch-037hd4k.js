#!/usr/bin/env node
/**
 * fetch-037hd4k.js
 * สร้าง / อัปเดต playlist JSON (movie) จาก 037hd4k.com พร้อม metadata จาก TMDB
 * โครงสร้างเว็บ / flags / วิธีดึง stream ดูใน lib/mv18k-movie.js (เว็บตระกูลเดียวกับ nungfreethai.com)
 */

const { runMv18kMovie } = require('./lib/mv18k-movie');

runMv18kMovie({
  scriptName: 'fetch-037hd4k.js',
  scriptDir: __dirname,
  origin: 'https://www.037hd4k.com',
  screenSelector: '#au-screen',
}).catch((err) => {
  console.error(`\n❌ Error: ${err.message}`);
  process.exit(1);
});
