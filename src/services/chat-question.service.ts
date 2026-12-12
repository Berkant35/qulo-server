import { supabase } from "../config/supabase.js";
import { ORACLE_DEFAULT_ACCURACY } from "../constants/oracle.js";
import { Errors } from "../utils/errors.js";
import { assertUuid } from "../utils/validation.js";
import { env } from "../config/env.js";
import { isMatchMediaUrl } from "../utils/chat-media-url.js";
import { diamondService } from "./diamond.service.js";
import { exchangeService } from "./exchange.service.js";
import { matchingService } from "./matching.service.js";
import { NotificationService } from "./notification.service.js";
import { calculatePowerCost, calculateGreenReward, shuffleArray, pickOracleSuggestion, powerReward, type RewardSplit } from "../utils/math.js";
import {
  CHAT_QUESTION_POWERS_2,
  CHAT_QUESTION_POWERS_4,
  type PowerName,
} from "../types/index.js";
import { economyConfigService } from "./economy-config.service.js";
import { subscriptionService } from "./subscription.service.js";
import type {
  CreateChatQuestionInput,
  AnswerChatQuestionInput,
  SaveDraftInput,
} from "../validators/chat-question.validator.js";
import type {
  ChatQuestionBase,
  AnswerQuestionResult,
  UsePowerResult,
  HandleTimeoutResult,
  HistoryResponse,
  ChatQuestionHistory,
} from "../types/index.js";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

interface Match {
  id: string;
  user1_id: string;
  user2_id: string;
  is_active: boolean;
}

type UserTier = "free" | "plus" | "premium";

/* ------------------------------------------------------------------ */
/*  Service                                                            */
/* ------------------------------------------------------------------ */

export class ChatQuestionService {
  /* ── Helper: verifyMatchAccess ─────────────────────────────────── */
  private async verifyMatchAccess(userId: string, matchId: string): Promise<Match> {
    assertUuid(userId, "userId");
    assertUuid(matchId, "matchId");

    const { data: match, error } = await supabase
      .from("matches")
      .select("id, user1_id, user2_id, is_active")
      .eq("id", matchId)
      .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
      .single();

    if (error || !match) {
      throw Errors.NOT_MATCHED();
    }

    if (!match.is_active) {
      throw Errors.MATCH_INACTIVE();
    }

    return match as Match;
  }

  /* ── Helper: getUserTier ───────────────────────────────────────── */
  /**
   * Plan erişimin kaynağından (`users.subscription_*`, mağaza durumundan yazılır). `user_subscriptions`
   * satırları rapor içindir: TRANSFER'le gelen hesapta satır yok, eski hesapta iki aktif satır kalabilir
   * (maybeSingle hatası) — ikisinde de ödeyen kullanıcı "free" limitleri görüyordu.
   */
  private async getUserTier(userId: string): Promise<UserTier> {
    const status = await subscriptionService.getStatus(userId);
    return status.isActive && status.plan ? status.plan : "free";
  }

  /* ── Helper: fetchQuestion ─────────────────────────────────────── */
  private async fetchQuestion(questionId: string): Promise<ChatQuestionBase & { sender_id: string; match_id: string }> {
    assertUuid(questionId, "questionId");

    const { data: question, error } = await supabase
      .from("chat_questions")
      .select("*")
      .eq("id", questionId)
      .single();

    if (error || !question) {
      throw Errors.SESSION_NOT_FOUND();
    }

    return question as ChatQuestionBase & { sender_id: string; match_id: string };
  }

  /* ── Helper: sanitizeQuestion ──────────────────────────────────── */
  private sanitizeQuestion(question: ChatQuestionBase & { sender_id: string }, userId: string): ChatQuestionBase {
    const isAnswerer = question.sender_id !== userId;
    const isNotAnswered = question.answered_option == null;
    const isCorrect = question.is_correct === true;

    // Clone to avoid mutating the original
    const result: ChatQuestionBase = { ...question };

    // Hide correct_option from answerer if not yet answered
    if (isAnswerer && isNotAnswered) {
      result.correct_option = "";
    }

    // Mark reward as locked (client shows blurred preview)
    result.reward_locked = !isCorrect;

    return result;
  }

