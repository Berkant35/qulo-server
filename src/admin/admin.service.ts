import { supabase } from "../config/supabase.js";
import { env } from "../config/env.js";
import { hashPassword, comparePassword, normalizeEmail } from "../utils/hash.js";
import { sanitizeIlike, assertUuid } from "../utils/validation.js";
import { Errors } from "../utils/errors.js";
import { questionMediaService } from "../services/question-media.service.js";
import { banService } from "../services/ban.service.js";
import { diamondService } from "../services/diamond.service.js";
import {
  PUSH_TYPES,
  loadDefaultTemplate,
  type PushType,
} from "../services/notification.service.js";
import type { SupportedLocale } from "../constants/locales.js";
import { chatMediaPublicPrefix } from "../utils/chat-media-url.js";

class AdminService {
  async findByEmail(email: string) {
    const { data } = await supabase
      .from("admin_users")
      .select("*")
      .eq("email", email)
      .single();
    return data;
  }

  async validateLogin(email: string, password: string) {
    const admin = await this.findByEmail(normalizeEmail(email));
    if (!admin) return null;
    const valid = await comparePassword(password, admin.password_hash);
    if (!valid) return null;
    await supabase
      .from("admin_users")
      .update({ last_login_at: new Date().toISOString() })
      .eq("id", admin.id);
    return admin;
  }

  async seedAdmin(email: string, password: string) {
    const existing = await this.findByEmail(email);
    if (existing) {
      console.log(`[admin] Seed admin already exists: ${email}`);
      return;
    }
    const password_hash = await hashPassword(password);
    const { error } = await supabase.from("admin_users").insert({
      email,
      password_hash,
      role: "SUPER_ADMIN",
    });
    if (error) {
      console.error(`[admin] Seed admin failed:`, error.message);
      return;
    }
    console.log(`[admin] Seed admin created: ${email}`);
  }

  async getDashboardStats() {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const [
      { count: totalUsers },
      { count: realUsers },
      { count: activeUsers },
      { count: todayRegistrations },
      { count: totalMatches },
      { count: pendingReports },
    ] = await Promise.all([
      supabase.from("users").select("*", { count: "exact", head: true }).eq("is_deleted", false),
      // Seed botlari, magaza test botlari (Play on-lansman) ve sahibin kendi hesaplari ("berkant") haric
      supabase
        .from("users")
        .select("*", { count: "exact", head: true })
        .eq("is_deleted", false)
        .eq("is_seed_profile", false)
        .eq("is_store_bot", false)
        .not("email", "ilike", "%berkant%"),
      supabase.from("users").select("*", { count: "exact", head: true }).eq("is_deleted", false).gte("last_seen_at", sevenDaysAgo),
      // Bugunku kayit = gercek kayit: build yuklemesi gunu Play botlari bu sayiyi sisiriyordu.
      supabase.from("users").select("*", { count: "exact", head: true }).eq("is_store_bot", false).gte("created_at", todayStart),
      supabase.from("matches").select("*", { count: "exact", head: true }),
      supabase.from("reports").select("*", { count: "exact", head: true }).eq("status", "PENDING"),
    ]);

    const { data: greenData } = await supabase
      .from("diamond_transactions")
      .select("amount")
      .eq("type", "GREEN")
      .lt("amount", 0);

    const { data: purpleData } = await supabase
      .from("diamond_transactions")
      .select("amount")
      .eq("type", "PURPLE")
      .lt("amount", 0);

    const greenCirculation = (greenData ?? []).reduce((sum: number, t: any) => sum + Math.abs(t.amount), 0);
    const purpleCirculation = (purpleData ?? []).reduce((sum: number, t: any) => sum + Math.abs(t.amount), 0);

    return {
      totalUsers: totalUsers ?? 0,
      realUsers: realUsers ?? 0,
      activeUsers: activeUsers ?? 0,
      todayRegistrations: todayRegistrations ?? 0,
      totalMatches: totalMatches ?? 0,
      pendingReports: pendingReports ?? 0,
      greenDiamondCirculation: greenCirculation,
      purpleDiamondCirculation: purpleCirculation,
    };
  }

  async getUsers(page: number, limit: number, search?: string, gender?: string) {
    let query = supabase
      .from("users")
      .select("id, email, name, surname, age, gender, city, green_diamonds, purple_diamonds, is_online, is_deleted, is_banned, is_store_bot, created_at, last_seen_at, photos", { count: "exact" })
      .eq("is_deleted", false)
      .order("created_at", { ascending: false })
      .range((page - 1) * limit, page * limit - 1);

    if (search) {
      const s = sanitizeIlike(search);
      query = query.or(`email.ilike.%${s}%,name.ilike.%${s}%,surname.ilike.%${s}%`);
    }
    if (gender && gender !== "all") {
      query = query.eq("gender", gender);
    }

    const { data, count } = await query;
    return { users: data ?? [], total: count ?? 0 };
  }

