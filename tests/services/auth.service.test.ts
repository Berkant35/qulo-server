import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeSupabase, type Tables, type FakeSupabaseOptions } from '../helpers/fake-supabase.js';
import { activeConfigRow, economyConfigFixture, rewardsWithoutStarterPowers } from '../helpers/economy-config.fixture.js';
import { DEFAULT_STARTER_POWERS } from '../../src/types/economy-config.schema.js';
import { hashToken, hashPassword } from '../../src/utils/hash.js';
import { SUPPORTED_LOCALES, initialPreferredLanguages } from '../../src/constants/locales.js';

/**
 * Kimlik doğrulama — 536 satır, ürünün kapısı.
 * E-posta ve sosyal giriş gerçek kod; sadece dış dünyaya çıkan iki şey mock'lu:
 * e-posta gönderimi ve Google/Apple token doğrulaması.
 */

const NOW = new Date('2026-09-01T12:00:00Z');
// hardDeleteUser assertUuid çağırıyor — soft-delete kurtarma yollarında gerçek UUID şart.
const UID = '11111111-1111-4111-8111-111111111111';
const UID2 = '22222222-2222-4222-8222-222222222222';

const sentVerification: Array<{ email: string; token: string }> = [];
const sentReset: Array<{ email: string; token: string }> = [];
const sentVerificationLocales: Array<string | undefined> = [];
let verificationSendError: Error | null = null;
let socialPayload: { email: string; providerId: string; emailVerified: boolean; name?: string; surname?: string } | Error =
  { email: 'social@qulo.test', providerId: 'google-123', emailVerified: true, name: 'Ada', surname: 'Lovelace' };

async function setup(seed: Tables = {}, options?: FakeSupabaseOptions) {
  const fake = createFakeSupabase(
    { economy_config_versions: [activeConfigRow()], ...seed },
    options,
  );

  vi.doMock('../../src/config/supabase.js', () => ({ supabase: fake.client }));
  vi.doMock('../../src/utils/email.js', () => ({
    sendVerificationEmail: async (email: string, token: string, locale?: string) => {
      if (verificationSendError) throw verificationSendError;
      sentVerification.push({ email, token });
      sentVerificationLocales.push(locale);
    },
    sendPasswordResetEmail: async (email: string, token: string) => {
      sentReset.push({ email, token });
    },
  }));
  vi.doMock('../../src/utils/social-auth.js', () => ({
    verifyGoogleToken: async () => {
      if (socialPayload instanceof Error) throw socialPayload;
      return socialPayload;
    },
    verifyAppleToken: async () => {
      if (socialPayload instanceof Error) throw socialPayload;
      return socialPayload;
    },
  }));

  const { authService } = await import('../../src/services/auth.service.js');
  const { emailVerificationService: verification } = await import('../../src/services/email-verification.service.js');
  return { fake, authService, verification };
}

type RegisterInput = Parameters<Awaited<ReturnType<typeof setup>>['authService']['register']>[0];

