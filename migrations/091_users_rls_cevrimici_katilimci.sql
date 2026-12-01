-- 091_users_rls_cevrimici_katilimci.sql
-- users: RLS aç + authenticated için yalnız KENDİ satırı ve AKTİF eşleşme partnerinin satırı + anon kolon SELECT iptali.
-- 082/083'ün devamı (2026-12-01 güvenlik taraması, tasks/security/qulo-guvenlik-raporu-2026-12-01.html).
-- Not: prod migration geçmişinde "084_users_rls_cevrimici_katilimci" adıyla kayıtlı (2026-12-01, numara çakışması sonradan düzeltildi).
--
-- GEREKÇE (canlı ölçüldü, 2026-12-01): users RLS kapalı, 0 policy. anon + authenticated için kolon seviyesinde SELECT
--   (id, is_online, last_seen_at). Publishable/anon anahtarla `GET /rest/v1/users?select=id,is_online,last_seen_at`
--   → 206 */1296: herkes, tüm kullanıcıların çevrimiçi durumunu ve son görülme zamanını izleyebiliyor
--   (flört uygulamasında takip/taciz vektörü). Realtime `matches:online` kanalına rastgele id listesiyle de abone olunabiliyor.
--
-- ÖNKOŞUL: 082 + 083 prod'da (2026-12-01), mobil Realtime'a sunucu imzalı token ile bağlanıyor (asgari sürüm 2.2.0).
--
-- NEDEN GÜVENLİ:
--   * qulo-server service_role (rolbypassrls) kullanır: tüm users okuma/yazma yolları etkilenmez.
--   * Mobil users'ı yalnız Realtime `matches:online` (UPDATE, filter id=in.(aktif eşleşme partnerleri)) ile okur
--     (qulov2/lib/providers/match_list_realtime.dart). Abone, filtredeki her id'nin aktif eşleşme partneridir;
--     policy bu satırları teslim eder. Liste dışı/yabancı id ile abone olan olay almaz.
--   * Kolon grant'ları değişmez (authenticated: id, is_online, last_seen_at). Yani policy satır sınırı koyar,
--     kolonlar zaten 3 ile sınırlı.
--   * Alt sorgu matches'i authenticated olarak okur; 082 policy'si (aktif + katılımcı) ile tutarlı.
--     Unmatch/engelleme/ban is_active=false yaptığı için çevrimiçi bilgisi o andan itibaren akmaz (sunucu kuralıyla aynı).
--   * Web Supabase'e doğrudan bağlanmaz.
--
-- Geri alma: 091_users_rls_cevrimici_katilimci_rollback.sql (yalnız YEŞİL regresyonda).

BEGIN;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

CREATE POLICY users_kendi_ve_partner_select ON public.users
  FOR SELECT
  TO authenticated
  USING (
    users.id = (select auth.uid())
    OR EXISTS (
      SELECT 1
      FROM public.matches m
      WHERE m.is_active
        AND (
          (m.user1_id = (select auth.uid()) AND m.user2_id = users.id)
          OR (m.user2_id = (select auth.uid()) AND m.user1_id = users.id)
        )
    )
  );

REVOKE SELECT (id, is_online, last_seen_at) ON public.users FROM anon;
REVOKE SELECT ON public.users FROM anon;

COMMIT;

-- Re-test (uygulamadan sonra, baseline ile diff):
--   KIRMIZI: curl "$URL/rest/v1/users?select=id&limit=0" -H "apikey: $(cat <pub.key>)" -H "Prefer: count=exact" → 401 (bugün 206 */1296).
--   YEŞİL:   SQL, authenticated sub=<test kullanıcısı>: users sayısı = 1 + aktif partner sayısı.
--   YEŞİL:   probe Realtime aboneliği "Subscribed to PostgreSQL"; sunucu uçları 2xx, Realtime/Postgres logunda yeni hata yok.
--   YEŞİL:   iOS + Android: eşleşme listesinde partnerin çevrimiçi noktası değişince anlık güncelleniyor.
