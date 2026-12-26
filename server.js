const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

// Hafif .env yükleyici (bağımlılıksız, mevcut ortam değişkenlerini ezmez)
(function loadEnvFile() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch { /* ignore */ }
})();

const PORT = process.env.PORT || 8787;
const DIR = __dirname;

// Yalnızca bu statik dosyalar dışarıya servis edilir (server.js, runways.csv, .git vb. sızmaz)
const PUBLIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/engine.js': { file: 'engine.js', type: 'application/javascript; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
};

const METAR_CACHE_TTL = 60 * 1000;          // 1 dk
const DATIS_CACHE_TTL = 2 * 60 * 1000;      // 2 dk
const NOTAM_CACHE_TTL = 5 * 60 * 1000;      // 5 dk
const NWP_CACHE_TTL = 15 * 60 * 1000;       // 15 dk
const AIRPORT_CACHE_TTL = 24 * 3600 * 1000; // 24 saat
const TERRAIN_CACHE_TTL = 24 * 3600 * 1000; // 24 saat

const UPSTREAM_TIMEOUT = 15 * 1000;
const RATE_LIMIT_WINDOW = 60 * 1000;
const RATE_LIMIT_MAX = 120;                 // Çoklu meydan + NWP + D-ATIS için IP başına dk'da 120 istek

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

// ── CSV satır ayrıştırıcı (tırnak içi virgülleri destekler) ──
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else cur += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// ── Runway & Airport Coordinate Indexer ──
function parseHeading(ident, rawHeading) {
  if (rawHeading && !isNaN(parseFloat(rawHeading))) return parseFloat(rawHeading);
  const m = ident.match(/^(\d{1,2})/);
  if (m) {
    let num = parseInt(m[1], 10) * 10;
    if (num === 0) num = 360;
    return num;
  }
  return null;
}

function parseNum(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

const runwayIndex = {};
const airportCoords = {};

try {
  const csvPath = path.join(DIR, 'runways.csv');
  if (fs.existsSync(csvPath)) {
    const lines = fs.readFileSync(csvPath, 'utf8').split(/\r?\n/);
    const acc = {};
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = parseCsvLine(line);
      if (parts.length < 15) continue;
      const ident = (parts[2] || '').toUpperCase().trim();
      const le_ident = parts[8] || '';
      const he_ident = parts[14] || '';
      if (!ident || !le_ident) continue;

      const le_lat = parseNum(parts[9]);
      const le_lon = parseNum(parts[10]);
      const le_elev = parseNum(parts[11]);
      const le_hdg = parseHeading(le_ident, parts[12]);
      const le_disp = parseNum(parts[13]);

      const he_lat = parseNum(parts[15]);
      const he_lon = parseNum(parts[16]);
      const he_elev = parseNum(parts[17]);
      const he_hdg = he_ident ? parseHeading(he_ident, parts[18]) : (le_hdg ? (le_hdg + 180) % 360 || 360 : null);
      const he_disp = parseNum(parts[19]);

      const length_ft = parseInt(parts[3], 10) || null;
      const width_ft = parseInt(parts[4], 10) || null;
      const surface = parts[5] || '';
      const lighted = parts[6] === '1';
      const closed = parts[7] === '1';

      if (!runwayIndex[ident]) runwayIndex[ident] = [];
      runwayIndex[ident].push({
        name: he_ident ? `${le_ident}/${he_ident}` : le_ident,
        surface,
        lighted,
        closed,
        length_ft,
        length_m: length_ft ? Math.round(length_ft * 0.3048) : null,
        width_ft,
        width_m: width_ft ? Math.round(width_ft * 0.3048) : null,
        ends: [
          { ident: le_ident, heading: le_hdg, lat: le_lat, lon: le_lon, elev_ft: le_elev, displaced_ft: le_disp },
          ...(he_ident ? [{ ident: he_ident, heading: he_hdg, lat: he_lat, lon: he_lon, elev_ft: he_elev, displaced_ft: he_disp }] : [])
        ]
      });

      if (!acc[ident]) acc[ident] = { lats: [], lons: [], elevs: [] };
      if (le_lat !== null && le_lon !== null) { acc[ident].lats.push(le_lat); acc[ident].lons.push(le_lon); }
      if (he_lat !== null && he_lon !== null) { acc[ident].lats.push(he_lat); acc[ident].lons.push(he_lon); }
      if (le_elev !== null) acc[ident].elevs.push(le_elev);
      if (he_elev !== null) acc[ident].elevs.push(he_elev);
    }

    for (const [ident, a] of Object.entries(acc)) {
      const lat = a.lats.length ? +(a.lats.reduce((s, v) => s + v, 0) / a.lats.length).toFixed(5) : null;
      const lon = a.lons.length ? +(a.lons.reduce((s, v) => s + v, 0) / a.lons.length).toFixed(5) : null;
      const elev_ft = a.elevs.length ? Math.round(Math.max(...a.elevs)) : null;
      airportCoords[ident] = {
        lat,
        lon,
        elev_ft,
        elev_m: elev_ft !== null ? Math.round(elev_ft * 0.3048) : null
      };
    }
    console.log(`  ✈️  Pist veritabanı yüklendi (${Object.keys(runwayIndex).length} meydan)`);
  }
} catch (e) {
  console.error('Pist veritabanı yüklenirken hata:', e.message);
}

