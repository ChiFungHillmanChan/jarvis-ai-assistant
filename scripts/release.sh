#!/usr/bin/env bash
# Build, sign, notarize, and ship a JARVIS release to S3.
# Usage: ./scripts/release.sh <version> [bucket-name]
# Example: ./scripts/release.sh 0.1.0 jarvis-releases
#
# By default it is run by a person at a terminal: it asks its questions there
# and opens the DMG for a look at step 7. JARVIS_RELEASE_NONINTERACTIVE=1 runs
# it with nobody at the keyboard: it asks nothing and this script opens nothing.
# What would have been asked is refused or has to be given with the command,
# and step 7 checks the signed files instead (see there). In either mode the
# Tauri bundler (step 2) has Finder lay out the disk image while it makes it,
# which shows that image's window for a moment.

set -euo pipefail

VERSION="${1:?usage: release.sh <version> [bucket]}"
BUCKET="${2:-jarvis-releases}"
REGION="ap-east-1"
PROFILE="${AWS_PROFILE:-jarvis-release-bot}"

# Required env / Keychain entries:
# - TAURI_SIGNING_PRIVATE_KEY: path to the ed25519 private key for the Tauri updater
#   (defaults to ~/.tauri/jarvis.key in this project's setup; set in ~/.zshrc).
# - Apple notarization credentials are stored in the macOS Keychain under the
#   profile name in NOTARYTOOL_PROFILE (default: jarvis-notarytool). Create with:
#     xcrun notarytool store-credentials jarvis-notarytool \
#       --apple-id <id> --team-id <team> --password <app-specific-password>
#   The keychain gives them out only while this Mac is unlocked: run a release
#   with the screen unlocked, and keep it so until notarization (step 4) has
#   started. Step 0 checks that they can be read.
NOTARYTOOL_PROFILE="${NOTARYTOOL_PROFILE:-jarvis-notarytool}"
: "${TAURI_SIGNING_PRIVATE_KEY:?TAURI_SIGNING_PRIVATE_KEY env var required}"

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${REPO_ROOT}"

# A clean tree is not enough. A checkout that is behind origin/main, holds a
# commit origin/main does not have, or sits on another branch would sign code
# CI never tested under the new version number, and then tag it. Release only
# the commit origin/main points at right now. The release commit this script
# makes at its end goes onto the current branch, so that has to be main.
require_origin_main() {
  local branch
  branch="$(git rev-parse --abbrev-ref HEAD)"
  if [ "${branch}" != "main" ]; then
    echo "Refused: a release is made from branch main, and this checkout is on ${branch}. Nothing was built."
    exit 1
  fi
  if ! git fetch --quiet origin main; then
    echo "Refused: origin/main could not be fetched, so this checkout cannot be compared with it. Nothing was built."
    exit 1
  fi
  if [ "$(git rev-parse HEAD)" != "$(git rev-parse FETCH_HEAD)" ]; then
    echo "Refused: HEAD ($(git rev-parse --short HEAD)) is not the tip of origin/main ($(git rev-parse --short FETCH_HEAD))."
    echo "         Bring main to exactly origin/main first: pull, or merge your commits through a pull request. Nothing was built."
    exit 1
  fi
}

# This script ends by committing the version bump and tagging the release
# (see step after the reachability gate below). A dirty tree at that point
# would either mix unrelated changes into the release commit or make the
# commit itself fail confusingly, so refuse to start.
[ -z "$(git status --porcelain)" ] || { echo "commit or stash first"; exit 1; }
require_origin_main