  /* ── Helper: fetchPowerFromDB ──────────────────────────────────── */
  /**
   * Gucu soruya ATOMIK olarak isaretle — ucretlendirmeden ONCE cagrilir.
   *
   * `.not(..., "cs", ...)` (contains) kosulu ayni gucun ikinci kez eklenmesini
   * veritabani seviyesinde imkansiz kilar; guncellenen satir donmezse yarisi
   * kaybettik demektir → POWER_ALREADY_USED. Envanter kapisi kaldirildigi icin
   * bu koruma sart: aksi halde ayni guce tekrar basmak tekrar ucret alirdi.
   */
  private async markPowerUsed(question: { id: string }, powerName: string) {
    const { data, error } = await supabase.rpc("chat_question_mark_power", {
      p_question_id: question.id,
      p_power: powerName,
    });

    if (error) {
      console.error("[chat-question] markPowerUsed error:", error);
      throw Errors.SERVER_ERROR();
    }
    if (data !== true) throw Errors.POWER_ALREADY_USED(powerName);
  }

  /**
   * Ucretlendirme basarisiz oldu — isareti geri al ki kullanici tekrar deneyebilsin.
   *
   * Istek basindaki snapshot'la DEGIL, taze okumayla yazar: aradan gecen es zamanli
   * bir istek baska bir gucu isaretlemis olabilir, snapshot'la yazmak onu silerdi.
   */
  private async unmarkPowerUsed(question: { id: string }, powerName: string) {
    const { error } = await supabase.rpc("chat_question_unmark_power", {
      p_question_id: question.id,
      p_power: powerName,
    });

    if (error) {
      console.error("[chat-question] unmarkPowerUsed failed:", error, { questionId: question.id, powerName });
    }
  }

  private async fetchPower(powerName: string) {
    const { data: power, error } = await supabase
      .from("powers")
      .select("*")
      .eq("name", powerName)
      .eq("is_active", true)
      .single();

    if (error || !power) {
      throw Errors.VALIDATION_ERROR({ powerName: "Power not found or inactive" });
    }

    return power;
  }

  /* ── Helper: tryUseOrSpend ─────────────────────────────────────── */
  /**
   * Envanter hakkı varsa onu kullanır, yoksa mor harcar. Dönüş: harcamanın ödenmiş kısmı
   * (envanterden kullanıldıysa 0) — gönderenin ödülü bununla bölünür.
   */
  private async tryUseOrSpend(
    userId: string,
    powerName: string,
    purpleCost: number,
    reason: string,
    referenceId?: string,
  ): Promise<number> {
    const used = await exchangeService.tryUseInventory(userId, powerName);
    if (used) return 0;
    const { paidUsed } = await diamondService.spendPurple(userId, purpleCost, reason, referenceId);
    return paidUsed;
  }

  /* ── Helper: rewardSender ──────────────────────────────────────── */
  /**
   * Güç harcamasının ödülü soruyu gönderene: `powerReward` ile bölünür (ödenmiş payı RAINBOW,
   * spec 2026-09-27 §2.3) ve yatırılır. Kredi hatası yutulur + loglanır (harcama geri alınmaz —
   * mevcut davranış); bölünmüş ödül yanıt alanları için yine döner.
   */
  private async rewardSender(
    senderId: string,
    cost: number,
    paidUsed: number,
    ratio: number,
    reason: string,
    questionId: string,
  ): Promise<RewardSplit> {
    const reward = powerReward(cost, paidUsed, ratio);
    if (reward.green + reward.rainbow > 0) {
      try {
        await diamondService.creditReward(senderId, reward, reason, questionId);
      } catch (err) {
        console.error(`[chat-question] ${reason} failed:`, err);
      }
    }
    return reward;
  }

