import { supabase } from "../config/supabase.js";
import { resolveLocale } from '../utils/locales.js';
import { selectQuizQuestions } from "../utils/quiz-question-set.js";
import { ORACLE_DEFAULT_ACCURACY } from "../constants/oracle.js";
import { Errors } from "../utils/errors.js";
import { calculatePowerCost, calculateGreenReward, shuffleArray, pickOracleSuggestion, powerReward } from "../utils/math.js";
import { diamondService } from "./diamond.service.js";
import { exchangeService } from "./exchange.service.js";
import { economyConfigService } from "./economy-config.service.js";
import { evaluateRetry, LOCKED_VERDICTS, quizRetryService } from "./quiz-retry.service.js";
import { NotificationService } from "./notification.service.js";
import { matchEmailService } from "./match-email.service.js";
import { userLanguageService } from "./user-language.service.js";
import { quizSecondChanceService, FREE_SECOND_CHANCE } from "./quiz-second-chance.service.js";
import { clampTimeSpent, DEFAULT_QUESTION_SECONDS, mediaExtraSeconds, quizDeadlineService, remainingSeconds, visiblePowers } from "./quiz-deadline.service.js";
import {
  questionMediaService,
  solverVisibleMedia,
  type QuestionMediaColumns,
  type SolverQuestionMedia,
} from "./question-media.service.js";
import type { PowerName } from "../types/index.js";
import { pairCompatibilityService } from "./pair-compatibility.service.js";
import { servedGate } from "./served-gate.service.js";

/** questions.answer_1..answer_4 — cevap indeksleri 1 tabanli. */
const QUIZ_ANSWER_INDICES: readonly number[] = [1, 2, 3, 4];

/**
 * `getCurrentQuestion` kolonlari. Medya kapaliyken sorgu medya oncesiyle AYNI; 084 kolonlari yalniz
 * medya kapisi acikken okunur. Iki tam literal + iki ayri cagri (`loadCurrentQuestion`): literal
 * birlesimi ya da genis `string` supabase-js'in tip duzeyi select ayristiricisini bozuyor.
 */
const CURRENT_QUESTION_COLUMNS = "id, order_num, question_text, answer_1, answer_2, answer_3, answer_4, hint_text, time_limit, locale";
const CURRENT_QUESTION_MEDIA_COLUMNS = "id, order_num, question_text, answer_1, answer_2, answer_3, answer_4, hint_text, time_limit, locale, voice_path, voice_duration_ms, image_path, image_status";

/** Medya acikken soru yanitina eklenen alanlar (2.0.18+101). */
type CurrentQuestionMedia = SolverQuestionMedia & { media_extra_seconds: number };

interface SessionRow {
  id: string;
  solver_id: string;
  target_id: string;
  status: string;
  started_at?: string;
  current_q: number;
  total_questions: number;
  expires_at: string;
  completed_at: string | null;
  question_ids: string[] | null;
  current_q_powers: string[] | null;
  /** Su anki soruda HALF'in eledigi indeksler; `current_q_powers` ile birlikte sifirlanir. */
  current_q_eliminated: number[] | null;
  /** Su anki soruda ORACLE'in onerdigi indeks; HALF bunu elemez. Soru gecisinde sifirlanir. */
  current_q_oracle: number | null;
}

/** Oturuma ozel efektif guc fiyatlari — soru sayisi carpani uygulanmis hali. */
export interface SessionPowerCost {
  purple: number;
  green: number;
}

interface QuestionRow {
  id: string;
  user_id: string;
  order_num: number;
  question_text: string;
  correct_answer: number;
  answer_1: string;
  answer_2: string;
  answer_3: string;
  answer_4: string;
  hint_text: string | null;
  stats_correct: number;
  stats_wrong: number;
  locale?: string;
}

interface PowerRow {
  id: string;
  name: string;
  base_cost: number;
  is_active: boolean;
}

export class QuizService {
  /**
   * Oturumun efektif guc fiyatlari — TEK DOGRU KAYNAK.
   *
   * Hem ucretlendirme (answerQuestion, rescueWithSkip) hem de client'a gonderilen
   * fiyat listesi buradan uretilir. Daha once client carpani hic uygulamiyordu
   * (2 soruluk quizde 2x yuksek gosteriyordu) ve rescue `powers.base_cost`, normal
   * kullanim `config.powerCosts` okuyordu — iki ayri drift kaynagi kapatildi.
   */
  private async sessionPowerCosts(totalQuestions: number): Promise<Record<string, SessionPowerCost>> {
    return (await this.sessionPowerPricing(totalQuestions)).costs;
  }

  /**
   * Fiyat listesi + ödül bölme oranı TEK config okumasından: ücretlendirme ve ödül aynı config
   * sürümünü görür (eskiden oran ikinci kez okunuyordu — arada sürüm değişirse ayrışabilirdi).
   */
  private async sessionPowerPricing(
    totalQuestions: number,
  ): Promise<{ costs: Record<string, SessionPowerCost>; ratio: number }> {
    const config = await economyConfigService.getConfig();
    const multipliers = config.core.questionCountMultipliers;
    const ratio = config.core.greenDiamondRewardRatio;

    const costs: Record<string, SessionPowerCost> = {};
    for (const [name, entry] of Object.entries(config.powerCosts)) {
      const purple = calculatePowerCost(entry.purpleCost, totalQuestions, multipliers);
      costs[name] = { purple, green: calculateGreenReward(purple, ratio) };
    }
    return { costs, ratio };
  }

  /**
   * Gucu su anki soruya ATOMIK olarak isaretle — ucretlendirmeden ONCE.
   *
   * Envanter kapisi kalkinca (guc butonlari artik dogrudan elmastan dusuyor) ayni
   * guce tekrar basmak tekrar ucret aliyordu; hicbir katmanda kayit yoktu.
   *
   * Once-oku-sonra-yaz YETMEZ: iki es zamanli istek ikisi de bos gorup ikisi de
   * ucret alabilir. `.not(..., "cs", ...)` (contains) kosulu ayni gucun ikinci kez
   * eklenmesini veritabani seviyesinde imkansiz kilar — guncellenen satir donmezse
   * yarisi kaybettik demektir.
   *
   * Isaretleme ucretten ONCE yapilir; ucret basarisiz olursa `unmarkPowerUsed` ile
   * geri alinir. Boylece en kotu senaryo "ucret alindi ama isaretlenmedi" degil,
   * "isaretlendi ama ucret alinmadi" olur — kullanici parasini kaybetmez.
   */
  private async markPowerUsed(session: SessionRow, powerUsed: string) {
    const { data, error } = await supabase.rpc("quiz_session_mark_power", {
      p_session_id: session.id,
      p_power: powerUsed,
    });

    if (error) {
      console.error("[quiz] markPowerUsed error:", error);
      throw Errors.SERVER_ERROR();
    }
    if (data !== true) throw Errors.POWER_ALREADY_USED(powerUsed);
  }

