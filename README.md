# BLOCK OPS: TACTICAL DRIFT

5v5 rekabetçi, voxel (blok) estetiğinde, parçalanabilir çevreli taktiksel nişancı.
**Sunucu:** Node.js + Socket.io (otoriter, 30 Hz) · **İstemci:** saf WebGL2 mini motor (sıfır 3D bağımlılık, tüm modeller kodla üretilir) · **Mobil:** Capacitor (iOS/Android).

```
npm install
npm start              # http://localhost:3000
npm test               # 67 otomatik test (fizik, isabet, ekonomi, bomba, haritalar, bombalar, zorluk, modlar, uzatma, hesaplar, adil oyun, güvenlik, her haritada tam bot maçı)
npm run lint           # ESLint
```
Sunucu Node 20+ ister; mobil derleme (Capacitor 8) için Node 22+ gerekir.
```
```

### v3.5.0 — yönetim, hile tespiti, eğitim, Play Store
- **Yönetim sayfası** (`/admin`): çevrimiçi odalar ve oyuncular, otomatik şüpheli işaretleri, oyuncu raporları, ban/ban kaldırma, anonim FPS istatistikleri. Render'da `ADMIN_TOKEN` (en az 16 karakter) ayarlanınca açılır.
- **Hile tespiti:** sunucu her maçta tepki süresi (rakibin görüldüğü an → ilk isabet, ping düşülerek), kafa vuruşu ve isabet oranını ölçer; insan sınırının belirgin üstündekileri otomatik rapor olarak yazar. Otomatik ban yok, karar yöneticinin.
- **Ban:** süreli/süresiz; banlı hesap giriş yapamaz, mağaza/arkadaş/maç kapalı, banlandığı anda bütün bağlantıları kapanır. Silinen hesabın kodu kimse tarafından yeniden açılamaz.
- **İlk açılış eğitimi:** 7 adım (yürü, zıpla/eğil, bak, silah al, ateş et, şarjör, skor) + bomba kuralı; botlar eğitimde ateş etmez, ödül yok.
- **Uyku koruması:** `keep-alive` akışı günde 3 kez `/health`'i çağırır; sağlık kontrolü 6 saatte bir veritabanına küçük bir sorgu atar → ücretsiz Supabase projesi boşta kalıp durmaz.
- **Google Play:** imzalı AAB/APK derleyen `Android Play sürümü` ve tek seferlik `Android imza anahtarı oluştur` akışları.
- **Güvenlik (4. tur devamı, 8 bulgu):** misafir sekmeyle bot cezasını atlatma, `auth`+tokensız `join` kuklaları, IPv6 /64 limitleri, bağlan-kop ile veritabanı yorma, lobide ban, silinen kodu yeniden açma, pin sızıntısı, yabancıdan oda daveti.

### v3.4.2 — 4. denetim turu (4 ajan, 25 bulgu, hepsi kapatıldı)
- **Hile:** duvara koşup geri çekilerek arkasını görme kapandı (görüş kontrolündeki ileri/yan noktalar artık duvarın içinden geçemiyor); gecikme yankısı göndermeyen istemciye fazladan geri sarma yok; atış son bakış yönüyle eşleşmek zorunda (arkaya "silent aim" yok, hızlı flick serbest); raunt sonu 6 sn'de de görüş filtresi açık; molotof duvar arkasını yakmıyor; yerdeki silah, bomba fırlatma, `throw` olayı ve flaş "kör oldu" mesajı duvar arkasındaki rakibi ele vermiyor; %3'lük hız toleransı kaldırıldı; ölüm maçında silah değiştirerek şarjör doldurma yok; izleyici bombanın kimde olduğunu gecikmeli görüyor.
- **Kasma:** sadece botlara karşı oynanan maçlar XP/coin'in dörtte birini verir, galibiyet bonusu yok; seviye bonusu maç başı tavana dahil.
- **Oynanış:** maçı bitiren rauntun sonuç ekranında çıkan oyuncu artık "terk" sayılmıyor; havada ölen taşıyıcının bombası yere düşüyor (botlar alabiliyor); kopma ile verilen leş bıçak ödülü değil silahın ödülünü veriyor; geri dönen oyuncu karşı takımda doğup "intihar" etmiyor ve yokken geçen rauntların parasını alıyor; silah oyununda tek pompalı atışla iki basamak atlanmıyor; maç sonu yerdeki silahlar yeni haritaya taşınmıyor.
- **İstemci:** bağlantı koparsa oyun kendiliğinden aynı maça döner; mobilde bomba sayacı orta mesajlarla çakışmıyor; neon şehirde uzak pencere titremesi giderildi; leş kamerası duvar arkasından vuran katilde düzgün; her karede gereksiz bellek ayırma azaltıldı.
- **Sunucu:** reddedilen giriş ve hesap silme denemeleri hız sınırlı.

