import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createFakeSupabase, type FailureSpec, type FakeSupabaseOptions } from '../helpers/fake-supabase.js';

/**
 * app_config satiri her resume'da (/app/config) ve seed cron'unun her tikinde okunuyordu; artik
 * 60 sn surec ici onbellek. Admin guncellemesi temizler; suren okuma eski satiri geri yazamaz.
 */
function satir(ek: Record<string, unknown> = {}) {
  return {
    id: 'cfg', min_version_ios: '2.0.0', min_version_android: '2.0.0',
    latest_version_ios: '2.0.14', latest_version_android: '2.0.14',
    store_url_ios: 'ios', store_url_android: 'android', is_maintenance: false,
    maintenance_message_tr: null, maintenance_message_en: null, is_force_update_enabled: false,
    seed_reply_enabled: true, seed_reply_fast_mode: false, photo_moderation_enabled: true,
    updated_at: '2026-09-28T00:00:00Z', ...ek,
  };
}

async function setup(
  opts: { failOn?: FailureSpec[]; holdRead?: FakeSupabaseOptions['holdRead']; satirEk?: Record<string, unknown> } = {},
) {
  const { satirEk, ...fakeOpts } = opts;
  const fake = createFakeSupabase({ app_config: [satir(satirEk)] }, fakeOpts);
  vi.doMock('../../src/config/supabase.js', () => ({ supabase: fake.client }));
  const { appConfigService } = await import('../../src/services/app-config.service.js');
  const okumalar = () => fake.queries.filter((q) => q.table === 'app_config' && q.op === 'select').length;
  return { fake, appConfigService, okumalar };
}

beforeEach(() => vi.resetModules());

describe('appConfigService.getRow onbellegi', () => {
  it('getConfig ve getRow ayni onbellegi paylasir: ardisik cagrilar tek okuma', async () => {
    const { appConfigService, okumalar } = await setup();
    expect((await appConfigService.getConfig('ios', 'tr')).latestVersion).toBe('2.0.14');
    expect((await appConfigService.getRow())?.seed_reply_enabled).toBe(true);
    // 1 satir okumasi + power_demo_enabled (078) + ads_enabled (079) + local_schedule_enabled (090) + media_questions_enabled (084) kolon okumalari (getRow listesinden AYRI).
    // Satir onbellegi paylasilmasaydi 5 olurdu.
    expect(okumalar()).toBe(5);
  });

  it('okuma hatasi null doner (getConfig varsayilanlari) ve onbellege YAZILMAZ', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { appConfigService, okumalar } = await setup({ failOn: [{ table: 'app_config', op: 'select' }] });
    expect(await appConfigService.getRow()).toBeNull();
    expect((await appConfigService.getConfig('android', 'en')).minVersion).toBe('0.0.0');
    expect(okumalar()).toBe(2);
    expect(log).toHaveBeenCalledWith('[app-config] okunamadi:', expect.any(String));
    log.mockRestore();
  });

  it('admin guncellemesi sirasinda suren okuma eski satiri onbellege GERI YAZAMAZ (yaris)', async () => {
    // Review 2026-09-28'de yeniden uretildi: panelden seed kill-switch kapatilirken suren bir
    // /app/config okumasi eski "acik" satiri 60 sn geri yaziyordu; sonraki tik botu calistiriyordu.
    let ac: () => void = () => undefined;
    const kapi = new Promise<void>((r) => { ac = r; });
    const { appConfigService } = await setup({ holdRead: { table: 'app_config', until: kapi } });

    const surenOkuma = appConfigService.getRow();
    await appConfigService.updateConfig({ seed_reply_enabled: false });
    ac();
    expect((await surenOkuma)?.seed_reply_enabled).toBe(true);   // o okuma eskiyi gorur

    expect((await appConfigService.getRow())?.seed_reply_enabled).toBe(false);
  });
});

