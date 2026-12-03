# Changelog

## 1.3.7 (2026-12-03) — bundled-skill privacy correction + honored transcriptionModel

- **Bundled skill corrected (ClawScan finding):** `skills/openclaw-voice-bridge/SKILL.md` still carried the stale claim that changing `transcriptionModel` avoids sending audio to OpenAI. Replaced with the accurate statement: `transcriptionModel` only selects an OpenAI model passed to `api.openai.com`; there is no local transcription mode. Also corrected its stale "~20 seconds" capture figure to the actual speech-window description. (Root README/SKILL were corrected in 1.3.4; the bundled copy was missed then.)
- **`transcriptionModel` is now honored:** the route handler previously passed a hardcoded default model to the API regardless of config. The configured value is now validated (type, ≤64 chars, safe charset `[A-Za-z0-9._-]` so the model field cannot smuggle multipart/API parameters) and used for the transcription request; invalid values fall back to the default. `/audio-status` reports the honored model. Both `index.ts` and shipped `index.mjs`.
- Remediation items 1–2 from the review addressed; item 3 (fail-closed local-only rejection) and item 4 (explicit provider setting) remain deferred to the planned genuine local-provider release (1.4.0).

## 1.3.6 (2026-12-03) — canonical (realpath) containment for CWE-59

- **Correction to 1.3.5:** the previous containment check was lexical (`path.resolve()` + prefix compare). `resolve()` does not follow symlinks, so a symlinked parent directory whose target lies OUTSIDE `allowedRecordDir` passed the check and was opened anyway (realpath-level escape). Verified regression case: `/tmp/linkdir/sub/secret.wav` with `linkdir/sub -> ~/...` uploaded from outside the dir.
- **v1.3.6 enforcement:** `realpath()` is applied to BOTH the candidate path and `allowedRecordDir`, followed by a separator-aware containment compare — symlink chains now resolve to their true location before the check, so any path that escapes the recording directory is rejected regardless of link placement. `O_NOFOLLOW` descriptor open, regular-file + RIFF/WAVE validation, 10 MiB cap, and read-through-verified-fd are retained unchanged.
- **Documented residual risk:** canonical checks do not fully eliminate TOCTOU when an untrusted principal has write access INSIDE the trusted recording directory (file/dir replacement between realpath and open). Mitigated by deployment guidance: use a dedicated private recordings directory with restrictive ownership, not the shared `/tmp`, when untrusted local principal(s) exist. README updated accordingly.
- **index.ts bug fix:** `audioBuffer` was scoped inside the descriptor `try` block but used after it — compile error latent in the TypeScript copy (the shipped `.mjs` was correct). Both copies now share the same structure and the package entry point matches the tested artifact.
- Regression battery (9 cases): valid WAV inside dir accepted; symlinked parent → outside target rejected; final-component symlink → outside rejected; `/etc/passwd` traversal rejected (403/validation); non-WAV header rejected; >10 MiB rejected; missing path surfaced as not-resolvable; concurrency 3-submission burst yields one 429 (2-cap enforced); repeat valid reads stable post-battery (no race crash).

## 1.3.5 (2026-12-01) — CWE-59 link resolution + CWE-400 resource guards

- **CWE-59 (symlink disclosure, Warning):** the recording path is now resolved then re-validated against `allowedRecordDir` *after* resolution (defeats symlinked parent directories), opened with `O_NOFOLLOW` (final-component symlinks rejected via ELOOP), verified as a regular file with a RIFF/WAVE header, and read **through the same verified descriptor** — no reopen, so no TOCTOU window between check and upload. Both `index.ts` and shipped `index.mjs`.
- **CWE-400 (resource exhaustion, Warning):** 10 MiB recording-size cap checked on the descriptor stat before read; bounded queue (`MAX_CONCURRENT_JOBS = 2`) rejects excess concurrent submissions with HTTP 429; 45 s outbound deadline on the transcription request (destroys stalled uploads); descriptor released before the network phase.
- Regression-verified with a stub-API harness: valid WAV accepted (200); `/etc/passwd`, traversal, symlinked-parent escape all rejected at validation; symlink to `/etc/passwd` rejected with ELOOP; non-WAV header rejected; oversized body still 413; missing path 400.