### v3.4.1 — görüntü ve akıcılık
- **Yanıp sönen ekran:** namlu ışıkları çok güçlüydü (bot atışları dahil her atış duvarları beyaza yakıyordu); ışık yumuşatıldı ve üst sınır kondu.
- **FPS:** namlu ışıkları artık piksel başına değil köşe başına hesaplanıyor (çatışmada ekran kartı yükü belirgin şekilde azaldı); bulutlar ayrı kutular yerine gökyüzü shader'ında.
- **Dürbünde kaybolan rakipler:** sunucunun görüş kontrolü artık bütün vücudu (kafa, iki omuz, kalça, dizler) ve bakanın küçük yana kaymasını hesaba katıyor, 0,9 sn hafızalı; istemci görüşten çıkan rakibi silip yeniden yaratmıyor, gizleyip aynı karakterle geri getiriyor. Sis daha uzakta başlıyor, dürbünle uzaktaki oyuncu sise gömülmüyor.
- **Gökyüzü ve dış mekan:** bulutlar, haritaya göre ufuk silueti (çöl kayalıkları, liman şehri ve deniz, karlı dağlar, tepeler, yıldızlı gece şehri) ve harita dışında tek çizimde çizilen çevre: çöl evleri/kaktüs/palmiye, liman vinçleri/konteynerler/gemiler, çam ormanı/kulübeler, uzak kale surları, neon gökdelenler.

### v3.4.0 — ikinci ve üçüncü denetim turu (7 uzman ajan, 66 bulgu, hepsi kapatıldı)
- **Yeni:** tuş atama (Kontroller sekmesi; çakışan tuşlar yer değiştirir, varsayılana dönülebilir), gerçek **MR3 uzatma** (12-12 → 3+3 raunt, $10.000, ilk 16 kazanır), isim/sohbet küfür filtresi (TR/EN, leet, homoglif, aralıklı harf), maçtan düşen oyuncu 75 sn içinde **aynı maça kaldığı yerden döner**, maç sonu ekranında KAPAT.
- **Güvenlik:** reddedilen girişin bıraktığı başıboş odalar temizleniyor, `X-Forwarded-For` sahteciliği ile IP limitleri aşılamıyor (başlık sondan, Cloudflare ve iç ağ adresleri atlanarak okunur; `TRUST_PROXY`), Origin izin listesi (`server/origin.js`), raporlar yeniden bağlanınca sıfırlanmıyor.
- **Hile:** keskin nişancıda çift atış kapandı, gecikme telafisi en fazla 250 ms ve girdi akışından da ölçülüyor, bomba ve yerdeki C4 düşmana sızmıyor, duvar arkasından imha/alma yok, kurarken/imha ederken ateş yok, izleyici 2,5 sn gecikmeli, molotof hasarı atanın yerini vermiyor, atış sesleri sadece yakına.
- **Ödüller:** dereceli maçta oyuncu bot ekleyip atamaz (sunucu iki tarafı eşit doldurur), katkısız (AFK) galibiyet berabere sayılır, başlamış dereceli maça kodla girilemez, hiç taraf seçmeyen izleyiciye terk yazılmaz.
- **Arayüz:** varsayılan eğilme C (Ctrl+W sekmeyi kapatıyordu) ve maç sırasında sayfadan çıkış onayı, tüm tuş ipuçları atanan tuşu gösterir, Türkçe Q tuş adları, harita kartları klavyeyle seçilir, izleme sırası düzgün, telefonda Kontroller sekmesi dokunmatik bilgisiyle açılır, anlaşılır bağlantı hatası.
- 61 otomatik test, ESLint kuralları, `package-lock.json` ve `npm ci`.

### v3.3.0 — güvenlik denetimi (11 uzman ajan, 58 bulgu)
- **Kritik:** mağaza/market "toString/constructor" açığı (bedava kaplama, sınırsız para), URL'deki `%00` ile sunucu çökmesi, dev bakış açısıyla sonsuz döngü, önceden hesaplanabilen mermi sapması, oda seli — hepsi kapatıldı.
- **Hile:** geri tepme ve gecikme telafisi artık sunucuda (ping sunucunun ölçtüğü), atış hızı payı kaldırıldı, hareket bütçesi daraltıldı, duvar arkası düşmanlar artık gönderilmiyor (takım görüş hattı filtresi), düşman can/para/silah ve bombacı bilgisi gizlendi.
- **Ödüller:** hesap başına tek oyuncu ve maç başına tek sonuç, özel dereceli oda yok, boşalan takıma bot, maçın yarısından azını oynayana galibiyet/mağlubiyet yazılmaz, izleyiciye kaçış kapalı.
- **Sosyal:** doğrulanmamış arkadaş koduyla parti kaçırma kapandı, oda bilgisi sadece arkadaşa, davet/istek/sohbet sınırları, ses sinyali boyut sınırı, isim taklidi temizliği, rapor kötüye kullanımı.
- **Sunucu:** IP başına bağlantı/oda/hesap sınırları, güvenlik başlıkları (CSP vb.), /health hata metni gizlendi, Supabase zaman aşımı, yanlış anahtar türü tespiti, yeni hesap asla mevcut satırın üzerine yazmaz.
- **Arayüz:** M/Esc menüsü, menülerde klavye, telefonda dikey ekran uyarısı, dokunmatikte izleme değiştirme ve `/` ile takım sohbeti, profil okunabilirliği, var olmayan arkadaş kodu uyarısı ve daha fazlası.
- 46 otomatik test (güvenlik açıkları için yeni regresyon testleri dahil).