describe('appConfigService.getDiscoverDormantDays (migration 074)', () => {
  it('kolondaki degeri doner ve onbellekler: ardisik cagrilar tek okuma', async () => {
    const { appConfigService, okumalar } = await setup({ satirEk: { discover_dormant_days: 21 } });
    expect(await appConfigService.getDiscoverDormantDays()).toBe(21);
    expect(await appConfigService.getDiscoverDormantDays()).toBe(21);
    expect(okumalar()).toBe(1);
  });

  it('0 (kapali) gecerli bir degerdir, varsayilana dusmez', async () => {
    const { appConfigService } = await setup({ satirEk: { discover_dormant_days: 0 } });
    expect(await appConfigService.getDiscoverDormantDays()).toBe(0);
  });

  it('kolon yoksa (074 uygulanmadan deploy) varsayilan (3, 080) doner; varsayilan da onbelleklenir, uyari bir kez', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { appConfigService, okumalar } = await setup();   // satirda kolon yok
    const { DEFAULT_DISCOVER_DORMANT_DAYS } = await import('../../src/services/app-config.service.js');
    expect(DEFAULT_DISCOVER_DORMANT_DAYS).toBe(3);
    expect(await appConfigService.getDiscoverDormantDays()).toBe(DEFAULT_DISCOVER_DORMANT_DAYS);
    expect(await appConfigService.getDiscoverDormantDays()).toBe(DEFAULT_DISCOVER_DORMANT_DAYS);
    expect(okumalar()).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('kolon yok hatasi (42703) varsayilani onbellekler', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { appConfigService, okumalar } = await setup({
      failOn: [{ table: 'app_config', op: 'select', error: { message: 'column does not exist', code: '42703' } }],
    });
    expect(await appConfigService.getDiscoverDormantDays()).toBe(3);
    expect(await appConfigService.getDiscoverDormantDays()).toBe(3);
    expect(okumalar()).toBe(1);
    warn.mockRestore();
  });

  it('gecici okuma hatasi: o cagri varsayilani kullanir (discover patlamaz) ama ONBELLEKLENMEZ — admin 0 degeri geri gelir', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { appConfigService, okumalar } = await setup({
      satirEk: { discover_dormant_days: 0 },
      failOn: [{ table: 'app_config', op: 'select', error: { message: 'timeout', code: '57014' }, times: 1 }],
    });
    expect(await appConfigService.getDiscoverDormantDays()).toBe(3);
    expect(await appConfigService.getDiscoverDormantDays()).toBe(0);
    expect(okumalar()).toBe(2);
    err.mockRestore();
  });

  it('admin guncellemesi esik onbellegini de temizler', async () => {
    const { appConfigService } = await setup({ satirEk: { discover_dormant_days: 14 } });
    expect(await appConfigService.getDiscoverDormantDays()).toBe(14);
    await appConfigService.updateConfig({ discover_dormant_days: 30 });
    expect(await appConfigService.getDiscoverDormantDays()).toBe(30);
  });
});

describe('appConfigService canli hedef ayarlari (migration 080)', () => {
  it('kolonlar yoksa varsayilanlar: dislama 30 gun, cevapsiz tavan 3, recall e-postasi KAPALI', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { appConfigService } = await setup();
    expect(await appConfigService.getDiscoverInactiveExcludeDays()).toBe(30);
    expect(await appConfigService.getDiscoverUnansweredMatchCap()).toBe(3);
    expect(await appConfigService.getRecallEmailEnabled()).toBe(false);
    warn.mockRestore();
  });

  it('kolon degerleri okunur; 0 (kapali) varsayilana dusmez', async () => {
    const { appConfigService } = await setup({
      satirEk: { discover_inactive_exclude_days: 0, discover_unanswered_match_cap: 0, recall_email_enabled: true },
    });
    expect(await appConfigService.getDiscoverInactiveExcludeDays()).toBe(0);
    expect(await appConfigService.getDiscoverUnansweredMatchCap()).toBe(0);
    expect(await appConfigService.getRecallEmailEnabled()).toBe(true);
  });

  it('negatif / tam sayi olmayan deger gecersiz: varsayilan doner, uyari kolon basina bir kez', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { appConfigService } = await setup({ satirEk: { discover_inactive_exclude_days: -1, discover_unanswered_match_cap: 2.5 } });
    expect(await appConfigService.getDiscoverInactiveExcludeDays()).toBe(30);
    expect(await appConfigService.getDiscoverUnansweredMatchCap()).toBe(3);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('recall e-postasi okuma hatasinda KAPALI (fail-closed)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { appConfigService } = await setup({
      satirEk: { recall_email_enabled: true },
      failOn: [{ table: 'app_config', op: 'select', error: { message: 'timeout', code: '57014' }, times: 1 }],
    });
    expect(await appConfigService.getRecallEmailEnabled()).toBe(false);
    expect(await appConfigService.getRecallEmailEnabled()).toBe(true);
    err.mockRestore();
  });

  it('admin guncellemesi yeni ayarlarin onbellegini de temizler', async () => {
    const { appConfigService } = await setup({ satirEk: { discover_unanswered_match_cap: 3, recall_email_enabled: false } });
    expect(await appConfigService.getDiscoverUnansweredMatchCap()).toBe(3);
    expect(await appConfigService.getRecallEmailEnabled()).toBe(false);
    await appConfigService.updateConfig({ discover_unanswered_match_cap: 5, recall_email_enabled: true });
    expect(await appConfigService.getDiscoverUnansweredMatchCap()).toBe(5);
    expect(await appConfigService.getRecallEmailEnabled()).toBe(true);
  });
});