  async getUserDetail(userId: string) {
    const { data: user } = await supabase
      .from("users")
      .select("*")
      .eq("id", userId)
      .single();

    const { data: details } = await supabase
      .from("user_details")
      .select("*")
      .eq("user_id", userId)
      .single();

    const { data: questions } = await supabase
      .from("questions")
      .select("*")
      .eq("user_id", userId)
      .order("order_num");

    return { user, details, questions: questions ?? [] };
  }

  /**
   * Test admin, discover'da seed OLMAYAN test hesaplarini da (tester_*, magaza inceleme)
   * gorur; seed (bot) profiller zaten herkese aciktir (matching.service.ts discover).
   * Seed'lerin `is_test_account` bayragina dokunma: botun yazma kapisi iki bayragi birden
   * ister (`botYazabilir`), bayrak kalkarsa profil gorunur kalir ama bot cevap yazamaz.
   */
  async setTestAdmin(userId: string, deger: boolean) {
    const { error } = await supabase.from("users").update({ is_test_admin: deger }).eq("id", userId);
    if (error) throw Errors.SERVER_ERROR();
  }

  /** Ban/unban tek yol ban.service: bayrak + eslesme kapatma + e-posta (itiraz baglantili). */
  async banUser(userId: string, reason: string = "Banned by admin") {
    try {
      await banService.banUser(userId, "guidelines", reason);
    } catch {
      throw Errors.SERVER_ERROR();
    }
  }

  async unbanUser(userId: string) {
    try {
      await banService.unbanUser(userId);
    } catch {
      throw Errors.SERVER_ERROR();
    }
  }

  async deleteUser(userId: string) {
    await supabase.from("users").delete().eq("id", userId);
  }

  /**
   * Admin doğrudan bakiye ayarı. Değişmezler: purple_paid <= purple (migration 067 CHECK)
   * — mor düşerse ödenmiş sayaç sıkıştırılır. Eskiden defter satırı yazılmıyordu; artık her
   * değişen tür için ADMIN_ADJUST (denetim izi, test admin kontrolleri).
   */
  /**
   * Admin bakiye düzenlemesi — kendi okuma/yazması yok, defterin CAS yolu (diamondService.setBalances):
   * sıkıştırma taze satırdan, ADMIN_ADJUST satırları `admin:<adminId>` referansıyla.
   * `rainbow` undefined = değişmez (form alanı yoksa 0'lanmasın).
   */
  async updateDiamonds(
    userId: string,
    green: number,
    purple: number,
    rainbow: number | undefined,
    adminId: string,
  ): Promise<void> {
    await diamondService.setBalances(userId, { green, purple, rainbow }, "ADMIN_ADJUST", `admin:${adminId}`);
  }

  async setSubscription(userId: string, plan: string, durationDays: number) {
    const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();
    await supabase
      .from("users")
      .update({ subscription_plan: plan, subscription_period: 'monthly', subscription_expires_at: expiresAt })
      .eq("id", userId);
    await supabase.from("user_subscriptions").insert({
      user_id: userId,
      plan,
      status: "active",
      rc_customer_id: `admin_grant`,
      store_transaction_id: `admin_${Date.now()}`,
      started_at: new Date().toISOString(),
      expires_at: expiresAt,
    });
  }

  async cancelSubscription(userId: string) {
    await supabase
      .from("users")
      .update({ subscription_plan: null, subscription_period: null, subscription_expires_at: null })
      .eq("id", userId);
    await supabase
      .from("user_subscriptions")
      .update({ status: "cancelled", updated_at: new Date().toISOString() })
      .eq("user_id", userId)
      .eq("status", "active");
  }

  async resetSwipes(userId: string) {
    const { count } = await supabase
      .from("swipes")
      .select("*", { count: "exact", head: true })
      .eq("swiper_id", userId);

    const { error } = await supabase
      .from("swipes")
      .delete()
      .eq("swiper_id", userId);

    if (error) {
      console.error("[admin] Reset swipes error:", error.message);
      throw new Error("Failed to reset swipes");
    }

    // Reset daily swipe counter as well
    await supabase
      .from("users")
      .update({ daily_swipes_used: 0 })
      .eq("id", userId);

    return count ?? 0;
  }

  async getSwipeCount(userId: string) {
    const { count } = await supabase
      .from("swipes")
      .select("*", { count: "exact", head: true })
      .eq("swiper_id", userId);
    return count ?? 0;
  }

  async getReports(page: number, limit: number, status?: string) {
    let query = supabase
      .from("reports")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range((page - 1) * limit, page * limit - 1);

    if (status && status !== "all") {
      query = query.eq("status", status);
    }

    const { data, count } = await query;
    return { reports: data ?? [], total: count ?? 0 };
  }

