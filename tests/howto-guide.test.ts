import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { googleWarningScreens, howtoFile, howtoVideos, howtoVideoUrl, HOWTO_VIDEO_BASE } from '../src/lib/howto.ts';
import { restoreWorkspace, viewName, views } from '../src/workspace/model.ts';

const publicFile = (path: string) => new URL(`../public${path}`, import.meta.url);

test('the guide plays the English narration in English and the Cantonese one in Chinese', () => {
  assert.equal(howtoVideoUrl('01-get-started', 'en'), `${HOWTO_VIDEO_BASE}/01-get-started-en.mp4`);
  assert.equal(howtoVideoUrl('01-get-started', 'zh-HK'), `${HOWTO_VIDEO_BASE}/01-get-started-yue.mp4`);
});

test('every screenshot, poster and subtitle file the guide points at ships with the app', () => {
  for (const step of googleWarningScreens) assert.ok(existsSync(publicFile(step.image)), step.image);
  for (const video of howtoVideos) for (const locale of ['en', 'zh-HK'] as const) {
    const file = howtoFile(video.slug, locale);
    assert.ok(existsSync(publicFile(`/howto/posters/${file}.jpg`)), file);
    assert.ok(existsSync(publicFile(`/howto/captions/${file}.en.vtt`)), file);
    assert.ok(existsSync(publicFile(`/howto/captions/${file}.zh-Hant.vtt`)), file);
  }
});

test('the media CDN is allowed for video only', () => {
  const csp = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8')).app.security.csp as Record<string, string>;
  const host = new URL(HOWTO_VIDEO_BASE).origin;
  assert.equal(csp['media-src'], `'self' ${host}`);
  for (const [directive, value] of Object.entries(csp)) if (directive !== 'media-src') assert.ok(!value.includes(host), directive);
});

test('How to use is a workspace view with a name in both languages and survives a restart', () => {
  assert.ok(views.includes('howto'));
  assert.equal(viewName('howto', 'en'), 'How to use');
  assert.equal(viewName('howto', 'zh-HK'), '使用教學');
  const saved = JSON.stringify({ tabs: [{ id: 'tool:howto', view: 'howto', title: 'How to use' }], activeId: 'tool:howto' });
  assert.equal(restoreWorkspace(saved).activeId, 'tool:howto');
});
