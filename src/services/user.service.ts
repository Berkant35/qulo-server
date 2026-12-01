import type { UpdateLocationInput } from "../validators/user.validator.js";
import { cityService } from "./city.service.js";
import { supabase } from "../config/supabase.js";
import type { SupportedLocale } from "../constants/locales.js";
import { questionLocale } from "../constants/locales.js";
import { diamondService } from "./diamond.service.js";
import { referralService } from "./referral.service.js";
import { economyConfigService } from "./economy-config.service.js";
import { DEFAULT_PROFILE_MILESTONES } from "../types/economy-config.schema.js";
import { userLanguageService } from "./user-language.service.js";
import { moderateUploadedPhoto } from "./photo-moderation.service.js";
import { rainbowAccessService } from "./rainbow-access.service.js";
import { identityService } from "./identity.service.js";
import { AppError, Errors } from "../utils/errors.js";
import { assertUuid } from "../utils/validation.js";
import { haversineDistance } from "../utils/math.js";
import { normalizeUploadedImage, NORMAL_GORSEL_MIME } from "../utils/image-normalize.js";
import { DEGISMEZ_DOSYA_CACHE_CONTROL } from "../constants/storage.js";
import { MAX_PROFILE_PHOTOS } from "../constants/photos.js";
import { pgTextArrayLiteral } from "../utils/pg-array.js";
import { isKnownReasonCode } from "../constants/deletion-reasons.js";
import type { UpdateProfileInput, UpdateDetailsInput } from "../validators/user.validator.js";
import type { ClientPlatform } from "../utils/client-meta.js";

/** Herkese açık `photos` bucket URL'sinde depo yolunun başladığı yer. */
const PHOTO_STORAGE_MARKER = "/storage/v1/object/public/photos/";
/** PATCH /me cevabındaki profil sütunları (yazım ve salt okuma yolu aynı biçimi döner). */
const PROFILE_COLUMNS =
  "id, email, name, surname, bio, age, gender, gender_pref, gender_pref_set_at, pref_consent_status, match_radius_km, age_pref_min, age_pref_max, city, country, locale, lat, lng, photos, profile_completion, preferred_languages, purple_diamonds, green_diamonds, is_online, last_seen_at, email_verified, strict_language_mode, created_at";

/** `order`, `current`'ın yalnızca yeniden sıralanmışı mı (aynı öğeler, aynı adetlerle)? */
function isReordering(current: readonly string[], order: readonly string[]): boolean {
  if (current.length !== order.length) return false;
  const a = [...current].sort();
  const b = [...order].sort();
  return a.every((url, i) => url === b[i]);
}

/** Fotoğraf dizisi koşullu ekleme deneme sayısı (çakışmada güncel diziyle yeniden). */
const PHOTO_WRITE_ATTEMPTS = 3;
/** Bu kodlarla biten eklemede URL kesinlikle yazılmamıştır (yazım hiç denenmedi ya da satır eşleşmedi). */
const APPEND_NOT_WRITTEN_CODES = new Set(["MAX_PHOTOS_REACHED", "PHOTOS_CHANGED", "USER_NOT_FOUND"]);
/** Yükleme `${userId}/${Date.now()}.jpg` yazar: tek seviye, güvenli karakterli dosya adı. */
const PHOTO_FILE_NAME = /^[A-Za-z0-9._-]+$/;

/**
 * URL kullanıcının KENDİ klasöründe tek seviyeli bir dosyaysa depo yolu, değilse null.
 * `startsWith(userId/)` yetmez: `${userId}/../başkası/x.jpg` önekten geçer (path traversal).
 */
function ownPhotoPath(userId: string, url: string): string | null {
  const parts = url.split(PHOTO_STORAGE_MARKER);
  if (parts.length !== 2) return null;
  const [folder, file, ...rest] = parts[1].split("/");
  const safeFile = file !== undefined && file !== "." && file !== ".." && PHOTO_FILE_NAME.test(file);
  return folder === userId && rest.length === 0 && safeFile ? parts[1] : null;
}

