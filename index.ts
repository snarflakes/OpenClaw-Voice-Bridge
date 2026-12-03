// /home/openpi/.openclaw/extensions/openclaw-voice-bridge/index.ts
// Voice Bridge Plugin v3 — Snarling owns recording, plugin owns transcription + subagent injection
//
// Flow: snarling X press → arecord (in snarling thread) → POST wav_path to /transcribe-and-reply
// Plugin: receives wav_path → transcribes via OpenAI → subagent.run() → send_notification to display

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { readFile } from "fs/promises";
import { appendFileSync } from "fs";
import { randomUUID } from "crypto";
import { resolve as pathResolve, sep as pathSep } from "path";

// Debug logging — opt-in via plugin config (debugEnabled / debugLogPath)
let DEBUG = false;
let DEBUG_LOG = "/tmp/voice-bridge-debug.log";
function debugLog(msg: string): void {
  if (!DEBUG) return;
  const redacted = msg
    .replace(/sk-[a-zA-Z0-9]{10,}/g, "sk-***REDACTED***")
    .replace(/ghp_[a-zA-Z0-9]{10,}/g, "ghp_***REDACTED***")
    .replace(/Bearer\s+[a-zA-Z0-9._-]{10,}/gi, "Bearer ***REDACTED***")
    .replace(/[a-f0-9]{32,}/gi, "***REDACTED***");
  try { appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${redacted}\n`); } catch {}
}

const SNARLING_URL = "http://localhost:5000/state";
const DEFAULT_TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";

// Cached API key to avoid re-resolving on every call
let cachedApiKey: string | null = null;
// Plugin-config API key fallback (set in register() from api.pluginConfig.apiKey)
let configApiKey: string | null = null;
// Audit hardening: transcription endpoint only accepts .wav files under this dir
let allowedRecordDir: string = "/tmp";
// Honored transcription model (plugin config; default gpt-4o-mini-transcribe)
let configuredModel: string = DEFAULT_TRANSCRIPTION_MODEL;
// Audit hardening (v1.3.5): resource-consumption guards
const MAX_WAV_BYTES = 10 * 1024 * 1024; // 10 MiB recording ceiling (~9.3 min @16kHz mono 16-bit)
const MAX_CONCURRENT_JOBS = 2; // bounded queue: excess submissions get 429
const HTTP_TIMEOUT_MS = 45000; // outbound transcription deadline
let activeJobs = 0;

// Helper: set snarling state via /state API
async function setSnarlingState(state: string): Promise<void> {
  try {
    const http = await import('http');
    await new Promise<void>((resolve, reject) => {
      const payload = JSON.stringify({ state });
      const req = http.request({
        hostname: 'localhost',
        port: 5000,
        path: '/state',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      }, (res: any) => {
        res.on('data', () => {});
        res.on('end', resolve);
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
  } catch (_e) {
    // Snarling may be unreachable, that's ok
  }
}

// Helper: resolve OpenAI API key through OpenClaw auth runtime
async function resolveOpenAIKey(runtime: any): Promise<string | null> {
  // Try cached key first
  if (cachedApiKey) return cachedApiKey;

  // Try OpenClaw's auth runtime (modelAuth.resolveApiKeyForProvider)
  if (runtime?.modelAuth?.resolveApiKeyForProvider) {
    try {
      const auth = await runtime.modelAuth.resolveApiKeyForProvider({ provider: "openai" });
      if (auth?.apiKey) {
        cachedApiKey = auth.apiKey;
        console.info(`[openclaw-voice-bridge] Resolved OpenAI key via modelAuth (source: ${auth.source || "unknown"})`);
        debugLog(`Resolved key via modelAuth (source: ${auth.source || "unknown"})`);
        return auth.apiKey;
      }
    } catch (e: any) {
      console.error(`[openclaw-voice-bridge] modelAuth resolution failed: ${e?.message || String(e)}`);
      debugLog(`modelAuth failed: ${e?.message || String(e)}`);
    }
  }

  // Fallback: try runtime.auth.resolveKey (older API)
  try {
    const key = await runtime?.auth?.resolveKey?.("openai:default");
    if (key) {
      cachedApiKey = key;
      console.info(`[openclaw-voice-bridge] Resolved OpenAI key via auth.resolveKey`);
      debugLog("Resolved key via auth.resolveKey");
      return key;
    }
  } catch (_e) {}

  // Fallback: plugin config (apiKey) — no env var access
  if (configApiKey) {
    cachedApiKey = configApiKey;
    console.info("[openclaw-voice-bridge] Resolved OpenAI key from plugin config");
    debugLog("Resolved key from plugin config");
    return configApiKey;
  }

  console.warn("[openclaw-voice-bridge] No OpenAI API key available");
  debugLog("No OpenAI key available");
  return null;
}

// Helper: transcribe audio via OpenAI API
// v1.3.5 hardening: opens the file no-follow on a path resolved under
// allowedRecordDir (re-checking after resolution to defeat symlink parents),
// verifies a regular file + RIFF/WAVE header, caps size, then reads the
// contents through the SAME verified descriptor (no reopen => no TOCTOU).
const fsOpen = (p: string, fl: number) => import('fs').then(fs => fs.promises.open(p, fl));
async function transcribeAudio(audioPath: string, apiKey: string, model: string): Promise<string> {
  // v1.3.6 canonical containment: realpath BOTH the allowed dir and the candidate,
  // then a separator-aware prefix compare. realpath follows every component, so
  // symlinked parent directories can no longer masquerade as inside-allowed.
  // Remaining race (dir swap between realpath and open) requires write access to
  // the trusted recording directory — covered by the private-dir guidance in README.
  const fsPromises = (await import('fs')).promises;
  let canonicalPath: string;
  let canonicalDir: string;
  try {
    canonicalPath = await fsPromises.realpath(audioPath);
    canonicalDir = await fsPromises.realpath(allowedRecordDir);
  } catch (e: any) {
    throw new Error(`recording path not resolvable (${e?.code ?? e?.message ?? e})`);
  }
  if (canonicalPath !== canonicalDir && !canonicalPath.startsWith(canonicalDir + pathSep)) {
    throw new Error("path outside allowedRecordDir");
  }
  // O_NOFOLLOW: final-component symlinks rejected.
  const constants = await import('constants');
  const noFollow = (constants as any).O_NOFOLLOW ?? (constants as any).default?.O_NOFOLLOW;
  const fh = await fsOpen(canonicalPath, noFollow);
  let audioBuffer: Buffer;
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error("not a regular file");
    if (st.size > MAX_WAV_BYTES) throw new Error("recording too large");
    const header = Buffer.alloc(12);
    await fh.read(header, 0, 12, 0);
    if (header.toString('latin1').slice(0,4) !== 'RIFF' || header.toString('latin1').slice(8,12) !== 'WAVE') {
      throw new Error("not a WAV file");
    }
    audioBuffer = (await fh.readFile()).subarray(0, MAX_WAV_BYTES);
    // Release the verified descriptor before the long network phase.
    await fh.close();
  } catch (e: any) {
    try { await fh.close(); } catch {}
    throw e;
  }

  const boundary = `----FormBoundary${randomUUID().replace(/-/g, "")}`;
  const filename = "recording.wav";

  const parts: Buffer[] = [];

  // File part
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: audio/wav\r\n\r\n`));
  parts.push(audioBuffer);
  parts.push(Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n`));

  // Response format
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\ntext\r\n`));

  parts.push(Buffer.from(`--${boundary}--\r\n`));

  const body = Buffer.concat(parts);

  return new Promise((resolve, reject) => {
    import('https').then((https) => {
      const req = https.request({
        hostname: 'api.openai.com',
        port: 443,
        path: '/v1/audio/transcriptions',
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length,
        },
      }, (res: any) => {
        let data = '';
        res.on('data', (chunk: any) => data += chunk);
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            resolve(json.text || json.error?.message || '');
          } catch {
            resolve(data.trim());
          }
        });
      });
      req.on('error', (e: any) => reject(new Error(`Transcription request failed: ${e.message}`)));
      req.setTimeout(HTTP_TIMEOUT_MS, () => { req.destroy(new Error(`transcription timed out after ${HTTP_TIMEOUT_MS}ms`)); });
      req.write(body);
      req.end();
    }).catch((e: any) => reject(new Error(`Failed to import https: ${e.message}`)));
  });
}

