# ✈️ METAR Operasyonel Tahmin & D-ATIS Brifing Sistemi

72 saatlik METAR gözlemleri, tarih duyarlı tam TAF çözümlemesi ve çoklu sayısal hava tahmin modellerini (**ECMWF IFS 0.25°, NOAA GFS, DWD ICON**) birleştiren; canlı **D-ATIS**, 24 saatlik pist değişim çizelgesi, uçak limitleri ve çoklu yedek meydan karşılaştırması sunan havacılık karar destek uygulaması.

---

## 🌟 Temel Özellikler

- **📻 Canlı D-ATIS (FAA SWIM & Uluslararası ACARS):** ABD meydanları için FAA SWIM, uluslararası büyük meydanlar (örn. `LTFM`, `EGLL`, `EDDF`) için canlı ACARS D-ATIS yayınlarını çeker; bilgi harfini (`INFO X · X-Ray`), aktif iniş/kalkış pistlerini, `TRL`, `RCC` yüzey kodlarını ve uyarıları otomatik çözümler.
- **🌐 3'lü Hibrit Ensemble (METAR + TAF + NWP):** Open-Meteo üzerinden çekilen **ECMWF IFS**, **NOAA GFS** ve **DWD ICON** 10m ve 80/100m rüzgarlarını, tam tarih duyarlı TAF (`FM`, `BECMG`, `TEMPO`, `PROB30/40`) ve 72 saatlik diurnal METAR istatistiğiyle harmanlar.
- **🎯 Kendi Kendini Doğrulama (Walk-Forward Backtest & MOS-Lite):** Son 48–72 saatlik gerçekleşen METAR verileri üzerinde tüm modellerin Hız MAE, RMSE, Bias, Yön MAE ve ±3 kt isabet oranını ölçer; meydan bazlı ters-MAE ağırlık kalibrasyonu ve MOS sapma düzeltmesi uygular.
- **📊 %80 Belirsizlik Bandı & Olasılıklar:** Tek nokta tahmini yerine `P10–P90` hız bandını, yön belirsizlik sektörünü, hamle olasılığını ve seçili uçak yan rüzgar limitini aşma olasılığını (%) hesaplar.
- **🌦️ Tam Meteorolojik Analiz & Minimumlar:** Görüş (`KT/MPS/KMH`, metre, `SM`, `CAVOK`, `RVR`), bulut tavanı (`BKN/OVC/VV`, `CB/TCU`), hava hadiseleri, uçuş kategorisi (`VFR`, `MVFR`, `IFR`, `LIFR`) ve `Visual / NPA / ILS CAT I / CAT II / CAT III` uygunluğunu değerlendirir.
- **⚡ Wind Shear, Yoğunluk İrtifası & DEM Topografya:** 10m–100m düşey rüzgar kesmesi (LLWS), son 90 dakikadaki ani rüzgar sıçramaları, yoğunluk irtifası (kalkış mesafesi etkisiyle) ve 18 km çevredeki DEM arazi yükseltisinden vadi kanalize olma (channelling) analizini üretir.
- **🛬 24 Saatlik Pist Çizelgesi & Uçak Limitleri:** `A320`, `B737`, `Geniş Gövde`, `Bölgesel`, `C172` veya özel yan/arka rüzgar limitlerine ve kuru/ıslak/kontamine pist durumuna göre pist uygunluğunu denetler; önümüzdeki 24 saatteki pist değişim saatlerini listeler.
- **🔀 Çoklu Yedek Meydan Karşılaştırması & Brifing Çıktısı:** Ana meydanla birlikte 3 yedek meydanı yan yana `0–100` operasyonel uygunluk skoruyla kıyaslar; favorileri `localStorage`'da saklar, paylaşılabilir bağlantı ve temiz PDF/yazdırma brifing çıktısı üretir.

---

## 🚀 Hızlı Başlangıç

```bash
git clone https://github.com/cglrylcn/metar-analysis.git
cd metar-analysis
node server.js
```

Tarayıcınızda açın: **`http://localhost:8787`**

---

## 📁 Proje Yapısı

```text
├── index.html     # Erişilebilir tek sayfa EFB arayüz iskeleti
├── styles.css     # Karanlık EFB teması + @media print PDF brifing stili
├── engine.js      # Hibrit NWP/TAF/METAR tahmin, backtest, D-ATIS ve fizik motoru
├── app.js         # İstemci durum yönetimi, Canvas pusula/grafik ve karşılaştırma UI
├── server.js      # Güvenli Node.js sunucusu (METAR, Pist, NWP, DEM, D-ATIS API)
├── runways.csv    # 40.900+ havalimanı pist, koordinat ve rakım veritabanı
├── TODO.md        # Tamamlanan geliştirme yol haritası
├── LICENSE        # MIT lisansı
└── README.md      # Dokümantasyon
```

---

## ⚠️ Yasal Uyarı
Bu uygulama istatistiksel, fiziksel ve eğitim amaçlı bir karar destek aracıdır. Resmi uçuş planlamaları ve operasyonel kararlar için resmi METAR, TAF, ATIS ve NOTAM yayınlarını esas alınız.
