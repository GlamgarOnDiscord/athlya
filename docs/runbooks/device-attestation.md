# Device attestation on mobile sign-in (Play Integrity / App Attest / DeviceCheck)

Issue #659. An extra, flag-gated signal on `POST /v1/auth/login` and `POST /v1/auth/register`, checked
by `packages/api/src/middleware/device-attestation.ts` after Turnstile. It never replaces Turnstile.

## Modes

`DEVICE_ATTESTATION_MODE` on the Worker that serves `/v1/auth/*` (the auth Worker,
`wrangler.auth.toml`; the gateway mounts the same router):

| Value                           | Behaviour                                                                                                                                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| unset, `off`, any unknown value | No check, no outbound call. Default.                                                                                                                                                         |
| `report`                        | Verifies a presented attestation and logs `device attestation verdict`. Never blocks: failed verdicts, missing credentials and Google/Apple outages all let the request through (fail open). |
| `enforce`                       | A presented attestation that fails: `403 device_attestation_failed`. Provider outage: `503 device_attestation_unavailable`. Missing or invalid credentials: `500 configuration_error`.       |

In every mode, a request **without** the attestation headers goes through unchanged: the web client
and app builds that predate the feature send none. `enforce` therefore only rejects attestations that
were presented and failed; requiring attestation from mobile clients is a later decision, to be made
from the `report` data once every supported app build sends it.

## Contract

Headers sent by the app next to `cf-turnstile-token`:

- `x-device-attestation-platform`: `android` or `ios`
- `x-device-attestation-token`: at most 16 384 characters
- `x-device-attestation-key-id`: iOS App Attest only, the attested key id (at most 64 characters)

