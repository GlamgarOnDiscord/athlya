# Runbook: Mobile builds and store release (EAS)

> Operator steps to build and publish `apps/mobile` with Expo Application Services.
> Nothing here is automated in CI yet: CI only lints, typechecks and tests the package.

`apps/mobile/eas.json` declares two build profiles and holds **no secret**:

| Profile      | Distribution            | Use                                   |
| ------------ | ----------------------- | ------------------------------------- |
| `preview`    | internal (ad hoc / APK) | pilot studio testers, QA              |
| `production` | store (AAB / App Store) | Google Play and App Store submissions |

Build numbers are managed remotely by EAS (`appVersionSource: remote`, `autoIncrement` on
`production`). The marketing version lives in `apps/mobile/app.json` (`expo.version`).

## 1. One-time setup

1. Create (or reuse) the Expo organization that owns Athlya and add the operators as members.
   Use an organization account, not a personal one, so ownership survives staff changes.
2. Install the CLI locally: `pnpm dlx eas-cli@latest login` (any release satisfying
   `cli.version` in `eas.json`).
3. From `apps/mobile`, link the project: `pnpm dlx eas-cli@latest init`. This writes
   `expo.extra.eas.projectId` and `expo.owner` into `app.json`. The project id is not a secret:
   commit that change in a PR.
4. Identifiers are already set in `app.json`: iOS `bundleIdentifier` and Android `package` are both
   `app.athlya.mobile`. Changing them after the first store release is not possible.

## 2. Environment variables

The API origin is public and pinned per profile in `apps/mobile/eas.json`:

| Variable              | `preview`                        | `production`             |
| --------------------- | -------------------------------- | ------------------------ |
| `EXPO_PUBLIC_API_URL` | `https://staging.api.athlya.app` | `https://api.athlya.app` |

There is no fallback: `app.config.js` fails any EAS build whose profile does not set
`EXPO_PUBLIC_API_URL`, and the app refuses to boot without it (local runs must export it).
`EXPO_PUBLIC_*` values are inlined into the JavaScript bundle and are public by design: no server
secret may ever use that prefix. Real secrets, if any are ever needed, go to expo.dev (Project →
Environment variables, "secret" visibility), never into the repository.

