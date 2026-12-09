-- 092 · app_config.seed_discover_visible — seed profillerin keşifte görünürlük anahtarı.
--
-- Neden: seed'leri silmeden gizlemek (2026-12-09 kullanıcı kararı "sadece gizle"). Bayraklara dokunmak
-- (`is_seed_profile=false`) seed giriş engelini (auth.service) kaldırırdı; bunun yerine keşif sorgusu bu
-- anahtara bakar. Kapalıyken seed'ler yalnız test admin'e görünür; satır/eşleşme/sohbet yerinde kalır.
--
-- Varsayılan AÇIK (true) = bugünkü davranış. Kod kolonu toleranslı okur: migration uygulanmadan deploy
-- edilirse AÇIK sayar. Rollback: 092_app_config_seed_discover_visible_rollback.sql.

ALTER TABLE public.app_config
  ADD COLUMN IF NOT EXISTS seed_discover_visible boolean NOT NULL DEFAULT true;