  /**
   * Ucretlendirme basarisiz oldu — isareti geri al ki kullanici tekrar deneyebilsin.
   *
   * Istek basindaki snapshot'la DEGIL, taze okumayla yazar: aradan gecen es zamanli
   * bir istek baska bir gucu isaretlemis olabilir, snapshot'la yazmak onu silerdi.
   */
  private async unmarkPowerUsed(session: SessionRow, powerUsed: string) {
    const { error } = await supabase.rpc("quiz_session_unmark_power", {
      p_session_id: session.id,
      p_power: powerUsed,
    });

    if (error) {
      console.error("[quiz] unmarkPowerUsed failed:", error, { sessionId: session.id, powerUsed });
    }
  }

  /**
   * Cozucunun dil listesi: users.preferred_languages (054 sonrasi tek kaynak); eski
   * satirlar icin user_languages, o da bossa uygulama dili (matching 5.6 ile ayni kural —
   * bos liste filtreyi kapatip okunamayan sorular gosterirdi).
   */
  private async resolveSolverLanguages(solverId: string): Promise<string[]> {
    const { data: userData } = await supabase
      .from('users')
      .select('preferred_languages, locale')
      .eq('id', solverId)
      .single();

    const prefLangs = userData?.preferred_languages as string[] | null;
    if (prefLangs && prefLangs.length > 0) return prefLangs;

    const fromTable = await userLanguageService.getUserLanguages(solverId);
    return fromTable.length > 0 ? fromTable : [resolveLocale(userData?.locale as string | null)];
  }

  // ─── Start Session ─────────────────────────────────────────────
  async startSession(solverId: string, targetId: string) {
    // 0. Defensive checks — fail fast on invalid pairs.
    if (solverId === targetId) throw Errors.SELF_SWIPE();

    // Gösterim kapısı + engel (kehanet açığı): Discover'ın göstermediği / etkileşilmemiş bilinen
    // UUID'ye quiz başlatılamaz; var olmayan hedefle aynı 404. Her okuma/yazımdan ÖNCE.
    await servedGate.assertReachable(solverId, targetId);

    // Banlı hedef de yok sayılır: Discover onu göstermez ama önceden yüklenmiş kart / bilinen UUID ile
    // quiz başlatılabiliyordu. Yanıt var olmayan hedefle aynı 404 (ban durumu sızmaz); süren oturum da
    // buradan devam ettirilmez. Sınır: cevaplama yolu (getActiveSession) hedef banını denetlemez; ban
    // anında açık oturumları kapatmak ban.service işi (backlog). `is_banned` prod'da NOT NULL DEFAULT false.
    const { data: target, error: targetErr } = await supabase
      .from("users")
      .select("id, is_banned")
      .eq("id", targetId)
      .eq("is_deleted", false)
      .maybeSingle();
    if (targetErr) throw Errors.SERVER_ERROR();
    if (!target || target.is_banned === true) throw Errors.USER_NOT_FOUND();

    // Karşılıklı eşleşme (anahtar açıkken) — swipe guard'ıyla aynı kural.
    await pairCompatibilityService.assertCompatible(solverId, targetId);

    // 1. Fetch target's questions with locale
    const { data: allQuestions, error: qErr } = await supabase
      .from("questions")
      .select("id, time_limit, locale, created_at")
      .eq("user_id", targetId)
      .order("order_num", { ascending: true });

    if (qErr) throw Errors.SERVER_ERROR();
    if (!allQuestions || allQuestions.length < 2) throw Errors.NO_QUESTIONS();

    // Sort questions by solver's language preference (preferred first, others after)
    const solverLanguages = await this.resolveSolverLanguages(solverId);
    const filteredQuestions = selectQuizQuestions(allQuestions, solverLanguages);

    // Soru kumesi tek kaynaktan (quiz-question-set): izleyici dilinde >= 2 soru varsa yalniz onlar,
    // yoksa hedefin tum sorulari (izleyici dili once). Toplam < 2 ise NO_QUESTIONS.
    if (filteredQuestions.length < 2) throw Errors.NO_QUESTIONS();

    const totalQuestions = filteredQuestions.length;

    // 2. Bu ciftin oturumlari — TEK sorgu: suren oturum devam ettirilir, suresi gecmis olan
    // kapatilir, gecmis tekrar kapisina (quiz-retry.service) gider. Son oturum COMPLETED ise kapi yok.
    const pairSessions = await quizRetryService.loadPairHistory(solverId, targetId);
    const now = new Date();
    const live = pairSessions.find(
      (s) => s.status === "IN_PROGRESS" && (s.expires_at == null || new Date(s.expires_at) >= now),
    );
    if (live) {
      return {
        session_id: live.id,
        total_questions: totalQuestions,
        power_costs: await this.sessionPowerCosts(totalQuestions),
      };
    }

    // Suresi gecmis yarim oturum = basarisiz. Bitis zamani son an (expires_at): "simdi" yazilsaydi
    // reddedilen bu istek tekrar beklemesini uzatirdi.
    for (const s of pairSessions) {
      if (s.status !== "IN_PROGRESS") continue;
      await supabase
        .from("quiz_sessions")
        .update({ status: "FAILED", completed_at: s.expires_at ?? now.toISOString() })
        .eq("id", s.id)
        .eq("status", "IN_PROGRESS");
    }

    // Tekrar kapisi: Discover ile AYNI kural (geri donen profil burada reddedilmez, beklemedeki/
    // hakki bitmis hedef API'den de baslatilamaz — cevaplari deneme-yanilma ile ezberleme yolu).
    if (pairSessions.length > 0) {
      const retry = evaluateRetry(pairSessions, {
        retryDays: await quizRetryService.getRetryDays(),
        now,
        questionCreatedAts: filteredQuestions.map((q: any) => (q.created_at as string | null) ?? null),
      });
      if (LOCKED_VERDICTS.has(retry.verdict)) {
        throw Errors.QUIZ_RETRY_LOCKED(retry.verdict as "cooldown" | "exhausted" | "disabled", retry.retryAt);
      }
    }

    // 3. Create session — SORU BASINA sure (2026-10-04; eski kural "toplam sure + 10 sn" paywall ve
    // gecis animasyonunda tukeniyordu). Kurallar: `quizDeadlineService`.
    const expiresAt = await quizDeadlineService.initial((filteredQuestions[0] as { time_limit?: number | null }).time_limit);

    const questionIds = filteredQuestions.map((q: any) => q.id as string);

    const { data: session, error: createErr } = await supabase
      .from("quiz_sessions")
      .insert({
        solver_id: solverId,
        target_id: targetId,
        status: "IN_PROGRESS",
        current_q: 1,
        total_questions: totalQuestions,
        expires_at: expiresAt,
        question_ids: questionIds,
      })
      .select("id")
      .single();

    if (createErr || !session) throw Errors.SERVER_ERROR();

    return {
      session_id: session.id as string,
      total_questions: totalQuestions,
      power_costs: await this.sessionPowerCosts(totalQuestions),
    };
  }

