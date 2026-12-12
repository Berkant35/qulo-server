# qulo-server — Kurallar

Root `CLAUDE.md` ("Test Disiplini") ve `tasks/test-cases.md` bu repo için de geçerlidir.
Burada sadece server'a özgü kısım var.

## Komutlar
- **Dev**: `npm run dev` (tsx watch) — **cron'lar çalışmaz** (yalnız `NODE_ENV=production`).
  Yerel sunucu prod Supabase'e bağlı; kapısız her yerel sunucu ikinci bir prod cron çalıştırıcısıydı
  (2026-09-27: 24 saatteki 678 bin isteğin yarısı). Tek bir cron'u denemek için `/admin/crons`'tan
  yalnız o işi başlat; `CRON_ENABLED=true` ON işin hepsini prod DB'ye karşı açar (çift push/ban).
- **Deploy (Railway)**: `railway.json` `healthcheckPath: /health` — yeni sürüm `/health` 2xx dönene kadar
  (varsayılan 300 sn) aktif olmaz; açılışta çöken sürüm (ör. env parse hatası → `process.exit(1)`) hiç
  devreye girmez, ÖNCEKİ sürüm hizmete devam eder ve deploy "failed" görünür → `railway logs --build`.
  Kontrol yalnız deploy anında; `/health` DB'ye bakmaz (Supabase kesintisi deploy'u düşürmesin).
- **SQL sınaması**: `npx tsx scripts/sql-checks/<fonksiyon>.ts` (`seed-reply-candidates`,
  `match-list-summaries`) → çıktıyı Supabase SQL editor / MCP `execute_sql` ile çalıştır; geri alınan
  işlemde senaryolar (fonksiyon değişince). Ortak parça `scripts/sql-checks/ortak.ts`.
- **Maliyet**: yeni cron/yoklama, sık uç nokta, upload ya da realtime yazarken
  `.claude/skills/businessCaseSkills/supabase-cost-guard.md` (tik başı istek × günlük tik × ~2,5 KB log).
  Süreç içi önbellek `src/utils/ttl-cache.ts`; yüklenen görsel `src/utils/image-normalize.ts` ile JPEG'e
  (sharp, native — açılışta yüklenemezse deploy healthcheck'te düşer, eski sürüm hizmete devam eder).
- **Test**: `npx vitest run` | tek dosya: `npx vitest run tests/services/x.test.ts`
- **Typecheck**: `npx tsc -p tsconfig.test.json` (`tests/` dahil)
- **Build**: `npm run build`

`tsconfig.json` build içindir, `rootDir: src` olduğu için `tests/` klasörünü kapsamaz.
Tip kontrolü için **her zaman** `tsconfig.test.json` kullan, yoksa test kodundaki
tip hataları görünmez (vitest esbuild ile transpile eder, tip kontrolü yapmaz).

## Test konumu
- **Tüm testler `tests/` altında** — `tests/services/`, `tests/routes/`, `tests/admin/`, `tests/validators/`…
- `src/` altına test koyma: `tsconfig.json` (build) `src/**/__tests__/**`, `*.test.ts`, `*.spec.ts` dışlar,
  `tests/config/build-tsconfig.test.ts` bunu bekler. Eski `src/__tests__` 2026-12-12'de `tests/`'e taşındı
  (oradaki test kodu derlenip `dist/` ile Railway'e gidiyordu).
- Yardımcılar: `tests/helpers/`

## Supabase test double — `tests/helpers/fake-supabase.ts`

Servislerin ~%90'ı `config/supabase`'i doğrudan import ediyor (DI yok). Bu yüzden
**cevap script'leyen mock yazma** — helper bellek içi bir tablo deposu modelliyor:

```ts
const fake = createFakeSupabase({ users: [{ id: 'u1', green_diamonds: 30 }] });
vi.doMock('../../src/config/supabase.js', () => ({ supabase: fake.client }));
const { diamondService } = await import('../../src/services/diamond.service.js');

await diamondService.spendGreen('u1', 30, 'test');
expect(fake.table('users')[0].green_diamonds).toBe(0);
```

- `beforeEach(() => vi.resetModules())` **zorunlu** — servisler singleton, bazıları
  (örn. `economyConfigService`) 5 dk cache tutuyor.
- Servis `import` **dinamik** olmalı (`await import`), `doMock`'tan sonra.
- Config gerektiren servisler için `tests/helpers/economy-config.fixture.ts` ile
  `economy_config_versions` tablosunu seed et — gerçek zod parse'ı çalışsın.
- Helper zincirde eksik bir operasyon varsa **helper'a ekle**, dosyaya özel mock yazma.

### Hata dallarını test etme
```ts
// Sadece 2. users.update patlasın (1.'si başarılı olsun) — çok adımlı akışın ortası:
{ failOn: [{ table: 'users', op: 'update', failAfter: 1 }] }
```
Tüm operasyonu birden bozarsan akış erken patlar ve test **asıl iddiayı doğrulamaz**.

## Bilinen davranış: harcama akışları atomik değil
`exchange.convertGreenToPurple` ve `buyPower` çok adımlı ve transaction'sız —
ara adım patlarsa elmas gider, karşılığı gelmez. `tests/services/exchange.service.test.ts`
içindeki "atomiklik sınırı" testleri bunu **donduruyor, düzeltmiyor**.
Postgres fonksiyonuna alınırsa (desen: `migration 037 quiz_session_mark_power`)
o testler güncellenmelidir.

## Review
Feature/bugfix sonrası, commit öncesi `/server-review` skill'i çalıştırılır (SOLID + security).

## Moderasyon / ban koduna dokununca
`src/services/photo-moderation.service.ts`, `ban.service.ts`, `cron/photo-moderation.cron.ts`,
`routes/ban-appeal.routes.ts`, `nim.service.ts` (vision) değişirse `tasks/test-cases.md`
"Fotoğraf moderasyonu + ban + itiraz" bölümündeki **karar tablosu + kontrol listesi** uygulanır:
önce ilgili satırın testi kırmızı, sonra kod, sonra tam suite, push sonrası canlı SQL/log doğrulaması.