  /**
   * Guc sonucunu (HALF elenenleri / ORACLE onerisi) satira yazar — ucretten SONRA.
   * Kabul edilen risk: nadir yazma hatasinda kullanici odedi, guc isaretli (tekrar
   * alamaz), reload'da sonuc kaybolur ve sonraki guc eski havuza duser. Istek yine
   * doner: istemci sonucu bu yanittan aliyor.
   */
  private async persistPowerOutcome(
    questionId: string,
    userId: string,
    patch: Partial<Pick<ChatQuestionBase, "eliminated_options" | "oracle_suggested_option">>,
  ): Promise<void> {
    const { error } = await supabase.from("chat_questions").update(patch).eq("id", questionId);
    if (error) {
      console.error("[chat-question] power outcome persist failed:", error, { questionId, userId, patch });
    }
  }

  /* ================================================================ */
  /*  createQuestion                                                   */
  /* ================================================================ */
  async createQuestion(
    matchId: string,
    senderId: string,
    data: CreateChatQuestionInput,
  ) {
    const match = await this.verifyMatchAccess(senderId, matchId);

    // Ödül medyası yalnız bu eşleşmenin yükleme klasöründen (question-upload yanıtı): başka sohbetin dosyası
    // ya da dış (IP toplayan) adres konamaz. Harcama/yazımdan ÖNCE.
    if (data.reward_media_url && !isMatchMediaUrl(data.reward_media_url, match.id, env.SUPABASE_URL)) {
      throw Errors.VALIDATION_ERROR({ reward_media_url: "must reference this match's chat-media storage" });
    }

    // ── Chat lock check — cannot create question while another is locked ──
    const { data: lockedQ } = await supabase
      .from("chat_questions")
      .select("id")
      .eq("match_id", matchId)
      .eq("has_chat_lock", true)
      .is("answered_option", null)
      .limit(1)
      .maybeSingle();

    if (lockedQ) {
      throw Errors.CHAT_LOCKED();
    }

    // ── Subscription-aware daily limits ──
    const tier = await this.getUserTier(senderId);
    const config = await economyConfigService.getConfig();
    const limits = config.subscriptionLimits[tier];

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const { data: todayQuestions, error: countErr } = await supabase
      .from("chat_questions")
      .select("id, has_unmatch_risk")
      .eq("match_id", matchId)
      .eq("sender_id", senderId)
      .gte("created_at", todayStart.toISOString());

    if (countErr) {
      console.error("[chat-question] Daily limit check error:", countErr);
      throw Errors.SERVER_ERROR();
    }

    const questionsToday = todayQuestions?.length ?? 0;
    if (questionsToday >= limits.chatQuestionDaily) {
      throw Errors.DAILY_LIMIT_EXCEEDED("chat_questions");
    }

    if (data.has_unmatch_risk) {
      const unmatchRiskToday = (todayQuestions ?? []).filter(
        (q: any) => q.has_unmatch_risk,
      ).length;
      if (unmatchRiskToday >= limits.chatQuestionUnmatchRisk) {
        throw Errors.DAILY_LIMIT_EXCEEDED("unmatch_risk_questions");
      }
    }

    // ── Power Block handling ──
    if (data.use_power_block) {
      const ecConfigPB = await economyConfigService.getConfig();
      const cost = ecConfigPB.powerCosts.POWER_BLOCK.purpleCost;
      await this.tryUseOrSpend(senderId, "POWER_BLOCK", cost, "chat_question_power_block", matchId);
    }

    // ── NO diamond cost for question creation (FREE) ──

    // ── Insert question ──
    const { data: question, error: insertErr } = await supabase
      .from("chat_questions")
      .insert({
        match_id: matchId,
        sender_id: senderId,
        question_text: data.question_text,
        option_count: data.option_count,
        option_a: data.option_a,
        option_b: data.option_b,
        option_c: data.option_c ?? null,
        option_d: data.option_d ?? null,
        correct_option: data.correct_option,
        time_limit_seconds: data.time_limit_seconds,
        hint_text: data.hint_text ?? null,
        reward_media_url: data.reward_media_url ?? null,
        reward_media_type: data.reward_media_type ?? null,
        has_unmatch_risk: data.has_unmatch_risk,
        has_chat_lock: data.has_chat_lock ?? false,
        has_power_block: data.use_power_block ?? false,
      })
      .select("*")
      .single();

    if (insertErr) {
      console.error("[chat-question] Insert error:", insertErr);
      throw Errors.SERVER_ERROR();
    }

    // ── Insert message marker ──
    const { error: msgErr } = await supabase.from("messages").insert({
      match_id: matchId,
      sender_id: senderId,
      content: `__QUESTION__:${question.id}`,
      is_image: false,
    });

    if (msgErr) {
      console.error("[chat-question] Message insert error:", msgErr);
      // Non-fatal
    }

    // ── Push notification (fire-and-forget) ──
    const otherUserId = match.user1_id === senderId ? match.user2_id : match.user1_id;
    NotificationService.getUserDisplayName(senderId).then((senderName) =>
      NotificationService.sendPush(otherUserId, "new_message", { name: senderName }, undefined, {
        actionUrl: `/chat/${matchId}`,
      }),
    ).catch(() => {});

    return question;
  }