  // ─── Get Current Question ──────────────────────────────────────
  /**
   * `media.active` (controller: istemci >= 2.0.18+101 VE `media_questions_enabled`) iken medya kolonlari
   * okunur, imzali URL'ler + `media_extra_seconds` doner ve son an ek sureyle kurulur. Kapaliyken
   * sorgu, son an ve yanit medya oncesiyle BIREBIR ayni — medya anahtarlari hic eklenmez (eski
   * istemci <= 2.0.18 sozlesmesi; migration 084 oncesi semada da calisir).
   */
  async getCurrentQuestion(sessionId: string, solverId: string, media: { active: boolean } = { active: false }) {
    const session = await this.getActiveSession(sessionId, solverId);
    const questionIndex = session.current_q - 1;

    let questionId: string;
    if (session.question_ids && session.question_ids.length > 0) {
      if (questionIndex >= session.question_ids.length) throw Errors.SERVER_ERROR();
      questionId = session.question_ids[questionIndex];
    } else {
      // Legacy fallback for sessions created before migration
      const { data: allQ } = await supabase
        .from("questions")
        .select("id, locale")
        .eq("user_id", session.target_id)
        .order("order_num", { ascending: true });
      const solverLanguages = await this.resolveSolverLanguages(solverId);
      const ordered = selectQuizQuestions(allQ || [], solverLanguages);
      if (questionIndex >= ordered.length) throw Errors.SERVER_ERROR();
      questionId = ordered[questionIndex].id as string;
    }

    const { data: q, error: qErr } = await this.loadCurrentQuestion(questionId, media.active);

    if (qErr || !q) throw Errors.SERVER_ERROR();

    const answers = [
      { index: 1, text: q.answer_1 as string },
      { index: 2, text: q.answer_2 as string },
      { index: 3, text: q.answer_3 as string },
      { index: 4, text: q.answer_4 as string },
    ];
    const shuffledAnswers = shuffleArray(answers);
    const timeLimit = (q.time_limit as number | null) ?? DEFAULT_QUESTION_SECONDS;
    const visibleMedia = media.active ? solverVisibleMedia(q as QuestionMediaColumns) : null;
    const extraSeconds = visibleMedia ? mediaExtraSeconds(visibleMedia) : 0;
    const [expiresAt, mediaFields] = await Promise.all([
      quizDeadlineService.arm(session, timeLimit, extraSeconds),
      this.currentQuestionMedia(visibleMedia, extraSeconds),
    ]);

    return {
      session_id: sessionId,
      question_number: session.current_q,
      total_questions: session.total_questions,
      question_id: q.id as string,
      question_text: q.question_text as string,
      answers: shuffledAnswers,
      has_hint: q.hint_text != null && (q.hint_text as string).length > 0,
      time_limit_seconds: timeLimit,
      // Sunucunun bu soru icin son ani (2026-10-04+). Yeni istemci sayaci `remaining_seconds` ile
      // baslatir (uygulama yeniden acilinca tam sure degil kalan sure); eski istemci yok sayar.
      expires_at: expiresAt,
      remaining_seconds: remainingSeconds(expiresAt),
      // Uygulama yeniden baslatilsa da kullanilmis gucler dogru gorunsun.
      used_powers: visiblePowers(session.current_q_powers),
      // Yalniz medya acikken dolu; kapaliyken `{}` → eski sozlesme.
      ...mediaFields,
    };
  }

  private loadCurrentQuestion(questionId: string, withMedia: boolean) {
    const questions = supabase.from("questions");
    return withMedia
      ? questions.select(CURRENT_QUESTION_MEDIA_COLUMNS).eq("id", questionId).single()
      : questions.select(CURRENT_QUESTION_COLUMNS).eq("id", questionId).single();
  }

  /**
   * Cozucu medyasi + ek sure; medya kapaliyken `{}` (yanita hic anahtar eklenmez).
   * `time_limit_seconds` taban sure kalir; istemci ek sureyi `media_extra_seconds`'tan okur.
   */
  private async currentQuestionMedia(
    visibleMedia: QuestionMediaColumns | null,
    extraSeconds: number,
  ): Promise<Partial<CurrentQuestionMedia>> {
    if (!visibleMedia) return {};
    return { ...(await questionMediaService.solverMedia(visibleMedia)), media_extra_seconds: extraSeconds };
  }

