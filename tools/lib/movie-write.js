/**
 * เขียน playlist แบบ Movie (part file + main file + index) ให้ fetch script ของหนัง
 * ใช้ flow เดียวกับ fetch-123hd.js แต่รับหลาย track ในรอบเดียว (เช่น เว็บที่ให้ทั้งพากย์และซับ)
 */

const fs = require('fs');
const path = require('path');
const io = require('./playlist-io');
const tmdb = require('./tmdb');

/**
 * @param {object} p
 * @param {string} p.outputFile  ชื่อ part file เช่น 299534-avengers-endgame.txt
 * @param {string} p.slugFile    ชื่อ main file เมื่อไม่ระบุ --main-slug
 * @param {Array<{trackName:string, streamUrl:string, referer?:string, resolver?:string}>} p.tracks
 */
function writeMovie({ paths, outputFile, slugFile, mainSlugArg, season, seriesTitle, posterUrl, tmdbShow, tracks }) {
  const { playlistDir, indexPath, githubRawBase } = paths;
  const outputPath = path.resolve(playlistDir, outputFile);

  let partPlaylist = null;
  for (const t of tracks) {
    partPlaylist = io.buildPartFile({
      outputPath, season, posterUrl, stationImage: tmdb.tmdbBackdropUrl(tmdbShow), trackName: t.trackName, streamUrl: t.streamUrl, sourceUrl: t.referer || null,
      resolver: t.resolver || null,
    });
    const st = partPlaylist.stations.find((s) => s.name === t.trackName);
    if (st) st.release_date = tmdbShow?.release_date || '';
    io.stampPlaylist(partPlaylist, tmdbShow, true);
    fs.writeFileSync(outputPath, JSON.stringify(partPlaylist, null, 4), 'utf-8');
  }
  console.log(`\n📁 บันทึก part file: ${outputPath} (${tracks.map((t) => t.trackName).join(', ')})`);

  const mainFile = mainSlugArg ? (mainSlugArg.endsWith('.txt') ? mainSlugArg : `${mainSlugArg}.txt`) : slugFile;
  const mainPath = path.resolve(playlistDir, mainFile);
  const mainPlaylist = io.upsertMainFile({
    mainPath, franchiseName: seriesTitle, franchisePoster: posterUrl,
    partTitle: seriesTitle, partPoster: posterUrl,
    partFileRawUrl: `${githubRawBase}${outputFile}`, season,
  });
  io.stampPlaylist(mainPlaylist, tmdbShow, true);
  fs.writeFileSync(mainPath, JSON.stringify(mainPlaylist, null, 4), 'utf-8');
  console.log(`📁 บันทึก main file: ${mainPath}`);
  io.updateIndex({
    indexPath, githubRawBase,
    seriesTitle: mainPlaylist.name, posterUrl: mainPlaylist.image, filename: mainFile, upsert: true,
    releaseDate: mainPlaylist.release_date || '', updatedAt: mainPlaylist.updated_at,
    seasonCount: null, completion: null, partCount: mainPlaylist.part_count ?? null,
  });
  return { outputPath, mainPath, mainFile };
}

/** ชื่อเรื่องจาก TMDB (EN [TH]) + poster — คืน { tmdbShow, seriesTitle, posterUrl } */
async function resolveMovieMeta({ tmdb, utils, tmdbKey, forceTmdbId, rawTitle, rawPoster, year }) {
  let tmdbShow = null;
  let seriesTitle = rawTitle;
  let posterUrl = rawPoster;
  if (tmdbKey) {
    if (forceTmdbId) {
      tmdbShow = await tmdb.getTmdbMovieDetail(forceTmdbId, tmdbKey, 'en-US');
    } else {
      tmdbShow = year ? await tmdb.searchTmdbMovie(rawTitle, tmdbKey, year) : null;
      if (!tmdbShow) tmdbShow = await tmdb.searchTmdbMovie(rawTitle, tmdbKey);
    }
    if (tmdbShow) {
      const thName = await tmdb.getTmdbMovieNameTh(tmdbShow.id, tmdbKey);
      seriesTitle = utils.formatSeriesTitle(tmdbShow.title || rawTitle, thName);
      if (tmdbShow.poster_path) posterUrl = `${tmdb.TMDB_IMG}${tmdbShow.poster_path}`;
      console.log(`✅ TMDB: "${seriesTitle}" (ID: ${tmdbShow.id}${tmdbShow.release_date ? `, ${tmdbShow.release_date}` : ''})`);
    } else {
      console.warn('⚠️  ไม่พบใน TMDB ใช้ชื่อจากหน้าแทน (ระบุ --tmdb-id ได้)');
    }
  }
  return { tmdbShow, seriesTitle, posterUrl };
}

/**
 * ชื่อหน้าเว็บ "ดูหนัง Title EN ชื่อไทย (2004) ..." → { fullTitle, rawTitle (EN ก่อนเจอไทย/วงเล็บ), year }
 * ถ้าไม่มีส่วนภาษาอังกฤษเลย rawTitle = ชื่อเต็ม (TMDB search ตัดไทยออกเองแล้วอาจว่าง → ใช้ --tmdb-id)
 */
function parsePageTitle(text) {
  const fullTitle = String(text || '').replace(/^ดูหนัง(ออนไลน์)?\s*/, '').trim();
  const year = (fullTitle.match(/\((\d{4})\)/) || [])[1] || null;
  const rawTitle = fullTitle.split(/[฀-๿(]/)[0].trim() || fullTitle;
  return { fullTitle, rawTitle, year };
}

/** ชื่อไฟล์ part/main จากชื่อเรื่อง */
function movieFileNames({ utils, seriesTitle, customOutput, idPrefixArg, tmdbShow }) {
  const slug = customOutput || utils.slugify(seriesTitle.replace(/\[.*?\]/g, '').replace(/\(.*?\)/g, '').trim()).toLowerCase();
  const slugFile = slug.endsWith('.txt') ? slug : `${slug}.txt`;
  const resolvedId = idPrefixArg || String(tmdbShow?.id || '');
  const outputFile = resolvedId ? `${resolvedId}-${slugFile}` : slugFile;
  return { slugFile, outputFile };
}

module.exports = { writeMovie, resolveMovieMeta, movieFileNames, parsePageTitle };