  /* ================================================================ */
  /*  answerQuestion                                                   */
  /* ================================================================ */
  async answerQuestion(
    questionId: string,
    userId: string,
    selectedOption: "A" | "B" | "C" | "D" | null,
    powerUsed?: string,
    timeSpent?: number,
  ): Promise<AnswerQuestionResult> {
    const question = await this.fetchQuestion(questionId);

    // Cannot answer own question
    if (question.sender_id === userId) {
      throw Errors.VALIDATION_ERROR({ sender: "Cannot answer your own question" });
    }

    // Already answered — terk edilmis soru da kapali sayilir. Terk akisi
    // `answered_option` set etmiyor, sadece `is_abandoned` isaretliyor; bu guard
    // olmadan terk edilmis soruya `power_used: "SKIP"` ile ucret kesilebiliyordu.
    if (question.answered_option != null || question.is_abandoned) {
      throw Errors.ALREADY_ANSWERED();
    }

    // Verify match access
    const match = await this.verifyMatchAccess(userId, question.match_id);

    // ── ABANDON FLOW ──────────────────────────────────────
    if (selectedOption === null) {
      // Mark question as abandoned
      const { data: abandoned, error: abandonErr } = await supabase
        .from("chat_questions")
        .update({
          is_abandoned: true,
          is_correct: false,
          answered_at: new Date().toISOString(),
          time_spent: timeSpent ?? null,
        })
        .eq("id", questionId)
        .select()
        .single();

      if (abandonErr || !abandoned) {
        throw Errors.SERVER_ERROR();
      }

      // If unmatch risk → trigger unmatch (same as wrong answer)
      let unmatched = false;
      if (question.has_unmatch_risk) {
        try {
          await matchingService.unmatch(question.sender_id, match.id);
          unmatched = true;
        } catch (err) {
          console.error("[chat-question] Unmatch after abandon failed:", err);
        }
      }

      // Push notification to sender (fire-and-forget)
      NotificationService.sendPush(
        question.sender_id,
        "chat_question_answered",
        { result: "abandoned" },
        { question_id: question.id, match_id: question.match_id },
        { actionUrl: `/chat/${question.match_id}` },
      ).catch(() => {});

      return {
        question: this.sanitizeQuestion(abandoned, userId),
        is_correct: false,
        unmatched,
        green_reward: 0,
        powers_used: question.powers_used ?? [],
        correct_option: question.correct_option,
        answered_option: null,
        time_spent: timeSpent ?? null,
        is_abandoned: true,
      };
    }
    // ── END ABANDON FLOW ──────────────────────────────────

    // ── SKIP power: auto-correct, reward sender, reveal media ──
    if (powerUsed === "SKIP") {
      // Check power block
      if (question.has_power_block && !question.power_block_removed) {
        throw Errors.VALIDATION_ERROR({ power: "Power block is active. Use POWER_UNBLOCK first." });
      }

      const ecConfig = await economyConfigService.getConfig();
      const ratio = ecConfig.core.greenDiamondRewardRatio;
      const cost = calculatePowerCost(ecConfig.powerCosts.SKIP.purpleCost, 1, ecConfig.core.questionCountMultipliers);
      const paidUsed = await this.tryUseOrSpend(userId, "SKIP", cost, "chat_question_skip", questionId);

      const reward = await this.rewardSender(question.sender_id, cost, paidUsed, ratio, "CHAT_QUESTION_SKIP_REWARD", questionId);

      // Mark as correct (auto-fill correct answer)
      const { data: updated, error: updateErr } = await supabase
        .from("chat_questions")
        .update({
          answered_option: question.correct_option,
          is_correct: true,
          answered_at: new Date().toISOString(),
          time_spent: timeSpent ?? null,
          powers_used: [...(question.powers_used ?? []), "SKIP"],
        })
        .eq("id", questionId)
        .select("*")
        .single();

      if (updateErr) {
        console.error("[chat-question] Skip update error:", updateErr);
        throw Errors.SERVER_ERROR();
      }

      return {
        question: this.sanitizeQuestion(updated, userId),
        is_correct: true,
        unmatched: false,
        skipped: true,
        green_reward: reward.green,
        rainbow_reward: reward.rainbow,
        powers_used: [...(question.powers_used ?? []), "SKIP"],
        correct_option: question.correct_option,
        answered_option: question.correct_option,
        time_spent: timeSpent ?? null,
        is_abandoned: false,
      };
    }

    // ── Normal answer flow ──
    const isCorrect = selectedOption === question.correct_option;

    const { data: updated, error: updateErr } = await supabase
      .from("chat_questions")
      .update({
        answered_option: selectedOption,
        is_correct: isCorrect,
        answered_at: new Date().toISOString(),
        time_spent: timeSpent ?? null,
      })
      .eq("id", questionId)
      .select("*")
      .single();

    if (updateErr) {
      console.error("[chat-question] Answer update error:", updateErr);
      throw Errors.SERVER_ERROR();
    }

    // Reward sender with green diamonds if correct AND powers were used
    let greenReward = 0;
    const powersUsed = question.powers_used ?? [];
    if (isCorrect && powersUsed.length > 0) {
      const ecRewardConfig = await economyConfigService.getConfig();
      greenReward = calculateGreenReward(ecRewardConfig.core.baseAnswerReward ?? 10, ecRewardConfig.core.greenDiamondRewardRatio);
      if (greenReward > 0) {
        try {
          await diamondService.earnGreen(
            question.sender_id,
            greenReward,
            "CHAT_QUESTION_REWARD",
            questionId,
          );
        } catch (err) {
          console.error("[chat-question] Diamond reward failed:", err);
        }
      }
    }

    let unmatched = false;

    // If wrong + unmatch risk → unmatch
    if (!isCorrect && question.has_unmatch_risk) {
      try {
        await matchingService.unmatch(question.sender_id, match.id);
        unmatched = true;
      } catch (err) {
        console.error("[chat-question] Unmatch after wrong answer failed:", err);
      }
    }

    // Push notification (fire-and-forget)
    NotificationService.sendPush(
      question.sender_id,
      "chat_question_answered",
      { result: isCorrect ? "correct" : "wrong" },
      { question_id: question.id, match_id: question.match_id },
      { actionUrl: `/chat/${question.match_id}` },
    ).catch(() => {});

    return {
      question: this.sanitizeQuestion(updated, userId),
      is_correct: isCorrect,
      unmatched,
      green_reward: greenReward,
      powers_used: question.powers_used ?? [],
      correct_option: question.correct_option,
      answered_option: selectedOption,
      time_spent: timeSpent ?? null,
      is_abandoned: false,
    };
  }

