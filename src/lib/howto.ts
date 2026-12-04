import type { UiLocale } from '../i18n/catalog.ts';

/**
 * How-to videos stream from the JARVIS media CDN (CloudFront in front of a
 * private S3 bucket; files under /howto/v1/ never change). The CSP allows this
 * host for media only. Posters, subtitles and the Google screenshots ship in
 * the app under public/howto/.
 */
export const HOWTO_VIDEO_BASE = 'https://d30idga8zqltsa.cloudfront.net/howto/v1';

export const howtoVideos = [
  { slug: '01-get-started', title: ['Get started', '快速入門'] },
  { slug: '02-mail-sorting', title: ['Mail sorting', '電郵分類'] },
  { slug: '03-draft-reply', title: ['Draft a reply', '起草回覆'] },
  { slug: '04-follow-ups', title: ['Follow-ups and dates', '跟進事項及日期'] },
  { slug: '05-calendar', title: ['Calendar', '日曆'] },
  { slug: '06-assistant', title: ['Ask the assistant', '向 AI 助理提問'] },
  { slug: '07-voice', title: ['Voice', '語音'] },
  { slug: '08-daily-briefing', title: ['Daily briefing', '每日簡報'] },
  { slug: '09-automations', title: ['Automations', '自動排程'] },
  { slug: '10-connections', title: ['Connections', '連接服務'] },
  { slug: '11-usage-top-ups', title: ['Usage and top-ups', '用量及增值'] },
] as const;

export type HowtoVideo = typeof howtoVideos[number];

/** English UI plays the English narration; Chinese UI plays the Cantonese one. */
export function howtoFile(slug: string, locale: UiLocale): string {
  return `${slug}-${locale === 'zh-HK' ? 'yue' : 'en'}`;
}

export function howtoVideoUrl(slug: string, locale: UiLocale): string {
  return `${HOWTO_VIDEO_BASE}/${howtoFile(slug, locale)}.mp4`;
}

export const googleWarningScreens = [
  { image: '/howto/google/1-unverified-advanced.webp', width: 1200, height: 600, caption: ['Choose Advanced.', '按「Advanced」（進階）。'] },
  { image: '/howto/google/2-go-to-jarvis.webp', width: 1200, height: 792, caption: ['Choose Go to JARVIS (unsafe).', '按「Go to JARVIS (unsafe)」（前往 JARVIS）。'] },
  { image: '/howto/google/3-select-all.webp', width: 1200, height: 906, caption: ['Tick Select all, or tick each box.', '勾選「Select all」（全選），或逐一勾選。'] },
  { image: '/howto/google/4-continue.webp', width: 1200, height: 973, caption: ['Choose Continue.', '按「Continue」（繼續）。'] },
  { image: '/howto/google/5-connected.webp', width: 1105, height: 684, caption: ['When you see Connected to JARVIS, close the tab. JARVIS comes back to the front.', '看到「已連接 JARVIS」後，即可關閉分頁，JARVIS 會回到前景。'] },
] as const;