describe('appConfigService.getMutualMatchEnabled (migration 075)', () => {
  it('true okunur ve önbelleğe alınır (ardışık çağrı tek okuma)', async () => {
    const { appConfigService, okumalar } = await setup({ satirEk: { mutual_match_enabled: true } });
    expect(await appConfigService.getMutualMatchEnabled()).toBe(true);
    expect(await appConfigService.getMutualMatchEnabled()).toBe(true);
    expect(okumalar()).toBe(1);
  });

  it('kolon yoksa (075 uygulanmamış) kapalı sayılır', async () => {
    const { appConfigService } = await setup();
    expect(await appConfigService.getMutualMatchEnabled()).toBe(false);
  });

  it('okuma hatasında kapalı döner ve önbelleğe YAZILMAZ', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { appConfigService, okumalar } = await setup({ failOn: [{ table: 'app_config', op: 'select' }] });
    expect(await appConfigService.getMutualMatchEnabled()).toBe(false);
    expect(await appConfigService.getMutualMatchEnabled()).toBe(false);
    expect(okumalar()).toBe(2);
  });

  it('updateConfig önbelleği temizler: yeni değer hemen görünür', async () => {
    const { appConfigService } = await setup({ satirEk: { mutual_match_enabled: false } });
    expect(await appConfigService.getMutualMatchEnabled()).toBe(false);
    await appConfigService.updateConfig({ mutual_match_enabled: true });
    expect(await appConfigService.getMutualMatchEnabled()).toBe(true);
  });
});

describe('appConfigService.getServedGateEnabled (migration 077)', () => {
  it('true okunur ve önbelleğe alınır (ardışık çağrı tek okuma)', async () => {
    const { appConfigService, okumalar } = await setup({ satirEk: { served_gate_enabled: true } });
    expect(await appConfigService.getServedGateEnabled()).toBe(true);
    expect(await appConfigService.getServedGateEnabled()).toBe(true);
    expect(okumalar()).toBe(1);
  });

  it('kolon yoksa (077 uygulanmamış) kapalı sayılır', async () => {
    const { appConfigService } = await setup();
    expect(await appConfigService.getServedGateEnabled()).toBe(false);
  });

  it('okuma hatasında kapalı döner ve önbelleğe YAZILMAZ', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { appConfigService, okumalar } = await setup({ failOn: [{ table: 'app_config', op: 'select' }] });
    expect(await appConfigService.getServedGateEnabled()).toBe(false);
    expect(await appConfigService.getServedGateEnabled()).toBe(false);
    expect(okumalar()).toBe(2);
  });

  it('mutual anahtarından bağımsız önbellek: biri diğerinin değerini döndürmez', async () => {
    const { appConfigService } = await setup({ satirEk: { served_gate_enabled: true, mutual_match_enabled: false } });
    expect(await appConfigService.getMutualMatchEnabled()).toBe(false);
    expect(await appConfigService.getServedGateEnabled()).toBe(true);
  });

  it('updateConfig önbelleği temizler: yeni değer hemen görünür', async () => {
    const { appConfigService } = await setup({ satirEk: { served_gate_enabled: false } });
    expect(await appConfigService.getServedGateEnabled()).toBe(false);
    await appConfigService.updateConfig({ served_gate_enabled: true });
    expect(await appConfigService.getServedGateEnabled()).toBe(true);
  });
});