  /* ================================================================ */
  /*  rescueQuestion — SKIP after wrong answer                         */
  /* ================================================================ */
  async rescueQuestion(questionId: string, userId: string): Promise<AnswerQuestionResult> {
    const question = await this.fetchQuestion(questionId);

    if (question.sender_id === userId) {
      throw Errors.VALIDATION_ERROR({ sender: "Only the answerer can rescue" });
    }

    // Cannot rescue an abandoned question
    if (question.is_abandoned) {
      throw Errors.VALIDATION_ERROR({ state: "Cannot rescue an abandoned question" });
    }

    // Must be answered AND wrong
    if (question.answered_option == null || question.is_correct) {
      throw Errors.VALIDATION_ERROR({ state: "Can only rescue a wrong answer" });
    }

    const match = await this.verifyMatchAccess(userId, question.match_id as string);

    // Power block check
    if (question.has_power_block && !question.power_block_removed) {
      throw Errors.VALIDATION_ERROR({ power: "Power block is active. Use POWER_UNBLOCK first." });
    }

    // Pay for SKIP
    const ecConfig2 = await economyConfigService.getConfig();
    const ratio2 = ecConfig2.core.greenDiamondRewardRatio;
    const cost = calculatePowerCost(ecConfig2.powerCosts.SKIP.purpleCost, 1, ecConfig2.core.questionCountMultipliers);
    const paidUsed = await this.tryUseOrSpend(userId, "SKIP", cost, "chat_question_rescue", questionId);

    const reward = await this.rewardSender(question.sender_id as string, cost, paidUsed, ratio2, "CHAT_QUESTION_RESCUE_REWARD", questionId);

    // Override answer to correct
    const { data: updated, error: updateErr } = await supabase
      .from("chat_questions")
      .update({
        answered_option: question.correct_option,
        is_correct: true,
        powers_used: [...(question.powers_used ?? []), "SKIP_RESCUE"],
      })
      .eq("id", questionId)
      .select("*")
      .single();

    if (updateErr) {
      console.error("[chat-question] Rescue update error:", updateErr);
      throw Errors.SERVER_ERROR();
    }

    return {
      question: this.sanitizeQuestion(updated, userId),
      is_correct: true,
      unmatched: false,
      rescued: true,
      green_reward: reward.green,
      rainbow_reward: reward.rainbow,
      powers_used: [...(question.powers_used ?? []), "SKIP_RESCUE"],
      correct_option: question.correct_option,
      answered_option: question.correct_option,
      time_spent: null,
      is_abandoned: false,
    };
  }

