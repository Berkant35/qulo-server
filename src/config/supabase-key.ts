/**
 * Supabase sunucu anahtarının biçim denetimi (`env.SUPABASE_SERVICE_ROLE_KEY`).
 *
 * İki biçim geçerli:
 * - Yeni `sb_secret_…` anahtarı (Settings > API Keys). JWT değildir; supabase-js ≥ 2.120 onu `apikey`
 *   başlığında yollar, API ağ geçidi `Bearer sb_…` başlığını role karşılık gelen iç JWT ile değiştirir.
 * - Legacy `service_role` JWT'si. Supabase legacy anahtarları 2026 sonunda emekliye ayırıyor.
 *
 * İstemci anahtarı (publishable / legacy anon) ya da tanımsız bir değer reddedilir: o anahtarla sunucu
 * RLS'e takılır, hata vermeden boş veri okur. Açılışta reddetmek Railway healthcheck'ini düşürür ve
 * önceki sürüm hizmete devam eder. Dönen mesaj anahtarın değerini içermez (açılış logu).
 */
const SECRET_KEY_PREFIX = "sb_secret_";
const PUBLISHABLE_KEY_PREFIX = "sb_publishable_";
const LEGACY_SERVER_ROLE = "service_role";

function legacyJwtRole(key: string): string | null {
  const parts = key.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as unknown;
    if (payload && typeof payload === "object" && typeof (payload as { role?: unknown }).role === "string") {
      return (payload as { role: string }).role;
    }
    return null;
  } catch {
    return null;
  }
}

/** Anahtar geçerliyse `null`, değilse değeri içermeyen bir açıklama. */
export function supabaseServerKeyProblem(key: string): string | null {
  if (key.startsWith(PUBLISHABLE_KEY_PREFIX)) {
    return "publishable (client) key given; use the secret key (sb_secret_...)";
  }
  if (key.startsWith(SECRET_KEY_PREFIX)) {
    return key.length > SECRET_KEY_PREFIX.length ? null : "secret key is empty after the sb_secret_ prefix";
  }
  const role = legacyJwtRole(key);
  if (role === LEGACY_SERVER_ROLE) return null;
  if (role !== null) return `legacy JWT has role '${role}'; a service_role key is required`;
  return "expected sb_secret_... or a legacy service_role JWT";
}