/** Şemaya birebir uyan geçerli kayıt girdisi (gender MAN|WOMAN|OTHER, tos zorunlu). */
const registerInput = (over: Partial<RegisterInput> = {}): RegisterInput => ({
  email: 'yeni@qulo.test',
  password: 'Sifre1234!',
  name: 'Ada',
  surname: 'Lovelace',
  age: 28,
  gender: 'WOMAN',
  locale: 'tr',
  tos_accepted: true,
  ...over,
});

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  sentVerification.length = 0;
  sentReset.length = 0;
  sentVerificationLocales.length = 0;
  verificationSendError = null;
  socialPayload = { email: 'social@qulo.test', providerId: 'google-123', emailVerified: true, name: 'Ada', surname: 'Lovelace' };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('register', () => {
  it('kullanıcıyı doğrulanmamış olarak oluşturur', async () => {
    const { fake, authService } = await setup({ users: [] });

    const result = await authService.register(registerInput());

    expect(result.email).toBe('yeni@qulo.test');
    expect(fake.table('users')[0]).toMatchObject({
      email: 'yeni@qulo.test', name: 'Ada', age: 28, email_verified: false,
    });
  });

  /** "Önce içeri al" (2026-10-04): kayıt oturum açar, doğrulama ilk mesajda istenir. */
  it('kayıt oturum açar: token çifti döner, refresh token yeni kullanıcıya saklanır, emailVerified=false', async () => {
    const { fake, authService } = await setup({ users: [] });

    const result = await authService.register(registerInput());

    const userId = fake.table('users')[0].id;
    expect(result).toMatchObject({ userId, email: 'yeni@qulo.test', emailVerified: false });
    expect(result.accessToken).toBeTruthy();
    expect(fake.table('refresh_tokens')).toEqual([
      expect.objectContaining({ user_id: userId, token_hash: hashToken(result.refreshToken) }),
    ]);
    // Doğrulama e-postası yine gider — giriş açık, mesaj kapısı doğrulama ister.
    await vi.waitFor(() => expect(sentVerification).toHaveLength(1));
  });

  /** Şifre asla düz metin saklanmamalı. */
  it('şifreyi hash\'ler, düz metin saklamaz', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput({ password: 'Sifre1234!' }));

    const row = fake.table('users')[0];
    expect(row.password_hash).toBeTruthy();
    expect(row.password_hash).not.toBe('Sifre1234!');
    expect(JSON.stringify(row)).not.toContain('Sifre1234!');
  });

  it('e-postayı normalize eder (büyük harf ve boşluk)', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput({ email: '  YENI@Qulo.Test  ' }));
    expect(fake.table('users')[0].email).toBe('yeni@qulo.test');
  });

  it('kayıtlı e-posta ile ikinci kayıt reddedilir', async () => {
    const { fake, authService } = await setup({
      users: [{ id: UID, email: 'yeni@qulo.test', is_deleted: false }],
    });

    await expect(authService.register(registerInput())).rejects.toMatchObject({
      code: 'EMAIL_ALREADY_EXISTS', statusCode: 409,
    });
    expect(fake.table('users')).toHaveLength(1);
  });

  it('büyük harfli varyantla da ikinci kayıt reddedilir', async () => {
    const { authService } = await setup({
      users: [{ id: UID, email: 'yeni@qulo.test', is_deleted: false }],
    });
    await expect(authService.register(registerInput({ email: 'YENI@QULO.TEST' }))).rejects.toMatchObject({
      code: 'EMAIL_ALREADY_EXISTS',
    });
  });

  /** Silinmiş hesabın e-postası tekrar kullanılabilmeli. */
  it('soft-delete edilmiş hesabın e-postasıyla yeniden kayıt olunabilir', async () => {
    const { fake, authService } = await setup({
      users: [{ id: UID, email: 'yeni@qulo.test', is_deleted: true }],
      questions: [{ id: 'q1', user_id: UID }],
      refresh_tokens: [{ id: 'rt1', user_id: UID }],
    }, { storage: { photos: [`${UID}/a.jpg`] } });

    await authService.register(registerInput());

    const rows = fake.table('users');
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(UID);
    expect(rows[0].email_verified).toBe(false);
    // Eski hesabın izleri temizlenmeli.
    expect(fake.table('questions')).toHaveLength(0);
    // Eski hesabın oturumu silinir; kalan tek token yeni hesabın kayıt oturumu (2026-10-04).
    expect(fake.table('refresh_tokens').map((t) => t.user_id)).toEqual([rows[0].id]);
    expect(fake.storageFiles('photos')).toHaveLength(0);
  });

  /**
   * Ban kaçırma yolu (2026-09-11, /server-review): şikayet edilen kullanıcı hesabını
   * siler, admin silinmiş hesabı banlar, kullanıcı aynı e-postayla yeniden kaydolur.
   * Eskiden purge ban kaydını ve şikayetleri silip temiz bir hesap açıyordu.
   */
  it('silinmiş ama banlı hesabın e-postasıyla yeniden kayıt reddedilir — ban ve şikayet korunur', async () => {
    const { fake, authService } = await setup({
      users: [{ id: UID, email: 'yeni@qulo.test', is_deleted: true, is_banned: true }],
      reports: [{ id: 'rp1', reporter_id: UID2, reported_id: UID }],
    });

    await expect(authService.register(registerInput())).rejects.toMatchObject({ code: 'ACCOUNT_BANNED' });

    expect(fake.table('users')).toEqual([expect.objectContaining({ id: UID, is_banned: true })]);
    expect(fake.table('reports')).toHaveLength(1);
  });

  it('doğrulama e-postası token ile gönderilir ve token hash\'li saklanır', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput());

    expect(sentVerification).toHaveLength(1);
    expect(sentVerification[0].email).toBe('yeni@qulo.test');
    expect(fake.table('users')[0].verify_token).toBe(hashToken(sentVerification[0].token));
  });

  it('doğrulama token\'ı 24 saat sonra sona erer', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput());

    expect(fake.table('users')[0].token_expires_at)
      .toBe(new Date(NOW.getTime() + 24 * 60 * 60 * 1000).toISOString());
  });

  it('gender_pref verilirse zaman damgası da yazılır (setup gate 3. kartı)', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput({ gender_pref: 'MAN' }));

    expect(fake.table('users')[0]).toMatchObject({
      gender_pref: 'MAN', gender_pref_set_at: NOW.toISOString(),
    });
  });

  it('pref_consent GRANTED: tercih + rıza durumu yazılır, match_preference ispatı kaydedilir', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput({ gender_pref: 'MAN', pref_consent: { status: 'GRANTED', version: '2026-10-v1' } }));
    expect(fake.table('users')[0]).toMatchObject({
      gender_pref: 'MAN', gender_pref_set_at: NOW.toISOString(),
      pref_consent_status: 'GRANTED', pref_consent_at: NOW.toISOString(),
    });
    await vi.waitFor(() => expect(fake.table('user_consents')).toContainEqual(
      expect.objectContaining({ consent_type: 'match_preference', version: '2026-10-v1' }),
    ));
  });

  it('pref_consent DECLINED: tercih yazılmaz, durum DECLINED', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput({ pref_consent: { status: 'DECLINED', version: '2026-10-v1' } }));
    expect(fake.table('users')[0]).toMatchObject({ pref_consent_status: 'DECLINED', pref_consent_at: NOW.toISOString() });
    expect(fake.table('users')[0].gender_pref).toBeUndefined();
    expect(fake.table('users')[0].gender_pref_set_at).toBeUndefined();
  });

  it('pref_consent yok (2.0.14 istemcisi): tercih eskisi gibi yazılır, rıza durumu boş', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput({ gender_pref: 'WOMAN' }));
    expect(fake.table('users')[0]).toMatchObject({ gender_pref: 'WOMAN' });
    expect(fake.table('users')[0].pref_consent_status).toBeUndefined();
  });

  it('gender_pref yoksa alanlar hiç yazılmaz', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput());
    expect(fake.table('users')[0].gender_pref_set_at).toBeUndefined();
  });

  // Kart 2026-09-29-apple-signin-test-admin-bug: prod DB'de is_test_admin sutununun default'u
  // `true`'ya drift etmisti, INSERT'te alan yazilmadigindan yeni her kullanici test_admin olarak
  // yazilyordu. Fix hem migration 073 (default false) hem de burada acik yazim; test insert
  // payload'unu dogrular — DB default'undan bagimsiz kalir.
  it('yeni kullanici is_test_admin=false ile yazilir (DB default drift savunmasi)', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput());
    expect(fake.table('users')[0].is_test_admin).toBe(false);
  });

  // Rainbow ana anahtarı kapalıyken tek kapı `is_test_account` (2026-09-30): aynı drift bu sütunda olursa
  // her yeni kayıt Rainbow'u görürdü. Test hesapları kayıt akışından değil seed betiklerinden açılır.
  it('yeni kullanici is_test_account=false ile yazilir (Rainbow kapisi DB default drift savunmasi)', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput());
    expect(fake.table('users')[0].is_test_account).toBe(false);
  });

  // Play on-lansman botlari (2026-11-17): bayrak kayit aninda yazilir, metrikten ayiklanir.
  it('yeni kullanici is_store_bot=false yazilir; Test Lab basligi ile true', async () => {
    const real = await setup({ users: [] });
    await real.authService.register(registerInput(), { platform: 'android', appVersion: '2.0.19+107' });
    expect(real.fake.table('users')[0].is_store_bot).toBe(false);

    vi.resetModules();
    const bot = await setup({ users: [] });
    await bot.authService.register(registerInput({ email: 'testuser777@example.com' }), { platform: 'android', testLab: true });
    expect(bot.fake.table('users')[0].is_store_bot).toBe(true);
  });

  /** 2026-09-25: sabit 2× ORACLE yerine config'teki paket (varsayılan her güçten 1). Detay: alttaki describe. */
  it('yeni kullanıcıya config\'teki başlangıç paketi (her güçten 1) envantere yazılır', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput());
    const expected = Object.keys(DEFAULT_STARTER_POWERS);
    await vi.waitFor(() => expect(fake.table('user_power_inventory')).toHaveLength(expected.length));

    const rows = fake.table('user_power_inventory');
    expect(new Set(rows.map((r) => r.power_name))).toEqual(new Set(expected));
    expect(rows.every((r) => r.count === 1 && r.user_id === fake.table('users')[0].id)).toBe(true);
  });

  it('davet kodu uygulanır', async () => {
    const { fake, authService } = await setup({
      users: [{ id: UID, email: 'ref@qulo.test', referral_code: 'AAAA2222', is_deleted: false }],
    });

    await authService.register(registerInput({ referral_code: 'AAAA2222' }));

    expect(fake.table('referrals')[0]).toMatchObject({ referrer_id: UID, status: 'pending' });
  });

  /** Davet kodu yan bir özellik — kaydı düşürmemeli. */
  it('geçersiz davet kodu kaydı engellemez', async () => {
    const { fake, authService } = await setup({ users: [] });

    await expect(authService.register(registerInput({ referral_code: 'YOKKOD11' }))).resolves.toBeTruthy();
    expect(fake.table('users')).toHaveLength(1);
    expect(fake.table('referrals')).toHaveLength(0);
  });

  /**
   * 2026-09-13: kayıt yalnız user_languages tablosuna yazıyordu; eşleşme ise
   * users.preferred_languages sütununu okuyor ve DB varsayılanı ['tr'] kalıyordu.
   * Yabancı kullanıcı yalnız Türkçe sorulu profilleri görüyordu. Artık iki yer
   * tek RPC'de (migration 054) yazılır; tabloya doğrudan upsert yok.
   */
  /**
   * 2026-10-29: yeni hesap TÜM dillerle başlar (uygulama dili başta) — ilk Discover global havuz,
   * Edit Languages'a gitmek gerekmez. Liste hem INSERT'te hem RPC'de aynı.
   */
  it('kayıtta tüm diller (uygulama dili başta) INSERT ile yazılır ve tek RPC tabloyu tamamlar', async () => {
    const { fake, authService } = await setup({ users: [] });
    const { userId } = await authService.register(registerInput({ locale: 'de' }));
    const langs = fake.table('users')[0].preferred_languages as string[];
    // Sütun satır doğarken dolu: RPC patlasa bile kullanıcı dilsiz kalmaz.
    expect(fake.table('users')[0].locale).toBe('de');
    expect(langs[0]).toBe('de');
    expect([...langs].sort()).toEqual([...SUPPORTED_LOCALES].sort());
    expect(new Set(langs).size).toBe(langs.length);
    expect(fake.rpcCalls).toContainEqual({
      name: 'set_user_languages',
      args: { p_user_id: userId, p_languages: langs },
    });
    // Tabloya doğrudan upsert yok (fake upsert'i uygular; eski addLanguage deseni dönerse kırılır).
    expect(fake.table('user_languages')).toHaveLength(0);
  });

  it('şemayı atlayan bilinmeyen dil kodu hem locale hem tercihte en olur, tr değil', async () => {
    // HTTP yolundan gelemez (validator enum); savunma derinliği — iki alan aynı kaynaktan türer.
    const { fake, authService } = await setup({ users: [] });
    await authService.register(registerInput({ locale: 'xx' as never }));
    expect(fake.table('users')[0]).toMatchObject({ locale: 'en', preferred_languages: initialPreferredLanguages('en') });
    expect((fake.table('users')[0].preferred_languages as string[])[0]).toBe('en');
  });

  it('dil RPC\'si patlarsa kayıt yine tamamlanır ve doğrulama e-postası gider (fail-open)', async () => {
    // Eski davranış: users satırı oluşmuş, e-posta gitmemiş, tekrar kayıt 409 → hesap kilitli.
    const { fake, authService } = await setup(
      { users: [] },
      { rpc: { set_user_languages: { error: { message: 'rpc down' } } } },
    );
    const { userId } = await authService.register(registerInput({ locale: 'fr' }));
    expect(userId).toBeTruthy();
    expect(sentVerification).toHaveLength(1);
    expect(fake.table('users')[0].preferred_languages).toEqual(initialPreferredLanguages('fr'));
  });

  /** KVKK denetim izi: prod'daki 561 rıza satırının hiçbirinde platform/sürüm yoktu. */
  it('rızalar istemci platformu ve sürümüyle kaydedilir', async () => {
    const { fake, authService } = await setup({ users: [] });

    await authService.register(registerInput(), { platform: 'ios', appVersion: '2.0.10+73' });
    await vi.waitFor(() => expect(fake.table('user_consents')).toHaveLength(3));

    const userId = fake.table('users')[0].id;
    for (const row of fake.table('user_consents')) {
      expect(row).toMatchObject({ user_id: userId, platform: 'ios', app_version: '2.0.10+73' });
    }
  });

  it('istemci meta\'sı yoksa (eski sürüm) rızalar yine de kaydedilir', async () => {
    const { fake, authService } = await setup({ users: [] });

    await authService.register(registerInput());

    await vi.waitFor(() => expect(fake.table('user_consents')).toHaveLength(3));
  });
});