### v3.2.3 — oyun testi düzeltmeleri
- Sohbeti açan tuş (Y/U) artık mesajın başına yazılmıyor ("yselam" hatası).
- "Yenilikler" kartı yalnızca OYNA sekmesinde ve ekranda yer varken görünür (Profil/Ayarlar/Arkadaşlar içeriğinin üstüne biniyordu).
- Takım arkadaşlarının isim etiketleri üst üste binmiyor (yakındaki önde, çakışan bir satır yukarı kayar).
- İzlerken sağ alttaki silah kutusu izlenen oyuncunun silahını gösterir (eskiden kendi bıçağın görünüyordu).
- Telefonda: sol ateş butonu para göstergesinin altına indi, yatay ekranda ölüm listesi 2 satır (nişan butonunun altında kalıyordu).
- Ölüm Maçı'nda anlamsız para göstergesi gizlendi; menüdeki kayan çizgi animasyonu kaldırıldı.

### v3.2.1 — akıcılık düzeltmesi
- Otomatik grafik artık tek bir takılmada çözünürlüğü düşürmüyor; sekme değiştirme / anlık takılmalar FPS ölçümüne sayılmıyor.
- Çözünürlük en fazla x0.75'e iner (eskiden x0.5 — "piksel piksel" görüntü) ve FPS düzelince geri yükselir (60 Hz ekranlarda eskiden hiç geri gelmiyordu).
- Otomatik kalite düşüşü artık kalıcı değil: 45 sn akıcı oyundan sonra cihazın gerçek seviyesine geri çıkar; eski sürümlerden kalan "Düşük" hatırlaması temizlenir.
- Düşük seviyede namlu ateşi ışıkları kapanmıyor (en yakın 2 ışık kalır).

### v3.2 — adil oyun ve güvenlik düzeltmeleri
- **Taraf kilidi:** maç başladıktan sonra karşı takıma geçilemez (devre arasında taraflar zaten değişir). İzleyiciye geçmek mağlubiyeti/rütbe kaybını engellemez; sonuç oyuncunun maçtaki tarafına yazılır.
- **Bot atma açığı kapatıldı:** botlar sadece ısınmada atılabilir; dereceli maç başladıktan sonra bot eklenemez (rakip botları atıp bedava raunt/XP/coin/rütbe kazanmak engellendi).
- **Parti:** yalnızca davet edilen oyuncu partiye katılabilir (davet 5 dk geçerli).
- **Arkadaş sistemi:** çevrimiçi durumu bildirirken hesap anahtarı doğrulanır; başkasının arkadaş koduyla kimliğine bürünülemez.
- **Sunucu:** saat senkronu için hız sınırı, aynı anda iki girişte çift hesap oluşma yarışı giderildi, favicon eklendi, site açıklaması güncellendi.

### v2.3 yenilikleri
- **Yerdeki silahlar (CS gibi):** ölünce silah düşer, **G** ile at, üstünden geç / **E** ile değiştir; yeni silah alınca eskisi yere düşer.
- **Arkadaş sistemi:** her cihazın kalıcı arkadaş kodu; ekleme bildirimi, çevrimiçi/maçta durumu, davet et, tek dokunuşla katıl (hesap/veritabanı gerekmez).
- **Sohbet:** **Y** herkese, **U** takıma yazılı sohbet; **V** bas-konuş veya açık mikrofonla **takım sesli sohbeti** (WebRTC, ses doğrudan oyuncular arasında akar).
- **Grafik seviyeleri:** Düşük / Orta / Yüksek / Ultra + *Otomatik*: ekran kartı, RAM ve çekirdek sayısından cihazı algılar, FPS düşerse kendini bir kademe indirir.
- **Görsel:** detaylı karakterler (yelek, çanta, telsiz, kask, dizlik...), ayak altı gölgeleri, renk düzenleme, parlayan lambalar ve pencereler, piksel kırpışmalarına (T-junction) düzeltme.
- **Hareket:** koşu hızı 7.4 m/sn, daha çevik ivmelenme.
- **Giriş ekranı:** sinematik kamera ve ajan vitrini, animasyonlu logo, canlı oyuncu sayısı, yenilikler kartı.
- **Mobil buton düzenleyici:** Ayarlar → Butonları Düzenle: sürükle, boyutla, saydamlık, kaydet/sıfırla.