`EXPO_PUBLIC_PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER` is the **number** (not the id) of the Google Cloud
project linked to the app in Play Console (App integrity → Play Integrity API). Android builds pass
it to Play Integrity to attest sign-in and registration (#686). It is public like any
`EXPO_PUBLIC_*` value but is not pinned in `eas.json`: set it per environment on expo.dev (Project →
Environment variables, `preview` and `production`, "plain text" visibility), or export it for a
local build. Without it, Android signs in without attestation; a non-numeric value fails the EAS
build (`app.config.js`). iOS needs no variable for DeviceCheck.

`EXPO_PUBLIC_APP_ATTEST_ENVIRONMENT` (`development` or `production`, set on expo.dev the same way)
turns on iOS App Attest (#659): `app.config.js` adds the App Attest entitlement, which needs the App
Attest capability on the App ID first, and the app attests a key for sign-in. Use `production` for
TestFlight and App Store builds. Any other value fails the build; unset keeps DeviceCheck only.
Server side and rollout: [`device-attestation.md`](device-attestation.md).

Sign-in and registration also need the API side of the Turnstile WebView (#649): the API host in
the widget's allowed hostnames and `TURNSTILE_SITE_KEY` on the auth Worker of each environment. Steps
in [`docs/mobile/README.md`](../mobile/README.md#operator-steps). Do it before handing a `preview`
build to testers, or every sign-in fails on the security check.

## 3. Credentials

Let EAS manage signing credentials (stored encrypted on Expo's servers):

- **iOS**: `pnpm dlx eas-cli@latest credentials -p ios`, sign in with the Account Holder, an Admin,
  or an App Manager who was granted "Access to Certificates, Identifiers & Profiles" (the plain
  App Manager role cannot create certificates). EAS creates the distribution certificate and the provisioning
  profiles. Create the App Store Connect app record for `app.athlya.mobile` first.
- **Android**: `pnpm dlx eas-cli@latest credentials -p android` and let EAS generate the upload
  keystore. Download a backup of the keystore to the team password manager immediately: losing it
  blocks every future Play update.
- **Submit keys**: an App Store Connect API key (`.p8`, Admin or App Manager) and a Google Play
  service-account JSON with release permissions. Keep both files **outside the repository** (for
  example in the password manager) and upload them through `eas credentials` / expo.dev. The
  patterns in `apps/mobile/.gitignore` and gitleaks in CI are only a safety net for the usual file
  names, not a reason to keep the files in the working tree.

## 4. Build

From `apps/mobile`:

```bash
pnpm dlx eas-cli@latest build --profile preview --platform all
pnpm dlx eas-cli@latest build --profile production --platform all
```

EAS installs the monorepo with pnpm, then runs the `eas-build-post-install` script, which builds
`@athlya/shared` (Metro resolves it through `dist/`). Native projects are generated by prebuild on
the build server; `ios/` and `android/` are never committed.

## 5. Submit

```bash
pnpm dlx eas-cli@latest submit --profile production --platform ios --latest
pnpm dlx eas-cli@latest submit --profile production --platform android --latest
```

Fill `submit.production` in `eas.json` (App Store Connect app id, Play track) through a PR the first
time; those identifiers are not secrets.

Store listing checklist before the first public release:

- Privacy policy URL (the web app's `/privacy` page) and the data-safety / privacy-nutrition forms,
  consistent with [`docs/compliance/expo-push-transfers.md`](../compliance/expo-push-transfers.md).
- Face ID usage string (set in `app.json` through the `expo-local-authentication` plugin).
- Bluetooth (connected machines and heart-rate straps, `react-native-ble-plx` plugin in
  `app.json`): iOS `NSBluetoothAlwaysUsageDescription`; Android `BLUETOOTH_SCAN`
  (`neverForLocation`) and `BLUETOOTH_CONNECT`, plus location for Android 11 and lower only. No
  background mode. Declare the Bluetooth use in the privacy forms: live machine data and heart
  rate (health data) stay on the device until the member logs the session; RR-intervals are never
  stored, and only the last strap's id and name are remembered on the device. The usage string
  is native configuration: a change to it ships with the next EAS build.
- Apple Health (task 18.1, iOS only, `@kingstinct/react-native-healthkit` plugin in `app.json`):
  - The plugin adds the `com.apple.developer.healthkit` entitlement and
    `NSHealthShareUsageDescription` ("Athlya reads your workouts, with their heart rate, energy and
    distance, to log them as sessions."). It is configured **read-only**:
    `NSHealthUpdateUsageDescription: false` (no write purpose string, the app never asks to share
    data to Health) and `background: false` (no background-delivery entitlement). Keep both: App
    Review rejects purpose strings and entitlements the app does not use.
  - Enable the HealthKit capability on the `app.athlya.mobile` App ID. EAS syncs capabilities from
    the entitlements on the next iOS build when it manages the credentials; with manual
    credentials, enable it in the Apple Developer portal and regenerate the provisioning profile.
  - App Store Connect App Privacy: declare **Health & Fitness → Health** (workouts, heart rate,
    active energy, distance), used for **App Functionality**, **linked to the user** (stored as
    workout sessions on their account), **not used for tracking**. Health data is never used for
    advertising or marketing, and never sold or shared with data brokers (App Store Review
    Guideline 5.1.3). An imported session is a session like any other: when the member uses the
    AI coach (`ai-coach` flag, `thirdParty` consent), its exercise name, duration and sets are part
    of the 30-day context sent to the model provider (`notes` never are, see
    `docs/compliance/ai-coach.md`). Review that disclosure with whoever signs the submission
    before opening the flag on iOS.
  - The privacy policy (web `/privacy`) must mention the Apple Health import: what is read, that it
    is only read when the member taps Import now, that it needs the `thirdParty` consent, and that
    imported sessions are deleted with the account (Article 17).
  - The Health app keeps the read permission after Disconnect: members revoke it in Health →
    Sharing → Apps → Athlya (the settings screen says so).
  - Adding the module requires a **new EAS build** (native code, not OTA-deliverable). Ship it only
    after migration 0048 and the reservations Worker that accepts `source` are live: an older
    Worker refuses the field with 422: the import stops without moving its anchor, and imports
    queued offline end up in "Rejected changes".
- Export compliance: besides HTTPS, the app encrypts its offline queue on device with AES-256
  (MMKV). `app.json` deliberately does not declare `ITSAppUsesNonExemptEncryption`: answer the
  encryption questions in App Store Connect on the first submission (data-at-rest encryption with
  standard algorithms is usually exempt, but the answer belongs to whoever signs the submission),
  then pin the result in `app.json` through a PR.
- Store artwork: start from `assets/brand/` (A-mi mascot, see `docs/brand/README.md`); the app icon
  and splash already use it.

## 6. Rollback

There is no OTA update channel (`expo-updates` is not installed). To roll back, rebuild and submit
the previous git tag, or halt the staged rollout in Play Console / App Store Connect.
