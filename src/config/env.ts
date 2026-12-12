import "dotenv/config";
import { z } from "zod";
import { supabaseServerKeyProblem } from "./supabase-key.js";

const envSchema = z.object({
  // Server
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  /** Cron'lari acik secimle ac/kapat; bos/tanimsizsa yalniz NODE_ENV=production calistirir (cron/index.ts). */
  CRON_ENABLED: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.enum(["true", "false"]).optional(),
  ),

  // Supabase
  SUPABASE_URL: z.string().url(),
  /**
   * Sunucu anahtarı: yeni `sb_secret_…` ya da legacy `service_role` JWT'si (2026 sonuna dek). İstemci
   * anahtarı / tanımsız biçim açılışta reddedilir (bkz. config/supabase-key.ts).
   */
  SUPABASE_SERVICE_ROLE_KEY: z
    .string()
    .trim()
    .min(1)
    .superRefine((key, ctx) => {
      const problem = supabaseServerKeyProblem(key);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    }),
  /**
   * Realtime kullanıcı JWT'si imzalayıcısı (services/realtime-token.service.ts). İkisi de opsiyonel;
   * ikisi de boşsa POST /api/v1/realtime/token 503 döner. Tercih ES256 JWK'dır (projeye içe aktarılıp
   * "current" yapılmış özel anahtar, `kid` dahil). Legacy HS256 secret yalnız yedektir.
   */
  SUPABASE_JWT_PRIVATE_JWK: z.string().default(''),
  SUPABASE_JWT_SECRET: z.string().default(''),

  // JWT
  JWT_ACCESS_SECRET: z.string().min(1),
  JWT_REFRESH_SECRET: z.string().min(1),
  IP_HASH_SECRET: z.string().default(''), // web-quiz IP takma-adı; boşsa refresh secret

  // Firebase
  FIREBASE_SERVICE_ACCOUNT: z.string().default("{}"),

  // Email (Gmail API)
  GOOGLE_SERVICE_ACCOUNT_KEY: z.string().default("{}"),
  EMAIL_FROM: z.string().default("info@socrepho.com"),

  // App
  APP_URL: z.string().url().default("http://localhost:3000"),
  WEB_URL: z.string().url().default("https://quloapp.com"),
  /** E-postalardaki sunucu baglantilari (unsubscribe, ban itirazi). */
  API_BASE_URL: z.string().url().default("https://qulo-server-production.up.railway.app"),
  /** Ban itirazi geldiginde bildirim gidecek adres; bos ise EMAIL_FROM. */
  BAN_APPEAL_NOTIFY_EMAIL: z.string().email().or(z.literal("")).default(""),

  // RevenueCat
  REVENUECAT_WEBHOOK_SECRET: z.string().default(''),
  REVENUECAT_API_KEY: z.string().default(''),
  IAP_SKIP_VALIDATION: z.string().default(''),
  /**
   * Tüketilebilir (NON_RENEWING_PURCHASE) webhook'u mor yatırsın mı. Bos/tanimsiz = KAPALI =
   * dogrulama modu: webhook yalniz iz satiri yazar (purple_credited 0), kredi istemci yolundan gelir.
   * Cift kredi korumasi webhook `transaction_id`'sinin istemci yolunun referansiyla
   * (`store_transaction_id || purchase.id`) ayni olmasina dayanir; iOS ve Android'de dogrulanmadan "true" yapma.
   */
  RC_CONSUMABLE_WEBHOOK_CREDIT: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.enum(["true", "false"]).optional(),
  ),

  // Gemini AI
  GEMINI_API_KEY: z.string().default(''),

  // NVIDIA NIM (build.nvidia.com, OpenAI uyumlu) + seed cevap saglayicisi secimi
  NVIDIA_API_KEY: z.string().default(''),
  SEED_LLM_PROVIDER: z.enum(['gemini', 'nvidia']).default('gemini'),

  // Social Auth — Google
  GOOGLE_CLIENT_ID_WEB: z.string().default(''),
  GOOGLE_CLIENT_ID_IOS: z.string().default(''),
  GOOGLE_CLIENT_ID_ANDROID: z.string().default(''),

  // Social Auth — Apple
  APPLE_BUNDLE_ID: z.string().default(''),
  APPLE_TEAM_ID: z.string().default(''),

  // Admin
  ADMIN_SESSION_SECRET: z.string().min(1),
  ADMIN_SEED_EMAIL: z.string().email().optional(),
  ADMIN_SEED_PASSWORD: z.string().min(8).optional(),
  ADMIN_ALLOWED_IPS: z.string().optional(),
});

function loadEnv() {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    console.error("Invalid environment variables:");
    console.error(parsed.error.flatten().fieldErrors);
    process.exit(1);
  }

  return parsed.data;
}

export const env = loadEnv();
export type Env = z.infer<typeof envSchema>;
