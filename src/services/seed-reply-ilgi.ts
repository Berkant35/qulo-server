import { createHash } from 'node:crypto';

/**
 * Seed'in bir sohbete ne kadar "ilgi" gosterecegi (2026-12-02). Kullanici geri bildirimi:
 * "hepsi hemen cevap veriyor... Turk kizi 2-3 mesaj atar salar". Canli olcum (son 7 gun):
 * 37 sohbetin 37'sine cevap (%100), sohbet basina ort. 5,1 seed mesaji (en cok 13).
 *
 * Model: her seed'in kalici bir ilgi seviyesi var (seed basina), her eslesmenin de bu
 * seviyeden cekilmis bir mesaj BUTCESI (seed+eslesme basina, 0-3). Butce dolunca seed o
 * sohbete bir daha yazmaz — gorulde birakir. Butce 0 = hic cevap vermez.
 * Ikisi de hash'ten: tarama her 10 sn'de calisir, ayni eslesme her tikte ayni karari almali.
 */
export type IlgiSeviyesi = 'soguk' | 'olculu' | 'ilgili';

/** Seed dagilimi: ~1/3 soguk, ~1/2 olculu, ~1/6 ilgili. */
const SEVIYE_HAVUZU: readonly IlgiSeviyesi[] = ['soguk', 'soguk', 'olculu', 'olculu', 'olculu', 'ilgili'];

/**
 * Seviye basina butce havuzu (esit olasilikli). Beklenen: soguk 0,67 mesaj (%50 hic cevap
 * yok), olculu 1,5 (%17 hic), ilgili 2,3. Genel: ~%25 sohbete hic cevap yok, ort. ~1,4 mesaj.
 */
const BUTCE_HAVUZU: Readonly<Record<IlgiSeviyesi, readonly number[]>> = {
  soguk: [0, 0, 0, 1, 1, 2],
  olculu: [0, 1, 1, 2, 2, 3],
  ilgili: [1, 2, 2, 3, 3, 3],
};

/** Bir sohbette seed'in yazabilecegi mesajin mutlak tavani (soru karti dahil). */
export const SOHBET_MESAJ_TAVANI = 3;

/** Butce doldugunda kuyruga yazilan iptal sebebi (soguma penceresinde ayni tetikleyici donmez). */
export const ILGI_BITTI = 'ilgi_bitti';

function kova(anahtar: string, n: number): number {
  const h = createHash('sha1').update(anahtar).digest('hex');
  return parseInt(h.slice(0, 8), 16) % n;
}

export function ilgiSeviyesiFor(seedId: string): IlgiSeviyesi {
  return SEVIYE_HAVUZU[kova(`${seedId}:ilgi`, SEVIYE_HAVUZU.length)]!;
}

/** Seed'in bu eslesmede yazabilecegi toplam mesaj (0..SOHBET_MESAJ_TAVANI). */
export function sohbetButcesi(seedId: string, matchId: string): number {
  const havuz = BUTCE_HAVUZU[ilgiSeviyesiFor(seedId)];
  return Math.min(havuz[kova(`${seedId}:${matchId}:butce`, havuz.length)]!, SOHBET_MESAJ_TAVANI);
}

/** Seed bu sohbette bir mesaj daha yazabilir mi (soru karti da bir mesajdir). */
export function yazmayaDevam(seedMesajSayisi: number, butce: number): boolean {
  return seedMesajSayisi < Math.min(butce, SOHBET_MESAJ_TAVANI);
}