  // ─── Answer Question ──────────────────────────────────────────
  async answerQuestion(
    sessionId: string,
    solverId: string,
    selectedAnswer: number | undefined,
    powerUsed?: PowerName,
    timeSpent?: number,
  ) {
    // Yalniz istatistik: validator ust sinir koymaz (durust yavas cevap 400 almasin), burada kirpilir.
    const spent = clampTimeSpent(timeSpent);
    const session = await this.getActiveSession(sessionId, solverId);
    const questionIndex = session.current_q - 1;

    let currentQuestion: QuestionRow;
    if (session.question_ids && session.question_ids.length > 0) {
      if (questionIndex >= session.question_ids.length) throw Errors.SERVER_ERROR();
      const qId = session.question_ids[questionIndex];
      const { data: qData, error: qErr } = await supabase
        .from("questions")
        .select("id, order_num, question_text, correct_answer, answer_1, answer_2, answer_3, answer_4, hint_text, stats_correct, stats_wrong, locale")
        .eq("id", qId)
        .single();
      if (qErr || !qData) throw Errors.SERVER_ERROR();
      currentQuestion = qData as unknown as QuestionRow;
    } else {
      const { data: allQuestions, error: qErr } = await supabase
        .from("questions")
        .select("id, order_num, question_text, correct_answer, answer_1, answer_2, answer_3, answer_4, hint_text, stats_correct, stats_wrong, locale")
        .eq("user_id", session.target_id)
        .order("order_num", { ascending: true });
      if (qErr || !allQuestions || allQuestions.length === 0) throw Errors.SERVER_ERROR();
      const solverLanguages = await this.resolveSolverLanguages(solverId);
      const questions = selectQuizQuestions(allQuestions, solverLanguages);
      currentQuestion = questions[questionIndex] as unknown as QuestionRow;
    }

    // Check not already answered for this question
    const { data: existingAnswer, error: ansErr } = await supabase
      .from("quiz_answers")
      .select("id")
      .eq("session_id", sessionId)
      .eq("question_id", currentQuestion.id)
      .maybeSingle();

    if (ansErr) throw Errors.SERVER_ERROR();
    if (existingAnswer) throw Errors.ALREADY_ANSWERED();

    // ─── Power handling ───
    if (powerUsed) {
      // Get power from powers table
      const { data: power, error: powerErr } = await supabase
        .from("powers")
        .select("id, name, base_cost, is_active, accuracy_rate")
        .eq("name", powerUsed)
        .eq("is_active", true)
        .maybeSingle();

      if (powerErr || !power) throw Errors.SERVER_ERROR();

      const powerData = power as unknown as PowerRow;

      // ATOMIK isaretleme — ucretlendirmeden ONCE. Ikinci kez basilirsa burada
      // POWER_ALREADY_USED firlar ve hicbir elmas harcanmaz.
      await this.markPowerUsed(session, powerUsed);

      try {
        // Envanter kontrolü — hak varsa envanterden düş, yoksa anlık ödeme
        const usedFromInventory = await exchangeService.tryUseInventory(solverId, powerUsed);

        if (!usedFromInventory) {
          const { costs, ratio } = await this.sessionPowerPricing(session.total_questions);
          const cost = costs[powerUsed].purple;

          // Önce ödenmiş mor düşer; ödenmiş payı hedefte RAINBOW olur (spec 2026-09-27).
          const { paidUsed } = await diamondService.spendPurple(solverId, cost, `POWER_USED:${powerUsed}`, sessionId);
          const reward = powerReward(cost, paidUsed, ratio);
          await diamondService.creditReward(session.target_id, reward, `POWER_REWARD:${powerUsed}`, sessionId);

          // Soru istatistiği yalnız yeşil payı sayar (rainbow ayrı elmas).
          const { data: currentQData } = await supabase
            .from('questions')
            .select('stats_green_earned')
            .eq('id', currentQuestion.id)
            .single();

          if (currentQData) {
            await supabase
              .from('questions')
              .update({ stats_green_earned: currentQData.stats_green_earned + reward.green })
              .eq('id', currentQuestion.id);
          }
        }
      } catch (err) {
        // Odeme basarisiz (ornegin INSUFFICIENT_DIAMONDS) — isareti geri al ki
        // kullanici elmas aldiktan sonra ayni gucu tekrar deneyebilsin.
        await this.unmarkPowerUsed(session, powerUsed);
        await quizDeadlineService.grantPaywallGrace(session, err);
        throw err;
      }

      // ─── Power effects ───
      switch (powerUsed) {
        case "SKIP": {
          // Mark correct, record answer, proceed — no selected_answer for SKIP
          await this.recordAnswer(sessionId, currentQuestion.id, currentQuestion.correct_answer, true, powerUsed, spent);
          await this.updateQuestionStats(currentQuestion.id, true, powerUsed ?? null, spent, currentQuestion.correct_answer);

          if (session.current_q >= session.total_questions) {
            return await this.completeSession(session);
          }

          await this.incrementCurrentQ(session);
          return { is_correct: true, next_question: session.current_q + 1, session_status: "IN_PROGRESS" };
        }

        case "SKIP_ALL": {
          // Mark ALL remaining questions correct
          let remainingIds: string[];
          if (session.question_ids && session.question_ids.length > 0) {
            remainingIds = session.question_ids.slice(questionIndex);
          } else {
            const { data: allQ } = await supabase
              .from("questions")
              .select("id, order_num, correct_answer, locale")
              .eq("user_id", session.target_id)
              .order("order_num", { ascending: true });
            if (!allQ) remainingIds = [];
            else {
              const langs = await this.resolveSolverLanguages(solverId);
              const filtered = selectQuizQuestions(allQ, langs);
              remainingIds = filtered.slice(questionIndex).map((q: any) => q.id as string);
            }
          }

          if (remainingIds.length > 0) {
            // Batch fetch all remaining questions in a single query
            const { data: qRows } = await supabase
              .from("questions")
              .select("id, correct_answer")
              .in("id", remainingIds);

            // Batch fetch already-answered question IDs in a single query
            const { data: existingAnswers } = await supabase
              .from("quiz_answers")
              .select("question_id")
              .eq("session_id", sessionId)
              .in("question_id", remainingIds);

            const answeredSet = new Set((existingAnswers ?? []).map((a: any) => a.question_id as string));
            const toInsert = (qRows ?? [])
              .filter((q: any) => !answeredSet.has(q.id))
              .map((q: any) => ({
                session_id: sessionId,
                question_id: q.id,
                selected_answer: q.correct_answer,
                is_correct: true,
                power_used: powerUsed ?? null,
                time_spent: null,
              }));

            if (toInsert.length > 0) {
              const { error: insertErr } = await supabase.from("quiz_answers").insert(toInsert);
              if (insertErr) throw Errors.SERVER_ERROR();

              // Stats update per question (cannot be batched with Supabase client)
              for (const q of qRows ?? []) {
                if (!answeredSet.has(q.id)) {
                  await this.updateQuestionStats(q.id, true, powerUsed ?? null, null, q.correct_answer);
                }
              }
            }
          }

          return await this.completeSession(session);
        }

        case "ORACLE": {
          const accuracyRate = (powerData as unknown as { accuracy_rate?: number }).accuracy_rate ?? ORACLE_DEFAULT_ACCURACY;
          const isAccurate = Math.random() < accuracyRate;
          // Yanlis dali HALF'in eledigi indeksleri DISLAR (pickOracleSuggestion).
          const suggestedIndex = pickOracleSuggestion(
            QUIZ_ANSWER_INDICES,
            currentQuestion.correct_answer,
            session.current_q_eliminated ?? [],
            isAccurate,
          );
          // Kalici yaz: sonraki HALF bu indeksi elemesin (ters sira sizintisi).
          await this.persistPowerOutcome(session, { current_q_oracle: suggestedIndex });

          return {
            power_result: { suggested_answer_index: suggestedIndex, is_guaranteed: false },
            awaiting_answer: true,
          };
        }

        case "HALF": {
          // 3 yanlistan 2'sini ele; ORACLE'in onerdigi indeks hayatta kalir (elenmesi
          // "ORACLE yanlisti" bilgisini bedavaya verirdi).
          const wrongIndices = QUIZ_ANSWER_INDICES.filter(
            (i) => i !== currentQuestion.correct_answer && i !== session.current_q_oracle,
          );
          const removedIndices = shuffleArray(wrongIndices).slice(0, 2);
          await this.persistPowerOutcome(session, { current_q_eliminated: removedIndices });

          return {
            power_result: { removed_indices: removedIndices },
            awaiting_answer: true,
          };
        }

        case "TIME_EXTEND": {
          // Eskiden yalniz istemci sayaci uzuyordu (sabit 15); sunucu son ani yerinde kaliyordu —
          // uzatilan surede verilen cevap TIME_UP aliyordu. Sure config'ten, iki taraf ayni degeri gorur.
          const { timing } = await economyConfigService.getConfig();
          await quizDeadlineService.extend(session, timing.timeExtendSeconds);
          return {
            power_result: { extra_seconds: timing.timeExtendSeconds },
            awaiting_answer: true,
          };
        }

        case "HINT": {
          const hintText = currentQuestion.hint_text ?? "";
          if (!hintText) {
            return {
              power_result: { hint_text: "", no_hint: true },
              awaiting_answer: true,
            };
          }
          return {
            power_result: { hint_text: hintText },
            awaiting_answer: true,
          };
        }
      }
    }

    // ─── Normal answer (no power) ───
    if (selectedAnswer == null) {
      throw Errors.VALIDATION_ERROR({ selected_answer: "Required when no power is used" });
    }
    const isCorrect = selectedAnswer === currentQuestion.correct_answer;

    // Record answer
    await this.recordAnswer(sessionId, currentQuestion.id, selectedAnswer, isCorrect, powerUsed ?? null, spent);
    // Update question stats
    await this.updateQuestionStats(currentQuestion.id, isCorrect, powerUsed ?? null, spent, selectedAnswer);

    if (!isCorrect) {
      // Session'ı hemen FAILED yapma — client'a SKIP kurtulma şansı ver. Cevap kaydedildi,
      // artik sure avantaji yok: kurtarma/vazgec karari (paywall dahil) icin pencere ac.
      await quizDeadlineService.openRescueWindow(session);
      return {
        is_correct: false,
        session_status: "IN_PROGRESS",
        can_rescue: true,
        // true → SKIP kurtarmasi bu sefer bedava (mobil "ikinci sans" karti). Eski istemci yok sayar;
        // yine de SKIP kurtarmasi sunucuda bedava islenir (`rescueWithSkip`).
        free_second_chance: await quizSecondChanceService.isEligible(session),
      };
    }

    // Correct AND last question
    if (session.current_q >= session.total_questions) {
      return await this.completeSession(session);
    }

    // Correct AND more questions
    await this.incrementCurrentQ(session);
    return { is_correct: true, next_question: session.current_q + 1, session_status: "IN_PROGRESS" };
  }