# Read from .env the settings option_env! bakes into the release binary at
# compile time: Google sign-in, the GitHub connection, the account settings and
# the JARVIS AI address. dotenvy at runtime is enough for `tauri dev`, but a
# packaged DMG has no .env to read — these values must be in the env when
# `tauri build` runs. Only these are exported. The dev .env also holds AI
# provider keys, payment keys and an app password for local work, and every
# command this script runs (npm, cargo, the Tauri bundler, notarytool, aws)
# would inherit whatever is exported here. JARVIS_REGISTRY_URL is compiled in
# too and is deliberately not in this list: it is given on the command line
# only, never in .env (registry/README.md).
BUILD_SETTINGS=(GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET JARVIS_GITHUB_CLIENT_ID JARVIS_PAYMENT_API JARVIS_COGNITO_DOMAIN JARVIS_COGNITO_CLIENT_ID JARVIS_AI_PROXY_URL)
# .env is loaded in a subshell, so nothing else it defines reaches this shell.
# As before, a value in .env replaces one given on the command line, and a
# .env that does not load stops the script.
export_build_settings() {
  local env_file="$1" exports name
  [ -f "${env_file}" ] || return 0
  exports="$(
    set -e
    # shellcheck disable=SC1090
    . "${env_file}" >&2
    for name in "${BUILD_SETTINGS[@]}"; do
      [ -z "${!name+x}" ] || printf 'export %s=%q\n' "${name}" "${!name}"
    done
  )"
  eval "${exports}"
}
export_build_settings "${REPO_ROOT}/.env"
# The shell this script is started from may hold AI provider keys as well. No
# build reads them (none is an option_env! value), and the test suite below
# must run as CI does, with no key in the environment: some tests count which
# providers have a key, and resolve_key reads the environment before the Keychain.
unset GEMINI_API_KEY ANTHROPIC_API_KEY OPENAI_API_KEY TYPESAFE_API_KEY
if [ -z "${GOOGLE_CLIENT_ID:-}" ]; then
  echo "WARNING: GOOGLE_CLIENT_ID not set — the shipped DMG will have no Google sign-in."
  if [ "${JARVIS_RELEASE_NONINTERACTIVE:-}" = "1" ]; then
    echo "Refused: a non-interactive release asks nothing, so it does not go on without it. Nothing was built."
    exit 1
  fi
  read -r -p "Continue anyway? [y/N] " GO_ANYWAY
  if [[ "${GO_ANYWAY}" != "y" && "${GO_ANYWAY}" != "Y" ]]; then exit 1; fi
