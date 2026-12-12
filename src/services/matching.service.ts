import { supabase } from "../config/supabase.js";
import { localeText } from "../utils/server-locales.js";
import { questionLocale } from "../constants/locales.js";
import type { SupportedLocale } from "../constants/locales.js";
import { Errors } from "../utils/errors.js";
import { resolveDistanceTier } from "../utils/distance-tier.js";
import { haversineDistance } from "../utils/math.js";
import { assertUuid, isUuid } from "../utils/validation.js";
import { appConfigService } from "./app-config.service.js";
import { blockService } from "./block.service.js";
import { bucketOf, candidatePrefFilter, wantsOf } from "./compatibility.js";
import { evaluateRetry, quizRetryService, type RetrySessionRow } from "./quiz-retry.service.js";
import { scoringService } from "./scoring.service.js";
import { subscriptionService } from "./subscription.service.js";
import { userLanguageService } from "./user-language.service.js";
import { pairCompatibilityService } from "./pair-compatibility.service.js";
import { identityService, type VisibleIdentity } from "./identity.service.js";
import { servedGate } from "./served-gate.service.js";
import { izleyiciDilleri, seedLanguageFilter } from "../utils/discover-language.js";
import { activitySignal, type ActivitySignal } from "../utils/activity-signal.js";
import { unansweredMatchService } from "./unanswered-match.service.js";
import { buildQuestionInfo, type QuestionInfo, type QuestionSummaryRow } from "./discover-question-info.js";
import { discoverGroupRank, passesLanguageGate } from "../utils/discover-rank.js";
import {
  DAY_MS,
  emptyReasonOf,
  excludeLongInactive,
  type DiscoverEmptyReason,
} from "./discover-ranking.js";

const PAGE_SIZE = 10;
/**
 * Tek seferde cekilen aday tavani. Havuz (2026-10-13) ~180 gercek + 417 seed = tavandan buyuk:
 * siralama gercekleri once alir, seed'ler izleyicinin diline on-filtrelenir (seedLanguageFilter).
 */
const CANDIDATE_FETCH_LIMIT = 500;
/** URL uzunlugu icin dislama listesi tavani; asilirsa kalani bellekte elenir. */
const MAX_EXCLUDE_IDS = 1000;

/**
 * Kart soru ozeti kolonlari. Medya kolonlari (084) yalniz kapi acikken okunur: eski istemcinin
 * sorgusu birebir eski kalir ve migration uygulanmadan once de patlamaz. Iki tam literal + iki ayri
 * cagri — literal birlesimi supabase-js'in tip duzeyi select ayristiricisini bozuyor (quiz.service).
 */
const DISCOVER_QUESTION_COLUMNS = "user_id, category, stats_correct, stats_wrong, locale, created_at";
const DISCOVER_QUESTION_MEDIA_COLUMNS = "user_id, category, stats_correct, stats_wrong, locale, created_at, voice_path, image_path, image_status";
const UNDO_QUESTION_COLUMNS = "user_id, category, stats_correct, stats_wrong, locale";
const UNDO_QUESTION_MEDIA_COLUMNS = "user_id, category, stats_correct, stats_wrong, locale, voice_path, image_path, image_status";



/** `match_list_summaries` satiri (migration 070): mesajsiz eslesmede son mesaj alanlari NULL. */
interface MatchListSummary {
  match_id: string;
  content: string | null;
  sender_id: string | null;
  is_image: boolean | null;
  audio_url: string | null;
  created_at: string | null;
  unread_count: number;
}

interface CandidateRow {
  id: string;
  name: string;
  bio: string | null;
  age: number;
  gender: string;
  city: string | null;
  lat: number;
  lng: number;
  photos: string[] | null;
  profile_completion: number;
  green_diamonds: number;
  like_received_count: number;
  times_shown_count: number;
  last_seen_at: string;
  boost_until: string | null;
  relationship_goal: string | null;
  /** Seed (test) profili: gercek adaylar tukenmeden gosterilmez. */
  is_seed_profile: boolean | null;
}

interface ProfileCard {
  user_id: string;
  name: string;
  age: number;
  city: string | null;
  bio: string | null;
  photos: string[] | null;
  distance_km: number;
  /** 0 = kullanicinin radius'u icinde, 3 = en uzak. Siralamada birincil anahtar. */
  distance_tier: number;
  question_count: number;
  profile_completion: number;
  is_boosted: boolean;
  question_info: QuestionInfo;
  relationship_goal: string | null;
  /** Yalnız sahibinin görünür yaptığı etiketler (spec 2026-10-06); yoksa alan yok. */
  identity?: VisibleIdentity;
  /**
   * Aktiflik rozeti (2.0.18): "today" | "week" | null — last_seen_at'ten kaba kova, ham zaman
   * damgasi sizmaz (utils/activity-signal). Seed profilde her zaman null (presence ritmi yapay).
   */
  activity: ActivitySignal | null;
}