describe('appConfigService.getPowerDemoEnabled (migration 078)', () => {
  it('false okunur ve önbelleğe alınır (ardışık çağrı tek okuma)', async () => {
    const { appConfigService, okumalar } = await setup({ satirEk: { power_demo_enabled: false } });
    expect(await appConfigService.getPowerDemoEnabled()).toBe(false);
    expect(await appConfigService.getPowerDemoEnabled()).toBe(false);
    expect(okumalar()).toBe(1);
  });

  it('kolon yoksa (078 uygulanmamış) AÇIK sayılır — diğer anahtarların tersine varsayılan true', async () => {
    const { appConfigService } = await setup();
    expect(await appConfigService.getPowerDemoEnabled()).toBe(true);
  });

  it('kolon yok hatası (42703) varsayılanı (true) önbellekler', async () => {
    const { appConfigService, okumalar } = await setup({
      failOn: [{ table: 'app_config', op: 'select', error: { message: 'column does not exist', code: '42703' } }],
    });
    expect(await appConfigService.getPowerDemoEnabled()).toBe(true);
    expect(await appConfigService.getPowerDemoEnabled()).toBe(true);
    expect(okumalar()).toBe(1);
  });

  it('geçici okuma hatasında true döner ve önbelleğe YAZILMAZ — admin false değeri geri gelir', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { appConfigService, okumalar } = await setup({
      satirEk: { power_demo_enabled: false },
      failOn: [{ table: 'app_config', op: 'select', error: { message: 'timeout', code: '57014' }, times: 1 }],
    });
    expect(await appConfigService.getPowerDemoEnabled()).toBe(true);
    expect(await appConfigService.getPowerDemoEnabled()).toBe(false);
    expect(okumalar()).toBe(2);
    err.mockRestore();
  });

  it('diğer anahtarlardan bağımsız önbellek: biri diğerinin değerini döndürmez', async () => {
    const { appConfigService } = await setup({
      satirEk: { power_demo_enabled: false, served_gate_enabled: true, mutual_match_enabled: true },
    });
    expect(await appConfigService.getServedGateEnabled()).toBe(true);
    expect(await appConfigService.getMutualMatchEnabled()).toBe(true);
    expect(await appConfigService.getPowerDemoEnabled()).toBe(false);
  });

  it('60 sn önbellek: iki getConfig\'te kolon tek kez okunur (satır 1 + kolon 1)', async () => {
    const { appConfigService, okumalar } = await setup({ satirEk: { power_demo_enabled: false } });
    expect((await appConfigService.getConfig('ios', 'tr')).powerDemoEnabled).toBe(false);
    expect((await appConfigService.getConfig('android', 'en')).powerDemoEnabled).toBe(false);
    expect(okumalar()).toBe(5);
  });

  it('updateConfig power_demo_enabled önbelleğini temizler: yeni değer hemen görünür', async () => {
    const { appConfigService } = await setup({ satirEk: { power_demo_enabled: true } });
    expect(await appConfigService.getPowerDemoEnabled()).toBe(true);
    await appConfigService.updateConfig({ power_demo_enabled: false });
    expect(await appConfigService.getPowerDemoEnabled()).toBe(false);
  });
});