describe('emailVerificationService.verify', () => {
  const token = 'dogrulama-token';
  const verifiable = (over: Record<string, unknown> = {}) => ({
    id: UID, email: 'a@qulo.test', email_verified: false,
    verify_token: hashToken(token),
    token_expires_at: new Date(NOW.getTime() + 3600_000).toISOString(),
    ...over,
  });

  it('geçerli token e-postayı doğrular ve token\'ı temizler', async () => {
    const { fake, verification } = await setup({ users: [verifiable()] });

    await expect(verification.verify(token)).resolves.toEqual({ userId: UID });
    expect(fake.table('users')[0]).toMatchObject({
      email_verified: true, verify_token: null, token_expires_at: null,
    });
  });

  it('doğrulama bekleyen davet ödülünü verir (profil zaten %60+)', async () => {
    const { fake, verification } = await setup({
      users: [
        verifiable({ profile_completion: 80, purple_diamonds: 0, green_diamonds: 0 }),
        { id: UID2, email: 'davet@qulo.test', email_verified: true, purple_diamonds: 0, green_diamonds: 0, is_deleted: false },
      ],
      referrals: [{ id: 'r1', referrer_id: UID2, referee_id: UID, status: 'pending' }],
    });

    await verification.verify(token);

    expect(fake.table('referrals')[0].status).toBe('completed');
    expect(fake.table('users').find((u) => u.id === UID)!.purple_diamonds).toBeGreaterThan(0);
  });

  it('geçersiz token reddedilir', async () => {
    const { verification } = await setup({ users: [verifiable()] });
    await expect(verification.verify('sahte')).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  it('süresi geçmiş token reddedilir', async () => {
    const { fake, verification } = await setup({
      users: [verifiable({ token_expires_at: new Date(NOW.getTime() - 1000).toISOString() })],
    });

    await expect(verification.verify(token)).rejects.toMatchObject({ code: 'TOKEN_EXPIRED' });
    expect(fake.table('users')[0].email_verified).toBe(false);
  });

  it('zaten doğrulanmış hesapta token ikinci kez çalışmaz', async () => {
    const { verification } = await setup({ users: [verifiable({ email_verified: true })] });
    await expect(verification.verify(token)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });
});

describe('login', () => {
  const PASSWORD = 'Sifre1234!';
  let passwordHash: string;

  beforeEach(async () => {
    passwordHash = await hashPassword(PASSWORD);
  });

  const account = (over: Record<string, unknown> = {}) => ({
    id: UID, email: 'a@qulo.test', password_hash: passwordHash,
    email_verified: true, is_deleted: false, ...over,
  });

  it('doğru bilgilerle token üretir ve refresh token saklar', async () => {
    const { fake, authService } = await setup({ users: [account()] });

    const result = await authService.login('a@qulo.test', PASSWORD);

    expect(result.userId).toBe(UID);
    expect(result.accessToken).toBeTruthy();
    expect(fake.table('refresh_tokens')[0]).toMatchObject({
      user_id: UID, token_hash: hashToken(result.refreshToken),
    });
  });

  it('mevcut kullanıcının e-posta girişinde dil tercihi değişmez', async () => {
    const { fake, authService } = await setup({ users: [account({ preferred_languages: ['it'] })] });
    await authService.login('a@qulo.test', PASSWORD);
    expect(fake.table('users')[0].preferred_languages).toEqual(['it']);
    expect(fake.rpcCalls.filter((c) => c.name === 'set_user_languages')).toHaveLength(0);
  });

  it('kullanıcıyı çevrimiçi işaretler', async () => {
    const { fake, authService } = await setup({ users: [account()] });
    await authService.login('a@qulo.test', PASSWORD);

    expect(fake.table('users')[0]).toMatchObject({
      is_online: true, last_seen_at: NOW.toISOString(),
    });
  });

  it('e-postayı normalize eder', async () => {
    const { authService } = await setup({ users: [account()] });
    await expect(authService.login('  A@Qulo.Test ', PASSWORD)).resolves.toBeTruthy();
  });

  /** Hesabın var olup olmadığı sızmamalı — iki durum da aynı hatayı vermeli. */
  it('yanlış şifre ve olmayan hesap aynı hatayı verir', async () => {
    const { authService } = await setup({ users: [account()] });

    await expect(authService.login('a@qulo.test', 'YanlisSifre1!')).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS', statusCode: 401,
    });
    await expect(authService.login('yok@qulo.test', PASSWORD)).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS', statusCode: 401,
    });
  });

  /** Seed profilleri öngörülebilir e-posta + doğrulanmış hesap; şifre doğru olsa bile kapı kapalı. */
  it('seed (test) profili doğru şifreyle de giremez — aynı hata, token yok', async () => {
    const { fake, authService } = await setup({ users: [account({ is_seed_profile: true })] });

    await expect(authService.login('a@qulo.test', PASSWORD)).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS', statusCode: 401,
    });
    expect(fake.table('refresh_tokens')).toHaveLength(0);
    expect(fake.table('users')[0].is_online).not.toBe(true);
  });

  it('yanlış şifrede refresh token yaratmaz', async () => {
    const { fake, authService } = await setup({ users: [account()] });
    await expect(authService.login('a@qulo.test', 'YanlisSifre1!')).rejects.toBeTruthy();
    expect(fake.table('refresh_tokens')).toHaveLength(0);
  });

  it('silinmiş hesap giriş yapamaz ve varlığını sızdırmaz', async () => {
    const { authService } = await setup({ users: [account({ is_deleted: true })] });
    await expect(authService.login('a@qulo.test', PASSWORD)).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
  });

  // 2026-10-04: eskiden EMAIL_NOT_VERIFIED (403) — yeni kullanıcıların ~%25'i bu duvarda kayboluyordu.
  // Artık giriş açık; kapı eşleşmeye ilk yazımda (emailVerifiedGuard).
  it('doğrulanmamış e-posta ile giriş yapılır ve emailVerified=false döner', async () => {
    const { fake, authService } = await setup({ users: [account({ email_verified: false })] });

    const result = await authService.login('a@qulo.test', PASSWORD);

    expect(result).toMatchObject({ userId: UID, emailVerified: false });
    expect(fake.table('refresh_tokens')[0]).toMatchObject({ user_id: UID });
  });

  it('doğrulanmış hesapta emailVerified=true döner', async () => {
    const { authService } = await setup({ users: [account()] });
    await expect(authService.login('a@qulo.test', PASSWORD)).resolves.toMatchObject({ emailVerified: true });
  });

  it('doğrulanmamış hesapta da yanlış şifre aynı hatayı verir (giriş kapısı gevşemedi)', async () => {
    const { fake, authService } = await setup({ users: [account({ email_verified: false })] });
    await expect(authService.login('a@qulo.test', 'YanlisSifre1!')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(fake.table('refresh_tokens')).toHaveLength(0);
  });

  it('sosyal giriş kullanıcısı şifreyle giremez', async () => {
    const { authService } = await setup({ users: [account({ password_hash: null })] });
    await expect(authService.login('a@qulo.test', PASSWORD)).rejects.toMatchObject({
      code: 'SOCIAL_LOGIN_ONLY',
    });
  });
});