  async getReportDetail(reportId: string) {
    const { data: report } = await supabase
      .from("reports")
      .select("*")
      .eq("id", reportId)
      .single();

    if (!report) return null;

    const [{ data: reporter }, { data: reported }] = await Promise.all([
      supabase.from("users").select("id, email, name, surname, photos").eq("id", report.reporter_id).single(),
      supabase.from("users").select("id, email, name, surname, photos, is_banned").eq("id", report.reported_id).single(),
    ]);

    const question = report.question_id ? await this.getReportQuestion(report.question_id as string) : null;

    return { report, reporter, reported, question };
  }

  /** Soruya bagli sikayet: admin icin soru medyasi (moderasyon durumundan bagimsiz, 600 sn imzali URL). */
  private async getReportQuestion(questionId: string) {
    const { data: q } = await supabase
      .from("questions")
      .select("id, user_id, order_num, question_text, voice_path, image_path, image_status")
      .eq("id", questionId)
      .maybeSingle();
    if (!q) return null;
    const [voice_url, image_url] = await Promise.all([
      questionMediaService.signedUrl((q.voice_path as string | null) ?? null),
      questionMediaService.signedUrl((q.image_path as string | null) ?? null),
    ]);
    return { ...q, voice_url, image_url };
  }

  /** Sikayet edilen sorunun tek medya slotunu siler (sahip akisiyla ayni CAS/depo temizligi). Ban ayri akis. */
  async removeReportMedia(reportId: string, kind: "voice" | "image"): Promise<boolean> {
    const { data: report } = await supabase.from("reports").select("question_id").eq("id", reportId).maybeSingle();
    if (!report?.question_id) return false;
    const { data: q } = await supabase
      .from("questions")
      .select("user_id, order_num")
      .eq("id", report.question_id)
      .maybeSingle();
    if (!q) return false;
    await questionMediaService.removeMedia(q.user_id as string, q.order_num as number, kind);
    return true;
  }

  async updateReportStatus(reportId: string, status: string) {
    await supabase.from("reports").update({ status }).eq("id", reportId);
  }

  async getMatches(page: number, limit: number, active?: string) {
    let query = supabase
      .from("matches")
      .select("*", { count: "exact" })
      .order("matched_at", { ascending: false })
      .range((page - 1) * limit, page * limit - 1);

    if (active === "true") query = query.eq("is_active", true);
    if (active === "false") query = query.eq("is_active", false);

    const { data, count } = await query;

    if (data && data.length > 0) {
      const userIds = [...new Set(data.flatMap((m: any) => [m.user1_id, m.user2_id]))];
      const { data: users } = await supabase
        .from("users")
        .select("id, name, surname, email")
        .in("id", userIds);

      const userMap = new Map((users ?? []).map((u: any) => [u.id, u]));
      const enriched = data.map((m: any) => ({
        ...m,
        user1: userMap.get(m.user1_id),
        user2: userMap.get(m.user2_id),
      }));
      return { matches: enriched, total: count ?? 0 };
    }

    return { matches: data ?? [], total: count ?? 0 };
  }

  /**
   * Kullanicinin taraf oldugu eslesmeler (en yeni once), admin kullanici detayinda.
   * Sorgu sayisi sabit: eslesme sayfasi (1) + karsi taraf kullanicilari (1) + ozet RPC (1, migration 070).
   * Eslesme basina sorgu yok (N+1 yok). `.in()` listeleri sayfa boyutuyla sinirli (<=50).
   * Mesaj sayisi yerine okunmamis sayisi doner: toplam mesaj sayimi eslesme basina ayri sorgu ister.
   */
  async getUserMatches(userId: string, { page, limit }: { page: number; limit: number }) {
    assertUuid(userId, "userId");
    const size = Math.min(Math.max(1, Math.floor(limit)), 50);
    const current = Math.max(1, Math.floor(page));
    const from = (current - 1) * size;

    const { data: matches, count, error } = await supabase
      .from("matches")
      .select("id, user1_id, user2_id, matched_at, is_active", { count: "exact" })
      .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
      .order("matched_at", { ascending: false })
      .range(from, from + size - 1);

    if (error) throw new Error(`getUserMatches: ${error.message}`);
    const rows = matches ?? [];
    const total = count ?? 0;
    if (rows.length === 0) return { matches: [], total };

    const matchIds = rows.map((m) => m.id);
    const otherIds = rows.map((m) => (m.user1_id === userId ? m.user2_id : m.user1_id));

    const [usersResult, ozetResult] = await Promise.all([
      supabase
        .from("users")
        .select("id, name, surname, photos, is_seed_profile, is_test_account")
        .in("id", otherIds),
      supabase.rpc("match_list_summaries", { p_user_id: userId, p_match_ids: matchIds }),
    ]);
    if (usersResult.error) throw new Error(`getUserMatches users: ${usersResult.error.message}`);
    if (ozetResult.error) throw new Error(`getUserMatches summaries: ${ozetResult.error.message}`);

    const userMap = new Map((usersResult.data ?? []).map((u) => [u.id, u]));
    // RPC cevabi tiplenmez: yalniz kullanilan alanlar, sinir burada.
    const summaries = (ozetResult.data ?? []) as { match_id: string; unread_count: number | null }[];
    const ozetMap = new Map(summaries.map((o) => [o.match_id, o]));

    const enriched = rows.map((m) => {
      const otherId = m.user1_id === userId ? m.user2_id : m.user1_id;
      const other = userMap.get(otherId);
      const ozet = ozetMap.get(m.id);
      const photos: unknown[] = Array.isArray(other?.photos) ? other.photos : [];
      return {
        id: m.id,
        matched_at: m.matched_at,
        is_active: m.is_active === true,
        unread_count: Number(ozet?.unread_count ?? 0),
        other_id: otherId,
        other_name: other ? [other.name, other.surname].filter(Boolean).join(" ") : null,
        other_photo: typeof photos[0] === "string" ? photos[0] : null,
        other_is_seed: other?.is_seed_profile === true,
        other_is_test: other?.is_test_account === true,
      };
    });

    return { matches: enriched, total };
  }

