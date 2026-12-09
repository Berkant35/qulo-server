import { describe, it, expect, beforeEach, vi } from 'vitest';

/** Version regex'inden gecen zorunlu alanlar — testin konusu bunlar degil. */
const GECERLI = {
  min_version_ios: '1.0.0', min_version_android: '1.0.0',
  latest_version_ios: '1.2.0', latest_version_android: '1.2.0',
  store_url_ios: 'https://apps.apple.com/x', store_url_android: 'https://play.google.com/x',
};

function fakeRes() {
  const res: any = {
    redirectedTo: null as string | null,
    redirect(url: string) { res.redirectedTo = url; return res; },
  };
  return res;
}

async function setup(body: Record<string, unknown>) {
  const updateConfig = vi.fn(async (_updates: Record<string, unknown>) => ({}));
  vi.doMock('../../src/services/app-config.service.js', () => ({ appConfigService: { updateConfig } }));

  const { adminController } = await import('../../src/admin/admin.controller.js');
  const res = fakeRes();
  await adminController.updateAppConfig({ body: { ...GECERLI, ...body }, session: {} } as any, res);
  return { updateConfig, res, patch: () => updateConfig.mock.calls[0]![0] };
}

beforeEach(() => vi.resetModules());

describe('updateAppConfig — seed AI kill-switch alanlari', () => {
  it('seed_reply_enabled="on" ise true yazar', async () => {
    const { patch } = await setup({ seed_reply_enabled: 'on' });
    expect(patch()).toMatchObject({ seed_reply_enabled: true });
  });

  it('seed_reply_fast_mode="on" ise true yazar', async () => {
    const { patch } = await setup({ seed_reply_fast_mode: 'on' });
    expect(patch()).toMatchObject({ seed_reply_fast_mode: true });
  });

  it('alan gonderilmis ama isaretsizse false yazar', async () => {
    const { patch } = await setup({ seed_reply_enabled: '', seed_reply_fast_mode: '' });
    expect(patch()).toMatchObject({ seed_reply_enabled: false, seed_reply_fast_mode: false });
  });

  it('checkbox isaretsizken (alan gelmez) false yazar — panelden KAPATILABILIR', async () => {
    // app-config.ejs iki checkbox'i da render eder; isaretsiz checkbox govdeye hic
    // girmez. Bu durumda "dokunma" davranisi paneli tek yonlu yapardi: acilir, kapanmaz.
    const { patch } = await setup({});
    expect(patch()).toMatchObject({ seed_reply_enabled: false, seed_reply_fast_mode: false });
  });
});

describe('updateAppConfig — discover_dormant_days (migration 074)', () => {
  it('gecerli deger sayi olarak yazilir', async () => {
    const { patch } = await setup({ discover_dormant_days: '21' });
    expect(patch()).toMatchObject({ discover_dormant_days: 21 });
  });

  it('0 (kapali) kabul edilir', async () => {
    const { patch } = await setup({ discover_dormant_days: '0' });
    expect(patch()).toMatchObject({ discover_dormant_days: 0 });
  });

  it('alan gelmezse (074 oncesi form) patch\'e hic girmez', async () => {
    const { patch } = await setup({});
    expect(patch()).not.toHaveProperty('discover_dormant_days');
  });

  it.each(['-1', '366', '1.5', 'abc', ''])('gecersiz deger (%s) reddedilir, config yazilmaz', async (deger) => {
    const { updateConfig, res } = await setup({ discover_dormant_days: deger });
    expect(updateConfig).not.toHaveBeenCalled();
    expect(res.redirectedTo).toContain('error=');
  });
});

describe('updateAppConfig — canli hedef ayarlari + recall e-postasi (migration 080)', () => {
  it('dislama esigi ve cevapsiz tavan sayi olarak yazilir', async () => {
    const { patch } = await setup({ discover_inactive_exclude_days: '45', discover_unanswered_match_cap: '0' });
    expect(patch()).toMatchObject({ discover_inactive_exclude_days: 45, discover_unanswered_match_cap: 0 });
  });

  it.each([
    ['discover_inactive_exclude_days', '366'],
    ['discover_unanswered_match_cap', '101'],
    ['discover_unanswered_match_cap', '-1'],
  ])('%s gecersiz (%s) reddedilir, config yazilmaz', async (alan, deger) => {
    const { updateConfig, res } = await setup({ [alan]: deger });
    expect(updateConfig).not.toHaveBeenCalled();
    expect(res.redirectedTo).toContain(encodeURIComponent(alan));
  });

  it('alanlar gelmezse (080 oncesi form) patch\'e girmez; recall e-postasi dokunulmaz', async () => {
    const { patch } = await setup({});
    expect(patch()).not.toHaveProperty('discover_inactive_exclude_days');
    expect(patch()).not.toHaveProperty('discover_unanswered_match_cap');
    expect(patch()).not.toHaveProperty('recall_email_enabled');
  });

  it('recall e-postasi: isaret + checkbox isaretliyse true yazar', async () => {
    const { patch } = await setup({ recall_email_enabled_field: '1', recall_email_enabled: 'on' });
    expect(patch()).toMatchObject({ recall_email_enabled: true });
  });

  it('recall e-postasi: isaret var checkbox yoksa false — panelden KAPATILABILIR', async () => {
    const { patch } = await setup({ recall_email_enabled_field: '1' });
    expect(patch()).toMatchObject({ recall_email_enabled: false });
  });
});