// ── Yardımcı HTTPS İstemcisi (Redirect & Timeout destekli) ──
function fetchUpstream(urlStr, { timeout = UPSTREAM_TIMEOUT, headers = {}, maxRedirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(
      urlStr,
      {
        timeout,
        headers: {
          'User-Agent': 'MetarWindBriefing/2.0',
          'Accept': '*/*',
          ...headers,
        },
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && maxRedirects > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          return resolve(fetchUpstream(nextUrl, { timeout, headers, maxRedirects: maxRedirects - 1 }));
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 4 * 1024 * 1024) {
            req.destroy(new Error('Yanıt boyutu sınırı aşıldı'));
          }
        });
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('Zaman aşımı')));
    req.on('error', reject);
  });
}

// ── Hız Sınırı & Önbellekler ──
const hits = new Map();
const metarCache = new Map();
const datisCache = new Map();
const notamCache = new Map();
const nwpCache = new Map();
const airportCache = new Map();
const terrainCache = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const rec = hits.get(ip);
  if (!rec || now - rec.start > RATE_LIMIT_WINDOW) {
    hits.set(ip, { start: now, count: 1 });
    return false;
  }
  rec.count++;
  return rec.count > RATE_LIMIT_MAX;
}

function sweepCache(map, ttl, now) {
  for (const [k, v] of map) if (now - v.time > ttl) map.delete(k);
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of hits) if (now - rec.start > RATE_LIMIT_WINDOW) hits.delete(ip);
  sweepCache(metarCache, METAR_CACHE_TTL, now);
  sweepCache(datisCache, DATIS_CACHE_TTL, now);
  sweepCache(notamCache, NOTAM_CACHE_TTL, now);
  sweepCache(nwpCache, NWP_CACHE_TTL, now);
  sweepCache(airportCache, AIRPORT_CACHE_TTL, now);
  sweepCache(terrainCache, TERRAIN_CACHE_TTL, now);
}, RATE_LIMIT_WINDOW).unref();

function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    ...SECURITY_HEADERS,
    ...extra,
  });
  res.end(body);
}

function sendJson(res, status, obj, extra = {}) {
  send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8', extra);
}

// ── HTML Entity Çözücü (D-ATIS ACARS parse için) ──
function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// ── 1. METAR + TAF Endpoint (1..4 ICAO destekli) ──
async function handleMetar(urlObj, res) {
  const rawIds = (urlObj.searchParams.get('ids') || '').toUpperCase().trim();
  const idList = [...new Set(rawIds.split(/[\s,;]+/).filter(Boolean))];
  if (idList.length === 0 || idList.length > 4 || !idList.every((id) => /^[A-Z0-9]{4}$/.test(id))) {
    return send(res, 400, 'Geçersiz ICAO kodu (1-4 adet 4 karakterli ICAO kodu girin).');
  }
  let hours = parseInt(urlObj.searchParams.get('hours') || '72', 10);
  if (!Number.isFinite(hours) || hours < 1) hours = 72;
  hours = Math.min(hours, 72);
  const taf = urlObj.searchParams.get('taf') === 'true' ? 'true' : 'false';

  const ids = idList.join(',');
  const query = `ids=${ids}&format=raw&hours=${hours}&taf=${taf}`;
  const cached = metarCache.get(query);
  if (cached && Date.now() - cached.time < METAR_CACHE_TTL) {
    return send(res, 200, cached.data);
  }

  try {
    const upstream = await fetchUpstream(`https://aviationweather.gov/api/data/metar?${query}`);
    if (upstream.statusCode === 204) {
      return send(res, 200, '');
    }
    if (upstream.statusCode !== 200) {
      return send(res, 502, `Upstream error: HTTP ${upstream.statusCode}`);
    }
    metarCache.set(query, { time: Date.now(), data: upstream.body });
    send(res, 200, upstream.body);
  } catch (e) {
    send(res, 502, `Upstream error: ${e.message}`);
  }
}

