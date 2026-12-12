import { describe, it, expect } from 'vitest';
import { chatMediaPublicPrefix, isMatchMediaUrl } from '../../src/utils/chat-media-url.js';

const M = '44444444-4444-4444-8444-444444444444';

describe('chat-media URL yardımcıları', () => {
  it('SUPABASE_URL sonundaki / öneki bozmaz (supabase-js normalize ediyor)', () => {
    expect(chatMediaPublicPrefix('https://x.supabase.co/')).toBe('https://x.supabase.co/storage/v1/object/public/chat-media/');
    expect(isMatchMediaUrl(`https://x.supabase.co/storage/v1/object/public/chat-media/${M}/1.jpg`, M, 'https://x.supabase.co//')).toBe(true);
  });

  it.each([
    ['ters bölü', `${M}\\..\\x.jpg`],
    ['parça', `${M}/1.jpg#x`],
    ['satır sonu', `${M}/1.jpg\n`],
    ['uzantısız', `${M}/1700000000000`],
  ])('%s reddedilir', (_ad, kuyruk) => {
    expect(isMatchMediaUrl(`https://x.supabase.co/storage/v1/object/public/chat-media/${kuyruk}`, M, 'https://x.supabase.co')).toBe(false);
  });
});
