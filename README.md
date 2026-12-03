# OpenClaw Voice Bridge

Push-to-talk voice input for OpenClaw, triggered by a hardware button on the Snarling display. Records audio from a USB microphone, transcribes via OpenAI Whisper, and delivers the transcript to your agent — which answers and pushes the result back to the display.

> **Security (v1.3.2):** the transcription endpoint only accepts `.wav` files under `allowedRecordDir` (plugin config, default `/tmp` — where Snarling writes recordings). Paths outside it are rejected with 403, so an authenticated caller can no longer make the plugin read an arbitrary local file and upload it to OpenAI. Point `allowedRecordDir` at your recording directory if you use a custom one. Containment is enforced via canonical `realpath` resolution of both the candidate path and the allowed directory (v1.3.6), so symlinked parent directories cannot smuggle paths outside it. For stronger guarantees on multi-user systems, use a **dedicated private recordings directory** (owned by the gateway user, mode `0700`) rather than the shared `/tmp` — no filesystem check can fully protect a directory an untrusted principal can write into.

> **Request limits (v1.3.2):** `/transcribe-and-reply` accepts at most 8 KiB of request body (streaming-enforced, HTTP 413 over the cap) — the endpoint only needs `{ wav_path }`. Reverse proxies should apply a matching body limit as defense in depth.

> **OpenClaw 2026.10.5+ compatibility (fixed in v1.3.2):** 2026.10.5 retires the route runtime scope when a route handler returns; the previously deferred async voice pipeline (`transcribe` + `subagent.run`) was aborted, silently breaking B/X-button transcription. v1.3.2 awaits the pipeline inside the handler. On 2026.10.5+ gateways, run `openclaw plugins update openclaw-voice-bridge` to get ≥ 1.3.2.

## How It Works

```
┌─────────────┐    POST /transcribe-and-reply    ┌──────────────────────┐
│  Snarling    │ ──────────────────────────────▶ │  Voice Bridge Plugin │
│  X Button    │     { wav_path: "/tmp/..." }    │                      │
│  Display     │ ◀─── { status: "transcribing" } │  1. Resolve API key  │
└─────────────┘                                  │  2. Transcribe WAV   │
       │                                         │  3. subagent.run()   │
       │  arecord + Silero VAD (snarling)           └──────────┬───────────┘
       │  speech-length @ 16kHz                                   │
       ▼                                                     ▼
┌─────────────┐                                  ┌──────────────────────┐
│  WAV file    │ ──────────────────────────────▶ │  Isolated Agent Turn │
│  /tmp/voice_ │                                  │                      │
│  recording.* │                                  │  Answers question    │
└─────────────┘                                  │  send_notification   │
                                                 │  to Snarling display │
                                                 └──────────┬───────────┘
                                                            │
                                                            ▼
                                                 ┌──────────────────────┐
                                                 │  Snarling Display    │
                                                 │  Notification shown  │
                                                 │  (no A/B buttons)    │
                                                 └──────────────────────┘
```

### Flow

1. Press **X** on the Snarling display
2. Snarling starts `arecord` immediately in a background thread (82ms latency)
3. After recording completes, Snarling POSTs the WAV path to `/transcribe-and-reply`
4. The plugin transcribes via `gpt-4o-mini-transcribe` (~2s)
5. The plugin calls `api.runtime.subagent.run()` with the transcript
6. The subagent answers the question and sends the result to Snarling via the `send_notification` tool
7. The answer appears on the Snarling display as a notification

### Why subagent.run?

Previous approaches using `enqueueSystemEvent` + heartbeat wake were unreliable. The system event would enqueue and the heartbeat would report `status=ran`, but the event text never surfaced in the agent's context during the heartbeat turn (phantom heartbeat bug #86090). CLI-based injection via `openclaw system event --mode now` either deadlocked the event loop (`execSync`) or completed successfully but still didn't surface the event.

`subagent.run` creates a real agent turn that can execute tools — the subagent uses `send_notification` to deliver the answer directly to the Snarling display, bypassing the broken heartbeat wake path entirely.