describe('appConfigService.getAdsEnabled (migration 079)', () => {
  it('true okunur ve önbelleğe alınır (ardışık çağrı tek okuma)', async () => {
    const { appConfigService, okumalar } = await setup({ satirEk: { ads_enabled: true } });
    expect(await appConfigService.getAdsEnabled()).toBe(true);
    expect(await appConfigService.getAdsEnabled()).toBe(true);
    expect(okumalar()).toBe(1);
  });

  it('kolon yoksa (079 uygulanmamış) KAPALI sayılır — fail-closed', async () => {
    const { appConfigService } = await setup();
    expect(await appConfigService.getAdsEnabled()).toBe(false);
  });

  it('kolon yok hatası (42703) varsayılanı (false) önbellekler', async () => {
    const { appConfigService, okumalar } = await setup({
      failOn: [{ table: 'app_config', op: 'select', error: { message: 'column does not exist', code: '42703' } }],
    });
    expect(await appConfigService.getAdsEnabled()).toBe(false);
    expect(await appConfigService.getAdsEnabled()).toBe(false);
    expect(okumalar()).toBe(1);
  });

  it('geçici okuma hatasında false döner ve önbelleğe YAZILMAZ — admin true değeri geri gelir', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { appConfigService, okumalar } = await setup({
      satirEk: { ads_enabled: true },
      failOn: [{ table: 'app_config', op: 'select', error: { message: 'timeout', code: '57014' }, times: 1 }],
    });
    expect(await appConfigService.getAdsEnabled()).toBe(false);
    expect(await appConfigService.getAdsEnabled()).toBe(true);
    expect(okumalar()).toBe(2);
    err.mockRestore();
  });

  it('updateConfig ads_enabled önbelleğini temizler: yeni değer hemen görünür', async () => {
    const { appConfigService } = await setup({ satirEk: { ads_enabled: false } });
    expect(await appConfigService.getAdsEnabled()).toBe(false);
    await appConfigService.updateConfig({ ads_enabled: true });
    expect(await appConfigService.getAdsEnabled()).toBe(true);
  });
});

describe('appConfigService.getMediaQuestionsEnabled (migration 084)', () => {
  it('true okunur ve onbellege alinir', async () => {
    const { appConfigService, okumalar } = await setup({ satirEk: { media_questions_enabled: true } });
    expect(await appConfigService.getMediaQuestionsEnabled()).toBe(true);
    expect(await appConfigService.getMediaQuestionsEnabled()).toBe(true);
    expect(okumalar()).toBe(1);
  });

  it('kolon yoksa KAPALI (fail-closed)', async () => {
    const { appConfigService } = await setup();
    expect(await appConfigService.getMediaQuestionsEnabled()).toBe(false);
  });

  it('42703 hatasi false doner', async () => {
    const { appConfigService } = await setup({
      failOn: [{ table: 'app_config', op: 'select', error: { message: 'column does not exist', code: '42703' } }],
    });
    expect(await appConfigService.getMediaQuestionsEnabled()).toBe(false);
  });

  it('updateConfig onbellegi temizler', async () => {
    const { appConfigService } = await setup({ satirEk: { media_questions_enabled: false } });
    expect(await appConfigService.getMediaQuestionsEnabled()).toBe(false);
    await appConfigService.updateConfig({ media_questions_enabled: true });
    expect(await appConfigService.getMediaQuestionsEnabled()).toBe(true);
  });
});

describe('appConfigService.getSeedDiscoverVisible (migration 092)', () => {
  it('false okunur ve önbelleğe alınır', async () => {
    const { appConfigService, okumalar } = await setup({ satirEk: { seed_discover_visible: false } });
    expect(await appConfigService.getSeedDiscoverVisible()).toBe(false);
    expect(await appConfigService.getSeedDiscoverVisible()).toBe(false);
    expect(okumalar()).toBe(1);
  });

  it('kolon yoksa (092 uygulanmamış) AÇIK sayılır — bugünkü davranış korunur', async () => {
    const { appConfigService } = await setup();
    expect(await appConfigService.getSeedDiscoverVisible()).toBe(true);
  });

  it('updateConfig önbelleği temizler: gizleme hemen görünür', async () => {
    const { appConfigService } = await setup({ satirEk: { seed_discover_visible: true } });
    expect(await appConfigService.getSeedDiscoverVisible()).toBe(true);
    await appConfigService.updateConfig({ seed_discover_visible: false });
    expect(await appConfigService.getSeedDiscoverVisible()).toBe(false);
  });
});
