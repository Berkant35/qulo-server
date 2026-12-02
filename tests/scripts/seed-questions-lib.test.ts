import { describe, it, expect } from 'vitest';
import { dogrula, planla, parcala, type SeedSoruSeti, type MevcutSoru, type HedefSoru } from '../../scripts/seed/seed-questions-lib.js';

const soru = (n: number, over: Partial<HedefSoru> = {}): HedefSoru => ({
  question_text: `Soru numarası ${n} nedir?`, answers: ['A', 'B', 'C', 'D'], correct_answer: 2, category: 'general', ...over,
});
const set = (id: string, ofset = 0, over: Partial<SeedSoruSeti> = {}): SeedSoruSeti => ({
  user_id: id, questions: [1, 2, 3, 4].map((i) => soru(i + ofset)), ...over,
});
const mevcut = (id: string, order: number, q: HedefSoru, over: Partial<MevcutSoru> = {}): MevcutSoru => ({
  id: `${id}-q${order}`, user_id: id, order_num: order, question_text: q.question_text,
  answer_1: q.answers[0], answer_2: q.answers[1], answer_3: q.answers[2], answer_4: q.answers[3],
  correct_answer: q.correct_answer, category: q.category, hint_text: q.hint_text ?? null, ...over,
});

describe('dogrula', () => {
  it('gecerli iki set: hata yok', () => {
    expect(dogrula([set('u1'), set('u2', 10)])).toEqual([]);
  });

  it('tam 4 soru zorunlu', () => {
    expect(dogrula([{ user_id: 'u1', questions: [soru(1), soru(2), soru(3)] }])[0]).toMatch(/3 soru/);
  });

  it('profiller arasi soru tekrari yakalanir (bosluk/harf duyarsiz)', () => {
    const h = dogrula([set('u1'), set('u2', 0)]);
    expect(h.some((x) => x.includes('soru tekrarı'))).toBe(true);
  });

  it('tekrarli sik, gecersiz dogru cevap ve kategori yakalanir', () => {
    const h = dogrula([{ user_id: 'u1', questions: [
      soru(1, { answers: ['A', 'a', 'C', 'D'] }), soru(2, { correct_answer: 5 }),
      soru(3, { category: 'zodiac' as never }), soru(4),
    ] }]);
    expect(h.join('|')).toMatch(/tekrarlı şık/);
    expect(h.join('|')).toMatch(/doğru cevap 1-4/);
    expect(h.join('|')).toMatch(/bilinmeyen kategori/);
  });

  it('ayni kullanici iki kez yakalanir', () => {
    expect(dogrula([set('u1'), set('u1', 10)]).some((x) => x.includes('iki kez'))).toBe(true);
  });
});

describe('planla', () => {
  it('3 eski soru: 1-3 YERINDE guncellenir (id korunur, istatistik sifir), 4 eklenir — silme yok', () => {
    const s = set('u1');
    const eski = [1, 2, 3].map((o) => mevcut('u1', o, soru(100 + o)));
    const plan = planla(s, eski);
    expect(plan.filter((p) => p.tur === 'guncelle').map((p) => (p as { id: string }).id)).toEqual(['u1-q1', 'u1-q2', 'u1-q3']);
    expect(plan.filter((p) => p.tur === 'ekle')).toHaveLength(1);
    expect(plan.some((p) => p.tur === 'sil')).toBe(false);
    const g = plan[0] as { alanlar: Record<string, unknown> };
    expect(g.alanlar).toMatchObject({ stats_correct: 0, stats_wrong: 0, time_limit: 30, locale: 'tr' });
    const e = plan.find((p) => p.tur === 'ekle') as { alanlar: Record<string, unknown> };
    expect(e.alanlar).toMatchObject({ user_id: 'u1', order_num: 4, answer_2: 'B', correct_answer: 2 });
  });

  it('idempotent: hedefle ayni satirlara dokunmaz', () => {
    const s = set('u1');
    const zaten = s.questions.map((q, i) => mevcut('u1', i + 1, q));
    expect(planla(s, zaten)).toEqual([]);
  });

  it('4 ustundeki fazla soru silinir', () => {
    const s = set('u1');
    const zaten = [...s.questions.map((q, i) => mevcut('u1', i + 1, q)), mevcut('u1', 5, soru(99))];
    expect(planla(s, zaten)).toEqual([{ tur: 'sil', id: 'u1-q5', user_id: 'u1', order_num: 5 }]);
  });
});

describe('parcala', () => {
  it('250 id -> 100/100/50 (in() URL siniri)', () => {
    expect(parcala(Array.from({ length: 250 }, (_, i) => i)).map((p) => p.length)).toEqual([100, 100, 50]);
  });
});