  // ─── Get Session Result ────────────────────────────────────────
  async getSessionResult(sessionId: string, solverId: string) {
    const { data: session, error: sessErr } = await supabase
      .from("quiz_sessions")
      .select("*")
      .eq("id", sessionId)
      .eq("solver_id", solverId)
      .maybeSingle();

    if (sessErr || !session) throw Errors.SESSION_NOT_FOUND();

    const { data: answers, error: ansErr } = await supabase
      .from("quiz_answers")
      .select("*")
      .eq("session_id", sessionId)
      .order("created_at", { ascending: true });

    if (ansErr) throw Errors.SERVER_ERROR();

    return {
      session_id: session.id,
      solver_id: session.solver_id,
      target_id: session.target_id,
      status: session.status,
      current_q: session.current_q,
      total_questions: session.total_questions,
      expires_at: session.expires_at,
      completed_at: session.completed_at,
      // Ezber korumasi (2026-10-04, basarisiz quiz'e tekrar hakki): eslesmeyle bitmeyen oturumda
      // `selected_answer` donmez — SKIP kurtarmasi oraya DOGRU cevabi yazar, tekrar denemede ayni
      // soru ayni `index` ile gelir. Mobil bu alani kullanmiyor.
      answers: session.status === "COMPLETED"
        ? (answers ?? [])
        : (answers ?? []).map(({ selected_answer: _hidden, ...rest }: Record<string, unknown>) => rest),
    };
  }

  // ─── Private helpers ───────────────────────────────────────────

  private async getActiveSession(sessionId: string, solverId: string): Promise<SessionRow> {
    const { data: session, error } = await supabase
      .from("quiz_sessions")
      .select("id, solver_id, target_id, status, started_at, current_q, total_questions, expires_at, completed_at, question_ids, current_q_powers, current_q_eliminated, current_q_oracle")
      .eq("id", sessionId)
      .eq("solver_id", solverId)
      .maybeSingle();

    if (error || !session) throw Errors.SESSION_NOT_FOUND();

    const s = session as unknown as SessionRow;

    if (s.status !== "IN_PROGRESS") throw Errors.SESSION_NOT_FOUND();

    // Check expiry
    if (new Date(s.expires_at) < new Date()) {
      // Bitis = son an (expires_at), "simdi" degil: saatler sonra acilan bayat oturum tekrar
      // beklemesini (quiz-retry) ileri itmesin — startSession ile ayni kural.
      await supabase
        .from("quiz_sessions")
        .update({ status: "FAILED", completed_at: s.expires_at })
        .eq("id", sessionId)
        .eq("status", "IN_PROGRESS");

      throw Errors.TIME_UP();
    }

    return s;
  }

