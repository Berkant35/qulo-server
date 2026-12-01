import { TtlCache } from "../utils/ttl-cache.js";

/**
 * Backoffice formlari icin tek-sefer calistirma (idempotency).
 *
 * Neden: `/admin/users/:id/send-notification` cift gonderimde ~220 ms arayla iki POST aldi ve
 * ayni kullaniciya iki bildirim satiri yazdi (2026-12-01). CSRF jetonu her POST'ta yenilenir ama
 * oturum ilk istek bitmeden kaydedilmedigi icin ikinci istek de eski jetonla gecti.
 *
 * Form her render'da yeni bir `submit_nonce` tasir; ayni anahtarla gelen ikinci istek isi tekrar
 * calistirmaz, ilk istegin sonucunu (bitmemisse bekleyerek) paylasir. `get` + `set` senkron
 * oldugundan ayni surecteki eszamanli istekler arasinda yaris yoktur (Railway tek replika,
 * bkz. TtlCache). Promise `getOrLoad` ile degil dogrudan yazilir: bekleyen ilk istek de gorulmeli.
 */
const inflight = new TtlCache<string, Promise<unknown>>(10 * 60 * 1000, 1_000);

/** `key` ile ilk cagri `fn`'i calistirir; TTL icindeki tekrarlar ayni sonucu (ya da hatayi) alir. */
export function runOnce<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const promise = fn();
  inflight.set(key, promise);
  return promise;
}