fi
# Billing is opt-in. JARVIS_RELEASE_BILLING=1 builds with account sign-in, the
# paywall gate and checkout, and checks the three public settings first. Without
# it the build is free whatever the .env holds (the dev .env carries sandbox
# values), so all three are cleared and option_env! bakes none of them in.
# JARVIS_RELEASE_FREE=1 is still accepted and means the same as leaving billing off.
# From v1.0.1 the free build is refused unless JARVIS_RELEASE_ALLOW_FREE=1 is
# set (see the free branch below): Pro is sold through the accounts build.
#
# JARVIS_RELEASE_ACCOUNTS=1 is the third mode, opt-in too: account sign-in and
# JARVIS AI (the managed AI service, at JARVIS_AI_PROXY_URL), with no paywall
# gate. Since v1.0.1 it sells Pro: free users keep the app and see an upgrade
# for the Pro features (src-tauri/src/plan.rs), with checkout and "Manage
# subscription". JARVIS_ACCOUNTS_ONLY=1 is what tells the app so; it is
# set here and nowhere else. The other two modes clear it and the JARVIS AI
# address, so a billing build and a free build are exactly what they were
# before this mode existed, whatever the .env holds.
#
# Every mode is published to the same place, so an accounts build reaches ALL
# existing users through auto-update, not only testers. It is therefore built
# only when every account and JARVIS AI setting is the production value pinned
# in scripts/release-billing-config.mjs: that check prints the hosts it looked
# at (host names only) and stops the script on anything else, such as the
# sandbox account API that the dev .env holds. The script then says who
# receives the build and goes on only when the operator types the confirmation
# at a terminal. With no terminal attached it stops: this mode is not run
# unattended by accident. A non-interactive release (JARVIS_RELEASE_NONINTERACTIVE=1)
# asks nothing, so there the same words have to be given with the command, in
# JARVIS_RELEASE_CONFIRM.
RELEASE_MODES=0
# The version is MAJOR.MINOR.PATCH with an optional -prerelease, nothing else
# ("v1.0.1" is refused): the free-build rule below compares it as numbers.
if ! [[ "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "Refused: '${VERSION}' is not a version like 1.0.1. Nothing was built."
  exit 1
fi
for mode in "${JARVIS_RELEASE_BILLING:-}" "${JARVIS_RELEASE_FREE:-}" "${JARVIS_RELEASE_ACCOUNTS:-}"; do
  if [ "${mode}" = "1" ]; then RELEASE_MODES=$((RELEASE_MODES + 1)); fi
done
if [ "${RELEASE_MODES}" -gt 1 ]; then
  echo "Set only one of JARVIS_RELEASE_BILLING=1, JARVIS_RELEASE_FREE=1 and JARVIS_RELEASE_ACCOUNTS=1."
  exit 1
fi
if [ "${JARVIS_RELEASE_BILLING:-}" = "1" ]; then
  # A payment endpoint alone leaves Account hidden in downloaded builds. Stop
  # before version changes or uploads if the complete public configuration is absent.
  export JARVIS_PAYMENT_API JARVIS_COGNITO_DOMAIN JARVIS_COGNITO_CLIENT_ID
  unset JARVIS_AI_PROXY_URL JARVIS_ACCOUNTS_ONLY
  node scripts/release-billing-config.mjs
  echo "==> Billing build: account sign-in, paywall and checkout are included"
elif [ "${JARVIS_RELEASE_ACCOUNTS:-}" = "1" ]; then
  export JARVIS_PAYMENT_API JARVIS_COGNITO_DOMAIN JARVIS_COGNITO_CLIENT_ID JARVIS_AI_PROXY_URL
  export JARVIS_ACCOUNTS_ONLY=1
  # Prints the host of each setting it checked, never the setting (a path or
  # an id is not shown), and fails unless every one is the production value.
  node scripts/release-billing-config.mjs accounts
  echo "WARNING: an accounts build is published where every release is published."
  echo "         ALL existing users will receive it through auto-update, not only testers."
  if [ "${JARVIS_RELEASE_NONINTERACTIVE:-}" = "1" ]; then
    if [ "${JARVIS_RELEASE_CONFIRM:-}" != "all users" ]; then
      echo "Not confirmed: a non-interactive accounts release needs JARVIS_RELEASE_CONFIRM='all users'. Nothing was built."
      exit 1
    fi
  else
    if [ ! -t 0 ]; then
      echo "No terminal is attached, so this cannot be confirmed. Nothing was built."
      exit 1
    fi
    read -r -p "Type 'all users' to publish this build to all users: " CONFIRM_ACCOUNTS_RELEASE
    if [ "${CONFIRM_ACCOUNTS_RELEASE}" != "all users" ]; then
      echo "Not confirmed. Nothing was built."
      exit 1
    fi
  fi
  echo "==> Accounts build: account sign-in, JARVIS AI and the Pro upgrade are included; the full-app paywall is left out"
else
  # From v1.0.1 the app sells Pro, and a build without accounts sells nothing
  # and holds nothing back (plan.rs Access::Open): every Pro feature would be
  # free for everyone who updates, and nobody could subscribe or manage a
  # subscription. So the free build is refused from v1.0.1 on, unless the
  # operator says so on purpose with JARVIS_RELEASE_ALLOW_FREE=1.
  if [ "${JARVIS_RELEASE_ALLOW_FREE:-}" != "1" ] && node -e 'const [major, minor, patch] = process.argv[1].split("-")[0].split(".").map(Number); process.exit(major > 1 || (major === 1 && (minor > 0 || patch >= 1)) ? 0 : 1)' "${VERSION}"; then
    echo "Refused: v${VERSION} would be a free build (no account sign-in), but from v1.0.1 JARVIS sells Pro."
    echo "         A free build unlocks every Pro feature for everyone who updates, and nobody could subscribe."
    echo "         Release with JARVIS_RELEASE_ACCOUNTS=1 instead."
    echo "         To publish a free build anyway, set JARVIS_RELEASE_ALLOW_FREE=1. Nothing was built."
    exit 1
  fi
  unset JARVIS_PAYMENT_API JARVIS_COGNITO_DOMAIN JARVIS_COGNITO_CLIENT_ID JARVIS_AI_PROXY_URL JARVIS_ACCOUNTS_ONLY
  echo "==> Free build: account sign-in and checkout are left out"
fi

echo "==> 0/10 Checking the version and the release notes, then running the checks CI runs"
# A release that completed is tagged, at the very end of this script. One that
# stopped earlier left no tag and put its version bump back (step 1), so it can
# be run again as it is. Refusing a tagged version here keeps it so: the tag is
# the one thing this script does after its release commit, and it must not be
# able to fail there. It also keeps a released version from being built a
# second time, which would upload over the files the live manifest points at.
require_untagged_version() {
  if git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null; then
    echo "Refused: v${VERSION} is already tagged, so that release was completed. Choose the next version. Nothing was built."
    exit 1
  fi
}
require_untagged_version
# RELEASE_NOTES.md becomes "notes" in latest.json: the update toast and the
# Chinese download page. Its first line has to name this version, as the
# first line of RELEASE_NOTES.en.md has to for the English notes (step 9), so
# that the last release's notes are never published as this one's.
require_release_notes() {
  if ! head -n 1 "${REPO_ROOT}/RELEASE_NOTES.md" 2>/dev/null | grep -qF "v${VERSION}"; then
    echo "Refused: the first line of RELEASE_NOTES.md does not name v${VERSION}."
    echo "         Write the notes for this release in RELEASE_NOTES.md and RELEASE_NOTES.en.md, merge them, and run this again. Nothing was built."
    exit 1
  fi
}
require_release_notes
# The notary credentials are not read until step 4, after the checks and the
# build. They are a keychain profile, and this Mac's keychain keeps them
# readable only while the screen is unlocked: behind a locked screen
# notarytool answers "No Keychain password item found", exactly as it would
# had the profile been deleted. That stopped the v1.0.3 release on 25 December
# 2026 with the profile in place. So they are asked for here, before anything
# is built. This reads the submission history; it submits nothing. It cannot
# promise step 4: the screen can lock in between (the build takes minutes).
require_notary_profile() {
  if ! xcrun notarytool history --keychain-profile "${NOTARYTOOL_PROFILE}" >/dev/null 2>&1; then
    echo "Refused: the notary keychain profile '${NOTARYTOOL_PROFILE}' could not be read, so notarization (step 4) would fail after the build."
    echo "         If this Mac's screen is locked: unlock it and keep it awake until step 4 has started. The profile is readable only while it is unlocked."
    echo "         If it is unlocked: check the network, then the profile itself with"
    echo "           xcrun notarytool history --keychain-profile ${NOTARYTOOL_PROFILE}"
    echo "         Nothing was built."
    exit 1
  fi
}
require_notary_profile
# release.sh builds from the local working tree, so CI green on the last push
# says nothing about what is about to be signed and notarized. Run the checks
# .github/workflows/ci.yml blocks on, in its order, before anything is built,
# uploaded or published: the frontend type-check and build, the frontend tests
# (the paywall gate and the update toast among them), the Rust suite (`npm
# test` is `cargo test --manifest-path src-tauri/Cargo.toml`, see package.json)
# and the large futures guard. Explicit `if !` rather than relying on `set -e`:
# a failure must abort, and it must say why.
release_check() {
  local label="$1"
  shift
  echo "--- ${label}: $*"
  if ! "$@"; then
    echo ""
    echo "CHECK FAILED (${label}) — release aborted. Nothing was built, signed, uploaded or published."
    echo "Fix it (run: $*) and re-run this script."
    exit 1
  fi
}
release_check "frontend build" npm run build
release_check "frontend tests" npm run test:frontend
release_check "Rust tests" npm test
release_check "large futures guard" cargo clippy --manifest-path src-tauri/Cargo.toml -- -D unknown-lints -A clippy::all -D clippy::large_futures

echo "==> 1/10 Bumping version to ${VERSION}"
# From here until the release commit near the end, the tree holds the new
# version in files git tracks (the build adds Cargo.lock to them). If the
# script stops in between, for whatever reason (a failed build, a rejected
# notarization, "N" at step 7, a failed upload, Ctrl-C), they are put back, so
# that the clean tree check at the top lets the release be run again as it is.
# The script still ends with the status it stopped with.
VERSION_FILES=(package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock)
undo_version_bump() {
  echo ""
  echo "The release stopped before its release commit. Restoring the version files, so that it can be run again:"
  if git checkout HEAD -- "${VERSION_FILES[@]}"; then
    echo "  restored: ${VERSION_FILES[*]}"
  else
    echo "  WARNING: they could not be restored. Run: git checkout HEAD -- ${VERSION_FILES[*]}"
  fi
}
trap undo_version_bump EXIT
node -e 'const fs=require("fs"); const p=JSON.parse(fs.readFileSync("package.json")); p.version=process.argv[1]; fs.writeFileSync("package.json", JSON.stringify(p,null,2)+"\n");' "${VERSION}"
node -e 'const fs=require("fs"); const f="src-tauri/tauri.conf.json"; const p=JSON.parse(fs.readFileSync(f)); p.version=process.argv[1]; fs.writeFileSync(f, JSON.stringify(p,null,2)+"\n");' "${VERSION}"
sed -i.bak -E "s/^(version = )\"[^\"]+\"$/\1\"${VERSION}\"/" src-tauri/Cargo.toml
rm -f src-tauri/Cargo.toml.bak

echo "==> 2/10 Building release"
npm run tauri build -- --target aarch64-apple-darwin

DMG_PATH="$(ls src-tauri/target/aarch64-apple-darwin/release/bundle/dmg/JARVIS_${VERSION}_aarch64.dmg)"
APP_PATH="src-tauri/target/aarch64-apple-darwin/release/bundle/macos/JARVIS.app"
[ -f "${DMG_PATH}" ] || { echo "DMG not found at ${DMG_PATH}"; exit 1; }

echo "==> 3/10 Verifying entitlements on the signed bundle"
codesign -d --entitlements :- "${APP_PATH}" 2>/dev/null | grep -q "com.apple.security.device.audio-input" || { echo "ERROR: built app has no microphone entitlement"; exit 1; }

echo "==> 4/10 Submitting to Apple notarytool (5-15 min) using keychain profile ${NOTARYTOOL_PROFILE}"
xcrun notarytool submit "${DMG_PATH}" \
  --keychain-profile "${NOTARYTOOL_PROFILE}" \
  --wait

echo "==> 5/10 Stapling notarization ticket"
xcrun stapler staple "${DMG_PATH}"
xcrun stapler validate "${DMG_PATH}"

echo "==> 6/10 Verifying Tauri updater artifact + signature"
# Tauri's updater payload is a .app.tar.gz tarball, NOT the DMG. With
# createUpdaterArtifacts: true, `tauri build` produces:
#   bundle/macos/JARVIS.app.tar.gz       <- updater downloads this
#   bundle/macos/JARVIS.app.tar.gz.sig   <- ed25519 signature over the tarball
#   bundle/dmg/JARVIS_<ver>_aarch64.dmg  <- first-time install (website /download)
# The DMG is for first install via the website. The updater fetches the tarball
# referenced in latest.json. Both must ship to S3.
APP_BUNDLE_DIR="$(dirname "${APP_PATH}")"
TARBALL_PATH="${APP_BUNDLE_DIR}/JARVIS.app.tar.gz"
SIG_PATH="${TARBALL_PATH}.sig"
[ -f "${TARBALL_PATH}" ] || { echo "ERROR: Updater tarball missing: ${TARBALL_PATH}"; exit 1; }
[ -f "${SIG_PATH}" ] || { echo "ERROR: Updater signature missing: ${SIG_PATH} (createUpdaterArtifacts must be true and TAURI_SIGNING_PRIVATE_KEY must be set during build)"; exit 1; }
echo "Updater tarball: ${TARBALL_PATH}"
echo "Updater signature: ${SIG_PATH}"

echo "==> 7/10 Local install confirmation"
# In a non-interactive release nobody installs the build and looks at it, and
# nothing is opened, mounted or installed. The built files are asked what a
# user's Mac will decide instead: the code signature of the app and of the DMG
# must verify, Gatekeeper must accept both as notarized, and the DMG must carry
# its notarization ticket. That does not start the app; the end of this script
# says so.
gatekeeper_accepts() {
  # spctl answers on stderr. "accepted" alone is not enough: with Gatekeeper
  # switched off on this Mac it accepts everything, and names no source.
  local assessment
  assessment="$(spctl -a -vv "$@" 2>&1)" || { echo "${assessment}"; return 1; }
  echo "${assessment}"
  grep -qx 'source=Notarized Developer ID' <<< "${assessment}"
}
verify_signed_product() {
  echo "--- code signature of ${APP_PATH}"
  codesign --verify --deep --strict "${APP_PATH}" || return 1
  echo "--- Gatekeeper on ${APP_PATH}"
  gatekeeper_accepts -t exec "${APP_PATH}" || return 1
  echo "--- code signature of ${DMG_PATH}"
  codesign --verify --strict "${DMG_PATH}" || return 1
  echo "--- Gatekeeper on ${DMG_PATH}"
  gatekeeper_accepts -t open --context context:primary-signature "${DMG_PATH}" || return 1
  echo "--- notarization ticket stapled to ${DMG_PATH}"
  xcrun stapler validate "${DMG_PATH}" || return 1
}
if [ "${JARVIS_RELEASE_NONINTERACTIVE:-}" = "1" ]; then
  echo "Non-interactive: nothing is opened or installed; the signed files are checked instead."
  if ! verify_signed_product; then
    echo "Aborting before S3 upload: the check above failed. Local DMG remains at ${DMG_PATH}."
    exit 1
  fi
else
  open "${DMG_PATH}"
  echo ""
  echo "Mount the DMG, drag JARVIS.app into Applications, launch it, and verify the app starts cleanly."
  read -r -p "Did the local install start cleanly? [y/N] " ANSWER
  if [[ "${ANSWER}" != "y" && "${ANSWER}" != "Y" ]]; then
    echo "Aborting before S3 upload. Local DMG remains at ${DMG_PATH}."
    exit 1
  fi
fi

echo "==> 8/10 Uploading DMG + updater tarball + signature to s3://${BUCKET}"
DMG_NAME="$(basename "${DMG_PATH}")"
# Stable alias used by the website's /download page and as a fallback URL when
# latest.json is unreachable. Always points to the most recently released DMG.
LATEST_DMG_NAME="JARVIS_latest_aarch64.dmg"
# Use a versioned tarball name so old + new tarballs can coexist while users update.
TARBALL_NAME="JARVIS_${VERSION}_aarch64.app.tar.gz"
aws s3 cp "${DMG_PATH}" "s3://${BUCKET}/${DMG_NAME}" --profile "${PROFILE}"
aws s3 cp "${DMG_PATH}" "s3://${BUCKET}/${LATEST_DMG_NAME}" --profile "${PROFILE}"
aws s3 cp "${TARBALL_PATH}" "s3://${BUCKET}/${TARBALL_NAME}" --profile "${PROFILE}"
aws s3 cp "${SIG_PATH}" "s3://${BUCKET}/${TARBALL_NAME}.sig" --profile "${PROFILE}"

echo "==> 9/10 Generating latest.json"
PUB_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# DMG_PUBLIC_URL is shown by the website /download page for first-time install.
DMG_PUBLIC_URL="https://${BUCKET}.s3.${REGION}.amazonaws.com/${DMG_NAME}"
# UPDATER_URL is what the in-app updater downloads (must be the .app.tar.gz, not the DMG).
UPDATER_URL="https://${BUCKET}.s3.${REGION}.amazonaws.com/${TARBALL_NAME}"
# Checked at step 0 to be the notes for this version.
NOTES="$(cat "${REPO_ROOT}/RELEASE_NOTES.md")"
# English notes for the English download page. Used only when the first line
# names this version, so last release's text is never published as this one's;
# without them the English page falls back to the Chinese notes.
NOTES_EN_FILE="${REPO_ROOT}/RELEASE_NOTES.en.md"
NOTES_EN=""
if [ -f "${NOTES_EN_FILE}" ] && head -n 1 "${NOTES_EN_FILE}" | grep -qF "v${VERSION}"; then
  NOTES_EN="$(cat "${NOTES_EN_FILE}")"
else
  echo "NOTE: RELEASE_NOTES.en.md is missing or not for v${VERSION}; the English download page will show the Chinese notes."
fi
# $(cat ...) already strips trailing newlines. Emit the JSON string with
# `jq -n --arg` — a here-string (`jq -Rs . <<< "$SIG_CONTENT"`) would put the
# newline back, and tauri-plugin-updater base64-decodes the signature without
# trimming, so a single "\n" makes every update fail with InvalidByte.
SIG_CONTENT="$(cat "${SIG_PATH}")"
cat > /tmp/latest.json <<MANIFEST
{
  "version": "${VERSION}",
  "notes": $(jq -Rs . <<< "${NOTES}"),
  "notes_en": $(jq -n --arg notes "${NOTES_EN}" '$notes'),
  "pub_date": "${PUB_DATE}",
  "dmg_url": "${DMG_PUBLIC_URL}",
  "platforms": {
    "darwin-aarch64": {
      "signature": $(jq -n --arg sig "${SIG_CONTENT}" '$sig'),
      "url": "${UPDATER_URL}"
    }
  }
}
MANIFEST
jq . /tmp/latest.json > /dev/null

echo "==> 10/10 Publishing latest.json"
# The in-app updater and the website /download page both read the manifest from
# the public website (publicly readable), NOT from the private S3 bucket: it is
# the file public/latest.json of the website repo. It goes live only when that
# file is committed on main and pushed, and the website's GitHub Actions run
# for that push (verify, then deploy-production) has finished; Vercel does not
# deploy from git by itself. This script only writes the file. The commit and
# the push are done by hand and are listed at the end of this script. This is
# the "update on jarvis-automation" step.
#
# The file is written only into a checkout that is on main with no other
# tracked file changed. Written into a feature branch it is committed there,
# and the release never reaches a user, without an error anywhere.
WEBSITE_REPO="${REPO_ROOT}/../jarvis-official-website"
WEBSITE_MANIFEST="${WEBSITE_REPO}/public/latest.json"
website_takes_manifest() {
  local branch
  [ -d "${WEBSITE_REPO}/public" ] || { echo "the website repository was not found at ${WEBSITE_REPO}"; return 1; }
  branch="$(git -C "${WEBSITE_REPO}" rev-parse --abbrev-ref HEAD 2>/dev/null)" || { echo "${WEBSITE_REPO} is not a git checkout"; return 1; }
  [ "${branch}" = "main" ] || { echo "the website checkout is on branch ${branch}, not main"; return 1; }
  [ -z "$(git -C "${WEBSITE_REPO}" status --porcelain --untracked-files=no -- . ':(exclude)public/latest.json')" ] || { echo "the website checkout has uncommitted changes besides public/latest.json"; return 1; }
}
MANIFEST_IN_WEBSITE=0
if WEBSITE_REFUSAL="$(website_takes_manifest)"; then
  cp /tmp/latest.json "${WEBSITE_MANIFEST}"
  MANIFEST_IN_WEBSITE=1
  echo "Wrote ${WEBSITE_MANIFEST}"
else
  echo "WARNING: latest.json was NOT written into the website repository: ${WEBSITE_REFUSAL}."
  echo "         It is at /tmp/latest.json; publishing it is among the manual steps listed at the end."
fi

# Optional S3 mirror of the manifest (harmless; not authoritative).
aws s3 cp /tmp/latest.json "s3://${BUCKET}/latest.json" \
  --cache-control "max-age=60" --content-type "application/json" \
  --profile "${PROFILE}" || echo "(S3 manifest mirror skipped — the website manifest is authoritative)"

echo ""
echo "==> Verifying the published artifacts are actually reachable"
# A release that reports success while the download 403s is worse than a failed
# release: the website keeps offering a button that cannot work. Verified broken
# on 2026-07-26, which is why this gate exists. Check the same URLs a stranger
# and the in-app updater would fetch.
RELEASE_OK=1
for url in "${DMG_PUBLIC_URL}" "${UPDATER_URL}"; do
  if curl -fsSI "${url}" >/dev/null 2>&1; then
    echo "  OK  ${url}"
  else
    echo "  FAIL ${url} is not publicly downloadable"
    RELEASE_OK=0
  fi
done

# The signature must be present AND free of whitespace: tauri-plugin-updater
# feeds it straight into a base64 decode with no trim, so a trailing newline is
# just as fatal as an empty value while looking fine to the eye. Checked inside
# jq so the shell cannot silently strip the very newline being tested for.
SIG_CHECK="$(jq -r 'if ((.platforms["darwin-aarch64"].signature? // "") | type == "string" and length > 0 and (test("[[:space:]]") | not)) then "ok" else "bad" end' /tmp/latest.json)"
if [ "${SIG_CHECK}" != "ok" ]; then
  echo "  FAIL latest.json signature is empty or contains whitespace; the in-app updater cannot verify this release"
  RELEASE_OK=0
fi

if [ "${RELEASE_OK}" -ne 1 ]; then
  echo ""
  echo "RELEASE NOT SHIPPED. Users cannot download or update from this build."
  echo "Most likely cause: S3 Block Public Access is enabled on '${BUCKET}', which"
  echo "overrides the bucket policy in infra/releases-bucket-policy.json. Check with:"
  echo "  aws s3api get-public-access-block --bucket ${BUCKET} --profile ${PROFILE}"
  echo "Fix that (or front the bucket with CloudFront), then re-run this script."
  if [ "${MANIFEST_IN_WEBSITE}" -eq 1 ]; then
    echo "Do NOT commit ${WEBSITE_MANIFEST}: it describes this build. The next run writes it again."
  fi
  exit 1
fi

echo ""
echo "==> Committing release artifacts and tagging v${VERSION}"
git add "${VERSION_FILES[@]}" RELEASE_NOTES.md
git commit -m "release: v${VERSION}"
# The version files are committed: nothing is put back from here on.
trap - EXIT
git tag "v${VERSION}"

# What this run checked, and what it did not. Nobody is offered the update
# until the website serves the new manifest, and nothing in this script can
# see that happen: the steps to it are the operator's, so it does not say
# "Released".
echo ""
echo "v${VERSION} is built, notarized, uploaded, committed and tagged here. It is NOT released yet:"
echo "no installed copy and no visitor of the download page gets it until the website serves the new manifest."
echo ""
echo "Checked by this run:"
echo "  - the checks CI runs: frontend build, frontend tests, Rust tests, large futures guard"
if [ "${JARVIS_RELEASE_NONINTERACTIVE:-}" = "1" ]; then
  echo "  - the code signature of the app and of the DMG, Gatekeeper's verdict on both (Notarized Developer ID)"
  echo "    and the notarization ticket on the DMG; the app was NOT started by this run"
else
  echo "  - you confirmed that the local install started cleanly"
fi
echo "  - both downloads are publicly reachable:"
echo "      DMG:             ${DMG_PUBLIC_URL}"
echo "      updater payload: ${UPDATER_URL}"
echo "  - the update signature in latest.json is well-formed"
echo ""
echo "NOT checked, and still to do by hand, in this order:"
echo "  1. Push this repo:"
echo "       git push origin main"
echo "       git push origin v${VERSION}"
if [ "${MANIFEST_IN_WEBSITE}" -eq 1 ]; then
  echo "  2. Publish the manifest. It is in the website repo, at ${WEBSITE_MANIFEST}. Commit it on main and push:"
else
  echo "  2. Publish the manifest. It was NOT written into the website repository (${WEBSITE_REFUSAL})."
  echo "     Copy it into a website checkout that is on main and up to date, then commit it and push:"
  echo "       cp /tmp/latest.json \"${WEBSITE_MANIFEST}\""
fi
echo "       git -C \"${WEBSITE_REPO}\" add public/latest.json"
echo "       git -C \"${WEBSITE_REPO}\" commit -m \"release: JARVIS v${VERSION}\""
echo "       git -C \"${WEBSITE_REPO}\" push origin main"
echo "  3. Wait for the website's GitHub Actions run for that push (verify, then deploy-production) to finish."
echo "     If it fails, the manifest is not live and nobody is offered the update."
echo "  4. Confirm that the live manifest names this version. This must print ${VERSION}:"
echo "       curl -fsS https://jarvis-automation.com/latest.json | jq -r .version"
echo "  5. Let an installed copy of the previous version update itself from the update notice, and see that it starts."