  private async createMatch(sessionId: string, solverId: string, targetId: string) {
    // Order user IDs for unique constraint
    const [user1, user2] = [solverId, targetId].sort();

    const { data: matchData, error: matchErr } = await supabase
      .from("matches")
      .insert({
        user1_id: user1,
        user2_id: user2,
        is_active: true,
        matched_at: new Date().toISOString(),
      })
      .select("id")
      .single();

    if (matchErr) {
      if (matchErr.code === "23505") {
        // Duplicate — reactivate existing match
        const { data: reactivated } = await supabase
          .from("matches")
          .update({ is_active: true, matched_at: new Date().toISOString() })
          .eq("user1_id", user1)
          .eq("user2_id", user2)
          .select("id")
          .single();
        console.log("[quiz] Match reactivated:", { matchId: reactivated?.id, user1, user2, sessionId });
      } else {
        console.error("[quiz] Match insert error:", matchErr);
      }
    } else {
      console.log("[quiz] Match created:", { matchId: matchData?.id, user1, user2, sessionId });
    }

    // Update session
    await supabase
      .from("quiz_sessions")
      .update({ status: "COMPLETED", completed_at: new Date().toISOString() })
      .eq("id", sessionId);

    // Calculate badge for the solver's performance
    const badge = await this.calculateBadge(sessionId);

    // Send push to both users (target gets badge info)
    const badgeParams: Record<string, string> = badge !== "none" ? { badge } : {};
    await Promise.all([
      NotificationService.sendPush(solverId, "new_match_solver"),
      NotificationService.sendPush(targetId, "new_match", badgeParams),
    ]);

    // Fire-and-forget match email to owner (target had their questions solved).
    // Service handles opt-out, 24h inactive threshold, locale resolution, and swallows send errors.
    matchEmailService.sendMatchEmail(targetId).catch((err) => {
      console.error("[quiz.createMatch] match email failed", { targetId, err });
    });
  }

  private async calculateBadge(sessionId: string): Promise<string> {
    // Get session info
    const { data: session } = await supabase
      .from("quiz_sessions")
      .select("total_time_spent, total_questions")
      .eq("id", sessionId)
      .single();

    if (!session) return "none";

    // Get answers for this session
    const { data: answers } = await supabase
      .from("quiz_answers")
      .select("is_correct, power_used, time_spent")
      .eq("session_id", sessionId);

    if (!answers || answers.length === 0) return "none";

    const totalCorrect = answers.filter((a: any) => a.is_correct).length;
    const totalQuestions = answers.length;
    const totalPowers = answers.filter((a: any) => a.power_used).length;
    const totalTimeSpent = session.total_time_spent ?? answers.reduce((s: number, a: any) => s + (a.time_spent ?? 0), 0);

    if (totalCorrect === totalQuestions && totalPowers === 0) {
      return "flawless";
    } else if (totalTimeSpent < totalQuestions * 15) {
      return "speed_solver";
    } else if (totalPowers >= 3) {
      return "power_master";
    } else if (totalCorrect === totalQuestions) {
      return "determined";
    }

    return "none";
  }

  private async completeSession(session: SessionRow) {
    await this.createMatch(session.id, session.solver_id, session.target_id);
    await this.saveSessionSummary(session.id);



    const badge = await this.calculateBadge(session.id);
    return { is_correct: true, matched: true, session_status: "COMPLETED", badge };
  }

  private async recordAnswer(
    sessionId: string,
    questionId: string,
    selectedAnswer: number,
    isCorrect: boolean,
    powerUsed: string | null,
    timeSpent: number | null = null,
  ) {
    const { error } = await supabase.from("quiz_answers").insert({
      session_id: sessionId,
      question_id: questionId,
      selected_answer: selectedAnswer,
      is_correct: isCorrect,
      power_used: powerUsed ?? null,
      time_spent: timeSpent ?? null,
    });

    if (error) throw Errors.SERVER_ERROR();
  }

  private async updateQuestionStats(
    questionId: string,
    isCorrect: boolean,
    powerUsed: string | null,
    timeSpent: number | null,
    selectedAnswer: number,
  ) {
    const { data: question } = await supabase
      .from('questions')
      .select('stats_correct, stats_wrong, stats_solve_count, stats_total_time_spent, stats_copy_used, stats_half_used, stats_hint_used, stats_time_extend_used, stats_skip_used, stats_answer_1_count, stats_answer_2_count, stats_answer_3_count, stats_answer_4_count')
      .eq('id', questionId)
      .single();

    if (!question) return;

    const updatePayload: Record<string, number> = {
      stats_solve_count: question.stats_solve_count + 1,
      [isCorrect ? 'stats_correct' : 'stats_wrong']:
        (isCorrect ? question.stats_correct : question.stats_wrong) + 1,
    };

    if (timeSpent != null) {
      updatePayload.stats_total_time_spent = question.stats_total_time_spent + timeSpent;
    }

    if (powerUsed) {
      const powerStatMap: Record<string, string> = {
        // Kolon adi legacy (guc "COPY" iken adlandirilmis, sonra ORACLE olmus).
        // Anahtar yanlis oldugu icin Kahin kullanimi bugune kadar hic sayilmadi.
        ORACLE: 'stats_copy_used',
        HALF: 'stats_half_used',
        HINT: 'stats_hint_used',
        TIME_EXTEND: 'stats_time_extend_used',
        SKIP: 'stats_skip_used',
        SKIP_ALL: 'stats_skip_used',
      };
      const field = powerStatMap[powerUsed];
      if (field) {
        updatePayload[field] = ((question as any)[field] ?? 0) + 1;
      }
    }

    if (selectedAnswer >= 1 && selectedAnswer <= 4) {
      const answerField = `stats_answer_${selectedAnswer}_count`;
      updatePayload[answerField] = ((question as any)[answerField] ?? 0) + 1;
    }

    await supabase
      .from('questions')
      .update(updatePayload)
      .eq('id', questionId);
  }

