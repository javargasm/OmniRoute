---
title: "Adaptive video_view for GPT-6.3 Astra on Codex OAuth"
version: 3.8.56
lastUpdated: 2026-12-30
---

# Adaptive video_view for GPT-6.3 Astra on Codex OAuth

**Author:** [Owner] · **Date:** 2026-12-30 · **Status:** Draft · **Baseline:** `19951f20d879`

## Local implementation status

The draft below records the design at `19951f20d879`, not the current deployment. The local implementation includes **PR1** ingress checks and grants, **PR2** a bounded media worker, **PR3** account-bound `video_view` calls and replay over Codex OAuth HTTP, and **PR4** validation before publishing JSON or SSE. It sends sampled frames through a function call, not native `video_read`.

**Disabled by default.** Admission requires an operator policy, a separate worker, `ffmpeg` and `ffprobe`, and explicit gateway enablement. See the [deployment guide](../../deploy/systemd/ASTRA_VIDEO.md). MP4/H.264 and WebM/VP8 or VP9 can include one AAC or Opus track respectively. The worker and gateway require explicit audio permission for soundtracks (403 if denied). The selected connection must advertise audio in live discovery (422 if unavailable).

Production remains unchanged. For audiovisual inputs, `omniroute_video.audio_windows_ms` mirrors `windows_ms` only after a completed continuation acknowledges each window. The worker extracts PCM16 mono at 16 kHz, anchored to the first video PTS. Each delivered WAV has exactly 16 samples per millisecond. The minimum interval is 13 ms and repeated reads count toward the 60-second budget.

### Synchronized audio validation

On 2026-12-30, Linux ARM64 build `19951f20d879+av.9c0af80dda93` processed two 6 s clips via `/v1/responses` on one authorized Codex OAuth connection. Both used the same yellow, blue, red sequence with different synthetic speech at each color. The prompt contained neither the expected words nor the colors. The worker returned one WAV for `[0,6000)` ms and six frames at 500–5500 ms in 1000 ms steps. The two-turn exchanges used `video_view`, followed by a timestamped `input_audio.audio_url` alongside the PNGs in `function_call_output`. No transcript was provided.

| Clip            | Words returned for yellow / blue / red | Time   | Total tokens |
| --------------- | -------------------------------------- | ------ | ------------ |
| MP4 H.264 / AAC | rabbit / banana / paper                | 5.77 s | 1642         |
| WebM VP9 / Opus | banana / paper / rabbit                | 4.97 s | 1642         |

Both outputs matched their clips. The maximum observed onset difference versus the synthetic PCM source was one 16 kHz sample (0.0625 ms) using the first absolute amplitude above 2000 in each two-second window. This measures decoding for these fixtures only. Before enabling audio on the test binding, the same MP4 returned 403 with zero upstream inference requests. The live test used a temporary policy and did not enable production.

### Direct OAuth staging validation

On 2026-12-30 the Linux ARM64 standalone build `19951f20d879+astra.f2f219a21fdb` processed two silent H.264 MP4s on `/v1/responses` with one eligible Codex OAuth connection, a real FFmpeg worker and no inference relay. All five direct provider POSTs returned HTTP 200 without `Content-Type`. The video parser classified the SSE prefix in its bounded reader and validated completed turns before publication.

| Fixture                                    | Verified result                                                       | Inference turns | Tokens | Elapsed |
| ------------------------------------------ | --------------------------------------------------------------------- | --------------- | ------ | ------- |
| 3 s, one color per second                  | Red, green, yellow; frames at 500, 1500 and 2500 ms                   | 2               | 1069   | 9.34 s  |
| 6 s, flash at 2125–2375 ms (exclusive end) | Green, yellow, blue; six overview frames plus eight refinement frames | 3               | 3607   | 10.33 s |

The second prompt explicitly requested a refinement at 8 fps over `[2000, 3000)` ms. Its samples at 2125 and 2250 ms captured the flash missed by the 1 fps overview. Autonomous interval choice, account rotation, audio and public streaming were outside this live test.

### Temporary video uploads

With video enabled, a permitted database API key can upload one MP4 or WebM of up to 128 MiB to `POST /v1/files` with `purpose=astra_video`. Send the file's real MIME type. Use the same API key and worker host for upload, inference and deletion. A proxy or client can impose a smaller limit. Inline video data URLs retain the 16 MiB cap.

