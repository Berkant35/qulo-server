// Mobil kaynak (SALT OKUNUR, 2026-12-01'de buradan çıkarıldı):
//   ~/.superpowers/sdd/2026-11-17-surum-2-2-0/qulov2-wt/lib/core/services/deep_link_parser.dart
//     (_profileTabs, /chat/:id, /matches, /discover, /analytics, resolveNavType: chat + profile-detail push)
//   ~/.superpowers/sdd/2026-11-17-surum-2-2-0/qulov2-wt/lib/core/navigation/navigation_service.dart
//     handleDeepLink(): push'un action_url'i DeepLinkParser.parse'tan GEÇMEZ, doğrudan go_router'a
//     (`_router.go/push(uri)`) verilir → geçerli hedef = lib/routing/app_routes.dart'taki gerçek rota.
//     Bu yüzden `/profile/<userId>` (parser'ın web linki eşlemesi) push için GEÇERSİZ; `/profile-detail/<id>` kullanılır.
//
// Sözleşme: sunucunun ürettiği her bildirim action_url'i aşağıdaki desenlerden birine uymalı.
// Mobilde karşılığı olmayan yeni bir action_url eklenirse bu test kırmızıya döner — önce mobil rotayı
// ekle (ve buradaki listeyi mobil dosyadan güncelle), sonra sunucuyu.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { notificationConfigActionUrls } from '../../src/services/notification.service.js';

const ID = '[A-Za-z0-9_-]+';
const PROFILE_TABS = [
  'edit', 'questions', 'diamonds', 'passport', 'exchange', 'subscription',
  'performance', 'settings', 'notifications', 'market', 'gift-cards',
];

const MOBILE_SUPPORTED: RegExp[] = [
  /^\/matches$/,
  /^\/discover$/,
  /^\/analytics$/,
  /^\/profile$/,
  new RegExp(`^/profile/(${PROFILE_TABS.join('|')})$`),
  /^\/profile\/questions\/analytics$/,
  new RegExp(`^/chat/${ID}$`),
  new RegExp(`^/profile-detail/${ID}$`),
];

const isSupported = (url: string) => MOBILE_SUPPORTED.some((re) => re.test(url));

const SRC = join(process.cwd(), 'src');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : tsFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

/**
 * Kaynakta `actionUrl: <ifade>` özelliklerindeki '/...' literal'leri (tek/çift tırnak ve template).
 * Karar başına üretilen url'ler (rules.ts match(), sohbet/medya push'ları) çalışma anında oluşur;
 * hepsini çağırmak yerine kaynağı tarıyoruz. Literal olmayan geçişler (`campaign.action_url`,
 * admin formu) veri/girdidir, burada değil — yazılırken doğrulanır.
 * Template parçaları (`${...}`) örnek bir kimlikle doldurulur.
 */
function scanSourceActionUrls(): Array<{ url: string; where: string }> {
  const found: Array<{ url: string; where: string }> = [];
  for (const file of tsFiles(SRC)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const prop = line.match(/\bactionUrl\??\s*:\s*(.+)$/);
      if (!prop) return;
      for (const lit of prop[1]!.matchAll(/(['"`])(\/[^'"`]*)\1/g)) {
        found.push({ url: lit[2]!.replace(/\$\{[^}]*\}/g, 'abc-123_X'), where: `${relative(process.cwd(), file)}:${i + 1}` });
      }
    });
  }
  return found;
}

describe('bildirim action_url sözleşmesi (sunucu → mobil go_router)', () => {
  it('desen listesi kör değil: bilinen geçersizleri reddeder', () => {
    for (const bad of ['/profile/abc-uuid', '/foo', '/chat', '/chat/a/b', '/matches/x', 'https://quloapp.com/matches', '/chat/../x']) {
      expect(isSupported(bad), bad).toBe(false);
    }
  });

  it('NOTIFICATION_CONFIG varsayılanları mobilde karşılıklı', () => {
    const urls = notificationConfigActionUrls();
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(isSupported(url), url).toBe(true);
  });

  it('kaynaktaki tüm actionUrl literal\'leri (motor kuralları, sohbet/medya push, haftalık rapor, test push) mobilde karşılıklı', () => {
    const found = scanSourceActionUrls();
    // Tarayıcı sessizce boş dönmesin: bilinen üreticiler bulunmalı.
    const urls = new Set(found.map((f) => f.url));
    for (const known of ['/matches', '/discover', '/chat/abc-123_X', '/profile-detail/abc-123_X', '/profile/questions/analytics']) {
      expect(urls, `tarayıcı ${known} bulamadı`).toContain(known);
    }
    const unsupported = found.filter((f) => !isSupported(f.url));
    expect(unsupported, 'mobilde karşılığı olmayan action_url').toEqual([]);
  });
});
