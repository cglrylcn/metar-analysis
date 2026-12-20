const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8787;
const DIR = __dirname;

// Yalnızca bu dosyalar dışarıya servis edilir (server.js, runways.csv, .git vb. sızmaz)
const PUBLIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
};

const METAR_CACHE_TTL = 60 * 1000;      // 1 dk
const UPSTREAM_TIMEOUT = 15 * 1000;     // 15 sn
const RATE_LIMIT_WINDOW = 60 * 1000;
const RATE_LIMIT_MAX = 60;              // IP başına dakikada 60 istek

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

// ── Runway Database Indexer ──
function parseHeading(ident, rawHeading) {
  if (rawHeading && !isNaN(parseFloat(rawHeading))) return parseFloat(rawHeading);
  const m = ident.match(/^(\d{1,2})/);
  if (m) {
    let num = parseInt(m[1]) * 10;
    if (num === 0) num = 360;
    return num;
  }
  return null;
}

const runwayIndex = {};
try {
  const csvPath = path.join(DIR, 'runways.csv');
  if (fs.existsSync(csvPath)) {
    const lines = fs.readFileSync(csvPath, 'utf8').split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = parseCsvLine(line);
      if (parts.length < 15) continue;
      const ident = parts[2].toUpperCase();
      const le_ident = parts[8] || '';
      const he_ident = parts[14] || '';
      if (!le_ident) continue;

      const le_hdg = parseHeading(le_ident, parts[12]);
      const he_hdg = he_ident ? parseHeading(he_ident, parts[18]) : (le_hdg ? (le_hdg + 180) % 360 || 360 : null);
      const length_ft = parseInt(parts[3]) || null;
      const width_ft = parseInt(parts[4]) || null;
      const surface = parts[5] || '';
      const closed = parts[7] === '1';

      if (!runwayIndex[ident]) runwayIndex[ident] = [];
      runwayIndex[ident].push({
        name: he_ident ? `${le_ident}/${he_ident}` : le_ident,
        surface,
        closed,
        length_ft,
        length_m: length_ft ? Math.round(length_ft * 0.3048) : null,
        width_ft,
        width_m: width_ft ? Math.round(width_ft * 0.3048) : null,
        ends: [
          { ident: le_ident, heading: le_hdg },
          ...(he_ident ? [{ ident: he_ident, heading: he_hdg }] : [])
        ]
      });
    }
    console.log(`  ✈️  Pist veritabanı yüklendi (${Object.keys(runwayIndex).length} meydan)`);
  }
} catch (e) {
  console.error('Pist veritabanı yüklenirken hata:', e.message);
}

// ── Basit IP bazlı hız sınırı ──
const hits = new Map();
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
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of hits) if (now - rec.start > RATE_LIMIT_WINDOW) hits.delete(ip);
  for (const [k, v] of metarCache) if (now - v.time > METAR_CACHE_TTL) metarCache.delete(k);
}, RATE_LIMIT_WINDOW).unref();

const metarCache = new Map();

function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    ...extra
  });
  res.end(body);
}

function handleMetar(urlObj, res) {
  const ids = (urlObj.searchParams.get('ids') || '').toUpperCase().trim();
  if (!/^[A-Z0-9]{4}$/.test(ids)) {
    return send(res, 400, 'Geçersiz ICAO kodu (4 karakter olmalı).');
  }
  let hours = parseInt(urlObj.searchParams.get('hours') || '72');
  if (!Number.isFinite(hours) || hours < 1) hours = 72;
  hours = Math.min(hours, 72);
  const taf = urlObj.searchParams.get('taf') === 'true' ? 'true' : 'false';

  // Sorgu dışarıdan kopyalanmaz; yalnızca doğrulanmış parametreler gönderilir
  const query = `ids=${ids}&format=raw&hours=${hours}&taf=${taf}`;
  const cached = metarCache.get(query);
  if (cached && Date.now() - cached.time < METAR_CACHE_TTL) {
    return send(res, 200, cached.data);
  }

  const upstreamReq = https.get(
    `https://aviationweather.gov/api/data/metar?${query}`,
    { headers: { 'User-Agent': 'MetarWindApp/1.0' }, timeout: UPSTREAM_TIMEOUT },
    (upstream) => {
      let data = '';
      upstream.setEncoding('utf8');
      upstream.on('data', chunk => data += chunk);
      upstream.on('end', () => {
        if (upstream.statusCode !== 200) {
          // 204 = veri yok; diğer hataları 502 olarak ilet
          const status = upstream.statusCode === 204 ? 200 : 502;
          return send(res, status, status === 200 ? '' : `Upstream error: HTTP ${upstream.statusCode}`);
        }
        metarCache.set(query, { time: Date.now(), data });
        send(res, 200, data);
      });
    }
  );
  upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('zaman aşımı')));
  upstreamReq.on('error', (e) => {
    if (!res.headersSent) send(res, 502, `Upstream error: ${e.message}`);
  });
}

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
    if (rateLimited(ip)) return send(res, 429, 'Çok fazla istek, lütfen bekleyin.');

    if (urlObj.pathname === '/api/runways') {
      const airport = (urlObj.searchParams.get('airport') || '').toUpperCase().trim();
      const runways = runwayIndex[airport] || [];
      return send(res, 200, JSON.stringify({ airport, runways }), 'application/json; charset=utf-8');
    }
    if (urlObj.pathname === '/api/metar') return handleMetar(urlObj, res);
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
  console.log(`\n  ✈️  METAR Rüzgar Tahmin Sistemi`);
  console.log(`  ─────────────────────────────`);
  console.log(`  🌐 http://localhost:${PORT}`);
  console.log(`  Durdurmak için Ctrl+C\n`);
});