## 1.3.4 (2026-11-30) — docs honesty: no local transcription mode

- README/skill docs claimed users could avoid sending audio to OpenAI by setting `transcriptionModel` — inaccurate: the config only selects an OpenAI model, and the endpoint is hardwired to `api.openai.com`. Corrected all four docs with an explicit note that audio-to-OpenAI is unconditional; a genuine fail-closed local provider is planned for a future release. (Flagged by ClawHub release review.)

## 1.3.3 (2026-11-29) — CWE-400 request-body cap

- **Request body cap (CWE-400, ClawScan Warning):** `/transcribe-and-reply` now enforces a streaming 8 KiB body-size limit — the endpoint only carries `{ wav_path }` — rejecting oversized fixed-length, chunked, and non-JSON bodies with HTTP 413 before the full body is retained. Applied identically to `index.ts` and shipped `index.mjs`. Regression-tested: oversized JSON → 413, raw 9 KiB non-JSON → 413, near-limit (≪8 KiB) → 200, plus all path-containment cases re-verified.

## 1.3.2 (2026-11-22) — OpenClaw 2026.10.5 route-scope fix

- **Fix for OpenClaw 2026.10.5+:** the voice pipeline (`transcribe` + `subagent.run`) is now awaited inside the `/transcribe-and-reply` route handler. 2026.10.5 retires the route runtime scope when the handler returns, which aborted the previously deferred async pipeline — B-button transcription silently died on current gateways.
- **Audit hardening:** `/transcribe-and-reply` now enforces path containment — only `.wav` files under `allowedRecordDir` (new config key, default `/tmp`) are accepted; everything else returns 403. Closes the "endpoint can read any file path and upload it to OpenAI" finding in the ClawHub security audit. Verified with 6-case route-level tests (valid WAV, ssh-key path, passwd, traversal, non-wav, missing path).
- Build metadata: `openclaw.build` bumped to 2026.10.5 (tested version).
- README: compat note added for the 2026.10.5 behavior change.

## 1.3.1 (2026-09-16)

- Security-scan follow-up: removed the last env-var read (`OPENAI_API_KEY` fallback) — API key now resolves via the auth runtime, with an optional `apiKey` plugin-config fallback. Clears the remaining `suspicious.env_credential_access` finding.

## 1.3.0 (2026-09-16)

- Security-scan fix: debug toggles moved from env vars (`VOICE_BRIDGE_DEBUG` / `VOICE_BRIDGE_DEBUG_LOG`) to plugin config (`debugEnabled` / `debugLogPath`) — clears the `suspicious.env_credential_access` finding.
- Manifest: `envVars` moved to the supported `setup.providers[].envVars` shape (clears the "unsupported top-level fields" warning).

## 1.2.1 (2026-09-17)

- README: documented the 160-char answer limit; fixed the ClawHub link (skills path → plugins path).
- Changelog correction: the 1.2.0 "full agent context" note was inaccurate — current code ships the light-context subagent (the full-context change was superseded during the PR #7 merge).

## 1.2.0 (2026-09-17)

- Voice answer display limit raised 80 → 160 chars.
- Voice subagent runs light-context with an under-160-char answer prompt (fits display banners).
- VAD-controlled recording documented (Snarling-side capture replaces fixed 20s).
- Packaging: refreshed `openclaw.build` metadata (tested against 2026.9.1), added manifest category, README install/update/allowlist instructions aligned with ClawHub.
- **First release of the code plugin to ClawHub under `openclaw-voice-bridge`** (previous ClawHub code-plugin release was 1.0.0).

## 1.1.0

- Prior release; see git history.

## 1.0.0 (2026-06-24)

- Initial code-plugin release on ClawHub.