  /* ================================================================ */
  /*  usePower                                                         */
  /* ================================================================ */
  async usePower(questionId: string, userId: string, powerName: PowerName): Promise<UsePowerResult> {
    const question = await this.fetchQuestion(questionId);

    // Must be the answerer (not sender)
    if (question.sender_id === userId) {
      throw Errors.VALIDATION_ERROR({ sender: "Only the answerer can use powers" });
    }

    // Already answered — terk edilmis soru da kapali sayilir (rescueQuestion ile simetri).
    // Terk akisi `answered_option` set etmiyor, sadece `is_abandoned` isaretliyordu;
    // envanter kapisi kalkinca bu acik gercek para yakabilirdi.
    if (question.answered_option != null || question.is_abandoned) {
      throw Errors.ALREADY_ANSWERED();
    }

    // Verify match access
    await this.verifyMatchAccess(userId, question.match_id as string);

    // Validate power is allowed for this option_count
    const optionCount = question.option_count ?? 2;
    const allowedPowers = optionCount === 4 ? CHAT_QUESTION_POWERS_4 : CHAT_QUESTION_POWERS_2;

    // POWER_UNBLOCK is always allowed if block is active
    if (powerName !== "POWER_UNBLOCK" && !allowedPowers.includes(powerName)) {
      throw Errors.VALIDATION_ERROR({
        power: `${powerName} is not available for ${optionCount}-option questions`,
      });
    }

    const hasPowerBlock = question.has_power_block && !question.power_block_removed;

    // ── POWER_UNBLOCK handling ──
    if (powerName === "POWER_UNBLOCK") {
      if (!hasPowerBlock) {
        throw Errors.VALIDATION_ERROR({ power: "No power block to remove" });
      }

      const ecConfigUB = await economyConfigService.getConfig();
      const cost = ecConfigUB.powerCosts.POWER_UNBLOCK.purpleCost;
      const power = await this.fetchPower("POWER_UNBLOCK"); // KEEP — needed for special_green_reward
      await this.tryUseOrSpend(userId, "POWER_UNBLOCK", cost, "chat_question_power_unblock", questionId);

      // Green reward for question sender (from special_green_reward)
      const specialReward = power.special_green_reward ?? 0;
      if (specialReward > 0) {
        try {
          await diamondService.earnGreen(
            question.sender_id,
            specialReward,
            "CHAT_QUESTION_UNBLOCK_REWARD",
            questionId,
          );
        } catch (err) {
          console.error("[chat-question] Unblock green reward failed:", err);
        }
      }

      // Update power_block_removed
      const { error: updateErr } = await supabase
        .from("chat_questions")
        .update({
          power_block_removed: true,
          powers_used: [...(question.powers_used ?? []), "POWER_UNBLOCK"],
        })
        .eq("id", questionId);

      if (updateErr) {
        console.error("[chat-question] Power unblock update error:", updateErr);
        throw Errors.SERVER_ERROR();
      }

      return { unblocked: true, cost, green_reward: specialReward };
    }

    // ── Block check for normal powers ──
    if (hasPowerBlock) {
      throw Errors.VALIDATION_ERROR({
        power: "Power block is active. Use POWER_UNBLOCK first.",
      });
    }

      // ── Normal power handling (ORACLE, HALF, HINT, TIME_EXTEND) ──
    const ecConfig3 = await economyConfigService.getConfig();
    const powerCostEntry = ecConfig3.powerCosts[powerName as keyof typeof ecConfig3.powerCosts];
    const cost = calculatePowerCost(powerCostEntry.purpleCost, 1, ecConfig3.core.questionCountMultipliers);
    const power = await this.fetchPower(powerName); // KEEP — needed for ORACLE accuracy_rate

    // ATOMIK isaretleme — ucretlendirmeden ONCE (quiz ile ayni desen). Once-oku-
    // sonra-yaz yetmez: iki es zamanli istek ikisi de ucret alabilirdi.
    await this.markPowerUsed(question, powerName);
    let paidUsed = 0;
    try {
      paidUsed = await this.tryUseOrSpend(userId, powerName, cost, `chat_question_power_${powerName.toLowerCase()}`, questionId);
    } catch (err) {
      // Odeme basarisiz — isareti geri al ki elmas alindiktan sonra tekrar denenebilsin.
      await this.unmarkPowerUsed(question, powerName);
      throw err;
    }

    const ratio3 = ecConfig3.core.greenDiamondRewardRatio;
    const reward = await this.rewardSender(question.sender_id as string, cost, paidUsed, ratio3, "CHAT_QUESTION_POWER_REWARD", questionId);

    // ── Apply power effect ──
    let powerResult: Omit<UsePowerResult, 'power_name' | 'power_result'> = {};
    const allOptions = optionCount === 4 ? ["A", "B", "C", "D"] : ["A", "B"];

    switch (powerName) {
      case "ORACLE": {
        // accuracy_rate (varsayilan %70) olasilikla dogru sik; yanlis dali HALF'in
        // eledigi siklari DISLAR (pickOracleSuggestion).
        const accuracyRate = power.accuracy_rate ?? ORACLE_DEFAULT_ACCURACY;
        const isAccurate = Math.random() < accuracyRate;
        const suggested = pickOracleSuggestion(
          allOptions,
          question.correct_option,
          question.eliminated_options ?? [],
          isAccurate,
        );
        // Kalici yaz: sonraki HALF bu sikki elemesin (ters sira sizintisi), ekran
        // yeniden acilinca oneri geri gelsin.
        await this.persistPowerOutcome(questionId, userId, { oracle_suggested_option: suggested });
        powerResult = { suggested_option: suggested };
        break;
      }

      case "HALF": {
        // 3 yanlistan 2'sini ele (yalniz 4 sikli — allowlist ucretten once engeller).
        // ORACLE daha once bir sik onerdiyse o sik hayatta kalir; elenmesi
        // "ORACLE yanlisti" bilgisini bedavaya verirdi.
        const wrong = allOptions.filter(
          (o) => o !== question.correct_option && o !== question.oracle_suggested_option,
        );
        const eliminated = shuffleArray(wrong).slice(0, 2);
        await this.persistPowerOutcome(questionId, userId, { eliminated_options: eliminated });
        powerResult = { eliminated_options: eliminated };
        break;
      }

      case "HINT": {
        powerResult = { hint_text: question.hint_text ?? null };
        break;
      }

      case "TIME_EXTEND": {
        powerResult = { extra_seconds: 15 };
        break;
      }
      case "SKIP": {
        // SKIP via usePower — auto-correct the question
        const { data: updated } = await supabase
          .from("chat_questions")
          .update({
            answered_option: question.correct_option,
            is_correct: true,
            answered_at: new Date().toISOString(),
            // powers_used'a DOKUNMA — markPowerUsed zaten atomik olarak yazdi.
            // Stale dizi ile ikinci kez yazmak hem "SKIP"i cift kaydediyordu hem de
            // es zamanli isaretlenmis baska gucleri siliyordu.
          })
          .eq("id", questionId)
          .select("*")
          .single();

        return {
          power_result: { skipped: true },
          cost,
          green_reward: reward.green,
          rainbow_reward: reward.rainbow,
          is_correct: true,
          question: this.sanitizeQuestion(updated, userId),
        };
      }
    }

    // powers_used artik ucretlendirmeden once atomik olarak yaziliyor (markPowerUsed).

    return { power_name: powerName, cost, green_reward: reward.green, rainbow_reward: reward.rainbow, ...powerResult };
  }