### v2.0 yenilikleri
- **3 harita:** Dustgrid (çöl), Harbor (liman, kapalı depo B bölgesi), Frostbite (karlı köy, mağara geçidi). Her maç sonunda sıradaki haritaya geçilir.
- **Kolay / Orta / Zor:** Botların tepki süresi, nişan hatası, sprey kontrolü, görüş açısı + başlangıç parası, kayıp bonusu ve botların insana verdiği hasar değişir.
- **20 silah/bomba:** 4 tabanca, 3 SMG, 2 pompalı, 1 makineli tüfek, 4 tüfek, 2 keskin nişancı, bıçak, HE / flaş / sis bombası.
- **Daha hızlı ve akıcı hareket** (koşu 5.6 → 6.7 m/sn, daha çevik ivmelenme).
- **Performans:** FPS'e göre otomatik çözünürlük, zaman bütçeli chunk inşası, jitter'a göre ayarlanan interpolasyon, sunucuda gerçek zamanlı hareket bütçesi (yavaş sunucuda bile doğru hız), botlar 15 Hz düşünür, Render bölgesi Frankfurt.
- **Görsel:** gökyüzü gradyanı + güneş, voxel ışın izlemeli güneş gölgeleri, temaya göre sis/ışık, voxel sis bulutları, patlama/flaş efektleri.
- **Arayüz:** yeni menü (harita kartları, zorluk seçici, sekmeler), dönen radar, modelden üretilen silah ikonları (market, killfeed, HUD), maç sonu istatistik ekranı.
- **Botlar:** A* yol bulma (her haritada otomatik), flaş/sise tepki, HE atma, son görülen düşmanı avlama.

Tarayıcıda aç → **HIZLI OYNA**. "Bot Sayısı = 9" ile tek başına tam 5v5 oynayabilirsin. Oda kodunu arkadaşlarına ver, aynı odaya girsinler (botlar insanlara otomatik yer açar).

---

## 🆕 v3.0 — Hesaplar, mağaza, yeni modlar

**Hesap + profil:** İlk açılışta otomatik hesap (arkadaş kodu + cihazda saklanan gizli anahtar, e-posta yok). Seviye/XP, Blok Coin, rütbe (Bronz → Usta), istatistikler, son 10 maç. Hesap anahtarı ile başka cihaza taşıma, uygulama içinden hesap silme (mağaza şartı).

**Mağaza (adil):** her silaha özel 5'li koleksiyon (toplam 85 kaplama) + 6 ajan rozeti. Tamamen görsel — hasar/isabet/hız/ses değişmez, takım renkleri hep okunur. Blok Coin şimdilik oynayarak kazanılır; gerçek para paketleri `server/store.js → grantCoins` kancasıyla, mağaza fatura doğrulamasından sonra bağlanacak.

**Modlar:** Rekabetçi · Dereceli (rütbe puanı, terk cezası) · Ölüm Maçı · Silah Oyunu · Sadece Bıçak · 1v1 Düello. Maç sonunda harita oylaması. 2 yeni harita: Citadel, Neon District.

**Oynanış:** Molotof (sis söndürür), duvar delen C4 kırıcı şarj, leş kamerası (killcam), silah inceleme (F), kask fırlaması + ragdoll ölüm, telefon titreşimi, raunt vurgu anları (clutch / ACE), harita ortam sesleri, oyuncu engelle/bildir, parti sistemi.

### Supabase kurulumu (kalıcı hesaplar)
1. Supabase → **SQL Editor** → `scripts/supabase.sql` içeriğini yapıştır → **Run**.
2. Render → servis → **Environment**: `SUPABASE_URL` ve `SUPABASE_SERVICE_KEY` (service_role anahtarı). Anahtarı kimseyle paylaşma, koda yazma.
3. `/health` çıktısında `"db":"supabase"` ve `"dbOk":true` görmelisin. Değişkenler yoksa ya da anahtar geçersizse sunucu yerel dosyaya (`data/accounts.json`) yazar — **Render ücretsiz planda bu dosya her yeniden başlatmada silinir**, yani hesaplar kaybolur.
4. Supabase ücretsiz planı bir süre kullanılmayan projeyi **duraklatır**. Hesaplar kaydedilmiyorsa Supabase panelinde projeyi "Restore" et.

## Proje yapısı

