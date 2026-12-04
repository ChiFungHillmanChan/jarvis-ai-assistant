import { useUiLocale } from '../i18n';
import GoogleWarningScreens from '../components/GoogleWarningScreens';
import { howtoFile, howtoVideos, howtoVideoUrl, type HowtoVideo } from '../lib/howto';
import { SUPPORT_EMAIL } from '../lib/reportProblem';

function Video({ video, featured }: { video: HowtoVideo; featured?: boolean }) {
  const { locale, text } = useUiLocale();
  const file = howtoFile(video.slug, locale);
  const title = text(video.title[0], video.title[1]);
  // Nothing is fetched from the media CDN until the user presses play (the release notes say so).
  return <figure className={`howto-video${featured ? ' is-featured' : ''}`}>
    <video controls playsInline preload="none" poster={`/howto/posters/${file}.jpg`} aria-label={title}>
      <source src={howtoVideoUrl(video.slug, locale)} type="video/mp4" />
      <track kind="subtitles" src={`/howto/captions/${file}.zh-Hant.vtt`} srcLang="zh-HK" label="中文（繁體）" default={locale === 'zh-HK'} />
      <track kind="subtitles" src={`/howto/captions/${file}.en.vtt`} srcLang="en" label="English" default={locale !== 'zh-HK'} />
    </video>
    <figcaption>{title}</figcaption>
  </figure>;
}

export default function HowToPage() {
  const { text } = useUiLocale();
  const [featured, ...clips] = howtoVideos;
  return <div className="howto-page">
    <header>
      <h1>{text('How to use JARVIS', 'JARVIS 使用教學')}</h1>
      <p>{text('Short videos for each part of JARVIS, and what to press on Google\'s screens when you connect your account. The videos need an internet connection.', '每項功能均附簡短教學短片，並說明連接帳戶時在 Google 畫面應按的位置。觀看短片須連接互聯網。')}</p>
    </header>
    <Video video={featured} featured />
    <section aria-labelledby="howto-google">
      <h2 id="howto-google">{text('The "Google hasn\'t verified this app" screen', '「Google 尚未驗證這個應用程式」畫面')}</h2>
      <p>{text('We are still completing Google\'s verification review for JARVIS, so Google shows a warning before you connect your account. This is expected for now, and we are working to remove it. To continue:', 'JARVIS 仍在進行 Google 的驗證審核，因此連接帳戶前，Google 會先顯示警告。這是現階段的正常情況，我們正努力完成驗證。如要繼續：')}</p>
      <GoogleWarningScreens />
      <p className="howto-note">{text('You can remove JARVIS\'s access at any time at myaccount.google.com/connections: choose JARVIS, then Delete all.', '你可隨時在 myaccount.google.com/connections 移除 JARVIS 的存取權：選擇 JARVIS，再按「Delete all」。')}</p>
    </section>
    <section aria-labelledby="howto-videos">
      <h2 id="howto-videos">{text('Video guides', '教學短片')}</h2>
      <div className="howto-grid">{clips.map(video => <Video key={video.slug} video={video} />)}</div>
    </section>
    <p className="howto-note">{text(`Questions? Choose Report a problem at the bottom of the window, or email ${SUPPORT_EMAIL}.`, `如有問題，請按視窗底部的「回報問題」，或電郵至 ${SUPPORT_EMAIL}。`)}</p>
  </div>;
}
