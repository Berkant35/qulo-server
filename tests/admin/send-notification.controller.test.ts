import { describe, it, expect, beforeEach, vi } from 'vitest';
import ejs from 'ejs';
import { join } from 'node:path';
import { createFakeSupabase, type Row } from '../helpers/fake-supabase.js';

/**
 * Backoffice kullanici detayindan tekil bildirim (2026-12-01 olayi):
 * - token'siz kullaniciya gonderim "basarili" gorunuyordu → sonuc sebebiyle gosterilir
 * - cift gonderim ayni kullaniciya iki inbox satiri yazdi → submit_nonce ile tek sefer
 */

const U1 = '11111111-1111-4111-8111-111111111111';
const NONCE = '22222222-2222-4222-8222-222222222222';
const NONCE2 = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'fcm-token-gizli-deger-abcdefghijklmnop';

function fakeRes() {
  const res: any = {
    redirectedTo: null as string | null,
    rendered: null as null | { view: string; locals: any },
    statusCode: 200,
    redirect(u: string) { res.redirectedTo = u; return res; },
    status(c: number) { res.statusCode = c; return res; },
    render(view: string, locals: any) { res.rendered = { view, locals }; return res; },
  };
  return res;
}

async function boot(users: Row[], opts: { fcmNull?: boolean } = {}) {
  const fake = createFakeSupabase({ users, notifications: [], push_messages: [], user_details: [], questions: [], swipes: [] });
  const send = vi.fn().mockResolvedValue('msg-1');
  vi.doMock('../../src/config/supabase.js', () => ({ supabase: fake.client, ensureStorageBuckets: async () => {} }));
  vi.doMock('../../src/config/firebase.js', () => ({ getFcm: () => (opts.fcmNull ? null : { send }), isFcmAvailable: () => !opts.fcmNull, firebaseAdmin: {} }));
  const { adminController } = await import('../../src/admin/admin.controller.js');
  return { fake, send, adminController };
}

const user = (over: Row = {}): Row => ({
  id: U1, push_token: TOKEN, locale: 'tr', notification_preferences: null, is_seed_profile: false,
  created_at: '2026-11-01T00:00:00Z', ...over,
});

const sendReq = (body: Record<string, unknown>, id = U1) =>
  ({ params: { id }, body: { push_title: 'Deneme', push_body: 'Merhaba', action_url: '/profile', ...body }, session: { adminId: 'adm1' }, query: {} }) as never;

beforeEach(() => {
  vi.resetModules();
});

