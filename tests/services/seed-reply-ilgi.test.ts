import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  ilgiSeviyesiFor, sohbetButcesi, yazmayaDevam, SOHBET_MESAJ_TAVANI,
} from '../../src/services/seed-reply-ilgi.js';

/** Kararli sahte id'ler: dagilim testleri her kosuda ayni sonucu versin. */
const id = (i: number, on = 'a') => `${on}${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`;

describe('ilgi butcesi (seed+eslesme basina 0-3 mesaj)', () => {
  it('butce her zaman 0..3 araliginda', () => {
    for (let i = 0; i < 2000; i += 1) {
      const b = sohbetButcesi(randomUUID(), randomUUID());
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThanOrEqual(SOHBET_MESAJ_TAVANI);
    }
  });

  it('deterministik: ayni seed+eslesme her tikte ayni butce', () => {
    expect(sohbetButcesi(id(1), id(2, 'b'))).toBe(sohbetButcesi(id(1), id(2, 'b')));
    expect(ilgiSeviyesiFor(id(7))).toBe(ilgiSeviyesiFor(id(7)));
  });

  it('dagilim: herkes ayni degil — hic cevap vermeyen, 1 mesajda kesen ve 3e cikan var', () => {
    const sayac = [0, 0, 0, 0];
    const N = 6000;
    for (let i = 0; i < N; i += 1) sayac[sohbetButcesi(id(i % 60), id(i, 'b'))]! += 1;
    const oran = sayac.map((n) => n / N);
    // Beklenen ~%25 sifir, ort ~1,4; genis tolerans (60 seed ornegi).
    expect(oran[0]).toBeGreaterThan(0.12);
    expect(oran[0]).toBeLessThan(0.4);
    expect(oran[1]).toBeGreaterThan(0.15);
    expect(oran[3]).toBeGreaterThan(0.05);
    const ort = sayac.reduce((t, n, b) => t + n * b, 0) / N;
    expect(ort).toBeGreaterThan(1);
    expect(ort).toBeLessThan(2);
  });

  it('seviye dagilimi: soguk, olculu ve ilgili seed hepsi var', () => {
    const seviyeler = new Set(Array.from({ length: 200 }, (_, i) => ilgiSeviyesiFor(id(i))));
    expect(seviyeler).toEqual(new Set(['soguk', 'olculu', 'ilgili']));
  });
});

describe('yazmayaDevam', () => {
  it('butce dolunca durur', () => {
    expect(yazmayaDevam(0, 2)).toBe(true);
    expect(yazmayaDevam(1, 2)).toBe(true);
    expect(yazmayaDevam(2, 2)).toBe(false);
  });

  it('butce 0: hic yazmaz', () => {
    expect(yazmayaDevam(0, 0)).toBe(false);
  });

  it('mutlak tavan 3: butce bozuk gelse de 3 mesajdan sonra susar', () => {
    expect(yazmayaDevam(3, 99)).toBe(false);
    expect(yazmayaDevam(13, 3)).toBe(false);
  });
});