## Hardware

| Component | Notes |
|-----------|-------|
| **Computer** | Raspberry Pi 4 or higher (recommended) |
| **Display** | Pimoroni Display HAT Mini (320×240 IPS) |
| **Microphone** | USB PnP Sound Device (`plughw:3,0`) |
| **Audio format** | 16kHz, 16-bit little-endian, mono (WAV) — Silero VAD–controlled capture |
| **Trigger** | X button on Snarling display |

The USB mic plugs directly into the Pi. The Pimoroni Display HAT Mini sits on the Pi's GPIO header and runs the Snarling software, which renders the UI and handles button input.

## Button Mapping

| Button | Normal State | Approval State | Notification State |
|--------|-------------|----------------|-------------------|
| **X** | 🎙️ Voice input | — | — |
| **Y** | 💤 Sleep mode | — | — |
| **B** | No-op | ❌ Reject | ✕ Dismiss |
| **A** | — | ✅ Approve | 👁️ Reveal |

The X button only triggers voice input when no approval or notification is active. This prevents accidental recording during A/B interactions.

## Architecture: Snarling Owns Recording

In v3+, Snarling handles the recording directly in its own thread rather than delegating to the plugin. This eliminates front-clipping caused by gateway event loop blocking during agent turns.

**Old flow (v1-v2):** X press → HTTP POST to plugin → plugin starts arecord → transcribe → inject
**New flow (v3+):** X press → arecord in snarling thread → POST wav_path to plugin → plugin transcribes → subagent.run → answer to display

Snarling's `trigger_voice_input()` method records audio and POSTs the file path after recording completes. The plugin handles transcription and delivery only.

## Installation

### 1. Install the plugin

```bash
openclaw plugins install clawhub:openclaw-voice-bridge
```

Updates come through the tracked install: `openclaw plugins update openclaw-voice-bridge` (or `openclaw plugins update --all`). If your installation uses a restrictive `plugins.allow` list, allow the plugin id `openclaw-voice-bridge`; enabling the plugin in the Control UI records it into an existing allowlist automatically.

### 2. Enable the plugin in `openclaw.json`

```json
{
  "openclaw-voice-bridge": {
    "enabled": true,
    "config": {},
    "hooks": {
      "allowConversationAccess": true
    }
  }
}
```

> ⚠️ **`hooks.allowConversationAccess: true` is required** (v2026.5.18+). Without it, the plugin loads lazily and its HTTP routes are invisible to the gateway's HTTP server.

### 3. API key

The OpenAI key is resolved at runtime via OpenClaw's auth runtime (`api.runtime.modelAuth.resolveApiKeyForProvider`, with an `auth.resolveKey` fallback) — no environment variable or hardcoding is needed. Configure the OpenAI provider through OpenClaw's normal auth/setup flow.

If your setup has no auth-configured OpenAI key, you can set one directly in the plugin config:

```json
{
  "openclaw-voice-bridge": {
    "enabled": true,
    "config": { "apiKey": "sk-..." }
  }
}
```

### 4. Verify your mic

```bash
arecord -l
```

You should see your USB device listed. The default device is `plughw:3,0` — if yours differs, set it in Snarling's config (snarling handles the recording, not the plugin).

Quick test:

```bash
arecord -D plughw:3,0 -f S16_LE -c 1 -r 24000 -d 5 /tmp/test.wav
```

### 5. Restart the gateway

```bash
systemctl --user restart openclaw-gateway
```

SIGUSR1 hot-reload only reloads config, not plugin code. A full process restart is required after installation or code changes.

## Configuration

All config lives in `openclaw.json` under the `openclaw-voice-bridge.config` key:

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `transcriptionModel` | string | `gpt-4o-mini-transcribe` | OpenAI transcription model |
| `debugEnabled` | boolean | `false` | Enable debug logging to `debugLogPath` |
| `debugLogPath` | string | `/tmp/voice-bridge-debug.log` | Debug log file path (used when `debugEnabled` is true) |

