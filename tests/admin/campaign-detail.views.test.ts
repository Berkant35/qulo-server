import { describe, it, expect } from 'vitest';
import ejs from 'ejs';
import { join } from 'node:path';

const VIEW = join(process.cwd(), 'src', 'admin', 'views', 'campaign-detail.ejs');

const render = (stats: Record<string, number>) => ejs.renderFile(VIEW, {
  campaign: {
    id: 'c1', title: 'Kampanya', status: 'sent', recurrence: 'none', segment: {}, push_title: 'T', push_body: 'B',
    created_at: '2026-12-01T00:00:00Z', campaign_stats: [stats],
  },
  breakdown: null, dailyStats: [], error: null, session: { adminEmail: 'a@x', adminRole: 'ADMIN' }, csrfToken: 'tok',
});

describe('campaign-detail — FCM teslimi ve push gitmeyenler ayrı görünür (2.2.1)', () => {
  it('Sent (inbox) ile Delivered (FCM) ayrı; fark "Push gitmedi" kartında', async () => {
    const html = await render({ total_targeted: 10, total_sent: 10, total_delivered: 7, total_opened: 0, total_clicked: 0 });
    expect(html).toMatch(/>7<\/div>\s*<div class="label">Delivered \(FCM\)/);
    expect(html).toMatch(/>3<\/div>\s*<div class="label">Push gitmedi/);
  });

  it('eski kayıtta total_delivered yoksa negatif değil, gönderilenin tamamı push gitmedi sayılır', async () => {
    const html = await render({ total_targeted: 2, total_sent: 2 });
    expect(html).toMatch(/>0<\/div>\s*<div class="label">Delivered \(FCM\)/);
    expect(html).toMatch(/>2<\/div>\s*<div class="label">Push gitmedi/);
  });
});
