-- 092 rollback · seed_discover_visible kolonunu kaldırır.
-- Kod kolon yokken seed'leri GÖRÜNÜR sayar (app-config.service getSeedDiscoverVisible) — rollback seed'leri
-- keşfe geri açar.

ALTER TABLE public.app_config
  DROP COLUMN IF EXISTS seed_discover_visible;