export class MatchingService {
  /**
   * Discover candidates for a user.
   */
  async discover(
    userId: string,
    page = 1,
    media: { active: boolean } = { active: false },
  ): Promise<{
    cards: ProfileCard[];
    page: number;
    has_more: boolean;
    empty_reason?: DiscoverEmptyReason;
  }> {
    assertUuid(userId, "userId");
    // 1. Get current user + already-swiped IDs + basarisiz quiz gecmisi in parallel
    const [userResult, swipedResult, matchResult, retryHistory, retryDays] = await Promise.all([
      supabase
        .from("users")
        .select(
          "id, gender, gender_pref, gender_pref_set_at, pref_consent_status, age_pref_min, age_pref_max, match_radius_km, lat, lng, passport_lat, passport_lng, preferred_languages, locale, is_test_admin",
        )
        .eq("id", userId)
        .eq("is_deleted", false)
        .maybeSingle(),
      supabase
        .from("swipes")
        .select("target_id, action, created_at")
        .eq("swiper_id", userId)
        // Siralamasiz kesme, duzeltilen aday sorgusu bug'inin ayni sinifi:
        // tavan asilirsa rastgele bir alt kume gelir ve swipe edilmis
        // profiller discover'a geri doner. En yeniden basla.
        .order("created_at", { ascending: false })
        .limit(5000),
      supabase
        .from("matches")
        // Pasif eslesme de okunur: aktif olan dislanir (eskisi gibi), pasif olan yalniz tekrar
        // hakkini kapatir (eslesip ayrilmis biri "basarisiz quiz" diye geri donmesin).
        .select("user1_id, user2_id, is_active")
        .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
        .order("matched_at", { ascending: false })
        .limit(5000),
      // Basarisiz quiz'in hedefine tek tekrar (quiz-retry.service). Tek hafif sorgu, paralel.
      quizRetryService.loadSolverHistory(userId),
      quizRetryService.getRetryDays(),
    ]);

    const { data: user, error: userError } = userResult;
    if (userError || !user) throw Errors.USER_NOT_FOUND();

    // Tercih SECILMEDEN deste kurulmaz. `gender_pref` DB varsayilani 'BOTH'
    // (legacy/001) — set_at bos iken bu bir secim degil, "henuz sorulmadi"dir.
    // Mobil complete-profile'dan hemen sonra discover'i onceden ceker, tercih
    // adimi (PATCH /me) SONRA gelir ve deste yenilenmez: prod 29 Eyl-3 Eki,
    // tercihi WOMAN olan 9 erkek bu filtresiz desteden 55 erkek kart kaydirdi.
    // Mobil kurulum kapisi da tercihi zorunlu sayar (`setupComplete` →
    // `hasGenderPref`); hata, onceden cekmeyi bozar ve Discover acilinca deste
    // dogru filtreyle yeniden cekilir.
    // Rızasını reddeden kullanıcının tercihi saklanmaz (KVKK m.6, migration 075) — "Herkes"
    // modunda deste kurulur; set_at boş olsa da bu bir seçimdir.
    if (!user.gender_pref_set_at && user.pref_consent_status !== "DECLINED") throw Errors.PROFILE_INCOMPLETE();

    // Dil tercihleri + canli hedef ayarlari (app_config, 60 sn onbellekli — istek basina DB yok)
    const [userLanguages, dormantDays, mutualMatch, inactiveExcludeDays, unansweredCap, seedVisible] = await Promise.all([
      userLanguageService.getUserLanguages(userId),
      appConfigService.getDiscoverDormantDays(),
      appConfigService.getMutualMatchEnabled(),
      appConfigService.getDiscoverInactiveExcludeDays(),
      appConfigService.getDiscoverUnansweredMatchCap(),
      appConfigService.getSeedDiscoverVisible(),
    ]);
    const viewerBucket = bucketOf(user);
    if (mutualMatch && !viewerBucket) throw Errors.PROFILE_INCOMPLETE();

    // Determine location (passport overrides real)
    const myLat = (user.passport_lat as number | null) ?? user.lat;
    const myLng = (user.passport_lng as number | null) ?? user.lng;

    if (myLat == null || myLng == null) {
      throw Errors.PROFILE_INCOMPLETE();
    }

    const maxRadius: number = user.match_radius_km ?? 100;

    const { data: swipedRows } = swipedResult;
    const { data: matchRows } = matchResult;

    // Get blocked user IDs (both directions)
    const [blockedIds, blockerIds] = await Promise.all([
      blockService.getBlockedIds(userId),
      blockService.getBlockerIds(userId),
    ]);

    const matchedEverIds = new Set<string>();
    const activeMatchIds = new Set<string>();
    for (const m of matchRows ?? []) {
      const otherId = m.user1_id === userId ? (m.user2_id as string) : (m.user1_id as string);
      matchedEverIds.add(otherId);
      if (m.is_active) activeMatchIds.add(otherId);
    }

    // Basarisiz quiz gecmisi: tekrar adayi (bekleme dolmus ya da soru degisikligiyle dolabilecek)
    // swipe dislamasindan muaf tutulur; kesin karar soru zamanlari okununca (adim 5.7). Hakki
    // bitmis / ozellik kapali hedef swipe satiri olmasa da (undo) dislanir — sunucu quiz'i reddeder.
    const retryPending = new Map<string, { sessions: RetrySessionRow[]; lastFailedAt: Date }>();
    const historyExcluded = new Set<string>();
    for (const [targetId, sessions] of retryHistory ?? []) {
      if (matchedEverIds.has(targetId)) continue;
      const { verdict, lastFailedAt } = evaluateRetry(sessions, { retryDays, now: new Date() });
      if ((verdict === "eligible" || verdict === "cooldown") && lastFailedAt) {
        retryPending.set(targetId, { sessions, lastFailedAt });
      } else if (verdict === "exhausted" || verdict === "disabled") {
        historyExcluded.add(targetId);
      }
    }

    const excludedIds = new Set<string>([userId, ...blockedIds, ...blockerIds, ...activeMatchIds, ...historyExcluded]);
    for (const row of swipedRows ?? []) {
      const targetId = row.target_id as string;
      // Yalniz basarisizliktan ONCE atilmis LIKE muaf: quiz LIKE'tan sonra baslar; REJECT kalici kalir.
      // Yenilenmis LIKE (tekrar hakki kullanildi, quiz baslamadi) ilk LIKE gibi desteden cikar.
      const pending = retryPending.get(targetId);
      const likedBeforeFailure =
        pending != null && Date.parse(row.created_at as string) < pending.lastFailedAt.getTime();
      if (row.action === "LIKE" && likedBeforeFailure) continue;
      excludedIds.add(targetId);
    }
    for (const targetId of retryPending.keys()) {
      if (excludedIds.has(targetId)) retryPending.delete(targetId);
    }

    // Izleyicinin dilleri: adim 3 (seed on-filtresi) ve adim 5.6 (dil kapisi) ayni liste.
    const langPrefs = izleyiciDilleri(
      user.preferred_languages as string[] | null, userLanguages, user.locale as string | null,
    );

    // 3. Query candidates
    // Dislama sorguya tasindi: eskiden 50 satir SIRALAMASIZ cekilip dislama
    // sonrasinda bellekte yapiliyordu, yani havuzun bir kismi hicbir izleyiciye
    // gorunmuyordu (prod: 72 adayin 22'si).
    // `.not()` degeri HAM PostgREST sozdizimi olarak gecirir (postgrest-js
    // sanitize etmez, parantez eklemez): dizi verilirse URL `id=not.in.a,b`
    // olur ve PostgREST parse hatasi doner. Parantezi biz kuruyoruz, degerleri
    // de UUID suzgecinden geciriyoruz — bicim disi bir id filtreyi bozamaz.
    const excludeList = [...excludedIds].filter(isUuid).slice(0, MAX_EXCLUDE_IDS);
    const excludeFilter = `(${excludeList.join(",")})`;

    // Dislama zincirin BASINDA (filtreler AND, sira URL'i degistirmez): postgrest-js >= 2.120'de
    // `.not(col, "is", null)` satir tipini daraltiyor; daraltilmis zincire sonradan `.not("id", "in")`
    // eklemek TS2589 "excessively deep" veriyordu.
    let candidateBase = supabase
      .from("users")
      .select(
        "id, name, bio, age, gender, city, lat, lng, photos, profile_completion, green_diamonds, like_received_count, times_shown_count, last_seen_at, boost_until, relationship_goal, is_seed_profile",
      );
    if (excludeList.length > 0) {
      candidateBase = candidateBase.not("id", "in", excludeFilter);
    }

    let query = candidateBase
      .eq("is_deleted", false)
      .eq("is_banned", false)
      // email_verified filtresi YOK (2026-10-04): doğrulanmamış kullanıcı da havuzda görünür
      // (havuz küçük, giriş artık doğrulamasız). Kötüye kullanım kapısı yazmada: eşleşmeye
      // mesaj/medya/soru göndermek doğrulama ister (middleware/emailVerifiedGuard).
      .not("lat", "is", null)
      .not("lng", "is", null)
      // Gercek kullanicilar ONCE cekilir: seed'ler (416 profil) surekli "cevrimici"
      // ritmi tuttugu icin salt last_seen_at siralamasinda tavani doldurur ve
      // gercek adaylar 500'un disinda kalabilir. Bu anahtar bellekteki
      // siralamayla ayni (adim 7) — seed'ler her zaman en sonda.
      .order("is_seed_profile", { ascending: true, nullsFirst: true })
      // `id` ikincil anahtar: `last_seen_at` esitliginde tiebreak yoksa kesme
      // noktasi yine belirsizlesir ve havuz 500'u astiginda ayni bug'in kucuk
      // bir versiyonu geri gelir.
      // NULL'lar sona: Postgres DESC'te varsayilan NULLS FIRST; hic gorulmemis hesaplar (5.8'de zaten
      // dislanir) 500'luk tavanda aktif adaylarin onune gecmesin.
      .order("last_seen_at", { ascending: false, nullsFirst: false })
      .order("id", { ascending: true })
      .limit(CANDIDATE_FETCH_LIMIT);

    // Seed profiller (`is_seed_profile`) HERKESE gorunur — soguk baslangic havuzu.
    // Diger test hesaplari (tester_*, magaza inceleme hesaplari) yalniz test admin'e.
    // Seed'in `is_test_account` bayragi yerinde kalir: botun yazma kapisi iki bayragi
    // birden ister (`botYazabilir`), o yuzden gorunurluk burada ayrica acilir.
    // `seed_discover_visible` kapaliysa (migration 092) seed de diger test hesaplari gibi
    // yalniz test admin'e gorunur — bayraklara dokunulmaz (seed giris engeli auth'ta durur).
    if (!user.is_test_admin) {
      query = seedVisible
        ? query.or("is_test_account.eq.false,is_seed_profile.eq.true")
        : query.eq("is_test_account", false);
    }

    // Seed dil on-filtresi: 500 tavani dil kapisindan (5.6) ONCE kesiyor. 416 TR seed taze
    // presence ritmiyle tavani doldurunca baska dildeki seed'ler (ilk dalga: it) sorgudan hic
    // donmuyordu. Seed'in dili `users.locale` — botun dil paketi de ayni alandan secilir
    // (seed-locale). Gercek kullanici filtrelenmez; kesin karar yine 5.6'daki soru dili.
    const seedLangFilter = seedLanguageFilter(langPrefs);
    if (seedLangFilter) query = query.or(seedLangFilter);

    // Age filter
    if (user.age_pref_min != null) {
      query = query.gte("age", user.age_pref_min);
    }
    if (user.age_pref_max != null) {
      query = query.lte("age", user.age_pref_max);
    }

    // Cinsiyet tercihi. Karşılıklı kural (compatibility.ts): aday benim istediğim kovada
    // VE adayın tercihi benim kovamı kapsıyor. Test hesabı `.or()`'u ile AND'lenir
    // (PostgREST birden çok `or=` parametresini AND'ler).
    if (mutualMatch && viewerBucket) {
      query = query.in("gender", [...wantsOf(user)]).or(candidatePrefFilter(viewerBucket));
    } else if (user.gender_pref && user.gender_pref !== "BOTH") {
      query = query.eq("gender", user.gender_pref);
    }

    const { data: candidates, error: candError } = await query;

    if (candError) {
      console.error("[matching] Candidate query error:", candError);
      throw Errors.SERVER_ERROR();
    }

    if (!candidates || candidates.length === 0) {
      return { cards: [], page, has_more: false, empty_reason: "no_candidates" };
    }

    // 4. Sert mesafe filtresi YOK — aday tier ile isaretlenir ve siralamada
    // yakin olan garanti once tuketilir (bkz. adim 7). Prod olcumunde mesafe
    // adaylarin %72'sini siliyor ve izleyicilerin %31'ini tek basina sifira
    // dusuruyordu.
    const filtered: (CandidateRow & {
      distance_km: number;
      distance_tier: number;
      distance_boundary_km: number;
    })[] = [];
    for (const c of candidates as CandidateRow[]) {
      if (excludedIds.has(c.id)) continue;

      const dist = haversineDistance(myLat, myLng, c.lat, c.lng);
      const { tier, boundaryKm } = resolveDistanceTier(dist, maxRadius);

      filtered.push({
        ...c,
        distance_km: Math.round(dist * 10) / 10,
        distance_tier: tier,
        distance_boundary_km: boundaryKm,
      });
    }

    // 5. Batch fetch question stats for candidates (single query — count derived in-memory)
    const candidateIds = filtered.map((c) => c.id);
    const questionCountMap = new Map<string, number>();
    const questionInfoMap = new Map<string, QuestionInfo>();
    const questionLocalesByUser = new Map<string, string[]>();
    const rowsByUser = new Map<string, any[]>();

    if (candidateIds.length > 0) {
      // PostgREST sorgusu URL'de gider: 486 aday icin tek `.in()` ~18 KB olur ve istek
      // "TypeError: fetch failed" ile patlar. Hata YAKALANMADIGI icin questionStats bos
      // kaliyor, her adayin soru sayisi 0 sayiliyor ve discover TAMAMEN bosaliyordu
      // (canli olay 2026-09-17: seed profiller acilinca havuz 70 -> 486, tum kullanicilar
      // icin `no_candidates`). Ayni tuzak seed hattinda uc kez yasanmisti.
      const ID_PARCA = 100;
      const questionStats: Array<Record<string, any>> = [];
      for (let i = 0; i < candidateIds.length; i += ID_PARCA) {
        const { data: parca, error: parcaError } = await this.loadQuestionChunk(
          candidateIds.slice(i, i + ID_PARCA), media.active,
        );
        if (parcaError) {
          // Sessizce bos donmek "aday yok" gibi gorunur; bu yanlis sonuc, hatadan beterdir.
          console.error('[matching] question stats query error:', parcaError.message);
          throw Errors.SERVER_ERROR();
        }
        if (parca) questionStats.push(...parca);
      }

      // Tek gecisde indeksle. Onceki kod her aday icin questionStats'i bastan
      // filtreliyordu (O(aday x soru)); limit 50 -> 500 ile bu yuk kabul edilemez.
      for (const row of questionStats) {
        const uid = row.user_id as string;
        const rows = rowsByUser.get(uid);
        if (rows) rows.push(row);
        else rowsByUser.set(uid, [row]);
      }

      // 5.2 — Enrich candidates with question info (category + difficulty [+ medya rozetleri])
      const badgeLangs = media.active ? langPrefs : null;
      for (const cId of candidateIds) {
        const userQuestions = rowsByUser.get(cId) ?? [];

        questionCountMap.set(cId, userQuestions.length);
        questionLocalesByUser.set(
          cId,
          userQuestions.map((q: any) => questionLocale(q.locale)),
        );
        questionInfoMap.set(cId, buildQuestionInfo(userQuestions, badgeLangs));
      }
    }

    // 5.5 — Filter out users with < 2 questions (not discoverable)
    let discoverableFiltered = filtered.filter((c) => {
      const qCount = questionCountMap.get(c.id) ?? 0;
      return qCount >= 2;
    });

    // Hard gate: must have at least 1 photo (profile-setup-gate enforcement)
    discoverableFiltered = discoverableFiltered.filter((c) => {
      const photoCount = c.photos?.length ?? 0;
      return photoCount >= 1;
    });

    // 5.6 — Dil kapisi artik ELEMEZ (karar K3, 2026-11-17): izleyicinin dillerinde toplam >= 2 soru
    // yoksa gercek aday "yabanci dil" grubuna duser ve seed'in onunde, kendi dilindekilerin arkasinda
    // gelir (bkz. discover-rank.ts). Kesin gorunmezlik yine 5.5'teki soru sayisi (< 2). Seed'in dil
    // on-filtresi sorguda (seedLanguageFilter) aynen durur. Ek sorgu yok: yerel soru dilleri kullanilir.
    // Seed DEGISMEZ: dil kapisini gecemeyen seed eskisi gibi elenir (yanit verecek AI yalniz
    // izleyicinin okuyabildigi dilde sorusu olanlar).
    const ownLanguageIds = new Set<string>();
    discoverableFiltered = discoverableFiltered.filter((c) => {
      const own = passesLanguageGate(questionLocalesByUser.get(c.id) ?? [], langPrefs);
      if (own) ownLanguageIds.add(c.id);
      return own || c.is_seed_profile !== true;
    });

    // 5.7 — Tekrar adayinin kesin karari: bekleme dolmadiysa hedef izleyicinin dilinde YENI soru
    // eklemis olmali (son basarisizliktan sonra olusturulmus). Kalan beklemedekiler elenir.
    const retryIds = new Set<string>();
    if (retryPending.size > 0) {
      const retryNow = new Date();
      discoverableFiltered = discoverableFiltered.filter((c) => {
        const sessions = retryPending.get(c.id)?.sessions;
        if (!sessions) return true;
        const questionCreatedAts = (rowsByUser.get(c.id) ?? [])
          .filter((q: any) => langPrefs.includes(questionLocale(q.locale)))
          .map((q: any) => (q.created_at as string | null) ?? null);
        const { verdict } = evaluateRetry(sessions, { retryDays, now: retryNow, questionCreatedAts });
        if (verdict !== "eligible") return false;
        retryIds.add(c.id);
        return true;
      });
    }

    // 5.8 — Uzun suredir gorulmeyen gercek aday desteden CIKAR (app_config.discover_inactive_exclude_days,
    // varsayilan 30; 0 = kapali). 2026-11-09: hedeflerin %79'u eslesme aninda >=3 gundur gorulmemisti,
    // 208 eslesmenin 4'u konusmaya dondu. Seed haric (presence ritmi yapay). Dil kapisindan SONRA:
    // bos destede "dil" ile "kimse aktif degil" ayrilabilsin (empty_reason).
    const now = new Date();
    const beforeInactiveCount = discoverableFiltered.length;
    discoverableFiltered = excludeLongInactive(discoverableFiltered, inactiveExcludeDays, now.getTime());

    // Cevapsiz eslesmesi yigilmis adaylar (son 30 gunde >= cap eslesmesinde hic yazmamis) — 5 dk
    // surec ici onbellekli tek RPC; hata Discover'i bozmaz (bos kume, tavan o istekte uygulanmaz).
    const heavyUnanswered = discoverableFiltered.length > 0
      ? await unansweredMatchService.heavyUnansweredIds(unansweredCap, now)
      : new Set<string>();

    // 6. Score each candidate
    // Uyuyan aday: son `dormantDays` gundur gorulmemis (last_seen_at — presence heartbeat'i
    // yazar; last_active_at yalniz resume'da yazildigi icin guvenilmez). Prod 29 Eyl-3 Eki:
    // 15 eslesmenin 2'sinde yanit geldi, kohort disi 8 karsi tarafin 7'si Haziran-Eylul'den
    // beri gorulmuyordu. Sert filtre DEGIL (o is 5.8'in): esik ile dislama arasindakiler sona.
    const dormantCutoff = dormantDays > 0 ? now.getTime() - dormantDays * DAY_MS : null;
    const isDormant = (lastSeenAt: string | null): boolean =>
      dormantCutoff != null && (lastSeenAt == null || new Date(lastSeenAt).getTime() < dormantCutoff);
    const isBoostActive = (boostUntil: string | null): boolean =>
      boostUntil != null && new Date(boostUntil) > now;

    const scored = discoverableFiltered.map((c) => {
      const photoCount = c.photos?.length ?? 0;
      const qCount = questionCountMap.get(c.id) ?? 0;

      const desirability = scoringService.desirabilityScore(c.like_received_count, c.times_shown_count);
      const engagement = scoringService.engagementScore(c.green_diamonds, 0); // quizCompletionRate not available yet
      const recency = scoringService.recencyScore(c.last_seen_at);
      // Denominator tier'in ust siniri — boylece "yakin olan daha iyi" her tier'in
      // ICINDE de calisir. maxRadius kullanilsaydi tier 1-3'un hepsi 0 alirdi.
      const distance = scoringService.distanceScore(c.distance_km, c.distance_boundary_km);
      const profile = scoringService.profileScore(c.profile_completion, photoCount, !!c.bio);

      const score = scoringService.totalScore({
        desirability,
        engagement,
        recency,
        distance,
        profile,
        boostActive: isBoostActive(c.boost_until),
      });

      return {
        candidate: c,
        score,
        questionCount: qCount,
        tier: c.distance_tier,
        groupRank: discoverGroupRank(
          c.is_seed_profile === true, isDormant(c.last_seen_at), ownLanguageIds.has(c.id), heavyUnanswered.has(c.id),
        ),
        retry: retryIds.has(c.id) ? 1 : 0,
      };
    });

    // 7. Grup (aktif gercek kendi dili -> aktif gercek yabanci dil -> seed -> cevapsizi yigilmis aktif gercek
    // -> uyuyan gercek; bkz. discover-rank.ts), sonra tier artan, sonra tier icinde skor azalan.
    // Aktif gercek kullanici her zaman en onde: uzak bir aktif aday bile yakin bir seed'in onundedir.
    // Seed'ler (yanit veren AI profiller) uyuyan gercek kullanicilarin ONUNDE: yanit vermeyecek
    // biriyle eslesmek ilk gunu oldurur (29 Eyl-3 Eki: 15 eslesmenin 2'sinde yanit, 12/15 kullanici
    // eslesmeden 5 dk sonra ayrildi). Uyuyanlar sert filtrelenmez, listenin sonunda kalir.
    // Boost (+50) tier'i asamaz: boostlu uzak aday yakinlarin onune gecmez,
    // kendi tier'inin icinde yukselir. Bilincli — boost gorunurluk satar,
    // mesafe algisini bozmaz.
    // Tekrar profili (basarisiz quiz'in hedefi, adim 5.7) KENDI grubunun sonunda: grup sirasi yanit
    // olasiligini kodlar (asil tutma kaldiraci), o yuzden tekrar edilen aktif gercek kisi yeni bir
    // seed'in onunde kalir; grup icinde ise gorulmemis profiller once gelir.
    scored.sort((a, b) =>
      a.groupRank - b.groupRank || a.retry - b.retry || a.tier - b.tier || b.score - a.score);

    // 8. Paginate
    const start = (page - 1) * PAGE_SIZE;
    const pageItems = scored.slice(start, start + PAGE_SIZE);
    const hasMore = start + PAGE_SIZE < scored.length;

    // 9. Increment times_shown_count + gösterim kaydı (LIKE / quiz/start kapısı, served-gate) —
    // ikisi paralel; gösterim yazımı hata fırlatmaz, Discover'ı bozmaz.
    if (pageItems.length > 0) {
      const shownIds = pageItems.map((s) => s.candidate.id);
      await Promise.all([
        supabase.rpc("increment_times_shown", { user_ids: shownIds }),
        servedGate.recordServed(userId, shownIds),
      ]);
    }

    // 10. Build profile cards
    const cards: ProfileCard[] = pageItems.map((s) => ({
      user_id: s.candidate.id,
      name: s.candidate.name,
      age: s.candidate.age,
      city: s.candidate.city,
      bio: s.candidate.bio,
      photos: s.candidate.photos,
      distance_km: s.candidate.distance_km,
      distance_tier: s.candidate.distance_tier,
      question_count: s.questionCount,
      profile_completion: s.candidate.profile_completion,
      is_boosted: isBoostActive(s.candidate.boost_until),
      question_info: questionInfoMap.get(s.candidate.id) ?? buildQuestionInfo([], media.active ? langPrefs : null),
      relationship_goal: s.candidate.relationship_goal,
      activity: s.candidate.is_seed_profile === true ? null : activitySignal(s.candidate.last_seen_at, now.getTime()),
    }));

    // 11. Görünür kimlik/yönelim etiketleri — sayfadaki ≤10 kart için tek sorgu (süs bilgi: düşerse etiketsiz).
    await this.attachIdentities(cards);

    // empty_reason HAVUZUN neden bos oldugunu anlatir; sayfa sonuna gelmek havuz sebebi degildir
    // (has_more=false zaten onu soyluyor), bu yuzden `scored` doluyken sebep gonderilmez.
    // Dil kapisi artik elemedigi icin 'language' bu yoldan uretilmez (mobil enum'u korur); havuz
    // 5.5 (soru/foto) veya 5.7 (tekrar bekleme) sonrasi bossa sebep 'no_candidates'.
    if (scored.length === 0) {
      return { cards, page, has_more: hasMore, empty_reason: emptyReasonOf(0, beforeInactiveCount) };
    }

    return { cards, page, has_more: hasMore };
  }

