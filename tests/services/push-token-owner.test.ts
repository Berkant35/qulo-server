import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createFakeSupabase, type Tables, type FakeSupabaseOptions } from '../helpers/fake-supabase.js';

/**
 * Tek cihaz, tek sahip (2026-12-01, veri sızıntısı): canlıda 4 FCM token'ı 9 hesapta ortaktı;
 * aynı telefonda A çıkıp B girince A'nın bildirimleri B'nin cihazına gidiyordu.
 */
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const TOK = 'cihaz-token-ortak-aaaaaaaaaaaaaaaaaaaa';
const OTHER = 'baska-cihaz-token-bbbbbbbbbbbbbbbbbbbb';

async function setup(seed: Tables, options?: FakeSupabaseOptions) {
  const fake = createFakeSupabase({ refresh_tokens: [], user_identity: [], ...seed }, options);
  vi.doMock('../../src/config/supabase.js', () => ({ supabase: fake.client }));
  const { userService } = await import('../../src/services/user.service.js');
  return { fake, userService };
}

const row = (id: string, push_token: string | null, over: Record<string, unknown> = {}) =>
  ({ id, push_token, is_deleted: false, is_online: true, ...over });
const tokenOf = (fake: { table: (t: string) => Array<Record<string, unknown>> }, id: string) =>
  fake.table('users').find((u) => u.id === id)!.push_token;

beforeEach(() => {
  vi.resetModules();
});

describe('userService.updatePushToken — tek cihaz tek sahip', () => {
  it('aynı token başka hesaptaysa oradan düşer, yeni sahibe yazılır', async () => {
    const { fake, userService } = await setup({ users: [row(A, TOK), row(B, null)] });
    await userService.updatePushToken(B, TOK);
    expect(tokenOf(fake, A)).toBeNull();
    expect(tokenOf(fake, B)).toBe(TOK);
  });

  it('birden çok eski sahip varsa hepsinden düşer (canlıda token başına 3 hesaba kadar)', async () => {
    const { fake, userService } = await setup({ users: [row(A, TOK), row(B, TOK), row(C, TOK)] });
    await userService.updatePushToken(C, TOK);
    expect(fake.table('users').filter((u) => u.push_token === TOK).map((u) => u.id)).toEqual([C]);
  });

  it('kullanıcı izolasyonu: farklı token taşıyan hesaba dokunulmaz', async () => {
    const { fake, userService } = await setup({ users: [row(A, OTHER), row(B, null)] });
    await userService.updatePushToken(B, TOK);
    expect(tokenOf(fake, A)).toBe(OTHER);
    expect(tokenOf(fake, B)).toBe(TOK);
  });

  it('aynı token aynı hesaba tekrar yazılınca (her açılış) kendi satırı silinmez', async () => {
    const { fake, userService } = await setup({ users: [row(A, TOK)] });
    await userService.updatePushToken(A, TOK);
    expect(tokenOf(fake, A)).toBe(TOK);
  });

  it('eski sahipten temizleme düşerse SERVER_ERROR ve yeni sahibe YAZILMAZ (ortaklık büyümesin)', async () => {
    const { fake, userService } = await setup(
      { users: [row(A, TOK), row(B, null)] },
      { failOn: [{ table: 'users', op: 'update', failAfter: 0, times: 1 }] },
    );
    await expect(userService.updatePushToken(B, TOK)).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(tokenOf(fake, A)).toBe(TOK);
    expect(tokenOf(fake, B)).toBeNull();
  });

  it('temizlik tamam, kendi yazımı düşerse SERVER_ERROR (mobil tekrar dener); eski sahip yine temiz', async () => {
    const { fake, userService } = await setup(
      { users: [row(A, TOK), row(B, null)] },
      { failOn: [{ table: 'users', op: 'update', failAfter: 1 }] },
    );
    await expect(userService.updatePushToken(B, TOK)).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(tokenOf(fake, A)).toBeNull();
    expect(tokenOf(fake, B)).toBeNull();
  });
});

describe('userService.deleteAccount — silinen hesap cihaz token\'ını bırakır', () => {
  it('soft-delete push_token\'ı NULL yapar; başka hesabın token\'ı kalır', async () => {
    const { fake, userService } = await setup({ users: [row(A, TOK), row(B, OTHER)] });
    await userService.deleteAccount(A);
    expect(fake.table('users').find((u) => u.id === A)).toMatchObject({ is_deleted: true, push_token: null });
    expect(tokenOf(fake, B)).toBe(OTHER);
  });
});