describe('refresh', () => {
  async function loggedIn() {
    const passwordHash = await hashPassword('Sifre1234!');
    const ctx = await setup({
      users: [{
        id: UID, email: 'a@qulo.test', password_hash: passwordHash,
        email_verified: true, is_deleted: false,
      }],
    });
    const session = await ctx.authService.login('a@qulo.test', 'Sifre1234!');
    // JWT `iat` saniye çözünürlüklü: aynı saniyede aynı payload birebir aynı token
    // üretir. Rotasyonun gerçekten yeni token verdiğini görebilmek için saati ilerlet.
    vi.setSystemTime(new Date(NOW.getTime() + 1000));
    return { ...ctx, session };
  }

  it('yeni token çifti üretir', async () => {
    const { authService, session } = await loggedIn();

    const refreshed = await authService.refresh(session.refreshToken);

    expect(refreshed.accessToken).toBeTruthy();
    expect(refreshed.refreshToken).not.toBe(session.refreshToken);
  });

  it('eski refresh token rotasyon sonrası çalışmaz', async () => {
    const { authService, session } = await loggedIn();

    await authService.refresh(session.refreshToken);

    await expect(authService.refresh(session.refreshToken)).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });

  it('yeni token saklanır, eskisi silinir', async () => {
    const { fake, authService, session } = await loggedIn();

    const refreshed = await authService.refresh(session.refreshToken);

    const rows = fake.table('refresh_tokens');
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).toBe(hashToken(refreshed.refreshToken));
  });

  it('bozuk token reddedilir', async () => {
    const { authService } = await loggedIn();
    await expect(authService.refresh('bu-jwt-degil')).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });

  it('geçerli imzalı ama DB\'de olmayan token reddedilir', async () => {
    const { fake, authService, session } = await loggedIn();
    fake.table('refresh_tokens').length = 0;

    await expect(authService.refresh(session.refreshToken)).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });
});

describe('logout', () => {
  it('refresh token\'ı siler ve çevrimdışı yapar', async () => {
    const { fake, authService } = await setup({
      users: [{ id: UID, is_online: true }],
      refresh_tokens: [{ id: 'rt1', user_id: UID, token_hash: hashToken('tok') }],
    });

    await authService.logout(UID, 'tok');

    expect(fake.table('refresh_tokens')).toHaveLength(0);
    expect(fake.table('users')[0].is_online).toBe(false);
  });

  it('token verilmezse de çevrimdışı yapar', async () => {
    const { fake, authService } = await setup({ users: [{ id: UID, is_online: true }] });
    await authService.logout(UID);
    expect(fake.table('users')[0].is_online).toBe(false);
  });

  it('cihaz push token\'ını da düşürür; başka hesabın push token\'ına dokunmaz (aynı telefonda hesap değişimi sızıntısı)', async () => {
    const { fake, authService } = await setup({
      users: [
        { id: UID, is_online: true, push_token: 'cihaz-token-aaaaaaaaaaaaaaaaaaaa' },
        { id: UID2, is_online: true, push_token: 'diger-cihaz-bbbbbbbbbbbbbbbbbbbb' },
      ],
    });
    await authService.logout(UID);
    expect(fake.table('users')[0]).toMatchObject({ is_online: false, push_token: null });
    expect(fake.table('users')[1]).toMatchObject({ is_online: true, push_token: 'diger-cihaz-bbbbbbbbbbbbbbbbbbbb' });
  });

  it('başka kullanıcının token\'ını silmez', async () => {
    const { fake, authService } = await setup({
      users: [{ id: UID, is_online: true }],
      refresh_tokens: [
        { id: 'rt1', user_id: UID, token_hash: hashToken('benim') },
        { id: 'rt2', user_id: UID2, token_hash: hashToken('baskasinin') },
      ],
    });

    await authService.logout(UID, 'benim');

    expect(fake.table('refresh_tokens').map((r) => r.id)).toEqual(['rt2']);
  });
});

describe('forgotPassword', () => {
  /** Hesap var mı bilgisi sızmamalı — iki durumda da sessizce döner. */
  it('olmayan e-posta için hata atmaz ve token yazmaz', async () => {
    const { fake, authService } = await setup({ users: [] });

    await expect(authService.forgotPassword('yok@qulo.test')).resolves.toBeUndefined();
    expect(sentReset).toHaveLength(0);
    expect(fake.table('users')).toHaveLength(0);
  });

  it('kayıtlı e-postaya sıfırlama bağlantısı gönderir', async () => {
    const { fake, authService } = await setup({
      users: [{ id: UID, email: 'a@qulo.test', locale: 'tr' }],
    });

    await authService.forgotPassword('a@qulo.test');

    expect(sentReset).toHaveLength(1);
    expect(fake.table('users')[0].verify_token).toBe(hashToken(sentReset[0].token));
  });

  it('sıfırlama token\'ı 1 saat geçerli', async () => {
    const { fake, authService } = await setup({ users: [{ id: UID, email: 'a@qulo.test' }] });
    await authService.forgotPassword('a@qulo.test');

    expect(fake.table('users')[0].token_expires_at)
      .toBe(new Date(NOW.getTime() + 60 * 60 * 1000).toISOString());
  });

  it('e-postayı normalize eder', async () => {
    const { authService } = await setup({ users: [{ id: UID, email: 'a@qulo.test' }] });
    await authService.forgotPassword('  A@QULO.TEST ');
    expect(sentReset).toHaveLength(1);
  });
});