  /**
   * Swipe on a user (LIKE or REJECT).
   */
  async swipe(swiperId: string, targetId: string, action: "LIKE" | "REJECT") {
    // Self-swipe check
    if (swiperId === targetId) {
      throw Errors.SELF_SWIPE();
    }

    // Gösterim kapısı + engel (kehanet açığı): her yan etkiden (yenileme, günlük hak, satır) ÖNCE.
    // Discover'ın göstermediği bilinen bir UUID'ye LIKE var olmayan hedefle aynı 404'ü alır.
    // REJECT kapısız (yan etkisiz, sızıntısız).
    if (action === "LIKE") await servedGate.assertReachable(swiperId, targetId);

    // Check for existing swipe (idempotent — fire-and-forget safe)
    const { data: existing } = await supabase
      .from("swipes")
      .select("id, action, created_at")
      .eq("swiper_id", swiperId)
      .eq("target_id", targetId)
      .maybeSingle();

    if (existing) {
      // Basarisiz quiz'in hedefi Discover'a geri donduyse (quiz-retry) ikinci LIKE yeni satir
      // acamaz (UNIQUE swiper+target) — mevcut satir yenilenir, gunluk hak bir kez daha harcanir.
      if (existing.action === "LIKE" && action === "LIKE") {
        // Yenileme de günlük hak harcar: uyumsuz çifte (ör. anahtar açılmadan önceki eski LIKE)
        // hak yakılmaz, beğeni yenilenmez.
        await pairCompatibilityService.assertCompatible(swiperId, targetId);
        await quizRetryService.renewLike(swiperId, targetId, existing.id as string, existing.created_at as string);
      }
      return { matched: false };
    }

    // Karşılıklı eşleşme (anahtar açıkken): Discover'ın göstermediği birine doğrudan API ile
    // beğeni atılamaz. REJECT zararsız, kontrol edilmez. Günlük hak bu kontrolden SONRA harcanır.
    if (action === "LIKE") await pairCompatibilityService.assertCompatible(swiperId, targetId);

    // Daily swipe limit check + increment
    await subscriptionService.incrementDailySwipes(swiperId);

    // Question compatibility is checked at quiz start, not at swipe time

    // Insert swipe
    const { error: swipeError } = await supabase
      .from("swipes")
      .insert({ swiper_id: swiperId, target_id: targetId, action });

    if (swipeError) {
      // Race condition: another request inserted between our check and insert
      if (swipeError.code === "23505") {
        return { matched: false };
      }
      console.error("[matching] Swipe insert error:", swipeError);
      throw Errors.SERVER_ERROR();
    }

    // If LIKE, increment like_received_count
    // Match is only created via quiz completion (quiz.service.ts → completeSession)
    if (action === "LIKE") {
      await supabase.rpc("increment_like_received", { target_user_id: targetId });
    }

    return { matched: false };
  }