  async getMatchDetail(matchId: string, page: number, limit: number) {
    const { data: match, error } = await supabase
      .from("matches")
      .select("*")
      .eq("id", matchId)
      .single();

    if (error || !match) return null;

    const { data: users, error: usersError } = await supabase
      .from("users")
      .select("id, name, surname, email")
      .in("id", [match.user1_id, match.user2_id]);
    if (usersError) console.error("[Admin] getMatchDetail users error:", usersError.message);

    const userMap = new Map((users ?? []).map((u: any) => [u.id, u]));

    const { data: messages, count, error: messagesError } = await supabase
      .from("messages")
      .select("*, reactions:message_reactions(emoji, user_id)", { count: "exact" })
      .eq("match_id", matchId)
      .order("created_at", { ascending: false })
      .range((page - 1) * limit, page * limit - 1);
    if (messagesError) console.error("[Admin] getMatchDetail messages error:", messagesError.message);

    // __QUESTION__:<id> marker'lı mesajlar için soru detaylarını çek
    // (content kullanıcı girdisi — UUID olmayan id'ler .in() sorgusunu bozmasın)
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const questionIds = (messages ?? [])
      .filter((m: any) => typeof m.content === "string" && m.content.startsWith("__QUESTION__:"))
      .map((m: any) => m.content.split(":")[1])
      .filter((id: string) => id && uuidPattern.test(id));

    let questionMap = new Map<string, any>();
    if (questionIds.length > 0) {
      const { data: questions, error: questionsError } = await supabase
        .from("chat_questions")
        .select("id, question_text, option_a, option_b, correct_option, answered_option, is_correct")
        .in("id", questionIds);
      if (questionsError) console.error("[Admin] getMatchDetail questions error:", questionsError.message);
      questionMap = new Map((questions ?? []).map((q: any) => [q.id, q]));
    }

    // Medya URL'leri kullanıcı girdisinden gelir — sadece kendi storage'ımızı render et
    const mediaPrefix = chatMediaPublicPrefix(env.SUPABASE_URL);
    const enriched = (messages ?? []).map((m: any) => ({
      ...m,
      sender: userMap.get(m.sender_id),
      question: typeof m.content === "string" && m.content.startsWith("__QUESTION__:")
        ? questionMap.get(m.content.split(":")[1])
        : undefined,
      image_url: m.is_image && typeof m.content === "string" && m.content.startsWith(mediaPrefix)
        ? m.content
        : null,
      safe_audio_url: typeof m.audio_url === "string" && m.audio_url.startsWith(mediaPrefix)
        ? m.audio_url
        : null,
    }));

    return {
      match: {
        ...match,
        user1: userMap.get(match.user1_id),
        user2: userMap.get(match.user2_id),
      },
      messages: enriched,
      total: count ?? 0,
    };
  }

  async getTransactions(page: number, limit: number, type?: string, userId?: string) {
    let query = supabase
      .from("diamond_transactions")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range((page - 1) * limit, page * limit - 1);

    if (type && type !== "all") query = query.eq("type", type);
    if (userId) query = query.eq("user_id", userId);

    const { data, count } = await query;
    return { transactions: data ?? [], total: count ?? 0 };
  }