```
shared/shared.js     Sunucu + istemcinin ORTAK deterministik çekirdeği
                     (config, voxel dünya + DDA raycast, oyuncu fiziği, silahlar,
                      sekme desenleri, saçılma, hitbox'lar, harita üreteci, bot rota grafı)
server/index.js      HTTP statik sunucu, Socket.io, lobi/oda yönetimi, rate-limit, arkadaş/parti/ses sinyali
server/origin.js     Hangi sitelerin oyuna bağlanabileceği (Origin izin listesi)
server/profanity.js  İsim/sohbet küfür filtresi
server/store.js      Hesaplar (Supabase veya yerel dosya), coin, XP, rütbe, kaplamalar
server/Room.js       Otoriter oyun durumu: tick, input işleme, lag-compensation,
                     hasar/zırh, ekonomi, raunt döngüsü, bomba, devre arası
server/Bot.js        Sunucu tarafı yapay zekâ (insanla aynı input akışını üretir)
public/js/engine.js  WebGL2 motoru: mat4, shader'lar, instanced box renderer, sahne grafiği
public/js/world.js   Prosedürel piksel doku atlası + chunk mesher (yüz eleme + AO)
public/js/models.js  Kodla üretilen silah/karakter/bomba modelleri + karakter animasyonu
public/js/viewmodel.js  Birinci şahıs silah + kollar ve tüm animasyon katmanları
public/js/effects.js Mermi izi, parçacık, kovan, kurşun deliği, ışık patlaması, sarsıntı
public/js/audio.js   Tamamen sentezlenmiş 3D ses (dosya yok)
public/js/input.js   Klavye/fare (pointer lock, tuş atama) + çoklu dokunmatik joystick/butonlar
public/js/account.js, friends.js, layout.js, voice.js  Hesap kartı, arkadaşlar/parti, dokunmatik düzen editörü, sesli sohbet
public/js/hud.js     Can/zırh/para/mermi, skor, killfeed, market, skor tablosu
public/js/net.js     Socket.io bağlantısı + saat senkronu
public/js/main.js    Tahmin/uzlaştırma, interpolasyon, ateş, izleyici, render döngüsü
scripts/             build-mobile, make-icons, smoke-test, devshim (yalnızca offline test)
```

---

## 1. Ağ ve Multiplayer Mimarisi

**Otoriter sunucu + istemci tahmini (Valve/Source modeli):**

| Katman | Nasıl çalışır |
|---|---|
| **Input** | İstemci 60 Hz sabit adımla `{seq, mx, mz, yaw, pitch, buttons}` üretir, ~30 Hz paketler halinde gönderir. |
| **Tahmin** | İstemci aynı `stepPlayer()` fonksiyonunu (shared.js) yerelde çalıştırır → sıfır gecikmeli hareket. |
| **Uzlaştırma** | Her snapshot'ta sunucunun son onayladığı `seq` gelir; istemci sunucu durumuna döner, onaylanmamış input'ları tekrar oynatır, kalan küçük hatayı 12/s üstel yumuşatmayla eritir. Testte ölçülen maksimum sapma: **~1 mm**. |
| **Hız hilesi koruması** | Her oyuncunun gerçek zamana bağlı bir "input bütçesi" var; bütçeden fazla gelen input işlenmez. |
| **Interpolasyon** | Diğer oyuncular 100 ms geriden, iki snapshot arasında doğrusal (açılar için en kısa yol) interpolasyonla çizilir. |
| **Vuruş algılama** | İstemci sadece *bakış açısı + sekme indeksi + render zamanı* yollar. Sunucu saçılmayı **aynı tohumla** (`shotSeed(oyuncu, seq)`) yeniden hesaplar, kurbanları istemcinin gördüğü ana geri sarar (en fazla 300 ms, 1 sn pozisyon geçmişi), DDA voxel raycast + baş/gövde/bacak AABB testleri yapar. |
| **Doğrulama** | Atış hızı, mermi, şarjör, silah çekme süresi, sekme indeksi toleransı, açı sınırları, mesaj başına rate-limit, isim/oda kodu temizleme. |
| **Delip geçme** | Kırılabilir bloklar (sandık, tahta, kum torbası) silahın `penetration` değeri kadar delinir, her blokta hasar %50 düşer ve bloğa hasar verir. Beton/metal mermiyi durdurur. |
| **Oda sistemi** | Oda kodu ile özel oda veya hızlı eşleşme (en dolu uygun oda). Son insan çıkınca 15 sn sonra oda kapanır. Takım dolarsa bot otomatik çıkarılır. |

Snapshot'lar `volatile` gönderilir (geç kalan paket bekletilmez — UDP benzeri davranış). Dünya değişiklikleri (`blocks`) ve olaylar (kill, bomba, raunt) güvenilir kanaldan gider; odaya sonradan katılan oyuncuya sadece temel haritadan farklar (diff) yollanır.

## 2. Motor, Voxel Grafik ve Animasyon

- **Dünya:** 64×16×64 voxel, 16³ chunk'lar. Sadece görünen yüzler üretilir, köşe başı **ambient occlusion** + güneş gölgelemesi vertex rengine pişirilir; doku atlası çalışma anında piksel piksel üretilir (tuğla, sandık, tahta, kum torbası, metal…). Frustum culling, blok kırılınca sadece etkilenen chunk'lar yeniden örülür.
- **Tek draw-call karakterler:** Tüm karakterler, silahlar, parçacıklar, mermi izleri ve kurşun delikleri **instanced kutu** olarak tek seferde çizilir. Tipik kare: ~20 draw call.
- **Dinamik ışık:** Namlu ateşi ve patlama, en yakın 4 ışık olarak hem dünyayı hem modelleri aydınlatır.
- **Viewmodel animasyon katmanları** (hepsi matematiksel): çekme (ease-out-back), yürüme sallanması (8 figürü), nefes, fare gecikmeli sallanma (yay fiziği), sekme tepmesi (sönümlü yaylar), zıplama/iniş, eğilme, **şarjör değiştirme keyframe'leri** (eğ → şarjör düşer → yeni şarjör takılır → tokat → kurma kolu), bıçak savurma, keskin nişancı mekanizma çekme, namlu alevi.
- **Karakter animasyonu:** Yürüme döngüsü hıza bağlı, eğilme, kafa/kol nişan açısı, şarjör değişimi, bomba kurma pozu, ölüm düşüşü.

