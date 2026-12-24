# Pre-Release Checklist

For a v1.0.x release. That is the accounts build (`JARVIS_RELEASE_ACCOUNTS=1`): account
sign-in, JARVIS AI and the Pro upgrade. Every release goes to the one update channel, so
this build reaches every installed copy through auto-update, not only new downloads. A
release build ignores account settings given at launch, so a build made against the wrong
backend cannot be put right on a user's Mac: it takes another release, and every user
has to restart again.

`scripts/release.sh` checks the items marked **(script)** itself and stops before it
builds anything when one fails. They are listed so that you can put them right before a
run instead of during one. The rest are yours.

If an item fails, stop, fix it, and start again from section 1.

## 1. Before the run

- [ ] 1.1 **main is what you mean to ship.** Everything for this release is merged, CI is
      green on that commit of `origin/main`, and this checkout is on `main`, clean, and
      exactly at `origin/main`. **(script)** It refuses a dirty tree, another branch, and
      a `HEAD` that is not the tip of `origin/main` after a fetch.
- [ ] 1.2 **The version is new.** There is no tag `v<version>` yet. **(script)**
- [ ] 1.3 **Release notes for this version, in both languages, merged.**
      `RELEASE_NOTES.md` (繁體中文) and `RELEASE_NOTES.en.md`, each with the version on
      its first line, for example `JARVIS v1.0.3`. The Chinese notes are what the update
      notice and the Chinese download page show. **(script)** It refuses when the first
      line of the Chinese notes does not name the version. When the English one does not,
      it prints a NOTE and goes on, and the English download page shows the Chinese notes.
- [ ] 1.4 **Credentials on this Mac.** `TAURI_SIGNING_PRIVATE_KEY` is set in the shell
      (the key that signs updates), with `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` when the
      key has a password; neither is read from `.env`. The notarytool keychain profile
      exists (`NOTARYTOOL_PROFILE`, default `jarvis-notarytool`). The Developer ID
      certificate named in `src-tauri/tauri.conf.json` is in the keychain. The AWS
      profile for the upload works (`AWS_PROFILE`, default `jarvis-release-bot`).
- [ ] 1.5 **`.env` holds the production values.** The build compiles in seven settings,
      and only these are read from `.env` at the repo root: `GOOGLE_CLIENT_ID`,
      `GOOGLE_CLIENT_SECRET`, `JARVIS_GITHUB_CLIENT_ID` (optional), `JARVIS_PAYMENT_API`,
      `JARVIS_COGNITO_DOMAIN`, `JARVIS_COGNITO_CLIENT_ID` and `JARVIS_AI_PROXY_URL`. The
      last four must be the outputs of the `Jarvis-prod` stacks (`infra/README.md`,
      「帳戶版所需的值」). The `.env` used for development holds the sandbox account API:
      change it for the release, because a value in `.env` wins over one given on the
      command line. `JARVIS_REGISTRY_URL` is given on the command line only, never in
      `.env`, and only as the production registry address.
- [ ] 1.6 **The production host check passes.** **(script)** The first thing an accounts
      release prints is one line for each account and JARVIS AI setting: its name, the
      host it points at, and 正式環境 or 不是正式環境. Host names only are shown, never a
      path, a query or an id. If any line is not production the script stops and nothing
      is built. There is no flag to skip this. The production values are pinned in
      `scripts/release-billing-config.mjs` (`PRODUCTION_ACCOUNT_SETTINGS`); after a
      production stack has been replaced, change them there in a reviewed commit first.
- [ ] 1.7 **The website checkout can take the manifest.** `../jarvis-official-website` is
      on `main` and has no uncommitted change to a tracked file. Only then does step 10
      write `public/latest.json` into it. Otherwise the release still goes on: the
      manifest stays at `/tmp/latest.json`, the script says why, and copying it is the
      first part of 3.2 below. The checkout should also be up to date with its
      `origin/main`, or the push in 3.2 is rejected.
- [ ] 1.8 **The Gemini model ids are still served, checked with a real key.**
      `GEMINI_API_KEY=<real key> cargo test --manifest-path src-tauri/Cargo.toml
      shipped_gemini_model_ids_are_still_served -- --ignored --nocapture` passes. Model
      ids can be delisted without warning, and this is the only check that calls the live
      API before the pinned ids reach a user who brings a Gemini key.

## 2. The run

Before it builds, the script runs what CI runs, in the same order: the frontend build,
the frontend tests, the Rust tests and the large futures guard. **(script)** Then: version
bump, build, entitlement check, notarization, stapling, the updater payload and its
signature, step 7 (below), upload, `latest.json`, the download check, the release commit
and the tag.

There are two ways to run it.

**At a terminal (the default).**

```
JARVIS_RELEASE_ACCOUNTS=1 ./scripts/release.sh <version>
```

- It says that ALL existing users will receive the build and waits for you to type
  `all users`.