// ── 2. Pist + Meydan Meta Verisi Endpoint ──
async function fetchAwcAirportMeta(airport) {
  const cached = airportCache.get(airport);
  if (cached && Date.now() - cached.time < AIRPORT_CACHE_TTL) return cached.data;

  try {
    const upstream = await fetchUpstream(
      `https://aviationweather.gov/api/data/airport?ids=${airport}&format=json`,
      { timeout: 6000 }
    );
    if (upstream.statusCode === 200 && upstream.body.trim().startsWith('[')) {
      const arr = JSON.parse(upstream.body);
      if (Array.isArray(arr) && arr.length > 0) {
        const a = arr[0];
        const elev_m = typeof a.elev === 'number' ? Math.round(a.elev) : null;
        const elev_ft = elev_m !== null ? Math.round(elev_m / 0.3048) : null;
        const info = {
          icao: a.icaoId || airport,
          iata: a.iataId || null,
          name: a.name || null,
          country: a.country || null,
          lat: typeof a.lat === 'number' ? a.lat : null,
          lon: typeof a.lon === 'number' ? a.lon : null,
          elev_m,
          elev_ft,
          magdec: a.magdec || null,
          freqs: a.freqs || null,
          awcRunways: Array.isArray(a.runways) ? a.runways : [],
        };
        airportCache.set(airport, { time: Date.now(), data: info });
        return info;
      }
    }
  } catch (_) {
    // Sessiz geri dönüş: lokal runways.csv verisi kullanılır
  }
  airportCache.set(airport, { time: Date.now(), data: null });
  return null;
}

function convertAwcRunways(awcRunways) {
  if (!Array.isArray(awcRunways)) return [];
  const list = [];
  for (const r of awcRunways) {
    if (!r.id) continue;
    const [le, he] = String(r.id).split('/');
    if (!le) continue;
    let length_ft = null, width_ft = null;
    if (r.dimension) {
      const dm = String(r.dimension).match(/(\d+)x(\d+)/i);
      if (dm) { length_ft = parseInt(dm[1], 10); width_ft = parseInt(dm[2], 10); }
    }
    const align = parseNum(r.alignment);
    const le_hdg = parseHeading(le, align);
    const he_hdg = he ? parseHeading(he, le_hdg !== null ? ((le_hdg + 180) % 360 || 360) : null) : null;
    list.push({
      name: r.id,
      surface: r.surface === 'H' ? 'ASP' : (r.surface || ''),
      lighted: true,
      closed: false,
      length_ft,
      length_m: length_ft ? Math.round(length_ft * 0.3048) : null,
      width_ft,
      width_m: width_ft ? Math.round(width_ft * 0.3048) : null,
      ends: [
        { ident: le, heading: le_hdg },
        ...(he ? [{ ident: he, heading: he_hdg }] : [])
      ]
    });
  }
  return list;
}

async function handleRunways(urlObj, res) {
  const airport = (urlObj.searchParams.get('airport') || '').toUpperCase().trim();
  if (!/^[A-Z0-9]{4}$/.test(airport)) {
    return sendJson(res, 400, { error: 'Geçersiz ICAO kodu.' });
  }
  const localRunways = runwayIndex[airport] || [];
  const localCoords = airportCoords[airport] || {};
  const awc = await fetchAwcAirportMeta(airport);

  const runways = localRunways.length > 0 ? localRunways : convertAwcRunways(awc?.awcRunways);
  const lat = localCoords.lat ?? awc?.lat ?? null;
  const lon = localCoords.lon ?? awc?.lon ?? null;
  const elev_ft = localCoords.elev_ft ?? awc?.elev_ft ?? null;
  const elev_m = localCoords.elev_m ?? awc?.elev_m ?? (elev_ft !== null ? Math.round(elev_ft * 0.3048) : null);

  const meta = {
    icao: airport,
    iata: awc?.iata || null,
    name: awc?.name || null,
    country: awc?.country || null,
    lat,
    lon,
    elev_ft,
    elev_m,
    magdec: awc?.magdec || null,
    freqs: awc?.freqs || null,
  };

  sendJson(res, 200, { airport, runways, meta });
}