## 3. CS Tarzı Rekabetçi Döngü

- **Fazlar:** Isınma (16.000$, sınırsız yeniden doğma) → Hazırlık/Market (12 sn, hareket kilitli) → Raunt (1:55) → Raunt sonu (6 sn). **MR12**: 13 raunt alan kazanır, 12. raunttan sonra **devre arası** (taraf değişimi + ekonomi sıfırlanır). 12-12'de **MR3 uzatma**: 6 rauntluk bloklar, herkese $10.000, 3 rauntta taraf değişir, 16 (sonra 19, 22…) alan kazanır; 5 uzatma da berabere biterse maç berabere.
- **Ekonomi:** Başlangıç 800$, tavan 16.000$; kazanma 3250/3500$, art arda kaybetme bonusu 1400→3400$, bomba kurulduysa T'lere +800$, kurma/imha +300$, silaha göre öldürme ödülü (bıçak 1500$, SMG 600$, AWP benzeri 100$). Süre bittiğinde hayatta kalan T'ler kayıp bonusu alamaz.
- **Silahlar:** P-9 / P-12 (başlangıç tabancaları), HC-50, Viper SMG, Krait AR-7 (T), Sentinel M4 (CT), Longshot .338 (2 kademe dürbün), bıçak. Her birinin sabit **sekme deseni**, hareket/zıplama/eğilme saçılması, menzil düşüşü, zırh delme oranı vardır (Krait kasklıya tek kafa atar, Sentinel atmaz).
- **Ekipman:** Kevlar (650$), Kevlar+Kask (1000$ / zırh varsa 350$), İmha kiti (CT, süreyi 10→5 sn).
- **Bomba:** Raunt başında rastgele T'ye verilir; A/B bölgesinde E basılı tutularak 3.2 sn'de kurulur; 40 sn sayaç, hızlanan bip sesi; ölünce yere düşer ve T'ler üzerinden geçerek alır. Patlama yarıçap içindekileri öldürür ve kırılabilir blokları yok eder.
- **Kazanma koşulları:** Eliminasyon, bomba patlaması, imha, süre bitimi.
- **HUD:** Can/zırh/para, mermi, dinamik crosshair (saçılmayı gösterir), hitmarker (kafa vuruşu kırmızı), hasar yön oku, killfeed, takım canlı sayısı, bomba durumu, kurma/imha çubuğu, skor tablosu (Tab), market (B), takım/duraklat menüsü (M/Esc), sohbet (Y).

## 4. Performans ve Mağaza Yayını