  async getQuizStats() {
    const [
      { count: totalSessions },
      { count: completedSessions },
      { count: failedSessions },
    ] = await Promise.all([
      supabase.from("quiz_sessions").select("*", { count: "exact", head: true }),
      supabase.from("quiz_sessions").select("*", { count: "exact", head: true }).eq("status", "COMPLETED"),
      supabase.from("quiz_sessions").select("*", { count: "exact", head: true }).eq("status", "FAILED"),
    ]);

    const { data: powerUsage } = await supabase
      .from("quiz_answers")
      .select("power_used")
      .not("power_used", "is", null);

    const powerCounts: Record<string, number> = {};
    (powerUsage ?? []).forEach((a: any) => {
      powerCounts[a.power_used] = (powerCounts[a.power_used] || 0) + 1;
    });

    return {
      totalSessions: totalSessions ?? 0,
      completedSessions: completedSessions ?? 0,
      failedSessions: failedSessions ?? 0,
      successRate: totalSessions ? Math.round(((completedSessions ?? 0) / totalSessions) * 100) : 0,
      powerUsage: powerCounts,
    };
  }

  async getAdmins() {
    const { data } = await supabase
      .from("admin_users")
      .select("id, email, role, created_at, last_login_at")
      .order("created_at");
    return data ?? [];
  }

  async createAdmin(email: string, password: string, role: string) {
    const existing = await this.findByEmail(email);
    if (existing) throw new Error("Admin already exists");
    const password_hash = await hashPassword(password);
    await supabase.from("admin_users").insert({ email, password_hash, role });
  }

  async deleteAdmin(adminId: string) {
    await supabase.from("admin_users").delete().eq("id", adminId);
  }

  async getDiamondEconomyStats() {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

    // Total supply (sum of all users' diamonds)
    const { data: supplyData } = await supabase
      .from("users")
      .select("green_diamonds, purple_diamonds")
      .eq("is_deleted", false);

    const totalGreenSupply = (supplyData ?? []).reduce((s: number, u: any) => s + (u.green_diamonds || 0), 0);
    const totalPurpleSupply = (supplyData ?? []).reduce((s: number, u: any) => s + (u.purple_diamonds || 0), 0);

    // Spending by reason (all time)
    const { data: greenSpending } = await supabase
      .from("diamond_transactions")
      .select("reason, amount")
      .eq("type", "GREEN")
      .lt("amount", 0);

    const { data: purpleSpending } = await supabase
      .from("diamond_transactions")
      .select("reason, amount")
      .eq("type", "PURPLE")
      .lt("amount", 0);

    const greenByReason: Record<string, number> = {};
    (greenSpending ?? []).forEach((t: any) => {
      const r = t.reason || 'unknown';
      greenByReason[r] = (greenByReason[r] || 0) + Math.abs(t.amount);
    });

    const purpleByReason: Record<string, number> = {};
    (purpleSpending ?? []).forEach((t: any) => {
      const r = t.reason || 'unknown';
      purpleByReason[r] = (purpleByReason[r] || 0) + Math.abs(t.amount);
    });

    // Earnings by reason (all time)
    // Seed profiller (bot) insan guc kullanip dogru cevaplayinca yesil elmas kazanir
    // (chat-question.service.ts) — bu gercek ekonomi degil, panel kirlenmesin.
    // Filtre JS'te: 416 seed id'sini `.not(in)` ile URL'e koymak ~16 KB sorgu dizesi
    // uretiyor ve yaygin sunucu sinirlarini (nginx ~8 KB) asiyor.
    const { data: seedIdRows } = await supabase.from("users").select("id").eq("is_seed_profile", true);
    const seedIdSet = new Set((seedIdRows ?? []).map((u: any) => u.id as string));

    const { data: greenEarningsRaw } = await supabase
      .from("diamond_transactions")
      .select("user_id, reason, amount")
      .eq("type", "GREEN")
      .gt("amount", 0);
    const greenEarnings = (greenEarningsRaw ?? []).filter((t: any) => !seedIdSet.has(t.user_id));

    const { data: purpleEarnings } = await supabase
      .from("diamond_transactions")
      .select("reason, amount")
      .eq("type", "PURPLE")
      .gt("amount", 0);

    const greenEarnByReason: Record<string, number> = {};
    (greenEarnings ?? []).forEach((t: any) => {
      const r = t.reason || 'unknown';
      greenEarnByReason[r] = (greenEarnByReason[r] || 0) + t.amount;
    });

    const purpleEarnByReason: Record<string, number> = {};
    (purpleEarnings ?? []).forEach((t: any) => {
      const r = t.reason || 'unknown';
      purpleEarnByReason[r] = (purpleEarnByReason[r] || 0) + t.amount;
    });

    // Transaction volumes (today, 7d, 30d)
    const [
      { count: txToday },
      { count: tx7d },
      { count: tx30d },
      { count: txTotal },
    ] = await Promise.all([
      supabase.from("diamond_transactions").select("*", { count: "exact", head: true }).gte("created_at", todayStart),
      supabase.from("diamond_transactions").select("*", { count: "exact", head: true }).gte("created_at", sevenDaysAgo),
      supabase.from("diamond_transactions").select("*", { count: "exact", head: true }).gte("created_at", thirtyDaysAgo),
      supabase.from("diamond_transactions").select("*", { count: "exact", head: true }),
    ]);

    // Power purchase stats
    const { data: powerPurchases } = await supabase
      .from("power_purchase_transactions")
      .select("power_name, quantity, diamond_type, total_cost");

    const powerStats: Record<string, { totalBought: number, greenSpent: number, purpleSpent: number }> = {};
    (powerPurchases ?? []).forEach((p: any) => {
      if (!powerStats[p.power_name]) {
        powerStats[p.power_name] = { totalBought: 0, greenSpent: 0, purpleSpent: 0 };
      }
      powerStats[p.power_name].totalBought += p.quantity;
      if (p.diamond_type === 'GREEN') {
        powerStats[p.power_name].greenSpent += p.total_cost;
      } else {
        powerStats[p.power_name].purpleSpent += p.total_cost;
      }
    });

    // IAP revenue (purple diamond purchases via RevenueCat)
    const { data: iapData } = await supabase
      .from("iap_transactions")
      .select("product_id, amount_usd, purple_credited, created_at")
      .order("created_at", { ascending: false })
      .limit(50);

    // Top spenders
    const { data: topSpenders } = await supabase
      .from("diamond_transactions")
      .select("user_id, amount")
      .lt("amount", 0);

    const spenderMap: Record<string, number> = {};
    (topSpenders ?? []).forEach((t: any) => {
      spenderMap[t.user_id] = (spenderMap[t.user_id] || 0) + Math.abs(t.amount);
    });
    const topSpenderList: any[] = Object.entries(spenderMap)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([userId, totalSpent]) => ({ userId, totalSpent }));