// ── 3. Sayısal Hava Tahmin Modelleri (NWP: ECMWF + GFS + ICON) Endpoint ──
async function handleNwp(urlObj, res) {
  const lat = parseFloat(urlObj.searchParams.get('lat'));
  const lon = parseFloat(urlObj.searchParams.get('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return sendJson(res, 400, { error: 'Geçersiz koordinat.' });
  }

  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  const cached = nwpCache.get(key);
  if (cached && Date.now() - cached.time < NWP_CACHE_TTL) {
    return send(res, 200, cached.data, 'application/json; charset=utf-8');
  }

  const apiUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    `&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m,wind_speed_80m,wind_direction_80m,wind_speed_100m,wind_direction_100m,temperature_2m,pressure_msl,precipitation` +
    `&models=best_match,ecmwf_ifs025,gfs_seamless,icon_seamless` +
    `&wind_speed_unit=kn&past_days=2&forecast_days=2&timezone=GMT`;

  try {
    const upstream = await fetchUpstream(apiUrl, { timeout: 10000 });
    if (upstream.statusCode !== 200) {
      return sendJson(res, 502, { error: `NWP servis hatası: HTTP ${upstream.statusCode}` });
    }
    nwpCache.set(key, { time: Date.now(), data: upstream.body });
    send(res, 200, upstream.body, 'application/json; charset=utf-8');
  } catch (e) {
    sendJson(res, 502, { error: `NWP bağlantı hatası: ${e.message}` });
  }
}

// ── 4. Topografya & Vadi Kanalize Olma (DEM) Endpoint ──
function destinationPoint(lat, lon, bearingDeg, distKm) {
  const R = 6371;
  const brng = (bearingDeg * Math.PI) / 180;
  const lat1 = (lat * Math.PI) / 180;
  const lon1 = (lon * Math.PI) / 180;
  const dByR = distKm / R;

  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(dByR) + Math.cos(lat1) * Math.sin(dByR) * Math.cos(brng)
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(brng) * Math.sin(dByR) * Math.cos(lat1),
      Math.cos(dByR) - Math.sin(lat1) * Math.sin(lat2)
    );
  return {
    lat: +((lat2 * 180) / Math.PI).toFixed(4),
    lon: +((lon2 * 180) / Math.PI).toFixed(4),
  };
}