```bash
file_id=$(curl -fsS "$BASE_URL/v1/files" \
  -H "Authorization: Bearer $API_KEY" \
  -F 'purpose=astra_video' -F 'file=@clip.mp4;type=video/mp4' | jq -er '.id')

curl -fsS "$BASE_URL/v1/responses" \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d "$(jq -n --arg id "$file_id" '{model:"cx/gpt-6.3-astra", store:false, input:[{role:"user",content:[{type:"input_video",file_id:$id},{type:"input_text",text:"Describe the clip."}]}]}')"

curl -fsS -X DELETE "$BASE_URL/v1/files/$file_id" -H "Authorization: Bearer $API_KEY"
```

For Chat Completions, use `{"type":"file","file":{"file_id":"<returned id>"}}` in the user message's content array. Responses also accepts `input_file` and `input_video_reference` with a local `file_id`. Only `file-av-` references issued by the same worker can resolve. An ordinary Files ID or provider file ID cannot act as a local Astra video. The source is excluded from provider replay; the model receives only the sampled evidence.

`GET /v1/files/{id}` returns metadata with a generic filename and `expires_at` in Unix seconds. A successful upload verifies container signature; full decoding, stream validation and audio permissions are checked on use. The owner can reuse the reference sequentially for 15 minutes from creation. Temporary videos are absent from the persistent file listing and content download. Deleted, expired and foreign IDs return 404 for authorized callers. Worker restarts and policy revision changes invalidate references. Deleting an active source invalidates further reads and publication. A live stream may already have emitted provisional text.

### Request controls in the local implementation

Both POST routes accept `video_coverage` alongside the single inline video:

| Value        | Required input                                        | Result                                           |
| ------------ | ----------------------------------------------------- | ------------------------------------------------ |
| `overview`   | Omit `video_interval`                                 | Sample the clip, disclosing gaps.                |
| `interval`   | `video_interval` with integer `start_ms` and `end_ms` | Sample the selected half-open span.              |
| `exhaustive` | No extra input                                        | HTTP 422: sampling cannot guarantee every frame. |

Omitting `video_coverage` selects interval mode when a valid interval is supplied, otherwise overview. Contradictory or malformed options return 400. Prompt wording never selects or rejects a mode. These fields are local controls and do not reach the provider. `reasoning.effort` takes precedence over `reasoning_effort`; the selected account and API key policies still constrain the effective effort and `service_tier` on every inference.

The admission object owns a single-use private reservation. Its publication context keeps the ephemeral key session until the final authorization check and releases it on completion, failure or cancellation. Non-Astra requests run the deferred video guardrail once per resolved attempt without rerunning unrelated hooks.

## Overview and evidence

Require `video_view` for every Codex OAuth GPT-6.3 Astra video request. Astra perceives sampled images and sound directly, not the original container. Delivery does not prove comprehension.