describe('updateAppConfig — mutual_match_enabled (migration 075)', () => {
  it('form alanı varken işaretliyse true yazar', async () => {
    const { patch } = await setup({ mutual_match_field: '1', mutual_match_enabled: 'on' });
    expect(patch()).toMatchObject({ mutual_match_enabled: true });
  });

  it('form alanı varken işaretsizse false yazar — panelden KAPATILABİLİR', async () => {
    const { patch } = await setup({ mutual_match_field: '1' });
    expect(patch()).toMatchObject({ mutual_match_enabled: false });
  });

  it('form alanı yoksa (075 öncesi panel) dokunulmaz', async () => {
    const { patch } = await setup({});
    expect(patch()).not.toHaveProperty('mutual_match_enabled');
  });
});

describe('updateAppConfig — served_gate_enabled (migration 077)', () => {
  it('form alanı varken işaretliyse true yazar', async () => {
    const { patch } = await setup({ served_gate_field: '1', served_gate_enabled: 'on' });
    expect(patch()).toMatchObject({ served_gate_enabled: true });
  });

  it('form alanı varken işaretsizse false yazar — panelden KAPATILABİLİR', async () => {
    const { patch } = await setup({ served_gate_field: '1' });
    expect(patch()).toMatchObject({ served_gate_enabled: false });
  });

  it('form alanı yoksa (077 öncesi panel) dokunulmaz', async () => {
    const { patch } = await setup({});
    expect(patch()).not.toHaveProperty('served_gate_enabled');
  });
});

describe('updateAppConfig — power_demo_enabled (migration 078)', () => {
  it('form alanı varken işaretliyse true yazar', async () => {
    const { patch } = await setup({ power_demo_enabled_field: '1', power_demo_enabled: 'on' });
    expect(patch()).toMatchObject({ power_demo_enabled: true });
  });

  it('form işaretsiz + power_demo_enabled_field gönderilirse false yazılır — panelden KAPATILABİLİR', async () => {
    const { patch } = await setup({ power_demo_enabled_field: '1' });
    expect(patch()).toMatchObject({ power_demo_enabled: false });
  });

  it('form alanı yoksa (078 öncesi panel) dokunulmaz', async () => {
    const { patch } = await setup({});
    expect(patch()).not.toHaveProperty('power_demo_enabled');
  });
});

describe('updateAppConfig — ads_enabled (migration 079)', () => {
  it('form alanı varken işaretliyse true yazar', async () => {
    const { patch } = await setup({ ads_enabled_field: '1', ads_enabled: 'on' });
    expect(patch()).toMatchObject({ ads_enabled: true });
  });

  it('form işaretsiz + ads_enabled_field gönderilirse false yazılır — panelden KAPATILABİLİR', async () => {
    const { patch } = await setup({ ads_enabled_field: '1' });
    expect(patch()).toMatchObject({ ads_enabled: false });
  });

  it('form alanı yoksa (079 öncesi panel) dokunulmaz', async () => {
    const { patch } = await setup({});
    expect(patch()).not.toHaveProperty('ads_enabled');
  });
});

describe('updateAppConfig — local_schedule_enabled (migration 090)', () => {
  it('form işaretliyse true yazılır', async () => {
    const { patch } = await setup({ local_schedule_field: '1', local_schedule_enabled: 'on' });
    expect(patch()).toMatchObject({ local_schedule_enabled: true });
  });

  it('form işaretsiz + local_schedule_field gönderilirse false yazılır — panelden KAPATILABİLİR', async () => {
    const { patch } = await setup({ local_schedule_field: '1' });
    expect(patch()).toMatchObject({ local_schedule_enabled: false });
  });

  it('alan gönderilmezse (090 öncesi form) dokunulmaz', async () => {
    const { patch } = await setup({});
    expect(patch()).not.toHaveProperty('local_schedule_enabled');
  });
});

describe('updateAppConfig — media_questions_enabled (migration 084)', () => {
  it('form alani varken isaretliyse true yazar', async () => {
    const { patch } = await setup({ media_questions_enabled_field: '1', media_questions_enabled: 'on' });
    expect(patch()).toMatchObject({ media_questions_enabled: true });
  });

  it('isaretsiz + alan gonderilirse false yazilir', async () => {
    const { patch } = await setup({ media_questions_enabled_field: '1' });
    expect(patch()).toMatchObject({ media_questions_enabled: false });
  });

  it('form alani yoksa dokunulmaz', async () => {
    const { patch } = await setup({});
    expect(patch()).not.toHaveProperty('media_questions_enabled');
  });
});

describe('updateAppConfig — seed_discover_visible (migration 092)', () => {
  it('form işaretsiz + seed_discover_visible_field gönderilirse false yazılır — seed gizlenebilir', async () => {
    const { patch } = await setup({ seed_discover_visible_field: '1' });
    expect(patch()).toMatchObject({ seed_discover_visible: false });
  });

  it('işaretliyse true yazar — seed geri açılabilir', async () => {
    const { patch } = await setup({ seed_discover_visible_field: '1', seed_discover_visible: 'on' });
    expect(patch()).toMatchObject({ seed_discover_visible: true });
  });

  it('form alanı yoksa (092 öncesi panel) dokunulmaz', async () => {
    const { patch } = await setup({});
    expect(patch()).not.toHaveProperty('seed_discover_visible');
  });
});