- At step 7 it opens the DMG and asks whether the local install started cleanly. Install
  it in a second macOS user account (System Settings -> Users & Groups), which has no
  Keychain entries or app data left over from your own, start it, and go through 4.2 to
  4.4 below before you answer `y`. Any other answer stops the release before anything is
  uploaded.

**With nobody at the keyboard.**

```
JARVIS_RELEASE_ACCOUNTS=1 JARVIS_RELEASE_NONINTERACTIVE=1 JARVIS_RELEASE_CONFIRM='all users' ./scripts/release.sh <version>
```

- It asks nothing. Where it would have asked whether to go on without Google sign-in it
  stops, and the confirmation is the words given in `JARVIS_RELEASE_CONFIRM`.
- The script opens nothing and installs nothing. Step 7 checks the built files instead:
  the code signature of the app and of the DMG (`codesign --verify`), Gatekeeper's
  verdict on both (`spctl`, which must name `Notarized Developer ID`) and the
  notarization ticket on the DMG (`stapler validate`). A failed check stops the release
  before anything is uploaded.
- This does not start the app. Section 4 is then the only proof that the build runs.
- macOS itself can still ask for access to the signing certificate or to the notarytool
  profile in the keychain. If a run waits at step 2 or step 4 without output, look for
  that dialog.

In either mode the Tauri bundler has Finder lay out the disk image while it builds it,
which shows that image's window for a moment.

**If the run stops**, it says where and why. From the version bump to the release commit
the script puts the version files back whenever it stops, including on Ctrl-C, so fix the
cause and run the same command again. There is nothing to restore by hand, and no
separate script for finishing a release.

## 3. Publishing, by hand

The script ends by listing these steps with the exact commands. Until 3.4 passes nobody
is offered the update, whatever has been built and uploaded.

- [ ] 3.1 **Push this repo.** `git push origin main`, then `git push origin v<version>`.
- [ ] 3.2 **Publish the manifest.** In the website repo, commit `public/latest.json` on
      `main` and push. If the script did not write it there (1.7), copy
      `/tmp/latest.json` to `public/latest.json` in a website checkout on `main` first.
- [ ] 3.3 **Wait for the website's GitHub Actions run for that push**: `verify`, then
      `deploy-production`. Vercel does not deploy from git by itself. If the run fails,
      the manifest is not live.
- [ ] 3.4 **The live manifest names the new version.**
      `curl -fsS https://jarvis-automation.com/latest.json | jq -r .version` prints it.

## 4. Smoke test of the released build

On a Mac where the previous version is installed. Let the app update itself; do not
reinstall from the DMG over a copy that holds someone's data (on the founder's Mac: never,
unless asked).

- [ ] 4.1 **In-app update.** The previous version shows the update notice ("JARVIS
      <version> is ready"), "Restart to update" restarts it, and Settings -> About JARVIS
      shows the new version. This is the only check of `latest.json` and the update
      signature as an installed copy uses them.
- [ ] 4.2 **Account sign-in.** Settings -> Account still shows the account after the
      update. Sign out and sign in again: the browser opens, and the app shows the
      account when it returns. Users who are signed out by an update are the first sign of
      a build made against the wrong backend.
- [ ] 4.3 **One JARVIS AI chat.** With JARVIS AI as the AI in use (Settings -> AI), send
      one message in chat and get an answer.
- [ ] 4.4 **Google connect.** Settings -> Connections: connect or reconnect the Google
      account. Mail lists messages and the calendar lists events.
- [ ] 4.5 **First install, as a stranger gets it.** On another Mac or in a second macOS
      user account: download from the website's download page, open the DMG, drag JARVIS
      into Applications and start it. macOS shows no warning beyond its usual question on
      first opening an app from the internet. Setup completes, and 4.2 to 4.4 work from
      nothing.
- [ ] 4.6 **Voice.** Press Cmd+Shift+J: on first use macOS asks for the microphone, and
      once it is allowed the voice indicator shows that JARVIS is listening.

## Notes

- To see what a finished build carries, without opening it:
  ```
  APP=src-tauri/target/aarch64-apple-darwin/release/bundle/macos/JARVIS.app
  strings "$APP/Contents/MacOS/jarvis" | grep -c apps.googleusercontent.com
  strings "$APP/Contents/MacOS/jarvis" | grep -c jarvis-automation-prod.auth
  strings "$APP/Contents/MacOS/jarvis" | grep -c -e k2jn2wsgee -e jarvis-automation-sandbox
  ```
  The first two print at least 1 and the last prints 0 (those are the sandbox account API
  and sign-in domain). These host names are public: each can be read in the shipped app.
- For a key of your own in 4.5, use a low-quota dev key. The setup screen masks the
  input and the key goes to the macOS Keychain, never to SQLite or a file, so there is
  nothing to redact from disk afterward, only from whatever terminal history you pasted
  it into.
- Google sign-in (4.4) opens `http://127.0.0.1:<port>` in the system browser. If the
  second account's default browser blocks the redirect, switch to Safari or Chrome
  temporarily.
