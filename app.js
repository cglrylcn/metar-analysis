/* ═══════════════════════════════════════════════════════════════════════════
   METAR & Havacılık Operasyonel Brifing Arayüzü (app.js)
   ═══════════════════════════════════════════════════════════════════════════ */

(function () {
  'use strict';

  const Engine = window.MetarEngine;
  const STORAGE_KEY = 'metar_efb_prefs_v2';
  const NOTAM_STORAGE_KEY = 'metar_efb_notams_v1';
  const STARTER_AIRPORTS = ['LTFM', 'KJFK', 'EGLL', 'UUWW', 'LTCD', 'LTBA'];

  // Uygulama durumu
  const state = {
    bundles: [],           // Analiz edilen meydan paketleri (1..4)
    activeIcao: null,      // Seçili meydan
    activeView: 'full',    // 'full' | 'datis-metar'
    quickDmBundle: null,   // Sadece D-ATIS & METAR sekmesinde çekilen hızlı sorgu sonucu
    runwayMode: 'forecast',// 'forecast' | 'metar'
    notamFilter: 'all',    // 'all' | 'active' | 'critical' | 'high' | 'medium'
    favorites: ['LTFM', 'KJFK'],
    recents: [],
    preset: 'A320',
    limits: { ...Engine.AIRCRAFT_PRESETS.A320 },
    conditionOverride: 'auto',
    chartPoints: [],
    hoveredPointIndex: -1,
  };

  function loadAllSavedNotams() {
    try {
      const raw = localStorage.getItem(NOTAM_STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  function loadSavedNotams(icao) {
    const all = loadAllSavedNotams();
    return all[icao] || null;
  }

  function saveNotams(icao, rawText, isSample = false) {
    try {
      const all = loadAllSavedNotams();
      all[icao] = { rawText, isSample, savedAt: new Date().toISOString() };
      localStorage.setItem(NOTAM_STORAGE_KEY, JSON.stringify(all));
    } catch (_) {}
  }

  function clearSavedNotams(icao) {
    try {
      const all = loadAllSavedNotams();
      delete all[icao];
      localStorage.setItem(NOTAM_STORAGE_KEY, JSON.stringify(all));
    } catch (_) {}
  }

  // ── Güvenli HTML Kaçış Yardımcısı (XSS Koruması) ──
  function esc(val) {
    if (val === null || val === undefined) return '';
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove('show'), 2800);
  }

  // ── Yön & Rüzgar Biçimlendiricileri ──
  function dirText(deg) {
    if (deg === null || deg === undefined) return 'VRB';
    const dirs = ['K', 'KKD', 'KD', 'DKD', 'D', 'DGD', 'GD', 'GGD', 'G', 'GGB', 'GB', 'BGB', 'B', 'BKB', 'KB', 'KKB'];
    return dirs[Math.round(deg / 22.5) % 16];
  }

  function dirTextLong(deg) {
    if (deg === null || deg === undefined) return 'Değişken / Sakin';
    const dirs = [
      'Kuzey', 'Kuzey-Kuzeydoğu', 'Kuzeydoğu', 'Doğu-Kuzeydoğu',
      'Doğu', 'Doğu-Güneydoğu', 'Güneydoğu', 'Güney-Güneydoğu',
      'Güney', 'Güney-Güneybatı', 'Güneybatı', 'Batı-Güneybatı',
      'Batı', 'Batı-Kuzeybatı', 'Kuzeybatı', 'Kuzey-Kuzeybatı'
    ];
    return dirs[Math.round(deg / 22.5) % 16];
  }

  function formatWindDir(dir, vrb, speed) {
    if (speed !== undefined && speed <= 1 && !vrb && dir === null) return 'SAKİN';
    if (vrb || dir === null || dir === undefined) return 'VRB';
    return `${String(dir).padStart(3, '0')}°`;
  }

  function windTag(speed) {
    if (speed <= 2) return '<span class="tag tag-calm">Sakin</span>';
    if (speed <= 7) return '<span class="tag tag-light">Hafif</span>';
    if (speed <= 15) return '<span class="tag tag-moderate">Orta</span>';
    if (speed <= 25) return '<span class="tag tag-strong">Kuvvetli</span>';
    return '<span class="tag tag-severe">Şiddetli</span>';
  }

  function windColor(speed) {
    if (speed <= 2) return '#34d399';
    if (speed <= 7) return '#38bdf8';
    if (speed <= 15) return '#fbbf24';
    if (speed <= 25) return '#fb923c';
    return '#f87171';
  }

  // ── LocalStorage Tercihleri (Favoriler, Son Aramalar, Uçak Limitleri) ──
  function loadPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (Array.isArray(p.favorites)) state.favorites = p.favorites.filter((x) => /^[A-Z0-9]{4}$/.test(x)).slice(0, 12);
      if (Array.isArray(p.recents)) state.recents = p.recents.filter((x) => /^[A-Z0-9]{4}$/.test(x)).slice(0, 10);
      if (p.preset && Engine.AIRCRAFT_PRESETS[p.preset]) state.preset = p.preset;
      if (p.limits && typeof p.limits === 'object') {
        state.limits = {
          ...Engine.AIRCRAFT_PRESETS[state.preset],
          maxXwDry: Number(p.limits.maxXwDry) || 38,
          maxXwWet: Number(p.limits.maxXwWet) || 29,
          maxTw: Number.isFinite(Number(p.limits.maxTw)) ? Number(p.limits.maxTw) : 10,
        };
      }
    } catch (_) {}
  }

  function savePrefs() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          favorites: state.favorites,
          recents: state.recents,
          preset: state.preset,
          limits: state.limits,
        })
      );
    } catch (_) {}
  }

  function addRecent(icao) {
    state.recents = [icao, ...state.recents.filter((x) => x !== icao)].slice(0, 8);
    savePrefs();
    renderQuickBar();
  }

  function toggleFavorite(icao) {
    if (state.favorites.includes(icao)) {
      state.favorites = state.favorites.filter((x) => x !== icao);
      showToast(`${icao} favorilerden çıkarıldı`);
    } else {
      state.favorites = [icao, ...state.favorites].slice(0, 12);
      showToast(`⭐ ${icao} favorilere eklendi`);
    }
    savePrefs();
    renderQuickBar();
    renderActiveAirport();
  }

  function renderQuickBar() {
    const bar = document.getElementById('quickBar');
    if (!bar) return;
    let html = '';

    if (state.favorites.length > 0) {
      html += '<span class="quick-label">⭐ Favoriler:</span>';
      for (const f of state.favorites) {
        html += `<button type="button" class="chip fav" data-quick-icao="${esc(f)}">★ ${esc(f)}</button>`;
      }
    }

    const nonFavRecents = state.recents.filter((r) => !state.favorites.includes(r));
    const suggestions = nonFavRecents.length > 0
      ? nonFavRecents
      : STARTER_AIRPORTS.filter((s) => !state.favorites.includes(s));

    if (suggestions.length > 0) {
      html += `<span class="quick-label" style="margin-left:6px">${nonFavRecents.length ? '🕘 Son:' : '🌍 Örnek:'}</span>`;
      for (const r of suggestions.slice(0, 6)) {
        html += `<button type="button" class="chip" data-quick-icao="${esc(r)}">${esc(r)}</button>`;
      }
    }

    bar.innerHTML = html;
  }

  // ── Uçak Limit Kontrolleri ──
  function syncLimitInputsFromState() {
    document.getElementById('aircraftPreset').value = state.preset;
    document.getElementById('limitXwDry').value = state.limits.maxXwDry;
    document.getElementById('limitXwWet').value = state.limits.maxXwWet;
    document.getElementById('limitTw').value = state.limits.maxTw;
    document.getElementById('surfaceCondSelect').value = state.conditionOverride;
  }

  function readLimitsFromInputs() {
    const presetId = document.getElementById('aircraftPreset').value;
    const base = Engine.AIRCRAFT_PRESETS[presetId] || Engine.AIRCRAFT_PRESETS.CUSTOM;
    const maxXwDry = Math.max(5, Math.min(60, parseInt(document.getElementById('limitXwDry').value, 10) || base.maxXwDry));
    const maxXwWet = Math.max(5, Math.min(55, parseInt(document.getElementById('limitXwWet').value, 10) || base.maxXwWet));
    const maxTw = Math.max(0, Math.min(25, parseInt(document.getElementById('limitTw').value, 10) || 0));
    state.conditionOverride = document.getElementById('surfaceCondSelect').value || 'auto';
    state.limits = { ...base, maxXwDry, maxXwWet, maxTw };
    savePrefs();
  }

  function recomputeRunwaysAndTimelineLive() {
    readLimitsFromInputs();
    if (!state.bundles.length) return;
    for (const b of state.bundles) {
      let cond = state.conditionOverride;
      if (cond === 'auto') {
        if (b.lastMetar.wx.contaminated || b.forecast.tafEval?.wx?.contaminated) cond = 'contaminated';
        else if (b.lastMetar.wx.wetRunway || b.datis.isWetFromAtis || (b.forecast.nwpEval?.precipMm || 0) >= 0.4) cond = 'wet';
        else cond = 'dry';
      }
      b.effectiveCondition = cond;
      b.rwyForecastEval = Engine.evaluateRunwaysForWind(
        b.runways,
        { dir: b.forecast.dir, speed: b.forecast.speed, gust: b.forecast.gust, vrb: b.forecast.vrb },
        state.limits,
        cond,
        b.densityAlt,
        b.datis,
        b.forecast.sigmaKt
      );
      b.rwyMetarEval = Engine.evaluateRunwaysForWind(
        b.runways,
        { dir: b.lastMetar.wind.dir, speed: b.lastMetar.wind.speed, gust: b.lastMetar.wind.gust, vrb: b.lastMetar.wind.vrb },
        state.limits,
        cond,
        b.densityAlt,
        b.datis,
        2.0
      );
      b.timeline24h = Engine.build24hRunwayTimeline({
        startDate: new Date(),
        runways: b.runways,
        metars: b.metars,
        parsedTaf: b.parsedTaf,
        parsedNwp: b.parsedNwp,
        backtest: b.backtest,
        topo: b.topo,
        qnhTrend: b.qnhTrend,
        lastMetar: b.lastMetar,
        limits: state.limits,
        condition: cond,
        densityAlt: b.densityAlt,
        datisInfo: b.datis,
      });
    }
    renderComparisonAndTabs();
    renderActiveAirport();
  }

  // ── API İstekleri ──
  async function fetchJsonSafe(url) {
    try {
      const r = await fetch(url);
      if (!r.ok) return null;
      return await r.json();
    } catch (_) {
      return null;
    }
  }

  async function analyze() {
    const primary = document.getElementById('airportInput').value.trim().toUpperCase();
    const altRaw = document.getElementById('altInput').value.trim().toUpperCase();
    const timeVal = document.getElementById('timeInput').value;

    if (!/^[A-Z0-9]{4}$/.test(primary)) {
      showError('Lütfen geçerli 4 karakterli bir ana meydan ICAO kodu girin (örn: LTFM, UUWW, KJFK).');
      return;
    }
    const alts = [...new Set(altRaw.split(/[\s,;]+/).filter(Boolean))].filter((a) => a !== primary);
    if (!alts.every((a) => /^[A-Z0-9]{4}$/.test(a))) {
      showError('Yedek meydan kodları 4 karakterli ICAO formatında olmalıdır (örn: LTBA, LTFJ).');
      return;
    }
    if (alts.length > 3) {
      showError('En fazla 3 adet yedek meydan karşılaştırabilirsiniz.');
      return;
    }
    if (!timeVal) {
      showError('Lütfen hedef tahmin saatini (UTC) seçin.');
      return;
    }

    const [targetHour, targetMin] = timeVal.split(':').map(Number);
    readLimitsFromInputs();
    const allAirports = [primary, ...alts];

    stopSummarySpeech();
    hideError();
    showLoading(true);
    document.getElementById('results').style.display = 'none';

    try {
      const metarResp = await fetch(`/api/metar?ids=${encodeURIComponent(allAirports.join(','))}&hours=72&taf=true`);
      if (!metarResp.ok) {
        const msg = await metarResp.text();
        throw new Error(msg || `METAR API hatası: ${metarResp.status}`);
      }
      const rawMetarTaf = await metarResp.text();
      if (!rawMetarTaf.trim() || rawMetarTaf.includes('<!DOCTYPE')) {
        throw new Error(`"${primary}" için METAR verisi bulunamadı. ICAO kodunu kontrol edin.`);
      }

      const byAirport = Engine.splitMetarTafByAirport(rawMetarTaf, allAirports);

      // Her meydan için paralel olarak Pist+Meta, D-ATIS, NWP ve DEM Topografya çek
      const bundles = [];
      const errors = [];

      await Promise.all(
        allAirports.map(async (icao) => {
          try {
            const grp = byAirport[icao] || { metarLines: [], tafLines: [] };
            if (!grp.metarLines.length) {
              throw new Error(`${icao}: METAR bülteni bulunamadı.`);
            }
            const [rwyData, datisData, notamData] = await Promise.all([
              fetchJsonSafe(`/api/runways?airport=${encodeURIComponent(icao)}`),
              fetchJsonSafe(`/api/datis?airport=${encodeURIComponent(icao)}`),
              fetchJsonSafe(`/api/notam?airport=${encodeURIComponent(icao)}`),
            ]);

            const runways = rwyData?.runways || [];
            const meta = rwyData?.meta || { icao };

            let nwpData = null;
            let terrainData = null;
            if (meta.lat !== null && meta.lat !== undefined && meta.lon !== null && meta.lon !== undefined) {
              [nwpData, terrainData] = await Promise.all([
                fetchJsonSafe(`/api/nwp?lat=${meta.lat}&lon=${meta.lon}`),
                fetchJsonSafe(`/api/terrain?lat=${meta.lat}&lon=${meta.lon}`),
              ]);
            }

            const bundle = Engine.analyzeAirportBundle({
              icao,
              metarLines: grp.metarLines,
              tafLines: grp.tafLines,
              runways,
              meta,
              nwpRaw: nwpData,
              terrainRaw: terrainData,
              datisRaw: datisData,
              targetHour,
              targetMin,
              limits: state.limits,
              conditionOverride: state.conditionOverride,
            });

            // NOTAM: Önce canlı API (varsa), yoksa kullanıcının bu meydan için kaydettiği metin
            let notamRawText = '';
            let notamSourceKind = 'none';
            let notamSourceLabel = '';
            if (notamData && notamData.available && notamData.rawText) {
              notamRawText = notamData.rawText;
              notamSourceKind = 'live';
              notamSourceLabel = notamData.source || 'Canlı NOTAM API';
            } else {
              const saved = loadSavedNotams(icao);
              if (saved && saved.rawText) {
                notamRawText = saved.rawText;
                notamSourceKind = saved.isSample ? 'sample' : 'manual';
                notamSourceLabel = saved.isSample ? 'Örnek NOTAM (Test Verisi)' : 'Manuel Yapıştırılan NOTAM';
              }
            }
            bundle.notam = {
              api: notamData || { airport: icao, available: false, reason: 'unavailable', portals: [] },
              rawText: notamRawText,
              sourceKind: notamSourceKind,
              sourceLabel: notamSourceLabel,
              analysis: notamRawText
                ? Engine.parseAndAnalyzeNotams(notamRawText, icao, bundle.targetDate)
                : null,
            };

            bundles.push(bundle);
          } catch (e) {
            errors.push(e.message);
          }
        })
      );

      // İstenen sırayı koru
      bundles.sort((a, b) => allAirports.indexOf(a.icao) - allAirports.indexOf(b.icao));

      if (bundles.length === 0) {
        throw new Error(errors.join(' | ') || 'Meydan analizi yapılamadı.');
      }

      if (errors.length > 0) {
        showError(`Bazı yedek meydanlar yüklenemedi: ${errors.join(' · ')}`);
      }

      state.bundles = bundles;
      state.activeIcao = bundles[0].icao;
      state.quickDmBundle = null;
      addRecent(primary);
      updateUrlParams(false);

      document.getElementById('results').style.display = 'block';
      document.getElementById('exportActions').style.display = 'flex';

      renderComparisonAndTabs();
      renderActiveAirport();
    } catch (err) {
      showError(err.message);
    } finally {
      showLoading(false);
    }
  }

  function getActiveBundle() {
    return state.bundles.find((b) => b.icao === state.activeIcao) || state.bundles[0] || null;
  }

  // ── Çoklu Meydan Karşılaştırma Tablosu & Sekmeler (Madde 12) ──
  function renderComparisonAndTabs() {
    const compCard = document.getElementById('comparisonCard');
    const tabsBar = document.getElementById('airportTabsBar');

    if (state.bundles.length <= 1) {
      compCard.style.display = 'none';
      tabsBar.style.display = 'none';
      return;
    }

    compCard.style.display = 'block';
    tabsBar.style.display = 'flex';

    // Meydan Sekmeleri
    tabsBar.innerHTML = state.bundles
      .map((b, idx) => {
        const sel = b.icao === state.activeIcao;
        const roleTag = idx === 0 ? 'ANA' : `YEDEK ${idx}`;
        return `<button type="button" role="tab" class="airport-tab" data-select-icao="${esc(b.icao)}" aria-selected="${sel ? 'true' : 'false'}">
          <span>${esc(b.icao)}</span>
          <span class="fcat-badge fcat-${esc(b.targetFlightCat.category)}" style="padding:1px 6px;font-size:0.68rem">${esc(b.targetFlightCat.category)}</span>
          <small style="color:var(--text2);font-size:0.68rem">${roleTag} · ${b.opScore}/100</small>
        </button>`;
      })
      .join('');

    // Yan Yana Karşılaştırma Tablosu
    const bestOverall = [...state.bundles].sort((a, b) => b.opScore - a.opScore)[0];
    let rows = '';
    state.bundles.forEach((b, idx) => {
      const rec = b.rwyForecastEval.recommended;
      const rwyStr = rec
        ? `Pist ${esc(rec.end.ident)} (XW ${rec.comp.crosswind} kt${rec.comp.tailwind > 0 ? `, TW ${rec.comp.tailwind} kt` : `, HW +${rec.comp.headwind} kt`})`
        : 'Pist verisi yok';
      const limitBadge = !rec
        ? '—'
        : rec.suitable
        ? '<span class="tag tag-calm">Limit İçi</span>'
        : '<span class="tag tag-severe">⛔ Limit Aşımı</span>';
      const windStr = `${formatWindDir(b.forecast.dir, b.forecast.vrb, b.forecast.speed)} / ${b.forecast.speed}${b.forecast.gust ? 'G' + b.forecast.gust : ''} kt (${b.forecast.p10Speed}–${b.forecast.p90Speed})`;
      const visCeil = `${esc(b.lastMetar.vis?.label || '—')} · ${esc(b.lastMetar.clouds?.label || '—')}`;
      const datisBadge = b.datis.available
        ? `<span class="tag tag-light">D-ATIS ${esc(b.datis.reports.map((r) => r.code || '✓').join('/'))}</span>`
        : '<span style="color:var(--text2)">Yok</span>';
      const isBest = b.icao === bestOverall.icao;

      rows += `<tr class="${b.icao === state.activeIcao ? 'highlight' : ''}" style="cursor:pointer" data-select-icao="${esc(b.icao)}">
        <td><strong>${esc(b.icao)}</strong> <small style="color:var(--text2)">${idx === 0 ? '(Ana)' : '(Yedek)'}</small>${isBest ? ' ⭐' : ''}</td>
        <td><span class="fcat-badge fcat-${esc(b.targetFlightCat.category)}">${esc(b.targetFlightCat.category)}</span></td>
        <td><strong>${esc(windStr)}</strong></td>
        <td>${rwyStr}</td>
        <td>${limitBadge}</td>
        <td>${visCeil}</td>
        <td>${datisBadge}</td>
        <td><strong style="color:${b.opScore >= 75 ? 'var(--green)' : b.opScore >= 50 ? 'var(--yellow)' : 'var(--red)'}">${b.opScore} / 100</strong></td>
      </tr>`;
    });

    compCard.innerHTML = `
      <h2>🔀 Çoklu Meydan &amp; Yedek Meydan Karşılaştırması (${esc(
        String(state.bundles[0].targetHour).padStart(2, '0') + ':' + String(state.bundles[0].targetMin).padStart(2, '0')
      )} UTC)</h2>
      <div tabindex="0" role="region" aria-label="Çoklu meydan karşılaştırma tablosu" class="table-scroll">
        <table class="metar-table">
          <thead>
            <tr>
              <th>Meydan</th><th>Kategori</th><th>Tahmin (%80 Bant)</th><th>En Uygun Pist</th><th>Uçak Limiti</th><th>Görüş &amp; Tavan</th><th>D-ATIS</th><th>Skor</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }

  function getActiveDatisMetarBundle() {
    return state.quickDmBundle || getActiveBundle();
  }

  // ── Hızlı D-ATIS & METAR Sorgusu (Tam Analiz Gerektirmez) ──
  async function fetchQuickDatisMetar(icaoOverride) {
    const input = document.getElementById('dmAirportInput');
    const errBox = document.getElementById('dmErrorBox');
    const loadingBox = document.getElementById('dmLoadingBox');
    const fetchBtn = document.getElementById('dmFetchBtn');

    const icao = String(icaoOverride || input?.value || '').trim().toUpperCase();
    if (input && icao) input.value = icao;

    if (!/^[A-Z0-9]{3,4}$/.test(icao)) {
      if (errBox) errBox.innerHTML = `<div class="error-msg">Lütfen geçerli bir ICAO kodu girin (örn: LTFM, KJFK).</div>`;
      return;
    }

    if (errBox) errBox.innerHTML = '';
    if (loadingBox) loadingBox.style.display = 'block';
    if (fetchBtn) fetchBtn.disabled = true;

    try {
      const [metarResp, datisData, rwyData] = await Promise.all([
        fetch(`/api/metar?ids=${encodeURIComponent(icao)}&hours=12&taf=false`),
        fetchJsonSafe(`/api/datis?airport=${encodeURIComponent(icao)}`),
        fetchJsonSafe(`/api/runways?airport=${encodeURIComponent(icao)}`),
      ]);

      if (!metarResp.ok) {
        const msg = await metarResp.text();
        throw new Error(msg || `METAR API hatası: ${metarResp.status}`);
      }

      const rawMetar = await metarResp.text();
      if (!rawMetar.trim() || rawMetar.includes('<!DOCTYPE')) {
        throw new Error(`"${icao}" için METAR verisi bulunamadı. ICAO kodunu kontrol edin.`);
      }

      const byAirport = Engine.splitMetarTafByAirport(rawMetar, [icao]);
      const metarLines = (byAirport[icao] || { metarLines: [] }).metarLines;
      if (!metarLines.length) {
        throw new Error(`"${icao}" için güncel METAR bülteni bulunamadı.`);
      }

      const metars = metarLines.map((line) => Engine.parseFullMetar(line)).filter(Boolean);
      if (!metars.length) {
        throw new Error(`"${icao}" METAR verisi ayrıştırılamadı.`);
      }
      metars.sort((a, b) => a.date - b.date);

      const bundle = {
        icao,
        meta: rwyData?.meta || { icao },
        datis: Engine.analyzeDatisReports(datisData),
        metars,
        lastMetar: metars[metars.length - 1],
      };

      state.quickDmBundle = bundle;
      state.recents = [icao, ...state.recents.filter((x) => x !== icao)].slice(0, 6);
      savePrefs();
      renderQuickBar();
      renderDatisMetarView(bundle);
    } catch (err) {
      if (errBox) errBox.innerHTML = `<div class="error-msg">❌ ${esc(err.message || 'Veri alınamadı.')}</div>`;
    } finally {
      if (loadingBox) loadingBox.style.display = 'none';
      if (fetchBtn) fetchBtn.disabled = false;
    }
  }

  // ── Görünüm Sekmesi Değiştirici (Tam Brifing / D-ATIS & METAR) ──
  function setActiveView(view, opts = {}) {
    const nextView = view === 'datis-metar' ? 'datis-metar' : 'full';
    state.activeView = nextView;

    const tabFull = document.getElementById('tabFullBriefing');
    const tabDm = document.getElementById('tabDatisMetar');
    const panelFull = document.getElementById('fullBriefingPanel');
    const panelDm = document.getElementById('datisMetarPanel');

    const isDm = nextView === 'datis-metar';
    if (tabFull) tabFull.setAttribute('aria-selected', isDm ? 'false' : 'true');
    if (tabDm) tabDm.setAttribute('aria-selected', isDm ? 'true' : 'false');

    if (panelFull) {
      if (isDm) panelFull.hidden = 'until-found';
      else panelFull.removeAttribute('hidden');
    }
    if (panelDm) {
      if (isDm) panelDm.removeAttribute('hidden');
      else panelDm.hidden = 'until-found';
    }

    if (opts.scrollTab !== false) {
      const activeTab = isDm ? tabDm : tabFull;
      activeTab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    if (isDm) {
      stopSummarySpeech();
      const active = getActiveDatisMetarBundle();
      const dmInput = document.getElementById('dmAirportInput');
      if (dmInput && !dmInput.value.trim()) {
        const fallback = active?.icao || document.getElementById('airportInput')?.value.trim().toUpperCase() || '';
        if (fallback) dmInput.value = fallback;
      }
      if (active) renderDatisMetarView(active);
    } else {
      const b = getActiveBundle();
      if (b) {
        requestAnimationFrame(() => {
          renderChart(b);
          drawRunwayCompass(b);
        });
      }
    }
  }

  // ── Seçili Meydan Tam Detay Görünümü ──
  function renderActiveAirport() {
    const b = getActiveBundle();
    if (!b) return;

    renderExecutiveSummary(b);
    renderOperationalAlerts(b);
    renderAirportHero(b);
    renderDatisCard(b);
    renderNotamCard(b);
    renderForecastCard(b);
    renderMeteoOpsCard(b);
    renderRunwaySection(b);
    renderBulletinsCard(b);
    renderCommentaryCard(b);
    renderBacktestCard(b);
    renderStatsCard(b);
    renderMetarTable(b.metars, b.targetHour);
    renderDatisMetarView(b);

    if (state.activeView === 'full') {
      requestAnimationFrame(() => {
        renderChart(b);
        drawRunwayCompass(b);
      });
    }
  }

  // ── Kısa Özet (Tahmin & Analiz) + Sesli Oynatma (Web Speech API) ──
  const speechState = {
    supported: typeof window !== 'undefined' && 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window,
    status: 'idle', // 'idle' | 'playing' | 'paused'
    rate: 1.0,
    icao: null,
    utterance: null,
    errorMsg: '',
  };

  function pickTurkishVoice() {
    if (!speechState.supported) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    return (
      voices.find((v) => /^tr[-_]TR$/i.test(v.lang)) ||
      voices.find((v) => /^tr\b/i.test(v.lang)) ||
      null
    );
  }

  function formatDirForSpeech(dir, vrb, speed) {
    if (speed === 0) return 'sakin';
    if (vrb || dir === null || dir === undefined) return 'değişken yönlü';
    return `${String(Math.round(dir)).padStart(3, '0')} derece`;
  }

  function analyzeMetarConditions(b) {
    const lm = b.lastMetar;
    const clouds = lm.clouds;
    const wx = lm.wx;
    const td = lm.tempData;
    const qnh = lm.qnh;
    const dQnh = b.qnhTrend?.dQnh;

    // 1) Bulutluluk
    let cloudValue = 'Veri Yok';
    let cloudNote = 'METAR bulut bilgisi yok.';
    let cloudSpeech = 'Bulut bilgisi bulunmuyor.';
    let cloudTone = 'neutral';
    if (clouds) {
      if (clouds.hasCB) {
        cloudValue = clouds.ceilingFt !== null ? `Tavan ${clouds.ceilingFt.toLocaleString('tr-TR')} ft · CB` : 'CB (Kümülonimbus)';
        cloudNote = 'Konvektif CB bulutu: türbülans ve oraj riski.';
        cloudSpeech = `Bulutluluk: ${clouds.ceilingFt !== null ? `${clouds.ceilingFt} fit tavanlı, ` : ''}kümülonimbus bulutu mevcut; türbülans ve oraj riski var.`;
        cloudTone = 'alert';
      } else if (clouds.ceilingFt !== null) {
        cloudValue = `Tavan ${clouds.ceilingFt.toLocaleString('tr-TR')} ft`;
        if (clouds.ceilingFt < 1000) {
          cloudNote = 'Çok alçak tavan (IFR/LIFR etkili).';
          cloudTone = 'alert';
        } else if (clouds.ceilingFt < 3000) {
          cloudNote = 'Alçak bulut tabanı (MVFR eğilimi).';
          cloudTone = 'warn';
        } else {
          cloudNote = 'Orta/yüksek bulut tavanı, görüşe belirgin engel yok.';
          cloudTone = 'ok';
        }
        cloudSpeech = `Bulutluluk: tavan ${clouds.ceilingFt} fit. ${cloudNote}`;
      } else if (clouds.layers && clouds.layers.length > 0) {
        const l0 = clouds.layers[0];
        cloudValue = `${l0.cover}${l0.heightFt ? ` ${l0.heightFt.toLocaleString('tr-TR')} ft` : ''}`;
        cloudNote = clouds.hasTCU
          ? 'TCU gelişimi var; sağanak/türbülans izlenmeli.'
          : 'Tavan oluşmamış, parçalı/az bulutlu.';
        cloudSpeech = `Bulutluluk: tavan yok, ${l0.cover}${l0.heightFt ? ` ${l0.heightFt} fit` : ''}. ${cloudNote}`;
        cloudTone = clouds.hasTCU ? 'warn' : 'ok';
      } else if (clouds.clear) {
        cloudValue = 'Açık / CAVOK';
        cloudNote = 'Belirgin bulutluluk yok.';
        cloudSpeech = 'Bulutluluk: gökyüzü açık.';
        cloudTone = 'ok';
      } else {
        cloudValue = clouds.label || 'Belirtilmedi';
        cloudNote = 'Gözlemde bulut katmanı raporlanmamış.';
        cloudSpeech = 'Bulutluluk belirtilmemiş.';
      }
    }

    // 2) Yağış / Hadise
    let wxValue = 'Yağış Yok (NSW)';
    let wxNote = 'Kuru görünüm, aktif yağış raporlanmamış.';
    let wxSpeech = 'Yağış veya belirgin hava hadisesi yok.';
    let wxTone = 'ok';
    if (wx && wx.tokens && wx.tokens.length > 0) {
      wxValue = wx.summary;
      if (wx.convective) {
        wxNote = 'Konvektif hadise (oraj/squall/dolu) etkili.';
        wxTone = 'alert';
      } else if (wx.freezing) {
        wxNote = 'Donan yağış: şiddetli buzlanma ve kaygan pist riski!';
        wxTone = 'alert';
      } else if (wx.contaminated) {
        wxNote = 'Kar/buz içerikli yağış: pist yüzeyi kontamine olabilir.';
        wxTone = 'alert';
      } else if (wx.wetRunway) {
        wxNote = 'Yağış mevcut: pist ıslak, frenleme mesafesi uzar.';
        wxTone = 'warn';
      } else if (wx.lowVis) {
        wxNote = 'Görüş düşüren sis/pus mevcut.';
        wxTone = 'warn';
      } else {
        wxNote = 'Gözlemde aktif hava hadisesi raporlandı.';
        wxTone = 'warn';
      }
      wxSpeech = `Yağış ve hadise: ${wx.summary}. ${wxNote}`;
    } else if (b.forecast?.nwpEval?.precipMm >= 0.4) {
      wxValue = 'Şu an kuru';
      wxNote = `Hedef saat için model ~${b.forecast.nwpEval.precipMm} mm yağış öngörüyor.`;
      wxSpeech = `Şu an yağış yok ancak hedef saatte yaklaşık ${b.forecast.nwpEval.precipMm} milimetre yağış ihtimali var.`;
      wxTone = 'warn';
    }

    // 3) Sıcaklık & Çiy Noktası
    let tempValue = 'Veri Yok';
    let tempNote = 'METAR sıcaklık verisi yok.';
    let tempSpeech = 'Sıcaklık verisi bulunmuyor.';
    let tempTone = 'neutral';
    if (td) {
      tempValue = `${td.temp}°C / Td ${td.dew}°C`;
      const hints = [];
      if (td.temp <= 0) {
        hints.push(wx && (wx.wetRunway || wx.contaminated) ? 'buzlanma riski yüksek' : 'donma eşiğinde/altında');
        tempTone = (wx && (wx.wetRunway || wx.contaminated)) ? 'alert' : 'warn';
      } else if (b.densityAlt && b.densityAlt.deltaAboveField >= 1500) {
        hints.push(`yüksek yoğunluk irtifası (+${b.densityAlt.takeoffRollIncreasePct}% kalkış)`);
        tempTone = 'warn';
      }
      if (td.spread <= 2) {
        hints.push(`çiy noktasına çok yakın (Δ${td.spread}°C), sis/alçak bulut riski`);
        if (tempTone === 'neutral') tempTone = 'warn';
      } else if (td.spread >= 10) {
        hints.push(`kuru hava (Δ${td.spread}°C), gündüz termal karışım/hamle eğilimi`);
        if (tempTone === 'neutral') tempTone = 'ok';
      } else {
        hints.push(`nem dengesi normal (Δ${td.spread}°C)`);
        if (tempTone === 'neutral') tempTone = 'ok';
      }
      tempNote = hints.join('; ').replace(/^./, (c) => c.toUpperCase()) + '.';
      tempSpeech = `Sıcaklık ${td.temp} derece, çiy noktası ${td.dew} derece. ${tempNote}`;
    }

    // 4) Basınç (QNH) & 3s Eğilimi
    let pressValue = qnh !== null ? `${qnh} hPa` : 'Veri Yok';
    let pressNote = 'Basınç eğilimi hesaplanamadı.';
    let pressSpeech = qnh !== null ? `Basınç ${qnh} hektopaskal.` : 'Basınç verisi bulunmuyor.';
    let pressTone = 'neutral';
    if (qnh !== null) {
      const regime = qnh < 1005 ? 'alçak basınç' : qnh > 1022 ? 'yüksek basınç' : 'normal basınç';
      if (dQnh !== null && dQnh !== undefined) {
        if (dQnh <= -2.5) {
          pressNote = `${regime}, hızlı düşüş (${dQnh} hPa/3s): cephe, rüzgar ve yağış artışı riski.`;
          pressTone = 'alert';
        } else if (dQnh <= -1.0) {
          pressNote = `${regime}, düşme eğilimi (${dQnh} hPa/3s): bulutluluk/rüzgar artabilir.`;
          pressTone = 'warn';
        } else if (dQnh >= 2.5) {
          pressNote = `${regime}, hızlı yükseliş (+${dQnh} hPa/3s): cephe arkası açılma, geçici hamle.`;
          pressTone = 'warn';
        } else if (dQnh >= 1.0) {
          pressNote = `${regime}, yükselme eğilimi (+${dQnh} hPa/3s): hava kararlılaşma eğiliminde.`;
          pressTone = 'ok';
        } else {
          pressNote = `${regime}, kararlı (${dQnh >= 0 ? '+' : ''}${dQnh} hPa/3s).`;
          pressTone = 'ok';
        }
      } else {
        pressNote = `${regime} rejimi.`;
        pressTone = 'ok';
      }
      pressSpeech = `Basınç ${qnh} hektopaskal. ${pressNote.replace(/hPa\/3s/g, 'hektopaskal üç saatte')}`;
    }

    // Sentez kısa tahmin cümlesi (METAR dinamiklerine göre)
    const outlookParts = [];
    if (dQnh !== null && dQnh <= -2.5) {
      outlookParts.push('Hızlı basınç düşüşü nedeniyle rüzgar/hamle ve yağış riskinin artması beklenir');
    } else if (dQnh !== null && dQnh <= -1.0) {
      outlookParts.push('Düşen basınçla birlikte bulutluluk ve rüzgarın kademeli artması olası');
    } else if (dQnh !== null && dQnh >= 1.0) {
      outlookParts.push('Yükselen basınç havanın daha kararlı ve açık seyretmesine işaret ediyor');
    }
    if (td && td.spread <= 2) {
      outlookParts.push('düşük T−Td farkı sis veya alçak bulut oluşumunu destekliyor');
    }
    if (clouds?.hasCB || wx?.convective) {
      outlookParts.push('konvektif aktivite nedeniyle ani hamle ve yön değişimi ihtimali yüksek');
    }
    if (td && td.temp <= 0 && wx && (wx.wetRunway || wx.contaminated)) {
      outlookParts.push('sıfır altı sıcaklıkta yağış buzlanma riskini yükseltiyor');
    }

    const metarOutlook = outlookParts.length > 0
      ? outlookParts.join('; ').replace(/^./, (c) => c.toUpperCase()) + '.'
      : 'METAR parametreleri (bulut, yağış, sıcaklık, basınç) sakin ve kararlı bir hava akışına işaret ediyor.';

    return {
      items: [
        { icon: '☁️', label: 'Bulutluluk', value: cloudValue, note: cloudNote, tone: cloudTone },
        { icon: '🌧️', label: 'Yağış / Hadise', value: wxValue, note: wxNote, tone: wxTone },
        { icon: '🌡️', label: 'Sıcaklık', value: tempValue, note: tempNote, tone: tempTone },
        { icon: '🧭', label: 'Basınç (QNH)', value: pressValue, note: pressNote, tone: pressTone },
      ],
      metarOutlook,
      speechText: `${cloudSpeech} ${wxSpeech} ${tempSpeech} ${pressSpeech} Genel değerlendirme: ${metarOutlook}`,
      hasAlert: [cloudTone, wxTone, tempTone, pressTone].includes('alert'),
      hasWarn: [cloudTone, wxTone, tempTone, pressTone].includes('warn'),
    };
  }

  function buildExecutiveSummary(b) {
    const fc = b.forecast;
    const rec = b.rwyForecastEval.recommended;
    const utcDisplay = `${String(b.targetHour).padStart(2, '0')}:${String(b.targetMin).padStart(2, '0')} UTC`;
    const utcSpeech = `${String(b.targetHour).padStart(2, '0')} ${String(b.targetMin).padStart(2, '0')} U T C`;
    const dirDisp = formatWindDir(fc.dir, fc.vrb, fc.speed);
    const condMap = { dry: 'kuru', wet: 'ıslak', contaminated: 'kontamine' };
    const condTxt = condMap[b.effectiveCondition] || 'kuru';
    const cat = b.targetFlightCat.category;
    const metarEval = analyzeMetarConditions(b);

    const forecastParts = [];
    const forecastSpeechParts = [];

    const gustTxt = fc.gust ? ` (hamle ${fc.gust} kt)` : '';
    const gustSpeech = fc.gust ? `, hamle ${fc.gust} knot` : '';
    forecastParts.push(
      `<strong>${esc(b.icao)}</strong> için <strong>${esc(utcDisplay)}</strong> beklentisi: <strong>${esc(dirDisp)} / ${fc.speed} kt</strong>${esc(gustTxt)}, %80 aralık <strong>${fc.p10Speed}–${fc.p90Speed} kt</strong>.`
    );
    forecastSpeechParts.push(
      `${b.icao} meydanı için ${utcSpeech} tahmini. Hakim rüzgar ${formatDirForSpeech(fc.dir, fc.vrb, fc.speed)}, ${fc.speed} knot${gustSpeech}. Yüzde seksen olasılıkla ${fc.p10Speed} ile ${fc.p90Speed} knot arasında.`
    );

    forecastParts.push(`Uçuş kategorisi <strong>${esc(cat)}</strong>.`);
    forecastSpeechParts.push(`Uçuş kategorisi ${cat}.`);

    forecastParts.push(esc(metarEval.metarOutlook));

    if (fc.tafEval && fc.tafEval.activeTempos.length > 0) {
      const t = fc.tafEval.activeTempos[0];
      forecastParts.push(`Aktif TAF: <strong>${esc(t.label)}</strong>.`);
      forecastSpeechParts.push(`Hedef saatte aktif TAF geçici durumu: ${t.label}.`);
    } else if (fc.probGust25 >= 35) {
      forecastParts.push(`≥25 kt hamle riski <strong>%${fc.probGust25}</strong>.`);
      forecastSpeechParts.push(`25 knot ve üzeri hamle olasılığı yüzde ${fc.probGust25}.`);
    }

    const analysisParts = [];
    const analysisSpeechParts = [];
    let statusTone = metarEval.hasAlert ? 'alert' : metarEval.hasWarn ? 'warn' : 'ok';

    if (b.runways.length > 0 && rec) {
      if (rec.suitable) {
        analysisParts.push(
          `En uygun ${condTxt} pist <strong>RWY ${esc(rec.end.ident)}</strong> (HW ${rec.comp.headwind} kt · XW ${rec.comp.crosswind} kt${rec.probXwExceed >= 15 ? ` · aşım riski %${rec.probXwExceed}` : ''}).`
        );
        analysisSpeechParts.push(
          `En uygun ${condTxt} pist ${rec.end.ident}. Kafa rüzgarı ${rec.comp.headwind} knot, yan rüzgar ${rec.comp.crosswind} knot` +
          `${rec.probXwExceed >= 15 ? `, limit aşım riski yüzde ${rec.probXwExceed}` : ''}.`
        );
        if (rec.probXwExceed >= 35 && statusTone === 'ok') statusTone = 'warn';
      } else {
        analysisParts.push(
          `<strong>Uyarı:</strong> Seçili limitler (${esc(state.limits.label)}) için uygun pist yok.`
        );
        analysisSpeechParts.push(
          `Uyarı. Seçili uçak limitleri için uygun pist bulunamadı.`
        );
        statusTone = 'alert';
      }
    } else if (b.runways.length > 0) {
      analysisParts.push(`<strong>Uyarı:</strong> Seçili limitler için uygun pist bulunamadı.`);
      analysisSpeechParts.push(`Uyarı. Seçili limitler için uygun pist bulunamadı.`);
      statusTone = 'alert';
    }

    if (b.shear.riskLevel === 'YÜKSEK') {
      analysisParts.push(`Rüzgar kesmesi riski <strong>yüksek</strong>.`);
      analysisSpeechParts.push(`Rüzgar kesmesi riski yüksek.`);
      statusTone = 'alert';
    } else if (b.qnhTrend.dQnh !== null && b.qnhTrend.dQnh <= -2.5) {
      if (statusTone === 'ok') statusTone = 'warn';
    }

    if (cat === 'IFR' || cat === 'LIFR') {
      statusTone = statusTone === 'alert' ? 'alert' : 'warn';
    }

    function formatRunwayForSpeech(rwy) {
      const digits = {
        '0': 'sıfır', '1': 'bir', '2': 'iki', '3': 'üç', '4': 'dört',
        '5': 'beş', '6': 'altı', '7': 'yedi', '8': 'sekiz', '9': 'dokuz',
      };
      const sides = { L: 'sol', R: 'sağ', C: 'merkez' };
      const cleaned = String(rwy || '').toUpperCase().replace(/^RWY\s*/i, '').trim();
      const m = cleaned.match(/^(\d{2})([LRC])?$/);
      if (!m) return cleaned;
      const numWords = m[1].split('').map((d) => digits[d] || d).join(' ');
      return m[2] ? `${numWords} ${sides[m[2]] || m[2]}` : numWords;
    }

    function normalizeRunwaysInSpeech(text) {
      return String(text || '')
        // RWY 34L / RWY34L / RWY 16L/34R
        .replace(/\bRWY\s*(\d{2}[LRC]?)(?:\s*\/\s*(\d{2}[LRC]?))?/gi, (_, r1, r2) => {
          const p1 = formatRunwayForSpeech(r1);
          return r2 ? `pist ${p1} ve ${formatRunwayForSpeech(r2)}` : `pist ${p1}`;
        })
        // pist 34L / pisti 34L / pist 16L/34R
        .replace(/\b(pisti?|pist)\s*(\d{2}[LRC]?)(?:\s*\/\s*(\d{2}[LRC]?))?/gi, (_, word, r1, r2) => {
          const p1 = formatRunwayForSpeech(r1);
          return r2 ? `${word} ${p1} ve ${formatRunwayForSpeech(r2)}` : `${word} ${p1}`;
        })
        // Tek başına geçen pist çiftleri: 17R/35L, 16L/34R, 09/27
        .replace(/(?<![\d/])\b([0-3]\d)([LRC])?\s*\/\s*([0-3]\d)([LRC])?\b(?![\d/])/gi, (match, n1, s1, n2, s2) => {
          const a = parseInt(n1, 10);
          const b = parseInt(n2, 10);
          const isValidRwyPair = a >= 1 && a <= 36 && b >= 1 && b <= 36 && (Math.abs(a - b) === 18 || s1 || s2);
          if (!isValidRwyPair) return match;
          return `${formatRunwayForSpeech(n1 + (s1 || ''))} ve ${formatRunwayForSpeech(n2 + (s2 || ''))}`;
        });
    }

    const notamHighlights = [];
    const criticalNotamSpeechParts = [];
    const notamAnalysis = b.notam && b.notam.analysis ? b.notam.analysis : null;
    if (notamAnalysis) {
      const isSample = b.notam.sourceKind === 'sample';
      const prefix = isSample ? 'Örnek ' : '';
      if (notamAnalysis.closedRunways && notamAnalysis.closedRunways.length > 0) {
        const rwys = notamAnalysis.closedRunways.join(', ');
        const rwysSpeech = notamAnalysis.closedRunways.map(formatRunwayForSpeech).join(', ');
        notamHighlights.push(`${prefix}<strong>RWY ${esc(rwys)} kapalı</strong>`);
        criticalNotamSpeechParts.push(`pist ${rwysSpeech} kapalı`);
        statusTone = 'alert';
      }
      const keyItems = (notamAnalysis.highlights || [])
        .filter((h) => h.categoryLabel !== 'Pist Kapalı')
        .filter((h) => h.severity === 'critical' || h.severity === 'high' || h.severity === 'medium')
        .slice(0, 3);
      for (const h of keyItems) {
        notamHighlights.push(`<strong>${esc(h.categoryLabel)}</strong> (${esc(h.id)})`);
        if (h.severity === 'critical') {
          criticalNotamSpeechParts.push(`${h.categoryLabel}: ${h.summary}`);
          statusTone = 'alert';
        } else if (h.severity === 'high' && statusTone === 'ok') {
          statusTone = 'warn';
        }
      }
      // Ayrıca ilk 3 dışındaki kritik NOTAM'ları da sesli okumaya dahil et
      const extraCriticals = (notamAnalysis.highlights || [])
        .filter((h) => h.categoryLabel !== 'Pist Kapalı' && h.severity === 'critical')
        .slice(0, 5);
      for (const h of extraCriticals) {
        const line = `${h.categoryLabel}: ${h.summary}`;
        if (!criticalNotamSpeechParts.includes(line)) {
          criticalNotamSpeechParts.push(line);
        }
      }
    }

    let notamHtml = '';
    let notamSpeech = '';
    if (notamHighlights.length > 0) {
      const cnt = notamAnalysis?.counts?.activeAtTarget ?? notamHighlights.length;
      notamHtml = `${notamHighlights.join(' · ')} <span style="color:var(--text2);font-size:0.8rem">(${cnt} aktif)</span>`;
    } else if (notamAnalysis && notamAnalysis.counts && notamAnalysis.counts.total > 0) {
      notamHtml = `${notamAnalysis.counts.total} NOTAM incelendi; hedef saatte kritik kısıtlama tespit edilmedi.`;
    } else if (b.notam?.api?.available === false && b.notam?.api?.error) {
      notamHtml = `Canlı NOTAM alınamadı (${esc(b.notam.api.error)}).`;
    }
    if (notamHtml) {
      const targetAnchor = notamAnalysis?.highlights?.length > 0 ? '#notamHighlightsCard' : '#notamCard';
      notamHtml += ` <a href="${targetAnchor}" class="exec-notam-jump">NOTAM'lara git →</a>`;
    }

    if (criticalNotamSpeechParts.length > 0) {
      notamSpeech = `Kritik NOTAM'lar: ${criticalNotamSpeechParts.slice(0, 4).join('. ')}.`;
    } else if (notamAnalysis && notamAnalysis.counts && notamAnalysis.counts.total > 0) {
      notamSpeech = 'Kritik NOTAM yok.';
    }

    let activeRunwaysSpeech = '';
    if (b.datis.available) {
      const arrRwys = [...new Set(b.datis.arrRunways || [])];
      const depRwys = [...new Set(b.datis.depRunways || [])];
      const datisParts = [];
      const datisSpeechParts = [];
      if (arrRwys.length > 0) {
        datisParts.push(`Landing: <strong>${esc(arrRwys.join('/'))}</strong>`);
        datisSpeechParts.push(`Landing pist ${arrRwys.map(formatRunwayForSpeech).join(' ve ')}`);
      }
      if (depRwys.length > 0) {
        datisParts.push(`Departure: <strong>${esc(depRwys.join('/'))}</strong>`);
        datisSpeechParts.push(`Departure pist ${depRwys.map(formatRunwayForSpeech).join(' ve ')}`);
      }
      if (datisParts.length > 0) {
        analysisParts.push(`D-ATIS aktif — ${datisParts.join(' · ')}.`);
        activeRunwaysSpeech = `Aktif pistler: ${datisSpeechParts.join(', ')}.`;
      }
    }

    const hm = b.backtest.models.hybrid;
    if (hm) {
      analysisParts.push(`Model güveni <strong>%${fc.confidence}</strong> (MAE ${hm.mae} kt · isabet %${hm.hitRate}).`);
      analysisSpeechParts.push(`Model güveni yüzde ${fc.confidence}. Son doğrulamada ortalama hata ${hm.mae} knot, isabet oranı yüzde ${hm.hitRate}.`);
    } else {
      analysisParts.push(`Model güveni <strong>%${fc.confidence}</strong>.`);
      analysisSpeechParts.push(`Model güveni yüzde ${fc.confidence}.`);
    }

    return {
      forecastHtml: forecastParts.join(' '),
      analysisHtml: analysisParts.join(' '),
      notamHtml,
      metarItems: metarEval.items,
      speechText: normalizeRunwaysInSpeech(`${forecastSpeechParts.join(' ')} ${activeRunwaysSpeech} ${notamSpeech}`).trim(),
      statusTone,
      utcDisplay,
    };
  }

  function updateSummaryAudioUI() {
    const playBtn = document.getElementById('btnSummaryPlay');
    const pauseBtn = document.getElementById('btnSummaryPause');
    const rateBtn = document.getElementById('btnSummaryRate');
    const statusEl = document.getElementById('execSummaryStatus');
    if (!playBtn) return;

    const isPlaying = speechState.status === 'playing';
    const isPaused = speechState.status === 'paused';
    const isActive = isPlaying || isPaused;

    if (!speechState.supported) {
      playBtn.disabled = true;
      playBtn.setAttribute('aria-pressed', 'false');
      playBtn.innerHTML = '🔇 Sesli Okuma Desteklenmiyor';
      if (pauseBtn) pauseBtn.style.display = 'none';
      if (rateBtn) rateBtn.style.display = 'none';
      if (statusEl) statusEl.textContent = 'Bu tarayıcı yerleşik sesli okuma özelliğini desteklemiyor.';
      return;
    }

    playBtn.disabled = false;
    playBtn.classList.toggle('is-playing', isActive);
    playBtn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    playBtn.setAttribute('aria-label', isActive ? 'Sesli özeti durdur' : 'Kısa özeti sesli oynat');
    playBtn.innerHTML = isActive
      ? `<span class="eq-bars${isPaused ? ' is-paused' : ''}" aria-hidden="true"><span></span><span></span><span></span></span> ⏹ Durdur`
      : '▶️ Sesli Oynat';

    if (pauseBtn) {
      pauseBtn.style.display = isActive ? 'inline-flex' : 'none';
      pauseBtn.setAttribute('aria-label', isPaused ? 'Sesli özete devam et' : 'Sesli özeti duraklat');
      pauseBtn.innerHTML = isPaused ? '▶️ Devam' : '⏸ Duraklat';
    }

    if (rateBtn) {
      rateBtn.textContent = `${speechState.rate.toFixed(2).replace(/\.00$/, '')}×`;
    }

    if (statusEl) {
      if (speechState.errorMsg) statusEl.textContent = speechState.errorMsg;
      else if (isPlaying) statusEl.textContent = 'Sesli özet oynatılıyor…';
      else if (isPaused) statusEl.textContent = 'Sesli özet duraklatıldı.';
      else statusEl.textContent = '';
    }
  }

  function stopSummarySpeech(opts = {}) {
    if (!speechState.supported) return;
    speechState.utterance = null;
    speechState.status = 'idle';
    speechState.icao = null;
    if (!opts.keepError) speechState.errorMsg = '';
    try {
      window.speechSynthesis.cancel();
    } catch { /* ignore */ }
    updateSummaryAudioUI();
  }

  function playSummarySpeech(b) {
    if (!b) return;
    if (!speechState.supported) {
      showToast('Bu tarayıcı sesli okuma özelliğini desteklemiyor.');
      return;
    }

    stopSummarySpeech();
    const { speechText } = buildExecutiveSummary(b);
    const utt = new SpeechSynthesisUtterance(speechText);
    const trVoice = pickTurkishVoice();
    if (trVoice) {
      utt.voice = trVoice;
      utt.lang = trVoice.lang;
    } else {
      utt.lang = 'tr-TR';
    }
    utt.rate = speechState.rate;
    utt.pitch = 1.0;

    utt.onstart = () => {
      if (speechState.utterance !== utt) return;
      speechState.status = 'playing';
      speechState.errorMsg = '';
      updateSummaryAudioUI();
    };
    utt.onpause = () => {
      if (speechState.utterance !== utt) return;
      speechState.status = 'paused';
      updateSummaryAudioUI();
    };
    utt.onresume = () => {
      if (speechState.utterance !== utt) return;
      speechState.status = 'playing';
      updateSummaryAudioUI();
    };
    utt.onend = () => {
      if (speechState.utterance !== utt) return;
      speechState.utterance = null;
      speechState.status = 'idle';
      speechState.icao = null;
      updateSummaryAudioUI();
    };
    utt.onerror = (ev) => {
      if (speechState.utterance !== utt) return;
      const err = ev?.error;
      speechState.utterance = null;
      speechState.status = 'idle';
      speechState.icao = null;
      speechState.errorMsg = (err && err !== 'canceled' && err !== 'interrupted')
        ? 'Sesli oynatma başlatılamadı.'
        : '';
      updateSummaryAudioUI();
    };

    speechState.utterance = utt;
    speechState.icao = b.icao;
    speechState.status = 'playing';
    speechState.errorMsg = '';
    updateSummaryAudioUI();

    try {
      window.speechSynthesis.speak(utt);
    } catch {
      stopSummarySpeech({ keepError: true });
      speechState.errorMsg = 'Sesli oynatma başlatılamadı.';
      updateSummaryAudioUI();
    }
  }

  function renderExecutiveSummary(b) {
    const box = document.getElementById('executiveSummaryBox');
    if (!box) return;
    if (speechState.icao && speechState.icao !== b.icao) {
      stopSummarySpeech();
    }
    const summary = buildExecutiveSummary(b);
    const toneCls = summary.statusTone === 'alert' ? ' tone-alert' : summary.statusTone === 'warn' ? ' tone-warn' : '';
    const scoreTone = b.opScore >= 75 ? 'tag-calm' : b.opScore >= 50 ? 'tag-moderate' : 'tag-severe';

    const metarGridHtml = summary.metarItems
      .map((item) => `
        <div class="exec-metar-tile tone-${esc(item.tone)}">
          <div class="exec-metar-label">${item.icon} ${esc(item.label)}</div>
          <div class="exec-metar-value">${esc(item.value)}</div>
          <div class="exec-metar-note">${esc(item.note)}</div>
        </div>`)
      .join('');

    box.innerHTML = `
      <section class="exec-summary-card${toneCls}" aria-label="Kısa tahmin ve analiz özeti">
        <div class="exec-summary-header">
          <div class="exec-summary-title">
            <h2>📝 Kısa Özet</h2>
            <span class="exec-summary-meta">${esc(b.icao)} · ${esc(summary.utcDisplay)}</span>
            <span class="tag ${scoreTone}">Uygunluk ${b.opScore}/100</span>
          </div>
          <div class="exec-summary-audio">
            <button type="button" class="btn-audio-play" id="btnSummaryPlay" aria-pressed="false" aria-label="Kısa özeti sesli oynat">▶️ Sesli Oynat</button>
            <button type="button" class="btn-audio-sec" id="btnSummaryPause" style="display:none" aria-label="Sesli özeti duraklat">⏸ Duraklat</button>
            <button type="button" class="btn-audio-sec" id="btnSummaryRate" title="Okuma hızını değiştir" aria-label="Okuma hızı">${speechState.rate.toFixed(2).replace(/\.00$/, '')}×</button>
          </div>
        </div>
        <div class="exec-metar-grid" aria-label="METAR tabanlı meteorolojik değerlendirme">
          ${metarGridHtml}
        </div>
        <div class="exec-summary-body">
          <div class="exec-summary-line">
            <span class="exec-summary-pill pill-forecast">Tahmin</span>
            <span class="exec-summary-text">${summary.forecastHtml}</span>
          </div>
          <div class="exec-summary-line">
            <span class="exec-summary-pill pill-analysis">Analiz</span>
            <span class="exec-summary-text">${summary.analysisHtml}</span>
          </div>
          ${summary.notamHtml ? `
          <div class="exec-summary-line">
            <span class="exec-summary-pill pill-notam">NOTAM</span>
            <span class="exec-summary-text">${summary.notamHtml}</span>
          </div>` : ''}
        </div>
        <div class="exec-summary-status" id="execSummaryStatus" role="status" aria-live="polite"></div>
      </section>`;

    updateSummaryAudioUI();
  }

  function renderOperationalAlerts(b) {
    const box = document.getElementById('operationalAlertsBox');
    const warnings = [];

    const rec = b.rwyForecastEval.recommended;
    if (b.runways.length > 0 && (!rec || !rec.suitable)) {
      warnings.push(`Seçili uçak limitleri (${state.limits.label}) için uygun pist bulunamadı! Tüm aktif pistlerde yan rüzgar, arka rüzgar veya pist uzunluğu limiti aşılıyor.`);
    } else if (rec && rec.probXwExceed >= 35) {
      warnings.push(`En uygun pist (${rec.end.ident}) için yan rüzgar limitini (${rec.xwLimit} kt) aşma olasılığı %${rec.probXwExceed}.`);
    }

    if (b.targetFlightCat.category === 'IFR' || b.targetFlightCat.category === 'LIFR') {
      warnings.push(`Uçuş kategorisi ${b.targetFlightCat.category}: ${b.targetFlightCat.minimumTier}.`);
    }

    if (b.shear.riskLevel === 'YÜKSEK') {
      for (const a of b.shear.alerts.filter((x) => x.severity === 'high')) {
        warnings.push(`${a.title}: ${a.detail}`);
      }
    }

    if (b.qnhTrend.dQnh !== null && b.qnhTrend.dQnh <= -2.5) {
      warnings.push(`Hızlı barometrik basınç düşüşü (${b.qnhTrend.dQnh} hPa / 3h): Cephe geçişi ve ani hamle artışı riski.`);
    }

    if (b.densityAlt && b.densityAlt.deltaAboveField >= 2200) {
      warnings.push(`Yüksek Yoğunluk İrtifası (${b.densityAlt.densityAltFt.toLocaleString('tr-TR')} ft): Kalkış koşusu yaklaşık +%${b.densityAlt.takeoffRollIncreasePct} uzar.`);
    }

    if (b.notam && b.notam.analysis) {
      const na = b.notam.analysis;
      const prefix = b.notam.sourceKind === 'sample' ? 'NOTAM (Örnek): ' : 'NOTAM: ';
      if (na.closedRunways.length > 0) {
        warnings.push(`${prefix}Kapalı pist bildirimi — RWY ${na.closedRunways.join(', ')} (hedef saatte aktif).`);
      }
      const critNonRwy = na.highlights.filter((h) => h.severity === 'critical' && h.categoryLabel !== 'Pist Kapalı');
      for (const h of critNonRwy.slice(0, 2)) {
        warnings.push(`${prefix}[${h.id}] ${h.categoryLabel} — ${h.summary}`);
      }
    }

    if (warnings.length === 0) {
      box.innerHTML = '';
      return;
    }

    box.innerHTML = `
      <div class="alert-banner" role="alert">
        <div class="alert-banner-title">⚠️ Operasyonel Limit &amp; Emniyet Uyarıları (${esc(b.icao)})</div>
        <ul class="alert-banner-list">
          ${warnings.map((w) => `<li>• ${esc(w)}</li>`).join('')}
        </ul>
      </div>`;
  }

  function renderAirportHero(b) {
    const isFav = state.favorites.includes(b.icao);
    const metaParts = [];
    if (b.meta.iata) metaParts.push(`IATA: ${b.meta.iata}`);
    if (b.meta.country) metaParts.push(`Ülke: ${b.meta.country}`);
    if (b.meta.elev_ft !== null && b.meta.elev_ft !== undefined) metaParts.push(`Rakım: ${b.meta.elev_ft} ft (${b.meta.elev_m} m)`);
    if (b.meta.lat !== null && b.meta.lat !== undefined) metaParts.push(`${b.meta.lat.toFixed(3)}°, ${b.meta.lon.toFixed(3)}°`);
    if (b.meta.freqs) metaParts.push(`Frekans: ${b.meta.freqs}`);

    const condMap = { dry: 'Kuru (DRY)', wet: 'Islak (WET)', contaminated: 'Kontamine (KAR/BUZ)' };

    document.getElementById('airportHeroBox').innerHTML = `
      <div class="airport-hero">
        <div class="airport-hero-left">
          <span class="icao-pill">${esc(b.icao)}</span>
          <div class="airport-title-meta">
            <h2>${esc(b.meta.name || `${b.icao} Meydan Operasyonel Brifingi`)}</h2>
            <p>${esc(metaParts.join(' · ') || '72 Saatlik METAR + TAF + NWP + D-ATIS Analizi')}</p>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="fcat-badge fcat-${esc(b.lastMetar.flightCat.category)}" title="Güncel METAR Uçuş Kategorisi">METAR: ${esc(b.lastMetar.flightCat.category)}</span>
          <span class="tag tag-light">Pist: ${esc(condMap[b.effectiveCondition] || 'Kuru')}</span>
          <span class="tag ${b.opScore >= 75 ? 'tag-calm' : b.opScore >= 50 ? 'tag-moderate' : 'tag-severe'}">Uygunluk: ${b.opScore}/100</span>
          <button type="button" class="fav-btn ${isFav ? 'active' : ''}" id="btnToggleFav" aria-pressed="${isFav ? 'true' : 'false'}">
            ${isFav ? '★ Favori' : '☆ Favori Ekle'}
          </button>
        </div>
      </div>`;

    document.getElementById('btnToggleFav')?.addEventListener('click', () => toggleFavorite(b.icao));
  }

  // ── Canlı D-ATIS Paneli ──
  // ── NOTAM Analizi & Öne Çıkan Noktalar Kartı ──
  function renderNotamCard(b) {
    const card = document.getElementById('notamCard');
    const highlightsCard = document.getElementById('notamHighlightsCard');
    if (!card) return;
    if (highlightsCard) {
      highlightsCard.style.display = 'none';
      highlightsCard.innerHTML = '';
    }
    const nState = b.notam || { api: { portals: [] }, rawText: '', sourceKind: 'none', sourceLabel: '', analysis: null };
    const analysis = nState.analysis;
    const portals = (nState.api && Array.isArray(nState.api.portals)) ? nState.api.portals : [];

    const sevLabel = (sev) => {
      if (sev === 'critical') return 'KRİTİK';
      if (sev === 'high') return 'YÜKSEK';
      if (sev === 'medium') return 'ORTA';
      return 'BİLGİ';
    };

    let badgeClass = 'notam-source-badge';
    let badgeText = 'NOTAM Yok / Manuel Giriş';
    if (nState.sourceKind === 'live') { badgeClass += ' live'; badgeText = `● ${nState.sourceLabel}`; }
    else if (nState.sourceKind === 'manual') { badgeClass += ' manual'; badgeText = `📋 ${nState.sourceLabel}`; }
    else if (nState.sourceKind === 'sample') { badgeClass += ' sample'; badgeText = `🧪 ${nState.sourceLabel}`; }

    let bodyHtml = '';
    if (analysis) {
      const c = analysis.counts;
      const filter = state.notamFilter || 'all';
      const filtered = analysis.notams.filter((it) => {
        if (filter === 'active') return it.activeAtTarget;
        if (filter === 'critical') return it.severity === 'critical';
        if (filter === 'high') return it.severity === 'high';
        if (filter === 'medium') return it.severity === 'medium';
        return true;
      });

      const statsHtml = `
        <div class="notam-summary-grid">
          <div class="notam-stat sev-active"><div class="ns-label">Hedef Saatte Aktif</div><div class="ns-val">${c.activeAtTarget} / ${c.total}</div></div>
          <div class="notam-stat sev-critical"><div class="ns-label">Kritik</div><div class="ns-val">${c.critical}</div></div>
          <div class="notam-stat sev-high"><div class="ns-label">Yüksek</div><div class="ns-val">${c.high}</div></div>
          <div class="notam-stat sev-medium"><div class="ns-label">Orta</div><div class="ns-val">${c.medium}</div></div>
          <div class="notam-stat"><div class="ns-label">İptal (NOTAMC)</div><div class="ns-val">${c.cancelled}</div></div>
        </div>`;

      const highlightsInner = analysis.highlights.length > 0
        ? `
          <div class="notam-highlights" style="margin:0">
            <div class="notam-highlights-title" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <span>🚨 ${esc(b.icao)} İçin Dikkat Çeken Önemli Noktalar</span>
              <a href="#notamCard" class="exec-notam-jump">Tüm NOTAM detayları (${c.total}) →</a>
            </div>
            <ul class="notam-highlight-list">
              ${analysis.highlights.map((h) => `
                <li class="notam-highlight-item">
                  <span class="notam-sev-badge ${esc(h.severity)}">${sevLabel(h.severity)}</span>
                  <strong>${esc(h.categoryLabel)}:</strong>
                  <span>${esc(h.summary)}</span>
                  ${h.schedule ? `<span class="notam-inactive-pill">⏰ ${esc(h.schedule)}</span>` : ''}
                  ${h.toLabel && h.toLabel !== '—' ? `<span class="notam-inactive-pill">→ ${esc(h.toLabel)}</span>` : ''}
                </li>`).join('')}
            </ul>
          </div>`
        : '';

      if (highlightsCard && highlightsInner) {
        highlightsCard.innerHTML = highlightsInner;
        highlightsCard.style.display = '';
      }

      const highlightsHtml = analysis.highlights.length > 0
        ? (!highlightsCard ? highlightsInner : '')
        : `<div class="notam-note">✅ Çözümlenen NOTAM'larda hedef saatte kritik veya yüksek öncelikli kısıtlama tespit edilmedi.</div>`;

      const filterBtns = [
        { id: 'all', label: `Tümü (${c.total})` },
        { id: 'active', label: `Aktif (${c.activeAtTarget})` },
        { id: 'critical', label: `Kritik (${analysis.notams.filter((x) => x.severity === 'critical').length})` },
        { id: 'high', label: `Yüksek (${analysis.notams.filter((x) => x.severity === 'high').length})` },
        { id: 'medium', label: `Orta (${analysis.notams.filter((x) => x.severity === 'medium').length})` },
      ];

      const listHtml = filtered.length > 0
        ? `<div class="notam-list">
            ${filtered.map((it) => `
              <div class="notam-item ${esc(it.severity)} ${it.activeAtTarget ? '' : 'inactive'}">
                <div class="notam-item-head">
                  <span class="notam-sev-badge ${esc(it.severity)}">${sevLabel(it.severity)}</span>
                  <span class="notam-id">${esc(it.id)}</span>
                  <span class="notam-cat">${esc(it.categoryLabel)}</span>
                  ${!it.activeAtTarget ? '<span class="notam-inactive-pill">Hedef Saatte Pasif</span>' : ''}
                  ${it.qCode ? `<span class="notam-inactive-pill">${esc(it.qCode)}</span>` : ''}
                  <span class="notam-window">${esc(it.fromLabel)} → ${esc(it.toLabel)}</span>
                </div>
                <div class="notam-item-summary">${esc(it.summary)}</div>
                ${(it.schedule || it.lower || it.upper) ? `
                  <div class="notam-item-meta">
                    ${it.schedule ? `⏰ Çizelge: ${esc(it.schedule)}` : ''}
                    ${(it.lower || it.upper) ? ` · İrtifa: ${esc(it.lower || 'SFC')}–${esc(it.upper || 'UNL')}` : ''}
                  </div>` : ''}
                <details class="notam-raw-details">
                  <summary>Ham NOTAM metnini göster</summary>
                  <pre class="notam-raw-text">${esc(it.raw)}</pre>
                </details>
              </div>`).join('')}
          </div>`
        : `<div class="notam-note">Bu filtreye uyan NOTAM bulunamadı.</div>`;

      bodyHtml = statsHtml + highlightsHtml + `
        <details class="notam-all-details" ${filter !== 'all' ? 'open' : ''}>
          <summary class="notam-all-summary">
            <span>📋 Tüm NOTAM listesini göster (${c.total} kayıt · ${c.activeAtTarget} aktif)</span>
            <span class="summary-chevron">▼</span>
          </summary>
          <div class="notam-filter-bar" role="group" aria-label="NOTAM öncelik filtresi">
            ${filterBtns.map((f) => `<button type="button" class="notam-filter-btn ${filter === f.id ? 'active' : ''}" data-notam-filter="${f.id}">${esc(f.label)}</button>`).join('')}
          </div>
          ${listHtml}
        </details>`;
    }

    const portalLinksHtml = portals.length > 0
      ? `<div class="notam-portals">
          ${portals.map((p) => `<a class="notam-portal-link" href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">↗ ${esc(p.label)}</a>`).join('')}
        </div>`
      : '';

    const apiNote = nState.api && nState.api.reason === 'provider_error'
      ? `Canlı NOTAM servisinden veri alınamadı (${esc(nState.api.error || 'bağlantı hatası')}). Resmi portaldan kopyalayıp aşağıya yapıştırabilirsiniz.`
      : `Resmi NOTAM servisleri anahtar gerektirdiğinden canlı otomatik çekim için sunucuda opsiyonel olarak <code>AVWX_API_TOKEN</code>, <code>NOTAMIFY_API_KEY</code>, <code>AUTOROUTER_TOKEN</code> veya <code>FAA_NOTAM_CLIENT_ID</code>/<code>FAA_NOTAM_CLIENT_SECRET</code> tanımlanabilir. Alternatif olarak <strong>${esc(b.icao)}</strong> NOTAM metnini aşağıya yapıştırıp anında çözümleyebilirsiniz:`;

    const inputPanelInner = `
      <div class="notam-input-panel">
        <div class="notam-note">${apiNote}</div>
        ${portalLinksHtml}
        <textarea id="notamRawInput" class="notam-textarea" placeholder="Örn:&#10;A1042/26 NOTAMN&#10;Q) LTBB/QMRLC/IV/NBO/A/000/999/...&#10;A) ${esc(b.icao)} B) 2612240800 C) 2612250400&#10;E) RWY 17L/35R CLSD DUE TO MAINTENANCE.">${esc(nState.rawText || '')}</textarea>
        <div class="notam-actions">
          <button type="button" class="btn-accent-sm" id="btnParseNotam">⚡ NOTAM'ları Analiz Et</button>
          <button type="button" class="btn-ghost btn-sm" id="btnSampleNotam">🧪 Örnek NOTAM Yükle</button>
          ${nState.rawText ? '<button type="button" class="btn-ghost btn-sm" id="btnClearNotam">🗑️ Temizle</button>' : ''}
        </div>
      </div>`;

    const inputSection = analysis
      ? `<details class="notam-raw-details"><summary>✏️ NOTAM metnini düzenle / yeni NOTAM yapıştır</summary><div style="margin-top:8px">${inputPanelInner}</div></details>`
      : inputPanelInner;

    card.innerHTML = `
      <div class="notam-head">
        <h2>📋 NOTAM Analizi &amp; Dikkat Çeken Noktalar (${esc(b.icao)})</h2>
        <span class="${badgeClass}">${esc(badgeText)}</span>
      </div>
      ${bodyHtml}
      ${inputSection}`;
  }

  function buildDatisHtml(b) {
    const d = b.datis;

    if (!d || !d.available) {
      const freqNote = b.meta.freqs ? ` Yayınlanan frekanslar: <strong>${esc(b.meta.freqs)}</strong>.` : '';
      return `
        <h2>📻 Canlı D-ATIS (Dijital ATIS Veri Hattı)</h2>
        <div style="font-size:0.84rem;color:var(--text2);background:var(--bg);padding:12px 14px;border-radius:8px;border:1px solid var(--surface2);">
          ℹ️ <strong>${esc(b.icao)}</strong> için aktif dijital D-ATIS (FAA SWIM veya ACARS) yayını bulunamadı. Bu meydan yalnızca VHF sesli ATIS yayınlıyor olabilir veya son saatlerde ACARS üzerinden sorgulanmamış olabilir.${freqNote}
        </div>`;
    }

    const boxes = d.reports
      .map((rep) => {
        const typeTitle =
          rep.type === 'arrival' ? '🛬 ARRIVAL (İniş) D-ATIS' :
          rep.type === 'departure' ? '🛫 DEPARTURE (Kalkış) D-ATIS' :
          '📻 COMBINED (Birleşik) D-ATIS';
        const codeBadge = rep.code
          ? `<span class="datis-letter">INFO ${esc(rep.code)} · ${esc(rep.phonetic)}</span>`
          : '<span class="datis-letter">D-ATIS</span>';

        const ageText = rep.ageMinutes !== null
          ? (rep.ageMinutes <= 2 ? 'Az önce' : `${rep.ageMinutes} dk önce`)
          : '';
        const staleTag = rep.stale
          ? '<span class="tag tag-moderate" title="Son ACARS sorgusu 2 saatten eski">⚠️ Eski ACARS Kaydı</span>'
          : '';

        const pills = [];
        if (rep.timeUtc) pills.push(`<span class="tag tag-light">🕒 ${esc(rep.timeUtc)}</span>`);
        if (rep.arrRunways.length) pills.push(`<span class="tag tag-calm">🛬 İniş Pist: ${esc(rep.arrRunways.join(', '))}</span>`);
        if (rep.depRunways.length) pills.push(`<span class="tag tag-light">🛫 Kalkış Pist: ${esc(rep.depRunways.join(', '))}</span>`);
        if (rep.trl) pills.push(`<span class="tag tag-moderate">TRL ${esc(rep.trl)}</span>`);
        if (rep.surfaceCond) pills.push(`<span class="tag tag-light">RCC: ${esc(rep.surfaceCond)}</span>`);
        for (const c of rep.cautions) pills.push(`<span class="tag tag-severe">⚠️ ${esc(c)}</span>`);

        return `
          <div class="datis-box">
            <div class="datis-box-header">
              <div>
                <strong style="font-size:0.88rem;color:var(--text)">${typeTitle}</strong>
                <div style="font-size:0.72rem;color:var(--text2);margin-top:2px;">
                  ${esc(ageText)}${rep.requestedBy ? ` · ACARS: ${esc(rep.requestedBy)}` : ''}
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:6px;">
                ${staleTag}
                ${codeBadge}
              </div>
            </div>
            ${pills.length ? `<div class="datis-pills">${pills.join('')}</div>` : ''}
            <div class="datis-raw">${esc(rep.raw)}</div>
          </div>`;
      })
      .join('');

    return `
      <h2>
        <span>📻 Canlı D-ATIS Yayını (${esc(b.icao)})</span>
        <span class="tag tag-calm">Kaynak: ${esc(d.source)}</span>
      </h2>
      <div class="datis-grid">${boxes}</div>`;
  }

  function renderDatisCard(b) {
    const card = document.getElementById('datisCard');
    card.innerHTML = buildDatisHtml(b);
  }

  // ── Sadece D-ATIS & METAR Görünümü ──
  function renderDatisMetarView(b) {
    const container = document.getElementById('datisMetarContent');
    if (!container || !b) return;

    const m = b.lastMetar;
    const obsTime = `${String(m.utcHour).padStart(2, '0')}:${String(m.utcMin).padStart(2, '0')}Z`;
    const windDirStr = formatWindDir(m.wind.dir, m.wind.vrb, m.wind.speed);
    const windStr = m.wind.gust
      ? `${windDirStr} / ${m.wind.speed}G${m.wind.gust} kt`
      : `${windDirStr} / ${m.wind.speed} kt`;

    const metarPills = [
      `<span class="fcat-badge fcat-${esc(m.flightCat.category)}">${esc(m.flightCat.category)}</span>`,
      `<span class="tag tag-light">🕒 ${esc(obsTime)}</span>`,
      `<span class="tag tag-light">💨 ${esc(windStr)}</span>`,
    ];
    if (m.vis && m.vis.label) metarPills.push(`<span class="tag tag-light">👁️ ${esc(m.vis.label)}</span>`);
    if (m.clouds && m.clouds.label) metarPills.push(`<span class="tag tag-light">☁️ ${esc(m.clouds.label)}</span>`);
    if (m.wx && m.wx.tokens.length) metarPills.push(`<span class="tag tag-moderate">⛈️ ${esc(m.wx.tokens.join(' '))}</span>`);
    if (m.tempData) metarPills.push(`<span class="tag tag-calm">🌡️ ${m.tempData.temp}° / ${m.tempData.dew}°C</span>`);
    if (m.qnh) metarPills.push(`<span class="tag tag-light">⏱️ Q${esc(m.qnh)}</span>`);

    const recent = [...b.metars].reverse().slice(1, 7);
    const dayLabels = ['Bugün', 'Dün', '2g önce', '3g önce'];
    const recentHtml = recent.length
      ? `<div style="margin-top:16px;">
          <div style="font-size:0.78rem;font-weight:700;color:var(--text2);text-transform:uppercase;letter-spacing:0.04em;margin-bottom:6px;">
            Son Önceki Gözlemler (${recent.length})
          </div>
          <div class="dm-recent-list">
            ${recent.map((rm) => {
              const rTime = `${String(rm.utcHour).padStart(2, '0')}:${String(rm.utcMin).padStart(2, '0')}Z`;
              const rDay = rm.daysAgo < 4 ? dayLabels[rm.daysAgo] : `${rm.daysAgo}g önce`;
              return `<div class="dm-recent-item">
                <div class="dm-recent-meta">
                  <span class="fcat-badge fcat-${esc(rm.flightCat.category)}" style="padding:1px 6px;font-size:0.65rem">${esc(rm.flightCat.category)}</span>
                  <strong>${esc(rDay)} ${esc(rTime)}</strong>
                </div>
                <div class="dm-recent-raw">${esc(rm.raw)}</div>
              </div>`;
            }).join('')}
          </div>
        </div>`
      : '';

    const datisStatusTag = b.datis && b.datis.available
      ? `<span class="tag tag-calm">D-ATIS: ${esc(b.datis.reports.map((r) => r.code || '✓').join('/'))}</span>`
      : '<span class="tag tag-light">D-ATIS: Yok</span>';

    container.innerHTML = `
      <div class="card">
        <div class="dm-header">
          <div class="dm-header-left">
            <span class="icao-pill">${esc(b.icao)}</span>
            <div>
              <h2 style="margin:0;border:none;padding:0;">${esc(b.meta.name || b.icao)}</h2>
              <div style="font-size:0.78rem;color:var(--text2);margin-top:2px;">Sadece D-ATIS &amp; METAR Görünümü${b.meta.freqs ? ` · ${esc(b.meta.freqs)}` : ''}</div>
            </div>
            <span class="fcat-badge fcat-${esc(m.flightCat.category)}">${esc(m.flightCat.category)}</span>
            ${datisStatusTag}
          </div>
          <div class="dm-header-actions">
            <button type="button" class="btn-ghost" id="btnCopyDatisMetar">📋 D-ATIS &amp; METAR Kopyala</button>
            <button type="button" class="btn-ghost" id="btnRefreshDatisMetar">🔄 Yenile</button>
          </div>
        </div>
      </div>

      <div class="card">${buildDatisHtml(b)}</div>

      <div class="card">
        <h2>
          <span>📡 Son METAR / SPECI (${esc(b.icao)})</span>
          <span class="tag tag-light">${esc(obsTime)}</span>
        </h2>
        <div class="dm-pills">${metarPills.join('')}</div>
        <div class="dm-metar-raw">${esc(m.raw)}</div>
        ${recentHtml}
      </div>`;
  }

  function copyDatisMetarText(b) {
    if (!b) return;
    const lines = [`=== ${b.icao} D-ATIS & METAR ===`];
    if (b.datis && b.datis.available && b.datis.reports.length) {
      for (const rep of b.datis.reports) {
        const label = rep.type === 'arrival' ? 'ARRIVAL D-ATIS' : rep.type === 'departure' ? 'DEPARTURE D-ATIS' : 'D-ATIS';
        lines.push('', `[${label}${rep.code ? ` INFO ${rep.code}` : ''}]`, rep.raw);
      }
    } else {
      lines.push('', '[D-ATIS]', 'Aktif dijital D-ATIS yayını bulunamadı.');
    }
    lines.push('', '[SON METAR / SPECI]', b.lastMetar.raw);
    const text = lines.join('\n');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => showToast(`📋 ${b.icao} D-ATIS & METAR panoya kopyalandı.`),
        () => showToast('⚠️ Panoya kopyalanamadı.')
      );
    } else {
      showToast('⚠️ Tarayıcı panoya kopyalamayı desteklemiyor.');
    }
  }

  // ── 3'lü Hibrit Tahmin, %80 Belirsizlik Bandı & Olasılıklar Kartı ──
  function renderForecastCard(b) {
    const fc = b.forecast;
    const utcStr = `${String(b.targetHour).padStart(2, '0')}:${String(b.targetMin).padStart(2, '0')}`;
    const dirDisp = formatWindDir(fc.dir, fc.vrb, fc.speed);
    const dirLbl = fc.vrb ? 'Değişken' : dirTextLong(fc.dir);
    const dirBand = (!fc.vrb && fc.dirSectorMin !== null && fc.dirSectorMax !== null)
      ? `%80 sektör: ${String(fc.dirSectorMin).padStart(3, '0')}°–${String(fc.dirSectorMax).padStart(3, '0')}°`
      : 'Değişken sektör';

    const rec = b.rwyForecastEval.recommended;
    const xwProbTxt = rec ? `%${rec.probXwExceed} (Pist ${esc(rec.end.ident)}, >${rec.xwLimit} kt)` : '—';
    const xwProbColor = rec && rec.probXwExceed >= 35 ? 'var(--red)' : rec && rec.probXwExceed >= 15 ? 'var(--yellow)' : 'var(--green)';

    // NWP çoklu model özeti
    let nwpVal = 'Veri Yok';
    let nwpSub = 'Koordinat bulunamadı';
    if (fc.nwpEval) {
      const mParts = fc.nwpEval.models.map((m) => `${m.key.toUpperCase()} ${m.speed}kt`).join(' · ');
      nwpVal = `${formatWindDir(fc.nwpEval.dir, false, fc.nwpEval.speed)} / ${fc.nwpEval.speed} kt`;
      nwpSub = `${mParts} (Yayılım ±${fc.nwpEval.spreadKt} kt)`;
    }

    // Termal karışım kutusu
    const lt = b.lastMetar.tempData;
    const thermalVal = lt ? `T ${lt.temp}° / Td ${lt.dew}°C (Δ${lt.spread}°C)` : 'Veri Yok';
    const thermalSub = fc.thermalMod > 0
      ? `Konvektif momentum transferi (+${fc.thermalMod} kt)`
      : fc.thermalMod < 0
      ? `Gece yüzey inversiyonu (${fc.thermalMod} kt)`
      : 'Nötr sınır tabakası';

    // Aktif TEMPO/PROB uyarısı
    let tempoBanner = '';
    if (fc.tafEval && fc.tafEval.activeTempos.length > 0) {
      tempoBanner = `<div style="margin-bottom:12px;padding:10px 12px;border-radius:8px;background:rgba(251,191,36,0.1);border:1px solid rgba(251,191,36,0.35);font-size:0.81rem;color:var(--yellow);">
        ⚡ <strong>Hedef Saatte Aktif TAF Geçici Bloğu:</strong>
        ${fc.tafEval.activeTempos.map((t) => `<span style="margin-left:6px"><strong>[${esc(t.label)}]</strong> ${esc(t.summary)}</span>`).join(' · ')}
      </div>`;
    }

    const weightParts = [];
    if (fc.weights.taf) weightParts.push(`TAF %${fc.weights.taf}`);
    if (fc.weights.nwp) weightParts.push(`NWP %${fc.weights.nwp}`);
    if (fc.weights.metar) weightParts.push(`METAR %${fc.weights.metar}`);
    if (fc.weights.persistence) weightParts.push(`Anlık %${fc.weights.persistence}`);

    document.getElementById('forecastCard').innerHTML = `
      <h2>
        <span>🎯 3'LÜ HİBRİT TAHMİN — ${esc(utcStr)} UTC (${esc(b.icao)})</span>
        <span class="fcat-badge fcat-${esc(b.targetFlightCat.category)}">Tahmini Kategori: ${esc(b.targetFlightCat.category)}</span>
      </h2>
      ${tempoBanner}
      <div class="forecast-grid">
        <div class="forecast-item">
          <div class="label">Hakim Yön</div>
          <div class="value" style="color:${windColor(fc.speed)}">${esc(dirDisp)}</div>
          <div class="unit">${esc(dirLbl)}</div>
          <div class="unit" style="font-size:0.69rem;color:var(--accent)">${esc(dirBand)}</div>
        </div>
        <div class="forecast-item">
          <div class="label">Beklenen Hız</div>
          <div class="value" style="color:${windColor(fc.speed)}">${fc.speed} <span class="unit">kt</span></div>
          <div class="unit">${Math.round(fc.speed * 1.852)} km/h · ${(fc.speed / 1.94384).toFixed(1)} m/s</div>
        </div>
        <div class="forecast-item">
          <div class="label">%80 Belirsizlik Bandı</div>
          <div class="value" style="color:var(--accent)">${fc.p10Speed}–${fc.p90Speed} <span class="unit">kt</span></div>
          <div class="unit">P10–P90 (σ = ${fc.sigmaKt} kt)</div>
        </div>
        <div class="forecast-item">
          <div class="label">Hamle (Gust)</div>
          <div class="value" style="color:${fc.gust ? 'var(--orange)' : 'var(--text2)'}">${fc.gust ? fc.gust + ' <span class="unit">kt</span>' : '—'}</div>
          <div class="unit">${fc.gust ? Math.round(fc.gust * 1.852) + ' km/h' : (fc.tafEval?.worstTempoGust ? `TEMPO maks ${fc.tafEval.worstTempoGust} kt` : 'Beklenmez')}</div>
        </div>
      </div>

      <div class="prob-strip">
        <div class="prob-pill">
          <span style="color:var(--text2)">Hamle ≥ 20 kt Olasılığı</span>
          <strong style="color:${fc.probGust20 >= 40 ? 'var(--orange)' : 'var(--text)'}">%${fc.probGust20}</strong>
        </div>
        <div class="prob-pill">
          <span style="color:var(--text2)">Hamle ≥ 25 kt Olasılığı</span>
          <strong style="color:${fc.probGust25 >= 35 ? 'var(--red)' : 'var(--text)'}">%${fc.probGust25}</strong>
        </div>
        <div class="prob-pill">
          <span style="color:var(--text2)">XW Limit Aşım Olasılığı</span>
          <strong style="color:${xwProbColor}">${xwProbTxt}</strong>
        </div>
      </div>

      <div class="confidence">
        <span style="font-size:0.8rem;color:var(--text2)">Model Güveni:</span>
        <div class="confidence-bar">
          <div class="confidence-fill" style="width:${fc.confidence}%;background:${fc.confidence > 72 ? 'var(--green)' : fc.confidence > 48 ? 'var(--yellow)' : 'var(--red)'}"></div>
        </div>
        <span style="font-size:0.86rem;font-weight:700">${fc.confidence}%</span>
        <span>${windTag(fc.speed)}</span>
        <span style="margin-left:auto;font-size:0.76rem;color:var(--text2)">Karışım: <strong>${esc(weightParts.join(' · '))}</strong>${fc.mosMod ? ` · MOS ${fc.mosMod > 0 ? '+' : ''}${fc.mosMod} kt` : ''}</span>
      </div>

      <div class="met-dynamics-grid">
        <div class="met-dyn-box">
          <div class="met-dyn-label">NWP Modelleri (ECMWF / GFS / ICON)</div>
          <div class="met-dyn-val" style="color:var(--accent)">${esc(nwpVal)}</div>
          <div class="met-dyn-sub">${esc(nwpSub)}</div>
        </div>
        <div class="met-dyn-box">
          <div class="met-dyn-label">TAF Çözümlemesi</div>
          <div class="met-dyn-val">${fc.tafEval ? `${esc(formatWindDir(fc.tafEval.dir, fc.tafEval.vrb, fc.tafEval.speed))} / ${fc.tafEval.speed}${fc.tafEval.gust ? 'G' + fc.tafEval.gust : ''} kt` : 'TAF Yok'}</div>
          <div class="met-dyn-sub">${esc(fc.tafEval ? fc.tafEval.source : 'Yalnızca NWP + METAR kullanıldı')}</div>
        </div>
        <div class="met-dyn-box">
          <div class="met-dyn-label">Barometrik Trend (QNH dP/dt)</div>
          <div class="met-dyn-val" style="color:${b.qnhTrend.color}">${esc(b.qnhTrend.text)}</div>
          <div class="met-dyn-sub">${esc(b.qnhTrend.sub)}</div>
        </div>
        <div class="met-dyn-box">
          <div class="met-dyn-label">Termal Karışım (T − Td)</div>
          <div class="met-dyn-val">${esc(thermalVal)}</div>
          <div class="met-dyn-sub">${esc(thermalSub)}</div>
        </div>
      </div>`;
  }

  // ── Görüş, Tavan, Minimumlar, Yoğunluk İrtifası, Rüzgar Kesmesi & Topografya Kartı ──
  function renderMeteoOpsCard(b) {
    const lm = b.lastMetar;
    const da = b.densityAlt;
    const tp = b.topo;
    const sh = b.shear;

    const rvrSub = lm.vis?.rvr?.length
      ? `RVR: ${lm.vis.rvr.map((r) => `R${r.rwy} ${r.meters}m`).join(', ')}`
      : (lm.wx.summary || 'NSW');

    const cloudLayersStr = lm.clouds?.layers?.length
      ? lm.clouds.layers.map((l) => `${l.cover} ${l.heightFt ?? '///'}ft${l.type ? ' ' + l.type : ''}`).join(', ')
      : 'Bulut katmanı yok';

    const daVal = da ? `${da.densityAltFt.toLocaleString('tr-TR')} ft` : 'Veri Yok';
    const daSub = da
      ? `PA: ${da.pressureAltFt.toLocaleString('tr-TR')} ft · ISA ${da.isaDevC >= 0 ? '+' : ''}${da.isaDevC}°C · Kalkış +~%${da.takeoffRollIncreasePct}`
      : 'Rakım verisi bulunamadı';

    let topoVal = 'Düz / Açık Arazi';
    let topoSub = 'Belirgin vadi kanalize etkisi yok';
    if (tp.hasTerrain) {
      if (tp.channellingIndex >= 0.15 && tp.axisDeg !== null) {
        topoVal = `Vadi Kanalı: ${String(tp.axisDeg).padStart(3, '0')}°/${String(tp.recipAxisDeg).padStart(3, '0')}° (İndeks ${tp.channellingIndex})`;
        topoSub = `18 km çevrede maks rölyef +${tp.maxReliefM} m${b.forecast.channelled.adjusted ? ` · Yön ${b.forecast.channelled.deltaDeg}° kanalize edildi` : ''}`;
      } else {
        topoVal = `Açık Arazi (Maks Rölyef +${tp.maxReliefM} m)`;
        topoSub = `Meydan DEM rakımı ${tp.centerElevM} m · İzotropik rüzgar akışı`;
      }
    }

    const shearColor = sh.riskLevel === 'YÜKSEK' ? 'var(--red)' : sh.riskLevel === 'ORTA' ? 'var(--yellow)' : 'var(--green)';
    const shearListHtml = sh.alerts.length
      ? `<div style="margin-top:12px;display:flex;flex-direction:column;gap:6px;">
          ${sh.alerts.map((a) => `
            <div style="padding:8px 12px;border-radius:8px;background:var(--bg);border-left:3px solid ${a.severity === 'high' ? 'var(--red)' : a.severity === 'medium' ? 'var(--yellow)' : 'var(--accent)'};font-size:0.8rem;">
              <strong style="color:var(--text)">⚡ ${esc(a.title)}:</strong> <span style="color:var(--text2)">${esc(a.detail)}</span>
            </div>`).join('')}
        </div>`
      : '';

    document.getElementById('meteoOpsCard').innerHTML = `
      <h2>🌦️ Meteorolojik Minimumlar, Performans, Topografya &amp; Wind Shear</h2>
      <div class="met-dynamics-grid" style="border-top:none;padding-top:0;">
        <div class="met-dyn-box">
          <div class="met-dyn-label">Görüş &amp; Hadise (Son METAR)</div>
          <div class="met-dyn-val">${esc(lm.vis ? lm.vis.label : 'Belirtilmedi')}</div>
          <div class="met-dyn-sub">${esc(rvrSub)}</div>
        </div>
        <div class="met-dyn-box">
          <div class="met-dyn-label">Bulut &amp; Tavan (Ceiling)</div>
          <div class="met-dyn-val">${esc(lm.clouds ? lm.clouds.label : '—')}</div>
          <div class="met-dyn-sub">${esc(cloudLayersStr)}</div>
        </div>
        <div class="met-dyn-box">
          <div class="met-dyn-label">Yaklaşma Uygunluğu</div>
          <div class="met-dyn-val" style="color:${lm.flightCat.color}">${esc(lm.flightCat.category)}</div>
          <div class="met-dyn-sub">${esc(lm.flightCat.minimumTier)}</div>
        </div>
        <div class="met-dyn-box">
          <div class="met-dyn-label">Yoğunluk İrtifası (Density Alt)</div>
          <div class="met-dyn-val" style="color:${da ? da.color : 'var(--text)'}">${esc(daVal)}</div>
          <div class="met-dyn-sub">${esc(daSub)}</div>
        </div>
        <div class="met-dyn-box">
          <div class="met-dyn-label">Topografya &amp; Vadi Kanalı (DEM)</div>
          <div class="met-dyn-val" style="color:${tp.channellingIndex >= 0.3 ? 'var(--yellow)' : 'var(--text)'}">${esc(topoVal)}</div>
          <div class="met-dyn-sub">${esc(topoSub)}</div>
        </div>
        <div class="met-dyn-box">
          <div class="met-dyn-label">Wind Shear &amp; Ani Sıçrama Riski</div>
          <div class="met-dyn-val" style="color:${shearColor}">${esc(sh.riskLevel)}</div>
          <div class="met-dyn-sub">${sh.alerts.length ? `${sh.alerts.length} aktif bulgu` : 'LLWS veya ani yön/hız sıçraması yok'}</div>
        </div>
      </div>
      ${shearListHtml}`;
  }

  // ── Pist Bölümü, Kişisel Limitler & 24 Saatlik Pist Çizelgesi ──
  function renderRunwaySection(b) {
    const card = document.getElementById('runwayCard');
    const container = document.getElementById('runwayList');
    const windPill = document.getElementById('runwayWindPill');
    const tlBox = document.getElementById('timeline24hBox');

    if (!b.runways || b.runways.length === 0) {
      card.style.display = 'none';
      return;
    }
    card.style.display = 'block';

    const isFc = state.runwayMode === 'forecast';
    const evalObj = isFc ? b.rwyForecastEval : b.rwyMetarEval;
    const activeWind = isFc
      ? { dir: b.forecast.dir, speed: b.forecast.speed, gust: b.forecast.gust, vrb: b.forecast.vrb }
      : { dir: b.lastMetar.wind.dir, speed: b.lastMetar.wind.speed, gust: b.lastMetar.wind.gust, vrb: b.lastMetar.wind.vrb };

    document.getElementById('btnRunwayForecast').setAttribute('aria-selected', isFc ? 'true' : 'false');
    document.getElementById('btnRunwayMetar').setAttribute('aria-selected', !isFc ? 'true' : 'false');

    const modeName = isFc ? 'Hibrit Tahmin' : 'Son METAR';
    const dirTxt = formatWindDir(activeWind.dir, activeWind.vrb, activeWind.speed);
    windPill.innerHTML = `<span>💨 ${esc(modeName)}:</span> <strong>${esc(dirTxt)} / ${activeWind.speed}${activeWind.gust ? 'G' + activeWind.gust : ''} kt</strong> · <small style="color:var(--text2)">Limit XW ≤${evalObj.xwLimit} kt, TW ≤${evalObj.twLimit} kt</small>`;

    let html = '';
    for (const item of evalObj.ends) {
      const { rwy, end, comp } = item;
      const isRec = item === evalObj.recommended && item.suitable;
      const cardCls = isRec ? 'recommended' : (!item.suitable ? 'exceeded' : '');

      const badges = [];
      if (item.atisArr) badges.push('<span class="rwy-status-tag tag-atis">📡 D-ATIS İNİŞ</span>');
      if (item.atisDep) badges.push('<span class="rwy-status-tag tag-atis">🛫 D-ATIS KALKIŞ</span>');
      if (isRec) badges.push('<span class="rwy-status-tag tag-rec">⭐ EN UYGUN PİST</span>');
      else if (!item.suitable) badges.push(`<span class="rwy-status-tag tag-warning">⛔ ${esc(item.reasons[0] || 'LİMİT DIŞI')}</span>`);

      let hwLabel = 'Karşı Rüzgar (HW)';
      let hwColor = '#34d399';
      let hwVal = `+${comp.headwind} kt`;
      let hwSub = 'İdeal';
      if (comp.headwind < 0) {
        hwLabel = 'Arka Rüzgar (TW)';
        hwColor = item.twExceeded ? 'var(--red)' : 'var(--yellow)';
        hwVal = `-${comp.tailwind} kt`;
        hwSub = `Limit ≤${item.twLimit} kt`;
      } else if (comp.headwind === 0) {
        hwLabel = 'Boyuna Bileşen';
        hwColor = 'var(--text)';
        hwVal = '0 kt';
        hwSub = 'Nötr';
      }

      const xwColor = item.xwExceeded ? 'var(--red)' : (comp.crosswind <= 12 ? '#38bdf8' : '#fbbf24');
      const xwGustTxt = comp.gustCrosswind > comp.crosswind ? ` (G ${comp.gustCrosswind})` : '';
      const surfaceName =
        /CON/i.test(rwy.surface) ? 'Beton' :
        /ASP|PEM|BIT/i.test(rwy.surface) ? 'Asfalt' :
        (rwy.surface || 'Kaplama');
      const dimText = rwy.length_m
        ? `${rwy.length_m.toLocaleString('tr-TR')} × ${rwy.width_m || '—'} m (${rwy.length_ft} ft)${!item.lengthOk ? ` · ⚠️ Gerekli ≥${item.reqLengthM} m` : ''}`
        : '';

      html += `
        <div class="rwy-card ${cardCls}">
          <div class="rwy-card-header">
            <div class="rwy-ident-box">
              <span class="rwy-badge">PİST ${esc(end.ident)}</span>
              <span class="rwy-hdg">${end.heading !== null ? String(Math.round(end.heading)).padStart(3, '0') + '°' : '—'}</span>
            </div>
            <div style="display:flex;gap:4px;flex-wrap:wrap">${badges.join('')}</div>
          </div>
          <div class="rwy-meta">
            ${esc(dimText)}${dimText ? ' · ' : ''}${esc(surfaceName)}${rwy.lighted ? ' · 💡 Aydınlatmalı' : ''}
          </div>
          <div class="rwy-components-grid">
            <div class="rwy-comp-box">
              <div class="rwy-comp-label">${hwLabel}</div>
              <div class="rwy-comp-val" style="color:${hwColor}">${esc(hwVal)}</div>
              <div class="rwy-comp-sub">${esc(hwSub)}</div>
            </div>
            <div class="rwy-comp-box">
              <div class="rwy-comp-label">Yan Rüzgar (XW)</div>
              <div class="rwy-comp-val" style="color:${xwColor}">${comp.crosswind} kt${esc(xwGustTxt)}</div>
              <div class="rwy-comp-sub">${esc(comp.crosswindSide)} (≤${item.xwLimit} kt)</div>
            </div>
            <div class="rwy-comp-box">
              <div class="rwy-comp-label">XW Limit Aşımı</div>
              <div class="rwy-comp-val" style="color:${item.probXwExceed >= 35 ? 'var(--red)' : item.probXwExceed >= 15 ? 'var(--yellow)' : 'var(--green)'}">%${item.probXwExceed}</div>
              <div class="rwy-comp-sub">Olasılık</div>
            </div>
          </div>
        </div>`;
    }
    container.innerHTML = html;

    // 24 Saatlik Pist Değişim Zaman Çizelgesi (Madde 9)
    const tl = b.timeline24h;
    const changeSummary = tl.changes.length > 0
      ? `🔄 Beklenen pist değişimleri: ` + tl.changes.map((c) => `<strong>${esc(c.hourLabel)}</strong> (${esc(c.from)} → <strong>${esc(c.to)}</strong>, ${esc(c.wind)})`).join(' · ')
      : '✅ Önümüzdeki 24 saat boyunca hakim rüzgar rejimine göre ana pist yönünün sabit kalması bekleniyor.';

    tlBox.innerHTML = `
      <div style="margin-top:14px;padding-top:14px;border-top:1px solid rgba(51,65,85,0.5);">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:6px;">
          <strong style="font-size:0.88rem;color:var(--accent)">🕒 Önümüzdeki 24 Saat Aktif Pist &amp; Yan Rüzgar Zaman Çizelgesi</strong>
          <small style="color:var(--text2)">Saate tıklayarak hedef saati o dilime alabilirsiniz</small>
        </div>
        <div style="font-size:0.8rem;color:var(--text2);margin-bottom:8px;">${changeSummary}</div>
        <div class="timeline-strip">
          ${tl.hours.map((h) => {
            const isTarget = h.hourUtc === b.targetHour;
            const cls = [
              'tl-slot',
              h.changed ? 'changed' : '',
              !h.suitable ? 'unsuitable' : '',
              isTarget ? 'active-hour' : '',
            ].filter(Boolean).join(' ');
            return `<button type="button" class="${cls}" data-tl-hour="${h.hourUtc}" title="${esc(h.label)}: Pist ${esc(h.bestRunway)} · Rüzgar ${formatWindDir(h.forecast.dir, h.forecast.vrb, h.forecast.speed)}/${h.forecast.speed} kt · XW ${h.crosswind} kt">
              <div class="tl-hour">${esc(h.label)}</div>
              <div class="tl-rwy">RWY ${esc(h.bestRunway)}</div>
              <div class="tl-wind">${h.forecast.speed}${h.forecast.gust ? 'G' + h.forecast.gust : ''} kt</div>
              <div class="tl-xw">XW ${h.crosswind}</div>
            </button>`;
          }).join('')}
        </div>
      </div>`;
  }

  // ── Pist Pusulası Canvas (%80 Yön Belirsizlik Yelpazesi Dahil) ──
  function drawRunwayCompass(b) {
    const bundle = b || getActiveBundle();
    const canvas = document.getElementById('runwayCanvas');
    if (!canvas || !bundle) return;
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const size = 340;

    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.scale(dpr, dpr);

    const cx = size / 2, cy = size / 2, R = 150;
    ctx.clearRect(0, 0, size, size);

    const bgGrad = ctx.createRadialGradient(cx, cy, 20, cx, cy, R);
    bgGrad.addColorStop(0, '#0f172a');
    bgGrad.addColorStop(1, '#050a14');
    ctx.fillStyle = bgGrad;
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#1e293b'; ctx.lineWidth = 2; ctx.stroke();

    ctx.strokeStyle = 'rgba(51, 65, 85, 0.4)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 4]);
    [R * 0.4, R * 0.7].forEach((r) => {
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
    });
    ctx.setLineDash([]);

    for (let deg = 0; deg < 360; deg += 10) {
      const rad = (deg * Math.PI) / 180;
      const isMajor = deg % 30 === 0;
      const tickLen = isMajor ? 9 : 4;
      const rOuter = R - 4, rInner = rOuter - tickLen;
      ctx.strokeStyle = isMajor ? '#64748b' : '#334155';
      ctx.lineWidth = isMajor ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(cx + rOuter * Math.sin(rad), cy - rOuter * Math.cos(rad));
      ctx.lineTo(cx + rInner * Math.sin(rad), cy - rInner * Math.cos(rad));
      ctx.stroke();

      if (isMajor) {
        const textR = rInner - 12;
        let label = String(deg).padStart(3, '0');
        let isCard = false;
        if (deg === 0) { label = 'N'; isCard = true; }
        else if (deg === 90) { label = 'E'; isCard = true; }
        else if (deg === 180) { label = 'S'; isCard = true; }
        else if (deg === 270) { label = 'W'; isCard = true; }
        ctx.font = isCard ? 'bold 11px sans-serif' : '9px sans-serif';
        ctx.fillStyle = isCard ? '#38bdf8' : '#64748b';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, cx + textR * Math.sin(rad), cy - textR * Math.cos(rad));
      }
    }

    const runways = bundle.runways || [];
    if (!runways.length) return;

    // Vadi ekseni varsa hafif kesikli kılavuz çiz
    if (bundle.topo && bundle.topo.channellingIndex >= 0.2 && bundle.topo.axisDeg !== null) {
      const vRad = (bundle.topo.axisDeg * Math.PI) / 180;
      ctx.save();
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.25)';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 5]);
      ctx.beginPath();
      ctx.moveTo(cx - (R - 22) * Math.sin(vRad), cy + (R - 22) * Math.cos(vRad));
      ctx.lineTo(cx + (R - 22) * Math.sin(vRad), cy - (R - 22) * Math.cos(vRad));
      ctx.stroke();
      ctx.restore();
    }

    // Paralel pistleri grupla
    const groups = [];
    runways.forEach((rwy) => {
      if (rwy.ends[0].heading === null) return;
      const h = ((rwy.ends[0].heading % 180) + 180) % 180;
      let found = groups.find((g) => Math.abs(g.angle - h) < 10 || Math.abs(g.angle - h) > 170);
      if (!found) { found = { angle: h, runways: [] }; groups.push(found); }
      found.runways.push(rwy);
    });

    const offsets = new Map();
    groups.forEach((g) => {
      const spacing = Math.min(22, 95 / Math.max(1, g.runways.length));
      const start = -((g.runways.length - 1) * spacing) / 2;
      g.runways.forEach((rwy, idx) => offsets.set(rwy, start + idx * spacing));
    });

    runways.forEach((rwy) => {
      const end0 = rwy.ends[0];
      if (end0.heading === null) return;
      const end1 = rwy.ends[1] || { ident: '', heading: (end0.heading + 180) % 360 };
      const offset = offsets.get(rwy) || 0;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((end0.heading * Math.PI) / 180);

      const rwW = 16, rwL = 184;
      const rx = -rwW / 2 + offset, ry = -rwL / 2;
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(rx, ry, rwW, rwL);
      ctx.strokeStyle = rwy.closed ? '#7f1d1d' : '#475569';
      ctx.lineWidth = 1.4;
      ctx.strokeRect(rx, ry, rwW, rwL);

      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(offset, ry + 20);
      ctx.lineTo(offset, ry + rwL - 20);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.font = 'bold 8.5px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (end1.ident) {
        ctx.fillStyle = '#0f172a'; ctx.fillRect(offset - 10, ry - 13, 20, 11);
        ctx.strokeStyle = '#10b981'; ctx.lineWidth = 1; ctx.strokeRect(offset - 10, ry - 13, 20, 11);
        ctx.fillStyle = '#34d399'; ctx.fillText(end1.ident, offset, ry - 7.5);
      }
      ctx.fillStyle = '#0f172a'; ctx.fillRect(offset - 10, ry + rwL + 2, 20, 11);
      ctx.strokeStyle = '#10b981'; ctx.lineWidth = 1; ctx.strokeRect(offset - 10, ry + rwL + 2, 20, 11);
      ctx.fillStyle = '#34d399'; ctx.fillText(end0.ident, offset, ry + rwL + 7.5);
      ctx.restore();
    });

    const isFc = state.runwayMode === 'forecast';
    const activeWind = isFc
      ? {
          dir: bundle.forecast.dir,
          speed: bundle.forecast.speed,
          vrb: bundle.forecast.vrb,
          secMin: bundle.forecast.dirSectorMin,
          secMax: bundle.forecast.dirSectorMax,
        }
      : {
          dir: bundle.lastMetar.wind.dir,
          speed: bundle.lastMetar.wind.speed,
          vrb: bundle.lastMetar.wind.vrb,
          secMin: bundle.lastMetar.wind.varMin,
          secMax: bundle.lastMetar.wind.varMax,
        };

    // %80 Yön Belirsizlik / Değişkenlik Yelpazesi
    if (!activeWind.vrb && activeWind.dir !== null && activeWind.speed > 2 && activeWind.secMin !== null && activeWind.secMax !== null) {
      const aStart = ((activeWind.secMin - 90) * Math.PI) / 180;
      const aEnd = ((activeWind.secMax - 90) * Math.PI) / 180;
      ctx.save();
      ctx.fillStyle = 'rgba(56, 189, 248, 0.12)';
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, R - 16, aStart, aEnd, false);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    if (activeWind.vrb) {
      ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.arc(cx, cy, 52, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#0f172a'; ctx.fillRect(cx - 40, cy - 10, 80, 20);
      ctx.strokeStyle = '#38bdf8'; ctx.strokeRect(cx - 40, cy - 10, 80, 20);
      ctx.fillStyle = '#38bdf8'; ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(`VRB ${activeWind.speed}kt`, cx, cy);
    } else if (activeWind.speed <= 2 || activeWind.dir === null) {
      ctx.fillStyle = 'rgba(52, 211, 153, 0.2)';
      ctx.beginPath(); ctx.arc(cx, cy, 28, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#34d399'; ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('SAKİN', cx, cy - 4);
      ctx.font = '8.5px sans-serif';
      ctx.fillText(`${activeWind.speed} kt`, cx, cy + 8);
    } else {
      const theta = (activeWind.dir * Math.PI) / 180;
      const sx = cx + (R - 14) * Math.sin(theta);
      const sy = cy - (R - 14) * Math.cos(theta);
      const tx = cx + 16 * Math.sin(theta);
      const ty = cy - 16 * Math.cos(theta);
      const angle = Math.atan2(ty - sy, tx - sx);
      const back = angle + Math.PI;
      const headLen = 15;
      const bx = tx + headLen * 0.65 * Math.cos(back);
      const by = ty + headLen * 0.65 * Math.sin(back);

      ctx.save();
      ctx.shadowColor = '#38bdf8'; ctx.shadowBlur = 10;
      ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 3.5; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(bx, by); ctx.stroke();
      ctx.fillStyle = '#38bdf8';
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(tx + headLen * Math.cos(back - 0.45), ty + headLen * Math.sin(back - 0.45));
      ctx.lineTo(bx, by);
      ctx.lineTo(tx + headLen * Math.cos(back + 0.45), ty + headLen * Math.sin(back + 0.45));
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      ctx.save();
      ctx.translate(sx, sy);
      ctx.fillStyle = '#0f172a'; ctx.fillRect(-33, -11, 66, 22);
      ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 1.4; ctx.strokeRect(-33, -11, 66, 22);
      ctx.fillStyle = '#38bdf8'; ctx.font = 'bold 9px sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(`${String(activeWind.dir).padStart(3, '0')}°/${activeWind.speed}kt`, 0, 0);
      ctx.restore();
    }
  }

  // ── Bültenler, Yorum, Backtest & İstatistik Kartları ──
  function renderBulletinsCard(b) {
    const tafHtml = b.tafRaw
      ? `<div style="margin-top:12px;">
          <div style="font-size:0.78rem;font-weight:700;color:var(--accent);margin-bottom:6px;">📋 Aktif TAF (Terminal Tahmini)</div>
          <div class="taf-raw">${esc(b.tafRaw)}</div>
        </div>`
      : '';

    document.getElementById('bulletinsCard').innerHTML = `
      <h2>📡 Güncel Resmi Bültenler (${esc(b.icao)})</h2>
      <div style="font-size:0.78rem;font-weight:700;color:var(--accent);margin-bottom:6px;">📡 Son METAR / SPECI</div>
      <div class="taf-raw">${esc(b.lastMetar.raw)}</div>
      ${tafHtml}`;
  }

  function renderCommentaryCard(b) {
    const fc = b.forecast;
    const utcStr = `${String(b.targetHour).padStart(2, '0')}:${String(b.targetMin).padStart(2, '0')}`;
    const p = [];

    p.push(
      `<strong>${esc(b.icao)}</strong> meydanı için <strong>${esc(utcStr)} UTC</strong> tahmininde <strong>${b.metars.length} adet METAR</strong> gözlemi` +
      `${fc.tafEval ? `, <strong>${esc(fc.tafEval.source)}</strong>` : ''}` +
      `${fc.nwpEval ? ` ve <strong>${fc.nwpEval.models.length} sayısal hava tahmin modeli (${esc(fc.nwpEval.models.map((m) => m.name).join(', '))})</strong>` : ''} 3'lü ensemble olarak birleştirilmiştir.`
    );

    p.push(
      `🎯 <strong>Beklenen Rüzgar &amp; Belirsizlik:</strong> Hakim rüzgar <strong>${esc(formatWindDir(fc.dir, fc.vrb, fc.speed))} / ${fc.speed} kt</strong> olup %80 olasılıkla <strong>${fc.p10Speed}–${fc.p90Speed} kt</strong> aralığında seyredecektir.`
    );

    if (b.backtest.models.hybrid) {
      const hm = b.backtest.models.hybrid;
      p.push(
        `📊 <strong>Doğrulama (Backtest):</strong> Son 48–72 saatte hibrit model bu meydanda ortalama <strong>MAE = ${hm.mae} kt</strong> mutlak hata ve <strong>%${hm.hitRate} (±3 kt)</strong> isabet oranı üretmiştir` +
        `${b.backtest.mosBiasCorrectionKt ? ` (MOS sapma düzeltmesi: <strong>${b.backtest.mosBiasCorrectionKt > 0 ? '+' : ''}${b.backtest.mosBiasCorrectionKt} kt</strong>).` : '.'}`
      );
    }

    if (b.topo.channellingIndex >= 0.2 && b.topo.axisDeg !== null) {
      p.push(
        `🏔️ <strong>Topografik Kanalize Olma:</strong> Meydan çevresindeki +${b.topo.maxReliefM} m arazi yükseltisi rüzgarı <strong>${String(b.topo.axisDeg).padStart(3, '0')}°/${String(b.topo.recipAxisDeg).padStart(3, '0')}°</strong> vadi eksenine yönlendirmektedir.`
      );
    }

    if (b.datis.available) {
      const rwys = [...new Set([...b.datis.arrRunways, ...b.datis.depRunways])];
      p.push(
        `📻 <strong>D-ATIS Mutabakatı:</strong> Canlı D-ATIS yayınında aktif pistler <strong>${esc(rwys.join(', ') || 'belirtilmiş')}</strong> olarak raporlanmaktadır.`
      );
    }

    document.getElementById('commentaryCard').innerHTML = `
      <h2>💬 Sentez Yorum &amp; Meteorolojik Değerlendirme</h2>
      <div class="commentary">${p.join('<br><br>')}</div>`;
  }

  function renderBacktestCard(b) {
    const bt = b.backtest;
    const rows = Object.values(bt.models)
      .sort((a, c) => a.mae - c.mae)
      .map((m) => {
        const isHybrid = m.key === 'hybrid';
        const wPct = bt.nwpWeights[m.key] ? `%${Math.round(bt.nwpWeights[m.key] * 100)}` : (isHybrid ? 'Kalibre Çıktı' : 'Diurnal Baz');
        return `<tr class="${isHybrid ? 'highlight' : ''}">
          <td><strong>${esc(m.label)}</strong></td>
          <td>${m.n} saat</td>
          <td><strong style="color:${m.mae <= 3 ? 'var(--green)' : m.mae <= 4.8 ? 'var(--yellow)' : 'var(--orange)'}">${m.mae} kt</strong></td>
          <td>${m.rmse} kt</td>
          <td>${m.bias > 0 ? '+' : ''}${m.bias} kt</td>
          <td>${m.dirMae !== null ? m.dirMae + '°' : '—'}</td>
          <td>%${m.hitRate}</td>
          <td>${esc(wPct)}</td>
        </tr>`;
      })
      .join('');

    // Hedef saatteki tekil model öngörüleri
    let memberCards = '';
    if (b.forecast.nwpEval) {
      memberCards = `<div class="stat-grid" style="margin-bottom:14px;">
        ${b.forecast.nwpEval.models.map((m) => `
          <div class="stat-box">
            <div class="stat-label">${esc(m.name)} (${String(b.targetHour).padStart(2, '0')}Z)</div>
            <div class="stat-value" style="color:var(--accent)">${esc(formatWindDir(m.dir, false, m.speed))} / ${m.speed} kt</div>
            <div class="stat-unit">${m.gust ? `Gust ${m.gust} kt · ` : ''}${m.speedUpper !== null ? `Üst(80/100m): ${m.speedUpper} kt` : ''}</div>
          </div>`).join('')}
        <div class="stat-box">
          <div class="stat-label">72s Diurnal METAR (${String(b.targetHour).padStart(2, '0')}Z)</div>
          <div class="stat-value">${esc(formatWindDir(b.forecast.diur?.dir, b.forecast.diur?.vrb, b.forecast.diur?.speed))} / ${b.forecast.diur?.speed ?? '—'} kt</div>
          <div class="stat-unit">${b.forecast.diur?.matchingCount || 0} eşleşen saat gözlemi</div>
        </div>
      </div>`;
    }

    document.getElementById('backtestContent').innerHTML = `
      ${memberCards}
      <div style="font-size:0.8rem;color:var(--text2);margin-bottom:8px;">
        Son 48–72 saatlik gerçekleşen METAR rüzgarlarıyla yapılan yürüyen doğrulama (out-of-sample backtest). NWP model ağırlıkları ters-MAE ile bu meydana özel otomatik kalibre edilir.
      </div>
      <div tabindex="0" role="region" aria-label="Model doğrulama backtest tablosu" class="table-scroll">
        <table class="metar-table">
          <thead>
            <tr>
              <th>Model</th><th>Örneklem</th><th>Hız MAE</th><th>RMSE</th><th>Bias</th><th>Yön MAE</th><th>İsabet (±3 kt)</th><th>NWP İç Ağırlık</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }

  function renderStatsCard(b) {
    const metars = b.metars;
    const avgAll = (metars.reduce((s, m) => s + m.wind.speed, 0) / metars.length).toFixed(1);
    const maxAll = Math.max(...metars.map((m) => m.wind.speed));
    const maxGAll = Math.max(...metars.map((m) => m.wind.gust || 0));
    const calmPct = ((metars.filter((m) => m.wind.speed <= 2).length / metars.length) * 100).toFixed(0);
    const ifrCount = metars.filter((m) => m.flightCat.category === 'IFR' || m.flightCat.category === 'LIFR').length;

    document.getElementById('statsCard').innerHTML = `
      <h2>📈 72 Saatlik Meydan İstatistikleri (${esc(b.icao)})</h2>
      <div class="stat-grid">
        <div class="stat-box"><div class="stat-label">Toplam Rapor</div><div class="stat-value">${metars.length}</div><div class="stat-unit">METAR / SPECI</div></div>
        <div class="stat-box"><div class="stat-label">Ortalama Hız</div><div class="stat-value">${avgAll}</div><div class="stat-unit">kt</div></div>
        <div class="stat-box"><div class="stat-label">Maks Sürekli Hız</div><div class="stat-value">${maxAll}</div><div class="stat-unit">kt</div></div>
        <div class="stat-box"><div class="stat-label">Maks Hamle (Gust)</div><div class="stat-value">${maxGAll || '—'}</div><div class="stat-unit">${maxGAll ? 'kt' : 'Yok'}</div></div>
        <div class="stat-box"><div class="stat-label">Sakin Oranı (≤2kt)</div><div class="stat-value">%${calmPct}</div><div class="stat-unit">${metars.filter((m) => m.wind.speed <= 2).length}/${metars.length}</div></div>
        <div class="stat-box"><div class="stat-label">IFR / LIFR Oranı</div><div class="stat-value">%${Math.round((ifrCount / metars.length) * 100)}</div><div class="stat-unit">${ifrCount} rapor</div></div>
      </div>`;
  }

  function renderMetarTable(metars, targetHour) {
    let html = `<table class="metar-table"><thead><tr>
      <th>Gün</th><th>UTC</th><th>Kategori</th><th>Yön</th><th>Hız</th><th>Gust</th><th>Görüş</th><th>Tavan / Bulut</th><th>Hadise</th><th>T / Td</th><th>QNH</th>
    </tr></thead><tbody>`;

    for (const m of [...metars].reverse()) {
      const diff = Math.abs(m.utcHour - targetHour);
      const isMatch = diff <= 1 || diff >= 23;
      const dayLabels = ['Bugün', 'Dün', '2g önce', '3g önce'];
      const dayLabel = m.daysAgo < 4 ? dayLabels[m.daysAgo] : `${m.daysAgo}g önce`;
      const dayClass = `day-${Math.min(m.daysAgo, 3)}`;

      let dirCell = '<span style="color:var(--text2)">VRB/Sakin</span>';
      if (!m.wind.vrb && m.wind.dir !== null) {
        const rot = (m.wind.dir + 180) % 360;
        dirCell = `<span style="display:inline-flex;align-items:center;gap:5px;">
          <span style="display:inline-block;transform:rotate(${rot}deg);font-size:12px;color:var(--accent);">↑</span>
          <strong>${String(m.wind.dir).padStart(3, '0')}°</strong> <small>(${esc(dirText(m.wind.dir))})</small>
        </span>`;
      }

      const tempCell = m.tempData ? `${m.tempData.temp}°/${m.tempData.dew}°C` : '—';
      const qnhCell = m.qnh ? `${m.qnh}` : '—';
      const wxShort = m.wx.tokens.length ? esc(m.wx.tokens.join(' ')) : '—';

      html += `<tr class="${isMatch ? 'highlight' : ''}">
        <td><span class="day-badge ${dayClass}">${esc(dayLabel)}</span></td>
        <td>${String(m.utcHour).padStart(2, '0')}:${String(m.utcMin).padStart(2, '0')}Z</td>
        <td><span class="fcat-badge fcat-${esc(m.flightCat.category)}" style="padding:1px 6px;font-size:0.66rem">${esc(m.flightCat.category)}</span></td>
        <td>${dirCell}</td>
        <td><strong>${m.wind.speed} kt</strong></td>
        <td>${m.wind.gust ? m.wind.gust + ' kt' : '—'}</td>
        <td>${esc(m.vis ? m.vis.label : '—')}</td>
        <td>${esc(m.clouds ? m.clouds.label : '—')}</td>
        <td>${wxShort}</td>
        <td>${esc(tempCell)}</td>
        <td>${esc(qnhCell)}</td>
      </tr>`;
    }
    html += '</tbody></table>';
    document.getElementById('metarTableContainer').innerHTML = html;
  }

  // ── 72s Geçmiş METAR + Gelecek 24s Hibrit Tahmin & %80 Bant Grafiği ──
  function drawMiniArrow(ctx, x, y, deg, color, size = 6) {
    if (deg === null || deg === undefined) return;
    const rad = ((deg + 180) * Math.PI) / 180;
    const dx = size * Math.sin(rad), dy = -size * Math.cos(rad);
    ctx.save();
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(x - dx, y - dy); ctx.lineTo(x + dx, y + dy); ctx.stroke();
    const ha = 0.5, hl = size * 0.75;
    ctx.beginPath();
    ctx.moveTo(x + dx, y + dy);
    ctx.lineTo(x + dx - hl * Math.sin(rad - ha), y + dy + hl * Math.cos(rad - ha));
    ctx.lineTo(x + dx - hl * Math.sin(rad + ha), y + dy + hl * Math.cos(rad + ha));
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function renderChart(b) {
    const bundle = b || getActiveBundle();
    const canvas = document.getElementById('windChart');
    if (!canvas || !bundle || !bundle.metars.length) return;

    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const H = 285;
    const W = canvas.offsetWidth || 960;

    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.scale(dpr, dpr);

    const pad = { top: 28, right: 26, bottom: 46, left: 46 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;
    ctx.clearRect(0, 0, W, H);

    const sorted = bundle.metars;
    const fut = bundle.timeline24h?.hours || [];
    const maxObs = Math.max(...sorted.map((m) => m.wind.gust || m.wind.speed), 10);
    const maxFut = fut.length ? Math.max(...fut.map((h) => Math.max(h.forecast.p90Speed, h.forecast.gust || 0))) : 10;
    const maxSpd = Math.max(maxObs, maxFut, 12);
    const yScale = plotH / (maxSpd + 3);

    const tMin = sorted[0].date.getTime();
    const tMax = fut.length ? fut[fut.length - 1].date.getTime() : sorted[sorted.length - 1].date.getTime();
    const tRange = Math.max(1, tMax - tMin);
    const xOf = (ms) => pad.left + ((ms - tMin) / tRange) * plotW;
    const yOf = (kt) => pad.top + plotH - kt * yScale;

    // Y Ekseni
    ctx.strokeStyle = '#28364f';
    ctx.lineWidth = 0.6;
    ctx.font = '10px -apple-system, sans-serif';
    const step = maxSpd > 35 ? 10 : 5;
    for (let y = 0; y <= maxSpd + 3; y += step) {
      const py = yOf(y);
      ctx.beginPath(); ctx.moveTo(pad.left, py); ctx.lineTo(W - pad.right, py); ctx.stroke();
      ctx.fillStyle = '#94a3b8'; ctx.textAlign = 'right';
      ctx.fillText(y + ' kt', pad.left - 6, py + 3);
    }

    // X Ekseni
    for (let i = 0; i <= 6; i++) {
      const ms = tMin + (tRange / 6) * i;
      const t = new Date(ms);
      const x = xOf(ms);
      const lbl = `${String(t.getUTCDate()).padStart(2, '0')}/${String(t.getUTCHours()).padStart(2, '0')}Z`;
      ctx.fillStyle = '#94a3b8'; ctx.textAlign = 'center';
      ctx.fillText(lbl, x, H - 8);
      ctx.beginPath(); ctx.strokeStyle = '#28364f';
      ctx.moveTo(x, pad.top); ctx.lineTo(x, pad.top + plotH); ctx.stroke();
    }

    // "ŞİMDİ" dikey ayırıcı çizgi
    const nowX = xOf(sorted[sorted.length - 1].date.getTime());
    ctx.save();
    ctx.strokeStyle = 'rgba(129, 140, 248, 0.7)';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(nowX, pad.top); ctx.lineTo(nowX, pad.top + plotH); ctx.stroke();
    ctx.fillStyle = '#818cf8'; ctx.font = 'bold 9.5px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('ŞİMDİ → +24s TAHMİN', Math.min(W - 75, nowX + 52), pad.top - 8);
    ctx.restore();

    // Gelecek 24s %80 P10-P90 Belirsizlik Bandı + Tahmin Eğrisi
    if (fut.length > 1) {
      ctx.save();
      ctx.fillStyle = 'rgba(129, 140, 248, 0.16)';
      ctx.beginPath();
      fut.forEach((h, i) => {
        const x = xOf(h.date.getTime()), y = yOf(h.forecast.p90Speed);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      for (let i = fut.length - 1; i >= 0; i--) {
        ctx.lineTo(xOf(fut[i].date.getTime()), yOf(fut[i].forecast.p10Speed));
      }
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = '#818cf8';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.beginPath();
      fut.forEach((h, i) => {
        const x = xOf(h.date.getTime()), y = yOf(h.forecast.speed);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    }

    // Geçmiş 72s METAR Eğrisi
    ctx.beginPath();
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.1;
    ctx.lineJoin = 'round';
    state.chartPoints = [];
    sorted.forEach((m, i) => {
      const x = xOf(m.date.getTime());
      const y = yOf(m.wind.speed);
      state.chartPoints.push({ x, y, kind: 'metar', metar: m, index: i });
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Gelecek noktalarını da hover listesine ekle
    fut.forEach((h) => {
      const idx = state.chartPoints.length;
      state.chartPoints.push({
        x: xOf(h.date.getTime()),
        y: yOf(h.forecast.speed),
        kind: 'forecast',
        slot: h,
        index: idx,
      });
    });

    if (state.hoveredPointIndex >= 0 && state.hoveredPointIndex < state.chartPoints.length) {
      const hp = state.chartPoints[state.hoveredPointIndex];
      ctx.save();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.5)';
      ctx.lineWidth = 1.3;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(hp.x, pad.top); ctx.lineTo(hp.x, pad.top + plotH); ctx.stroke();
      ctx.restore();
    }

    // Noktalar & Hamleler
    const stride = sorted.length > 90 ? 2 : 1;
    for (let i = 0; i < state.chartPoints.length; i++) {
      const p = state.chartPoints[i];
      const isHov = i === state.hoveredPointIndex;

      if (p.kind === 'metar') {
        const m = p.metar;
        if (m.wind.gust) {
          const gy = yOf(m.wind.gust);
          ctx.beginPath(); ctx.arc(p.x, gy, isHov ? 4.5 : 2.8, 0, Math.PI * 2);
          ctx.fillStyle = '#f87171'; ctx.fill();
        }
        ctx.beginPath();
        ctx.arc(p.x, p.y, isHov ? 6 : 3.2, 0, Math.PI * 2);
        ctx.fillStyle = isHov ? '#fff' : windColor(m.wind.speed);
        ctx.fill();
        if (m.wind.dir !== null && (isHov || i % stride === 0)) {
          drawMiniArrow(ctx, p.x, p.y - (isHov ? 16 : 9), m.wind.dir, '#38bdf8', isHov ? 9 : 5);
        }
      } else {
        const fc = p.slot.forecast;
        ctx.beginPath();
        ctx.arc(p.x, p.y, isHov ? 6 : 3, 0, Math.PI * 2);
        ctx.fillStyle = isHov ? '#fff' : '#818cf8';
        ctx.fill();
        if (fc.dir !== null && (isHov || p.slot.offsetH % 2 === 0)) {
          drawMiniArrow(ctx, p.x, p.y - (isHov ? 16 : 9), fc.dir, '#818cf8', isHov ? 9 : 5);
        }
      }
    }

    // Lejant
    ctx.font = '10px -apple-system, sans-serif';
    ctx.textAlign = 'left';
    let lx = pad.left;
    const ly = H - 24;
    ctx.fillStyle = '#38bdf8'; ctx.beginPath(); ctx.arc(lx, ly, 4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#94a3b8'; ctx.fillText('72s Gözlem (kt)', lx + 8, ly + 3); lx += 105;
    ctx.fillStyle = '#f87171'; ctx.beginPath(); ctx.arc(lx, ly, 4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#94a3b8'; ctx.fillText('Gust', lx + 8, ly + 3); lx += 55;
    ctx.fillStyle = '#818cf8'; ctx.beginPath(); ctx.arc(lx, ly, 4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#94a3b8'; ctx.fillText('+24s Hibrit Tahmin & %80 Belirsizlik Bandı', lx + 8, ly + 3);
  }

  function setupChartHover() {
    const canvas = document.getElementById('windChart');
    const tooltip = document.getElementById('chartTooltip');
    if (!canvas || !tooltip) return;

    canvas.addEventListener('mousemove', (e) => {
      if (!state.chartPoints.length) return;
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      let closest = null, minDist = 9999;
      for (const pt of state.chartPoints) {
        const d = Math.abs(pt.x - mx);
        if (d < minDist) { minDist = d; closest = pt; }
      }
      if (closest && minDist < 22) {
        if (state.hoveredPointIndex !== closest.index) {
          state.hoveredPointIndex = closest.index;
          renderChart();
        }
        if (closest.kind === 'metar') {
          const m = closest.metar;
          const tStr = `${String(m.utcHour).padStart(2, '0')}:${String(m.utcMin).padStart(2, '0')}Z`;
          tooltip.innerHTML = `
            <div class="chart-tooltip-time">📡 METAR · ${esc(tStr)} (${esc(m.flightCat.category)})</div>
            <div class="chart-tooltip-grid">
              <div>
                <div class="chart-tooltip-label">Hız</div>
                <div class="chart-tooltip-val-large" style="color:${windColor(m.wind.speed)}">${m.wind.speed} kt</div>
                <div class="chart-tooltip-sub">${m.wind.gust ? 'Gust ' + m.wind.gust + ' kt' : Math.round(m.wind.speed * 1.852) + ' km/h'}</div>
              </div>
              <div>
                <div class="chart-tooltip-label">Yön</div>
                <div class="chart-tooltip-dir">${esc(formatWindDir(m.wind.dir, m.wind.vrb, m.wind.speed))}</div>
                <div class="chart-tooltip-sub">${esc(dirText(m.wind.dir))}</div>
              </div>
            </div>`;
        } else {
          const s = closest.slot;
          const fc = s.forecast;
          tooltip.innerHTML = `
            <div class="chart-tooltip-time">🎯 +${s.offsetH}s Tahmin · ${esc(s.label)} (Pist ${esc(s.bestRunway)})</div>
            <div class="chart-tooltip-grid">
              <div>
                <div class="chart-tooltip-label">Tahmin (%80)</div>
                <div class="chart-tooltip-val-large" style="color:#818cf8">${fc.speed} kt</div>
                <div class="chart-tooltip-sub">${fc.p10Speed}–${fc.p90Speed} kt</div>
              </div>
              <div>
                <div class="chart-tooltip-label">Yön / XW</div>
                <div class="chart-tooltip-dir">${esc(formatWindDir(fc.dir, fc.vrb, fc.speed))}</div>
                <div class="chart-tooltip-sub">XW ${s.crosswind} kt</div>
              </div>
            </div>`;
        }
        tooltip.style.display = 'block';
        tooltip.style.left = Math.max(100, Math.min(canvas.offsetWidth - 100, closest.x)) + 'px';
        tooltip.style.top = Math.max(75, closest.y) + 'px';
      } else {
        if (state.hoveredPointIndex !== -1) { state.hoveredPointIndex = -1; renderChart(); }
        tooltip.style.display = 'none';
      }
    });

    canvas.addEventListener('mouseleave', () => {
      if (state.hoveredPointIndex !== -1) { state.hoveredPointIndex = -1; renderChart(); }
      tooltip.style.display = 'none';
    });
  }

  // ── Dışa Aktarma: Paylaşılabilir URL, Metin Özeti & PDF Brifing (Madde 14) ──
  function updateUrlParams(copyToClipboard) {
    const primary = document.getElementById('airportInput').value.trim().toUpperCase();
    const alt = document.getElementById('altInput').value.trim().toUpperCase();
    const time = document.getElementById('timeInput').value;
    const params = new URLSearchParams();
    if (primary) params.set('icao', primary);
    if (alt) params.set('alt', alt);
    if (time) params.set('time', time);
    params.set('ac', state.preset);
    params.set('xwd', String(state.limits.maxXwDry));
    params.set('xww', String(state.limits.maxXwWet));
    params.set('tw', String(state.limits.maxTw));
    if (state.conditionOverride !== 'auto') params.set('cond', state.conditionOverride);

    const newUrl = `${window.location.pathname}?${params.toString()}`;
    window.history.replaceState(null, '', newUrl);

    if (copyToClipboard) {
      const fullUrl = window.location.href;
      navigator.clipboard?.writeText(fullUrl).then(
        () => showToast('🔗 Paylaşılabilir brifing bağlantısı panoya kopyalandı!'),
        () => showToast('🔗 Bağlantı adres çubuğuna güncellendi.')
      );
    }
  }

  function copyBriefingText() {
    const b = getActiveBundle();
    if (!b) return;
    const fc = b.forecast;
    const rec = b.rwyForecastEval.recommended;
    const utcStr = `${String(b.targetHour).padStart(2, '0')}:${String(b.targetMin).padStart(2, '0')}Z`;
    const lines = [
      `✈️ ${b.icao} (${b.meta.name || ''}) OPERASYONEL BRİFİNG — Hedef: ${utcStr}`,
      `• Tahmin Rüzgarı: ${formatWindDir(fc.dir, fc.vrb, fc.speed)} / ${fc.speed}${fc.gust ? 'G' + fc.gust : ''} kt (%80 Bant: ${fc.p10Speed}–${fc.p90Speed} kt, Güven %${fc.confidence})`,
      `• Kategori & Minimum: ${b.targetFlightCat.category} — ${b.targetFlightCat.minimumTier}`,
      rec ? `• En Uygun Pist (${state.limits.label}): RWY ${rec.end.ident} (HW ${rec.comp.headwind} kt, XW ${rec.comp.crosswind} kt, Limit Aşım Olasılığı %${rec.probXwExceed})` : '',
      b.densityAlt ? `• Yoğunluk İrtifası: ${b.densityAlt.densityAltFt} ft (PA ${b.densityAlt.pressureAltFt} ft, ISA ${b.densityAlt.isaDevC >= 0 ? '+' : ''}${b.densityAlt.isaDevC}°C)` : '',
      b.datis.available ? `• Canlı D-ATIS (${b.datis.source}): İniş [${b.datis.arrRunways.join(',') || '—'}] / Kalkış [${b.datis.depRunways.join(',') || '—'}]` : '• Canlı D-ATIS: Mevcut değil',
      (b.notam && b.notam.analysis && b.notam.analysis.highlights.length > 0)
        ? `• Öne Çıkan NOTAM'lar (${b.notam.sourceKind === 'sample' ? 'Örnek' : b.notam.analysis.counts.activeAtTarget + ' aktif'}): ${b.notam.analysis.highlights.slice(0, 3).map((h) => `[${h.id}] ${h.categoryLabel}`).join('; ')}`
        : '',
      `• Son METAR: ${b.lastMetar.raw}`,
    ].filter(Boolean);

    navigator.clipboard?.writeText(lines.join('\n')).then(
      () => showToast('📋 Operasyonel brifing özeti panoya kopyalandı!'),
      () => showToast('Kopyalama başarısız oldu.')
    );
  }

  function applyUrlParamsOnLoad() {
    const p = new URLSearchParams(window.location.search);
    const icao = (p.get('icao') || '').toUpperCase().trim();
    const alt = (p.get('alt') || '').toUpperCase().trim();
    const time = p.get('time');
    const ac = p.get('ac');

    if (ac && Engine.AIRCRAFT_PRESETS[ac]) {
      state.preset = ac;
      state.limits = { ...Engine.AIRCRAFT_PRESETS[ac] };
    }
    if (p.get('xwd')) state.limits.maxXwDry = parseInt(p.get('xwd'), 10) || state.limits.maxXwDry;
    if (p.get('xww')) state.limits.maxXwWet = parseInt(p.get('xww'), 10) || state.limits.maxXwWet;
    if (p.get('tw')) state.limits.maxTw = parseInt(p.get('tw'), 10) || state.limits.maxTw;
    if (p.get('cond')) state.conditionOverride = p.get('cond');

    syncLimitInputsFromState();

    if (time && /^\d{2}:\d{2}$/.test(time)) {
      document.getElementById('timeInput').value = time;
    } else {
      // Varsayılan olarak mevcut UTC saati
      const now = new Date();
      document.getElementById('timeInput').value =
        `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`;
    }

    if (alt) document.getElementById('altInput').value = alt;
    if (/^[A-Z0-9]{4}$/.test(icao)) {
      document.getElementById('airportInput').value = icao;
      analyze();
    }
  }

  // ── Yardımcılar & Olay Dinleyicileri ──
  function showError(msg) {
    const box = document.getElementById('errorBox');
    box.innerHTML = `<div class="error-msg">❌ ${esc(msg)}</div>`;
  }
  function hideError() { document.getElementById('errorBox').innerHTML = ''; }
  function showLoading(show) {
    document.getElementById('loadingBox').style.display = show ? '' : 'none';
    document.getElementById('analyzeBtn').disabled = show;
  }

  function bindEvents() {
    document.getElementById('analyzeBtn').addEventListener('click', analyze);
    ['airportInput', 'altInput', 'timeInput'].forEach((id) => {
      document.getElementById(id).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') analyze();
      });
    });

    document.getElementById('quickBar').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-quick-icao]');
      if (!btn) return;
      const icao = btn.getAttribute('data-quick-icao');
      if (state.activeView === 'datis-metar') {
        document.getElementById('dmAirportInput').value = icao;
        fetchQuickDatisMetar(icao);
      } else {
        document.getElementById('airportInput').value = icao;
        analyze();
      }
    });

    document.getElementById('aircraftPreset').addEventListener('change', (e) => {
      const id = e.target.value;
      state.preset = id;
      const preset = Engine.AIRCRAFT_PRESETS[id] || Engine.AIRCRAFT_PRESETS.CUSTOM;
      state.limits = { ...preset };
      syncLimitInputsFromState();
      recomputeRunwaysAndTimelineLive();
    });

    ['limitXwDry', 'limitXwWet', 'limitTw'].forEach((id) => {
      document.getElementById(id).addEventListener('change', () => {
        state.preset = 'CUSTOM';
        document.getElementById('aircraftPreset').value = 'CUSTOM';
        recomputeRunwaysAndTimelineLive();
      });
    });

    document.getElementById('surfaceCondSelect').addEventListener('change', recomputeRunwaysAndTimelineLive);

    document.getElementById('btnRunwayForecast').addEventListener('click', () => {
      state.runwayMode = 'forecast';
      const b = getActiveBundle();
      if (b) { renderRunwaySection(b); drawRunwayCompass(b); }
    });
    document.getElementById('btnRunwayMetar').addEventListener('click', () => {
      state.runwayMode = 'metar';
      const b = getActiveBundle();
      if (b) { renderRunwaySection(b); drawRunwayCompass(b); }
    });

    // 24 saatlik pist çizelgesinden bir saate tıklandığında o saati hedef saat olarak analiz et
    document.getElementById('timeline24hBox').addEventListener('click', (e) => {
      const slot = e.target.closest('[data-tl-hour]');
      if (!slot) return;
      const h = parseInt(slot.getAttribute('data-tl-hour'), 10);
      if (!Number.isFinite(h)) return;
      document.getElementById('timeInput').value = `${String(h).padStart(2, '0')}:00`;
      analyze();
    });

    // NOTAM Kartı Etkileşimleri (Filtre, Analiz Et, Örnek Yükle, Temizle)
    document.getElementById('notamCard').addEventListener('click', (e) => {
      const b = getActiveBundle();
      if (!b) return;

      const filterBtn = e.target.closest('[data-notam-filter]');
      if (filterBtn) {
        state.notamFilter = filterBtn.getAttribute('data-notam-filter') || 'all';
        renderNotamCard(b);
        return;
      }

      if (e.target.closest('#btnParseNotam')) {
        const ta = document.getElementById('notamRawInput');
        const text = ta ? ta.value.trim() : '';
        if (!text) {
          showToast('Lütfen önce analiz edilecek NOTAM metnini yapıştırın.');
          return;
        }
        saveNotams(b.icao, text, false);
        b.notam = {
          ...(b.notam || {}),
          rawText: text,
          sourceKind: 'manual',
          sourceLabel: 'Manuel Yapıştırılan NOTAM',
          analysis: Engine.parseAndAnalyzeNotams(text, b.icao, b.targetDate),
        };
        state.notamFilter = 'all';
        renderExecutiveSummary(b);
        renderOperationalAlerts(b);
        renderNotamCard(b);
        showToast(`📋 ${b.notam.analysis.counts.total} NOTAM analiz edildi.`);
        return;
      }

      if (e.target.closest('#btnSampleNotam')) {
        const sampleText = Engine.generateSampleNotamText(b.icao, b.runways);
        saveNotams(b.icao, sampleText, true);
        b.notam = {
          ...(b.notam || {}),
          rawText: sampleText,
          sourceKind: 'sample',
          sourceLabel: 'Örnek NOTAM (Test Verisi)',
          analysis: Engine.parseAndAnalyzeNotams(sampleText, b.icao, b.targetDate),
        };
        state.notamFilter = 'all';
        renderExecutiveSummary(b);
        renderOperationalAlerts(b);
        renderNotamCard(b);
        showToast(`🧪 ${b.icao} için örnek NOTAM verisi yüklendi.`);
        return;
      }

      if (e.target.closest('#btnClearNotam')) {
        clearSavedNotams(b.icao);
        b.notam = {
          ...(b.notam || {}),
          rawText: '',
          sourceKind: 'none',
          sourceLabel: '',
          analysis: null,
        };
        state.notamFilter = 'all';
        renderExecutiveSummary(b);
        renderOperationalAlerts(b);
        renderNotamCard(b);
        showToast(`🗑️ ${b.icao} NOTAM verisi temizlendi.`);
      }
    });

    // Çoklu meydan sekme / tablo tıklamaları + Klavye ok tuşu erişilebilirliği
    const handleSelectAirport = (e) => {
      const el = e.target.closest('[data-select-icao]');
      if (!el) return;
      const icao = el.getAttribute('data-select-icao');
      if (icao && icao !== state.activeIcao) {
        state.activeIcao = icao;
        renderComparisonAndTabs();
        renderActiveAirport();
      }
    };
    document.getElementById('airportTabsBar').addEventListener('click', handleSelectAirport);
    document.getElementById('comparisonCard').addEventListener('click', handleSelectAirport);
    document.getElementById('airportTabsBar').addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const idx = state.bundles.findIndex((b) => b.icao === state.activeIcao);
      if (idx === -1) return;
      const next = e.key === 'ArrowRight'
        ? (idx + 1) % state.bundles.length
        : (idx - 1 + state.bundles.length) % state.bundles.length;
      state.activeIcao = state.bundles[next].icao;
      renderComparisonAndTabs();
      renderActiveAirport();
      document.querySelector(`[data-select-icao="${state.activeIcao}"]`)?.focus();
    });

    // Görünüm sekmeleri (Tam Brifing / Sadece D-ATIS & METAR)
    const viewTabsBar = document.getElementById('viewTabsBar');
    viewTabsBar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-view]');
      if (!btn) return;
      setActiveView(btn.getAttribute('data-view'));
    });
    viewTabsBar.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const next = state.activeView === 'full' ? 'datis-metar' : 'full';
      setActiveView(next);
      document.querySelector(`#viewTabsBar [data-view="${next}"]`)?.focus();
    });
    document.getElementById('fullBriefingPanel').addEventListener('beforematch', () => setActiveView('full', { scrollTab: false }));
    document.getElementById('datisMetarPanel').addEventListener('beforematch', () => setActiveView('datis-metar', { scrollTab: false }));

    // D-ATIS & METAR sekmesi içi hızlı sorgu & aksiyonlar
    document.getElementById('dmFetchBtn').addEventListener('click', () => fetchQuickDatisMetar());
    document.getElementById('dmAirportInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') fetchQuickDatisMetar();
    });
    document.getElementById('datisMetarContent').addEventListener('click', (e) => {
      const active = getActiveDatisMetarBundle();
      if (e.target.closest('#btnCopyDatisMetar')) {
        copyDatisMetarText(active);
      } else if (e.target.closest('#btnRefreshDatisMetar') && active) {
        fetchQuickDatisMetar(active.icao);
      }
    });

    document.getElementById('executiveSummaryBox').addEventListener('click', (e) => {
      const b = getActiveBundle();
      if (!b) return;
      if (e.target.closest('#btnSummaryPlay')) {
        if (speechState.status === 'idle') playSummarySpeech(b);
        else stopSummarySpeech();
      } else if (e.target.closest('#btnSummaryPause')) {
        if (!speechState.supported) return;
        try {
          if (speechState.status === 'paused') {
            window.speechSynthesis.resume();
            speechState.status = 'playing';
          } else if (speechState.status === 'playing') {
            window.speechSynthesis.pause();
            speechState.status = 'paused';
          }
          updateSummaryAudioUI();
        } catch { /* ignore */ }
      } else if (e.target.closest('#btnSummaryRate')) {
        const rates = [1.0, 1.25, 1.5];
        const idx = rates.indexOf(speechState.rate);
        speechState.rate = rates[(idx + 1) % rates.length];
        if (speechState.status !== 'idle') {
          playSummarySpeech(b);
        } else {
          updateSummaryAudioUI();
        }
      }
    });

    document.getElementById('btnShareLink').addEventListener('click', () => updateUrlParams(true));
    document.getElementById('btnCopyBriefing').addEventListener('click', copyBriefingText);
    document.getElementById('btnPrintPdf').addEventListener('click', () => window.print());

    window.addEventListener('pagehide', () => stopSummarySpeech());
    window.addEventListener('beforeunload', () => stopSummarySpeech());

    window.addEventListener('resize', () => {
      const b = getActiveBundle();
      if (b) {
        drawRunwayCompass(b);
        renderChart(b);
      }
    });
  }

  // Başlangıç
  loadPrefs();
  renderQuickBar();
  bindEvents();
  setupChartHover();
  applyUrlParamsOnLoad();
})();