The [gateway experiment](./CODEX_ASTRA_PARITY.md#cli-free-integration--live-gateway-experiment-2026-12-30) on `/v1/responses` rejected `video_read` (400) on one connection. Forced `read_clip_window` selected the prompted `[1,3)`; stateless replay with two caller-extracted PNGs returned green then blue (306 + 222 tokens). This silent MP4 validates neither `video_view`, autonomy, audio, WebM nor account affinity. Everything below is proposed.

## Goals and non-goals

Support one MP4/WebM on Responses and Chat Completions, JSON or SSE. No CLI, desktop, private connector, provider upload, transcription, description bridge or substitute model. Preserve non-video and public OpenAI behavior.

## Key Decisions

1. Reserve at ingress, even when disabled. Fail closed.
2. Force one visual read; allow three autonomous refinements.
3. Bind every physical send to one authenticated owner.
4. Publish only after verifying delivered samples and terminal state.

## Proposed design

```mermaid
flowchart TD
  A[Authenticate and detect attachments] --> B[Resolve target before video bridge]
  B -->|Other target| C[Existing policy]
  B -->|Codex Astra| D[Pin OAuth owner and probe clip]
  D --> E[Force video_view]
  E --> F[Validate call and reserve budget]
  F --> G[Decode selected window in isolated worker]
  G --> H[Replay actual media with auto choice]
  H -->|Another call| F
  H -->|Candidate answer| I[Check evidence and ownership]
  I --> J[Publish one JSON or SSE response]
  F -->|Invalid or exhausted| K[Fail and dispose]
  I -->|Incomplete| K
```

### Admission and routing

In `src/app/api/v1/{chat/completions,responses}/route.ts`, detect video during bounded parsing before rejection logs, caches, self-hosted or Bifrost dispatch. Never log raw or malformed bodies. Reference the bounded ingress buffer without copying. After authorization and lease acquisition, transfer selected bytes into a private handle; expose only sanitized metadata to hooks. Preserve authentication, key policy and injection checks. Reserve ambiguous candidates before `handleChat` and pre-call hooks in `src/sse/handlers/chat.ts`; defer `videoBridge.ts` until credential and canonical target resolution.

Use `resolveModelOrError` for configured aliases and prefixes (`cx/`, `codex/`), then `isAstraRequest` and `validateAstraRequest` in `open-sse/executors/codex/astraPolicy.ts` for selectors and eligibility. Recheck after every rewrite or redirect and at `handleChatCore`. Release only proven non-targets. Reject unresolved mixed combos, lost handles and unsupported transports. Disabled POST admission returns 503.

Independently guard inbound `src/app/api/internal/codex-responses-ws/route.ts`, which bypasses `execute`. Apply the same detector and alias resolver before memory, compression, `transformRequest` or forwarding. Return local 426 requiring HTTP/SSE for Astra video or unresolved video candidates regardless of admission state. Preserve non-video traffic.

### Authorization and ownership

Require authenticated database keys (`src/lib/db/apiKeys.ts`); missing authentication returns 401. PR1 adds proposed `grants.ts` under `src/lib/astraVideo/`. Its authority is operator-owned, service-read-only `/etc/omniroute/astra-video.json`: Zod-strict `{revision,bindings:[{keyId,principalId,workspaceId,connectionIds,visual,audio,active}]}`. Require unique persisted key IDs, nonempty IDs and connection lists, explicit booleans. An active binding establishes membership in the caller workspace, never inferred from provider workspace or headers. Deny synthetic environment keys, missing or ambiguous membership and missing grants (403). Check visual permission before probing and audio before soundtrack decoding.

Operators atomically replace the file with increasing revisions. The single host worker rereads it at lease acquisition and every authorization checkpoint, polling every second during inference. Bind leases to revision and workspace across keys. Changes invalidate leases through all gateway sockets; missing, invalid or stale policy blocks admission and cancels work. Recheck live key status alongside policy.

In `handleSingleModelChat`, intersect allowed connections with these grants. Bind each job, call and history to principal, workspace, effective OAuth account, connection and random server nonce. Generate a private session per transaction; ignore caller session/cache overrides. Extend `chatCore.ts` connection fences; preserve `CodexExecutor.buildHeaders` identity and residency rules. Revalidate membership, grants and tuple after refresh, before and after each send and before publication. Revocation cancels work and invalidates history. Disable failover, deduplication, caching and compaction.

### API and media interfaces

Accept one local temporary video reference or an inline `input_video` or `video_url` data URL. Reject paths, remote references, caller tools, stored history, additional clips and encrypted or ambiguous streams. Probe H.264/AAC MP4 or VP8/VP9/Opus WebM, including silent variants. Bind the source implicitly. Supply duration, dimensions, timing and track presence to Astra. Validate strict `video_view` arguments:

```ts
const View = z
  .object({
    start_ms: z.number().int().nonnegative(),
    end_ms: z.number().int().positive(),
    fps: z.enum(["1", "2", "4", "8"]),
    short_side: z.enum(["256", "512", "768"]),
  })
  .strict();
```

Require `start_ms < end_ms <= duration_ms`. Apply the same integer bounds and reject extra interval keys. Only validated `video_interval:{start_ms,end_ms}` selects targeted mode; otherwise require overview, regardless of prose. Force the first call to match that interval or the full clip at 1 fps, short side 256. For selected spans up to 24 seconds, sample the whole span at 1 fps. Longer spans receive a sparse first read, described below. Follow-ups use contiguous windows requested by the model, bounded by the original span.

### Long-video windows

The source timeline supports up to 300,000 ms. Use absolute millisecond offsets from the first video frame. The initial overview distributes two-second windows evenly between the start and end of the **selected span**, including both ends. It uses three windows through 60 seconds, then adds one per additional started 30 seconds, up to eight. The maximum overview supplies 16 frames and, when authorized, 16 seconds of audio. This leaves a maximum of 48 more frames and 44 seconds of audio across three follow-ups, subject to the replay and wall-clock limits.

Subsequent turns receive the actual sampled intervals, unobserved gaps and remaining budgets. `omniroute_video.windows_ms` retains the order of reads, including overlaps. `gaps_ms` is the complement of their union inside the requested span. A gap may contain an event that the overview missed. For a known moment, send `video_coverage: "interval"` and `video_interval: {"start_ms":242000,"end_ms":244000}` to confine all reads to 04:02–04:04. Requests for exhaustive inspection still return 422.

Partition each window into half-open sampling bins of `1000/fps` ms, clipping the last. Require one distinct delivered frame per bin, nearest its midpoint inside that bin. Use normalized presentation timestamps (PTS), not requested bounds. Honor rotation and variable rates. Missing bins fail. For each window alternate timestamp `input_text` and PNG `input_image` parts; require aligned mono WAV with start offset and duration each within 50 ms unless probing proves no audio track. Require independent qualification of `input_audio.audio_url` in function output on OAuth. Never retry without audio.

### Adaptive loop and final-answer gate

Use `store:false`, `include:["reasoning.encrypted_content"]`, `parallel_tool_calls:false` and `tool_choice:{type:"function",name:"video_view"}`. Require one completed call with fresh `call_id`; reject mixed prose, repeated reads and malformed arguments. Preserve complete ordered output:

```ts
input = [
  ...input,
  ...response.output,
  { type: "function_call_output", call_id: call.call_id, output: mediaParts },
];
```

Repeat the definition with `tool_choice:"auto"` and remaining budgets each turn. Reserve before decoding: four reads, five physical inference sends, 32 frames/read, 64 total, 60 cumulative extracted audio seconds and 90 seconds elapsed. Exhaustion fails without forced conclusions.

Use a single-attempt HTTP branch of `CodexExecutor.execute`: disable WebSocket, redirects, HTTP recovery, SDK/base retries and empty-turn retries. At final fetch, verify transformed media against the private ledger, recheck ownership and atomically debit exact serialized UTF-8 body bytes including replay against 32 MiB cumulative. Transmit those same bytes once. Settle reported usage once per nonce/send index even on later failure or disconnect; flag unknown usage for reconciliation. Public totals sum settled turns without billing again.

Count only PTS and audio acknowledged by a matching completed continuation. Require the initial sampling plan and every subsequent window satisfied, no pending calls and a completed Astra message. Reject exhaustive demands beyond sampling. Report sampled windows, PTS and unsampled window gaps relative to the selected span; never equate sparse coverage with continuous inspection.

### Streaming and errors

For `stream:true` the Responses and Chat Completions routes send only SSE comments during preparation, reasoning and tool calls. After a validated `video_view` replay, the gateway can stream `response.output_text.delta` from an in-progress assistant message explicitly marked `phase: final_answer`. The response must already be bound to the selected model and a fresh response ID. The gateway validates the item and content position and rechecks the connection, policy, worker and key before forwarding each fragment, including after waiting for a slow reader. Private tool arguments, media and reasoning are never forwarded as events. Streams with no usable phase or deltas use the validated final snapshot. Non-streaming JSON waits for final validation.

The publisher creates a single public identity and, for Responses, a continuous event sequence. Already delivered text is provisional: a later failure cannot retract it. A mismatch, truncated response or permission loss after the first fragment terminates the stream with a sanitized `response.failed` or Chat error, without a success marker. Only a matching, authorized final snapshot publishes usage, `omniroute_video` and completion. Disconnect cancels the provider read and releases the session and worker. Usage includes only turns for which the provider returned accounting data.

Use sanitized `buildErrorBody`: 400 invalid input, 413 size, 415 codec, 422 unsupported audio or insufficient coverage, 429 capacity, 502 malformed turn, 503 unavailable, 504 deadline. Preserve upstream auth and throttling errors. After SSE starts emit one terminal error without success.

## Data, security and privacy

No database migration. Inline media and reasoning are request-local. Explicit temporary uploads remain only in anonymous files owned by the worker until deletion, expiry or invalidation. Exclude identifiers, payloads and decoder stderr from telemetry.

The audited Ubuntu ARM64 VPS lacked FFmpeg and ffprobe. Operations provisions pinned patched binaries and one unprivileged systemd worker per host. Require a gateway-group Unix socket (0660), peer credential checks, private quota-limited scratch, no network, external references or shell. Set `MemoryMax=1152M`, `CPUQuota=200%`, `KillMode=control-group`. Limit sources to 16 MiB inline or 128 MiB by temporary reference, 300 seconds, 1080p and 60 fps or stricter ingress limits.

Before retaining attachments beyond ingress, acquire a nonqueued worker lease across gateway processes (one per workspace, two per host). Hold through inference and disposal, not just decoding. Tie leases to socket lifetime and worker generation. On restart abort old transactions, kill children and purge scratch before reopening. Probe codecs independently; worker failure disables video only.

## Alternatives

1. Caller-managed extraction reproduces the experiment but cannot guarantee delivery for unmodified clients.
2. Hosted `video_read` simplifies orchestration but failed on tested OAuth; public API credentials would change billing and identity.

## Observability, rollout and rollback

Measure low-cardinality outcomes, reads, coverage, replay bytes, decode latency, time to first content, total usage and cleanup failures. Start disabled; qualify synthetic fixtures offline, then consented canaries at 1%, 10% and 100% of eligible tenants. Require zero owner violations or premature answers and p95 completion under 75 seconds over 100 requests per stage. On violation, disable admission, cancel jobs, purge state and return 503; retain the bridge exclusion.

## Risks and open questions

| Severity | Risk                           | Mitigation                                                        |
| -------- | ------------------------------ | ----------------------------------------------------------------- |
| Critical | Cross-account media disclosure | Fence each dispatch; race refresh against revocation in tests.    |
| High     | Decoder exhaustion             | Isolate workers and enforce hard resource ceilings.               |
| High     | Missed transient events        | Refine sampling and disclose gaps; never claim complete coverage. |

Autonomous follow-up reads and sustained ARM64 load at the proposed limits still require qualification before general availability.

## References

[Gateway and deployment audit](./CODEX_ASTRA_PARITY.md) · [Public Responses video contract](https://developers.openai.com/api/docs/guides/tools-video-understanding) · `tests/unit/codex-video-read-22723.test.ts` (serialization, not inference).

## PR Plan

| Title                                | Depends on | Files and changes                                                                                                                                                                                                                                                        | Tests                                                                                                                                                                                                                                                                  |
| ------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Reserve ingress and define grants | None       | `src/app/api/v1/{chat/completions,responses}/route.ts`, `src/sse/handlers/chat.ts`, `src/lib/guardrails/videoBridge.ts`: isolate attachments; add proposed `grants.ts` under `src/lib/astraVideo/` and inbound `src/app/api/internal/codex-responses-ws/route.ts` guard. | proposed `astra-policy.test.ts` under `tests/integration/`: aliases, redirects, active diversions, early rejection, disabled admission, zero leaks, 6.2/public controls, environment and duplicate keys; WS direct/alias on/off: 426, zero sends, non-video unchanged. |
| 2. Deploy bounded worker             | 1          | proposed `worker.ts` under `src/lib/astraVideo/`, `deploy/systemd/astra-video.service`: policy reload, workspace leases, sandbox and PTS sampling.                                                                                                                       | proposed `astra-worker.test.ts` under `tests/integration/`: MP4/WebM, variable rates, absent bins, missing binaries, two keys sharing one workspace, cross-process revocation during inference, saturation and restart.                                                |
| 3. Fence adaptive replay             | 1, 2       | `open-sse/handlers/chatCore.ts`, proposed `loop.ts` under `open-sse/services/astraVideo/`, `open-sse/executors/{codex,base}.ts`: permissions, physical sends and accounting.                                                                                             | proposed `astra-loop.test.ts` under `tests/integration/`: shared session/connection across principals, missing consent, revocation, refresh drift, 429, modified-body recovery blocked, cancel after billing, 60-second audiovisual refinement.                        |
| 4. Gate public output                | 3          | Both POST routes and proposed `astraPublisher.ts` under `src/sse/handlers/chat/`: replace wrappers, publish coverage and metrics.                                                                                                                                        | proposed `astra-gateway.test.ts` under `tests/integration/`: both real POST handlers against slow mocked SSE beyond startup threshold; assert raw bytes, fragmented calls, late failure, disconnect cleanup, reversed visuals and independent audio cues.              |
