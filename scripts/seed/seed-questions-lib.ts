/**
 * Seed profil soruları: her seed'de TAM 4 soru, objektif doğru cevaplı, profiller arası benzersiz
 * (2026-12-02). Eskiler kişisel fikir sorusuydu ("Konser mi festival mi?") ve doğru cevabı
 * yalnız seed "biliyordu" — Eylül ölçümünde %95 çözülemiyordu.
 *
 * Yazma stratejisi: mevcut satır SİLİNMEZ (silme `quiz_answers` geçmişini CASCADE ile götürür);
 * aynı `order_num`'daki satır yerinde güncellenir (id korunur, istatistikler sıfırlanır), eksik
 * sıra eklenir, 4'ün üstündeki sıra silinir. Hedefle birebir aynı satıra dokunulmaz (idempotent).
 */
import { QUESTION_CATEGORIES, type QuestionCategory } from "../../src/constants/question-categories.js";

export interface HedefSoru {
  question_text: string;
  answers: [string, string, string, string];
  /** 1-4 */
  correct_answer: number;
  category: QuestionCategory;
  hint_text?: string | null;
}

export interface SeedSoruSeti {
  user_id: string;
  /** Okuma kolaylığı için; DB'ye yazılmaz. */
  name?: string;
  questions: HedefSoru[];
}

export interface MevcutSoru {
  id: string;
  user_id: string;
  order_num: number;
  question_text: string;
  answer_1: string; answer_2: string; answer_3: string; answer_4: string;
  correct_answer: number;
  category: string | null;
  hint_text: string | null;
}

export const SORU_SAYISI = 4;
export const SURE_SN = 30;

const ISTATISTIK_SIFIR = {
  stats_correct: 0, stats_wrong: 0, stats_copy_used: 0, stats_half_used: 0, stats_hint_used: 0,
  stats_time_extend_used: 0, stats_skip_used: 0, stats_total_time_spent: 0, stats_solve_count: 0,
  stats_green_earned: 0, stats_answer_1_count: 0, stats_answer_2_count: 0, stats_answer_3_count: 0,
  stats_answer_4_count: 0,
} as const;

/** Bir soruyu kıyas için normalize eder (boşluk + büyük/küçük harf). */
const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLocaleLowerCase("tr");

/** Veri dosyasının kurallarını denetler; hata listesi döner (boş = geçerli). */
export function dogrula(setler: readonly SeedSoruSeti[]): string[] {
  const hatalar: string[] = [];
  const gorulen = new Map<string, string>();
  const kullanicilar = new Set<string>();
  for (const set of setler) {
    const k = set.name ? `${set.name} (${set.user_id})` : set.user_id;
    if (kullanicilar.has(set.user_id)) hatalar.push(`${k}: aynı kullanıcı iki kez`);
    kullanicilar.add(set.user_id);
    if (set.questions.length !== SORU_SAYISI) hatalar.push(`${k}: ${set.questions.length} soru (tam ${SORU_SAYISI} olmalı)`);
    for (const [i, q] of set.questions.entries()) {
      const yer = `${k} #${i + 1}`;
      if (q.question_text.trim().length < 5 || q.question_text.length > 500) hatalar.push(`${yer}: soru metni 5-500`);
      if (q.answers.length !== 4) hatalar.push(`${yer}: 4 şık olmalı`);
      if (q.answers.some((a) => !a.trim() || a.length > 200)) hatalar.push(`${yer}: boş ya da 200+ şık`);
      if (new Set(q.answers.map(norm)).size !== q.answers.length) hatalar.push(`${yer}: tekrarlı şık`);
      if (!Number.isInteger(q.correct_answer) || q.correct_answer < 1 || q.correct_answer > 4) hatalar.push(`${yer}: doğru cevap 1-4`);
      if (!(QUESTION_CATEGORIES as readonly string[]).includes(q.category)) hatalar.push(`${yer}: bilinmeyen kategori ${q.category}`);
      if ((q.hint_text ?? "").length > 300) hatalar.push(`${yer}: ipucu 300+`);
      const n = norm(q.question_text);
      const onceki = gorulen.get(n);
      if (onceki) hatalar.push(`${yer}: soru tekrarı (${onceki} ile aynı)`);
      else gorulen.set(n, yer);
    }
  }
  return hatalar;
}

function satirAlanlari(q: HedefSoru) {
  return {
    question_text: q.question_text,
    answer_1: q.answers[0], answer_2: q.answers[1], answer_3: q.answers[2], answer_4: q.answers[3],
    correct_answer: q.correct_answer,
    category: q.category,
    hint_text: q.hint_text ?? null,
  };
}

function ayni(m: MevcutSoru, q: HedefSoru): boolean {
  const h = satirAlanlari(q);
  return m.question_text === h.question_text && m.answer_1 === h.answer_1 && m.answer_2 === h.answer_2
    && m.answer_3 === h.answer_3 && m.answer_4 === h.answer_4 && m.correct_answer === h.correct_answer
    && m.category === h.category && (m.hint_text ?? null) === h.hint_text;
}

export type Islem =
  | { tur: "guncelle"; id: string; user_id: string; order_num: number; alanlar: Record<string, unknown> }
  | { tur: "ekle"; user_id: string; order_num: number; alanlar: Record<string, unknown> }
  | { tur: "sil"; id: string; user_id: string; order_num: number };

/** Bir seed için mevcut satırlardan hedefe giden işlem listesi (aynıysa boş). */
export function planla(set: SeedSoruSeti, mevcut: readonly MevcutSoru[], locale = "tr"): Islem[] {
  const islemler: Islem[] = [];
  const sirada = new Map(mevcut.map((m) => [m.order_num, m]));
  set.questions.forEach((q, i) => {
    const order_num = i + 1;
    const m = sirada.get(order_num);
    const alanlar = { ...satirAlanlari(q), time_limit: SURE_SN, locale };
    if (!m) islemler.push({ tur: "ekle", user_id: set.user_id, order_num, alanlar: { ...alanlar, user_id: set.user_id, order_num } });
    else if (!ayni(m, q)) islemler.push({ tur: "guncelle", id: m.id, user_id: set.user_id, order_num, alanlar: { ...alanlar, ...ISTATISTIK_SIFIR } });
  });
  for (const m of mevcut) {
    if (m.order_num > set.questions.length) islemler.push({ tur: "sil", id: m.id, user_id: set.user_id, order_num: m.order_num });
  }
  return islemler;
}

/** `.in()` URL sınırı (416-id tuzağı): id listesini parçalara böler. */
export function parcala<T>(dizi: readonly T[], boyut = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < dizi.length; i += boyut) out.push(dizi.slice(i, i + boyut));
  return out;
}