describe('emailVerificationService.resend', () => {
  const OLD_TOKEN_HASH = hashToken('eski-token');
  const pending = (over: Record<string, unknown> = {}) => ({
    id: UID, email: 'a@qulo.test', locale: 'de', email_verified: false, is_deleted: false,
    verify_token: OLD_TOKEN_HASH,
    token_expires_at: new Date(NOW.getTime() + 3600_000).toISOString(),
    ...over,
  });

  it('doğrulanmamış hesaba yeni bağlantı gönderir: token yenilenir, 24 saat geçerli, kullanıcı dilinde', async () => {
    const { fake, verification } = await setup({ users: [pending()] });

    await expect(verification.resend(UID)).resolves.toEqual({ emailVerified: false, sent: true });

    const row = fake.table('users')[0];
    expect(sentVerification).toHaveLength(1);
    expect(sentVerification[0].email).toBe('a@qulo.test');
    expect(sentVerificationLocales[0]).toBe('de');
    // Hash'li saklanır, e-postadaki düz token'ın hash'i; eski bağlantı geçersiz.
    expect(row.verify_token).toBe(hashToken(sentVerification[0].token));
    expect(row.verify_token).not.toBe(OLD_TOKEN_HASH);
    expect(row.token_expires_at).toBe(new Date(NOW.getTime() + 24 * 3600_000).toISOString());
  });

  it('yeni bağlantı verifyEmail ile hesabı doğrular, eski bağlantı artık çalışmaz', async () => {
    const { fake, verification } = await setup({ users: [pending()] });
    await verification.resend(UID);

    await expect(verification.verify('eski-token')).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    await expect(verification.verify(sentVerification[0].token)).resolves.toEqual({ userId: UID });
    expect(fake.table('users')[0].email_verified).toBe(true);
  });

  it('zaten doğrulanmış hesapta e-posta göndermez, token\'a dokunmaz', async () => {
    const { fake, verification } = await setup({ users: [pending({ email_verified: true })] });

    await expect(verification.resend(UID)).resolves.toEqual({ emailVerified: true, sent: false });
    expect(sentVerification).toHaveLength(0);
    expect(fake.table('users')[0].verify_token).toBe(OLD_TOKEN_HASH);
  });

  it('silinmiş hesap USER_NOT_FOUND alır, e-posta gitmez', async () => {
    const { verification } = await setup({ users: [pending({ is_deleted: true })] });
    await expect(verification.resend(UID)).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
    expect(sentVerification).toHaveLength(0);
  });

  it('gönderim hatası yutulmaz: SERVER_ERROR (istemci yeniden deneyebilsin)', async () => {
    verificationSendError = new Error('gmail down');
    const { verification } = await setup({ users: [pending()] });
    await expect(verification.resend(UID)).rejects.toMatchObject({ code: 'SERVER_ERROR', statusCode: 500 });
  });

  it('token yazımı patlarsa e-posta gönderilmez', async () => {
    const { verification } = await setup({ users: [pending()] }, { failOn: [{ table: 'users', op: 'update' }] });
    await expect(verification.resend(UID)).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(sentVerification).toHaveLength(0);
  });
});

describe('resetPassword', () => {
  const token = 'sifirlama-token';
  const resettable = (over: Record<string, unknown> = {}) => ({
    id: UID, email: 'a@qulo.test', password_hash: 'eski-hash',
    email_verified: true, is_deleted: false,
    verify_token: hashToken(token),
    token_expires_at: new Date(NOW.getTime() + 3600_000).toISOString(),
    ...over,
  });

  it('şifreyi değiştirir ve token\'ı temizler', async () => {
    const { fake, authService } = await setup({ users: [resettable()] });

    await expect(authService.resetPassword(token, 'YeniSifre1!')).resolves.toEqual({ userId: UID });

    const row = fake.table('users')[0];
    expect(row.password_hash).not.toBe('eski-hash');
    expect(row.verify_token).toBeNull();
  });

  it('şifre yazımı patlarsa SERVER_ERROR; oturumlar silinmez, "başarılı" denmez', async () => {
    const { fake, authService } = await setup(
      { users: [resettable()], refresh_tokens: [{ id: 'rt1', user_id: UID }] },
      { failOn: [{ table: 'users', op: 'update' }] },
    );
    await expect(authService.resetPassword(token, 'YeniSifre1!')).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(fake.table('refresh_tokens')).toHaveLength(1);
  });

  it('sıfırlama doğrulanmamış hesabı doğrulanmış yapar (bağlantı e-posta kutusuna gitti)', async () => {
    const { fake, authService } = await setup({ users: [resettable({ email_verified: false })] });
    await authService.resetPassword(token, 'YeniSifre1!');
    expect(fake.table('users')[0].email_verified).toBe(true);
  });

  it('yeni şifreyle giriş yapılabilir', async () => {
    const { authService } = await setup({ users: [resettable()] });

    await authService.resetPassword(token, 'YeniSifre1!');
    await expect(authService.login('a@qulo.test', 'YeniSifre1!')).resolves.toBeTruthy();
  });

  /** Şifre değişince açık tüm oturumlar düşmeli — hesap ele geçirilmişse kritik. */
  it('kullanıcının tüm refresh token\'larını siler', async () => {
    const { fake, authService } = await setup({
      users: [resettable()],
      refresh_tokens: [
        { id: 'rt1', user_id: UID }, { id: 'rt2', user_id: UID },
        { id: 'rt3', user_id: UID2 },
      ],
    });

    await authService.resetPassword(token, 'YeniSifre1!');

    expect(fake.table('refresh_tokens').map((r) => r.id)).toEqual(['rt3']);
  });

  it('geçersiz token reddedilir', async () => {
    const { fake, authService } = await setup({ users: [resettable()] });

    await expect(authService.resetPassword('sahte', 'YeniSifre1!')).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
    expect(fake.table('users')[0].password_hash).toBe('eski-hash');
  });

  it('süresi geçmiş token reddedilir', async () => {
    const { fake, authService } = await setup({
      users: [resettable({ token_expires_at: new Date(NOW.getTime() - 1000).toISOString() })],
    });

    await expect(authService.resetPassword(token, 'YeniSifre1!')).rejects.toMatchObject({
      code: 'TOKEN_EXPIRED',
    });
    expect(fake.table('users')[0].password_hash).toBe('eski-hash');
  });
});