export class UserService {
  async getMe(userId: string, platform?: ClientPlatform) {
    const { data: user, error } = await supabase
      .from("users")
      .select(
        "id, email, name, surname, bio, age, gender, gender_pref, gender_pref_set_at, pref_consent_status, match_radius_km, age_pref_min, age_pref_max, city, country, locale, lat, lng, photos, profile_completion, green_diamonds, purple_diamonds, rainbow_diamonds, has_reward_redemptions, is_test_admin, is_seed_profile, is_test_account, is_online, last_seen_at, push_token, email_verified, passport_city, passport_lat, passport_lng, boost_until, like_received_count, times_shown_count, badge_rewards_claimed, preferred_languages, completion_rewards_claimed, relationship_goal, subscription_plan, subscription_period, subscription_expires_at, daily_swipes_used, daily_swipes_reset_at, daily_undos_used, strict_language_mode, interests, question_count, acquisition_answered, created_at",
      )
      .eq("id", userId)
      .eq("is_deleted", false)
      .maybeSingle();

    if (error || !user) {
      throw Errors.USER_NOT_FOUND();
    }

    // user_details + soru dilleri paralel — ikisi de yalnizca userId'ye bagli,
    // seri beklemenin sebebi yok.
    const [detailsResult, questionLocaleResult] = await Promise.all([
      supabase
        .from("user_details")
        .select("height, weight, zodiac, job, school, smoking, alcohol, pets, music_type, personality")
        .eq("user_id", userId)
        .maybeSingle(),
      // Tavan economy config'te (migration 020; zod ust siniri 20), yani 100'e
      // asla yaklasilmaz — limit ve order, tavan degisirse belirsizlige karsi.
      supabase.from("questions").select("locale").eq("user_id", userId).order("order_num").limit(100),
    ]);
    const details = detailsResult.data;

    // Sorularin dil dagilimi: { tr: 3, en: 1 }. BILGI, teshis DEGIL.
    //
    // Bundan "kimseye gorunmuyorsun" cikarilamaz: kesif dil basina degil TOPLAM
    // sayiyor (matching.service.ts:242), yani izleyici tr+en okuyorsa {tr:1,en:1}
    // filtreyi gecer. Kesin gorunmezlik kosulu yalnizca `question_count < 2`.
    //
    // Sorgu patlarsa alan hic donmez (undefined), bos nesne degil — bos nesne
    // "hicbir dilde soru yok" demek ve bir DB hatasini kullaniciya profili
    // hakkinda yanlis bir teshis olarak gosterirdi. getMe'yi dusurmek de dogru
    // degil: yan bilgi, ekranin geri kalani calismali.
    let questionLocales: Record<string, number> | undefined;
    if (questionLocaleResult.error) {
      console.error("[getMe] question locales failed:", questionLocaleResult.error.message);
    } else {
      questionLocales = {};
      for (const row of questionLocaleResult.data ?? []) {
        const locale = questionLocale(row.locale);
        questionLocales[locale] = (questionLocales[locale] ?? 0) + 1;
      }
    }

    // İç bayraklar yalnız erişim kararı için okunur; istemciye gitmez.
    const { is_test_admin, is_seed_profile, is_test_account, ...publicUser } = user;
    const rainbowEnabled = await rainbowAccessService.isEnabled(
      { country: user.country, is_test_admin, is_seed_profile, is_test_account },
      platform,
    );

    return {
      ...publicUser,
      // question_count is kept in sync by trigger trg_sync_user_question_count (migration 028)
      question_count: user.question_count ?? 0,
      question_locales: questionLocales,
      subscriptionPlan: user.subscription_plan || null,
      // Plan geçerli değilse dönem de yok; kayıtlı plan + boş dönem (eski abonelik) = 'monthly'.
      subscriptionPeriod: user.subscription_plan ? (user.subscription_period === 'weekly' ? 'weekly' : 'monthly') : null,
      subscriptionExpiresAt: user.subscription_expires_at || null,
      dailySwipesUsed: user.daily_swipes_used || 0,
      dailyUndosUsed: user.daily_undos_used || 0,
      details: details ?? null,
      rainbow_diamonds: user.rainbow_diamonds ?? 0,
      rainbow_enabled: rainbowEnabled,
      // Talebi olan kullanıcı "Hediye kartlarım"a Rainbow kapalıyken de ulaşır (spec §7.6). Ek sorgu yok.
      has_reward_redemptions: user.has_reward_redemptions ?? false,
    };
  }

  async updateProfile(userId: string, data: UpdateProfileInput) {
    // Dil listesi sutuna dogrudan YAZILMAZ — tek yol set_user_languages RPC'si (migration 054).
    // Fotoğraf dizisi de: yalnız yeniden sıralama, koşullu yazımla (reorderPhotos).
    const { preferred_languages, photos, ...profileData } = data;
    // Sıralama önce: geçersizse (eklenen/çıkan/yabancı URL) hiçbir alan yazılmadan reddedilir.
    if (photos !== undefined) await this.reorderPhotos(userId, photos);

    const updates: Record<string, unknown> = { ...profileData };
    const setsGenderPref = data.gender_pref !== undefined;
    // gender_pref geldiyse set_at server-side damgalanir (client'tan manipüle edilemez).
    if (setsGenderPref) updates.gender_pref_set_at = new Date().toISOString();

    // PostgREST boş gövdeli PATCH'i `SELECT … WHERE false` yapar (sıfır satır → yanlış 404): yazılacak
    // sütun yoksa (yalnız photos / preferred_languages) satır okunur.
    const hasColumnUpdates = Object.values(updates).some((v) => v !== undefined);
    const { data: user, error } = hasColumnUpdates
      ? await this.writeProfileColumns(userId, updates, setsGenderPref)
      : await supabase.from("users").select(PROFILE_COLUMNS).eq("id", userId).eq("is_deleted", false).maybeSingle();

    if (error) {
      console.error("[updateProfile] Supabase error:", error);
      throw Errors.SERVER_ERROR();
    }
    if (!user) {
      if (setsGenderPref && (await this.isActiveUser(userId))) throw Errors.GENDER_PREF_LOCKED();
      throw Errors.USER_NOT_FOUND();
    }

    // Dil tercihi tek kaynak (migration 054): sutun + user_languages tek RPC'de yazilir;
    // uygulama dili (locale) her zaman listede. Hata yutulmaz — istemci "kaydedildi" sanmasin.
    const languages = userLanguageService.languagesToSync(
      { preferred_languages, locale: data.locale },
      user.preferred_languages as string[] | null,
    );
    const syncedLanguages = languages ? await userLanguageService.setUserLanguages(userId, languages) : null;

    try {
      await this.recalculateProfileCompletion(userId);
    } catch (err) {
      console.error("[updateProfile] recalculateProfileCompletion error:", err);
    }

    // Re-fetch to get updated completion
    const { data: updated } = await supabase
      .from("users")
      .select("profile_completion")
      .eq("id", userId)
      .single();

    return {
      ...user,
      ...(syncedLanguages ? { preferred_languages: syncedLanguages } : {}),
      profile_completion: updated?.profile_completion ?? user.profile_completion };
  }