    // Get names for top spenders
    if (topSpenderList.length > 0) {
      const ids = topSpenderList.map(s => s.userId);
      const { data: users } = await supabase
        .from("users")
        .select("id, name, surname, email")
        .in("id", ids);
      const userMap = new Map((users ?? []).map((u: any) => [u.id, u]));
      topSpenderList.forEach((s: any) => {
        const u = userMap.get(s.userId);
        s.name = u ? `${u.name || ''} ${u.surname || ''}`.trim() || u.email : s.userId.substring(0, 8);
      });
    }

    return {
      totalGreenSupply,
      totalPurpleSupply,
      greenByReason,
      purpleByReason,
      greenEarnByReason,
      purpleEarnByReason,
      txToday: txToday ?? 0,
      tx7d: tx7d ?? 0,
      tx30d: tx30d ?? 0,
      txTotal: txTotal ?? 0,
      powerStats,
      iapTransactions: iapData ?? [],
      topSpenders: topSpenderList,
    };
  }
  async getQuestions(page: number, limit: number, search?: string, category?: string, userId?: string) {
    let query = supabase
      .from("questions")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range((page - 1) * limit, page * limit - 1);

    if (search) {
      const s = sanitizeIlike(search);
      query = query.ilike("question_text", `%${s}%`);
    }
    if (category && category !== "all") query = query.eq("category", category);
    if (userId) query = query.eq("user_id", userId);

    const { data, count } = await query;
    const questions = data ?? [];

    // Enrich with user info
    if (questions.length > 0) {
      const userIds = [...new Set(questions.map((q: any) => q.user_id))];
      const { data: users } = await supabase
        .from("users")
        .select("id, name, surname, email")
        .in("id", userIds);
      const userMap = new Map((users ?? []).map((u: any) => [u.id, u]));
      questions.forEach((q: any) => { q.users = userMap.get(q.user_id) || null; });
    }

    return { questions, total: count ?? 0 };
  }

  async getQuestionDetail(questionId: string) {
    const { data: question } = await supabase
      .from("questions")
      .select("*")
      .eq("id", questionId)
      .single();

    if (!question) return null;

    const { data: user } = await supabase
      .from("users")
      .select("id, name, surname, email, photos")
      .eq("id", question.user_id)
      .single();

    return { question, user };
  }

  async deleteQuestion(questionId: string) {
    await supabase.from("questions").delete().eq("id", questionId);
  }

  /** Tüm eşleşmeleri kaldır + ilişkili messages, quiz_sessions, quiz_answers temizle */
  async removeAllMatches() {
    // Önce match ID'lerini al
    const { data: matches } = await supabase
      .from("matches")
      .select("id");

    const matchIds = (matches ?? []).map((m: any) => m.id);

    if (matchIds.length > 0) {
      // Quiz session'ları bul ve answer'ları temizle
      const { data: sessions } = await supabase
        .from("quiz_sessions")
        .select("id")
        .in("match_id", matchIds);

      const sessionIds = (sessions ?? []).map((s: any) => s.id);
      if (sessionIds.length > 0) {
        await supabase.from("quiz_answers").delete().in("session_id", sessionIds);
      }

      // Quiz session'ları sil
      await supabase.from("quiz_sessions").delete().in("match_id", matchIds);

      // Messages sil
      await supabase.from("messages").delete().in("match_id", matchIds);
    }

    // Tüm matches sil
    const { error } = await supabase.from("matches").delete().gte("id", "00000000-0000-0000-0000-000000000000");
    if (error) {
      console.error("[admin] Remove all matches error:", error.message);
      throw new Error("Failed to remove all matches");
    }

    // Tüm swipe'ları da sil (kullanıcılar birbirini tekrar görebilsin)
    await supabase.from("swipes").delete().gte("id", "00000000-0000-0000-0000-000000000000");

    // Tüm kullanıcıların daily_swipes_used'ını sıfırla
    await supabase.from("users").update({ daily_swipes_used: 0 }).gte("id", "00000000-0000-0000-0000-000000000000");

    return matchIds.length;
  }

  /** Belirli bir kullanıcının tüm discovery geçmişini sıfırla */
  async resetUserDiscovery(userId: string) {
    // 1) Kullanıcının dahil olduğu match'leri bul
    const { data: userMatches } = await supabase
      .from("matches")
      .select("id")
      .or(`user1_id.eq.${userId},user2_id.eq.${userId}`);

    const matchIds = (userMatches ?? []).map((m: any) => m.id);
    let matchesRemoved = 0;

    if (matchIds.length > 0) {
      // Quiz answer'ları temizle
      const { data: sessions } = await supabase
        .from("quiz_sessions")
        .select("id")
        .in("match_id", matchIds);

      const sessionIds = (sessions ?? []).map((s: any) => s.id);
      if (sessionIds.length > 0) {
        await supabase.from("quiz_answers").delete().in("session_id", sessionIds);
      }

      // Quiz session'ları sil
      await supabase.from("quiz_sessions").delete().in("match_id", matchIds);

      // Messages sil
      await supabase.from("messages").delete().in("match_id", matchIds);

      // Matches sil
      await supabase.from("matches").delete().in("id", matchIds);
      matchesRemoved = matchIds.length;
    }

    // 2) Swipe'ları sil (hem swiper hem target olarak)
    const { count: swipesAsSwiper } = await supabase
      .from("swipes")
      .select("*", { count: "exact", head: true })
      .eq("swiper_id", userId);

    const { count: swipesAsTarget } = await supabase
      .from("swipes")
      .select("*", { count: "exact", head: true })
      .eq("target_id", userId);

    await supabase.from("swipes").delete().eq("swiper_id", userId);
    await supabase.from("swipes").delete().eq("target_id", userId);

    // 3) Daily swipe counter sıfırla
    await supabase.from("users").update({ daily_swipes_used: 0 }).eq("id", userId);

    return {
      matchesRemoved,
      swipesRemoved: (swipesAsSwiper ?? 0) + (swipesAsTarget ?? 0),
    };
  }

  async getTickets(page: number, limit: number, status?: string) {
    let query = supabase
      .from("support_tickets")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range((page - 1) * limit, page * limit - 1);

    if (status && status !== "all") {
      query = query.eq("status", status);
    }

    const { data, error, count } = await query;
    if (error) throw Errors.SERVER_ERROR();

    const tickets = data ?? [];
    if (tickets.length > 0) {
      const userIds = [...new Set(tickets.map((t: any) => t.user_id))];
      const { data: users } = await supabase
        .from("users")
        .select("id, name, email")
        .in("id", userIds);
      const userMap = new Map((users ?? []).map((u: any) => [u.id, u]));
      tickets.forEach((t: any) => { t.users = userMap.get(t.user_id) || null; });
    }

    return { tickets, total: count ?? 0 };
  }

  async getTicketDetail(ticketId: string) {
    const { data: ticket, error } = await supabase
      .from("support_tickets")
      .select("*")
      .eq("id", ticketId)
      .single();

    if (error || !ticket) throw Errors.USER_NOT_FOUND();

    const { data: user } = await supabase
      .from("users")
      .select("id, name, email, photos")
      .eq("id", ticket.user_id)
      .single();

    return { ...ticket, users: user };
  }

  async replyToTicket(ticketId: string, reply: string) {
    const { data, error } = await supabase
      .from("support_tickets")
      .update({
        admin_reply: reply,
        replied_at: new Date().toISOString(),
        status: "RESOLVED",
        updated_at: new Date().toISOString(),
      })
      .eq("id", ticketId)
      .select("*")
      .single();

    if (error) throw Errors.SERVER_ERROR();

    const { data: user } = await supabase
      .from("users")
      .select("id, name, email")
      .eq("id", data.user_id)
      .single();

    return { ...data, users: user };
  }

  async getBlocks(page: number, limit: number) {
    const { data, error, count } = await supabase
      .from("blocks")
      .select("id, blocker_id, blocked_id, created_at", { count: "exact" })
      .order("created_at", { ascending: false })
      .range((page - 1) * limit, page * limit - 1);

    if (error) throw Errors.SERVER_ERROR();

    const userIds = new Set<string>();
    (data ?? []).forEach((b: any) => { userIds.add(b.blocker_id); userIds.add(b.blocked_id); });
    const { data: users } = await supabase
      .from("users")
      .select("id, name, email")
      .in("id", Array.from(userIds));

    const userMap = new Map((users ?? []).map((u: any) => [u.id, u]));

    const blocks = (data ?? []).map((b: any) => ({
      ...b,
      blocker: userMap.get(b.blocker_id),
      blocked: userMap.get(b.blocked_id),
    }));

    return { blocks, total: count ?? 0 };
  }

  async updateGenderPref(userId: string, genderPref: "MAN" | "WOMAN" | "BOTH", adminEmail: string): Promise<void> {
    const { error } = await supabase
      .from("users")
      .update({
        gender_pref: genderPref,
        // Damgasız tercih Discover'da PROFILE_INCOMPLETE verirdi.
        gender_pref_set_at: new Date().toISOString(),
        // Rızayı admin veremez: NULL'a çekilir, kullanıcı sonraki açılışta bir kerelik
        // rıza sayfasını görür (mobil `needsPrefConsent`); reddederse tercih silinir.
        pref_consent_status: null,
        pref_consent_at: null,
      })
      .eq("id", userId)
      .eq("is_deleted", false);

    if (error) throw new Error(`gender_pref update failed: ${error.message}`);

    // İşlem logu (KVKK 2018/10) — tercih DEĞERİ özel nitelikli veri, log'a yazılmaz.
    console.log(`[ADMIN] gender_pref changed: user=${userId} by=${adminEmail} (consent will be re-asked)`);
  }

  /**
   * Cinsiyet (eşleşme kovası) değişikliği — yalnız kullanıcının destek talebi üzerine (spec 2026-10-06 §4).
   * Kullanıcı tarafında complete-profile cinsiyet kilidi (GENDER_LOCKED) aynen kalır.
   */
  async updateGender(userId: string, gender: "MAN" | "WOMAN", adminEmail: string): Promise<void> {
    const { data, error } = await supabase
      .from("users")
      .update({ gender })
      .eq("id", userId)
      .eq("is_deleted", false)
      .select("id");

    if (error) throw new Error(`gender update failed: ${error.message}`);
    if (!data || data.length === 0) throw new Error("user not found or deleted");

    // İşlem logu — değer log'a yazılmaz.
    console.log(`[ADMIN] gender changed: user=${userId} by=${adminEmail}`);
  }
}

