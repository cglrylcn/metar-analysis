/* ═══════════════════════════════════════════════════════════════════════════
   METAR & Havacılık Operasyonel Brifing Motoru (engine.js)
   - 3'lü Hibrit Ensemble (72s METAR + Tarih Duyarlı Tam TAF + NWP: ECMWF/GFS/ICON)
   - Yürüyen Doğrulama (Walk-Forward Backtest: MAE, RMSE, Bias, Otomatik Ağırlık)
   - %80 Belirsizlik Bandı (P10–P90) ve Limit Aşım Olasılıkları
   - Görüş, Tavan (Ceiling), Hadise, Uçuş Kategorisi (VFR..LIFR) & Minimumlar
   - Rüzgar Kesmesi (LLWS 10m-80/100m, METAR WS, Ani Sıçrama), Yoğunluk İrtifası
   - DEM Topografya / Vadi Kanalize Olma (Channelling) & D-ATIS Operasyon Çözücü
   - 24 Saatlik Pist Değişim Zaman Çizelgesi & Uçak Limitleri / Uygunluk Skoru
   ═══════════════════════════════════════════════════════════════════════════ */

(function (global) {
  'use strict';

  const NATO_PHONETIC = {
    A: 'Alpha', B: 'Bravo', C: 'Charlie', D: 'Delta', E: 'Echo', F: 'Foxtrot',
    G: 'Golf', H: 'Hotel', I: 'India', J: 'Juliet', K: 'Kilo', L: 'Lima',
    M: 'Mike', N: 'November', O: 'Oscar', P: 'Papa', Q: 'Quebec', R: 'Romeo',
    S: 'Sierra', T: 'Tango', U: 'Uniform', V: 'Victor', W: 'Whiskey',
    X: 'X-Ray', Y: 'Yankee', Z: 'Zulu',
  };

  const AIRCRAFT_PRESETS = {
    A320: { id: 'A320', label: 'Airbus A320 Ailesi', maxXwDry: 38, maxXwWet: 29, maxTw: 10, minLengthM: 1800 },
    B737: { id: 'B737', label: 'Boeing 737 NG / MAX', maxXwDry: 33, maxXwWet: 27, maxTw: 10, minLengthM: 1850 },
    WIDE: { id: 'WIDE', label: 'Geniş Gövde (A330/A350/B777/B787)', maxXwDry: 35, maxXwWet: 28, maxTw: 10, minLengthM: 2400 },
    REG:  { id: 'REG',  label: 'Bölgesel / Turboprop (ATR72 / E190)', maxXwDry: 30, maxXwWet: 24, maxTw: 10, minLengthM: 1300 },
    GA:   { id: 'GA',   label: 'Genel Havacılık / Eğitim (C172)', maxXwDry: 15, maxXwWet: 12, maxTw: 5, minLengthM: 650 },
    CUSTOM: { id: 'CUSTOM', label: 'Özel Limitler', maxXwDry: 25, maxXwWet: 20, maxTw: 10, minLengthM: 1500 },
  };

  // ── Yardımcı Matematik & Açı Fonksiyonları ──
  function toKt(value, unit) {
    const v = parseFloat(value);
    if (!Number.isFinite(v)) return 0;
    if (unit === 'MPS') return Math.round(v * 1.94384);
    if (unit === 'KMH') return Math.round(v / 1.852);
    return Math.round(v);
  }

  function normDeg(d) {
    if (d === null || d === undefined || !Number.isFinite(d)) return null;
    let x = Math.round(d) % 360;
    if (x <= 0) x += 360;
    return x;
  }

  function angleDiffAbs(a, b) {
    if (a === null || b === null || a === undefined || b === undefined) return null;
    const d = Math.abs(((a - b) % 360 + 540) % 360 - 180);
    return d;
  }

  function signedAngleDiff(target, base) {
    return ((target - base + 540) % 360) - 180;
  }

  function weightedCircularMean(angles, weights) {
    if (!angles || !angles.length) return null;
    let s = 0, c = 0, wSum = 0;
    for (let i = 0; i < angles.length; i++) {
      if (angles[i] === null || angles[i] === undefined || !Number.isFinite(angles[i])) continue;
      const w = weights ? weights[i] : 1;
      if (w <= 0) continue;
      const r = (angles[i] * Math.PI) / 180;
      s += w * Math.sin(r);
      c += w * Math.cos(r);
      wSum += w;
    }
    if (wSum <= 0) return null;
    if (Math.hypot(s, c) / wSum < 1e-4) return normDeg(angles[0]);
    let m = (Math.atan2(s / wSum, c / wSum) * 180) / Math.PI;
    if (m <= 0) m += 360;
    return normDeg(m);
  }

  function circularConcentration(angles) {
    const valid = (angles || []).filter((a) => a !== null && Number.isFinite(a));
    if (valid.length < 2) return 0.5;
    let s = 0, c = 0;
    for (const a of valid) {
      const r = (a * Math.PI) / 180;
      s += Math.sin(r);
      c += Math.cos(r);
    }
    return Math.hypot(s, c) / valid.length; // 0..1
  }

  // Standart Normal CDF (Abramowitz & Stegun yaklaşımı, olasılık hesabı için)
  function normalCdf(z) {
    if (!Number.isFinite(z)) return 0.5;
    const t = 1 / (1 + 0.2316419 * Math.abs(z));
    const d = 0.3989422804 * Math.exp((-z * z) / 2);
    const p =
      d *
      t *
      (0.31938153 +
        t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    return z >= 0 ? 1 - p : p;
  }

  function probExceed(threshold, mean, sigma) {
    const s = Math.max(1.5, sigma || 3);
    return Math.min(99, Math.max(1, Math.round((1 - normalCdf((threshold - mean) / s)) * 100)));
  }

  // ── Çoklu Meydan Ham METAR/TAF Ayırıcı ──
  function splitMetarTafByAirport(rawText, requestedAirports) {
    const map = {};
    for (const a of requestedAirports || []) {
      map[a] = { metarLines: [], tafLines: [] };
    }
    if (!rawText) return map;

    const lines = rawText.replace(/\r\n/g, '\n').split('\n');
    let currentTafIcao = null;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      // TAF başlangıcı: "TAF LTFM ..." veya "TAF AMD LTFM ..." veya "TAF COR LTFM ..."
      const tafStart = trimmed.match(/^TAF(?:\s+(?:AMD|COR))?\s+([A-Z0-9]{4})\b/);
      if (tafStart) {
        const icao = tafStart[1];
        if (!map[icao]) map[icao] = { metarLines: [], tafLines: [] };
        currentTafIcao = icao;
        map[icao].tafLines.push(trimmed);
        continue;
      }

      // METAR / SPECI başlangıcı
      const metarStart =
        trimmed.match(/^(?:METAR|SPECI)(?:\s+(?:COR|AMD))?\s+([A-Z0-9]{4})\s+\d{6}Z\b/) ||
        trimmed.match(/^([A-Z0-9]{4})\s+\d{6}Z\b/);
      if (metarStart && !/^(BECMG|TEMPO|PROB)/.test(trimmed)) {
        const icao = metarStart[1];
        if (!map[icao]) map[icao] = { metarLines: [], tafLines: [] };
        currentTafIcao = null;
        map[icao].metarLines.push(trimmed);
        continue;
      }

      // TAF devam satırı (girintili veya FM / BECMG / TEMPO / PROB ile başlayan)
      if (
        currentTafIcao &&
        (/^\s/.test(rawLine) || /^(BECMG|TEMPO|FM\d{6}|PROB\d{2}|RMK|NSW|CAVOK|\d{4}\/\d{4})/.test(trimmed))
      ) {
        const arr = map[currentTafIcao].tafLines;
        arr[arr.length - 1] += ' ' + trimmed;
      } else {
        currentTafIcao = null;
      }
    }
    return map;
  }

  // ── Tarih Çözümleyici (Ay sonu geçişlerine duyarlı) ──
  function resolveDayHourMinToUtc(day, hour, min, refDate) {
    const ref = refDate ? new Date(refDate) : new Date();
    let extraDays = 0;
    let h = hour;
    if (h === 24) {
      h = 0;
      extraDays = 1;
    }
    // Önce aynı ay, önceki ay ve sonraki ay adaylarını üretip refDate'e en yakın olanı seç
    const candidates = [-1, 0, 1].map((monthOffset) => {
      const d = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth() + monthOffset, day + extraDays, h, min || 0, 0));
      return d;
    });
    candidates.sort((a, b) => Math.abs(a.getTime() - ref.getTime()) - Math.abs(b.getTime() - ref.getTime()));
    return candidates[0];
  }

  // ── METAR Bileşen Ayrıştırıcıları ──
  function parseMetarWind(text) {
    // Sakin rüzgar 00000KT / 00000MPS dahil
    const m = text.match(/\b(VRB|\d{3})(\d{2,3})(?:G(\d{2,3}))?(KT|MPS|KMH)\b/);
    if (!m) return null;
    const unit = m[4];
    const speed = toKt(m[2], unit);
    const gust = m[3] ? toKt(m[3], unit) : null;
    const vrb = m[1] === 'VRB';
    const rawDir = vrb ? null : parseInt(m[1], 10);
    const dir = vrb ? null : (speed === 0 && rawDir === 0 ? null : normDeg(rawDir));

    let varMin = null, varMax = null, varSpread = 0;
    const v = text.match(/\b(\d{3})V(\d{3})\b/);
    if (v) {
      varMin = normDeg(parseInt(v[1], 10));
      varMax = normDeg(parseInt(v[2], 10));
      varSpread = ((varMax - varMin + 360) % 360);
    }

    return {
      dir,
      speed,
      gust,
      vrb,
      calm: speed === 0,
      varMin,
      varMax,
      varSpread,
      unit,
      raw: m[0],
    };
  }

  function parseMetarTime(metar) {
    const m = metar.match(/\b(\d{2})(\d{2})(\d{2})Z\b/);
    if (!m) return null;
    return { day: parseInt(m[1], 10), hour: parseInt(m[2], 10), minute: parseInt(m[3], 10) };
  }

  function parseMetarQnh(metar) {
    const q = metar.match(/\bQ(\d{4})\b/);
    if (q) return parseInt(q[1], 10);
    const a = metar.match(/\bA(\d{4})\b/);
    if (a) return Math.round(parseFloat(a[1]) * 0.338639);
    return null;
  }

  function parseMetarTemp(metar) {
    const m = metar.match(/\b(M?\d{2})\/(M?\d{2})\b/);
    if (!m) return null;
    const parseT = (s) => (s.startsWith('M') ? -parseInt(s.slice(1), 10) : parseInt(s, 10));
    const temp = parseT(m[1]);
    const dew = parseT(m[2]);
    // -0 düzeltmesi
    return { temp: temp === 0 ? 0 : temp, dew: dew === 0 ? 0 : dew, spread: (temp === 0 ? 0 : temp) - (dew === 0 ? 0 : dew) };
  }

  function parseMetarVisibility(text) {
    const body = text.split(/\bRMK\b/)[0];
    if (/\bCAVOK\b/.test(body)) {
      return { meters: 10000, minDirMeters: null, sm: 10, cavok: true, rvr: [], label: '≥10 km (CAVOK)' };
    }

    // RVR grupları: R06/1200D, R16R/0550V0800U, R27R/P2000N
    const rvr = [];
    const rvrRe = /\bR(\d{2}[LRC]?)\/([MP]?)(\d{4})(?:V([MP]?)(\d{4}))?([UDN])?(?:FT)?\b/g;
    let rm;
    while ((rm = rvrRe.exec(body)) !== null) {
      const isFt = rm[0].endsWith('FT');
      const v1 = parseInt(rm[3], 10);
      const meters = isFt ? Math.round(v1 * 0.3048) : v1;
      rvr.push({ rwy: rm[1], meters, trend: rm[6] || null, raw: rm[0] });
    }

    // ABD Statute Miles: P6SM, M1/4SM, 1 1/2SM, 3/4SM, 10SM
    const smComp = body.match(/\b([PM])?(\d+)\s+(\d+)\/(\d+)SM\b/);
    if (smComp) {
      const val = parseInt(smComp[2], 10) + parseInt(smComp[3], 10) / parseInt(smComp[4], 10);
      const meters = Math.round(val * 1609.34);
      return { meters: Math.min(10000, meters), minDirMeters: null, sm: +val.toFixed(2), cavok: false, rvr, label: `${val.toFixed(1)} SM (${(meters / 1000).toFixed(1)} km)` };
    }
    const smFrac = body.match(/\b([PM])?(\d+)\/(\d+)SM\b/);
    if (smFrac) {
      let val = parseInt(smFrac[2], 10) / parseInt(smFrac[3], 10);
      if (smFrac[1] === 'M') val *= 0.8;
      const meters = Math.round(val * 1609.34);
      return { meters, minDirMeters: null, sm: +val.toFixed(2), cavok: false, rvr, label: `${smFrac[0]} (${meters} m)` };
    }
    const smInt = body.match(/\b([PM])?(\d{1,2})SM\b/);
    if (smInt) {
      const val = parseInt(smInt[2], 10);
      const meters = smInt[1] === 'P' ? 10000 : Math.min(10000, Math.round(val * 1609.34));
      return { meters, minDirMeters: null, sm: val, cavok: false, rvr, label: `${smInt[1] === 'P' ? '>' : ''}${val} SM (${meters >= 9999 ? '≥10 km' : (meters / 1000).toFixed(1) + ' km'})` };
    }

    // ICAO 4 haneli metre görüş (rüzgar veya AUTO sonrasında gelir; 2012/2118 gibi TAF periyotlarını dışla)
    const cleaned = body
      .replace(/\b\d{4}\/\d{4}\b/g, ' ')
      .replace(/\bR\d{2}[LRC]?\/\S+/g, ' ')
      .replace(/\b[QA]\d{4}\b/g, ' ');
    const mVis = cleaned.match(/(?:KT|MPS|KMH|AUTO|\b\d{3}V\d{3})\s+(\d{4})(?:NDV)?(?:\s+(\d{4})([NSEW]{1,2}))?\b/);
    const mFallback = !mVis ? cleaned.match(/\s(\d{4})(?:NDV)?\b/) : null;
    const rawM = mVis ? parseInt(mVis[1], 10) : (mFallback ? parseInt(mFallback[1], 10) : null);
    if (rawM !== null) {
      const meters = rawM === 9999 ? 10000 : rawM;
      const minDir = mVis && mVis[2] ? parseInt(mVis[2], 10) : null;
      const eff = minDir !== null ? Math.min(meters, minDir) : meters;
      const label = meters >= 9999
        ? (minDir ? `≥10 km (min ${minDir} m ${mVis[3]})` : '≥10 km')
        : (eff >= 5000 ? `${(eff / 1000).toFixed(1)} km` : `${eff} m`);
      return { meters: eff, prevailingMeters: meters, minDirMeters: minDir, sm: +(eff / 1609.34).toFixed(2), cavok: false, rvr, label };
    }

    return null;
  }

  function parseMetarClouds(text) {
    const body = text.split(/\bRMK\b/)[0];
    const layers = [];
    let ceilingFt = null;
    let hasCB = false;
    let hasTCU = false;
    const clear = /\b(CAVOK|SKC|CLR|NSC|NCD)\b/.test(body);

    const re = /\b(FEW|SCT|BKN|OVC|VV)(\d{3}|\/\/\/)(CB|TCU)?\b/g;
    let m;
    while ((m = re.exec(body)) !== null) {
      const cover = m[1];
      const hFt = m[2] === '///' ? null : parseInt(m[2], 10) * 100;
      const type = m[3] || null;
      if (type === 'CB') hasCB = true;
      if (type === 'TCU') hasTCU = true;
      layers.push({ cover, heightFt: hFt, type, raw: m[0] });
      if ((cover === 'BKN' || cover === 'OVC' || cover === 'VV') && hFt !== null) {
        if (ceilingFt === null || hFt < ceilingFt) ceilingFt = hFt;
      }
    }

    let label = 'Açık / Bulut Yok';
    if (ceilingFt !== null) {
      label = `Tavan ${ceilingFt.toLocaleString('tr-TR')} ft${hasCB ? ' (CB!)' : hasTCU ? ' (TCU)' : ''}`;
    } else if (layers.length > 0) {
      const lowest = layers[0];
      label = `Tavan Yok (${lowest.cover} ${lowest.heightFt || ''} ft${hasCB ? ' CB!' : ''})`;
    } else if (/\bCAVOK\b/.test(body)) {
      label = 'CAVOK (≥5000 ft açık)';
    } else if (!clear) {
      label = 'Belirtilmedi';
    }

    return { layers, ceilingFt, hasCB, hasTCU, clear, label };
  }

  const WX_MAP = {
    TS: 'Oraj (TS)',
    SH: 'Sağanak',
    FZ: 'Donan',
    BL: 'Tipi/Savrulan',
    DR: 'Alçak Savrulan',
    MI: 'Sığ',
    PR: 'Kısmi',
    BC: 'Parçalı',
    RA: 'Yağmur',
    DZ: 'Çisenti',
    SN: 'Kar',
    SG: 'Kar Taneleri',
    PL: 'Buz Peleti',
    GR: 'Dolu',
    GS: 'Küçük Dolu',
    FG: 'Sis',
    BR: 'Pus',
    HZ: 'Duman/Pus (HZ)',
    FU: 'Duman',
    DU: 'Toz',
    SA: 'Kum',
    VA: 'Volkanik Kül',
    SQ: 'Fırtına Hamlesi (Squall)',
    FC: 'Hortum/Funnel',
    SS: 'Kum Fırtınası',
    DS: 'Toz Fırtınası',
  };

  function parseMetarWeather(text) {
    // RVR ve RMK sonrasını temizle, TEMPO/BECMG trend kısmını ana hadiseden ayır
    const mainPart = text.split(/\b(?:RMK|TEMPO|BECMG|NOSIG)\b/)[0]
      .replace(/^(?:METAR|SPECI)\s+(?:COR\s+|AMD\s+)?[A-Z0-9]{4}\s+\d{6}Z\s+(?:AUTO\s+)?/, ' ');

    const re = /(?:^|\s)([-+]|VC)?(MI|PR|BC|DR|BL|SH|TS|FZ)?(DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PY|PO|SQ|FC|SS|DS){1,3}(?=\s|$)/g;
    const tokens = [];
    const labels = [];
    let convective = false;
    let freezing = false;
    let lowVis = false;
    let wetRunway = false;
    let contaminated = false;

    let m;
    while ((m = re.exec(mainPart)) !== null) {
      const tok = m[0].trim();
      if (!tok || /^(AUTO|NOSIG|CAVOK)$/.test(tok)) continue;
      tokens.push(tok);

      let desc = '';
      if (tok.startsWith('+')) desc += 'Kuvvetli ';
      else if (tok.startsWith('-')) desc += 'Hafif ';
      else if (tok.startsWith('VC')) desc += 'Meydan Civarı ';

      const core = tok.replace(/^([-+]|VC)/, '');
      const parts = [];
      for (let i = 0; i < core.length; i += 2) {
        const code = core.slice(i, i + 2);
        if (WX_MAP[code]) parts.push(WX_MAP[code]);
      }
      desc += parts.join(' ');
      labels.push(desc.trim() || tok);

      if (/TS|SQ|FC|GR/.test(tok)) convective = true;
      if (/FZ|SN|SG|PL|GR|GS|IC/.test(tok)) {
        if (/FZ/.test(tok)) freezing = true;
        contaminated = true;
      }
      if (/FG|BR|SS|DS|BLSN/.test(tok)) lowVis = true;
      if (/RA|DZ|SH|TS/.test(tok)) wetRunway = true;
    }

    // Pist durum grubu varsa (örn. R06/510340 -> 5 = ıslak, 2-9 kontamine)
    const rwyState = text.match(/\bR\d{2}[LRC]?\/(\d)(\d)(\d{2})(\d{2})\b/);
    let rwyDepositCode = null;
    if (rwyState) {
      rwyDepositCode = parseInt(rwyState[1], 10);
      if (rwyDepositCode === 1 || rwyDepositCode === 2) wetRunway = true;
      if (rwyDepositCode >= 3 && rwyDepositCode <= 9) {
        wetRunway = true;
        contaminated = true;
      }
    }

    return {
      tokens,
      labels,
      summary: labels.length ? labels.join(', ') : 'Belirgin Hadise Yok (NSW)',
      convective,
      freezing,
      lowVis,
      wetRunway,
      contaminated,
      rwyDepositCode,
    };
  }

  function parseMetarWindShear(text) {
    const warnings = [];
    if (/\bWS\s+ALL\s+RWY\b/.test(text)) warnings.push('Tüm Pistlerde Wind Shear (WS ALL RWY)');
    const rwyWs = [...text.matchAll(/\bWS\s+R(?:WY)?(\d{2}[LRC]?)\b/g)];
    for (const m of rwyWs) warnings.push(`Pist ${m[1]} Wind Shear`);
    const llws = text.match(/\bWS(\d{3})\/(\d{3})(\d{2,3})KT\b/);
    if (llws) warnings.push(`LLWS ${parseInt(llws[1], 10) * 100} ft: ${llws[2]}°/${llws[3]} kt`);
    return warnings;
  }

  // ── Uçuş Kategorisi (VFR/MVFR/IFR/LIFR) & Yaklaşma Minimumları ──
  function evaluateFlightCategory(vis, clouds, wx) {
    const visM = vis ? vis.meters : 10000;
    const minRvr = vis && vis.rvr && vis.rvr.length ? Math.min(...vis.rvr.map((r) => r.meters)) : null;
    const effVisM = minRvr !== null ? Math.max(visM, minRvr) : visM;
    const ceil = clouds && clouds.ceilingFt !== null ? clouds.ceilingFt : 99999;

    let category = 'VFR';
    let color = 'var(--green)';
    if (ceil < 500 || visM < 1600) {
      category = 'LIFR';
      color = '#e879f9';
    } else if (ceil < 1000 || visM < 4800) {
      category = 'IFR';
      color = 'var(--red)';
    } else if (ceil <= 3000 || visM <= 8000) {
      category = 'MVFR';
      color = 'var(--accent)';
    }

    // Yaklaşma minimumları uygunluk kademesi
    let minimumTier = 'Görerek & Tüm Aletli Yaklaşmalar Uygun';
    let minimumCode = 'VISUAL';
    let minimumOk = true;

    if (ceil >= 1500 && effVisM >= 5000) {
      minimumTier = 'Görerek Yaklaşma / VMC Uygun';
      minimumCode = 'VISUAL';
    } else if (ceil >= 400 && effVisM >= 1600) {
      minimumTier = 'RNP / VOR / ILS CAT I Uygun';
      minimumCode = 'NPA_CAT1';
    } else if (ceil >= 200 && effVisM >= 550) {
      minimumTier = 'ILS CAT I Minimumlarında (DH ≥200 ft / RVR ≥550 m)';
      minimumCode = 'CAT1';
    } else if (ceil >= 100 && effVisM >= 300) {
      minimumTier = 'LVP — Yalnızca ILS CAT II / III Uygun';
      minimumCode = 'CAT2';
    } else {
      minimumTier = 'LVP — CAT I/II Altı! Yalnızca CAT IIIB/C veya Meydan Limit Dışı';
      minimumCode = 'CAT3_OR_BELOW';
      minimumOk = false;
    }

    if (wx && (wx.convective || (clouds && clouds.hasCB))) {
      minimumTier += ' · ⚠️ CB / Konvektif Hücre Uyarısı';
    }

    return { category, color, minimumTier, minimumCode, minimumOk, effVisM, ceilFt: ceil === 99999 ? null : ceil };
  }

  function parseFullMetar(line, nowRef) {
    const now = nowRef || new Date();
    const wind = parseMetarWind(line);
    const time = parseMetarTime(line);
    if (!wind || !time) return null;

    let date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), time.day, time.hour, time.minute));
    if (date > new Date(now.getTime() + 2 * 86400000)) date.setUTCMonth(date.getUTCMonth() - 1);

    const qnh = parseMetarQnh(line);
    const tempData = parseMetarTemp(line);
    const vis = parseMetarVisibility(line);
    const clouds = parseMetarClouds(line);
    const wx = parseMetarWeather(line);
    const ws = parseMetarWindShear(line);
    const flightCat = evaluateFlightCategory(vis, clouds, wx);

    return {
      raw: line,
      isSpeci: /^SPECI\b/.test(line),
      isAuto: /\bAUTO\b/.test(line),
      wind,
      utc: time,
      date,
      utcHour: time.hour,
      utcMin: time.minute,
      qnh,
      tempData,
      vis,
      clouds,
      wx,
      ws,
      flightCat,
      daysAgo: Math.max(0, Math.floor((now.getTime() - date.getTime()) / 86400000)),
    };
  }

  // ── Madde 4 (Yeni): Tam Tarih Duyarlı TAF Ayrıştırıcı (BASE, FM, BECMG, TEMPO, PROB30/40) ──
  function parseTafPeriod(periodStr, refDate) {
    const m = periodStr.match(/^(\d{2})(\d{2})\/(\d{2})(\d{2})$/);
    if (!m) return null;
    const start = resolveDayHourMinToUtc(parseInt(m[1], 10), parseInt(m[2], 10), 0, refDate);
    let end = resolveDayHourMinToUtc(parseInt(m[3], 10), parseInt(m[4], 10), 0, start);
    if (end < start) {
      end = new Date(end.getTime());
      end.setUTCMonth(end.getUTCMonth() + 1);
    }
    return { start, end, raw: periodStr };
  }

  function parseTafSegmentFields(segText) {
    return {
      wind: parseMetarWind(segText),
      vis: parseMetarVisibility(segText),
      clouds: /\b(CAVOK|SKC|CLR|NSC|FEW|SCT|BKN|OVC|VV)\b/.test(segText) ? parseMetarClouds(segText) : null,
      wx: parseMetarWeather(segText),
      nsw: /\bNSW\b/.test(segText),
      ws: parseMetarWindShear(segText),
    };
  }

  function parseFullTaf(tafText, refDate) {
    if (!tafText || !tafText.trim()) return null;
    const ref = refDate || new Date();
    const clean = tafText.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ');

    // Issue time (varsa)
    let baseRef = ref;
    const issueM = clean.match(/\b(\d{2})(\d{2})(\d{2})Z\b/);
    if (issueM) {
      baseRef = resolveDayHourMinToUtc(parseInt(issueM[1], 10), parseInt(issueM[2], 10), parseInt(issueM[3], 10), ref);
    }

    // Ana geçerlilik periyodu
    const valM = clean.match(/\b(\d{4}\/\d{4})\b/);
    const validity = valM ? parseTafPeriod(valM[1], baseRef) : null;
    const anchorRef = validity ? validity.start : baseRef;

    // Değişim gruplarını böl: FMddhhmm | PROB30/40 [TEMPO] ddhh/ddhh | BECMG ddhh/ddhh | TEMPO ddhh/ddhh
    const tokenRe = /\b(FM\d{6}|PROB(?:30|40)\s+TEMPO\s+\d{4}\/\d{4}|PROB(?:30|40)\s+\d{4}\/\d{4}|BECMG\s+\d{4}\/\d{4}|TEMPO\s+\d{4}\/\d{4})\b/g;
    const splits = [];
    let tm;
    while ((tm = tokenRe.exec(clean)) !== null) {
      splits.push({ index: tm.index, header: tm[1] });
    }

    const baseSlice = splits.length > 0 ? clean.slice(0, splits[0].index) : clean;
    const baseFields = parseTafSegmentFields(baseSlice);

    const groups = [];
    for (let i = 0; i < splits.length; i++) {
      const startIdx = splits[i].index + splits[i].header.length;
      const endIdx = i + 1 < splits.length ? splits[i + 1].index : clean.length;
      const body = clean.slice(startIdx, endIdx).trim();
      const hdr = splits[i].header;
      const fields = parseTafSegmentFields(body);

      if (hdr.startsWith('FM')) {
        const fmM = hdr.match(/^FM(\d{2})(\d{2})(\d{2})$/);
        const fmDate = resolveDayHourMinToUtc(parseInt(fmM[1], 10), parseInt(fmM[2], 10), parseInt(fmM[3], 10), anchorRef);
        groups.push({
          kind: 'FM',
          start: fmDate,
          end: validity ? validity.end : new Date(fmDate.getTime() + 24 * 3600000),
          prob: null,
          label: `TAF ${hdr}Z`,
          fields,
          raw: `${hdr} ${body}`,
        });
      } else if (hdr.startsWith('BECMG')) {
        const pStr = hdr.split(/\s+/)[1];
        const per = parseTafPeriod(pStr, anchorRef);
        if (per) {
          groups.push({
            kind: 'BECMG',
            start: per.start,
            end: per.end,
            prob: null,
            label: `TAF BECMG ${pStr}`,
            fields,
            raw: `${hdr} ${body}`,
          });
        }
      } else if (hdr.startsWith('TEMPO')) {
        const pStr = hdr.split(/\s+/)[1];
        const per = parseTafPeriod(pStr, anchorRef);
        if (per) {
          groups.push({
            kind: 'TEMPO',
            start: per.start,
            end: per.end,
            prob: 50,
            label: `TAF TEMPO ${pStr}`,
            fields,
            raw: `${hdr} ${body}`,
          });
        }
      } else if (hdr.startsWith('PROB')) {
        const pm = hdr.match(/^PROB(30|40)(?:\s+TEMPO)?\s+(\d{4}\/\d{4})$/);
        if (pm) {
          const per = parseTafPeriod(pm[2], anchorRef);
          if (per) {
            groups.push({
              kind: 'PROB',
              start: per.start,
              end: per.end,
              prob: parseInt(pm[1], 10),
              label: `TAF PROB${pm[1]} ${pm[2]}`,
              fields,
              raw: `${hdr} ${body}`,
            });
          }
        }
      }
    }

    return {
      raw: clean,
      validity,
      baseFields,
      groups,
    };
  }

  function evaluateTafAtDate(parsedTaf, targetDate) {
    if (!parsedTaf || !targetDate) return null;
    const t = targetDate.getTime();

    // Eğer TAF geçerlilik aralığı biliniyorsa ve hedef zaman geçerlilikten >3 saat uzaksa düşük güven işaretle
    let inValidity = true;
    if (parsedTaf.validity) {
      if (t < parsedTaf.validity.start.getTime() - 2 * 3600000 || t > parsedTaf.validity.end.getTime() + 2 * 3600000) {
        inValidity = false;
      }
    }

    let state = {
      wind: parsedTaf.baseFields.wind ? { ...parsedTaf.baseFields.wind } : null,
      vis: parsedTaf.baseFields.vis || null,
      clouds: parsedTaf.baseFields.clouds || null,
      wx: parsedTaf.baseFields.wx || null,
      source: 'TAF Ana Grubu',
    };

    const activeTempos = [];

    for (const g of parsedTaf.groups) {
      const gs = g.start.getTime();
      const ge = g.end.getTime();

      if (g.kind === 'FM') {
        if (t >= gs) {
          state = {
            wind: g.fields.wind ? { ...g.fields.wind } : state.wind,
            vis: g.fields.vis || state.vis,
            clouds: g.fields.clouds || state.clouds,
            wx: g.fields.nsw ? null : (g.fields.wx && g.fields.wx.tokens.length ? g.fields.wx : null),
            source: g.label,
          };
        }
      } else if (g.kind === 'BECMG') {
        if (t >= ge) {
          if (g.fields.wind) state.wind = { ...g.fields.wind };
          if (g.fields.vis) state.vis = g.fields.vis;
          if (g.fields.clouds) state.clouds = g.fields.clouds;
          if (g.fields.nsw) state.wx = null;
          else if (g.fields.wx && g.fields.wx.tokens.length) state.wx = g.fields.wx;
          state.source = g.label;
        } else if (t >= gs && ge > gs) {
          // Geçiş penceresi içinde doğrusal/dairesel interpolasyon
          const frac = (t - gs) / (ge - gs);
          if (g.fields.wind && state.wind) {
            const spd = Math.round(state.wind.speed * (1 - frac) + g.fields.wind.speed * frac);
            let dir = g.fields.wind.dir;
            if (state.wind.dir !== null && g.fields.wind.dir !== null) {
              dir = weightedCircularMean([state.wind.dir, g.fields.wind.dir], [1 - frac, frac]);
            }
            const gust = (state.wind.gust || g.fields.wind.gust)
              ? Math.round((state.wind.gust || state.wind.speed) * (1 - frac) + (g.fields.wind.gust || g.fields.wind.speed) * frac)
              : null;
            state.wind = {
              ...g.fields.wind,
              speed: spd,
              dir,
              gust: gust && gust > spd + 2 ? gust : g.fields.wind.gust,
              vrb: frac > 0.5 ? g.fields.wind.vrb : state.wind.vrb,
            };
          } else if (g.fields.wind) {
            state.wind = { ...g.fields.wind };
          }
          if (frac >= 0.5) {
            if (g.fields.vis) state.vis = g.fields.vis;
            if (g.fields.clouds) state.clouds = g.fields.clouds;
            if (g.fields.wx && g.fields.wx.tokens.length) state.wx = g.fields.wx;
          }
          state.source = `${g.label} (%${Math.round(frac * 100)} geçiş)`;
        }
      } else if (g.kind === 'TEMPO' || g.kind === 'PROB') {
        if (t >= gs && t <= ge) {
          activeTempos.push(g);
        }
      }
    }

    // Aktif TEMPO / PROB risklerini çıkar
    let worstTempoGust = null;
    let worstTempoSpeed = null;
    let tempoWind = null;
    const tempoAlerts = [];
    for (const tp of activeTempos) {
      if (tp.fields.wind) {
        const w = tp.fields.wind;
        if (worstTempoSpeed === null || w.speed > worstTempoSpeed) {
          worstTempoSpeed = w.speed;
          tempoWind = { ...w, label: tp.label, prob: tp.prob };
        }
        const gVal = w.gust || w.speed;
        if (worstTempoGust === null || gVal > worstTempoGust) worstTempoGust = gVal;
      }
      const wxTxt = tp.fields.wx && tp.fields.wx.tokens.length ? tp.fields.wx.summary : '';
      const visTxt = tp.fields.vis ? `Görüş ${tp.fields.vis.label}` : '';
      const cldTxt = tp.fields.clouds && tp.fields.clouds.ceilingFt ? `Tavan ${tp.fields.clouds.ceilingFt} ft` : '';
      const windTxt = tp.fields.wind ? `Rüzgar ${tp.fields.wind.raw}` : '';
      const summary = [windTxt, visTxt, cldTxt, wxTxt].filter(Boolean).join(' · ');
      tempoAlerts.push({ label: tp.label, prob: tp.prob, summary: summary || tp.raw, fields: tp.fields });
    }

    if (!state.wind && !tempoWind) return null;

    return {
      inValidity,
      dir: state.wind ? state.wind.dir : (tempoWind ? tempoWind.dir : null),
      speed: state.wind ? state.wind.speed : (tempoWind ? tempoWind.speed : 0),
      gust: state.wind ? state.wind.gust : null,
      vrb: state.wind ? state.wind.vrb : false,
      source: state.source,
      vis: state.vis,
      clouds: state.clouds,
      wx: state.wx,
      activeTempos: tempoAlerts,
      tempoWind,
      worstTempoGust,
    };
  }

  // ── Madde 1: NWP Çoklu Model (ECMWF + GFS + ICON) Ayrıştırıcı ──
  function parseNwpResponse(nwpJson) {
    if (!nwpJson || !nwpJson.hourly || !Array.isArray(nwpJson.hourly.time)) return null;
    const h = nwpJson.hourly;
    const times = h.time.map((iso) => Date.parse(iso.endsWith('Z') ? iso : iso + 'Z'));

    const MODELS = [
      { key: 'ecmwf', suffix: '_ecmwf_ifs025', name: 'ECMWF IFS 0.25°' },
      { key: 'gfs', suffix: '_gfs_seamless', name: 'NOAA GFS' },
      { key: 'icon', suffix: '_icon_seamless', name: 'DWD ICON' },
      { key: 'best', suffix: '_best_match', name: 'Open-Meteo Best' },
    ];

    const series = {};
    for (const m of MODELS) {
      const spd = h[`wind_speed_10m${m.suffix}`] || (m.key === 'best' ? h.wind_speed_10m : null);
      const dir = h[`wind_direction_10m${m.suffix}`] || (m.key === 'best' ? h.wind_direction_10m : null);
      const gst = h[`wind_gusts_10m${m.suffix}`] || (m.key === 'best' ? h.wind_gusts_10m : null);
      const spd80 = h[`wind_speed_80m${m.suffix}`] || h[`wind_speed_100m${m.suffix}`] || null;
      const dir80 = h[`wind_direction_80m${m.suffix}`] || h[`wind_direction_100m${m.suffix}`] || null;
      const tmp = h[`temperature_2m${m.suffix}`] || null;
      const pmsl = h[`pressure_msl${m.suffix}`] || null;
      const prcp = h[`precipitation${m.suffix}`] || null;

      if (Array.isArray(spd) && spd.some((v) => v !== null && Number.isFinite(v))) {
        series[m.key] = { name: m.name, spd, dir, gst, spd80, dir80, tmp, pmsl, prcp };
      }
    }

    if (Object.keys(series).length === 0) return null;
    return { times, series, elevationM: nwpJson.elevation ?? null };
  }

  function sampleSeriesAtTime(times, seriesObj, targetMs) {
    if (!seriesObj) return null;
    // En yakın saat dilimi (doğrusal interpolasyon ile)
    let idx = -1;
    let bestDt = Infinity;
    for (let i = 0; i < times.length; i++) {
      const dt = Math.abs(times[i] - targetMs);
      if (dt < bestDt) {
        bestDt = dt;
        idx = i;
      }
    }
    if (idx === -1 || bestDt > 3.5 * 3600000) return null;

    const spd = seriesObj.spd?.[idx];
    const dir = seriesObj.dir?.[idx];
    if (spd === null || spd === undefined || !Number.isFinite(spd)) return null;

    const gst = seriesObj.gst?.[idx];
    const spd80 = seriesObj.spd80?.[idx];
    const dir80 = seriesObj.dir80?.[idx];
    const tmp = seriesObj.tmp?.[idx];
    const pmsl = seriesObj.pmsl?.[idx];
    const prcp = seriesObj.prcp?.[idx];

    return {
      speed: Math.round(spd),
      rawSpeed: spd,
      dir: Number.isFinite(dir) ? normDeg(dir) : null,
      gust: Number.isFinite(gst) ? Math.round(gst) : null,
      speedUpper: Number.isFinite(spd80) ? Math.round(spd80) : null,
      dirUpper: Number.isFinite(dir80) ? normDeg(dir80) : null,
      tempC: Number.isFinite(tmp) ? +tmp.toFixed(1) : null,
      qnh: Number.isFinite(pmsl) ? Math.round(pmsl) : null,
      precipMm: Number.isFinite(prcp) ? +prcp.toFixed(1) : 0,
    };
  }

  function evaluateNwpAtDate(parsedNwp, targetDate, modelWeights) {
    if (!parsedNwp || !targetDate) return null;
    const ms = targetDate.getTime();
    const coreKeys = ['ecmwf', 'gfs', 'icon'];
    const models = {};
    for (const k of coreKeys) {
      const s = sampleSeriesAtTime(parsedNwp.times, parsedNwp.series[k], ms);
      if (s) models[k] = { key: k, name: parsedNwp.series[k].name, ...s };
    }
    const bestFallback = sampleSeriesAtTime(parsedNwp.times, parsedNwp.series.best, ms);
    const activeModels = Object.values(models);
    if (activeModels.length === 0 && bestFallback) {
      activeModels.push({ key: 'best', name: 'Open-Meteo NWP', ...bestFallback });
    }
    if (activeModels.length === 0) return null;

    let wSum = 0, spdAcc = 0, gstMax = 0;
    const dirs = [], dirW = [];
    let upperSpd = null, upperDir = null, tempC = null, qnh = null, precipMm = 0;

    for (const m of activeModels) {
      const w = (modelWeights && modelWeights[m.key]) || (m.key === 'ecmwf' ? 0.42 : m.key === 'icon' ? 0.30 : 0.28);
      spdAcc += m.rawSpeed * w;
      wSum += w;
      if (m.gust && m.gust > gstMax) gstMax = m.gust;
      if (m.dir !== null) { dirs.push(m.dir); dirW.push(w); }
      if (upperSpd === null && m.speedUpper !== null) { upperSpd = m.speedUpper; upperDir = m.dirUpper; }
      if (tempC === null && m.tempC !== null) tempC = m.tempC;
      if (qnh === null && m.qnh !== null) qnh = m.qnh;
      if (m.precipMm > precipMm) precipMm = m.precipMm;
    }

    const meanSpeed = Math.round(spdAcc / wSum);
    const meanDir = weightedCircularMean(dirs, dirW);
    const speeds = activeModels.map((m) => m.rawSpeed);
    const spreadKt = speeds.length > 1 ? +(Math.max(...speeds) - Math.min(...speeds)).toFixed(1) : 0;

    let dirSpreadDeg = 0;
    if (dirs.length > 1 && meanDir !== null) {
      dirSpreadDeg = Math.round(Math.max(...dirs.map((d) => angleDiffAbs(d, meanDir))));
    }

    // 10m -> 80m/100m vektörel rüzgar kesmesi (LLWS)
    let llwsVectorKt = null;
    if (upperSpd !== null && upperDir !== null && meanDir !== null) {
      const u1 = meanSpeed * Math.sin((meanDir * Math.PI) / 180);
      const v1 = meanSpeed * Math.cos((meanDir * Math.PI) / 180);
      const u2 = upperSpd * Math.sin((upperDir * Math.PI) / 180);
      const v2 = upperSpd * Math.cos((upperDir * Math.PI) / 180);
      llwsVectorKt = Math.round(Math.hypot(u2 - u1, v2 - v1));
    }

    return {
      speed: meanSpeed,
      dir: meanDir,
      gust: gstMax > meanSpeed + 3 ? gstMax : null,
      spreadKt,
      dirSpreadDeg,
      models: activeModels,
      upperSpd,
      upperDir,
      llwsVectorKt,
      tempC,
      qnh,
      precipMm,
    };
  }

  // ── 72s Diurnal METAR Regresyonu (Herhangi Bir Hedef Saat İçin, Out-of-Sample Destekli) ──
  function computeDiurnalMetarBaseline(metars, targetHour, excludeDateWindowMs, refNowMs) {
    const nowMs = refNowMs || Date.now();
    const pool = excludeDateWindowMs
      ? metars.filter((m) => Math.abs(m.date.getTime() - excludeDateWindowMs.centerMs) > excludeDateWindowMs.halfWidthMs)
      : metars;

    if (pool.length === 0) return null;

    const matching = pool.filter((m) => {
      const diff = Math.abs(m.utcHour - targetHour);
      return diff <= 1 || diff >= 23;
    });

    const source = matching.length >= 2 ? matching : pool;
    const ages = source.map((m) => Math.max(0, nowMs - m.date.getTime()));
    const maxAge = Math.max(...ages, 3600000);

    let totalW = 0, wSpd = 0, wGst = 0, gstW = 0;
    const dirs = [], dirW = [], speeds = [];

    for (const m of source) {
      const age = Math.max(0, nowMs - m.date.getTime());
      const recencyW = 1 + 2 * (1 - Math.min(1, age / maxAge));
      const hDiff = Math.min(Math.abs(m.utcHour - targetHour), 24 - Math.abs(m.utcHour - targetHour));
      const hourW = hDiff === 0 ? 2.2 : hDiff <= 1 ? 1.5 : 0.8;
      const fw = recencyW * hourW;

      wSpd += m.wind.speed * fw;
      totalW += fw;
      speeds.push(m.wind.speed);

      if (m.wind.gust) {
        wGst += m.wind.gust * fw;
        gstW += fw;
      }
      if (!m.wind.vrb && m.wind.dir !== null) {
        dirs.push(m.wind.dir);
        dirW.push(fw);
      }
    }

    const speed = Math.round(wSpd / totalW);
    const dir = dirs.length > 0 ? weightedCircularMean(dirs, dirW) : null;
    const gust = gstW > 0 && matching.filter((x) => x.wind.gust).length >= Math.max(1, Math.floor(matching.length * 0.25))
      ? Math.round(wGst / gstW)
      : null;
    const vrb = dirs.length < source.length * 0.35 && speed <= 6;
    const meanRaw = wSpd / totalW;
    const variance = speeds.reduce((s, v) => s + (v - meanRaw) ** 2, 0) / Math.max(1, speeds.length);
    const stdDev = Math.sqrt(variance);

    return {
      speed,
      dir,
      gust,
      vrb,
      stdDev,
      matchingCount: matching.length,
      minSpeed: Math.min(...speeds),
      maxSpeed: Math.max(...speeds),
      dirConcentration: circularConcentration(dirs),
    };
  }

  // ── Madde 2: Kendi Kendini Doğrulama (Walk-Forward Backtest & Otomatik Ağırlık Kalibrasyonu) ──
  function runBacktest(metars, parsedNwp) {
    // Saat başı tekilleştirilmiş gözlemler üzerinde (SPECI yığılmasını önlemek için saatlik örnekleme)
    const hourlyObs = [];
    let lastBucket = null;
    for (const m of metars) {
      const bucket = Math.floor(m.date.getTime() / 3600000);
      if (bucket !== lastBucket) {
        hourlyObs.push(m);
        lastBucket = bucket;
      }
    }

    const trackers = {
      metar: { label: '72s Diurnal METAR', errs: [], sqErrs: [], biases: [], dirErrs: [], hits: 0 },
      ecmwf: { label: 'ECMWF IFS 0.25°', errs: [], sqErrs: [], biases: [], dirErrs: [], hits: 0 },
      gfs:   { label: 'NOAA GFS', errs: [], sqErrs: [], biases: [], dirErrs: [], hits: 0 },
      icon:  { label: 'DWD ICON', errs: [], sqErrs: [], biases: [], dirErrs: [], hits: 0 },
      hybrid:{ label: 'Hibrit Ensemble (Kalibre)', errs: [], sqErrs: [], biases: [], dirErrs: [], hits: 0 },
    };

    const record = (tr, predSpd, predDir, obsWind) => {
      const diff = predSpd - obsWind.speed;
      const absErr = Math.abs(diff);
      tr.errs.push(absErr);
      tr.sqErrs.push(diff * diff);
      tr.biases.push(diff);
      if (absErr <= 3) tr.hits++;
      if (predDir !== null && obsWind.dir !== null && obsWind.speed >= 3) {
        tr.dirErrs.push(angleDiffAbs(predDir, obsWind.dir));
      }
    };

    for (const obs of hourlyObs) {
      const tMs = obs.date.getTime();
      // Diurnal METAR out-of-sample: ±6 saatlik komşuluğu çıkararak o saati diğer günlerden tahmin et
      const diur = computeDiurnalMetarBaseline(
        metars,
        obs.utcHour,
        { centerMs: tMs, halfWidthMs: 6 * 3600000 },
        tMs
      );
      if (diur) record(trackers.metar, diur.speed, diur.dir, obs.wind);

      let nwpSamples = [];
      if (parsedNwp) {
        for (const k of ['ecmwf', 'gfs', 'icon']) {
          const s = sampleSeriesAtTime(parsedNwp.times, parsedNwp.series[k], tMs);
          if (s) {
            record(trackers[k], s.speed, s.dir, obs.wind);
            nwpSamples.push({ key: k, ...s });
          }
        }
      }

      if (diur && nwpSamples.length > 0) {
        const nwpMeanSpd = nwpSamples.reduce((s, x) => s + x.rawSpeed, 0) / nwpSamples.length;
        const nwpMeanDir = weightedCircularMean(nwpSamples.map((x) => x.dir), nwpSamples.map(() => 1));
        const hybSpd = Math.round(nwpMeanSpd * 0.65 + diur.speed * 0.35);
        const hybDir = weightedCircularMean([nwpMeanDir, diur.dir], [0.65, 0.35]);
        record(trackers.hybrid, hybSpd, hybDir, obs.wind);
      } else if (diur) {
        record(trackers.hybrid, diur.speed, diur.dir, obs.wind);
      }
    }

    const summarize = (key, tr) => {
      const n = tr.errs.length;
      if (n < 3) return null;
      const mae = +(tr.errs.reduce((s, v) => s + v, 0) / n).toFixed(2);
      const rmse = +Math.sqrt(tr.sqErrs.reduce((s, v) => s + v, 0) / n).toFixed(2);
      const bias = +(tr.biases.reduce((s, v) => s + v, 0) / n).toFixed(2);
      const dirMae = tr.dirErrs.length >= 2
        ? Math.round(tr.dirErrs.reduce((s, v) => s + v, 0) / tr.dirErrs.length)
        : null;
      const hitRate = Math.round((tr.hits / n) * 100);
      return { key, label: tr.label, n, mae, rmse, bias, dirMae, hitRate };
    };

    const models = {};
    for (const [k, tr] of Object.entries(trackers)) {
      const s = summarize(k, tr);
      if (s) models[k] = s;
    }

    // Ters-MAE ile NWP iç ağırlıkları otomatik kalibre et
    const nwpWeights = { ecmwf: 0.40, gfs: 0.30, icon: 0.30 };
    const availNwp = ['ecmwf', 'gfs', 'icon'].filter((k) => models[k] && models[k].n >= 6);
    if (availNwp.length >= 2) {
      let invSum = 0;
      const inv = {};
      for (const k of availNwp) {
        inv[k] = 1 / Math.max(0.8, models[k].mae);
        invSum += inv[k];
      }
      for (const k of availNwp) nwpWeights[k] = +(inv[k] / invSum).toFixed(3);
    }

    // MOS-lite Bias Düzeltmesi: Hibrit model sistematik olarak fazla/eksik tahmin ediyorsa düzelt
    let mosBiasCorrectionKt = 0;
    if (models.hybrid && models.hybrid.n >= 8) {
      // Tahmin - Gözlem = +bias ise tahminden çıkarılır (%65 sönümleme ile aşırı düzeltmeyi önle)
      mosBiasCorrectionKt = Math.max(-3, Math.min(3, +(-models.hybrid.bias * 0.65).toFixed(1)));
    }

    const residualSigma = models.hybrid ? Math.max(1.8, models.hybrid.rmse) : (models.metar ? Math.max(2.0, models.metar.rmse) : 3.5);

    return {
      models,
      nwpWeights,
      mosBiasCorrectionKt,
      residualSigma,
      bestModel: Object.values(models)
        .filter((m) => m.key !== 'hybrid')
        .sort((a, b) => a.mae - b.mae)[0] || null,
    };
  }

  // ── Madde 7: Topografya & Vadi Kanalize Olma (DEM + 72s Ampirik Eksen Füzyonu) ──
  function analyzeTopography(terrainData, metars) {
    // 1) DEM üzerinden sürekli harmonik vadi ekseni (2. harmonik Fourier fit: 0..180°)
    let demAxisDeg = null;
    let channellingIdx = terrainData ? (terrainData.channellingIndex || 0) : 0;

    if (terrainData && Array.isArray(terrainData.sectors) && terrainData.sectors.length === 8) {
      let x2 = 0, y2 = 0;
      for (const sec of terrainData.sectors) {
        const twoTheta = (2 * sec.azimuth * Math.PI) / 180;
        x2 += sec.reliefM * Math.cos(twoTheta);
        y2 += sec.reliefM * Math.sin(twoTheta);
      }
      // Sırt ekseni = max relief yönü; vadi ekseni buna 90° diktir
      let ridgeDeg = ((Math.atan2(y2, x2) * 180) / Math.PI) / 2;
      let valleyDeg = (ridgeDeg + 90) % 180;
      if (valleyDeg < 0) valleyDeg += 180;
      demAxisDeg = Math.round(valleyDeg);
    }

    // 2) 72s METAR gözlemlerinden çift yönlü (eksenel) yoğunlaşma R2 (vadi kanalı imzası)
    const dirs = (metars || []).filter((m) => m.wind.dir !== null && m.wind.speed >= 4).map((m) => m.wind.dir);
    let empAxisDeg = null;
    let axialR2 = 0;
    if (dirs.length >= 10) {
      let s2 = 0, c2 = 0;
      for (const d of dirs) {
        const r = (2 * d * Math.PI) / 180;
        s2 += Math.sin(r);
        c2 += Math.cos(r);
      }
      axialR2 = Math.hypot(s2, c2) / dirs.length; // 0..1
      let ax = ((Math.atan2(s2, c2) * 180) / Math.PI) / 2;
      if (ax < 0) ax += 180;
      empAxisDeg = Math.round(ax);
    }

    let effectiveAxisDeg = demAxisDeg;
    if (demAxisDeg !== null && empAxisDeg !== null && channellingIdx >= 0.2 && axialR2 >= 0.45) {
      // DEM vadi ekseni ile ampirik akış eksenini birleştir (180° periyodik)
      const d1 = demAxisDeg * 2, d2 = empAxisDeg * 2;
      const fused2 = weightedCircularMean([d1, d2], [0.55, 0.45]);
      effectiveAxisDeg = Math.round((fused2 / 2) % 180);
    } else if (demAxisDeg === null && axialR2 >= 0.68) {
      effectiveAxisDeg = empAxisDeg;
      channellingIdx = Math.min(0.45, +((axialR2 - 0.5) * 0.9).toFixed(2));
    }

    return {
      hasTerrain: Boolean(terrainData),
      centerElevM: terrainData?.centerElevM ?? null,
      maxReliefM: terrainData?.maxReliefM ?? 0,
      channellingIndex: channellingIdx,
      axisDeg: effectiveAxisDeg,
      recipAxisDeg: effectiveAxisDeg !== null ? effectiveAxisDeg + 180 : null,
      axialR2: +axialR2.toFixed(2),
      sectors: terrainData?.sectors || [],
      valleyInfo: terrainData?.valleyAxis || null,
    };
  }

  function applyChannellingToWind(dir, speed, topo) {
    if (!topo || topo.channellingIndex < 0.15 || topo.axisDeg === null || dir === null || speed < 2) {
      return { dir, speed, adjusted: false, deltaDeg: 0 };
    }
    // İki vadi ucundan (axisDeg ve axisDeg+180) rüzgar yönüne yakın olanı seç
    const a1 = normDeg(topo.axisDeg);
    const a2 = normDeg(topo.axisDeg + 180);
    const d1 = angleDiffAbs(dir, a1);
    const d2 = angleDiffAbs(dir, a2);
    const targetPole = d1 <= d2 ? a1 : a2;
    const minOff = Math.min(d1, d2);

    // Tam dik sırt akışı (>78°) bloklanır, eğik akışlar vadi eksenine kanalize olur
    const alpha = topo.channellingIndex * 0.48; // Maks ~%40 açısal çekim (aşırı yapay kilitlemeyi önler)
    const newDir = weightedCircularMean([dir, targetPole], [1 - alpha, alpha]);
    let newSpeed = speed;
    if (minOff > 65) {
      // Dağ sırtı blokajı
      newSpeed = Math.max(1, Math.round(speed * (1 - topo.channellingIndex * 0.12)));
    } else if (minOff <= 25 && topo.channellingIndex >= 0.45) {
      // Vadi içi Venturi hızlanması
      newSpeed = Math.round(speed * (1 + topo.channellingIndex * 0.07));
    }

    return {
      dir: newDir,
      speed: newSpeed,
      adjusted: angleDiffAbs(dir, newDir) >= 3 || newSpeed !== speed,
      deltaDeg: Math.round(angleDiffAbs(dir, newDir)),
      poleDeg: targetPole,
    };
  }

  // ── Madde 8: Yoğunluk İrtifası (Density Altitude) & Performans Analizi ──
  function calculateDensityAltitude(elevFt, qnhHpa, tempC, dewC) {
    if (elevFt === null || elevFt === undefined) return null;
    const qnh = qnhHpa || 1013.25;
    const t = tempC !== null && tempC !== undefined ? tempC : 15 - 1.98 * (elevFt / 1000);

    // Basınç irtifası (ft)
    const pressureAltFt = Math.round(elevFt + (1013.25 - qnh) * 27.3);
    // ISA sıcaklığı
    const isaTempC = +(15 - 1.98 * (pressureAltFt / 1000)).toFixed(1);
    const isaDevC = +(t - isaTempC).toFixed(1);

    // Nem düzeltmeli sanal sıcaklık (Virtual Temperature)
    let tv = t;
    if (dewC !== null && dewC !== undefined && qnh > 500) {
      const e = 6.1078 * Math.pow(10, (7.5 * dewC) / (237.3 + dewC)); // hPa buhar basıncı
      const tK = t + 273.15;
      const tvK = tK / (1 - 0.378 * (e / qnh));
      tv = tvK - 273.15;
    }

    const densityAltFt = Math.round(pressureAltFt + 118.8 * (tv - isaTempC));
    const deltaAboveField = densityAltFt - elevFt;
    // Her 1000 ft DA artışı kalkış koşusunu yaklaşık %7-10 uzatır
    const takeoffRollIncreasePct = Math.max(0, Math.round((Math.max(0, densityAltFt) / 1000) * 7.5));

    let status = 'Normal Performans';
    let color = 'var(--green)';
    if (deltaAboveField >= 2500 || densityAltFt >= 6000) {
      status = 'Yüksek Yoğunluk İrtifası — Kalkış/Tırmanış Performansı Düşük';
      color = 'var(--red)';
    } else if (deltaAboveField >= 1200 || densityAltFt >= 3500) {
      status = 'Orta Yoğunluk İrtifası Etkisi';
      color = 'var(--yellow)';
    }

    return {
      fieldElevFt: Math.round(elevFt),
      pressureAltFt,
      isaTempC,
      isaDevC,
      densityAltFt,
      deltaAboveField,
      takeoffRollIncreasePct,
      status,
      color,
    };
  }

  // ── Madde 6: Rüzgar Kesmesi (Wind Shear) & Ani Değişim Analizi ──
  function analyzeWindShearAndShifts(metars, tafEval, nwpEval, datisAnalysis) {
    const alerts = [];
    let riskLevel = 'DÜŞÜK'; // DÜŞÜK | ORTA | YÜKSEK
    const bump = (lvl) => {
      const order = { 'DÜŞÜK': 0, 'ORTA': 1, 'YÜKSEK': 2 };
      if (order[lvl] > order[riskLevel]) riskLevel = lvl;
    };

    const last = metars[metars.length - 1];
    if (!last) return { riskLevel, alerts };

    // 1. Açık METAR / TAF / D-ATIS Wind Shear raporları
    if (last.ws && last.ws.length > 0) {
      bump('YÜKSEK');
      alerts.push({ severity: 'high', title: 'METAR Wind Shear Raporu', detail: last.ws.join(', ') });
    }
    if (datisAnalysis && datisAnalysis.warnings.some((w) => /WINDSHEAR|WS/i.test(w))) {
      bump('YÜKSEK');
      alerts.push({ severity: 'high', title: 'D-ATIS Wind Shear Uyarısı', detail: 'Aktif D-ATIS yayınında wind shear uyarısı mevcut.' });
    }

    // 2. Yön salınımı (dddVddd)
    if (last.wind.varSpread >= 60) {
      bump(last.wind.speed >= 10 ? 'ORTA' : 'DÜŞÜK');
      alerts.push({
        severity: last.wind.speed >= 10 ? 'medium' : 'low',
        title: `Geniş Yön Salınımı (${last.wind.varMin}°V${last.wind.varMax}°)`,
        detail: `Son METAR'da ${last.wind.varSpread}° yön oynaklığı (${last.wind.speed} kt). Yaklaşmada yan rüzgar dalgalanması beklenir.`,
      });
    }

    // 3. Hamle faktörü (Gust spread)
    if (last.wind.gust && last.wind.gust - last.wind.speed >= 10) {
      const spread = last.wind.gust - last.wind.speed;
      bump(spread >= 15 ? 'YÜKSEK' : 'ORTA');
      alerts.push({
        severity: spread >= 15 ? 'high' : 'medium',
        title: `Yüksek Hamle Faktörü (+${spread} kt)`,
        detail: `Sürekli rüzgar ${last.wind.speed} kt, hamle ${last.wind.gust} kt. Yaklaşma hızı (Vapp) gust düzeltmesi gerektirir.`,
      });
    }

    // 4. Son 90 dakikada ani rüzgar sıçraması (Cephe geçişi / Outflow)
    for (let i = metars.length - 2; i >= 0; i--) {
      const prev = metars[i];
      const dtMin = (last.date.getTime() - prev.date.getTime()) / 60000;
      if (dtMin > 95) break;
      if (dtMin >= 10) {
        const dSpd = Math.abs(last.wind.speed - prev.wind.speed);
        const dDir = (last.wind.dir !== null && prev.wind.dir !== null && Math.max(last.wind.speed, prev.wind.speed) >= 7)
          ? angleDiffAbs(last.wind.dir, prev.wind.dir)
          : 0;
        if (dSpd >= 8 || dDir >= 50) {
          bump(dSpd >= 13 || dDir >= 80 ? 'YÜKSEK' : 'ORTA');
          alerts.push({
            severity: dSpd >= 13 || dDir >= 80 ? 'high' : 'medium',
            title: `Son ${Math.round(dtMin)} dk'da Ani Rüzgar Değişimi`,
            detail: `${prev.wind.raw} → ${last.wind.raw} (ΔHız: ${dSpd} kt${dDir ? `, ΔYön: ${Math.round(dDir)}°` : ''}).`,
          });
          break;
        }
      }
    }

    // 5. NWP 10m – 80/100m Düşey Rüzgar Kesmesi (LLWS)
    if (nwpEval && nwpEval.llwsVectorKt !== null && nwpEval.llwsVectorKt >= 10) {
      bump(nwpEval.llwsVectorKt >= 16 ? 'YÜKSEK' : 'ORTA');
      alerts.push({
        severity: nwpEval.llwsVectorKt >= 16 ? 'high' : 'medium',
        title: `Alçak İrtifa Düşey Kesme (10m→100m ΔV = ${nwpEval.llwsVectorKt} kt)`,
        detail: `Yüzey tahmini ${nwpEval.dir || '—'}°/${nwpEval.speed} kt iken ~300 ft AGL rüzgarı ${nwpEval.upperDir || '—'}°/${nwpEval.upperSpd} kt.`,
      });
    }

    // 6. Konvektif CB / TS
    if ((last.clouds && last.clouds.hasCB) || (last.wx && last.wx.convective) || (tafEval && tafEval.activeTempos.some((t) => t.fields.wx?.convective || t.fields.clouds?.hasCB))) {
      bump('YÜKSEK');
      alerts.push({
        severity: 'high',
        title: 'Konvektif Hücre / CB & Microburst Riski',
        detail: 'METAR veya aktif TAF TEMPO bloğunda CB/TS tespit edildi; ani yön/hız kesmelerine dikkat.',
      });
    }

    return { riskLevel, alerts };
  }

  // ── D-ATIS Operasyonel Çözücü ──
  function analyzeDatisReports(datisPayload) {
    if (!datisPayload || !datisPayload.available || !Array.isArray(datisPayload.reports) || datisPayload.reports.length === 0) {
      return { available: false, arrRunways: [], depRunways: [], warnings: [], reports: [] };
    }

    const arrSet = new Set();
    const depSet = new Set();
    const warnSet = new Set();

    const enriched = datisPayload.reports.map((rep) => {
      const txt = rep.raw.toUpperCase();
      const phonetic = rep.code ? NATO_PHONETIC[rep.code] || rep.code : null;
      const locArr = new Set();
      const locDep = new Set();

      // Arrival pist kalıpları
      const arrPatterns = [
        /\b(?:LANDING|LDG|ARR|ARRIVAL)\s+(?:RWYS?|RUNWAYS?|RYS?)\s+([0-9]{1,2}[LRC]?(?:\s*(?:,|AND|\/|&)\s*(?:RWYS?|RYS?)?\s*[0-9]{1,2}[LRC]?)*)/g,
        /\b(?:EXP|EXPECT|APCH|APPROACH)\s+(?:ILS|RNAV|RNP|VOR|VISUAL)[A-Z\s]*?(?:APCH\s+)?(?:RWYS?|RUNWAYS?|RYS?)?\s+([0-9]{2}[LRC]?)\b/g,
        /\bAPPROACH\s+IN\s+USE\s+[A-Z\s]*?(?:RWYS?|RYS?)\s+([0-9]{1,2}[LRC]?)\b/g,
        /\bVISUAL\s+APCH\s+(?:RWYS?|RYS?)\s+([0-9]{1,2}[LRC]?)\b/g,
        /\bSIMUL[A-Z\s]+APCH[A-Z\s]+ON\s+(?:RWYS?|RYS?)\s+([0-9]{1,2}[LRC]?(?:\s+AND\s+[0-9]{1,2}[LRC]?)*)/g,
      ];

      for (const re of arrPatterns) {
        let m;
        while ((m = re.exec(txt)) !== null) {
          const rwys = m[1].match(/\b\d{1,2}[LRC]?\b/g) || [];
          for (const r of rwys) {
            const pad = r.replace(/^(\d)(?=[LRC]|$)/, '0$1');
            if (parseInt(pad, 10) >= 1 && parseInt(pad, 10) <= 36) {
              locArr.add(pad);
              if (rep.type !== 'departure') arrSet.add(pad);
            }
          }
        }
      }

      // Departure pist kalıpları
      const depPatterns = [
        /\b(?:DEP|DEPG|DEPARTURE|DEPARTING)\s+(?:RWYS?|RUNWAYS?|RYS?)\s+([0-9]{1,2}[LRC]?(?:\s*(?:,|AND|\/|&)\s*(?:RWYS?|RYS?)?\s*[0-9]{1,2}[LRC]?)*)/g,
        /\bDEPARTURES?\s+IN\s+PROG\s+(?:RWYS?|RYS?)\s+([0-9]{1,2}[LRC]?(?:\s*(?:,|AND)\s*[0-9]{1,2}[LRC]?)*)/g,
      ];
      for (const re of depPatterns) {
        let m;
        while ((m = re.exec(txt)) !== null) {
          const rwys = m[1].match(/\b\d{1,2}[LRC]?\b/g) || [];
          for (const r of rwys) {
            const pad = r.replace(/^(\d)(?=[LRC]|$)/, '0$1');
            if (parseInt(pad, 10) >= 1 && parseInt(pad, 10) <= 36) {
              locDep.add(pad);
              if (rep.type !== 'arrival') depSet.add(pad);
            }
          }
        }
      }

      // Transition Level
      const trlM = txt.match(/\b(?:TRL|TRANSITION[\s-]+LEVEL)[:\s]*(?:FL\s*)?(\d{2,3})\b/);
      const trl = trlM ? `FL${trlM[1]}` : null;

      // Pist yüzey koşul kodu (RCC: 6/6/6 DRY, 5/5/5 WET vb.)
      const rccM = txt.match(/\b([0-6]\/[0-6]\/[0-6])\b[\s\S]{0,30}?\b(DRY|WET|COMPACTED\s+SNOW|SLUSH|STANDING\s+WATER|ICE|FROST)?/);
      const surfaceCond = rccM ? `${rccM[1]}${rccM[2] ? ' ' + rccM[2] : ''}` : (/\bWET\/WET\/WET\b/.test(txt) ? 'WET' : null);

      const cautions = [];
      if (/\bBIRD\s+ACT/.test(txt)) { cautions.push('Kuş Aktivitesi (BIRD ACT)'); warnSet.add('BIRD ACT'); }
      if (/\bWINDSHEAR|\bWS\b/.test(txt)) { cautions.push('Wind Shear Uyarısı'); warnSet.add('WINDSHEAR'); }
      if (/\bLVP\b|\bLOW\s+VISIBILITY/.test(txt)) { cautions.push('LVP Aktif'); warnSet.add('LVP'); }
      if (/\bICING\b/.test(txt)) { cautions.push('Buzlanma (ICING)'); warnSet.add('ICING'); }
      if (/\bPAPI\s+OTS|\bILS\s+OTS|\bSFL\s+OTS/.test(txt)) { cautions.push('Seyrüsefer/Işık Arızası (OTS)'); }

      return {
        ...rep,
        phonetic,
        arrRunways: [...locArr],
        depRunways: [...locDep],
        trl,
        surfaceCond,
        cautions,
      };
    });

    const isWetFromAtis = enriched.some((r) => r.surfaceCond && /WET|5\/5\/5|SLUSH|WATER|SNOW|ICE/.test(r.surfaceCond));

    return {
      available: true,
      source: datisPayload.source,
      reports: enriched,
      arrRunways: [...arrSet],
      depRunways: [...depSet],
      warnings: [...warnSet],
      isWetFromAtis,
    };
  }

  // ── 3'lü Hibrit Tahmin + %80 Belirsizlik Bandı (Herhangi Bir Hedef Tarih/Saat İçin) ──
  function computeHybridForecastForDate({
    targetDate,
    metars,
    parsedTaf,
    parsedNwp,
    backtest,
    topo,
    qnhTrend,
    lastMetar,
  }) {
    const targetHour = targetDate.getUTCHours();
    const diur = computeDiurnalMetarBaseline(metars, targetHour, null, Date.now());
    const tafEval = evaluateTafAtDate(parsedTaf, targetDate);
    const nwpEval = evaluateNwpAtDate(parsedNwp, targetDate, backtest?.nwpWeights);

    // Kaynak ağırlıkları: ileriye dönük ufka göre dinamik adaptasyon
    const leadHours = Math.max(0, (targetDate.getTime() - Date.now()) / 3600000);
    let wMetar = 0.25;
    let wTaf = tafEval && tafEval.inValidity ? 0.40 : 0;
    let wNwp = nwpEval ? 0.35 : 0;

    // Kısa vadede (<3 saat) son METAR persistence etkisi de katkı verir
    const usePersistence = leadHours <= 3 && lastMetar;
    let wPers = usePersistence ? Math.max(0.08, 0.25 * (1 - leadHours / 3.5)) : 0;

    const sumW = wMetar + wTaf + wNwp + wPers;
    wMetar /= sumW;
    wTaf /= sumW;
    wNwp /= sumW;
    wPers /= sumW;

    let rawBlendSpd =
      (diur ? diur.speed * wMetar : 0) +
      (wTaf > 0 && tafEval ? tafEval.speed * wTaf : 0) +
      (wNwp > 0 && nwpEval ? nwpEval.speed * wNwp : 0) +
      (wPers > 0 && lastMetar ? lastMetar.wind.speed * wPers : 0);

    const dirList = [];
    const dirWeights = [];
    if (diur && diur.dir !== null) { dirList.push(diur.dir); dirWeights.push(wMetar); }
    if (wTaf > 0 && tafEval && tafEval.dir !== null) { dirList.push(tafEval.dir); dirWeights.push(wTaf); }
    if (wNwp > 0 && nwpEval && nwpEval.dir !== null) { dirList.push(nwpEval.dir); dirWeights.push(wNwp); }
    if (wPers > 0 && lastMetar && lastMetar.wind.dir !== null) { dirList.push(lastMetar.wind.dir); dirWeights.push(wPers); }

    let blendedDir = weightedCircularMean(dirList, dirWeights);
    let blendedVrb = (tafEval?.vrb && rawBlendSpd <= 5) || (dirList.length === 0 && rawBlendSpd <= 4);

    // Dinamik fiziksel düzeltmeler (yakın vadede QNH eğilimi, gündüz/gece termal karışım, MOS bias)
    const qnhDecay = Math.max(0, 1 - leadHours / 9);
    const qnhMod = Math.round((qnhTrend?.qnhSpeedMod || 0) * qnhDecay * 10) / 10;

    // Termal karışım (gündüz konvektif / gece inversiyon) — NWP yoksa tam, NWP varsa kısmi
    const effSpread = lastMetar?.tempData ? lastMetar.tempData.spread : 6;
    const isDay = targetHour >= 7 && targetHour <= 16;
    let thermalMod = 0;
    if (isDay && effSpread >= 10) thermalMod = nwpEval ? 0.5 : 1.2;
    else if (!isDay && effSpread <= 3) thermalMod = nwpEval ? -0.4 : -1.0;

    const mosMod = backtest ? backtest.mosBiasCorrectionKt * (wNwp + wMetar) : 0;

    let preTopoSpeed = Math.max(0, Math.round(rawBlendSpd + qnhMod + thermalMod + mosMod));

    // Topografik kanalize olma (Channelling)
    const channelled = applyChannellingToWind(blendedDir, preTopoSpeed, topo);
    const predSpeed = channelled.speed;
    const predDir = blendedVrb ? null : channelled.dir;

    // Gust hesabı
    const gustCandidates = [
      diur?.gust || 0,
      tafEval?.gust || 0,
      nwpEval?.gust || 0,
    ].filter((g) => g > predSpeed + 3);
    let predGust = gustCandidates.length ? Math.round(Math.max(...gustCandidates)) : null;
    if (!predGust && qnhTrend?.dQnh !== null && qnhTrend?.dQnh <= -2.5 && predSpeed >= 12 && leadHours <= 6) {
      predGust = predSpeed + 7;
    }

    // %80 Belirsizlik Bandı (P10 – P90: z = ±1.2816)
    const memberSpeeds = [
      diur?.speed,
      tafEval?.speed,
      ...(nwpEval ? nwpEval.models.map((m) => m.speed) : []),
    ].filter((v) => v !== null && v !== undefined && Number.isFinite(v));

    const ensembleSpread = memberSpeeds.length > 1
      ? Math.sqrt(memberSpeeds.reduce((s, v) => s + (v - predSpeed) ** 2, 0) / memberSpeeds.length)
      : 2.5;
    const baseSigma = backtest ? backtest.residualSigma : (diur ? Math.max(2.2, diur.stdDev) : 3.5);
    const sigmaKt = Math.max(1.8, +(0.55 * baseSigma + 0.45 * ensembleSpread + leadHours * 0.06).toFixed(2));

    const p10Speed = Math.max(0, Math.round(predSpeed - 1.2816 * sigmaKt));
    let p90Speed = Math.max(predSpeed + 2, Math.round(predSpeed + 1.2816 * sigmaKt));
    if (tafEval?.worstTempoGust && tafEval.worstTempoGust > p90Speed) {
      // TEMPO konvektif kuyruk etkisini kısmen yansıt
      p90Speed = Math.round(p90Speed * 0.7 + tafEval.worstTempoGust * 0.3);
    }

    // Yön belirsizlik sektörü
    const memberDirs = [
      diur?.dir,
      tafEval?.dir,
      ...(nwpEval ? nwpEval.models.map((m) => m.dir) : []),
    ].filter((d) => d !== null && d !== undefined);
    let dirSigmaDeg = 22;
    if (memberDirs.length > 1 && predDir !== null) {
      const diffs = memberDirs.map((d) => angleDiffAbs(d, predDir));
      dirSigmaDeg = Math.max(12, Math.min(75, Math.round(Math.sqrt(diffs.reduce((s, x) => s + x * x, 0) / diffs.length) + 10)));
    }
    if (predSpeed <= 4) dirSigmaDeg = Math.min(90, dirSigmaDeg + 20);
    const dirSectorMin = predDir !== null ? normDeg(predDir - Math.round(1.28 * dirSigmaDeg)) : null;
    const dirSectorMax = predDir !== null ? normDeg(predDir + Math.round(1.28 * dirSigmaDeg)) : null;

    // Güven skoru
    let confidence = 55;
    if (nwpEval) confidence += 14;
    if (tafEval && tafEval.inValidity) confidence += 12;
    if (diur && diur.matchingCount >= 4) confidence += 8;
    if (sigmaKt <= 2.8) confidence += 7;
    else if (sigmaKt >= 5.5) confidence -= 12;
    if (dirSigmaDeg >= 45) confidence -= 8;
    if (tafEval && tafEval.activeTempos.length > 0) confidence -= 5;
    confidence = Math.min(96, Math.max(20, Math.round(confidence)));

    // Gust olasılıkları
    const gustMean = predGust || Math.round(predSpeed * 1.28 + 2);
    const probGust20 = probExceed(20, gustMean, sigmaKt * 1.15);
    const probGust25 = probExceed(25, gustMean, sigmaKt * 1.15);

    return {
      targetDate,
      targetHour,
      speed: predSpeed,
      dir: predDir,
      gust: predGust,
      vrb: blendedVrb,
      p10Speed,
      p90Speed,
      sigmaKt,
      dirSigmaDeg,
      dirSectorMin,
      dirSectorMax,
      probGust20,
      probGust25,
      confidence,
      diur,
      tafEval,
      nwpEval,
      channelled,
      weights: {
        metar: Math.round(wMetar * 100),
        taf: Math.round(wTaf * 100),
        nwp: Math.round(wNwp * 100),
        persistence: Math.round(wPers * 100),
      },
      mosMod: +mosMod.toFixed(1),
      qnhMod: +qnhMod.toFixed(1),
      thermalMod: +thermalMod.toFixed(1),
    };
  }

  // ── Pist Bileşenleri, Uçak Limitleri & Pist Uygunluk Değerlendiricisi (Madde 9, 10, 11) ──
  function calculateRunwayComponents(rwyHeading, windDir, windSpeed, isVrb, windGust) {
    const spd = windSpeed || 0;
    const gst = windGust && windGust > spd ? windGust : spd;
    if (isVrb || windDir === null || spd === 0 || rwyHeading === null) {
      return {
        headwind: 0,
        tailwind: 0,
        crosswind: spd,
        gustCrosswind: gst,
        gustTailwind: isVrb ? Math.round(gst * 0.5) : 0,
        crosswindSide: isVrb ? 'Değişken' : 'Sakin',
        angleOffDeg: 0,
        score: 0,
      };
    }

    const diffDeg = signedAngleDiff(windDir, rwyHeading);
    const rad = (diffDeg * Math.PI) / 180;
    const hw = Math.round(spd * Math.cos(rad) * 10) / 10;
    const xw = Math.round(Math.abs(spd * Math.sin(rad)) * 10) / 10;
    const gHw = Math.round(gst * Math.cos(rad) * 10) / 10;
    const gXw = Math.round(Math.abs(gst * Math.sin(rad)) * 10) / 10;
    const sinVal = Math.sin(rad);
    const crosswindSide = Math.abs(sinVal) < 0.05 ? 'Düz' : sinVal > 0 ? 'Sağdan' : 'Soldan';
    const score = hw >= 0 ? hw * 2.0 - xw * 0.45 : hw * 4.5 - xw;

    return {
      headwind: hw,
      tailwind: hw < 0 ? Math.abs(hw) : 0,
      crosswind: xw,
      gustCrosswind: gXw,
      gustTailwind: gHw < 0 ? Math.abs(gHw) : 0,
      crosswindSide,
      angleOffDeg: Math.round(Math.abs(diffDeg)),
      score,
    };
  }

  function isPavedSurface(surface) {
    if (!surface) return true;
    const s = surface.toUpperCase();
    if (/^(GRS|GRASS|TURF|GRVL|GRAVEL|DIRT|SAND|WATER|EARTH|CLAY|SNOW|ICE)/.test(s)) return false;
    return true;
  }

  function evaluateRunwaysForWind(runways, wind, limits, condition, densityAlt, datisInfo, sigmaKt) {
    if (!Array.isArray(runways) || runways.length === 0) return { ends: [], recommended: null };
    const isWet = condition === 'wet' || condition === 'contaminated';
    const isContam = condition === 'contaminated';
    const xwLimit = isContam
      ? Math.round((limits.maxXwWet || 20) * 0.65)
      : (isWet ? limits.maxXwWet : limits.maxXwDry);
    const twLimit = isContam ? Math.min(5, limits.maxTw) : limits.maxTw;

    // Yoğunluk irtifası + ıslak pist mesafe çarpanı
    const daFactor = 1 + ((densityAlt?.takeoffRollIncreasePct || 0) / 100);
    const wetFactor = isContam ? 1.35 : (isWet ? 1.15 : 1.0);
    const reqLengthM = Math.round((limits.minLengthM || 1500) * daFactor * wetFactor);

    const ends = [];
    for (const rwy of runways) {
      const paved = isPavedSurface(rwy.surface);
      const lengthOk = !rwy.length_m || rwy.length_m >= reqLengthM;
      for (const end of rwy.ends) {
        const comp = calculateRunwayComponents(
          end.heading,
          wind?.dir ?? null,
          wind?.speed ?? 0,
          wind?.vrb ?? false,
          wind?.gust ?? null
        );

        const effXw = Math.max(comp.crosswind, comp.gustCrosswind * 0.85);
        const xwExceeded = comp.crosswind > xwLimit || comp.gustCrosswind > xwLimit + 3;
        const twExceeded = comp.tailwind > twLimit;
        const unpavedReject = !paved && (limits.minLengthM || 1500) > 1000;

        const suitable = !rwy.closed && !xwExceeded && !twExceeded && lengthOk && !unpavedReject;

        // Bu pist için XW ve TW limit aşım olasılığı (%)
        const sinFactor = end.heading !== null && wind?.dir !== null
          ? Math.max(0.25, Math.abs(Math.sin(((wind.dir - end.heading) * Math.PI) / 180)))
          : 0.6;
        const xwSigma = Math.max(1.2, (sigmaKt || 3) * sinFactor);
        const probXwExceed = probExceed(xwLimit, effXw, xwSigma);
        const probTwExceed = comp.tailwind > 0
          ? probExceed(twLimit, comp.tailwind, Math.max(1.2, (sigmaKt || 3) * 0.7))
          : 1;

        const padIdent = end.ident.replace(/^(\d)(?=[LRC]|$)/, '0$1');
        const atisArr = datisInfo?.arrRunways?.includes(padIdent) || datisInfo?.arrRunways?.includes(end.ident);
        const atisDep = datisInfo?.depRunways?.includes(padIdent) || datisInfo?.depRunways?.includes(end.ident);

        // Operasyonel seçim puanı (uygun olanlar her zaman uygun olmayanların önünde)
        let rankScore = comp.score;
        if (!suitable) rankScore -= 500;
        if (rwy.closed) rankScore -= 2000;
        if (atisArr) rankScore += 4; // Benzer paralel pistler arasında D-ATIS aktif pistini öne çıkar

        const reasons = [];
        if (rwy.closed) reasons.push('Kapalı Pist');
        if (xwExceeded) reasons.push(`XW Limiti Aşıldı (${comp.gustCrosswind > comp.crosswind ? `${comp.crosswind}/G${comp.gustCrosswind}` : comp.crosswind} > ${xwLimit} kt)`);
        if (twExceeded) reasons.push(`TW Limiti Aşıldı (${comp.tailwind} > ${twLimit} kt)`);
        if (!lengthOk) reasons.push(`Kısa Pist (${rwy.length_m} m < ${reqLengthM} m gerekli)`);
        if (unpavedReject) reasons.push(`Kaplamasız Yüzey (${rwy.surface})`);

        ends.push({
          rwy,
          end,
          comp,
          xwLimit,
          twLimit,
          reqLengthM,
          paved,
          lengthOk,
          xwExceeded,
          twExceeded,
          suitable,
          probXwExceed,
          probTwExceed,
          atisArr,
          atisDep,
          reasons,
          rankScore,
        });
      }
    }

    ends.sort((a, b) => b.rankScore - a.rankScore);
    const recommended = ends.find((e) => e.suitable) || ends.find((e) => !e.rwy.closed) || null;
    return { ends, recommended, xwLimit, twLimit, reqLengthM };
  }

  // ── Madde 9: 24 Saatlik Pist Seçimi & Rüzgar Zaman Çizelgesi ──
  function build24hRunwayTimeline({
    startDate,
    runways,
    metars,
    parsedTaf,
    parsedNwp,
    backtest,
    topo,
    qnhTrend,
    lastMetar,
    limits,
    condition,
    densityAlt,
    datisInfo,
  }) {
    const baseHour = new Date(startDate || Date.now());
    baseHour.setUTCMinutes(0, 0, 0);

    const hours = [];
    let prevRwyIdent = null;
    const changes = [];

    for (let h = 0; h < 24; h++) {
      const dt = new Date(baseHour.getTime() + h * 3600000);
      const fc = computeHybridForecastForDate({
        targetDate: dt,
        metars,
        parsedTaf,
        parsedNwp,
        backtest,
        topo,
        qnhTrend,
        lastMetar,
      });

      const rwyEval = evaluateRunwaysForWind(
        runways,
        { dir: fc.dir, speed: fc.speed, gust: fc.gust, vrb: fc.vrb },
        limits,
        condition,
        densityAlt,
        null, // Gelecek saatlerde pist seçimi rüzgar fiziğine göre yapılır
        fc.sigmaKt
      );

      const best = rwyEval.recommended;
      const bestIdent = best ? best.end.ident : '—';
      let changed = false;

      if (prevRwyIdent !== null && bestIdent !== prevRwyIdent && best) {
        // Sadece yeni pist eskisinden anlamlı derecede (>2.5 puan) daha iyiyse pist değişimi say (paralel pist titremesini önle)
        const prevStill = rwyEval.ends.find((e) => e.end.ident === prevRwyIdent);
        if (!prevStill || !prevStill.suitable || best.comp.score - prevStill.comp.score >= 2.2) {
          changed = true;
          changes.push({
            timeIso: dt.toISOString(),
            hourLabel: `${String(dt.getUTCHours()).padStart(2, '0')}:00Z`,
            from: prevRwyIdent,
            to: bestIdent,
            wind: `${fc.vrb ? 'VRB' : String(fc.dir).padStart(3, '0') + '°'}/${fc.speed}${fc.gust ? 'G' + fc.gust : ''}kt`,
          });
          prevRwyIdent = bestIdent;
        }
      } else if (prevRwyIdent === null) {
        prevRwyIdent = bestIdent;
      }

      const chosenEnd = rwyEval.ends.find((e) => e.end.ident === prevRwyIdent) || best;

      hours.push({
        offsetH: h,
        date: dt,
        hourUtc: dt.getUTCHours(),
        label: `${String(dt.getUTCHours()).padStart(2, '0')}:00Z`,
        forecast: fc,
        bestRunway: chosenEnd ? chosenEnd.end.ident : '—',
        suitable: chosenEnd ? chosenEnd.suitable : true,
        headwind: chosenEnd ? chosenEnd.comp.headwind : 0,
        tailwind: chosenEnd ? chosenEnd.comp.tailwind : 0,
        crosswind: chosenEnd ? chosenEnd.comp.crosswind : 0,
        probXwExceed: chosenEnd ? chosenEnd.probXwExceed : 0,
        changed,
      });
    }

    return { hours, changes };
  }

  // ── QNH 3 Saatlik Barometrik Trend (Madde 3) ──
  function analyzeQnhTrend(metars) {
    const lastMetar = metars[metars.length - 1];
    let dQnh = null;
    if (lastMetar && lastMetar.qnh !== null) {
      const targetTime3h = lastMetar.date.getTime() - 3 * 3600000;
      let bestDiff = Infinity;
      let metar3h = null;
      for (let i = 0; i < metars.length - 1; i++) {
        const m = metars[i];
        if (m.qnh !== null) {
          const ageH = (lastMetar.date.getTime() - m.date.getTime()) / 3600000;
          const dt = Math.abs(m.date.getTime() - targetTime3h);
          if (ageH >= 1.8 && ageH <= 4.5 && dt < bestDiff) {
            bestDiff = dt;
            metar3h = m;
          }
        }
      }
      if (metar3h) dQnh = lastMetar.qnh - metar3h.qnh;
    }

    let qnhSpeedMod = 0;
    let status = 'Veri Yok';
    let text = dQnh !== null ? `${dQnh > 0 ? '+' : ''}${dQnh} hPa / 3h` : 'Veri Yok';
    let sub = 'Standart barometrik alan';
    let color = 'var(--text)';

    if (dQnh !== null) {
      if (dQnh <= -2.5) {
        qnhSpeedMod = 2;
        status = 'Hızlı Düşüş (Trof/Cephe)';
        sub = 'Trof/cephe yaklaşımı: Rüzgar & hamle artışı';
        color = 'var(--red)';
      } else if (dQnh <= -1.5) {
        qnhSpeedMod = 1;
        status = 'Düşüş Eğiliminde';
        sub = 'Basınç gradyanı artıyor (+1 kt)';
        color = 'var(--yellow)';
      } else if (dQnh >= 2.0) {
        qnhSpeedMod = -1;
        status = 'Yükseliş (Antisiklon)';
        sub = 'Yüksek basınç yerleşimi: Durulma eğilimi';
        color = 'var(--green)';
      } else {
        status = 'Stabil';
        sub = 'Normal gradyan dengesi';
        color = 'var(--accent)';
      }
    }

    return { dQnh, qnhSpeedMod, status, text, sub, color };
  }

  // ── Madde 12: Çoklu Meydan Operasyonel Uygunluk Skoru (0–100) ──
  function computeAirportOperationalScore({ forecast, flightCat, rwyEval, shear }) {
    let score = 100;
    if (flightCat) {
      if (flightCat.category === 'MVFR') score -= 10;
      else if (flightCat.category === 'IFR') score -= 24;
      else if (flightCat.category === 'LIFR') score -= 42;
      if (!flightCat.minimumOk) score -= 20;
    }
    if (rwyEval && rwyEval.recommended) {
      const rec = rwyEval.recommended;
      if (!rec.suitable) score -= 35;
      score -= Math.min(20, Math.round(rec.comp.crosswind * 0.6));
      if (rec.comp.tailwind > 0) score -= Math.round(rec.comp.tailwind * 1.5);
    }
    if (forecast?.gust && forecast.gust >= 25) score -= 10;
    if (shear) {
      if (shear.riskLevel === 'YÜKSEK') score -= 18;
      else if (shear.riskLevel === 'ORTA') score -= 8;
    }
    return Math.max(0, Math.min(100, score));
  }

  // ── Tek Meydan Tam Analiz Orkestratörü ──
  function analyzeAirportBundle({
    icao,
    metarLines,
    tafLines,
    runways,
    meta,
    nwpRaw,
    terrainRaw,
    datisRaw,
    targetHour,
    targetMin,
    limits,
    conditionOverride,
  }) {
    const now = new Date();
    const metars = [];
    for (const line of metarLines) {
      const p = parseFullMetar(line, now);
      if (p) metars.push(p);
    }
    metars.sort((a, b) => a.date - b.date);

    if (metars.length < 3) {
      throw new Error(
        `${icao}: Yeterli METAR verisi bulunamadı (${metarLines.length} ham rapor, rüzgarı ayrıştırılabilen ${metars.length}; en az 3 gerekli).`
      );
    }

    const lastMetar = metars[metars.length - 1];
    const tafJoined = (tafLines || []).join('\n');
    const parsedTaf = parseFullTaf(tafJoined, lastMetar.date);
    const parsedNwp = parseNwpResponse(nwpRaw);
    const datis = analyzeDatisReports(datisRaw);
    const topo = analyzeTopography(terrainRaw, metars);
    const qnhTrend = analyzeQnhTrend(metars);
    const backtest = runBacktest(metars, parsedNwp);

    // Hedef UTC zaman damgasını belirle: önümüzdeki 24 saat içindeki en yakın targetHour:targetMin
    let targetDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), targetHour, targetMin || 0, 0));
    if (targetDate.getTime() < now.getTime() - 45 * 60000) {
      targetDate = new Date(targetDate.getTime() + 86400000);
    }

    const forecast = computeHybridForecastForDate({
      targetDate,
      metars,
      parsedTaf,
      parsedNwp,
      backtest,
      topo,
      qnhTrend,
      lastMetar,
    });

    // Pist yüzey koşulu: kullanıcı seçimi veya METAR/D-ATIS otomatik çıkarımı
    let effectiveCondition = conditionOverride || 'auto';
    if (effectiveCondition === 'auto') {
      if (lastMetar.wx.contaminated || forecast.tafEval?.wx?.contaminated) effectiveCondition = 'contaminated';
      else if (lastMetar.wx.wetRunway || datis.isWetFromAtis || (forecast.nwpEval?.precipMm || 0) >= 0.4) effectiveCondition = 'wet';
      else effectiveCondition = 'dry';
    }

    const elevFt = meta?.elev_ft ?? (topo.centerElevM !== null ? Math.round(topo.centerElevM / 0.3048) : null);
    const densityAlt = calculateDensityAltitude(
      elevFt,
      lastMetar.qnh || forecast.nwpEval?.qnh || 1013,
      lastMetar.tempData?.temp ?? forecast.nwpEval?.tempC ?? null,
      lastMetar.tempData?.dew ?? null
    );

    const rwyForecastEval = evaluateRunwaysForWind(
      runways,
      { dir: forecast.dir, speed: forecast.speed, gust: forecast.gust, vrb: forecast.vrb },
      limits,
      effectiveCondition,
      densityAlt,
      datis,
      forecast.sigmaKt
    );

    const rwyMetarEval = evaluateRunwaysForWind(
      runways,
      { dir: lastMetar.wind.dir, speed: lastMetar.wind.speed, gust: lastMetar.wind.gust, vrb: lastMetar.wind.vrb },
      limits,
      effectiveCondition,
      densityAlt,
      datis,
      2.0
    );

    const shear = analyzeWindShearAndShifts(metars, forecast.tafEval, forecast.nwpEval, datis);

    // Hedef saat için beklenen uçuş kategorisi (TAF görüş/bulut varsa TAF, yoksa son METAR)
    const targetFlightCat = (forecast.tafEval && (forecast.tafEval.vis || forecast.tafEval.clouds))
      ? evaluateFlightCategory(forecast.tafEval.vis || lastMetar.vis, forecast.tafEval.clouds || lastMetar.clouds, forecast.tafEval.wx || lastMetar.wx)
      : lastMetar.flightCat;

    const timeline24h = build24hRunwayTimeline({
      startDate: now,
      runways,
      metars,
      parsedTaf,
      parsedNwp,
      backtest,
      topo,
      qnhTrend,
      lastMetar,
      limits,
      condition: effectiveCondition,
      densityAlt,
      datisInfo: datis,
    });

    const opScore = computeAirportOperationalScore({
      forecast,
      flightCat: targetFlightCat,
      rwyEval: rwyForecastEval,
      shear,
    });

    return {
      icao,
      meta: meta || { icao },
      metars,
      lastMetar,
      tafRaw: tafJoined,
      parsedTaf,
      parsedNwp,
      datis,
      topo,
      qnhTrend,
      backtest,
      targetDate,
      targetHour,
      targetMin,
      forecast,
      effectiveCondition,
      densityAlt,
      runways,
      rwyForecastEval,
      rwyMetarEval,
      shear,
      targetFlightCat,
      timeline24h,
      opScore,
    };
  }

  // ── NOTAM Çözümleme & Operasyonel Dikkat Çeken Noktalar Motoru ──
  const NOTAM_Q_SUBJECT = {
    MR: 'Pist (RWY)',
    MX: 'Taksi Yolu (TWY)',
    MK: 'Apron / Park Yeri',
    MN: 'Apron',
    FA: 'Meydan (AD)',
    FF: 'Yangın & Kurtarma (RFF)',
    FU: 'Yakıt İkmali',
    IC: 'ILS',
    ID: 'DME (ILS)',
    IG: 'Glide Path (ILS)',
    IL: 'Localizer (ILS)',
    IM: 'Marker (ILS)',
    LA: 'Yaklaşma Işıkları (ALS)',
    LB: 'Meydan Feneri',
    LC: 'Pist Merkez Hattı Işıkları',
    LE: 'Pist Kenar Işıkları',
    LI: 'Pist Sonu Tanımlama (REIL)',
    LP: 'PAPI / VASI',
    LR: 'Tümüyle Pist Işıkları',
    LT: 'Eşik Işıkları (THR)',
    LZ: 'Konma Bölgesi Işıkları (TDZ)',
    NV: 'VOR',
    ND: 'DME',
    NB: 'NDB',
    NC: 'TACAN',
    NT: 'VORTAC',
    OB: 'Engel (OBST)',
    OL: 'Engel Işıklandırması',
    CA: 'Hava-Yer İletişimi (VHF)',
    CS: 'Radar / Gözetim',
    PA: 'Geliş Prosedürü (STAR)',
    PD: 'Kalkış Prosedürü (SID)',
    PI: 'Aletli Yaklaşma Prosedürü (IAP)',
    RA: 'Hava Sahası Rezervasyonu',
    RD: 'Tehlikeli Bölge',
    RP: 'Yasak Bölge',
    RR: 'Tahditli Bölge',
    ST: 'ATIS',
    SE: 'METAR / RVR Sensörü',
    WB: 'Kuş Aktivitesi',
    WZ: 'Hava Gösterisi / Özel Faaliyet',
  };

  const NOTAM_Q_CONDITION = {
    LC: 'Kapalı (CLSD)',
    AS: 'Devre dışı (U/S)',
    AU: 'Kullanılamaz',
    AW: 'Geri çekildi / İptal',
    AH: 'Çalışma saatleri kısıtlı',
    AM: 'Sadece askeri kullanıma açık',
    AR: 'Sadece önceden izinle (PPR)',
    CS: 'Kuruldu',
    CT: 'Geçici değişiklik',
    HW: 'Devam eden çalışma (WIP)',
    LG: 'Önceden haber verilmeli',
    LL: 'Kısıtlı / Azaltılmış kapasite',
    LR: 'Geri yüklendi',
    LT: 'Sınırlı',
    CH: 'Değişiklik yapıldı',
    XX: 'Özel durum',
  };

  function parseNotamUtcDate(code) {
    if (!code || !/^\d{10}$/.test(code)) return null;
    const yy = parseInt(code.slice(0, 2), 10);
    const mm = parseInt(code.slice(2, 4), 10) - 1;
    const dd = parseInt(code.slice(4, 6), 10);
    const hh = parseInt(code.slice(6, 8), 10);
    const min = parseInt(code.slice(8, 10), 10);
    const year = yy >= 70 ? 1900 + yy : 2000 + yy;
    const d = new Date(Date.UTC(year, mm, dd, hh, min, 0));
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function formatNotamDateShort(d, isPerm, isEst) {
    if (isPerm) return 'KALICI (PERM)';
    if (!d) return '—';
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const min = String(d.getUTCMinutes()).padStart(2, '0');
    return `${dd}.${mm} ${hh}:${min}Z${isEst ? ' (EST)' : ''}`;
  }

  function extractRunwaysFromNotam(text) {
    if (!text) return [];
    const found = new Set();
    const re = /\b(?:RWY|RUNWAY)\s*(\d{2}[LRC]?(?:\s*[/\-]\s*\d{2}[LRC]?)?)/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      const cleaned = m[1].replace(/\s+/g, '').replace('-', '/').toUpperCase();
      if (cleaned) found.add(cleaned);
    }
    return [...found];
  }

  function splitRawNotamBlocks(rawText) {
    const text = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!text) return [];

    // 1) ICAO başlığıyla ayrılmış bloklar: A1234/26 NOTAMN / NOTAMR / NOTAMC veya !JFK 12/001
    const headerRe = /(?:^|\n)(?=(?:[A-Z]\d{3,4}\/\d{2}\s+NOTAM[NRC]\b|![A-Z0-9]{3,4}\s+\d{2}\/\d{3,4}\b))/g;
    const parts = text.split(headerRe).map((s) => s.trim()).filter(Boolean);
    if (parts.length > 1) return parts;

    // 2) Boş satırlarla ayrılmış bloklar
    const byBlank = text.split(/\n\s*\n+/).map((s) => s.trim()).filter(Boolean);
    if (byBlank.length > 1) return byBlank;

    return [text];
  }

  function classifyNotam(n) {
    const upper = `${n.qLineRaw || ''} ${n.body || ''} ${n.raw || ''}`.toUpperCase();
    const qSub = n.qCode && n.qCode.length >= 4 ? n.qCode.slice(1, 3) : '';
    const qCond = n.qCode && n.qCode.length >= 5 ? n.qCode.slice(3, 5) : '';
    const mentionedRunways = extractRunwaysFromNotam(upper);
    const closedRunways = [];
    const tags = [];
    let severity = 'info';
    let category = 'general';
    let categoryLabel = 'Genel Duyuru';
    let summary = '';

    const rank = { info: 0, medium: 1, high: 2, critical: 3 };
    const elevate = (level, cat, label, note) => {
      if (rank[level] > rank[severity]) {
        severity = level;
        category = cat;
        categoryLabel = label;
      }
      if (note && !tags.includes(note)) tags.push(note);
    };

    if (n.type === 'NOTAMC') {
      return {
        severity: 'info',
        category: 'cancel',
        categoryLabel: 'İptal (NOTAMC)',
        summary: 'Önceki bir NOTAM iptal edildi.',
        tags: ['İptal'],
        mentionedRunways,
        closedRunways: [],
      };
    }

    // ── KRİTİK (Critical) Kontroller ──
    const isAdClosed = qSub === 'FA' && qCond === 'LC'
      || /\b(?:AD|AERODROME|AIRPORT)\s+(?:CLSD|CLOSED)\b/.test(upper);
    if (isAdClosed) {
      elevate('critical', 'airport_closed', 'Meydan Kapalı', 'Meydan Kapalı');
      summary = 'Meydan operasyonlara kapalı olarak bildirilmiş.';
    }

    const isRwyClosed = (qSub === 'MR' && qCond === 'LC')
      || /\b(?:RWY|RUNWAY)\s*\d{2}[LRC]?(?:\s*[/\-]\s*\d{2}[LRC]?)?(?:\s*,\s*\d{2}[LRC]?(?:\s*[/\-]\s*\d{2}[LRC]?)?)*\s+(?:CLSD|CLOSED)\b/.test(upper)
      || /\bRWY\s+.*\bCLSD\b/.test(upper);
    if (isRwyClosed && !/\bNOT\s+CLSD\b/.test(upper)) {
      elevate('critical', 'rwy_closed', 'Pist Kapalı', 'Pist Kapalı');
      for (const r of mentionedRunways) {
        closedRunways.push(r);
        const parts = r.split('/');
        if (parts.length === 2) {
          closedRunways.push(parts[0], parts[1]);
        }
      }
      summary = summary || `RWY ${mentionedRunways.join(', ') || 'ilgili pist'} kapalı!`;
    }

    const isIlsOutage = (['IC', 'IG', 'IL', 'ID', 'IM'].includes(qSub) && ['AS', 'AU', 'AW'].includes(qCond))
      || /\b(?:ILS|GP|GLIDESLOPE|LOC|LOCALIZER)\b.{0,30}\b(?:U\/S|UNSERVICEABLE|OUT\s+OF\s+SERVICE|NOT\s+AVBL|UNAVAILABLE|CLSD)\b/.test(upper);
    if (isIlsOutage) {
      elevate('critical', 'navaid_ils', 'ILS / Yaklaşma Sistemi', 'ILS / GP / LOC U/S');
      summary = summary || 'Hassas yaklaşma sistemi (ILS/GP/LOC) devre dışı.';
    }

    const isSurfaceContam = /\b(?:SNOWTAM|RCC|BA\s*(?:POOR|MEDIUM|NIL)|BRAKING\s+ACTION|SLUSH|COMPACTED\s+SNOW|ICE|FROST|STANDING\s+WATER|CONTAMINATED|SLIPPERY\s+WHEN\s+WET)\b/.test(upper);
    if (isSurfaceContam) {
      elevate('critical', 'surface', 'Pist Yüzeyi / Frenleme', 'Yüzey / Frenleme');
      summary = summary || 'Pist yüzeyi kontamine veya frenleme aksiyonu düşük bildirildi.';
    }

    const isLvp = /\b(?:LVP|LOW\s+VIS(?:IBILITY)?\s+(?:PROC|OPS)|CAT\s*I{2,3}\b.{0,25}\b(?:SUSPENDED|U\/S|NOT\s+AVBL|UNAVAILABLE|DOWNGRADED))\b/.test(upper);
    if (isLvp) {
      elevate('critical', 'lvp', 'LVP / CAT II-III', 'LVP / CAT II-III Kısıtlı');
      summary = summary || 'Düşük görüş operasyonları (LVP / CAT II-III) kısıtlı veya askıda.';
    }

    // ── YÜKSEK (High) Kontroller ──
    const isDeclaredDist = /\b(?:TORA|TODA|ASDA|LDA|DTHR|DISPLACED\s+THR|DISPLACED\s+THRESHOLD)\b/.test(upper);
    if (isDeclaredDist) {
      elevate('high', 'rwy_distance', 'Pist Mesafesi (TORA/LDA)', 'Mesafe Kısıtlaması');
      summary = summary || 'Pist ilan edilen mesafelerde (TORA/TODA/ASDA/LDA) değişiklik var.';
    }

    const isTwyClosed = (qSub === 'MX' && qCond === 'LC')
      || /\b(?:TWY|TAXIWAY)\s+[A-Z0-9,\s/\-]+?\b(?:CLSD|CLOSED)\b/.test(upper);
    if (isTwyClosed) {
      elevate('high', 'twy_closed', 'Taksi Yolu Kapalı', 'TWY Kapalı');
      summary = summary || 'Taksi yolu (TWY) kapalı — yer hareketleri/taksi süresi etkilenebilir.';
    }

    const isLightingIssue = (['LA', 'LB', 'LC', 'LE', 'LI', 'LP', 'LR', 'LT', 'LZ'].includes(qSub) && ['AS', 'AU', 'LL', 'LT'].includes(qCond))
      || /\b(?:PAPI|VASI|ALS|REIL|REDL|RCLL|TDZ|RTIL|THR\s+LGT|APCH\s+LGT|RWY\s+LGT)\b.{0,30}\b(?:U\/S|UNSERVICEABLE|OUT\s+OF\s+SERVICE|NOT\s+AVBL|UNAVAILABLE|DIMMED|LIMITED)\b/.test(upper);
    if (isLightingIssue) {
      elevate('high', 'lighting', 'Pist / Yaklaşma Işıkları', 'Aydınlatma / PAPI');
      summary = summary || 'Pist veya yaklaşma aydınlatma sistemi (PAPI/ALS/RWY LGT) kısıtlı veya devre dışı.';
    }

    const isNavaidOutage = (['NV', 'ND', 'NB', 'NC', 'NT', 'CA', 'CS', 'ST', 'SE'].includes(qSub) && ['AS', 'AU', 'AW'].includes(qCond))
      || /\b(?:VOR|DVOR|DME|NDB|TACAN|VORTAC|RADAR|PSR|SSR|ATIS|RVR|FREQ)\b.{0,28}\b(?:U\/S|UNSERVICEABLE|OUT\s+OF\s+SERVICE|NOT\s+AVBL|UNAVAILABLE|DOWN)\b/.test(upper);
    if (isNavaidOutage) {
      elevate('high', 'navaid', 'Seyrüsefer / İletişim / RVR', 'NAVAID / RVR / ATIS U/S');
      summary = summary || 'Seyrüsefer yardımcısı, radar, ATIS veya RVR sensörü devre dışı.';
    }

    const isObstOrCrane = (['OB', 'OL'].includes(qSub))
      || /\b(?:CRANE|OBST|OBSTACLE|TOWER\s+CRANE|MAST)\b/.test(upper);
    if (isObstOrCrane) {
      elevate('high', 'obstacle', 'Engel / Vinç (OBST)', 'Engel / Vinç');
      summary = summary || 'Meydan çevresinde yeni engel veya vinç (OBST/CRANE) mevcut.';
    }

    const isWip = (qCond === 'HW') || /\b(?:WIP|WORK\s+IN\s+PROGRESS|CONSTRUCTION|MAINT|MAINTENANCE|GRASS\s+CUTTING|SWEEPING)\b/.test(upper);
    if (isWip) {
      elevate(mentionedRunways.length ? 'high' : 'medium', 'wip', 'Saha Çalışması (WIP)', 'WIP / Bakım');
      summary = summary || 'Meydan sahasında devam eden çalışma/bakım (WIP) var.';
    }

    // ── ORTA (Medium) Kontroller ──
    const isApronClosed = (['MK', 'MN'].includes(qSub) && qCond === 'LC')
      || /\b(?:APRON|STAND|STANDS|BAY|GATE|RAMP)\b.{0,20}\b(?:CLSD|CLOSED|NOT\s+AVBL|UNAVAILABLE)\b/.test(upper);
    if (isApronClosed) {
      elevate('medium', 'apron', 'Apron / Park Yeri', 'Stand / Apron Kapalı');
      summary = summary || 'Bazı apron veya park yerleri (stand) kullanıma kapalı.';
    }

    const isRff = qSub === 'FF' || /\b(?:RFF|ARFF|FIRE\s+FIGHTING|RESCUE)\b/.test(upper);
    if (isRff) {
      elevate('medium', 'rff', 'RFF / Yangın Kategorisi', 'RFF Kategori');
      summary = summary || 'Yangın ve kurtarma (RFF) kategorisi veya hizmetinde değişiklik var.';
    }

    const isFuel = qSub === 'FU' || /\b(?:FUEL|JET\s*A-?1|AVGAS|REFUEL)\b/.test(upper);
    if (isFuel) {
      elevate('medium', 'fuel', 'Yakıt İkmali', 'Yakıt Kısıtlaması');
      summary = summary || 'Yakıt ikmali (Jet A-1 / AVGAS) konusunda kısıtlama veya gecikme bildirildi.';
    }

    const isDeice = /\b(?:DE-?IC(?:E|ING)|ANTI-?IC(?:E|ING))\b/.test(upper);
    if (isDeice) {
      elevate('medium', 'deicing', 'De-icing / Anti-icing', 'De-icing');
      summary = summary || 'De-icing / anti-icing hizmetiyle ilgili operasyonel duyuru mevcut.';
    }

    const isHazard = qSub === 'WB' || /\b(?:BIRD|BIRDS|DRONE|UAS|UAV|LASER|PARACHUTE|PJE|FIREWORKS|BALLOON|MODEL\s+ACFT)\b/.test(upper);
    if (isHazard) {
      elevate('medium', 'hazard', 'Kuş / UAS / Lazer / Aktivite', 'Kuş / UAS / Tehlike');
      summary = summary || 'Kuş aktivitesi, drone/UAS, lazer veya özel hava faaliyeti uyarısı.';
    }

    const isProc = ['PA', 'PD', 'PI'].includes(qSub) || /\b(?:SID|STAR|IAP|MINIMA|MDA|DA\/H|OCH|OCA|PROC|PROCEDURE)\b/.test(upper);
    if (isProc) {
      elevate('medium', 'procedure', 'Prosedür / Minimum (SID/STAR)', 'SID/STAR/IAP');
      summary = summary || 'Kalkış/geliş/yaklaşma prosedürü veya minimumlarda değişiklik var.';
    }

    const isAirspace = ['RA', 'RD', 'RP', 'RR'].includes(qSub) || /\b(?:TFR|PROHIBITED|RESTRICTED|DANGER\s+AREA|AIRSPACE\s+RES)\b/.test(upper);
    if (isAirspace) {
      elevate('medium', 'airspace', 'Hava Sahası Kısıtı', 'Hava Sahası');
      summary = summary || 'Hava sahası kısıtlaması veya özel tahsisli bölge mevcut.';
    }

    if (!summary && n.qSubLabel && n.qCondLabel) {
      summary = `${n.qSubLabel}: ${n.qCondLabel}.`;
    } else if (!summary) {
      const cleanBody = (n.body || n.raw || '').replace(/\s+/g, ' ').trim();
      summary = cleanBody.length > 140 ? `${cleanBody.slice(0, 140)}…` : cleanBody;
    }

    return {
      severity,
      category,
      categoryLabel,
      summary,
      tags,
      mentionedRunways,
      closedRunways: [...new Set(closedRunways)],
    };
  }

  function parseAndAnalyzeNotams(rawText, airportIcao, targetDate) {
    const blocks = splitRawNotamBlocks(rawText);
    const refTime = targetDate instanceof Date ? targetDate.getTime() : Date.now();
    const notams = [];

    for (const block of blocks) {
      const idMatch = block.match(/^([A-Z]\d{3,4}\/\d{2})\s+(NOTAM[NRC])\b(?:\s+([A-Z]\d{3,4}\/\d{2}))?/i)
        || block.match(/^(![A-Z0-9]{3,4}\s+\d{2}\/\d{3,4})\b/i);
      const id = idMatch ? idMatch[1].toUpperCase() : null;
      const type = idMatch && idMatch[2] ? idMatch[2].toUpperCase() : 'NOTAMN';

      const qMatch = block.match(/\bQ\)\s*([^\n]+?)(?=\s+[A-G]\)|$)/i);
      const qLineRaw = qMatch ? qMatch[1].trim() : null;
      let qCode = null;
      let qSubLabel = null;
      let qCondLabel = null;
      let fir = null;
      if (qLineRaw) {
        const qp = qLineRaw.split('/').map((s) => s.trim());
        fir = qp[0] || null;
        if (qp[1] && /^Q[A-Z]{4}$/.test(qp[1].toUpperCase())) {
          qCode = qp[1].toUpperCase();
          qSubLabel = NOTAM_Q_SUBJECT[qCode.slice(1, 3)] || null;
          qCondLabel = NOTAM_Q_CONDITION[qCode.slice(3, 5)] || null;
        }
      }

      const aMatch = block.match(/\bA\)\s*([A-Z0-9\s]+?)(?=\s+B\)|\n|$)/i);
      const bMatch = block.match(/\bB\)\s*(\d{10})/i);
      const cMatch = block.match(/\bC\)\s*(\d{10}|PERM)(\s*EST)?/i);
      const dMatch = block.match(/\bD\)\s*([\s\S]+?)(?=\s+E\)|\nE\)|$)/i);
      const eMatch = block.match(/\bE\)\s*([\s\S]+?)(?=\s+F\)|\s+G\)|\n[FG]\)|$)/i);
      const fMatch = block.match(/\bF\)\s*([^\n]+?)(?=\s+G\)|$)/i);
      const gMatch = block.match(/\bG\)\s*([^\n]+)/i);

      const fromDate = bMatch ? parseNotamUtcDate(bMatch[1]) : null;
      const isPerm = Boolean(cMatch && cMatch[1].toUpperCase() === 'PERM');
      const isEst = Boolean(cMatch && cMatch[2]);
      const toDate = (cMatch && !isPerm) ? parseNotamUtcDate(cMatch[1]) : null;

      const body = (eMatch ? eMatch[1] : block)
        .replace(/\s+/g, ' ')
        .trim();

      let activeAtTarget = true;
      if (type === 'NOTAMC') {
        activeAtTarget = false;
      } else if (fromDate && refTime < fromDate.getTime()) {
        activeAtTarget = false;
      } else if (toDate && !isPerm && refTime > toDate.getTime()) {
        activeAtTarget = false;
      }

      const item = {
        id: id || `NOTAM-${notams.length + 1}`,
        type,
        fir,
        qLineRaw,
        qCode,
        qSubLabel,
        qCondLabel,
        location: aMatch ? aMatch[1].trim().toUpperCase() : (airportIcao || null),
        fromDate,
        toDate,
        isPerm,
        isEst,
        fromLabel: formatNotamDateShort(fromDate, false, false),
        toLabel: formatNotamDateShort(toDate, isPerm, isEst),
        schedule: dMatch ? dMatch[1].replace(/\s+/g, ' ').trim() : null,
        body,
        lower: fMatch ? fMatch[1].trim() : null,
        upper: gMatch ? gMatch[1].trim() : null,
        activeAtTarget,
        raw: block.trim(),
      };

      const cls = classifyNotam(item);
      Object.assign(item, cls);
      notams.push(item);
    }

    const sevOrder = { critical: 3, high: 2, medium: 1, info: 0 };
    notams.sort((a, b) => {
      if (a.activeAtTarget !== b.activeAtTarget) return a.activeAtTarget ? -1 : 1;
      return (sevOrder[b.severity] || 0) - (sevOrder[a.severity] || 0);
    });

    const activeNotams = notams.filter((n) => n.activeAtTarget);
    const closedRunways = [...new Set(activeNotams.flatMap((n) => n.closedRunways || []))];

    const counts = {
      total: notams.length,
      activeAtTarget: activeNotams.length,
      critical: activeNotams.filter((n) => n.severity === 'critical').length,
      high: activeNotams.filter((n) => n.severity === 'high').length,
      medium: activeNotams.filter((n) => n.severity === 'medium').length,
      info: activeNotams.filter((n) => n.severity === 'info').length,
      cancelled: notams.filter((n) => n.type === 'NOTAMC').length,
    };

    // Öne çıkan dikkat çeken noktalar (özet maddeler)
    const highlights = [];
    const seen = new Set();
    for (const n of activeNotams) {
      if (n.severity === 'info') continue;
      const key = `${n.category}:${n.closedRunways.join(',')}:${n.summary}`;
      if (seen.has(key)) continue;
      seen.add(key);
      highlights.push({
        id: n.id,
        severity: n.severity,
        categoryLabel: n.categoryLabel,
        summary: n.summary,
        schedule: n.schedule,
        toLabel: n.toLabel,
      });
    }

    return {
      airport: airportIcao,
      notams,
      counts,
      closedRunways,
      highlights: highlights.slice(0, 8),
      hasRunwayClosures: closedRunways.length > 0,
      hasNavaidOutage: activeNotams.some((n) => n.category === 'navaid_ils' || n.category === 'navaid'),
      hasLightingIssue: activeNotams.some((n) => n.category === 'lighting'),
      hasLvpImpact: activeNotams.some((n) => n.category === 'lvp'),
      hasObstacleOrWip: activeNotams.some((n) => n.category === 'obstacle' || n.category === 'wip'),
      hasSurfaceWarning: activeNotams.some((n) => n.category === 'surface'),
    };
  }

  function generateSampleNotamText(icao, runways) {
    const code = (icao || 'LTFM').toUpperCase();
    const rwy1 = runways && runways[0] ? runways[0].name : '17L/35R';
    const rwy2 = runways && runways[1] ? runways[1].name : (runways && runways[0] ? runways[0].ends[0].ident : '36');
    const now = new Date();
    const fmt = (d) => {
      const yy = String(d.getUTCFullYear()).slice(-2);
      const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(d.getUTCDate()).padStart(2, '0');
      const hh = String(d.getUTCHours()).padStart(2, '0');
      return `${yy}${mm}${dd}${hh}00`;
    };
    const b = fmt(new Date(now.getTime() - 2 * 3600000));
    const c1 = fmt(new Date(now.getTime() + 18 * 3600000));
    const c2 = fmt(new Date(now.getTime() + 48 * 3600000));
    const c3 = fmt(new Date(now.getTime() + 72 * 3600000));

    return [
      `A1042/26 NOTAMN\nQ) LTBB/QMRLC/IV/NBO/A/000/999/4116N02845E005\nA) ${code} B) ${b} C) ${c1}\nD) DAILY 2100-0400\nE) RWY ${rwy1} CLSD DUE TO SCHEDULED MAINTENANCE.`,
      `A1085/26 NOTAMN\nQ) LTBB/QICAS/I/NBO/A/000/999/4116N02845E005\nA) ${code} B) ${b} C) ${c2} EST\nE) RWY ${rwy2} ILS GP U/S DUE TO CALIBRATION. LOC/DME APPROACH ONLY.`,
      `A1109/26 NOTAMN\nQ) LTBB/QLPAS/IV/BO/A/000/999/4116N02845E005\nA) ${code} B) ${b} C) ${c2}\nE) RWY ${rwy2} PAPI 3.0 DEG U/S.`,
      `A1120/26 NOTAMN\nQ) LTBB/QMXLC/IV/M/A/000/999/4116N02845E005\nA) ${code} B) ${b} C) ${c1}\nE) TWY B BTN TWY B2 AND TWY B4 CLSD DUE TO WIP.`,
      `A1154/26 NOTAMN\nQ) LTBB/QOBCE/IV/M/AE/000/005/4116N02845E005\nA) ${code} B) ${b} C) ${c3}\nE) CRANE ERECTED 1400M SOUTH OF RWY ${rwy2} THR, HGT 65M AGL / 155M AMSL. LIGHTED.`,
      `A1198/26 NOTAMN\nQ) LTBB/QWBXX/IV/M/A/000/020/4116N02845E005\nA) ${code} B) ${b} C) ${c3}\nE) BIRD CONCENTRATION OBSERVED IN VICINITY OF AD, UP TO 1500FT AGL.`,
    ].join('\n\n');
  }

  global.MetarEngine = {
    NATO_PHONETIC,
    AIRCRAFT_PRESETS,
    toKt,
    normDeg,
    angleDiffAbs,
    weightedCircularMean,
    splitMetarTafByAirport,
    parseMetarWind,
    parseFullMetar,
    parseFullTaf,
    evaluateTafAtDate,
    parseNwpResponse,
    evaluateNwpAtDate,
    runBacktest,
    analyzeTopography,
    calculateDensityAltitude,
    analyzeWindShearAndShifts,
    analyzeDatisReports,
    evaluateRunwaysForWind,
    build24hRunwayTimeline,
    parseAndAnalyzeNotams,
    generateSampleNotamText,
    analyzeAirportBundle,
  };
})(typeof window !== 'undefined' ? window : globalThis);