// Plugin entry
export default definePluginEntry({
  id: "openclaw-voice-bridge",
  name: "OpenClaw Voice Bridge",
  description: "Receives WAV audio paths from snarling, transcribes via OpenAI, and injects transcript into agent session",
  register(api: any) {
    // Config-driven debug logging (was VOICE_BRIDGE_DEBUG / VOICE_BRIDGE_DEBUG_LOG env vars)
    const cfg = api.pluginConfig ?? {};
    DEBUG = cfg.debugEnabled === true;
    DEBUG_LOG = typeof cfg.debugLogPath === "string" && cfg.debugLogPath ? cfg.debugLogPath : "/tmp/voice-bridge-debug.log";
    configApiKey = typeof cfg.apiKey === "string" && cfg.apiKey ? cfg.apiKey : null;
    // Audit hardening: constrain endpoint to the expected recording directory
    // (default /tmp — where snarling writes voice recordings). Prevents
    // arbitrary local-file reads being uploaded to OpenAI.
    allowedRecordDir = typeof cfg.allowedRecordDir === "string" && cfg.allowedRecordDir ? cfg.allowedRecordDir : "/tmp";
    // Honor the configured transcription model: type check, length cap, and
    // safe-charset validation (the model field must not smuggle API params).
    configuredModel = typeof cfg.transcriptionModel === "string" && cfg.transcriptionModel
      && /^[A-Za-z0-9._-]{1,64}$/.test(cfg.transcriptionModel)
      ? cfg.transcriptionModel : DEFAULT_TRANSCRIPTION_MODEL;

    console.info("[openclaw-voice-bridge] v3 registering, api keys:", Object.keys(api || {}));
    console.info("[openclaw-voice-bridge] api.runtime:", typeof api?.runtime, api?.runtime ? Object.keys(api.runtime) : 'null');

  // Transcribe-and-reply endpoint — receives wav_path from snarling
  api.registerHttpRoute({
    method: "POST",
    path: "/transcribe-and-reply",
    auth: "gateway",
    match: "exact",
    replaceExisting: true,
    handler: async (req: any, res: any) => {
      // Body-size cap (CWE-400 hardening): this endpoint only carries a small
      // JSON object { wav_path }; reject anything larger with 413.
      const MAX_BODY_BYTES = 8 * 1024;
      let body: any = null;
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          total += buf.length;
          if (total > MAX_BODY_BYTES) {
            res.statusCode = 413;
            res.end(JSON.stringify({ error: "request body too large" }));
            return true;
          }
          chunks.push(buf);
        }
        const raw = Buffer.concat(chunks).toString();
        if (raw) body = JSON.parse(raw);
      } catch (_e) {}

      const wavPath = body?.wav_path;
      if (!wavPath) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "wav_path required" }));
        return true;
      }

      // Lexical pre-check (cheap early rejection; canonical symlink-aware
      // containment is enforced in transcribeAudio).
      const resolvedWav = pathResolve(String(wavPath));
      const resolvedDir = pathResolve(allowedRecordDir) + pathSep;
      if (!resolvedWav.startsWith(resolvedDir) || !resolvedWav.toLowerCase().endsWith(".wav")) {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: `wav_path must be a .wav file under ${allowedRecordDir}` }));
        return true;
      }

      debugLog(`/transcribe-and-reply wav_path=${wavPath}`);

      // Bounded queue (audit hardening): reject excess concurrent submissions.
      if (activeJobs >= MAX_CONCURRENT_JOBS) {
        res.statusCode = 429;
        res.end(JSON.stringify({ error: "busy: transcription already in progress" }));
        return true;
      }
      activeJobs++;
      const releaseJob = () => { activeJobs = Math.max(0, activeJobs - 1); };

      // Respond immediately
      res.statusCode = 200;
      res.end(JSON.stringify({ status: "transcribing" }));

      // Awaited inside the handler: 2026.10.5 retires the route runtime scope
      // when the handler returns — deferred subagent.run aborts.
      await (async () => {
        try {
          const apiKey = await resolveOpenAIKey(api.runtime);
          debugLog("API key resolved (redacted)");

          if (!apiKey) {
            console.warn("[openclaw-voice-bridge] No OpenAI API key available");
            debugLog("No OpenAI key");
            await setSnarlingState("sleeping");
            return;
          }

          // Show thinking state
          await setSnarlingState("processing");

          debugLog(`Starting transcription of ${wavPath}`);
          const transcript = await transcribeAudio(wavPath, apiKey, configuredModel);
          console.info(`[openclaw-voice-bridge] Transcript: "${transcript}"`);
          debugLog(`Transcript: "${transcript}"`);

          if (!transcript) {
            console.info("[openclaw-voice-bridge] Empty transcript, nothing to send");
            await setSnarlingState("sleeping");
            return;
          }

          // Strategy: Use subagent.run to spawn an isolated agent turn.
          // The subagent answers the question and uses send_notification to push
          // the result to the Snarling display. This bypasses the broken heartbeat
          // wake path (phantom heartbeat bug #86090).
          const voiceText = `🎤 Voice input: ${transcript}`;
          const sessionKey = "agent:main:main";

          try {
            const subagent = (api.runtime as any)?.subagent;
            if (subagent?.run) {
              const subagentPrompt = [
                `You are a voice assistant. Snar just spoke into a device and said:`,
                `"${transcript}"`,
                ``,
                `Answer briefly and naturally (under 160 chars if possible).`,
                `Then send the answer to the Snarling display using the send_notification tool.`,
                `Call send_notification with your answer as the message and priority "normal".`,
              ].join('\n');

              debugLog("Spawning subagent for voice input");

              const result = await subagent.run({
                sessionKey,
                message: subagentPrompt,
                lightContext: true,
              });

              const runId = result?.runId ?? 'unknown';
              console.info(`[openclaw-voice-bridge] Subagent spawned: runId=${runId}`);
              debugLog(`Subagent spawned: runId=${runId}`);

              // Optionally wait for completion (best effort, don't block too long)
              if (subagent.waitForRun) {
                try {
                  const waitResult = await subagent.waitForRun({ runId, timeoutMs: 45000 });
                  const status = waitResult?.status ?? 'unknown';
                  debugLog(`Subagent wait: status=${status} error=${waitResult?.error || 'none'}`);
                  console.info(`[openclaw-voice-bridge] Subagent completed: ${status}`);
                } catch (we: any) {
                  debugLog(`Subagent wait error: ${we?.message}`);
                }
              }
            } else {
              // Fallback: enqueue system event if subagent.run not available
              debugLog("subagent.run not available, falling back to enqueueSystemEvent");
              const systemApi = (api.runtime as any)?.system;
              if (systemApi?.enqueueSystemEvent) {
                systemApi.enqueueSystemEvent(voiceText, { sessionKey });
                debugLog(`Enqueued into ${sessionKey} (fallback)`);
              }
              if (systemApi?.runHeartbeatOnce) {
                const result = await systemApi.runHeartbeatOnce({ heartbeat: { target: "last" } });
                debugLog(`runHeartbeatOnce: status=${result?.status} (fallback)`);
              }
            }

          } catch (err: any) {
            console.error(`[openclaw-voice-bridge] Subagent error: ${err?.message || err}`);
            debugLog(`Subagent error: ${err?.message || err}`);
          }

          // Go back to sleeping
          setSnarlingState("sleeping").catch(() => {});

        } catch (err) {
          console.error(`[openclaw-voice-bridge] Error: ${err instanceof Error ? err.message : String(err)}`);
          debugLog(`ERROR: ${err instanceof Error ? err.message + ' | ' + err.stack : String(err)}`);
          await setSnarlingState("sleeping");
        } finally {
          releaseJob();
        }
      })();

      return true;
    }
  });

  console.info("[openclaw-voice-bridge] Registered /transcribe-and-reply route");

  // Keep /audio-status and /start-listening as legacy endpoints
  api.registerHttpRoute({
    method: "GET",
    path: "/audio-status",
    auth: "gateway",
    match: "exact",
    replaceExisting: true,
    handler: async (_req: any, res: any) => {
      res.statusCode = 200;
      res.end(JSON.stringify({
        version: 3,
        transcriptionModel: configuredModel,
        authAvailable: cachedApiKey ? true : "unknown"
      }));
      return true;
    }
  });

  // Legacy /start-listening — returns error directing to new flow
  api.registerHttpRoute({
    method: "POST",
    path: "/start-listening",
    auth: "gateway",
    match: "exact",
    replaceExisting: true,
    handler: async (_req: any, res: any) => {
      res.statusCode = 410;
      res.end(JSON.stringify({ error: "Deprecated — use /transcribe-and-reply with wav_path", hint: "Snarling should record locally and POST wav_path" }));
      return true;
    }
  });

  console.info("[openclaw-voice-bridge] v3 ready");
  }
});