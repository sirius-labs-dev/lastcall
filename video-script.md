# Lastcall: ekran kaydı senaryosu (yaklaşık 1:45)

Sahne yönergeleri Türkçe, seslendirme / altyazı satırları İngilizce. Seslendirme yapılmayacaksa
İngilizce satırlar altyazı olarak eklenir. Düğme ve bölüm adları kayıt anında ekranda görünenle
aynı olmalı; arayüzde bir etiket farklıysa ekrandakini esas al.

Canlı demo: https://lastcall-perps.vercel.app

---

## Sahne 1 — Açılış (0:00–0:12)

**Ekran:** Sayfanın en üstü. Hero başlığı "Liquidations that can't be late." ve hemen altında
canlı tasfiye haritası görünsün. İmleç hareketsiz, 2 saniye bekle.

**EN:**
> Perps keepers find liquidations by scanning every open position off-chain.
> When the market moves fast, that scan is late, and late liquidations become bad debt.
> Lastcall keeps the liquidation queue on-chain, already sorted.

## Sahne 2 — Harita (0:12–0:30)

**Ekran:** İmleci haritanın üzerinde yavaşça gezdir: önce soldaki yeşil long çubukları, sonra
sağdaki pembe short çubukları, en son ortadaki amber mark fiyat çizgisi. Bir çubuğun üzerinde
dur ki okuma satırı ("fiyat X'e gelirse şu kadar pozisyon") görünsün.

**EN:**
> This is a devnet market, seeded with real Jupiter Perps positions replayed at reduced size.
> Every bar is a position at its liquidation price:
> longs in green below the price, shorts in pink above it. The amber line is the mark price.
> This map is not computed by an indexer. It is a B+ tree on Solana, sorted by liquidation
> price, read straight from its accounts.

## Sahne 2b — Gerçek pozisyonlar (isteğe bağlı, yaklaşık 8 sn)

**Ekran:** Haritanın üstündeki "Real positions · mainnet snapshot" sekmesine bas. Kaynak, slot ve
okuma zamanı satırını imleçle göster, 2 saniye bekle, sonra "Lastcall book · live on devnet"
sekmesine geri dön.

**EN:**
> For scale, this is the same map drawn from real open SOL positions on Jupiter Perps, read from
> mainnet accounts. It is a read-only snapshot with approximate liquidation prices. Everything
> that gets liquidated in this video happens in the devnet book.

## Sahne 3 — Fiyatı düşür, tasfiye (0:30–0:55)

**Ekran:** Keeper'ın açık olduğunu göster (arayüzde anahtar varsa "On"; imleçle işaret et).
Sonra "Crash SOL −5%" düğmesine bas. Mark çizgisi sola süzülsün, geçtiği çubuklar amber olsun; keeper işlemi onaylanınca
çubuklar patlasın ve "+ödül SOL" yazısı uçsun. Akışa düşen yeni satırları ve zincirdeki
sayaçların (liquidated / keeper earned / insurance) arttığını göster. Gerekirse "−3%" ile bir kez daha bas.

**EN:**
> Each price button is a real transaction that updates the price account.
> I drop the price five percent. The positions the line crossed were already the first
> entries of the tree, so the demo keeper, a few lines of code with no indexer behind it,
> reads them in two RPC calls and sends one liquidate transaction.
> The program re-checks every position against the price, removes the ones that crossed,
> pays the keeper, and sends the rest to the insurance account.

## Sahne 4 — Explorer'da kanıt (0:55–1:10)

**Ekran:** Akıştaki son tasfiye satırının "tx" linkine tıkla. Solana Explorer (devnet) yeni
sekmede açılsın. Sırayla göster: "Success" durumu, slot numarası, program adresi
(4UVa…2Btu), ve program log satırı ("lastcall: liquidated … at mark …, keeper reward …").
Sonra demo sekmesine geri dön.

**EN:**
> Here is that liquidation on Solana Explorer: one transaction, the positions it removed,
> and the reward the keeper earned.
> Liquidate is permissionless. If nothing has crossed the price, the program rejects the call,
> so a keeper cannot liquidate a healthy position.

## Sahne 5 — Ağaç ve paralel yazma (1:10–1:30)

**Ekran:** Aşağı kaydır, B+ ağacı görünümünü göster (yaprak hesapları, her birinde 8 hücre).
"Open 6 positions at once" düğmesine bas. Yaprakların yanıp sönmesini bekle: yaprağını tek
başına yazanlar mavi (paralel), aynı yaprağa düşenler ya da yaprağı bölenler amber (sıraya
girer). Düğmenin altındaki özet satırını ("… wrote different leaves with no shared lock · slot …")
imleçle göster.

**EN:**
> Why Solana, and why Torna. Every leaf of the tree is its own account, and collateral sits
> in a per-owner margin account, not a shared vault.
> I send six opens from six traders at the same moment. The ones that land in different
> leaves write different accounts, so they do not block each other. Blue means parallel.
> Amber means two positions hit the same leaf and took turns.

## Sahne 6 — Dürüst sınırlar ve bu hafta yapılan (1:30–1:45)

**Ekran:** Sayfanın en altına kaydır, dürüst sınırlar paragrafını göster. Sonra en üste dön,
"Reset to $60.49 and refill" düğmesine bas ve hero başlığıyla bitir.

**EN:**
> What this is, plainly: a liquidation engine an exchange can plug in, not an exchange.
> It runs on devnet, and the price comes from a demo account. Reading Pyth is the next step.
> The Torna tree engine existed before the hackathon and is used as an open-source dependency.
> The Lastcall program, client, keeper and this page were built this week.

---

## Kayıt öncesi kontrol listesi

1. Sayfayı aç, haritanın yüklendiğini ve "live on devnet" göstergesini doğrula.
2. "Reset to $60.49 and refill" düğmesine bas; mark fiyatı $60.49 olsun.
3. Keeper açık olsun (arayüzde anahtar varsa "On").
4. Defter seyrekse "Open 6 positions at once" düğmesine birkaç kez bas; mark çizgisinin soluna yakın
   (−1% ile −5% arası) yeşil çubuklar olduğundan emin ol. Yoksa tasfiye sahnesi boş geçer.
5. Akışta eski satır kalmasın diye kayıttan hemen önce sayfayı yenile (akış sekmeye özeldir,
   zincirdeki sayaçlar kalır).
6. Tarayıcı penceresi 1440×900 civarı, yakınlaştırma %100, yer imleri çubuğu ve diğer sekmeler
   kapalı.
7. Explorer sekmesi önceden açılmasın; Sahne 4'te linke tıklanarak açılsın. Explorer'da küme
   "Devnet" olarak görünmeli (linkler `?cluster=devnet` ile gelir).
8. Devnet yavaşsa bir işlem birkaç saniye sürebilir; düğmeye bir kez bas ve bekle, üst üste
   basma. Fiyat ve "Open 6 positions" düğmelerinde birkaç saniyelik bekleme süresi var; tek
   basış fiyatı en fazla %5 oynatır ve fiyat $45.37 ile $75.61 arasında kalır.
9. Kayıt bitince fiyatı tekrar "Reset to $60.49 and refill" ile geri al (tasfiye edilen snapshot pozisyonları geri açılır; iki Reset arasında en az 1 dakika bırak).

## Sürelere sığmazsa

Sahne 5 kısaltılabilir (yalnızca "Open 6 positions at once" ve tek cümle). Sahne 2b atlanabilir. Sahne 3 ve 4 kesilmemeli:
ürünün kanıtı o iki sahne.