  private async isActiveUser(userId: string): Promise<boolean> {
    const { data } = await supabase.from("users").select("id").eq("id", userId).eq("is_deleted", false).maybeSingle();
    return data != null;
  }

  async updateDetails(userId: string, data: UpdateDetailsInput) {
    // Verify user exists
    const { data: user } = await supabase
      .from("users")
      .select("id")
      .eq("id", userId)
      .eq("is_deleted", false)
      .maybeSingle();

    if (!user) {
      throw Errors.USER_NOT_FOUND();
    }

    // Check if details row exists
    const { data: existing } = await supabase
      .from("user_details")
      .select("user_id")
      .eq("user_id", userId)
      .maybeSingle();

    if (existing) {
      const { error } = await supabase
        .from("user_details")
        .update(data)
        .eq("user_id", userId);

      if (error) throw Errors.SERVER_ERROR();
    } else {
      const { error } = await supabase
        .from("user_details")
        .insert({ user_id: userId, ...data });

      if (error) throw Errors.SERVER_ERROR();
    }

    try {
      await this.recalculateProfileCompletion(userId);
    } catch (err) {
      console.error("[updateDetails] recalculateProfileCompletion error:", err);
    }

    const { data: details } = await supabase
      .from("user_details")
      .select("height, weight, zodiac, job, school, smoking, alcohol, pets, music_type, personality")
      .eq("user_id", userId)
      .single();

    return details;
  }

  async updateLocation(userId: string, { lat, lng, city, country }: UpdateLocationInput) {
    // Cihaz konumu (migration 081): elle secilmis sehir merkezinin yerine gecer.
    const updateData: Record<string, unknown> = { lat, lng, location_source: "gps" };
    if (city) updateData.city = city;
    if (country) updateData.country = country;

    const { error } = await supabase
      .from("users")
      .update(updateData)
      .eq("id", userId)
      .eq("is_deleted", false);

    if (error) {
      console.error("[updateLocation] Supabase error:", error);
      throw Errors.SERVER_ERROR();
    }

    try {
      await this.recalculateProfileCompletion(userId);
    } catch (err) {
      console.error("[updateLocation] recalculateProfileCompletion error:", err);
    }
  }

  /**
   * Konum izni vermeyen kullanici sehir secer (2.0.18 plan madde 9): sehir MERKEZI users.lat/lng'ye,
   * ad + ulke city/country'ye yazilir, location_source='city' (migration 081). Kayitlarin %19'u
   * (kadinlarin %30'u) konumsuz oldugu icin Discover 400 PROFILE_INCOMPLETE aliyordu.
   */
  async setCityLocation(userId: string, cityId: string) {
    const city = cityService.findById(cityId);
    if (!city) throw Errors.CITY_NOT_FOUND();

    const { data: updated, error } = await supabase
      .from("users")
      .update({ lat: city.lat, lng: city.lng, city: city.name, country: city.country, location_source: "city" })
      .eq("id", userId)
      .eq("is_deleted", false)
      .select("id");

    if (error) {
      console.error("[setCityLocation] Supabase error:", error.message);
      throw Errors.SERVER_ERROR();
    }
    if (!updated || updated.length === 0) throw Errors.USER_NOT_FOUND();

    try {
      await this.recalculateProfileCompletion(userId);
    } catch (err) {
      console.error("[setCityLocation] recalculateProfileCompletion error:", err);
    }
    return { city_id: city.id, city: city.name, country: city.country, location_source: "city" as const };
  }

  /**
   * Tek cihaz, tek sahip: FCM token'i cihaza aittir. Ayni telefonda A cikip B girince A'nin satirinda
   * token kalirsa A'nin bildirimleri B'ye gider (2026-12-01: canlida 4 token 9 hesapta ortakti).
   * Once ayni token baska hesaplardan dusurulur, sonra bu hesaba yazilir. Temizlik basarisizsa
   * yazilmaz (sizinti kalmasin); mobil bir sonraki acilista tekrar dener.
   */
  async updatePushToken(userId: string, pushToken: string) {
    const { error: clearError } = await supabase
      .from("users")
      .update({ push_token: null })
      .eq("push_token", pushToken)
      .neq("id", userId);
    if (clearError) throw Errors.SERVER_ERROR();

    const { error } = await supabase
      .from("users")
      .update({ push_token: pushToken })
      .eq("id", userId)
      .eq("is_deleted", false);

    if (error) throw Errors.SERVER_ERROR();
  }