export const adminService = new AdminService();

// ── Push template admin service ─────────────────────────────────────────────
// Manages dynamic push notification template overrides (push_messages table).
// Default-template extraction is shared with NotificationService.getTemplate
// via loadDefaultTemplate() — one source of truth for shape adaptation and
// brand fallback ('Qulo').

export const pushTemplateAdminService = {
  async list(locale: SupportedLocale) {
    const { data } = await supabase
      .from("push_messages")
      .select("type, title, body, is_active, updated_at, updated_by")
      .eq("locale", locale);

    const overridesByType = new Map((data ?? []).map((r: any) => [r.type, r]));

    return PUSH_TYPES.map((type) => {
      const o = overridesByType.get(type);
      const def = loadDefaultTemplate(type as PushType, locale);
      return {
        type,
        default_title: def.title,
        default_body: def.body,
        override_title: o?.title ?? null,
        override_body: o?.body ?? null,
        is_active: o?.is_active ?? true,
        updated_at: o?.updated_at ?? null,
        updated_by: o?.updated_by ?? null,
        has_override: !!o,
      };
    });
  },

  async getOne(type: PushType, locale: SupportedLocale) {
    const { data } = await supabase
      .from("push_messages")
      .select("title, body, is_active, updated_at, updated_by")
      .eq("type", type)
      .eq("locale", locale)
      .maybeSingle();
    const def = loadDefaultTemplate(type, locale);
    return {
      type,
      locale,
      default_title: def.title,
      default_body: def.body,
      override_title: data?.title ?? null,
      override_body: data?.body ?? null,
      is_active: data?.is_active ?? true,
      updated_at: data?.updated_at ?? null,
      updated_by: data?.updated_by ?? null,
    };
  },

  async upsert(
    type: PushType,
    locale: SupportedLocale,
    payload: { title?: string | null; body?: string | null; is_active: boolean },
    actorEmail: string,
  ) {
    const { data, error } = await supabase
      .from("push_messages")
      .upsert(
        {
          type,
          locale,
          title: payload.title ?? null,
          body: payload.body ?? null,
          is_active: payload.is_active,
          updated_at: new Date().toISOString(),
          updated_by: actorEmail,
        },
        { onConflict: "type,locale" },
      )
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async remove(type: PushType, locale: SupportedLocale) {
    const { error } = await supabase
      .from("push_messages")
      .delete()
      .eq("type", type)
      .eq("locale", locale);
    if (error) throw error;
  },
};
