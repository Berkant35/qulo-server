-- 091_users_rls_cevrimici_katilimci_rollback.sql
-- SADECE yeşil (uygulama) testlerinde regresyon görülürse çalıştırılır.
-- users'ı 091 öncesine döndürür: policy yok, RLS kapalı, anon kolon SELECT (id, is_online, last_seen_at) var.
-- UYARI: geri alınca tüm kullanıcıların çevrimiçi durumu yeniden anon'a açılır; sebep çözülünce 091 tekrar uygulanmalı.

BEGIN;

GRANT SELECT (id, is_online, last_seen_at) ON public.users TO anon;

DROP POLICY IF EXISTS users_kendi_ve_partner_select ON public.users;

ALTER TABLE public.users DISABLE ROW LEVEL SECURITY;

COMMIT;
