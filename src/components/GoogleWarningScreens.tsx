import { useUiLocale } from '../i18n';
import { googleWarningScreens } from '../lib/howto';

/** Google's own screens, in the order the user meets them, with what to press highlighted. */
export default function GoogleWarningScreens() {
  const { text } = useUiLocale();
  return <ol className="howto-google-steps">
    {googleWarningScreens.map((step, i) => <li key={step.image}>
      <p>{`${i + 1}. ${text(step.caption[0], step.caption[1])}`}</p>
      <img src={step.image} alt={text(step.caption[0], step.caption[1])} width={step.width} height={step.height} loading="lazy" decoding="async" />
    </li>)}
  </ol>;
}