  /**
   * Yerel bildirim plani (A6): bos liste = temizle (NULL). Yazma yalniz kullanicinin kendi satirina;
   * tekrarlayan kural adlari teke indirilir. Motor `until` gecene dek ayni konulu kurali atlar.
   */
  async setLocalSchedule(userId: string, rules: readonly string[], until: string | undefined): Promise<void> {
    const unique = [...new Set(rules)];
    const value = unique.length > 0 && until ? { rules: unique, until: new Date(until).toISOString() } : null;
    const { error } = await supabase
      .from("users")
      .update({ local_schedule: value })
      .eq("id", userId)
      .eq("is_deleted", false);
    if (error) throw Errors.SERVER_ERROR();
  }

  async heartbeat(userId: string): Promise<void> {
    const { error } = await supabase
      .from("users")
      .update({ last_active_at: new Date().toISOString() })
      .eq("id", userId);
    if (error) {
      console.warn("[user.service] heartbeat failed:", error);
    }
  }

  async deleteAccount(
    userId: string,
    feedback?: {
      reason_code?: string;
      reason_text?: string;
      app_version?: string;
      platform?: string;
      locale?: string;
    },
  ) {
    // Best-effort churn feedback — silmeyi ASLA bloklamamalı (kullanıcı silinmek istiyor).
    if (feedback?.reason_code) {
      const normalized = isKnownReasonCode(feedback.reason_code)
        ? feedback.reason_code
        : "other";
      if (normalized !== feedback.reason_code) {
        console.warn(`[user.service] unknown reason_code normalized to other: ${feedback.reason_code}`);
      }
      try {
        const { error: fbError } = await supabase
          .from("account_deletion_feedback")
          .insert({
            user_id: userId,
            reason_code: normalized,
            reason_text: feedback.reason_text ?? null,
            app_version: feedback.app_version ?? null,
            platform: feedback.platform ?? null,
            locale: feedback.locale ?? null,
          });
        if (fbError) {
          console.error("[user.service] deletion feedback insert failed (ignored):", fbError);
        }
      } catch (e) {
        console.error("[user.service] deletion feedback insert threw (ignored):", e);
      }
    }

    // Özel nitelikli etiketler hesap silinince hemen gider (soft-delete'i beklemez).
    await identityService.removeFor(userId);

    const { error } = await supabase
      .from("users")
      // Silinen hesap cihaz token'ini tutmasin (ayni cihazda acilan yeni hesaba sizinti).
      .update({ is_deleted: true, is_online: false, push_token: null })
      .eq("id", userId);

    if (error) throw Errors.SERVER_ERROR();

    // Delete all refresh tokens
    await supabase
      .from("refresh_tokens")
      .delete()
      .eq("user_id", userId);
  }

  private writeProfileColumns(userId: string, updates: Record<string, unknown>, setsGenderPref: boolean) {
    let query = supabase.from("users").update(updates).eq("id", userId).eq("is_deleted", false);
    if (setsGenderPref) {
      // Tercih kilidi SUNUCUDA (spec §6, kullanıcı kararı: istismar riski): yalnız ilk seçim
      // yazılır, reddedilmiş rıza da kilitler. Koşul UPDATE'in içinde — okuma/yazma yarışı yok.
      // Değişiklik tek yoldan: destek talebi + backoffice (admin.service.updateGenderPref).
      query = query
        .is("gender_pref_set_at", null)
        .or("pref_consent_status.is.null,pref_consent_status.eq.GRANTED");
    }
    return query.select(PROFILE_COLUMNS).maybeSingle();
  }

