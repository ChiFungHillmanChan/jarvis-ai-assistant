JARVIS v1.0.0

This update adds a How to use guide inside the app, and shows Google's warning screens with screenshots before you connect Google. If you are updating from v0.5.16 or earlier, you also get JARVIS accounts and JARVIS AI from v0.5.17: an AI service that needs no API key of your own.

New
- How to use: choose How to use in the sidebar, at the bottom of the window or in ⌘K search to watch 11 short videos: a 2-minute Get started, Mail sorting, Draft a reply, Follow-ups, Calendar, Voice, Daily briefing, Automations, Connections, and Usage and top-ups. The English app plays English narration and the Chinese app plays Cantonese narration, both with English and Chinese subtitles.
- Google warning screenshots: while Google is still reviewing JARVIS, it shows "Google hasn't verified this app" before you connect your account. The Google steps in first-run setup and in Settings > Connections now have "Show me the Google screens": five screenshots that mark exactly what to press. The How to use page has the same screenshots.
- The hint under "Connect Gmail account" in Mail now has "See the screens", which opens the screenshots.

Fixes
- Mail sorting: if an email still cannot be sorted after 3 charged tries, JARVIS stops retrying it, so you are not charged for it again. Mail shows how many emails could not be sorted, with a "Try again" button.

Changes
- Mail sorting now uses only the AI you chose or JARVIS AI. The TypeSafe API key setting in Settings > Advanced > Cloud providers has been removed.

Privacy
- Mail is no longer sent to TypeSafe. If you added a TypeSafe key before, JARVIS no longer reads it.
- A how-to video streams from our content delivery server (Amazon CloudFront) only when you play it; no account, email or other data is sent. The screenshots, video posters and subtitles are built into the app.
- What you send through JARVIS AI passes through our server in Singapore to Amazon Bedrock in Tokyo. We do not store, log or read it. See section 7 of the privacy policy.