The app implements it in `apps/mobile/features/auth/attestation.ts` (#686): Android through
`@expo/app-integrity`, iOS through the local `modules/device-check` module. It is best effort: on
any device error, or after 2 s, the request goes out without these headers. Details in
[`docs/mobile/README.md`](../mobile/README.md#device-attestation).

**Android (Play Integrity, standard request).** The app passes as `requestHash`:

```
base64url_nopad( SHA-256( "athlya-auth-v1:" + action + ":" + cfTurnstileToken ) )
```

with `action` = `login` or `register`. The server decodes the token through Google's
`decodeIntegrityToken` and checks, as reasons in the log:

| Check                                                       | Reason on failure                            |
| ----------------------------------------------------------- | -------------------------------------------- |
| `requestDetails.requestPackageName` = package               | `package_mismatch`                           |
| `requestDetails.requestHash` = expected hash                | `request_hash_mismatch`                      |
| `requestDetails.timestampMillis` at most 5 min old          | `token_stale`                                |
| `requestDetails.timestampMillis` at most 60 s in the future | `timestamp_in_future`                        |
| `appIntegrity.appRecognitionVerdict` = `PLAY_RECOGNIZED`    | `app_not_recognized`, `app_package_mismatch` |
| `deviceIntegrity` contains `MEETS_DEVICE_INTEGRITY`         | `device_integrity`                           |

Replay: Turnstile tokens are single-use and verified by siteverify before this check. An integrity
token replayed on another request carries the hash of a spent Turnstile token, so it fails
`request_hash_mismatch` (or Turnstile itself rejects the spent token).

**iOS (App Attest).** When the build turns App Attest on, the app attests one Secure Enclave key per
install:

1. `POST /v1/auth/app-attest/challenge` answers `{ challenge, expiresInSec: 300 }`, kept in Redis
   (`auth:app-attest:challenge:*`), single use.
2. The app calls `attestKeyAsync(keyId, challenge)` and sends `{ keyId, attestation, challenge }`
   to `POST /v1/auth/app-attest/keys`. The server consumes the challenge (`422
app_attest_challenge_invalid` when unknown or spent), then checks the attestation
   (`packages/api/src/middleware/app-attest.ts`): certificate chain up to the Apple App Attestation
   Root CA embedded in the code, nonce = SHA-256(authData ‖ SHA-256(challenge)), key id = SHA-256
   of the public key, `rpIdHash` = SHA-256(App ID), counter 0, `aaguid` of the configured
   environment. A refusal answers `422 app_attest_invalid` and logs `app attest key refused` with a
   reason. An accepted key is kept with Apple's receipt (`auth:app-attest:key:*`, 400 days, renewed
   by each accepted assertion). `503 app_attest_not_configured` while `APPLE_APP_ATTEST_APP_ID` is
   unset.
3. On each sign-in or registration the app sends `generateAssertionAsync(keyId, requestHash)` as
   the token, with the same `requestHash` as Android, and the key id header. The server checks the signature over
   SHA-256(authenticatorData ‖ SHA-256(requestHash)) with the stored key, the `rpIdHash`, and that
   the counter went up; the counter only moves forward, in one Lua call, so a replayed assertion
   fails `counter_replayed`. Other reasons: `app_attest_key_unknown`, `signature_mismatch`,
   `app_id_mismatch`. Verdicts carry `method: app_attest` and `requestBound: true`.

A sign-in or registration never waits for the attestation: until its key is registered, and
whenever App Attest fails on the device, the app sends a DeviceCheck token and attests in the background (a key whose
registration failed for a transient reason is attested again, a key the API refused is replaced).
When the device can no longer sign with the key it kept (the app was reinstalled and the Keychain
kept the id), the app forgets it and attests a new one. A key the server no longer knows (expired
after 400 days unused) is logged `app_attest_key_unknown`, and the app keeps sending it because it
gets no signal back. That is acceptable in `report`; a re-attestation signal comes before `enforce`
relies on App Attest.

**iOS (DeviceCheck).** The server validates the `DCDevice` token with Apple's
`validate_device_token`. This proves a genuine Apple device running an app of the team, but a
DeviceCheck token carries no request data: the verdict is logged with `requestBound: false`.

Tokens and request hashes are never logged. Verdict logs carry `traceId`, `mode`, `action`,
`platform`, `outcome` (`pass` | `fail` | `unavailable` | `unconfigured`), `reasons`, and for Android
`appRecognitionVerdict`, `deviceRecognitionVerdict`, `appLicensingVerdict`.

## Operator steps

Nothing is needed while the mode is unset. To start collecting verdicts on staging:

1. **Google Cloud (Android).** In the Google Cloud project linked to the app in Play Console (Play
   Console → App integrity → Play Integrity API → link a Cloud project), enable the Play Integrity
   API, create a service account with no project role, and download a JSON key. The project
   **number** is also needed by the app (`prepareIntegrityTokenProvider`): set it as
   `EXPO_PUBLIC_PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER` in each EAS environment
   ([`mobile-eas.md`](mobile-eas.md#2-environment-variables)) and ship a new build.
2. **Apple (iOS).** In Apple Developer → Keys, create a key with the DeviceCheck capability. Note the
   key id and the team id, download the `.p8` file. For App Attest, enable the App Attest
   capability on the App ID (Identifiers → `app.athlya.mobile`), set
   `EXPO_PUBLIC_APP_ATTEST_ENVIRONMENT` (`development` for development builds, `production` for
   TestFlight and the App Store) in the EAS environment, and ship a new build: `app.config.js`
   then adds the `com.apple.developer.devicecheck.appattest-environment` entitlement.
3. **Secrets on the auth Worker** (from `packages/api`; paste the value at the prompt, never on the
   command line, never in a file in the repo):

   ```bash
   pnpm exec wrangler secret put PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON --config wrangler.auth.toml --env staging
   pnpm exec wrangler secret put APPLE_DEVICECHECK_TEAM_ID         --config wrangler.auth.toml --env staging
   pnpm exec wrangler secret put APPLE_DEVICECHECK_KEY_ID          --config wrangler.auth.toml --env staging
   pnpm exec wrangler secret put APPLE_DEVICECHECK_PRIVATE_KEY     --config wrangler.auth.toml --env staging
   # optional, defaults to production; use development for builds signed with a development profile
   pnpm exec wrangler secret put APPLE_DEVICECHECK_ENVIRONMENT     --config wrangler.auth.toml --env staging
   # optional, defaults to app.athlya.mobile
   pnpm exec wrangler secret put PLAY_INTEGRITY_PACKAGE_NAME       --config wrangler.auth.toml --env staging
   # App Attest: <TEAMID>.app.athlya.mobile; environment as in the app build (defaults to production)
   pnpm exec wrangler secret put APPLE_APP_ATTEST_APP_ID           --config wrangler.auth.toml --env staging
   pnpm exec wrangler secret put APPLE_APP_ATTEST_ENVIRONMENT      --config wrangler.auth.toml --env staging
   ```

   Repeat with `--env production` when rolling out there.

4. **Turn the signal on** in report mode. It is stored as a secret, like `TURNSTILE_SITE_KEY`, so that
   `wrangler deploy` keeps it:

   ```bash
   pnpm exec wrangler secret put DEVICE_ATTESTATION_MODE --config wrangler.auth.toml --env staging   # value: report
   ```

5. **Check.** Sign in from an app build that sends attestation, then search the Worker logs for
   `device attestation verdict`. `outcome: unconfigured` means a secret is missing or malformed;
   `unavailable` with `upstreamStatus: 403` usually means the API is not enabled or the service
   account is not linked in Play Console.
6. **Roll back.** `wrangler secret delete DEVICE_ATTESTATION_MODE --config wrangler.auth.toml --env
<env>` (or set it to `off`): the check stops at once, no deploy needed.

Do not switch to `enforce` before the `report` data shows a negligible false-positive rate on real
devices.

## Cost and latency

- Each attested request makes one verify call (Play Integrity `decodeIntegrityToken` or Apple
  `validate_device_token`), except App Attest assertions, which are checked locally against the key
  kept in Redis (three Redis calls: two reads and the counter update, no call to Apple). On Android, a separate Google OAuth token call precedes it when the
  isolate has no cached access token (about once per isolate and hour).
- Each of these fetches has its own 3 s bound, and the bound covers the whole call: connection,
  response headers and reading the response body. A provider that stalls mid-body is cut off like
  one that never answers (`outcome: unavailable`, reason `provider_timeout`). Worst case on
  Android, with a cold cache: two bounded fetches, so about 6 s.
- Turnstile runs first, so a client must solve a fresh challenge for every call it triggers; that
  bounds how fast a bot can burn the Play Integrity daily quota (10 000 calls by default, raised
  from Play Console).
- When Google or Apple is slow, `report` mode adds up to those bounds to the sign-in, then lets the
  request through; `enforce` answers `503 device_attestation_unavailable`.