  /**
   * Mobil sürükle-bırak sıralaması (`PATCH /me` `photos`). Liste profildeki fotoğrafların yalnızca
   * yeniden sıralanmışı olmalı — eklenen / çıkan / yabancı URL reddedilir (2026-04-01 güvenlik kararı:
   * istemci profile rastgele adres yazamaz). Koşullu yazım: araya başka bir sıralama girerse güncel
   * diziyle yeniden denenir; fotoğraf eklenip çıkarıldıysa PHOTOS_CHANGED (araya gireni ezmez).
   */
  private async reorderPhotos(userId: string, order: readonly string[]): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const current = await this.getActivePhotos(userId);
      if (!isReordering(current, order)) {
        throw attempt === 1 ? Errors.INVALID_PHOTO_ORDER() : Errors.PHOTOS_CHANGED();
      }
      if (current.every((url, i) => url === order[i])) return;
      if (await this.writePhotosIfUnchanged(userId, current, [...order])) return;
      if (attempt >= PHOTO_WRITE_ATTEMPTS) throw Errors.PHOTOS_CHANGED();
    }
  }

  async uploadPhoto(userId: string, fileBuffer: Buffer) {
    const initial = await this.getActivePhotos(userId);
    if (initial.length >= MAX_PROFILE_PHOTOS) {
      throw Errors.MAX_PHOTOS_REACHED();
    }

    // Beyan edilen mime'a guvenilmez: mobil kirpma PNG'yi `image/jpeg` diye yolluyordu (8 kat buyuk).
    // Foto sinirindan SONRA: reddedilecek yukleme icin gorsel cozulmez (CPU).
    const jpeg = await normalizeUploadedImage(fileBuffer, "user");
    const fileName = `${userId}/${Date.now()}.jpg`;

    const { error: uploadError } = await supabase.storage
      .from("photos")
      .upload(fileName, jpeg, {
        contentType: NORMAL_GORSEL_MIME,
        cacheControl: DEGISMEZ_DOSYA_CACHE_CONTROL,
        upsert: false,
      });

    if (uploadError) {
      console.error("[user] Photo upload failed:", uploadError);
      throw Errors.SERVER_ERROR();
    }

    const { data: urlData } = supabase.storage
      .from("photos")
      .getPublicUrl(fileName);

    const photoUrl = urlData.publicUrl;
    const photos = await this.appendUploadedPhoto(userId, initial, photoUrl);

    try {
      await this.recalculateProfileCompletion(userId);
    } catch (err) {
      console.error("[uploadPhoto] recalculateProfileCompletion error:", err);
    }

    // Cinsel icerik taramasi yukleme aninda, cevap beklenmeden (model 1-30 sn); hata icerde yutulur.
    void moderateUploadedPhoto(userId, photoUrl);

    return { photos, url: photoUrl };
  }

  async deletePhoto(userId: string, index: number) {
    const photos = await this.getActivePhotos(userId);
    if (index < 0 || index >= photos.length) {
      throw Errors.INVALID_PHOTO_INDEX();
    }
    const { photos: remaining } = await this.removePhotos(userId, photos, new Set([index]));
    return { photos: remaining };
  }

  /**
   * Backoffice: fotoğrafları URL ile kaldırır. İndeks kullanılmaz — sayfa açıkken kullanıcı
   * sıralamayı değiştirir ya da foto silerse admin yanlış fotoğrafı kaldırmasın. Profilde
   * olmayan URL yok sayılır; hiçbiri profilde değilse (bayat sayfa) PHOTO_NOT_FOUND.
   */
  async removePhotosByUrl(userId: string, urls: readonly string[]) {
    const photos = await this.getActivePhotos(userId);
    const targets = new Set(urls);
    const indexes = new Set(photos.flatMap((url, i) => (targets.has(url) ? [i] : [])));
    if (indexes.size === 0) throw Errors.PHOTO_NOT_FOUND();
    return this.removePhotos(userId, photos, indexes);
  }

  private async getActivePhotos(userId: string): Promise<string[]> {
    const { data: user, error } = await supabase
      .from("users")
      .select("photos")
      .eq("id", userId)
      .eq("is_deleted", false)
      .maybeSingle();

    if (error) throw Errors.SERVER_ERROR();
    if (!user) throw Errors.USER_NOT_FOUND();
    return user.photos ?? [];
  }

  /**
   * Koşullu yazım (compare-and-swap): `users.photos` hâlâ `expected` ise `next` yazılır. Arada
   * yükleme / silme / admin kaldırması / sıralama olduysa ya da hesap silindiyse false — hiçbir
   * yazıcı ötekinin değişikliğini ezmez.
   */
  private async writePhotosIfUnchanged(userId: string, expected: readonly string[], next: string[]): Promise<boolean> {
    const { data, error } = await supabase
      .from("users")
      .update({ photos: next })
      .eq("id", userId)
      .eq("is_deleted", false)
      .eq("photos", pgTextArrayLiteral(expected))
      .select("id");

    if (error) throw Errors.SERVER_ERROR();
    return (data?.length ?? 0) > 0;
  }

  /**
   * Diziye koşullu ekleme. Çakışmada güncel dizi yeniden okunup tekrar denenir (sona ekleme
   * sıradan bağımsız, tekrar güvenli). Sınır her denemede güncel diziyle kontrol edilir:
   * eşzamanlı iki yükleme 6'yı aşamaz, admin'in kaldırdığı fotoğraf geri yazılmaz.
   */
  private async appendPhoto(userId: string, initial: string[], url: string): Promise<string[]> {
    let current = initial;
    for (let attempt = 1; ; attempt++) {
      if (current.length >= MAX_PROFILE_PHOTOS) throw Errors.MAX_PHOTOS_REACHED();
      const next = [...current, url];
      if (await this.writePhotosIfUnchanged(userId, current, next)) return next;
      if (attempt >= PHOTO_WRITE_ATTEMPTS) throw Errors.PHOTOS_CHANGED();
      current = await this.getActivePhotos(userId);
    }
  }

  /**
   * Yüklenen dosyayı profile ekler; eklenemediği KESİNSE dosyayı siler (depoda sahipsiz kalmasın).
   * Belirsiz hatada (SERVER_ERROR: UPDATE commit olup cevap kopmuş olabilir) önce profile bakılır:
   * URL oradaysa başarı sayılır; doğrulama okuması da patlarsa dosyaya DOKUNULMAZ — en kötü
   * sahipsiz dosya kalır, profilde dosyası silinmiş kırık fotoğraf asla.
   */
  private async appendUploadedPhoto(userId: string, initial: string[], url: string): Promise<string[]> {
    try {
      return await this.appendPhoto(userId, initial, url);
    } catch (err) {
      const notWritten = err instanceof AppError && APPEND_NOT_WRITTEN_CODES.has(err.code);
      const current = notWritten ? [] : await this.getActivePhotos(userId).catch(() => null);
      if (current === null) throw err;
      if (current.includes(url)) return current;
      await this.removeOwnPhotoFiles(userId, [url]);
      throw err;
    }
  }

  /**
   * Kaldırma koşullu yazılır ve yeniden DENENMEZ: mobil silme indeksle gelir, değişmiş dizide aynı
   * indeks başka fotoğraftır → PHOTOS_CHANGED, depoya dokunulmaz (yeni fotoğraf ezilmez, silinen
   * geri gelmez). Önce profil satırı, sonra depo: depo silmesi patlarsa yalnız sahipsiz dosya
   * kalır; ters sırada satır yazımı patlarsa profilde dosyası silinmiş kırık fotoğraf kalırdı.
   */
  private async removePhotos(userId: string, photos: string[], indexes: ReadonlySet<number>) {
    const remaining = photos.filter((_, i) => !indexes.has(i));
    const removed = photos.filter((_, i) => indexes.has(i));

    if (!(await this.writePhotosIfUnchanged(userId, photos, remaining))) throw Errors.PHOTOS_CHANGED();

    await this.removeOwnPhotoFiles(userId, removed.filter((url) => !remaining.includes(url)));

    try {
      await this.recalculateProfileCompletion(userId);
    } catch (err) {
      console.error("[removePhotos] recalculateProfileCompletion error:", err);
    }

    return { photos: remaining, removed };
  }

  /**
   * Yalnız kullanıcının kendi klasöründeki dosyalar silinir: aynı dosyayı paylaşan başka bir profil
   * (seed kopyası) kırılmasın. Depo hatası yutulur (en kötü sahipsiz dosya kalır): çağıran ya profili
   * zaten yazmıştır (kaldırma) ya da kendi hatasını fırlatacaktır (yükleme temizliği).
   */
  private async removeOwnPhotoFiles(userId: string, urls: readonly string[]): Promise<void> {
    const paths = [...new Set(urls.flatMap((url) => {
      const path = ownPhotoPath(userId, url);
      return path ? [path] : [];
    }))];
    if (paths.length === 0) return;
    try {
      const { error } = await supabase.storage.from("photos").remove(paths);
      if (error) console.error("[user] photo storage remove failed:", { userId, paths, error });
    } catch (err) {
      console.error("[user] photo storage remove threw:", { userId, paths, err });
    }
  }

  async boost(userId: string) {
    const config = await economyConfigService.getConfig();
    await diamondService.spendGreen(userId, config.core.boostCostGreen, "BOOST");

    const boostUntil = new Date(Date.now() + config.core.boostDurationMinutes * 60 * 1000).toISOString();

    const { error } = await supabase
      .from("users")
      .update({ boost_until: boostUntil })
      .eq("id", userId);

    if (error) {
      throw Errors.SERVER_ERROR();
    }

    return { boost_until: boostUntil };
  }

  async getPublicProfile(requesterId: string, targetId: string) {
    assertUuid(targetId, "targetId"); // PostgREST .or() filtresine ham string girmesin
    // Block check
    const { blockService } = await import("./block.service.js");
    const blocked = await blockService.isBlocked(requesterId, targetId);
    if (blocked) throw Errors.USER_NOT_FOUND();

    // Get target user
    const { data: user, error } = await supabase
      .from("users")
      .select(
        "id, name, age, bio, city, country, photos, relationship_goal, is_online, last_seen_at, profile_completion, boost_until, lat, lng"
      )
      .eq("id", targetId)
      .eq("is_deleted", false)
      .maybeSingle();

    if (error || !user) throw Errors.USER_NOT_FOUND();

    // Get details (excluding weight for privacy)
    const { data: details } = await supabase
      .from("user_details")
      .select("height, zodiac, job, school, smoking, alcohol, pets, music_type, personality")
      .eq("user_id", targetId)
      .maybeSingle();

    // Check if matched (for online/last_seen visibility)
    const { data: matchData } = await supabase
      .from("matches")
      .select("id")
      .eq("is_active", true)
      .or(
        `and(user1_id.eq.${requesterId},user2_id.eq.${targetId}),and(user1_id.eq.${targetId},user2_id.eq.${requesterId})`
      )
      .limit(1);

    const isMatched = (matchData?.length ?? 0) > 0;

    // Calculate distance
    const { data: requester } = await supabase
      .from("users")
      .select("lat, lng, passport_lat, passport_lng")
      .eq("id", requesterId)
      .single();

    // Iki tarafin da koordinati yoksa NULL — 0 degil: istemci 0'i "yakinda" diye
    // gosteriyordu, null koordinat ise haversine'de 0,0'a dusup sacma bir km uretiyordu.
    // Pasaport tek birimdir: biri NULL ise (yarim veri) gercek konuma dus — melez nokta olmasin.
    const usePassport = requester?.passport_lat != null && requester?.passport_lng != null;
    const reqLat = usePassport ? requester?.passport_lat : requester?.lat;
    const reqLng = usePassport ? requester?.passport_lng : requester?.lng;
    const distanceKm =
      reqLat != null && reqLng != null && user.lat != null && user.lng != null
        ? Math.round(haversineDistance(reqLat, reqLng, user.lat, user.lng) * 10) / 10
        : null;

    // Question info
    interface QuestionStats {
      category: string | null;
      stats_correct: number;
      stats_wrong: number;
      locale: string | null;
    }

    const { data: questions } = await supabase
      .from("questions")
      .select("category, stats_correct, stats_wrong, locale")
      .eq("user_id", targetId)
      .limit(100);

    let questionInfo = null;
    if (questions && questions.length > 0) {
      const totalAttempts = questions.reduce((s: number, q: QuestionStats) => s + q.stats_correct + q.stats_wrong, 0);
      const totalCorrect = questions.reduce((s: number, q: QuestionStats) => s + q.stats_correct, 0);
      const successRate = totalAttempts > 0 ? (totalCorrect / totalAttempts) * 100 : 50;

      let difficulty = "unranked";
      if (totalAttempts >= 10) {
        if (successRate > 70) difficulty = "easy";
        else if (successRate > 40) difficulty = "medium";
        else if (successRate > 20) difficulty = "hard";
        else difficulty = "legendary";
      }

      questionInfo = {
        count: questions.length,
        categories: [...new Set(questions.map((q: QuestionStats) => q.category).filter(Boolean))],
        avg_difficulty: difficulty,
        languages: [...new Set(questions.map((q: QuestionStats) => questionLocale(q.locale)))],
      };
    }

    const identity = (await identityService.visibleForSafe([targetId])).get(targetId);

    return {
      user_id: user.id,
      name: user.name,
      age: user.age,
      bio: user.bio,
      city: user.city,
      country: user.country,
      photos: user.photos ?? [],
      distance_km: distanceKm,
      relationship_goal: user.relationship_goal,
      is_online: isMatched ? user.is_online : null,
      last_seen: isMatched ? user.last_seen_at : null,
      profile_completion: user.profile_completion,
      is_boosted: user.boost_until ? new Date(user.boost_until) > new Date() : false,
      details: details ?? null,
      question_info: questionInfo,
      ...(identity ? { identity } : {}),
    };
  }


  /** Eşik (%) artan sırada; config okunamazsa `DEFAULT_PROFILE_MILESTONES`. */
  private async resolveProfileMilestones(): Promise<Array<{ threshold: number; reward: number }>> {
    let source: Readonly<Record<string, number>> = DEFAULT_PROFILE_MILESTONES;
    try {
      source = (await economyConfigService.getConfig()).rewards.milestones;
    } catch (err) {
      // Config okunamadı: yedek sabitlerle devam (tamamlama hesabı düşmesin).
      console.error("[profile-milestones] economy config okunamadi, yedek oduller kullaniliyor:", err);
    }
    return Object.entries(source)
      .map(([threshold, reward]) => ({ threshold: Number(threshold), reward }))
      .filter((m) => Number.isFinite(m.threshold))
      .sort((a, b) => a.threshold - b.threshold);
  }

  private async recalculateProfileCompletion(userId: string) {
    const { data: user } = await supabase
      .from("users")
      .select("name, surname, bio, city, lat, lng, photos, relationship_goal, preferred_languages, completion_rewards_claimed")
      .eq("id", userId)
      .single();

    if (!user) return;

    const { data: details } = await supabase
      .from("user_details")
      .select("height, weight, zodiac, job, school, smoking, alcohol, pets, music_type, personality")
      .eq("user_id", userId)
      .maybeSingle();

    let score = 0;
    const total = 16; // total checkable fields

    // User fields (9 checks)
    if (user.name) score++;
    if (user.surname) score++;
    if (user.bio) score++;
    if (user.city) score++;
    if (user.lat != null && user.lng != null) score++;
    const photos: string[] = user.photos ?? [];
    if (photos.length >= 1) score++;
    if (photos.length >= 3) score++;
    if (user.relationship_goal && user.relationship_goal !== 'NOT_SURE') score++;
    if (user.preferred_languages && user.preferred_languages.length > 0) score++;

    // Detail fields (7 checks)
    if (details) {
      if (details.height != null) score++;
      if (details.weight != null) score++;
      if (details.zodiac) score++;
      if (details.job) score++;
      if (details.school) score++;
      if (details.smoking) score++;
      if (details.alcohol) score++;
    }

    const newCompletion = Math.round((score / total) * 100);

    // Milestone rewards: miktarlar ekonomi config'ten (`rewards.milestones`), okunamazsa yedek sabit.
    const milestones = await this.resolveProfileMilestones();

    const claimed: Record<string, boolean> = user.completion_rewards_claimed || {};

    for (const m of milestones) {
      if (newCompletion >= m.threshold && !claimed[String(m.threshold)]) {
        try {
          if (m.reward > 0) {
            await diamondService.addPurple(userId, m.reward, 'PROFILE_COMPLETION', `milestone_${m.threshold}`);
          }
          claimed[String(m.threshold)] = true;

          if (m.threshold === 100) {
            const boostUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
            await supabase.from('users').update({ boost_until: boostUntil.toISOString() }).eq('id', userId);
          }
        } catch (err) {
          console.error(`[recalculateProfileCompletion] Milestone ${m.threshold} reward failed:`, err);
        }
      }
    }

    // Update both completion and rewards claimed
    await supabase
      .from("users")
      .update({
        profile_completion: newCompletion,
        completion_rewards_claimed: claimed,
      })
      .eq("id", userId);

    // Check and reward referral if profile completion >= 60%
    try {
      await referralService.checkAndReward(userId, newCompletion);
    } catch {
      // Best effort — referrals table may not exist yet
    }
  }
  private static readonly DEFAULT_NOTIFICATION_PREFERENCES = {
    messages: true,
    matches: true,
    campaigns: true,
    email_matches: true,
  };

  async getNotificationPreferences(userId: string) {
    const { data, error } = await supabase
      .from('users')
      .select('notification_preferences')
      .eq('id', userId)
      .single();

    if (error || !data) {
      throw Errors.USER_NOT_FOUND();
    }

    return {
      ...UserService.DEFAULT_NOTIFICATION_PREFERENCES,
      ...(data.notification_preferences ?? {}),
    };
  }

  async updateNotificationPreferences(
    userId: string,
    input: { messages?: boolean; matches?: boolean; campaigns?: boolean; email_matches?: boolean },
  ) {
    const current = await this.getNotificationPreferences(userId);
    const merged = { ...current, ...input };

    const update: Record<string, unknown> = {
      notification_preferences: merged,
    };

    // email_matches mirrors indexed boolean column for inactive-owner filter
    if (input.email_matches !== undefined) {
      update.email_notifications_enabled = input.email_matches;
    }

    const { error } = await supabase
      .from('users')
      .update(update)
      .eq('id', userId);

    if (error) {
      throw Errors.USER_NOT_FOUND();
    }

    return merged;
  }

  async completeProfile(userId: string, data: {
    birthday: string;
    gender: string;
    lat?: number;
    lng?: number;
    name?: string;
    surname?: string;
  }) {
    const birthDate = new Date(data.birthday);
    const today = new Date();
    let age = today.getFullYear() - birthDate.getFullYear();
    const monthDiff = today.getMonth() - birthDate.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
      age--;
    }

    if (age < 18) {
      const { error: deleteError } = await supabase.from("users").delete().eq("id", userId);
      if (deleteError) console.error("[completeProfile] Failed to delete underage user:", deleteError.message);
      throw Errors.UNDERAGE_USER();
    }

    if (age > 99) {
      throw Errors.VALIDATION_ERROR({ birthday: "Invalid date of birth" });
    }

    const updateData: Record<string, unknown> = { age };
    if (data.lat != null && data.lng != null) {
      updateData.lat = data.lat;
      updateData.lng = data.lng;
    }
    if (data.name) updateData.name = data.name;
    if (data.surname) updateData.surname = data.surname;

    // Cinsiyet yalnız ilk tamamlamada yazılır (NULL iken). Sonradan değişebilseydi karşılıklı
    // eşleşmede tercih kilidi dolanılır ve NOT_COMPATIBLE yanıtı başkalarının tercihini sızdırırdı.
    if (await this.updateWhereGender(userId, { ...updateData, gender: data.gender }, null)) {
      return { age, gender: data.gender };
    }

    const { data: current, error: readError } = await supabase
      .from("users")
      .select("gender")
      .eq("id", userId)
      .eq("is_deleted", false)
      .maybeSingle();
    if (readError) {
      console.error("[completeProfile] Read failed:", readError.message);
      throw Errors.SERVER_ERROR();
    }
    if (!current) throw Errors.USER_NOT_FOUND();
    // Yanıtı kaybolan isteğin aynı cinsiyetle tekrarı başarı sayılır; farklı cinsiyet kilitli.
    if (current.gender !== data.gender) throw Errors.GENDER_LOCKED();
    if (!(await this.updateWhereGender(userId, updateData, data.gender))) {
      throw Errors.GENDER_LOCKED();
    }
    return { age, gender: data.gender };
  }

  /** completeProfile yazımı, cinsiyet `expectedGender` iken (NULL dahil). Satır güncellendiyse true. */
  private async updateWhereGender(userId: string, updateData: Record<string, unknown>, expectedGender: string | null) {
    const query = supabase.from("users").update(updateData).eq("id", userId).eq("is_deleted", false);
    const { data, error } = await (expectedGender === null
      ? query.is("gender", null)
      : query.eq("gender", expectedGender)
    ).select("id");
    if (error) {
      console.error("[completeProfile] Update failed:", error.message);
      throw Errors.SERVER_ERROR();
    }
    return (data?.length ?? 0) > 0;
  }
}

export const userService = new UserService();