  /** Discover soru ozeti parcasi; 084 medya kolonlari yalniz kapi acikken (bkz. DISCOVER_QUESTION_*). */
  private loadQuestionChunk(userIds: string[], withMedia: boolean) {
    const questions = supabase.from("questions");
    return withMedia
      ? questions.select(DISCOVER_QUESTION_MEDIA_COLUMNS).in("user_id", userIds)
      : questions.select(DISCOVER_QUESTION_COLUMNS).in("user_id", userIds);
  }

  /** Undo kartinin soru ozeti; 084 medya kolonlari yalniz kapi acikken (bkz. UNDO_QUESTION_*). */
  private loadTargetQuestions(targetId: string, withMedia: boolean) {
    const questions = supabase.from("questions");
    return withMedia
      ? questions.select(UNDO_QUESTION_MEDIA_COLUMNS).eq("user_id", targetId)
      : questions.select(UNDO_QUESTION_COLUMNS).eq("user_id", targetId);
  }

  /**
   * Undo izleyicisi (mesafe); kapi acikken rozet dilleri icin `preferred_languages, locale` da ayni
   * istekte okunur (ek istek yok). Iki literal: bkz. DISCOVER_QUESTION_*.
   */
  private loadUndoViewer(userId: string, withMedia: boolean) {
    const users = supabase.from("users");
    return withMedia
      ? users.select("lat, lng, passport_lat, passport_lng, match_radius_km, preferred_languages, locale").eq("id", userId).single()
      : users.select("lat, lng, passport_lat, passport_lng, match_radius_km").eq("id", userId).single();
  }