  private async saveSessionSummary(sessionId: string) {
    const { data: sessionAnswers } = await supabase
      .from('quiz_answers')
      .select('power_used, time_spent')
      .eq('session_id', sessionId);

    const totalTime = (sessionAnswers ?? []).reduce((s: number, a: any) => s + (a.time_spent ?? 0), 0);
    const powersUsedMap: Record<string, number> = {};
    for (const a of sessionAnswers ?? []) {
      if (a.power_used) {
        powersUsedMap[a.power_used] = (powersUsedMap[a.power_used] ?? 0) + 1;
      }
    }

    await supabase.from('quiz_sessions').update({
      total_time_spent: totalTime,
      powers_used: powersUsedMap,
    }).eq('id', sessionId);
  }

  /**
   * Guc sonucunu (HALF elenenleri / ORACLE onerisi) oturuma yazar — ucretten SONRA.
   * `current_q` kosulu: es zamanli bir cevap `incrementCurrentQ` ile soruyu ilerlettiyse
   * bayat sonuc sonraki soruya tasinmasin. Kabul edilen risk: nadir yazma hatasinda
   * kullanici odedi, guc isaretli (tekrar alamaz), reload'da sonuc kaybolur; istek yine doner.
   */
  private async persistPowerOutcome(
    session: SessionRow,
    patch: Partial<Pick<SessionRow, "current_q_eliminated" | "current_q_oracle">>,
  ): Promise<void> {
    const { error } = await supabase
      .from("quiz_sessions")
      .update(patch)
      .eq("id", session.id)
      .eq("current_q", session.current_q);
    if (error) {
      console.error("[quiz] power outcome persist failed:", error, {
        sessionId: session.id, solverId: session.solver_id, patch,
      });
    }
  }

  /**
   * Sonraki soruya gec. Guc idempotency kaydini da sifirlar — bu, hem cevap hem
   * rescue yolunun gectigi TEK ilerletme noktasi.
   */
  private async incrementCurrentQ(session: SessionRow) {
    const expiresAt = await quizDeadlineService.transition(session.question_ids?.[session.current_q]);
    const { error } = await supabase
      .from("quiz_sessions")
      .update({
        current_q: session.current_q + 1,
        current_q_powers: [],
        current_q_eliminated: [],
        current_q_oracle: null,
        expires_at: expiresAt,
      })
      .eq("id", session.id);

    if (error) throw Errors.SERVER_ERROR();
  }
  // ─── Rescue with SKIP or SKIP_ALL (after wrong answer) ──────
  async rescueWithSkip(sessionId: string, solverId: string, powerType: "SKIP" | "SKIP_ALL" = "SKIP") {
    const session = await this.getActiveSession(sessionId, solverId);

    // Son yanlış cevabı bul
    const { data: lastAnswer, error: ansErr } = await supabase
      .from("quiz_answers")
      .select("id, question_id, is_correct")
      .eq("session_id", sessionId)
      .eq("is_correct", false)
      .limit(1)
      .maybeSingle();

    if (ansErr || !lastAnswer) {
      throw Errors.VALIDATION_ERROR({ rescue: "No wrong answer to rescue" });
    }

    // Power envanter/elmas kontrolü
    const { data: power, error: powerErr } = await supabase
      .from("powers")
      .select("id, name, base_cost, is_active")
      .eq("name", powerType)
      .eq("is_active", true)
      .maybeSingle();

    if (powerErr || !power) throw Errors.SERVER_ERROR();

    // Ilk quiz ikinci sansi: yalniz SKIP kurtarmasi bedava (envanter/elmas dusmez, hedefe odul yok).
    const free = powerType === "SKIP" && (await quizSecondChanceService.isEligible(session));

    // ONCE TALEP, SONRA UCRET (markPowerUsed ile ayni desen): yanlis cevabi kosullu yazimla dogruya
    // cevir. Eskiden ucret once aliniyor, cevap kosulsuz yaziliyordu — ayni cevaba gelen iki es
    // zamanli kurtarma IKI KEZ ucret aliyordu; ucretsiz hak da iki kez kullanilabilirdi.
    await this.claimWrongAnswer(lastAnswer.id as string, free ? FREE_SECOND_CHANCE : powerType);

    if (!free) {
      const charge = { spent: false };
      try {
        await this.chargeRescue(session, solverId, powerType, charge);
      } catch (err) {
        if (charge.spent) {
          // Kullanici odedi, yalniz hedefin odulu yazilamadi: kurtarmayi tamamla (talebi geri
          // vermek "odedi ama kurtarilmadi + tekrar denerse yine oder" demekti).
          console.error("[quiz] rescue reward credit failed after spend:", err, { sessionId, solverId, powerType });
        } else {
          // Odeme olmadi (ornegin INSUFFICIENT_DIAMONDS) — talebi geri ver ki kullanici elmas
          // aldiktan sonra tekrar kurtarabilsin.
          await this.releaseWrongAnswer(lastAnswer.id as string);
          await quizDeadlineService.grantPaywallGrace(session, err);
          throw err;
        }
      }
    }
    const rescueMeta = { free_second_chance_used: free };

    // Soru stats güncelle
    const { data: qStats } = await supabase
      .from("questions")
      .select("stats_correct, stats_wrong, stats_skip_used")
      .eq("id", lastAnswer.question_id)
      .single();

    if (qStats) {
      await supabase
        .from("questions")
        .update({
          stats_correct: qStats.stats_correct + 1,
          stats_wrong: Math.max(0, qStats.stats_wrong - 1),
          stats_skip_used: (qStats.stats_skip_used ?? 0) + 1,
        })
        .eq("id", lastAnswer.question_id);
    }

    // SKIP_ALL → kalan tüm soruları da geç
    if (powerType === "SKIP_ALL") {
      let remainingQuestionIds: string[];

      if (session.question_ids && session.question_ids.length > 0) {
        remainingQuestionIds = session.question_ids.slice(session.current_q);
      } else {
        const { data: allQuestions } = await supabase
          .from("questions")
          .select("id, order_num, correct_answer, locale")
          .eq("user_id", session.target_id)
          .order("order_num", { ascending: true });

        if (!allQuestions) remainingQuestionIds = [];
        else {
          const solverLanguages = await this.resolveSolverLanguages(solverId);
          const questions = selectQuizQuestions(allQuestions, solverLanguages);
          remainingQuestionIds = questions.slice(session.current_q).map((q: any) => q.id as string);
        }
      }

      if (remainingQuestionIds.length > 0) {
        // Batch fetch all remaining questions in a single query
        const { data: qRows } = await supabase
          .from("questions")
          .select("id, correct_answer")
          .in("id", remainingQuestionIds);

        // Batch fetch already-answered question IDs in a single query
        const { data: existingAnswers } = await supabase
          .from("quiz_answers")
          .select("question_id")
          .eq("session_id", sessionId)
          .in("question_id", remainingQuestionIds);

        const answeredSet = new Set((existingAnswers ?? []).map((a: any) => a.question_id as string));
        const toInsert = (qRows ?? [])
          .filter((q: any) => !answeredSet.has(q.id))
          .map((q: any) => ({
            session_id: sessionId,
            question_id: q.id,
            selected_answer: q.correct_answer,
            is_correct: true,
            power_used: "SKIP_ALL",
            time_spent: null,
          }));

        if (toInsert.length > 0) {
          const { error: insertErr } = await supabase.from("quiz_answers").insert(toInsert);
          if (insertErr) throw Errors.SERVER_ERROR();
        }
      }

      return { ...(await this.completeSession(session)), ...rescueMeta };
    }

    // SKIP → son soru muydu?
    if (session.current_q >= session.total_questions) {
      return { ...(await this.completeSession(session)), ...rescueMeta };
    }

    await this.incrementCurrentQ(session);
    return { is_correct: true, next_question: session.current_q + 1, session_status: "IN_PROGRESS", ...rescueMeta };
  }

