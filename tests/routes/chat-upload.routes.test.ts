import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { createFakeSupabase } from '../helpers/fake-supabase.js';
import { activeConfigRow } from '../helpers/economy-config.fixture.js';

/**
 * Sohbet medya yükleme ucu ↔ `chat-media` bucket allowlist uyumu. Uç `audio/mp3` kabul ediyordu ama
 * bucket allowlist'inde yoktu: istek multer'dan geçip depoda reddediliyor, kullanıcı 500 görüyordu.
 * Kural: ucun kabul ettiği HER tür bucket tanımında (ensureStorageBuckets) olmalı; dışındakiler 400
 * INVALID_FILE_TYPE ile depoya hiç gitmeden döner. Fake storage MIME denetlemediği için bucket tanımı
 * ayrıca (gerçek `ensureStorageBuckets` çağrısıyla) okunur.
 */
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const MATCH = '33333333-3333-4333-8333-333333333333';
const ADAYLAR = [
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic',
  'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/ogg',
  'video/mp4', 'application/octet-stream',
];

let close: (() => Promise<void>) | null = null;

async function serve() {
  const fake = createFakeSupabase({
    economy_config_versions: [activeConfigRow()],
    users: [
      { id: USER, email: 'a@qulo.test', locale: 'tr', email_verified: true, is_deleted: false, is_banned: false },
      { id: OTHER, email: 'b@qulo.test', locale: 'tr', email_verified: true, is_deleted: false, is_banned: false },
    ],
    matches: [{ id: MATCH, user1_id: USER, user2_id: OTHER, is_active: true, media_enabled_by_user1: true, media_enabled_by_user2: true }],
  });
  vi.doMock('../../src/config/supabase.js', () => ({ supabase: fake.client }));
  vi.doMock('../../src/middleware/auth.js', () => ({
    authMiddleware: (req: { user?: unknown; headers: Record<string, unknown> }, _res: unknown, next: () => void) => {
      req.user = { userId: req.headers['x-test-user'], email: 'x@qulo.test' };
      next();
    },
  }));

  const express = (await import('express')).default;
  const routes = (await import('../../src/routes/chat.routes.js')).default;
  const { errorHandler } = await import('../../src/middleware/errorHandler.js');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/chat', routes);
  app.use(errorHandler);

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  const { port } = server.address() as AddressInfo;
  return { fake, base: `http://127.0.0.1:${port}/api/v1/chat/${MATCH}` };
}

function yukle(url: string, mime: string) {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(Buffer.alloc(64, 1))], { type: mime }), 'f.bin');
  return fetch(url, { method: 'POST', headers: { 'x-test-user': USER }, body: fd });
}

async function errorCode(res: Response): Promise<string | undefined> {
  const text = await res.text();
  try { return (JSON.parse(text) as { error?: { code?: string } }).error?.code; } catch { return undefined; }
}

/** Gerçek `ensureStorageBuckets` ile chat-media bucket'ının allowlist'i (createClient yakalanır). */
async function bucketAllowlist(): Promise<string[]> {
  vi.doUnmock('../../src/config/supabase.js');
  vi.resetModules();
  const createBucket = vi.fn().mockResolvedValue({ error: null });
  vi.doMock('@supabase/supabase-js', () => ({
    createClient: () => ({ storage: { getBucket: vi.fn().mockResolvedValue({ data: null }), createBucket } }),
  }));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const { ensureStorageBuckets } = await import('../../src/config/supabase.js');
  await ensureStorageBuckets();
  vi.doUnmock('@supabase/supabase-js');
  const cagri = createBucket.mock.calls.find((c) => c[0] === 'chat-media');
  return (cagri?.[1] as { allowedMimeTypes: string[] }).allowedMimeTypes;
}

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  await close?.();
  close = null;
  vi.doUnmock('../../src/middleware/auth.js');
  vi.doUnmock('../../src/config/supabase.js');
  vi.restoreAllMocks();
});

describe('POST /chat/:match_id/upload — tür allowlist\'i bucket ile uyumlu', () => {
  it('audio/mp3 (bucket\'ta yok) 400 INVALID_FILE_TYPE, depoya yazılmaz', async () => {
    const { base, fake } = await serve();
    const res = await yukle(`${base}/upload`, 'audio/mp3');
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('INVALID_FILE_TYPE');
    expect(fake.storageUploads).toHaveLength(0);
  });

  it('mobilin yolladığı audio/m4a (kontrol) yüklenir, yol bu eşleşmenin klasörü', async () => {
    const { base, fake } = await serve();
    const res = await yukle(`${base}/upload`, 'audio/m4a');
    expect(res.status).toBe(201);
    expect(fake.storageUploads).toEqual([expect.objectContaining({ bucket: 'chat-media', path: expect.stringMatching(new RegExp(`^${MATCH}/\\d+\\.m4a$`)) })]);
  });

  it.each(['upload', 'question-upload'])('%s ucunun kabul ettiği her tür bucket allowlist\'inde', async (uc) => {
    const { base } = await serve();
    const kabul: string[] = [];
    for (const mime of ADAYLAR) {
      const res = await yukle(`${base}/${uc}`, mime);
      if ((await errorCode(res)) !== 'INVALID_FILE_TYPE') kabul.push(mime);
    }
    await close?.();
    close = null;
    const izinli = await bucketAllowlist();
    expect(kabul.length).toBeGreaterThan(0);
    expect(kabul.filter((m) => !izinli.includes(m))).toEqual([]);
  });
});