### 60 FPS için uygulananlar / ipuçları
1. **Draw call bütçesi:** Dünya chunk başına 1, tüm dinamik objeler instancing ile 3 batch. Yeni efekt eklerken `BoxBatch`'e push et, ayrı mesh oluşturma.
2. **Çözünürlük ölçekleme:** Menüdeki *Grafik Kalitesi*: Düşük = 0.85× piksel oranı + kısa sis, Orta = mobilde 1.25×, Yüksek = MSAA. Mobil GPU'da darboğaz neredeyse her zaman doluluk oranıdır (fill-rate) — önce piksel oranını düşür.
3. **Sis = görüş mesafesi:** Uzak chunk'lar sisle kaybolur ve frustum culling ile atlanır.
4. **Çöp toplayıcıdan kaçın:** Sıcak döngülerde (render, fizik) obje üretme; bu projedeki batch'ler sabit `Float32Array` kullanır.
5. **Chunk yeniden örme kare başına sınırlı** (mobilde 2, PC'de 4) → blok kırılınca takılma olmaz.
6. **Ağ:** 30 Hz snapshot, sayılar 2-3 ondalığa yuvarlanır, `perMessageDeflate` kapalı (CPU tasarrufu), sadece WebSocket transport.
7. **Sunucu ölçekleme:** Oda başına tek `setInterval`; bir Node süreci rahatça 50+ oda taşır. Daha fazlası için `@socket.io/redis-adapter` + sticky session ile yatay ölçekle, oyuncuları bölgeye yakın sunucuya yönlendir (ping < 60 ms hedefle).
8. **Ölçüm:** Oyunda **F3** → FPS, ping, draw call, instance, üçgen sayısı.

### Sunucuyu yayına alma
```
PORT=3000 CORS_ORIGIN="https://oyun.alanadin.com" npm start   # bu site ve mobil uygulamalar zaten izinli
```
Önüne Nginx/Caddy ile **HTTPS + WSS** koy (iOS/Android sadece güvenli bağlantıya izin verir). `GET /health` izleme için hazır.

### Capacitor ile .apk / .aab / .ipa
```bash
npm install
npx cap add android            # bir kere
npx cap add ios                # bir kere (macOS + Xcode gerekir)
node scripts/build-mobile.js --server https://oyun.alanadin.com
npx cap sync
npx cap open android           # Android Studio → Build > Generate Signed Bundle (.aab)
npx cap open ios               # Xcode → Product > Archive → App Store Connect
```
Ek ayarlar:
- **Yatay ekran kilidi:** Android `AndroidManifest.xml` → activity'ye `android:screenOrientation="sensorLandscape"`; iOS `Info.plist` → `UISupportedInterfaceOrientations` sadece Landscape Left/Right.
- **Tam ekran / çentik:** CSS zaten `safe-area-inset` kullanıyor; iOS'ta `UIStatusBarHidden = YES`, `UIRequiresFullScreen = YES`.
- **İkonlar:** `python3 scripts/make-icons.py` (1024px dahil tüm boyutlar) → Android Studio *Image Asset* ve Xcode *AppIcon* içine aktar. İstersen `@capacitor/assets` ile otomatik üretebilirsin.
- **Google Play:** Hedef API seviyesi güncel olmalı, `.aab` yükle, *Data safety* formunda "oyuncu adı ve oyun içi sohbet" bildir, içerik derecelendirme anketinde *şiddet: gerçekçi olmayan / çizgi film tarzı* seç (genelde PEGI 12 / Teen).
- **App Store:** Çok oyunculu sohbet olduğu için Guideline 1.2 gereği **raporlama/engelleme** mekanizması ve kullanım şartları linki gerekir; yaş derecelendirmesinde "Sık/yoğun çizgi film şiddeti" işaretle. Sadece web sarmalayıcı gibi görünmemesi için (Guideline 4.2) yerel özellikler ekle: titreşim (`@capacitor/haptics` — vuruş/hasar), çevrimdışı botlu antrenman modu, push bildirimleri.

### ASO (Mağaza Optimizasyonu) stratejisi
- **İsim:** "BLOCK OPS: Taktik Nişancı 5v5" — ana anahtar kelime başlıkta. Alt başlık (iOS, 30 karakter): "Blok FPS · Bomba Kur & İmha Et".
- **Anahtar kelimeler (iOS 100 karakter):** `fps,nişancı,taktik,5v5,çok oyunculu,blok,voxel,online,silah,bomba,rekabet,shooter,pvp`
- **Açıklamanın ilk 3 satırı** (kesilmeden görünen kısım): değer önerisi + "telefonda 60 FPS" + "parçalanabilir dünya".
- **Görseller:** İlk 2 ekran görüntüsü aksiyon anı (namlu alevi, kırılan sandık), üzerinde 3-4 kelimelik başlık; 15-30 sn yatay **oynanış videosu** (ilk 3 saniye çatışma). Türkçe + İngilizce yerelleştir, en az TR/US/DE/BR mağazaları için ayrı görsel seti.
- **Dönüşüm:** Uygulama boyutu küçük olsun (bu proje motor dahil ~170 KB sıkıştırılmamış JS) — "küçük indirme" mobil FPS'te güçlü bir argüman, açıklamada belirt.
- **Puan:** Kazanılan maç sonrası (memnuniyet anında) `@capacitor-community/in-app-review` ile değerlendirme iste, kaybedince asla.
- **Ölçüm:** Play Console *Store listing experiments* ve App Store *Product Page Optimization* ile ikon/ilk görsel A/B testi; haftalık anahtar kelime sıralama takibi.

---

## 🎮 Arkadaşlarla oynama ve uygulama olarak kurma (hızlı rehber)

Oyun **gerçek multiplayer**: herkes aynı sunucuya bağlanır, aynı **oda kodunu** yazar ve aynı maçı oynar. Telefon ve PC aynı odada birlikte oynayabilir. Tek şart: herkesin o sunucuya ulaşabilmesi.

### Seçenek A — Aynı Wi-Fi (en hızlı deneme, 2 dakika)
1. Bilgisayarında `npm install` ve `npm start`.
2. Konsolda `Aynı Wi-Fi'deki arkadaşlar için: http://192.168.x.x:3000` satırı çıkar. Bu adresi arkadaşlarına ver.
3. Herkes **ODAYA GİR**'e basıp aynı oda kodunu yazar (ör. `EKIP1`).
> Not: Bu adres `http` olduğu için tarayıcıda oynanır ama ana ekrana "uygulama" olarak kurulamaz. Kurulum için B veya C.

### Seçenek B — Herkese açık HTTPS adresi (bu akşam göstermek için)
Bilgisayarın açıkken oyunu internete açar:
```
npm start
npx cloudflared tunnel --url http://localhost:3000
```
Çıkan `https://xxxx.trycloudflare.com` adresini arkadaşlarına at. Bu adres HTTPS olduğu için oyun **uygulama olarak kurulabilir**:
- **Android (Chrome):** Menüde **📲 UYGULAMA OLARAK YÜKLE** butonu çıkar → ana ekrana ikonlu, tam ekran, yatay uygulama olarak kurulur.
- **iPhone (Safari):** Paylaş (□↑) → **Ana Ekrana Ekle**. Menüde bu yönerge zaten gösteriliyor.
- **PC (Chrome/Edge):** Adres çubuğundaki "Yükle" ikonu veya menüdeki buton → ayrı pencerede masaüstü uygulaması.

### Seçenek C — Kalıcı sunucu (bilgisayarın kapalıyken de çalışır, ücretsiz)
1. Projeyi GitHub'a yükle.
2. [Render.com](https://render.com) → **New → Blueprint** → repoyu seç (`render.yaml` hazır). Birkaç dakikada `https://blockops-server.onrender.com` gibi bir adresin olur.
   (Alternatif: `Dockerfile` ile Railway, Fly.io veya herhangi bir VPS.)
3. Arkadaşların bu adresi açıp B'deki gibi uygulama olarak kurar.
> Ücretsiz Render planı 15 dk boşta kalınca uyur; ilk girişte ~30 sn uyanma süresi olabilir.

### Gerçek Android uygulaması (.apk) — Android Studio olmadan
1. Projeyi GitHub'a yükle (C'deki sunucuyu kurmuş ol).
2. GitHub → **Actions → Android APK → Run workflow** → sunucu adresini yaz.
3. ~5 dk sonra çıkan **BlockOps-apk** dosyasını indir, telefonlara at, kur ("bilinmeyen kaynaklara izin ver" demen gerekebilir).
Mağazaya çıkarmaya karar verirsen yukarıdaki **4. bölüm**deki imzalı `.aab` / Xcode adımlarını izle.

---

## 🛡 Yönetim sayfası ve ban
1. Render → servis → **Environment** → **Add Environment Variable**: `ADMIN_TOKEN` = kendin belirlediğin, en az 20 karakterli rastgele bir parola (kimseyle paylaşma). Kaydet; sunucu yeniden başlar.
2. `https://blockops-server-kz4j.onrender.com/admin` adresini aç, parolayı gir.
3. Şüpheli işaretleri ve raporlar listelenir; "banla" ile oyuncu kodunu forma taşı, süre seç, BANLA. Ban'ı aynı sayfadan kaldırabilirsin.
Otomatik işaretler bir kişinin bakması içindir: tek bir şanslı maç yanlış alarm verebilir.

## 📱 Google Play'e yükleme
1. Google Play Console'da geliştirici hesabı aç (tek seferlik 25 $), "Uygulama oluştur" de. Gizlilik politikası adresi: `https://blockops-server-kz4j.onrender.com/privacy.html`.
2. GitHub → **Actions** → **Android imza anahtarı oluştur** → Run workflow → kutuya `EVET` yaz. Bitince çıkan `BlockOps-imza-anahtari` dosyasını indir (1 gün saklanır) ve güvenli bir yere koy.
3. GitHub → **Settings → Secrets and variables → Actions → New repository secret**: indirdiğin `OKU-BENI.txt`'teki 4 değeri ekle (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`).
4. **Actions → Android Play sürümü → Run workflow.** Çıkan `BlockOps.aab` dosyasını Play Console → Sürüm → Dahili test'e yükle. Her yeni sürümde 4. adımı tekrarla (sürüm numarası kendiliğinden artar).
5. Play Console'da "Google Play uygulama imzalama"yı açık bırak: yükleme anahtarı kaybolursa Google'dan sıfırlama istenebilir.

## Kontroller
**PC (varsayılan — hepsi Kontroller sekmesinden değiştirilebilir):** WASD · Fare nişan/ateş · Sağ tık dürbün · Space zıpla · C/Ctrl eğil · Shift sessiz yürü · R şarjör · 1-3 silahlar · 4 bombalar · Q son silah · tekerlek silah değiştir · E kur/çöz/silah al · G silahı at · F incele · B market · Tab skor · M/Esc menü · Y/Enter sohbet · U takım sohbeti · V bas-konuş · N sonraki oyuncuyu izle · F3 performans.
**Mobil:** Sol yarı dinamik joystick (az itince sessiz yürür) · sağ yarı sürükle = bak · 🔥 basılı tutup sürükle = ateş ederken nişan al · ⤒ zıpla · ⤓ eğil (aç/kapa) · R · E (basılı tut) · ◎ dürbün · ⇄ silah · $ market · ☰ skor · ⏸ menü.

## Notlar
- `scripts/devshim/` sadece internet erişimi olmayan CI/test ortamları içindir (`BLOCKOPS_DEV_SHIM=1`); gerçek kurulumda Socket.io kullanılır.
- `BLOCKOPS_FAST=1` faz sürelerini kısaltır (test için).