  /**
   * Undo rozetleri icin izleyicinin dilleri (discover listeyi zaten kuruyor). Kaynak sirasi
   * `izleyiciDilleri` / quiz `resolveSolverLanguages` ile ayni; user_languages yalniz tercih bossa okunur.
   */
  private async viewerLanguages(
    userId: string,
    viewer: Record<string, unknown> | null,
  ): Promise<string[]> {
    const preferred = (viewer?.preferred_languages as string[] | null | undefined) ?? null;
    const fromTable = preferred && preferred.length > 0 ? [] : await userLanguageService.getUserLanguages(userId);
    return izleyiciDilleri(preferred, fromTable, (viewer?.locale as string | null | undefined) ?? null);
  }

  /** Kartlara görünür kimlik etiketlerini ekler (yerinde). Arama düşerse kartlar etiketsiz kalır. */
  private async attachIdentities(cards: ProfileCard[]): Promise<void> {
    const identities = await identityService.visibleForSafe(cards.map((c) => c.user_id));
    for (const card of cards) {
      const identity = identities.get(card.user_id);
      if (identity) card.identity = identity;
    }
  }

  /**
   * Undo the last swipe (delete the swipe record and return the card).
   */
  async undoSwipe(userId: string, targetId: string, media: { active: boolean } = { active: false }): Promise<ProfileCard> {
    assertUuid(targetId, "targetId");

    // Basarisiz quiz'in kilitli hedefi geri getirilmez: undo eskiden bedava tekrar yoluydu, simdi
    // quiz'i baslatilamayan bir kart icin undo hakki harcatirdi (quiz-retry).
    await quizRetryService.assertNotLocked(userId, targetId);

    // Engelli / silinmis hedefin karti (kimlik etiketleri dahil) donmez. Kontrol, swipe satiri
    // silinmeden ve undo hakki dusmeden ONCE: reddedilen undo hicbir yan etki birakmaz.
    if (await blockService.isBlocked(userId, targetId)) throw Errors.USER_NOT_FOUND();

    // Fetch the target user's card data to return
    const { data: user, error: userError } = await supabase
      .from("users")
      .select("id, name, age, city, bio, photos, lat, lng, profile_completion, boost_until, relationship_goal, last_seen_at, is_seed_profile")
      .eq("id", targetId)
      .eq("is_deleted", false)
      .maybeSingle();

    if (userError || !user) throw Errors.USER_NOT_FOUND();

    // Check daily undo limit
    await subscriptionService.incrementDailyUndos(userId);

    // Delete the swipe record
    const { error, count } = await supabase
      .from("swipes")
      .delete({ count: "exact" })
      .eq("swiper_id", userId)
      .eq("target_id", targetId);

    if (error) {
      console.error("[matching] Undo swipe error:", error);
      throw Errors.SERVER_ERROR();
    }
    if (count === 0) throw Errors.SESSION_NOT_FOUND();

    // Get question info
    const { data: questions } = await this.loadTargetQuestions(targetId, media.active);
    const userQuestions = (questions ?? []) as QuestionSummaryRow[];

    // Calculate distance
    const { data: me } = await this.loadUndoViewer(userId, media.active);

    const myLat = (me?.passport_lat as number | null) ?? me?.lat;
    const myLng = (me?.passport_lng as number | null) ?? me?.lng;
    const dist = myLat && myLng ? haversineDistance(myLat, myLng, user.lat, user.lng) : 0;
    // discover ile ayni fonksiyon — undo edilen kart listenin basina eklendigi
    // icin tier'i digerleriyle tutarli olmali.
    const { tier: distanceTier } = resolveDistanceTier(
      dist,
      (me?.match_radius_km as number | null) ?? 100,
    );

    const now = new Date();
    const isBoostActive = user.boost_until != null && new Date(user.boost_until) > now;
    // Rozetler discover'daki gibi izleyicinin dillerinden; kapi kapaliyken dil okunmaz (ek istek yok).
    const badgeLangs = media.active ? await this.viewerLanguages(userId, me) : null;

    const card: ProfileCard = {
      user_id: user.id,
      name: user.name,
      age: user.age,
      city: user.city,
      bio: user.bio,
      photos: user.photos,
      distance_km: Math.round(dist * 10) / 10,
      distance_tier: distanceTier,
      question_count: userQuestions.length,
      profile_completion: user.profile_completion,
      is_boosted: isBoostActive,
      question_info: buildQuestionInfo(userQuestions, badgeLangs),
      relationship_goal: user.relationship_goal,
      activity: user.is_seed_profile === true ? null : activitySignal(user.last_seen_at as string | null, now.getTime()),
    };

    const identity = (await identityService.visibleForSafe([targetId])).get(targetId);
    return identity ? { ...card, identity } : card;
  }