Recording settings (duration, mic device) are controlled by Snarling, not the plugin, since Snarling owns the recording pipeline.

## API Endpoints

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/transcribe-and-reply` | POST | gateway token | Receives `{wav_path}`, transcribes, spawns subagent, delivers answer to Snarling |
| `/audio-status` | GET | gateway token | Returns `{version, transcriptionModel, authAvailable}` |
| `/start-listening` | POST | gateway token | Deprecated — returns 410 with migration hint |

### Trigger a transcription manually

```bash
curl -X POST http://localhost:18789/transcribe-and-reply \
  -H "Authorization: Bearer <gateway-token>" \
  -H "Content-Type: application/json" \
  -d '{"wav_path": "/tmp/recording.wav"}'
```

## Notification Delivery

The subagent sends answers to the Snarling display using the `send_notification` tool:

```json
{
  "type": "notification",
  "message": "You said 7 numbers!",
  "priority": "normal",
  "secret": "voice-bridge"
}
```

- `type: "notification"` — displays as a notification (no A/B buttons)
- No `duration` — stays on display until manually dismissed
- The secret authenticates with Snarling (shared between plugin and display)

**Answer length:** The voice subagent is prompted to reply in under 160 characters when possible, so answers fit the display's banner pages (Snarling renders ~190 chars across 3 pages without truncation).

## Transcription Models

| Model | Latency | Cost (~10s utterance) | Quality | Best Use |
|-------|---------|----------|---------|----------|
| `gpt-4o-mini-transcribe` | ~2s | ~$0.006 | Very good | Default — best value |
| `gpt-4o-transcribe` | ~3-5s | ~$0.012 | Best | Noisy environments |
| `whisper-1` | ~3-5s | ~$0.012 | Good | Legacy, timestamps |

## Troubleshooting

### Voice input reaches Snarling but no answer appears

Check the debug log (enable via the `debugEnabled` config; file defaults to `debugLogPath`, `/tmp/voice-bridge-debug.log`) for the pipeline status:

```bash
tail -20 /tmp/voice-bridge-debug.log
```

Key lines to look for:
- `Transcript: "..."` — transcription succeeded
- `Spawning subagent for voice input` — subagent.run called
- `Subagent spawned: runId=...` — subagent created
- `Subagent wait: status=ok` — subagent completed successfully

If you see `subagent.run not available`, the plugin fell back to the broken heartbeat path — check that the plugin is running on a recent OpenClaw version that exposes `api.runtime.subagent`.

### `/transcribe-and-reply` returns 404

The plugin isn't loading at startup. Add `hooks.allowConversationAccess: true` to its config in `openclaw.json`. Requires gateway restart.

### Voice transcript is empty or cut off

- Check mic volume: `alsamixer -c 3` (card number from `arecord -l`)
- Test directly: `arecord -D plughw:3,0 -f S16_LE -c 1 -r 16000 -d 5 /tmp/test.wav && aplay /tmp/test.wav`
- Recording is VAD-controlled (starts on speech, stops after ~1.5s silence). If the transcript cuts off mid-word, raise `VAD_SILENCE_STOP_SEC` in snarling (default 1.5s); if it misses the start of speech, raise `VAD_PRE_ROLL_SEC` (default 0.4s)

### Notification shows as approval (A/B buttons) instead of plain text

The `send_notification` tool automatically formats the notification correctly. If `subagent.run` is unavailable, the plugin falls back to `enqueueSystemEvent` (which may not deliver reliably — see phantom heartbeat bug #86090). There is no curl fallback path.

### Subagent sometimes doesn't call send_notification (intermittent)

**Observed:** July 9, 2026 — X presses #2 and #3 both transcribed correctly and spawned subagents that reported `completed: ok`, but the subagent never called `send_notification`. The answer was never delivered to the display. Press #1 (same session) worked fine, and a later manual re-trigger also worked.

**Root cause:** The subagent is launched with `lightContext: true` and a minimal prompt that says "Answer briefly and naturally. Then send the answer to the Snarling display using the send_notification tool." The subagent sometimes decides to just return text without calling the tool — this is model non-determinism. When it skips `send_notification`, the text response goes nowhere visible on the display.

**Evidence:** Gateway logs show `Subagent completed: ok` for all three presses, but `notification-tool` entries only appear for presses #1 and the manual re-trigger. Presses #2 and #3 have no `send_notification` call in the logs.

**Fix options:**
1. Have the voice bridge plugin send the notification directly after `subagent.waitForRun()` returns, instead of relying on the subagent to do it. This makes delivery deterministic.
2. Add stronger prompt instructions or tool-use enforcement to force `send_notification`.
3. Validate subagent output for a notification delivery confirmation and retry if missing.

Option 1 is the most robust — the plugin should own delivery, not delegate it to a subagent that may or may not comply.

### esbuild rebuild breaks transcription

⚠️ **Do not rebuild `index.mjs` from `index.ts` via esbuild.** The esbuild output differs subtly from the hand-curated version and breaks transcription. Apply patches surgically to `index.mjs` directly.

## Performance

| Stage | Typical latency |
|-------|----------------|
| X press → arecord starts | ~82ms |
| VAD wait for speech onset | ~0.3–1s (until you start speaking) |
| Recording (speech + 1.5s trailing silence) | ~3–10s typical, 30s max |
| Snarling POSTs WAV to plugin | ~50ms |
| API key resolution (cached) | ~1ms |
| OpenAI transcription | ~2s |
| Subagent run + answer + send_notification | ~3-5s |
| **Total round trip** | **~8–18s typical** |

First recording after restart may add ~5s for API key cache warming.

## v2026.5.18 Compatibility

OpenClaw v2026.5.18 introduced breaking changes requiring manifest updates:

1. **`contracts.tools` required** — plugins must declare tool names before `api.registerTool()` succeeds. This plugin declares `"contracts": { "tools": [] }` (no tools, only HTTP routes).
2. **`hooks.allowConversationAccess` required** — without this config, the plugin loads lazily and its HTTP routes are invisible to the server.
3. **Schema defaults override code defaults** — if the manifest config schema has `"default": X`, it overrides `const FOO = Y` in the code. Keep both in sync.

## Privacy

⚠️ **Audio is sent to OpenAI for transcription.** When you press X, the recorded audio (WAV file) is transmitted to OpenAI's Whisper API (`api.openai.com/v1/audio/transcriptions`) for speech-to-text conversion. OpenAI may retain transcribed text per their API data retention policy.

- **What's sent:** The raw WAV audio recording — only your speech plus ~0.4s pre-roll and ~1.5s trailing silence (typically a few seconds, 30s maximum; no fixed 20-second capture)
- **Where it goes:** OpenAI's servers (US-based)
- **What's retained:** Check [OpenAI's API data usage policy](https://openai.com/policies/api-data-usage/)
- **Local data:** The WAV file is deleted after transcription. Debug logs (if enabled) do not contain audio or full API keys.

To avoid sending audio to OpenAI, you can use a local transcription model by changing the `transcriptionModel` config — but this requires a self-hosted Whisper endpoint.

> **Correction (v1.3.4):** the paragraph above was misleading — the `transcriptionModel` config changes which OpenAI model the *OpenAI API* is called with; there is **no local/self-hosted transcription mode** in the current code. The endpoint is hardwired to `api.openai.com`. Audio always leaves the machine to OpenAI regardless of configuration. A genuine local provider (`provider: local` + endpoint URL, fail-closed, no silent OpenAI fallback) is planned as a future release; until then, treat audio-to-OpenAI as unconditional.

## License

MIT

## Links

- **GitHub**: https://github.com/snarflakes/OpenClaw-Voice-Bridge
- **ClawHub**: https://clawhub.ai/snarflakes/plugins/openclaw-voice-bridge
- **Snarling Display**: https://github.com/snarflakes/snarling