describe('socialLogin', () => {
  const provider = { provider: 'google' as const, id_token: 'tok' };

  it('Case C — yeni kullanıcı yaratır ve doğrulanmış sayar', async () => {
    const { fake, authService } = await setup({ users: [] });

    const result = await authService.socialLogin(provider);

    expect(result.accessToken).toBeTruthy();
    expect(fake.table('users')[0]).toMatchObject({
      email: 'social@qulo.test', provider_id: 'google-123',
      auth_provider: 'google', email_verified: true,
    });
  });

  // Kart 2026-09-29-apple-signin-test-admin-bug: 48 Apple relay hesabi + 51 Google hesabi
  // sosyal Case C insert'i is_test_admin yazmadan gecince prod DB default `true` drift'i
  // yuzunden test_admin isaretlenmisti. Case C'de acik `is_test_admin: false` yazimini kilitler.
  it('Case C — yeni sosyal kullanici is_test_admin=false ile yazilir (DB default drift savunmasi)', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.socialLogin(provider);
    expect(fake.table('users')[0].is_test_admin).toBe(false);
    expect(fake.table('users')[0].is_test_account).toBe(false);
  });

  it('Case C — Android + on-lansman Google hesabi is_store_bot=true, ayni adres iOS\'ta false', async () => {
    socialPayload = { email: 'betsyhicks.16617@gmail.com', providerId: 'google-bot', emailVerified: true, name: 'Betsy', surname: 'Hicks' };
    const android = await setup({ users: [] });
    await android.authService.socialLogin(provider, { platform: 'android' });
    expect(android.fake.table('users')[0].is_store_bot).toBe(true);

    vi.resetModules();
    const ios = await setup({ users: [] });
    await ios.authService.socialLogin(provider, { platform: 'ios' });
    expect(ios.fake.table('users')[0].is_store_bot).toBe(false);
  });

  it('Case C — Apple sagalayicisi (hide-my-email relay) is_test_admin=false yazar', async () => {
    socialPayload = { email: 'abcd@privaterelay.appleid.com', providerId: 'apple.001.xyz', emailVerified: true, name: 'A', surname: 'B' };
    const { fake, authService } = await setup({ users: [] });
    await authService.socialLogin({ provider: 'apple', id_token: 't', name: 'A', surname: 'B' });
    const row = fake.table('users')[0];
    expect(row.is_test_admin).toBe(false);
    expect(row.is_test_account).toBe(false);
    expect(row.auth_provider).toBe('apple');
    expect(row.email).toBe('abcd@privaterelay.appleid.com');
  });

  it('Case C — yaş yoksa profil eksik bildirilir', async () => {
    const { authService } = await setup({ users: [] });
    await expect(authService.socialLogin(provider)).resolves.toMatchObject({
      profileIncomplete: true,
    });
  });

  it('Case C — yeni sosyal kullanıcı tüm dillerle başlar, uygulama dili başta (fr_FR → fr)', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.socialLogin({ ...provider, locale: 'fr_FR' });
    const userId = fake.table('users')[0].id;
    const langs = fake.table('users')[0].preferred_languages as string[];
    expect(fake.table('users')[0].locale).toBe('fr');
    expect(langs[0]).toBe('fr');
    expect([...langs].sort()).toEqual([...SUPPORTED_LOCALES].sort());
    expect(new Set(langs).size).toBe(langs.length);
    expect(fake.rpcCalls).toContainEqual({
      name: 'set_user_languages',
      args: { p_user_id: userId, p_languages: langs },
    });
    expect(fake.table('user_languages')).toHaveLength(0);
  });

  it('Case C — dil RPC\'si patlarsa sosyal giriş yine tamamlanır, sütun dolu kalır', async () => {
    const { fake, authService } = await setup(
      { users: [] },
      { rpc: { set_user_languages: { error: { message: 'rpc down' } } } },
    );
    await expect(authService.socialLogin({ ...provider, locale: 'de' })).resolves.toMatchObject({ profileIncomplete: true });
    expect(fake.table('users')[0].preferred_languages).toEqual(initialPreferredLanguages('de'));
  });

  it('Case C — yeni sosyal kullanıcıya da başlangıç paketi (her güçten 1) verilir', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.socialLogin(provider);
    await vi.waitFor(() =>
      expect(fake.table('user_power_inventory')).toHaveLength(Object.keys(DEFAULT_STARTER_POWERS).length));
    expect(fake.table('user_power_inventory').every((r) => r.count === 1)).toBe(true);
  });

  it('Case C — yeni sosyal kullanıcının rızaları istemci meta\'sıyla kaydedilir', async () => {
    const { fake, authService } = await setup({ users: [] });

    await authService.socialLogin(provider, { platform: 'android', appVersion: '2.0.10+73' });
    await vi.waitFor(() => expect(fake.table('user_consents')).toHaveLength(3));

    for (const row of fake.table('user_consents')) {
      expect(row).toMatchObject({ platform: 'android', app_version: '2.0.10+73' });
    }
  });

  it('Case A — provider_id eşleşince mevcut hesaba girer', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: 'google-123',
        is_deleted: false, is_banned: false, age: 30, name: 'Ada', surname: 'L',
      }],
    });

    await expect(authService.socialLogin(provider)).resolves.toMatchObject({
      userId: UID, profileIncomplete: false,
    });
    expect(fake.table('users')).toHaveLength(1);
  });

  it('Case A — eksik ad/soyad sağlayıcıdan tamamlanır', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: 'google-123',
        is_deleted: false, is_banned: false, age: 30, name: '', surname: '',
      }],
    });

    await authService.socialLogin(provider);

    expect(fake.table('users')[0]).toMatchObject({ name: 'Ada', surname: 'Lovelace' });
  });

  it('Case A — mevcut ad üzerine yazmaz', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: 'google-123',
        is_deleted: false, is_banned: false, age: 30, name: 'Kendi Adım', surname: 'Soyadım',
      }],
    });

    await authService.socialLogin(provider);
    expect(fake.table('users')[0].name).toBe('Kendi Adım');
  });

  it('Case A — banlı hesap girişi reddedilir', async () => {
    const { authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: 'google-123',
        is_deleted: false, is_banned: true, age: 30,
      }],
    });

    await expect(authService.socialLogin(provider)).rejects.toMatchObject({
      code: 'ACCOUNT_BANNED',
    });
  });

  it('Case B — e-posta eşleşince hesabı sağlayıcıya bağlar', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: null,
        is_deleted: false, is_banned: false, age: 25, name: 'Ada', surname: 'L',
      }],
    });

    await expect(authService.socialLogin(provider)).resolves.toMatchObject({ userId: UID });
    expect(fake.table('users')[0]).toMatchObject({
      provider_id: 'google-123', auth_provider: 'google',
    });
    expect(fake.table('users')).toHaveLength(1);
  });

  /**
   * Tüm-diller varsayılanı yalnız hesap DOĞARKEN: mevcut kullanıcının sosyal girişi (Case A/B)
   * kendi daralttığı dil listesine dokunmamalı.
   */
  it.each([
    ['Case A', { provider_id: 'google-123' }],
    ['Case B', { provider_id: null }],
  ])('%s — mevcut kullanıcının girişinde dil tercihi değişmez', async (_case, over) => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', is_deleted: false, is_banned: false, age: 30,
        name: 'Ada', surname: 'L', email_verified: true, locale: 'tr', preferred_languages: ['tr', 'en'], ...over,
      }],
      user_languages: [{ user_id: UID, language_code: 'tr' }, { user_id: UID, language_code: 'en' }],
    });

    await expect(authService.socialLogin({ ...provider, locale: 'de' })).resolves.toMatchObject({ userId: UID });
    expect(fake.table('users')[0].preferred_languages).toEqual(['tr', 'en']);
    expect(fake.table('user_languages')).toHaveLength(2);
    expect(fake.rpcCalls.filter((c) => c.name === 'set_user_languages')).toHaveLength(0);
  });

  /**
   * Ön-hesap ele geçirme (2026-10-04 review): giriş doğrulamasız olunca biri kurbanın e-postasıyla
   * kendi şifresiyle kayıt olup oturum tutabilir. Gerçek sahip sağlayıcıyla gelince doğrulanmamış
   * dönemin şifresi ve oturumları düşmeli; yoksa saldırgan doğrulanmış hesapla mesajlaşırdı.
   */
  it('Case B — doğrulanmamış e-posta hesabı bağlanınca doğrulanır, eski şifre ve oturumlar düşer', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: null, email_verified: false, password_hash: 'saldirgan-hash',
        is_deleted: false, is_banned: false, age: 25, name: 'Ada', surname: 'L',
      }],
      refresh_tokens: [{ id: 'rt-saldirgan', user_id: UID, token_hash: 'x' }, { id: 'rt-baska', user_id: UID2, token_hash: 'y' }],
    });

    const result = await authService.socialLogin(provider);

    expect(result).toMatchObject({ userId: UID, emailVerified: true });
    expect(fake.table('users')[0]).toMatchObject({ email_verified: true, provider_id: 'google-123', password_hash: null });
    // Yalnız yeni sosyal oturum + başka kullanıcının token'ı kalır.
    expect(fake.table('refresh_tokens').map((t) => t.id)).not.toContain('rt-saldirgan');
    expect(fake.table('refresh_tokens').find((t) => t.id === 'rt-baska')).toBeTruthy();
    expect(fake.table('refresh_tokens').filter((t) => t.user_id === UID)).toEqual([
      expect.objectContaining({ token_hash: hashToken(result.refreshToken) }),
    ]);
  });

  it('Case B — doğrulanmış hesapta şifre korunur (yalnız bağlanır)', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: null, email_verified: true, password_hash: 'kendi-hash',
        is_deleted: false, is_banned: false, age: 25, name: 'Ada', surname: 'L',
      }],
    });
    await authService.socialLogin(provider);
    expect(fake.table('users')[0].password_hash).toBe('kendi-hash');
  });

  it('Case B — sağlayıcı e-postayı doğrulamadıysa (Google claim false) hesaba bağlamaz', async () => {
    socialPayload = { email: 'social@qulo.test', providerId: 'google-123', emailVerified: false, name: 'Ada', surname: 'L' };
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: null, email_verified: true, password_hash: 'kendi-hash',
        is_deleted: false, is_banned: false, age: 25, name: 'Ada', surname: 'L',
      }],
    });

    await expect(authService.socialLogin(provider)).rejects.toMatchObject({ code: 'EMAIL_ALREADY_EXISTS' });
    expect(fake.table('users')[0]).toMatchObject({ provider_id: null, password_hash: 'kendi-hash' });
    expect(fake.table('refresh_tokens')).toHaveLength(0);
  });

  it('Case B — bağlama yazımı patlarsa SERVER_ERROR, oturum açılmaz', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: null, email_verified: true,
        is_deleted: false, is_banned: false, age: 25, name: 'Ada', surname: 'L',
      }],
    }, { failOn: [{ table: 'users', op: 'update' }] });
    await expect(authService.socialLogin(provider)).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(fake.table('refresh_tokens')).toHaveLength(0);
  });

  it('Case C — sağlayıcı e-postayı doğrulamadıysa hesap doğrulanmamış açılır', async () => {
    socialPayload = { email: 'yeni-social@qulo.test', providerId: 'google-777', emailVerified: false };
    const { fake, authService } = await setup({ users: [] });
    await expect(authService.socialLogin(provider)).resolves.toMatchObject({ emailVerified: false });
    expect(fake.table('users')[0].email_verified).toBe(false);
  });

  it('Case A — sağlayıcı e-postayı doğrulamadıysa doğrulanmamış hesap öyle kalır', async () => {
    socialPayload = { email: 'social@qulo.test', providerId: 'google-123', emailVerified: false };
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: 'google-123', email_verified: false,
        is_deleted: false, is_banned: false, age: 30, name: 'Ada', surname: 'L',
      }],
    });
    await expect(authService.socialLogin(provider)).resolves.toMatchObject({ emailVerified: false });
    expect(fake.table('users')[0].email_verified).toBe(false);
  });

  it('Case A — daha önce doğrulanmadan bağlanmış hesap girişte doğrulanmış olur', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: 'google-123', email_verified: false,
        is_deleted: false, is_banned: false, age: 30, name: 'Ada', surname: 'L',
      }],
    });

    await expect(authService.socialLogin(provider)).resolves.toMatchObject({ emailVerified: true });
    expect(fake.table('users')[0].email_verified).toBe(true);
  });

  it('Case B — banlı hesap reddedilir', async () => {
    const { authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: null,
        is_deleted: false, is_banned: true, age: 25,
      }],
    });

    await expect(authService.socialLogin(provider)).rejects.toMatchObject({
      code: 'ACCOUNT_BANNED',
    });
  });

  /**
   * Bilinen 401 bug'ının alanı: Case A ve Case B silinmiş hesapta AYNI davranmalı.
   * İkisi de hard delete edip temiz hesap açmalı — biri yapıp diğeri yapmazsa
   * kullanıcı silinmiş hesapla tekrar girmeye çalıştığında 401 alıyor.
   */
  it('Case A — silinmiş hesap temizlenip yeni hesap açılır', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: 'google-123',
        is_deleted: true, is_banned: false, age: 30,
      }],
    });

    const result = await authService.socialLogin(provider);

    expect(result.userId).not.toBe(UID);
    expect(fake.table('users')).toHaveLength(1);
    expect(fake.table('users')[0].is_deleted).toBeUndefined();
    // Purge sonrası açılan hesap yeni hesaptır: tüm dillerle başlar (eski listenin kalıntısı yok).
    expect([...(fake.table('users')[0].preferred_languages as string[])].sort()).toEqual([...SUPPORTED_LOCALES].sort());
  });

  it('Case B — silinmiş hesap temizlenip yeni hesap açılır', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: null,
        is_deleted: true, is_banned: false, age: 30,
      }],
    });

    const result = await authService.socialLogin(provider);

    expect(result.userId).not.toBe(UID);
    expect(fake.table('users')).toHaveLength(1);
  });

  /** Ban kaçırma yolu: sosyal girişte de silinmiş + banlı hesap purge edilmemeli. */
  it('Case A — silinmiş ama banlı hesap temizlenmez, giriş reddedilir', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: 'google-123',
        is_deleted: true, is_banned: true, age: 30,
      }],
      reports: [{ id: 'rp1', reporter_id: UID2, reported_id: UID }],
    });

    await expect(authService.socialLogin(provider)).rejects.toMatchObject({ code: 'ACCOUNT_BANNED' });

    expect(fake.table('users').map((u) => u.id)).toEqual([UID]);
    expect(fake.table('reports')).toHaveLength(1);
  });

  it('Case B — silinmiş ama banlı hesap temizlenmez, giriş reddedilir', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: null,
        is_deleted: true, is_banned: true, age: 30,
      }],
    });

    await expect(authService.socialLogin(provider)).rejects.toMatchObject({ code: 'ACCOUNT_BANNED' });

    expect(fake.table('users').map((u) => u.id)).toEqual([UID]);
  });

  it('silinmiş hesabın verileri de temizlenir', async () => {
    const { fake, authService } = await setup({
      users: [{
        id: UID, email: 'social@qulo.test', provider_id: 'google-123',
        is_deleted: true, is_banned: false, age: 30,
      }],
      questions: [{ id: 'q1', user_id: UID }],
      diamond_transactions: [{ id: 'd1', user_id: UID }],
    }, { storage: { photos: [`${UID}/a.jpg`] } });

    await authService.socialLogin(provider);

    expect(fake.table('questions')).toHaveLength(0);
    expect(fake.table('diamond_transactions')).toHaveLength(0);
    expect(fake.storageFiles('photos')).toHaveLength(0);
  });

  it('token doğrulaması başarısızsa reddedilir', async () => {
    socialPayload = new Error('gecersiz token');
    const { fake, authService } = await setup({ users: [] });

    await expect(authService.socialLogin(provider)).rejects.toMatchObject({
      code: 'SOCIAL_AUTH_FAILED',
    });
    expect(fake.table('users')).toHaveLength(0);
  });

  it('e-posta vermeyen sağlayıcı için yer tutucu e-posta üretir', async () => {
    socialPayload = { email: '', providerId: 'apple-999', emailVerified: true };
    const { fake, authService } = await setup({ users: [] });

    await authService.socialLogin({ provider: 'apple', id_token: 'tok' });

    expect(fake.table('users')[0].email).toBe('apple-999@social.qulo.app');
  });

  it('oturum açınca refresh token saklanır ve çevrimiçi olur', async () => {
    const { fake, authService } = await setup({ users: [] });

    const result = await authService.socialLogin(provider);

    expect(fake.table('refresh_tokens')[0].token_hash).toBe(hashToken(result.refreshToken));
    expect(fake.table('users')[0].is_online).toBe(true);
  });

  it('Case C — locale payload\'dan gelir', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.socialLogin({ ...provider, locale: 'de' });
    expect(fake.table('users')[0].locale).toBe('de');
  });

  it('Case C — locale yoksa en (tr degil)', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.socialLogin(provider);
    expect(fake.table('users')[0].locale).toBe('en');
  });

  it('Case C — desteklenmeyen locale en\'e duser', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.socialLogin({ ...provider, locale: 'xx' });
    expect(fake.table('users')[0].locale).toBe('en');
  });

  /**
   * localeProvider'in Locale.toString() ciktisi bolgeli olabilir (en-US gibi).
   * Validator artik bunu 400'lemiyor (bkz. auth.validator.test.ts) — servis
   * tarafi da localeFromTag ile tolere edip normalize etmeli.
   */
  it('Case C — bolgeli locale (en-US) tolere edilip normalize edilir', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.socialLogin({ ...provider, locale: 'en-US' });
    expect(fake.table('users')[0].locale).toBe('en');
  });

  /**
   * Asil risk senaryosu (review named-risk 4): Turk kullanicinin cihaz locale'i
   * `Locale.toString()` ile `tr_TR` olarak gelebilir. Eski resolveLocale bunu
   * tam eslesme aramadigi icin 'en'e dusururdu — tam da Critical 1'in anlattigi
   * bosaltilmis discover feed riskini payload uzerinden tekrar tetiklerdi.
   * localeFromTag alt cizgiden sonrasini soyup 'tr'yi dogru cozer.
   */
  it('Case C — bolgeli locale (tr_TR) dogru sekilde tr\'ye cozulur', async () => {
    const { fake, authService } = await setup({ users: [] });
    await authService.socialLogin({ ...provider, locale: 'tr_TR' });
    expect(fake.table('users')[0].locale).toBe('tr');
  });
});