  /**
   * Get all active matches for a user.
   *
   * `locale`: ses/foto son mesaj onizlemesinin dili. Eskiden her dilde sabit
   * Turkce ("🎤 Sesli mesaj") donuyordu; istemci metni oldugu gibi gosteriyor.
   */
  async getMatches(userId: string, locale: SupportedLocale) {
    assertUuid(userId, "userId");

    const { data: matches, error } = await supabase
      .from("matches")
      .select("id, user1_id, user2_id, matched_at, is_active")
      .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
      .eq("is_active", true)
      .order("matched_at", { ascending: false });

    if (error) {
      console.error("[matching] Get matches error:", error);
      throw Errors.SERVER_ERROR();
    }

    if (!matches || matches.length === 0) return [];

    const matchIds = matches.map((m) => m.id as string);

    // Gather other user IDs
    const otherIds = matches.map((m) =>
      m.user1_id === userId ? (m.user2_id as string) : (m.user1_id as string),
    );

    // Karsi kullanicilar + eslesme basina TEK ozet satiri (son mesaj + okunmamis, migration 070).
    // Eskiden tum eslesmelerin tum mesajlari cekilip JS'te ilki seciliyordu: cevap sohbet
    // gecmisiyle sinirsiz buyuyor, PostgREST max-rows (1000) sonrasini sessizce kesiyordu.
    const [usersResult, ozetResult] = await Promise.all([
      supabase
        .from("users")
        .select("id, name, age, city, photos, bio, is_online, last_seen_at")
        .in("id", otherIds),
      supabase.rpc("match_list_summaries", { p_user_id: userId, p_match_ids: matchIds }),
    ]);

    const otherMap = new Map<string, (typeof usersResult.data extends (infer U)[] | null ? U : never)>();
    if (usersResult.data) {
      for (const o of usersResult.data) {
        otherMap.set(o.id as string, o);
      }
    }

    // Karsi kullanicilar okunamazsa her eslesme `user: null` donuyordu (sessiz). Liste bu haliyle
    // kullanilamaz: hata firlatilir ve loglanir.
    if (usersResult.error) {
      console.error("[matching] getMatches users error:", usersResult.error.message);
      throw Errors.SERVER_ERROR();
    }
    // Ozet okunamazsa liste yine doner (onizlemesiz, okunmamis 0) — eski davranis; ama sessiz degil.
    if (ozetResult.error) {
      console.error("[matching] match_list_summaries error:", ozetResult.error.message);
    }
    const ozetMap = new Map<string, MatchListSummary>();
    for (const ozet of (ozetResult.data ?? []) as MatchListSummary[]) {
      ozetMap.set(ozet.match_id, ozet);
    }

    return matches.map((m) => {
      const otherId = m.user1_id === userId ? (m.user2_id as string) : (m.user1_id as string);
      const other = otherMap.get(otherId);
      const ozet = ozetMap.get(m.id as string);
      // Mesajsiz eslesmede ozet satiri var ama son mesaj alanlari NULL.
      const lastMsg = ozet?.created_at ? ozet : undefined;
      const unread = ozet?.unread_count ?? 0;

      let lastMessagePreview: string | null = null;
      if (lastMsg) {
        if (lastMsg.audio_url) lastMessagePreview = `🎤 ${localeText(locale, "chat_preview", "voice")}`;
        else if (lastMsg.is_image) lastMessagePreview = `📷 ${localeText(locale, "chat_preview", "photo")}`;
        else lastMessagePreview = lastMsg.content;
      }

      return {
        match_id: m.id,
        matched_at: m.matched_at,
        last_message: lastMessagePreview,
        last_message_sent_at: lastMsg?.created_at ?? null,
        last_message_sender_id: lastMsg?.sender_id ?? null,
        unread_count: unread,
        user: other
          ? {
              user_id: other.id,
              name: other.name,
              age: other.age,
              city: other.city,
              photos: other.photos,
              bio: other.bio,
              is_online: other.is_online,
              last_seen: other.last_seen_at,
            }
          : null,
      };
    });
  }

  /**
   * Unmatch — deactivate a match.
   */
  async unmatch(userId: string, matchId: string) {
    const { data: match, error: fetchError } = await supabase
      .from("matches")
      .select("id, user1_id, user2_id, is_active")
      .eq("id", matchId)
      .maybeSingle();

    if (fetchError || !match) {
      throw Errors.NOT_MATCHED();
    }

    // Ensure user is part of the match
    if (match.user1_id !== userId && match.user2_id !== userId) {
      throw Errors.NOT_MATCHED();
    }

    if (!match.is_active) {
      throw Errors.MATCH_INACTIVE();
    }

    const { error: updateError } = await supabase
      .from("matches")
      .update({ is_active: false })
      .eq("id", matchId);

    if (updateError) {
      console.error("[matching] Unmatch error:", updateError);
      throw Errors.SERVER_ERROR();
    }

    return { message: "Unmatched successfully" };
  }
}

export const matchingService = new MatchingService();