async function handleTerrain(urlObj, res) {
  const lat = parseFloat(urlObj.searchParams.get('lat'));
  const lon = parseFloat(urlObj.searchParams.get('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return sendJson(res, 400, { error: 'Geçersiz koordinat.' });
  }

  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = terrainCache.get(key);
  if (cached && Date.now() - cached.time < TERRAIN_CACHE_TTL) {
    return sendJson(res, 200, cached.data);
  }

  const azimuths = [0, 45, 90, 135, 180, 225, 270, 315];
  const labels = ['K', 'KD', 'D', 'GD', 'G', 'GB', 'B', 'KB'];
  const pts = [{ lat: +lat.toFixed(4), lon: +lon.toFixed(4) }];
  for (const az of azimuths) pts.push(destinationPoint(lat, lon, az, 8));
  for (const az of azimuths) pts.push(destinationPoint(lat, lon, az, 18));

  const lats = pts.map((p) => p.lat).join(',');
  const lons = pts.map((p) => p.lon).join(',');

  try {
    const upstream = await fetchUpstream(
      `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`,
      { timeout: 8000 }
    );
    if (upstream.statusCode !== 200) {
      return sendJson(res, 502, { error: `DEM servis hatası: HTTP ${upstream.statusCode}` });
    }
    const parsed = JSON.parse(upstream.body);
    const elevs = parsed.elevation;
    if (!Array.isArray(elevs) || elevs.length < 17) {
      return sendJson(res, 502, { error: 'Eksik DEM verisi.' });
    }

    const centerElevM = Math.round(elevs[0]);
    const sectors = azimuths.map((az, i) => {
      const e8 = Math.round(elevs[1 + i]);
      const e18 = Math.round(elevs[9 + i]);
      const peak = Math.max(e8, e18);
      const reliefM = Math.max(0, peak - centerElevM);
      return { azimuth: az, label: labels[i], elev8km: e8, elev18km: e18, reliefM };
    });

    // 4 çift yönlü eksen (0/180, 45/225, 90/270, 135/315): vadi ekseni = kendi boyunca alçak, dik eksende yüksek sırt
    let bestAxis = null;
    let bestContrast = -Infinity;
    for (let i = 0; i < 4; i++) {
      const along = (sectors[i].reliefM + sectors[i + 4].reliefM) / 2;
      const perpIdx = (i + 2) % 4;
      const cross = (sectors[perpIdx].reliefM + sectors[perpIdx + 4].reliefM) / 2;
      const contrast = cross - along;
      if (contrast > bestContrast) {
        bestContrast = contrast;
        bestAxis = {
          axisDeg: azimuths[i],
          recipDeg: azimuths[i + 4],
          label: `${labels[i]}–${labels[i + 4]}`,
          alongReliefM: Math.round(along),
          crossReliefM: Math.round(cross),
          contrastM: Math.round(contrast),
        };
      }
    }

    const maxReliefM = Math.max(...sectors.map((s) => s.reliefM));
    const meanReliefM = Math.round(sectors.reduce((s, x) => s + x.reliefM, 0) / sectors.length);
    // Kanalize olma katsayısı (0..1): dik sırt >= 300m ve kontrast >= 180m olduğunda belirginleşir
    let channellingIndex = 0;
    if (bestAxis && bestAxis.crossReliefM >= 250 && bestAxis.contrastM >= 140) {
      channellingIndex = Math.min(0.85, +((bestAxis.contrastM - 100) / 900).toFixed(2));
    }

    const result = {
      centerElevM,
      maxReliefM,
      meanReliefM,
      channellingIndex,
      valleyAxis: bestAxis,
      sectors,
    };
    terrainCache.set(key, { time: Date.now(), data: result });
    sendJson(res, 200, result);
  } catch (e) {
    sendJson(res, 502, { error: `DEM bağlantı hatası: ${e.message}` });
  }
}

// ── 5. Gerçek Zamanlı D-ATIS Endpoint (FAA SWIM + Uluslararası ACARS) ──
function parseAtisGuruHtml(html, airport) {
  // Blazor SSR şablonunda son <template blazor-component-id="15"> gerçek kartları içerir
  const ssrIdx = html.lastIndexOf('<blazor-ssr>');
  const scope = ssrIdx !== -1 ? html.slice(ssrIdx) : html;
  if (/No ATIS available/i.test(scope) && !/<div class="atis">/i.test(scope)) {
    return [];
  }

  const reports = [];
  const cardRegex = /<div class="card-body">\s*<h5[^>]*>([\s\S]*?)<\/h5>(?:\s*<h6[^>]*?(?:title="([^"]*)")?[^>]*>([\s\S]*?)<\/h6>)?\s*<div class="atis">([\s\S]*?)<\/div>/gi;
  let m;
  while ((m = cardRegex.exec(scope)) !== null) {
    const titleRaw = decodeHtmlEntities(m[1]).replace(/<[^>]+>/g, '').trim();
    if (!/ATIS/i.test(titleRaw)) continue; // METAR ve TAF kartlarını atla

    const reqTitle = decodeHtmlEntities(m[2] || '').trim();
    const subTime = decodeHtmlEntities(m[3] || '').replace(/<[^>]+>/g, '').trim();
    const rawText = decodeHtmlEntities(m[4] || '')
      .replace(/<[^>]+>/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/\t/g, ' ')
      .replace(/[ ]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (!rawText) continue;

    let type = 'combined';
    if (/arrival/i.test(titleRaw) || /\bARR\s+ATIS\b/i.test(rawText)) type = 'arrival';
    else if (/departure/i.test(titleRaw) || /\bDEP\s+ATIS\b/i.test(rawText)) type = 'departure';

    const codeMatch =
      rawText.match(/\b(?:ATIS|INFO|INFORMATION)\s+([A-Z])\b/i) ||
      rawText.match(/\bEND\s+OF\s+ATIS\s+([A-Z])\b/i);
    const timeMatch = rawText.match(/\b(\d{4})Z\b/);

    let updatedAt = null;
    let ageMinutes = null;
    const subIso = subTime.match(/(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s*UTC/i);
    if (subIso) {
      updatedAt = `${subIso[1]}T${subIso[2]}:00Z`;
      const dt = Date.parse(updatedAt);
      if (!isNaN(dt)) ageMinutes = Math.max(0, Math.round((Date.now() - dt) / 60000));
    }

    const requestedBy = reqTitle.replace(/^Requested by\s*/i, '').trim() || null;

    reports.push({
      airport,
      type,
      code: codeMatch ? codeMatch[1].toUpperCase() : null,
      timeUtc: timeMatch ? `${timeMatch[1]}Z` : null,
      updatedAt,
      ageMinutes,
      stale: ageMinutes !== null ? ageMinutes > 120 : false,
      requestedBy,
      raw: rawText,
    });
  }
  return reports;
}

async function handleDatis(urlObj, res) {
  const airport = (urlObj.searchParams.get('airport') || '').toUpperCase().trim();
  if (!/^[A-Z0-9]{4}$/.test(airport)) {
    return sendJson(res, 400, { error: 'Geçersiz ICAO kodu.' });
  }

  const cached = datisCache.get(airport);
  if (cached && Date.now() - cached.time < DATIS_CACHE_TTL) {
    return sendJson(res, 200, cached.data);
  }

  // 1) FAA SWIM (datis.clowd.io) — ABD meydanları için resmi dijital veri hattı
  const tryFaa = async () => {
    try {
      const r = await fetchUpstream(`https://datis.clowd.io/api/${airport}`, { timeout: 6000 });
      if (r.statusCode === 200 && r.body.trim().startsWith('[')) {
        const arr = JSON.parse(r.body);
        if (Array.isArray(arr) && arr.length > 0 && arr[0].datis) {
          return arr.map((item) => {
            const raw = String(item.datis || '').trim();
            const tm = raw.match(/\b(\d{4})Z\b/);
            const updatedAt = item.updatedAt || null;
            let ageMinutes = null;
            if (updatedAt && !isNaN(Date.parse(updatedAt))) {
              ageMinutes = Math.max(0, Math.round((Date.now() - Date.parse(updatedAt)) / 60000));
            }
            return {
              airport,
              type: item.type || 'combined',
              code: item.code ? String(item.code).toUpperCase() : null,
              timeUtc: tm ? `${tm[1]}Z` : (item.time ? `${item.time}Z` : null),
              updatedAt,
              ageMinutes,
              stale: ageMinutes !== null ? ageMinutes > 120 : false,
              requestedBy: null,
              raw,
            };
          });
        }
      }
    } catch (_) {}
    return null;
  };

  // 2) Uluslararası Canlı ACARS D-ATIS (atis.guru) — LTFM, EGLL, EDDF, LFPG, EHAM vb.
  const tryAcars = async () => {
    try {
      const r = await fetchUpstream(`https://atis.guru/atis/${airport}`, {
        timeout: 7000,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MetarWindBriefing/2.0)' },
      });
      if (r.statusCode === 200 && r.body) {
        const parsed = parseAtisGuruHtml(r.body, airport);
        if (parsed.length > 0) return parsed;
      }
    } catch (_) {}
    return null;
  };

  // ABD ICAO ön ekleri için önce FAA SWIM, diğerleri için paralel/ACARS öncelikli sorgu
  let reports = null;
  let source = null;

  if (/^(K|P|TJ|TI)/.test(airport)) {
    reports = await tryFaa();
    if (reports) source = 'FAA SWIM D-ATIS';
    else {
      reports = await tryAcars();
      if (reports) source = 'ACARS D-ATIS Veri Hattı';
    }
  } else {
    const [acarsRes, faaRes] = await Promise.all([tryAcars(), tryFaa()]);
    if (faaRes && faaRes.length) {
      reports = faaRes;
      source = 'FAA SWIM D-ATIS';
    } else if (acarsRes && acarsRes.length) {
      reports = acarsRes;
      source = 'ACARS Canlı D-ATIS Veri Hattı';
    }
  }

  const payload = {
    airport,
    available: Boolean(reports && reports.length > 0),
    source,
    fetchedAt: new Date().toISOString(),
    reports: reports || [],
  };

  datisCache.set(airport, { time: Date.now(), data: payload });
  sendJson(res, 200, payload);
}

// ── 6. NOTAM Endpoint (Opsiyonel Canlı API Anahtarlı Sağlayıcılar + Resmi Portal Bağlantıları) ──
function getNotamPortalLinks(airport) {
  const links = [
    { label: 'FAA NOTAM Search', url: 'https://notams.aim.faa.gov/notamSearch/nsapp.html#/' },
    { label: 'Eurocontrol / Autorouter', url: 'https://www.autorouter.aero/notam' },
  ];
  if (/^LT/.test(airport)) {
    links.unshift({ label: 'DHMİ AIS (Türkiye)', url: 'https://www.dhmi.gov.tr/Sayfalar/NotamSorgulama.aspx' });
  }
  return links;
}

async function handleNotam(urlObj, res) {
  const airport = (urlObj.searchParams.get('airport') || '').toUpperCase().trim();
  if (!/^[A-Z0-9]{4}$/.test(airport)) {
    return sendJson(res, 400, { error: 'Geçersiz ICAO kodu.' });
  }

  const cached = notamCache.get(airport);
  if (cached && Date.now() - cached.time < NOTAM_CACHE_TTL) {
    return sendJson(res, 200, cached.data);
  }

  const configuredProviders = [];
  if (process.env.SKYLINK_API_KEY) configuredProviders.push('SkyLink');
  if (process.env.AVWX_API_TOKEN) configuredProviders.push('AVWX');
  if (process.env.NOTAMIFY_API_KEY) configuredProviders.push('Notamify');
  if (process.env.AUTOROUTER_TOKEN) configuredProviders.push('Autorouter');
  if (process.env.FAA_NOTAM_CLIENT_ID && process.env.FAA_NOTAM_CLIENT_SECRET) configuredProviders.push('FAA');

  const portals = getNotamPortalLinks(airport);
  let source = null;
  let rawTexts = [];
  let lastError = null;

  // 0) SkyLink API (SKYLINK_API_KEY tanımlıysa)
  if (rawTexts.length === 0 && process.env.SKYLINK_API_KEY) {
    try {
      const r = await fetchUpstream(`https://data.skylinkapi.com/v3.1/notams/${airport}`, {
        timeout: 8000,
        headers: { 'x-api-key': process.env.SKYLINK_API_KEY, Accept: 'application/json' },
      });
      if (r.statusCode === 200) {
        const data = JSON.parse(r.body);
        const list = Array.isArray(data?.notams) ? data.notams : (Array.isArray(data) ? data : []);
        const texts = list
          .map((x) => {
            if (x?.raw) return x.raw;
            if (!x?.body) return '';
            const head = [x.notam_id ? `${x.notam_id} NOTAM${x.type || 'N'}` : ''].filter(Boolean).join(' ');
            const meta = [
              x.location ? `A) ${x.location}` : `A) ${airport}`,
              x.effective ? `B) ${x.effective}` : '',
              x.expiration ? `C) ${x.expiration}` : '',
            ].filter(Boolean).join(' ');
            return [head, meta, `E) ${x.body}`].filter(Boolean).join('\n');
          })
          .filter(Boolean);
        if (texts.length > 0) {
          rawTexts = texts;
          source = 'SkyLink Canlı NOTAM API';
        }
      } else {
        lastError = `SkyLink HTTP ${r.statusCode}`;
      }
    } catch (e) {
      lastError = `SkyLink: ${e.message}`;
    }
  }

  // 1) AVWX API (AVWX_API_TOKEN tanımlıysa)
  if (rawTexts.length === 0 && process.env.AVWX_API_TOKEN) {
    try {
      const r = await fetchUpstream(`https://avwx.rest/api/notam/${airport}`, {
        timeout: 8000,
        headers: { Authorization: `Bearer ${process.env.AVWX_API_TOKEN}`, Accept: 'application/json' },
      });
      if (r.statusCode === 200) {
        const data = JSON.parse(r.body);
        const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
        const texts = list.map((x) => x?.raw || x?.body || '').filter(Boolean);
        if (texts.length > 0) {
          rawTexts = texts;
          source = 'AVWX Canlı NOTAM API';
        }
      } else if (r.statusCode === 403) {
        let msg = 'AVWX HTTP 403';
        try {
          const errData = JSON.parse(r.body);
          const detail = errData?.meta?.validation_error || errData?.error || '';
          if (/enterprise|plan/i.test(detail)) {
            msg = 'AVWX NOTAM uç noktası Enterprise planı gerektiriyor (mevcut plan: free)';
          }
        } catch { /* ignore */ }
        lastError = msg;
      } else {
        lastError = `AVWX HTTP ${r.statusCode}`;
      }
    } catch (e) {
      lastError = `AVWX: ${e.message}`;
    }
  }

  // 2) Notamify API (NOTAMIFY_API_KEY tanımlıysa)
  if (rawTexts.length === 0 && process.env.NOTAMIFY_API_KEY) {
    try {
      const r = await fetchUpstream(`https://api.notamify.com/api/v2/notams?location=${airport}`, {
        timeout: 8000,
        headers: { Authorization: `Bearer ${process.env.NOTAMIFY_API_KEY}`, Accept: 'application/json' },
      });
      if (r.statusCode === 200) {
        const data = JSON.parse(r.body);
        const list = Array.isArray(data?.notams) ? data.notams : (Array.isArray(data) ? data : []);
        const texts = list.map((x) => x?.icao_message || x?.raw || x?.message || '').filter(Boolean);
        if (texts.length > 0) {
          rawTexts = texts;
          source = 'Notamify Canlı NOTAM API';
        }
      } else {
        lastError = `Notamify HTTP ${r.statusCode}`;
      }
    } catch (e) {
      lastError = `Notamify: ${e.message}`;
    }
  }

  // 3) Autorouter Aero API (AUTOROUTER_TOKEN tanımlıysa)
  if (rawTexts.length === 0 && process.env.AUTOROUTER_TOKEN) {
    try {
      const itemas = encodeURIComponent(JSON.stringify([airport]));
      const r = await fetchUpstream(`https://api.autorouter.aero/v1.0/notam?itemas=${itemas}&offset=0&limit=100`, {
        timeout: 8000,
        headers: { Authorization: `Bearer ${process.env.AUTOROUTER_TOKEN}`, Accept: 'application/json' },
      });
      if (r.statusCode === 200) {
        const data = JSON.parse(r.body);
        const rows = Array.isArray(data?.rows) ? data.rows : [];
        const texts = rows
          .map((row) => {
            if (row.raw) return row.raw;
            const id = `${row.series || ''}${String(row.number || '').padStart(4, '0')}/${String(row.year || '').slice(-2)}`;
            const q = row.code23 || row.code45 ? `Q) ${row.fir || ''}/Q${row.code23 || 'XX'}${row.code45 || 'XX'}/${row.traffic || ''}/${row.purpose || ''}/${row.scope || ''}/${row.lower ?? '000'}/${row.upper ?? '999'}/` : '';
            const a = row.itema ? `A) ${Array.isArray(row.itema) ? row.itema.join(' ') : row.itema}` : `A) ${airport}`;
            const e = row.iteme || '';
            return [id, 'NOTAMN', q, a, e ? `E) ${e}` : ''].filter(Boolean).join('\n');
          })
          .filter(Boolean);
        if (texts.length > 0) {
          rawTexts = texts;
          source = 'Autorouter Eurocontrol NOTAM API';
        }
      } else {
        lastError = `Autorouter HTTP ${r.statusCode}`;
      }
    } catch (e) {
      lastError = `Autorouter: ${e.message}`;
    }
  }

  // 4) FAA External NOTAM API (FAA_NOTAM_CLIENT_ID & FAA_NOTAM_CLIENT_SECRET tanımlıysa)
  if (rawTexts.length === 0 && process.env.FAA_NOTAM_CLIENT_ID && process.env.FAA_NOTAM_CLIENT_SECRET) {
    try {
      const r = await fetchUpstream(`https://external-api.faa.gov/notamapi/v1/notams?icaoLocation=${airport}&responseFormat=geoJson&pageSize=100`, {
        timeout: 8000,
        headers: {
          client_id: process.env.FAA_NOTAM_CLIENT_ID,
          client_secret: process.env.FAA_NOTAM_CLIENT_SECRET,
          Accept: 'application/json',
        },
      });
      if (r.statusCode === 200) {
        const data = JSON.parse(r.body);
        const items = Array.isArray(data?.items) ? data.items : [];
        const texts = items
          .map((it) => it?.properties?.coreNOTAMData?.notamTranslation?.[0]?.simpleText
            || it?.properties?.coreNOTAMData?.notam?.text
            || it?.properties?.coreNOTAMData?.notamTranslation?.[0]?.formattedText
            || '')
          .filter(Boolean);
        if (texts.length > 0) {
          rawTexts = texts;
          source = 'FAA External NOTAM API';
        }
      } else {
        lastError = `FAA HTTP ${r.statusCode}`;
      }
    } catch (e) {
      lastError = `FAA: ${e.message}`;
    }
  }

  const payload = {
    airport,
    available: rawTexts.length > 0,
    source,
    configuredProviders,
    reason: rawTexts.length > 0
      ? null
      : (configuredProviders.length === 0 ? 'no_api_key' : (lastError ? 'provider_error' : 'empty')),
    error: lastError,
    portals,
    fetchedAt: new Date().toISOString(),
    rawText: rawTexts.join('\n\n'),
    count: rawTexts.length,
  };

  notamCache.set(airport, { time: Date.now(), data: payload });
  sendJson(res, 200, payload);
}

// ── HTTP Sunucusu ──
const server = http.createServer((req, res) => {
  const ip = req.socket.remoteAddress || 'unknown';
  let urlObj;
  try {
    urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return send(res, 400, 'Bad request');
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, 'Method not allowed');
  }

  if (urlObj.pathname.startsWith('/api/')) {
    if (rateLimited(ip)) return send(res, 429, 'Çok fazla istek, lütfen biraz bekleyin.');

    if (urlObj.pathname === '/api/runways') { handleRunways(urlObj, res); return; }
    if (urlObj.pathname === '/api/metar') { handleMetar(urlObj, res); return; }
    if (urlObj.pathname === '/api/nwp') { handleNwp(urlObj, res); return; }
    if (urlObj.pathname === '/api/terrain') { handleTerrain(urlObj, res); return; }
    if (urlObj.pathname === '/api/datis') { handleDatis(urlObj, res); return; }
    if (urlObj.pathname === '/api/notam') { handleNotam(urlObj, res); return; }
    return send(res, 404, 'Not found');
  }

  // Statik dosyalar: yalnızca beyaz listedekiler
  const entry = PUBLIC_FILES[urlObj.pathname];
  if (!entry) return send(res, 404, 'Not found');
  fs.readFile(path.join(DIR, entry.file), (err, content) => {
    if (err) return send(res, 404, 'Not found');
    send(res, 200, content, entry.type);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  ✈️  METAR & Havacılık Brifing Sistemi`);
  console.log(`  ─────────────────────────────────────`);
  console.log(`  🌐 http://localhost:${PORT}`);
  console.log(`  Durdurmak için Ctrl+C\n`);
});