  /* ================================================================ */
  /*  handleTimeout                                                    */
  /* ================================================================ */
  async handleTimeout(questionId: string, userId: string): Promise<HandleTimeoutResult> {
    const question = await this.fetchQuestion(questionId);

    return {
      can_rescue: true,
      has_power_block: question.has_power_block && !question.power_block_removed,
    };
  }

  /* ================================================================ */
  /*  getQuestion                                                      */
  /* ================================================================ */
  async getQuestion(questionId: string, userId: string) {
    assertUuid(questionId, "questionId");
    assertUuid(userId, "userId");

    const question = await this.fetchQuestion(questionId);

    // Verify user is part of this match
    await this.verifyMatchAccess(userId, question.match_id as string);

    return this.sanitizeQuestion(question, userId);
  }

  // ── Drafts ──
  async saveDraft(userId: string, data: SaveDraftInput) {
    const { data: draft, error } = await supabase
      .from("chat_question_drafts")
      .insert({ user_id: userId, ...data })
      .select("*")
      .single();
    if (error) {
      console.error("[chat-question] saveDraft error:", error);
      throw Errors.SERVER_ERROR();
    }
    return draft;
  }

  async getDrafts(userId: string) {
    const { data, error } = await supabase
      .from("chat_question_drafts")
      .select("*")
      .eq("user_id", userId)
      .order("updated_at", { ascending: false })
      .limit(50);
    if (error) throw Errors.SERVER_ERROR();
    return data ?? [];
  }

  async deleteDraft(userId: string, draftId: string) {
    assertUuid(draftId, "draftId");
    const { error } = await supabase
      .from("chat_question_drafts")
      .delete()
      .eq("id", draftId)
      .eq("user_id", userId);
    if (error) throw Errors.SERVER_ERROR();
    return { success: true };
  }

  // ── History ──
  async getHistory(userId: string, page = 1, limit = 20): Promise<HistoryResponse> {
    const offset = (page - 1) * limit;
    const { data, error, count } = await supabase
      .from("chat_questions")
      .select("id, question_text, option_count, option_a, option_b, option_c, option_d, correct_option, time_limit_seconds, hint_text, has_unmatch_risk, has_chat_lock, created_at", { count: "exact" })
      .eq("sender_id", userId)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);
    if (error) throw Errors.SERVER_ERROR();
    return { items: (data as ChatQuestionHistory[]) ?? [], total: count ?? 0, page, limit };
  }
}

export const chatQuestionService = new ChatQuestionService();