  /** Kurtarma ucreti: once envanter, yoksa mor (odenmis payi hedefte RAINBOW olur). */
  /** `progress.spent`: envanter ya da mor dustu mu — sonraki adim patlarsa cagiran talebi geri vermez. */
  private async chargeRescue(
    session: SessionRow,
    solverId: string,
    powerType: "SKIP" | "SKIP_ALL",
    progress: { spent: boolean },
  ) {
    const usedFromInventory = await exchangeService.tryUseInventory(solverId, powerType);
    if (usedFromInventory) {
      progress.spent = true;
      return;
    }

    // TEK DOGRU KAYNAK — eskiden burasi `powers.base_cost`, normal guc kullanimi ise
    // `config.powerCosts` okuyordu (bkz. sessionPowerCosts).
    const { costs, ratio } = await this.sessionPowerPricing(session.total_questions);
    const cost = costs[powerType].purple;

    const { paidUsed } = await diamondService.spendPurple(solverId, cost, `POWER_USED:${powerType}_RESCUE`, session.id);
    progress.spent = true;
    const reward = powerReward(cost, paidUsed, ratio);
    await diamondService.creditReward(session.target_id, reward, `POWER_REWARD:${powerType}_RESCUE`, session.id);
  }

  /**
   * Yanlis cevabi kurtarma icin ATOMIK talep et: yalniz hala yanlissa dogruya cevrilir. Satir
   * donmezse es zamanli baska bir kurtarma kazandi — bu istek hicbir sey odemeden reddedilir.
   */
  private async claimWrongAnswer(answerId: string, powerUsed: string): Promise<void> {
    const { data, error } = await supabase
      .from("quiz_answers")
      .update({ is_correct: true, power_used: powerUsed })
      .eq("id", answerId)
      .eq("is_correct", false)
      .select("id")
      .maybeSingle();
    if (error) throw Errors.SERVER_ERROR();
    if (!data) throw Errors.VALIDATION_ERROR({ rescue: "No wrong answer to rescue" });
  }

  /** Ucret alinamadi: talebi geri ver. Hata loglanir; asil hata cagirana firlatilmaya devam eder. */
  private async releaseWrongAnswer(answerId: string): Promise<void> {
    const { error } = await supabase
      .from("quiz_answers")
      .update({ is_correct: false, power_used: null })
      .eq("id", answerId);
    if (error) console.error("[quiz] rescue claim release failed:", error, { answerId });
  }

  // ─── Fail Session (user declined rescue) ────────────────────
  async failSession(sessionId: string, solverId: string) {
    const session = await this.getActiveSession(sessionId, solverId);

    await supabase
      .from("quiz_sessions")
      .update({ status: "FAILED", completed_at: new Date().toISOString() })
      .eq("id", sessionId);

    await this.saveSessionSummary(sessionId);

    return { session_status: "FAILED" };
  }

  // ─── Match Quiz Summary (for chat card) ──────────────────────
  async getMatchQuizSummary(matchId: string, userId: string) {
    // Find the match
    const { data: match } = await supabase
      .from('matches')
      .select('id, user1_id, user2_id')
      .eq('id', matchId)
      .single();

    if (!match) throw Errors.SESSION_NOT_FOUND();

    // Verify user is part of this match
    if (match.user1_id !== userId && match.user2_id !== userId) {
      throw Errors.SESSION_NOT_FOUND();
    }

    // Find COMPLETED quiz session for this match (either direction)
    const { data: session } = await supabase
      .from('quiz_sessions')
      .select('id, solver_id, target_id, status, total_time_spent, powers_used, started_at, completed_at')
      .or(
        `and(solver_id.eq.${match.user1_id},target_id.eq.${match.user2_id}),and(solver_id.eq.${match.user2_id},target_id.eq.${match.user1_id})`
      )
      .eq('status', 'COMPLETED')
      .order('completed_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!session) return null;

    // Get answers
    const { data: answers } = await supabase
      .from('quiz_answers')
      .select('is_correct, power_used, time_spent')
      .eq('session_id', session.id);

    const totalCorrect = (answers ?? []).filter((a: any) => a.is_correct).length;
    const totalQuestions = answers?.length ?? 0;
    const totalPowers = (answers ?? []).filter((a: any) => a.power_used).length;

    // Performance badge
    let performanceBadge = 'none';
    if (totalCorrect === totalQuestions && totalPowers === 0) {
      performanceBadge = 'flawless';
    } else if (session.total_time_spent && session.total_time_spent < totalQuestions * 15) {
      performanceBadge = 'speed_solver';
    } else if (totalPowers >= 3) {
      performanceBadge = 'power_master';
    } else if (totalCorrect === totalQuestions) {
      performanceBadge = 'determined';
    }

    return {
      session_id: session.id,
      solver_id: session.solver_id,
      total_questions: totalQuestions,
      total_correct: totalCorrect,
      total_time_spent: session.total_time_spent,
      powers_used: session.powers_used,
      total_powers_used: totalPowers,
      performance_badge: performanceBadge,
      completed_at: session.completed_at,
    };
  }
}

export const quizService = new QuizService();