/**
 * Başlangıç güçleri (2026-09-25): kaynak ekonomi config `rewards.starterPowers`, envantere yazılır.
 * Sabit 2× ORACLE dönemi bitti — hangi güç, kaç adet: config'ten, deploy'suz değişir.
 * Hediye fire-and-forget; bu yüzden envanter `vi.waitFor` ile beklenir.
 */
describe('başlangıç güçleri (rewards.starterPowers)', () => {
  const inventoryOf = (fake: Awaited<ReturnType<typeof setup>>['fake'], userId: string) =>
    fake.table('user_power_inventory').filter((r) => r.user_id === userId);

  /** Aktif config satırı: starterPowers verilirse onunla, undefined ise alan tamamen yok (eski versiyon). */
  const configWith = (starterPowers: Record<string, number> | undefined) => {
    const rewards = rewardsWithoutStarterPowers();
    return {
      ...activeConfigRow(),
      config: { ...economyConfigFixture, rewards: starterPowers ? { ...rewards, starterPowers } : rewards },
    };
  };

  const ALL = Object.keys(DEFAULT_STARTER_POWERS);

  it('eski config\'te starterPowers alanı yoksa varsayılan paket (her güçten 1) verilir', async () => {
    const { fake, authService } = await setup({ users: [], economy_config_versions: [configWith(undefined)] });
    await authService.register(registerInput());
    const uid = fake.table('users')[0].id as string;

    await vi.waitFor(() => expect(inventoryOf(fake, uid)).toHaveLength(ALL.length));
    expect(inventoryOf(fake, uid).every((r) => r.count === 1)).toBe(true);
  });

  it('config yalnız bir gücü tanımlıyorsa yalnız o verilir, adet config\'ten gelir', async () => {
    const { fake, authService } = await setup({ users: [], economy_config_versions: [configWith({ ORACLE: 2 })] });
    await authService.register(registerInput());
    const uid = fake.table('users')[0].id as string;

    await vi.waitFor(() => expect(inventoryOf(fake, uid)).toHaveLength(1));
    expect(inventoryOf(fake, uid)[0]).toMatchObject({ power_name: 'ORACLE', count: 2 });
  });

  it('adedi 0 olan güç hediye edilmez', async () => {
    const { fake, authService } = await setup({ users: [], economy_config_versions: [configWith({ ORACLE: 0, HALF: 1 })] });
    await authService.register(registerInput());
    const uid = fake.table('users')[0].id as string;

    await vi.waitFor(() => expect(inventoryOf(fake, uid)).toHaveLength(1));
    expect(inventoryOf(fake, uid)[0]).toMatchObject({ power_name: 'HALF', count: 1 });
  });

  /** Fail-open: bir gücün yazımı patlarsa kayıt bozulmaz, diğer güçler yine verilir. */
  it('bir gücün envanter yazımı patlarsa diğerleri verilir ve kayıt tamamlanır', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { fake, authService } = await setup(
      { users: [] },
      { failOn: [{ table: 'user_power_inventory', op: 'insert', failAfter: ALL.length - 1 }] },
    );

    await expect(authService.register(registerInput())).resolves.toMatchObject({ email: 'yeni@qulo.test' });
    const uid = fake.table('users')[0].id as string;
    await vi.waitFor(() => expect(inventoryOf(fake, uid)).toHaveLength(ALL.length - 1));
    expect(quiet).toHaveBeenCalledWith(expect.stringContaining('Starter power grant failed'), expect.anything());
    quiet.mockRestore();
  });

  it('aktif config yoksa kayıt yine tamamlanır, envanter boş kalır', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { fake, authService } = await setup({ users: [], economy_config_versions: [] });

    await expect(authService.register(registerInput())).resolves.toMatchObject({ email: 'yeni@qulo.test' });
    await vi.waitFor(() => expect(quiet).toHaveBeenCalledWith(expect.stringContaining('Starter pack config unavailable'), expect.anything()));
    expect(fake.table('user_power_inventory')).toHaveLength(0);
    quiet.mockRestore();
  });

  /**
   * Hediye çiftçiliği (server-review, 2026-09-25): silinmiş hesap yeniden kaydolunca purge + Case C
   * yeni hesap açıyor; paket her turda verilse "bedava SKIP_ALL → eşleşme → sil → kaydol" sınırsız olur.
   */
  it('silinmiş hesabın e-postasıyla yeniden kayıtta paket VERİLMEZ', async () => {
    const { fake, authService } = await setup({
      users: [{ id: UID, email: 'yeni@qulo.test', is_deleted: true }],
    });

    await authService.register(registerInput());
    await vi.waitFor(() => expect(sentVerification).toHaveLength(1)); // kayıt akışı hediye noktasını geçti
    await vi.advanceTimersByTimeAsync(50); // asenkron hediye zinciri (olsaydı) tamamlanırdı
    expect(fake.table('users')).toHaveLength(1);
    expect(fake.table('user_power_inventory')).toHaveLength(0);
  });

  it('silinmiş sosyal hesabın (provider eşleşmesi) yeniden girişinde paket VERİLMEZ', async () => {
    const { fake, authService } = await setup({
      users: [{ id: UID, email: 'social@qulo.test', provider_id: 'google-123', is_deleted: true }],
    });

    const result = await authService.socialLogin({ provider: 'google', id_token: 'tok' });
    expect(result.accessToken).toBeTruthy(); // Case C: yeni hesap açıldı
    await vi.advanceTimersByTimeAsync(50);
    expect(fake.table('users')).toHaveLength(1);
    expect(fake.table('users')[0].id).not.toBe(UID);
    expect(fake.table('user_power_inventory')).toHaveLength(0);
  });
});