describe('sendNotification — sonuc sebebiyle panele doner', () => {
  it('token yok → notif_result=no_token (basari degil), inbox satiri yazilir, FCM cagrilmaz', async () => {
    const { fake, send, adminController } = await boot([user({ push_token: null })]);
    const res = fakeRes();
    await adminController.sendNotification(sendReq({ submit_nonce: NONCE }), res);
    expect(res.redirectedTo).toBe(`/admin/users/${U1}?notif_result=no_token`);
    expect(fake.table('notifications')).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('token var + FCM tamam → notif_result=sent', async () => {
    const { send, adminController } = await boot([user()]);
    const res = fakeRes();
    await adminController.sendNotification(sendReq({ submit_nonce: NONCE }), res);
    expect(res.redirectedTo).toBe(`/admin/users/${U1}?notif_result=sent`);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('kategori kapali → pref_disabled; FCM yapilandirilmamis → fcm_unavailable', async () => {
    const a = await boot([user({ notification_preferences: { campaigns: false } })]);
    const ra = fakeRes();
    await a.adminController.sendNotification(sendReq({ submit_nonce: NONCE }), ra);
    expect(ra.redirectedTo).toBe(`/admin/users/${U1}?notif_result=pref_disabled`);

    vi.resetModules();
    const b = await boot([user()], { fcmNull: true });
    const rb = fakeRes();
    await b.adminController.sendNotification(sendReq({ submit_nonce: NONCE }), rb);
    expect(rb.redirectedTo).toBe(`/admin/users/${U1}?notif_result=fcm_unavailable`);
  });

  it('baslik/metin eksik ya da dizi → missing_fields; nonce yok/bozuk → stale_form; hicbiri satir yazmaz', async () => {
    const { fake, adminController } = await boot([user()]);
    const r1 = fakeRes();
    await adminController.sendNotification(sendReq({ push_body: '', submit_nonce: NONCE }), r1);
    expect(r1.redirectedTo).toBe(`/admin/users/${U1}?notif_result=missing_fields`);
    const r1b = fakeRes();
    await adminController.sendNotification(sendReq({ push_title: ['a', 'b'], submit_nonce: NONCE }), r1b);
    expect(r1b.redirectedTo).toBe(`/admin/users/${U1}?notif_result=missing_fields`);
    const r2 = fakeRes();
    await adminController.sendNotification(sendReq({}), r2);
    expect(r2.redirectedTo).toBe(`/admin/users/${U1}?notif_result=stale_form`);
    const r3 = fakeRes();
    await adminController.sendNotification(sendReq({ submit_nonce: 'x' }), r3);
    expect(r3.redirectedTo).toBe(`/admin/users/${U1}?notif_result=stale_form`);
    expect(fake.table('notifications')).toHaveLength(0);
  });

  it('uuid olmayan :id → servis cagrilmaz, kullanici listesine doner', async () => {
    const { fake, adminController } = await boot([user()]);
    const res = fakeRes();
    await adminController.sendNotification(sendReq({ submit_nonce: NONCE }, 'u1?x=1'), res);
    expect(res.redirectedTo).toBe('/admin/users');
    expect(fake.table('notifications')).toHaveLength(0);
  });
});

describe('sendNotification — cift gonderim kilidi (2026-12-01: ayni kullaniciya 2 satir)', () => {
  it('ayni nonce ile eszamanli iki POST → tek inbox satiri, tek FCM, iki yanit da ayni sonuc', async () => {
    const { fake, send, adminController } = await boot([user()]);
    const a = fakeRes();
    const b = fakeRes();
    await Promise.all([
      adminController.sendNotification(sendReq({ submit_nonce: NONCE }), a),
      adminController.sendNotification(sendReq({ submit_nonce: NONCE }), b),
    ]);
    expect(fake.table('notifications')).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(a.redirectedTo).toBe(`/admin/users/${U1}?notif_result=sent`);
    expect(b.redirectedTo).toBe(a.redirectedTo);
  });

  it('ilk gonderim bittikten sonra ayni nonce tekrar gelirse (yeniden gonder/geri tusu) yine satir yazilmaz', async () => {
    const { fake, adminController } = await boot([user()]);
    await adminController.sendNotification(sendReq({ submit_nonce: NONCE }), fakeRes());
    await adminController.sendNotification(sendReq({ submit_nonce: NONCE }), fakeRes());
    expect(fake.table('notifications')).toHaveLength(1);
  });

  it('yeni form (farkli nonce) → bilincli ikinci gonderim yapilir', async () => {
    const { fake, adminController } = await boot([user()]);
    await adminController.sendNotification(sendReq({ submit_nonce: NONCE }), fakeRes());
    await adminController.sendNotification(sendReq({ submit_nonce: NONCE2 }), fakeRes());
    expect(fake.table('notifications')).toHaveLength(2);
  });
});

describe('userDetail — push token gostergesi ve sonuc mesaji', () => {
  const detailReq = (query: Record<string, string> = {}) =>
    ({ params: { id: U1 }, query, session: { adminId: 'adm1', csrfToken: 'tok' } }) as never;

  it('token degeri gorunume gitmez; yalniz var/yok + uzunluk; her render yeni nonce', async () => {
    const { adminController } = await boot([user()]);
    const r1 = fakeRes();
    await adminController.userDetail(detailReq(), r1);
    expect(r1.rendered.locals.user).not.toHaveProperty('push_token');
    expect(JSON.stringify(r1.rendered.locals)).not.toContain(TOKEN);
    expect(r1.rendered.locals.pushTokenInfo).toEqual({ present: true, length: TOKEN.length });
    const r2 = fakeRes();
    await adminController.userDetail(detailReq(), r2);
    expect(r2.rendered.locals.notifNonce).not.toBe(r1.rendered.locals.notifNonce);
  });

  it('?notif_result=no_token → sebep mesaji (ok=false); bilinmeyen/prototip anahtari → null', async () => {
    const { adminController } = await boot([user({ push_token: null })]);
    const r = fakeRes();
    await adminController.userDetail(detailReq({ notif_result: 'no_token' }), r);
    expect(r.rendered.locals.pushTokenInfo).toEqual({ present: false, length: 0 });
    expect(r.rendered.locals.notifFlash.ok).toBe(false);
    expect(r.rendered.locals.notifFlash.text).toContain("cihaz token'ı yok");

    const r2 = fakeRes();
    await adminController.userDetail(detailReq({ notif_result: 'constructor' }), r2);
    expect(r2.rendered.locals.notifFlash).toBeNull();
  });

  it('gorunum: token degeri HTML\'de yok, nonce gizli alanda, sebep metni ve token yok uyarisi basilir', async () => {
    const { adminController } = await boot([user({ push_token: null })]);
    const r = fakeRes();
    await adminController.userDetail(detailReq({ notif_result: 'no_token' }), r);
    const html = await ejs.renderFile(join(process.cwd(), 'src', 'admin', 'views', 'user-detail.ejs'), r.rendered.locals);
    expect(html).toContain(`name="submit_nonce" value="${r.rendered.locals.notifNonce}"`);
    expect(html).toContain('Gönderilmedi: kullanıcının cihaz token&#39;ı yok'); // EJS kaçışı
    expect(html).toContain('Bu kullanıcının cihaz token\'ı yok');

    vi.resetModules();
    const withToken = await boot([user()]);
    const r2 = fakeRes();
    await withToken.adminController.userDetail(detailReq(), r2);
    const html2 = await ejs.renderFile(join(process.cwd(), 'src', 'admin', 'views', 'user-detail.ejs'), r2.rendered.locals);
    expect(html2).not.toContain(TOKEN);
    expect(html2).toContain(`(${TOKEN.length} karakter)`);
  });
});
