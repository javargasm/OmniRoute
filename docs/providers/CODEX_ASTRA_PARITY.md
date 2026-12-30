---
title: "Codex client parity: GPT-6.3 Astra"
version: 3.8.56
lastUpdated: 2026-12-30
---

# Codex client parity: GPT-6.3 Astra

## Local implementation status

The audit and backlog below describe baseline `19951f20d879`. The following changes are local only. The deployed server is unchanged.

- **C1 — Versions:** Docker and the offline fallback now use stable Codex `0.180.0`. The desktop wrapper and bundled prerelease remain distinct. The local CLI smoke check covered Darwin ARM64, not the Linux image.
- **C2 — Astra:** The picker uses live Codex discovery. Only fixed efforts through `max` and account-supported Fast are eligible. `ultra` and `persistent` are not fixed wire efforts. Astra still requires OAuth Responses, not the generic app-server adapter.
- **C3 — Ordered input:** The app-server adapter preserves interleaved text, images and standalone audio for eligible models. Audio requires connection-specific capability evidence; file IDs also require authorization. This does not enable video soundtracks.
- **C4 — Sessions:** Local HTTP and WebSocket contracts cover continuation, known account changes, cancellation and errors. Compact and cancel use HTTP. Mocked transport behavior does not establish live negotiation parity.

[Video PR1–4](./ASTRA_VIDEO_VIEW.md) add a local, **disabled-by-default** `video_view` flow. It requires an operator policy, a separate worker and FFmpeg tooling as described in the [deployment guide](../../deploy/systemd/ASTRA_VIDEO.md). Soundtracks require explicit audio permission and a compatible selected connection; see [soundtrack policy](../../deploy/systemd/ASTRA_VIDEO.md#synchronized-soundtracks). Two silent MP4 fixtures passed [direct OAuth staging validation](./ASTRA_VIDEO_VIEW.md#direct-oauth-staging-validation) on one connection.

Local audit, 2026-12-30. Baseline: `release/v3.8.56`, `19951f20d8793bed9c32cec9bd99333c5ef89d10`. Implementation backlog only. The target is observable request and response compatibility, including errors and media fidelity. Keep account, session, credentials and client identity scoped to their actual owners.

## Reference artifacts

| Artifact                                                 | Version             | SHA-256 of inspected bytes                                         |
| -------------------------------------------------------- | ------------------- | ------------------------------------------------------------------ |
| `@openai/codex`, Darwin arm64 executable                 | `0.180.0`           | `80203a1d83c9e8ec14ae4089f33adc3cd0d9df1007498cb129f14b2fe811316c` |
| Codex.app, `codex-cli/CodexCLI.app/Contents/MacOS/codex` | `0.180.0-alpha.5.1` | `f1216cc853fff4bb8a82febef6aa2b6f5569741df1d35fd69c778127b9e1e268` |
| Codex.app, `Contents/Resources/app.asar`                 | `26.1218.102019`    | `ae9f7458936080367bfb1f6f1f371cf8651557f06545f0c1fd0e5c03086eb5f9` |

Keep the desktop build, bundled CLI and npm release separate. The app wrapper is not the Mach-O executable. REA 7.2.0 examined both binaries and the Electron archive. All byte offsets below are file offsets for these hashes only.

## Finding: native video is a model-directed tool

[OpenAI's native video guide](https://developers.openai.com/api/docs/guides/tools-video-understanding) explicitly identifies `gpt-6.3-astra` and the Responses API. The contract is `video_read` plus `input_video_reference`. Looking only for `input_video`, an MP4 flag or `video` in `input_modalities` misses it. Public OpenAI Responses, the Codex OAuth backend, the desktop ChatGPT composer and the local app-server have distinct contracts. Public API support is documented; The tested Codex OAuth route rejected the tool in both modes.

### Live Codex OAuth check — 2026-12-30 UTC

The bundled CLI reported an active ChatGPT login. Direct HTTPS requests used that account at `https://chatgpt.com/backend-api/codex/responses`, model `gpt-6.3-astra`, low effort, streaming, `store:false`. This is a separate run from the isolated mock tests below.

| Probe                                                           | Result                                                                                                                |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Text control without tools                                      | HTTP 200, `response.completed`, model `gpt-6.3-astra`, answer `OK`, 21 total tokens.                                  |
| `video_read` client with `input_video_reference` and `video_id` | HTTP 400, `Unsupported tool type: video_read`. No metadata or read call.                                              |
| `video_read` server with a synthetic `file_id`                  | HTTP 400, `Unsupported tool type: video_read`. No upload; actual hosted-file access remains untested.                 |
| OmniRoute `CodexExecutor.execute`, client mode                  | Verified outbound tool and reference at fetch. One upstream request, same HTTP 400 and detail. Executor returned 400. |

The executor probe used an isolated DB, an injected matching model catalog and test credentials until the final HTTPS boundary, where the session and test client identity were applied. It did not traverse the deployed gateway. The synthetic silent H.264 clip (4 s, 384×256, 2 fps) stayed local. No frames were requested or sent. This establishes tool rejection for the tested account and HTTP route only. It does not measure visual understanding, public API access, desktop ChatGPT file upload or other account rollouts. Keep V1 open; do not silently replace native reads with a transcript or retry an identical rejected request.

### Desktop test with Charles and Proxifier — 2026-12-30, 10:50:31–10:51:12 UTC

The matching Codex session identified `gpt-6.3-astra`. Its initial user message mentioned the MP4 by local path in `input_text`. The tool search returned no `video_read`. This turn used a third integration: Codex Apps Video Understanding (`connector_openai_video_tool`, installed `video-tool` 0.3.6).

1. `mcp__codex_apps__video_understanding_get_metadata` attempted to upload the local path twice. Both attempts failed during blob connection after 10391 ms and 10472 ms respectively. No `source_ref` was obtained. The conditional `mcp__codex_apps__video_understanding_video_view` call was never reached. Its planned parameters were `start:0`, `end:4`, `fps:2`, `resolution:256`, `modalities:["frames"]`.
2. The plugin instructions specify reusing a returned `source_ref` across windows, or using an existing uploaded `sediment://file_…` pointer directly. Neither successful path was observed here.
3. FFmpeg extracted eight frames locally. FFprobe supplied timestamps, and `view_image` produced eight PNG `input_image` parts with original detail. Result: 903 then 460, transition at 2.00 s. The answer validates this fallback only.

Charles recorded five HTTP 503 CONNECT failures to each of `sdmntpreastus.oaiusercontent.com` and `sdmntprsoutheastus3.oaiusercontent.com`, all with `Socket: Network is down (connect failed)`. ChatGPT CONNECTs returned 200. These are tunnel statuses; HTTPS paths, request bodies and backend upload status were not visible. The system resolver returned `0.0.0.77` and `0.0.0.78` for IPv4 at diagnosis, consistent with synthetic proxy DNS. The exact failing rule remains unverified.

### Desktop retest — 2026-12-30, 11:04:21–11:04:38 UTC

**Confirmed: the Codex Apps connector completed both operations.** After the DNS exclusions, the same silent test clip was attached in a new `gpt-6.3-astra` turn. Charles showed a successful CONNECT to `sdmntpreastus3.oaiusercontent.com` and successful ChatGPT tunnels. HTTPS payloads remained opaque. The operation names, arguments and results below come from the matching local Codex session, not decrypted HTTP traffic.

| Operation                                         | Observed result                                                                                                                                                                                                              |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_metadata` with local path                    | 2.035 s. Returned `duration_seconds:4`, `width:384`, `height:256`, `source_fps:2`, `has_audio:false` and an opaque `sediment://` reference.                                                                                  |
| `video_view` with the exact returned `source_ref` | 0.695 s. Requested `start:0`, `end:4`, `fps:2`, `resolution:256`, `modalities:["frames"]`. Returned `frame_count:8`, `timestamp_basis:research_fps_grid`, `audio_status:not_requested`, `next_cursor:null`.                  |
| Model input and answer                            | Eight timestamped PNG `input_image` parts at 0, 0.5, 1, 1.5, 2, 2.5, 3 and 3.5 seconds. Correct switch from 903 to 460 on frame five at 2 s. No local decoder fallback or Responses `video_read` call appeared in this turn. |

- [ ] **V5: Desktop connector parity.** Discover authorized connector availability separately from Responses capability. Reuse the opaque reference within its owner scope, preserve timestamp/image order and verify actual returned frames. Exercise audio, pagination, expiry and denied uploads before claiming full coverage. The WebSocket probe below establishes connector access through the OmniRoute client. Local upload and gateway integration remain open.

### Video Understanding transport — REA and live app-server validation

**Verified integration boundary:** Codex app-server JSON-RPC can discover and call the authorized `codex_apps` connector without starting a model turn. This works independently of the HTTP Responses rejection above. These probes used the installed CLI over stdio with its existing ChatGPT login. The subsequent WebSocket test used the same account and the production OmniRoute client.

#### Package and host responsibilities

REA 7.2.0 `inspect-artifact` found a nine-file plugin tree (REA directory digest `1d1161495eee98c43ba951c84f01d12a3fc7669b79dec19ab237962a659a9db7`). The manifest declares version `0.3.6`, proprietary license and `publicationPolicy: "INTERNAL_ONLY"`. `.app.json` requires `connector_openai_video_tool`. The README describes the remote Sheep MCP pack and a workspace feature gate. The local package supplies discovery metadata, skill instructions, assets and tests. Installing it alone does not grant service access. Keep the official plugin under its existing host and permissions.

REA `inspect-macho` matched the local 0.180.0 daemon to the npm executable by SHA-256. Cross-checks with `inspect-file-strings`, `nm` and bounded ARM64 disassembly:

- `codex_apps_mcp_server_config` at `0x1081874f8` references URL suffixes at file offsets `227600593` and `227600606`, including `/ps/mcp`. This links the MCP configuration to a separate remote service. The executable contains Streamable HTTP client code. The successful turn's `rmcp::service` log identifies `codex_apps`, `plugin-runtime` version `0.1.0` and MCP protocol `2026-07-28`. The local status RPC's stdio transport does not establish the remote HTTP framing.
- The Rust symbol `declared_openai_file_input_param_names` at `0x10827be7c`, upload callsites, and `/files`, `/files/`, `/uploaded` near `codex-api/src/files.rs` (offsets `227422796–227422837`) support a host-managed file transfer. Charles observed the blob tunnel only. The exact upstream URL, request headers, upload method and ordering remain unverified. Treat these literals as diagnostic evidence, never as a public API contract.

#### Reproduced calls

1. Start `codex app-server --stdio`. Send `initialize` with `capabilities.experimentalApi:true`, then `initialized`. Use `thread/start` with `ephemeral:true` and `sandbox:"read-only"`. Retain the returned thread ID in the same authorized session.
2. Call `mcpServerStatus/list` with `threadId`, `serverName:"codex_apps"`, `connectorId:"connector_openai_video_tool"`, `detail:"full"`. Follow `nextCursor` when present. The two probes both returned four tools. Select the advertised dotted name, not the model-facing `mcp__codex_apps__…` alias.
3. Call `mcpServer/tool/call` with that `threadId`, `server:"codex_apps"`, `tool` and `arguments`. Check RPC errors, `isError`, `structuredContent` and ordered `content` blocks independently. No `turn/start`, personal media upload or model inference was needed for the service checks below.

| RPC tool                                    | Verified evidence                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `video_understanding.video_tool_info`       | Empty arguments. `isError:false`, `ready:true`, `video_processing:ready`; advertised mock media, metadata and view.                                                                                                                                                                                                                                                                                                                                            |
| `video_understanding.video_tool_mock_media` | Empty arguments. `isError:false`; one text block, two PNG image blocks and one WAV audio block, in order. This tests media transport, not decoding a real soundtrack.                                                                                                                                                                                                                                                                                          |
| `video_understanding.get_metadata`          | Live RPC discovery advertises `path` as a string with `openai/fileParams:["path"]`. The cached upstream schema requires an object under `path` containing `file_id` and `download_url`, with optional `file_name`, `mime_type`, `sha256`. The desktop turn handled the local path. Direct tool RPC rejected that string.                                                                                                                                       |
| `video_understanding.video_view`            | Required `source_ref`. The earlier desktop turn verified eight PNGs. Advertised MP4/WebM, inclusive `start` default 0, exclusive `end` within 10800 seconds, default window up to 10 minutes subject to sample limits. `fps` in (0, 60], default 1. `resolution` defaults to 360, accepts short side or width/height each 16–2048. Unique modalities `frames` and/or `audio`; empty list for metadata. Cursor length 1–96; keep the other arguments unchanged. |

### WebSocket validation — 2026-12-30

Ran `CodexAppServerClient` (`open-sse/executors/codex/appServerClient.ts`) with `getCodexAppServerWebsocketTransport()` from `open-sse/executors/codex.ts` and the real `wreq-js` dependency. Codex 0.180.0 listened on loopback with an ephemeral capability token. Both isolated servers rejected an invalid bearer with HTTP 401, accepted the correct token, and closed their listening sockets after the probes. Used `initialize`, `initialized` and a read-only ephemeral `thread/start`. No model turn or deployed OmniRoute HTTP route was involved.

| Probe                                                                     | Observed result                                                                                                                                                                            |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Discovery and service checks                                              | Four tools; `video_tool_info` ready, `video_tool_mock_media` returned text, two PNGs and a WAV.                                                                                            |
| `get_metadata` with the local synthetic MP4 path                          | Tool returned `isError:true`, `Parameters failed connector schema validation: path [type]: Expected type ['object'], got str`. The direct RPC did not perform the desktop path conversion. |
| `video_view` with `modalities:[]`                                         | Reused the same account's opaque reference from the earlier desktop test in a fresh thread. 694 ms; 384×256, 4 s, 2 fps, no audio. No fresh upload.                                        |
| `video_view` with `modalities:["frames"]`, `[0,4)`, 2 fps, resolution 256 | 773 ms; eight PNGs, no next cursor. Decoded returned pixels independently: 903 at 0, 0.5, 1, 1.5 s; 460 at 2, 2.5, 3, 3.5 s. All eight timestamps and numbers matched the source.          |

Treat `isError` as a failure even when WebSocket and JSON-RPC succeeded. For new local uploads, establish a supported host-managed flow before accepting a path. The test reused a known synthetic fixture reference; production must receive references through an authorized caller or upload flow and must never scan session logs.

### How `openai/fileParams` changes the call

**Two schemas, two execution paths.** The connector marks `path` in `_meta["openai/fileParams"]`. Codex prepares an agent-facing declaration that accepts a local path. The separate execution helper uploads the selected file and builds an object for the remote tool. The connector's metadata response supplies a reusable `source_ref` when available. A local path, a remote `path` descriptor and a `source_ref` are three different values.

| Stage                    | Verified contract or behavior                                                                                                                                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Model-facing declaration | `get_metadata({path: string})` expects an absolute local path. Model tool discovery and app-server status both exposed the string form. The declaration describes what the host can prepare.                                                                                                     |
| Host file handling       | The compiled helper has checks for ChatGPT authentication, a single selected environment, sandboxed file streaming, file type and size. In these builds, the local comparison admits sizes up to 536870912 bytes (512 MiB); service or proxy limits may be lower. No large upload was attempted. |
| Remote `get_metadata`    | Cached schema requires `path` to be an object with `file_id` and `download_url`; optional `file_name`, `mime_type` and `sha256`. Extra keys are disallowed. The optional digest is 64 lowercase hexadecimal characters. The schema does not prove a digest was sent.                             |
| Remote result            | `duration_seconds`, `width`, `height`, `source_fps` and `has_audio` are required. `source_ref` is nullable and optional. Only reuse an actual returned reference for `video_view`. Do not create one from a local filename, file URL or library ID.                                              |

#### Binary evidence and limits

REA 7.2.0 `inspect-macho`, `inspect-macho-function-starts` and bounded `inspect-file-strings` windows were cross-checked against direct ARM64 branch targets and literal references. The following are **unslid virtual addresses** in the two arm64 artifacts above (`__TEXT` base `0x100000000`). Only the first row names a symbol; the other rows describe observed behavior at function boundaries. Optimized Rust can inline code and route calls indirectly.

| Role                                                                                           | npm / daemon 0.180.0 | Desktop CLI 0.180.0-alpha.5.1 |
| ---------------------------------------------------------------------------------------------- | -------------------- | ----------------------------- |
| `declared_openai_file_input_param_names` in the daemon; matching 17-byte key lookup in desktop | `0x10827be7c`        | `0x108257d7c`                 |
| Schema preparation with the absolute-path description                                          | `0x108274214`        | `0x108250114`                 |
| MCP execution caller with two direct calls to the file helper                                  | `0x10520d500`        | `0x1051eeb40`                 |
| File checks and descriptor construction                                                        | `0x105383440`        | `0x1053797c0`                 |
| File creation, blob handling and finalization                                                  | `0x1051f7e6c`        | `0x1051d3fa8`                 |

- Declaration: daemon `McpServerView::prepare_tools_for_model` calls the schema helper at `0x108347dec`. That helper calls the key reader at `0x108274548`. The reader references `openai/fileParams` at file offset 246309288; the desktop literal is at 246137208.
- Execution: daemon direct call sites `0x1052106c4` and `0x105211e00` reach the same file helper. Its `0x10538360c` branch calls the uploader. Desktop equivalents are `0x1051f1d04`, `0x1051f3440` and `0x10537998c`. These are call sites, not a requirement to upload twice.
- The daemon helper references `path … is not a file`, the oversized-file error and `download_url`, `file_name`, `mime_type`. The stores at `0x105383e70–0x105383e84` assemble `file_id`. The uploader contains `use_case` with `codex`, `/files`, `/files/{id}/uploaded` format fragments and an explicit `missing download_url` error. These are static observations, not a captured HTTP payload or an API for third-party use.
- Direct RPC: the 0.180.0 experimental `McpServerToolCallParams` requires `server`, `threadId` and `tool`; `_meta` and `arguments` are untyped and `environmentId` scopes registration. No dedicated file-parameter conversion method was found in the generated request union. `thread/attachment/add` describes thread attachment identity and payload, not a provider upload contract. The direct WebSocket failure above establishes that a string was not converted for the tested request. Static references alone cannot rule out other runtime branches.

### Authenticated turn and headless deployment check — 2026-12-30

**Passed on macOS with standalone npm CLI 0.180.0.** The test launched the npm package's arm64 executable directly, without invoking the desktop UI. It used the existing authorized ChatGPT profile and connector. A fresh profile without that entitlement remains untested. OmniRoute's `CodexAppServerClient` and `wreq-js` connected to a disposable authenticated loopback WebSocket. No deployed API request was made.

1. A new silent H.264 fixture (320×240, 3 seconds, 2 fps) contained three randomly ordered solid colors. Only the fixture was placed in the test thread's working directory. `thread/start` used an ephemeral read-only thread, on-request approvals, `gpt-6.3-astra` and no model fallback. Discovery listed four tools.
2. `turn/start` with low effort asked the agent to use only `video_understanding.get_metadata` with the authorized local path. This was a text instruction, not an enforced tool allowlist. A completed `mcpToolCall` contained a `sediment://file_…` reference. The matching `turn/completed` event arrived about 17.88 seconds after the start acknowledgment. The final agent message also contained a reference.
3. The probe used the final-message reference for `video_view` on the same thread. It did not compare the two reference strings. The tool returned the expected dimensions, duration and six frames in about 810 ms. Pixel checks yielded blue at 0 and 0.5 s, red at 1 and 1.5 s, green at 2 and 2.5 s. FFmpeg generated the fixture and independently decoded returned images. The test server closed and its port was verified closed.

**Production design:** consume the result of the matching successful `mcpToolCall`, validate its owner, thread, tool and reference, and reject missing or mismatched results. Do not trust a reference in model prose. An agent turn consumes inference quota and may choose a different action. Require explicit upload authorization, a dedicated isolated workspace, constrained tools and account affinity. Keep the direct RPC string-path failure as a negative control.

**Ubuntu ARM64:** the production deployment is a standalone systemd service at the audited baseline, Node 22.24.0. No Codex executable on the SSH user's PATH, bundled npm CLI, running Codex process or default CLI login file was observed. FFmpeg was absent from PATH. The npm registry lists a Linux ARM64 package for this CLI version. Deployment of a headless worker would require a separately authorized Codex runtime with the video connector, or an existing remote worker with secure file handoff. Desktop software is unnecessary for the tested client protocol. A local path must exist on the worker that performs the upload.

A temporary Linux loopback echo server verified bearer transmission and four JSON-RPC round trips using the deployed `wreq-js` and an identical `appServerClient.ts` from staging (SHA-256 `14c437331029d6f84159e03a9c686b52034fa80d695ce1e22e444d59f9b252b6`). This is transport evidence only. No CLI was installed or credentials transferred; the service stayed active and readiness returned HTTP 200. The live Linux connector test remains pending. `open-sse/executors/codex/astraPolicy.ts:97` gates Astra on the app-server path, so this client-level success does not enable gateway routing.

**V5 implementation boundary:** `open-sse/executors/codex-app-server.ts:662–695` already initializes an app-server thread over WebSocket. Preserve the distinction between direct connector RPC and host-managed file upload. Keep Astra inference routing independent. Only accept an explicitly selected file available on the authorized app-server host, or an existing owner-scoped opaque reference. Never resolve arbitrary client-provided filesystem paths, forward signed URLs to the model, log raw media, or move references between accounts. Treat missing connector access, required approval, upload failure and empty media as separate results. Test real audio and pagination separately.

### CLI-free integration — live gateway experiment, 2026-12-30

**Verified with the deployed OAuth provider:** a caller can implement on-demand visual reads with a regular function and multimodal `function_call_output`. The test used `/v1/responses`, `cx/gpt-6.3-astra`, low effort, `stream:false`, `store:false`. A disposable caller used FFmpeg outside the VPS to extract timestamped PNGs from a new silent three-second MP4. No Codex CLI, remote video plugin, native file upload or shared desktop login was used. The gateway received only synthetic inputs. No per-account IDs or credentials are retained here.

| Request                                                              | Observed result                                                                                                                                                                                             |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control: one labeled image per second                                | HTTP 200. Correct order: yellow, green, blue. 115 reported tokens.                                                                                                                                          |
| Explicit `video_read`, `execution:client`, `input_video_reference`   | HTTP 400 `Unsupported tool type: video_read` on the same selected connection as the control. The test only covers that selection.                                                                           |
| Standard strict function named `read_clip_window` in the test caller | HTTP 200 `function_call`, 306 reported tokens. The prompt specified the last two seconds and the caller forced that function. Astra supplied `start:1`, `end:3`. This does not test autonomous tool choice. |
| Stateless continuation with two images                               | HTTP 200 `message`, 222 reported tokens. Correct green then blue. The two requests in this loop reported the same selected connection ID.                                                                   |

**Reproduction contract:** provide integer bounds, reject out-of-range, reversed or extra arguments, validate tool name and correlate the returned `call_id`. Append the full previous output to the original input, then a `function_call_output` carrying an ordered array of alternating `input_text` timestamps and `input_image` data URLs. Repeat the tool definition and switch tool choice to auto. The caller used the same session ID for both legs and requested encrypted reasoning inclusion. Only the requested frames crossed the network in the two-leg test. The example function is caller-defined; OmniRoute does not currently implement it as a built-in tool.

**Deployment choices:**

- Caller-managed extraction works today with compatible clients. The VPS needs neither a CLI process nor media binaries for this mode. Clients must own the original media and fulfill the tool call.
- For transparent MP4 support, add an opt-in bounded media worker or server-side loop. Existing `src/lib/guardrails/videoBridge.ts:194–205,330–377` runs before account selection and substitutes descriptions. It does not return timestamped images as function output. `src/lib/guardrails/videoBridgeRuntime.ts:185–190` probes FFmpeg and ffprobe; both were absent on the standalone VPS. Do not silently enable this conversion or rename it as the provider's native capability.
- The installed plugin with `publicationPolicy: "INTERNAL_ONLY"` and its cached tool schemas establish no independent public connector API for arbitrary OAuth accounts. Keep hosted public Responses support behind separately verified provider credentials. No direct calls to private connector endpoints were attempted.

**Multitenancy gate:** the snapshot had 10 Codex OAuth connections, 6 enabled. A single matching pair of response headers is not an affinity guarantee across retries or accounts. Reuse the existing allowed-connection checks in `src/sse/handlers/chat.ts:2424–2478` and effective account identity after refresh/dispatch. Scope each clip, pending call, cached frame and continuation by authenticated caller, workspace, connection and session. Reject untrusted paths and arbitrary URLs. Never silently move media, provider references or reasoning history to another account. If the owner becomes unavailable, fail closed or restart with explicit authorization and fresh history. Test mismatched callers, account rotation, parallel requests, output size caps, expiration, cancellation, streaming, real audio and loop limits before rollout.

### Hosted file — server execution

Upload the original through OpenAI Files with `purpose=user_data` using the same authorized project. Use the returned upstream ID. Minimal shape tested locally with a placeholder ID:

```json
{
  "model": "gpt-6.3-astra",
  "store": false,
  "include": ["reasoning.encrypted_content"],
  "tools": [{ "type": "video_read", "execution": "server" }],
  "input": [
    {
      "type": "message",
      "role": "user",
      "content": [
        { "type": "input_video_reference", "execution": "server", "file_id": "file-test" },
        { "type": "input_text", "text": "what time?" }
      ]
    }
  ]
}
```

Hosted execution returns calls, results and answer together. Pair `video_read_call` and `video_read_call_output` by `call_id`. Inspect actual frame timestamps and audio start; partial modalities, missing output and diagnostic strings limit what was observed. Retain the file for follow-ups under the owner's retention policy. `src/app/api/v1/files/route.ts:108–158` accepts up to 512 MiB and calls the local DB's `createFile`. That endpoint alone creates no upstream file. Never equate local IDs with provider IDs or send files to another account on failover.

### Caller-managed file — client execution

Change both `execution` fields to `client`, replace `file_id` with an opaque caller-owned `video_id` (the test used `clip`). The caller may fulfill the native tool without uploading the entire source. Preserve calls and outputs in order:

1. For metadata, return `video_metadata_call_output` with matching `call_id`, `execution: client`, and `output` holding `duration_seconds`, `width`, `height`, `source_fps`, `has_audio`.
2. For each completed `video_read_call`, retain `id`, `call_id`, `video_id`, `start_seconds`, `end_seconds`, `modalities`, `frames` and `compression`. Supply one `video_read_call_output` with the same `call_id`, `execution: client`, `status: completed` and `output`. A diagnostic string must omit local paths and decoder internals.
3. `output.frames[]` carries strictly increasing `timestamp_seconds` and inline JPEG/PNG `image_url`. Sample at `frames.fps` over `[start_seconds, min(end_seconds, duration))`; crop in source pixels from top left before resizing to `frames.size`. Keep compression on replay; it is separate from JPEG quality. `output.audio` carries `start_seconds` and inline WAV/M4A `audio_url`, at least 12.5 ms. Omit audio when returning frames from silent media.
4. Stateless: include `reasoning.encrypted_content` from turn one, `store:false`, append the complete response output then results to previous input. Stored Responses, where supported: `previous_response_id` plus only new results. Background requires `store:false` and full history without `previous_response_id`. Finish pending reads before compaction; restore the reference if it falls out of history.
5. Bound original images to 50 MiB each before encoding, audio data URLs to 50 MiB each, all inline URLs including prefixes and replay to **less than 512 MiB**, total decoded audio to 64 MiB. Enforce smaller transport limits first. On `audio_too_large`, start fresh with a summary and requested interval, omitting prior clips and response ID. Count repeated reads and replayed input in usage.

### OmniRoute video tests

The fork already includes `2a7f667d22` ([issue 22723](https://github.com/cheaper-inference/OmniRoute/issues/22723)). `open-sse/executors/codex/tools.ts:264` accepts explicit client/server tool definitions. `open-sse/services/responsesItemId.ts:9–14`, `reasoningInputPolicy.ts:260–284` and `responsesInputSanitizer.ts:61–86` retain narrowly valid `vrc_` IDs. This is a local compatibility rule, not an assertion about every future provider ID.

**6/6 synthetic HTTP serialization checks passed**: hosted initial, client initial and client replay, each with native passthrough enabled and disabled. The latter used Responses-to-Responses translation. Applied the reasoning policy, called `CodexExecutor.execute` with a simulated available Astra catalog and intercepted `fetch`. Verified tool, reference, `store:false`, encrypted reasoning inclusion and replay equality. The replay fixture included metadata, `vrc_123`, `call_123`, `[0,1)`, 1 fps, 96×64 PNG, WAV and `compression:0.05`. Missing matching catalog ID returned HTTP 400 before dispatch. These checks stop at the executor; they do not test ingress, upstream authorization, model output, transport size limits or real playback.

## Native video: trace the surface before choosing a payload

The separate desktop renderer `webview.asar` hashes to `a86afd07a59a80f4f4f2c980f919725d1f862be4206926edbe06f2d278ecbaa1`. Inspecting only `app.asar` misses the video picker. There are separate **ChatGPT conversation**, **Codex app-server** and **Responses** contracts. Acceptance by a picker, successful upload, forwarding by a client and visual understanding by a model are four different checks.

### Desktop findings (static, conditional)

Offsets relative to the named uncompressed member in `webview/assets/async/`. The two source members matched their declared ASAR SHA-256 digests.

| Member and byte                                                                 | Observation                                                                                                                                                                                                                                                                          | Consequence                                                                                                                                               |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `444252.03c650906d.js` 108087–108559, 121046, 128575                            | ChatGPT composer reads `attachments.type`, `image_mime_types`, `accepted_mime_types`, `can_accept_all_mime_types`. With the extra guard clear, `code_interpreter` or `retrieval` selects `video/*` or filters `video/` MIME entries. Another picker branch offers `image/*,video/*`. | Native video selection exists. Check model-specific attachment policy and the selected surface.                                                           |
| `509236.6d399853fc.js` 5502388, 5502965, 5524000–5524750                        | MP4, QuickTime, WebM appear in MIME handling. The file classifier can choose `my_files`, `multimodal` or `ace_upload` based on file and capability.                                                                                                                                  | MIME recognition alone cannot select a wire type.                                                                                                         |
| Same, 5539511, 5548288, 5548447, 5773069                                        | General file creation `POST /files` and streaming processing `/files/process_upload_stream`; reservation alternative `/files/upload_reservations` then `/files/upload_reservations/{reservation_id}/claim_and_finish`.                                                               | Relative paths found in code. Capture the active branch, origin, upload destination, processing status and expiry on the target account.                  |
| `444252.03c650906d.js` 589297; `509236.6d399853fc.js` 5268293, 5271693, 6521133 | Ready-file projection includes `file_id`, optional `library_file_id`, `name`, `mime_type`, `size_bytes`, `processing_status`. HTTP stream and WebSocket code reference `/f/conversation`. A multimodal content check recognizes `video_asset_pointer`.                               | These are separate observations. A live graph from Astra upload to final message remains unverified. Do not synthesize an outbound pointer from a reader. |
| `509236.6d399853fc.js` 15026000–15030000                                        | Specific `CodexRequest` flow reads dimensions with `Image`, creates `/files` with `use_case: codex`, uploads multipart POST or binary PUT, finalizes `/files/{file_id}/uploaded` and constructs `image_asset_pointer`.                                                               | This particular function is image-specific. Never relabel a video as an image.                                                                            |

### Native CLI and app-server findings (executed)

Both Darwin arm64 executables generated experimental v2 `TurnStartParams` via `app-server generate-json-schema --experimental --out <temporary-directory>`. `UserInput` variants: `text`, `image`, `localImage`, `audio`, `localAudio`, `skill`, `mention`. The locally cached Codex discovery record dated 2026-12-30 09:55:44 UTC for `gpt-6.3-astra` listed `text`, `image`, `audio`; a different entitlement or surface may differ.

Isolated each client with a fresh home, local Responses provider and synthetic key. Used a one-second 96×64 H.264/AAC MP4 at 4 fps, its first frame as PNG and its audio as WAV. The loopback receiver sent synthetic `response.created` and `response.completed` SSE events. RPC sequence: `initialize` (experimental API), `initialized`, `thread/start` (ephemeral, read-only), `turn/start` with text before and after the tested part. Client serialization is real. No production inference, personal files or account tokens were used.

| Input in both versions                                           | Observed output                                                                                                                                                                      |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `exec --image` PNG / MP4                                         | PNG becomes `input_image` between text delimiters. MP4 yields `image content omitted because it could not be processed` inside the delimiters. Both CLI processes exit successfully. |
| `turn/start` with `video`, `localVideo`, `input_video` or `file` | JSON-RPC `-32600`, unknown variant, before a model request. This only tests the app-server union.                                                                                    |
| MP4 via `image.url`, `localImage.path`                           | Text omission marker, zero visual parts.                                                                                                                                             |
| MP4 via `audio.url`, `localAudio.path`                           | Text unsupported-format marker. Diagnostic lists wav, mp3, m4a, webm, ogg.                                                                                                           |
| MP4 via `mention`                                                | Surrounding text only in the final user message.                                                                                                                                     |
| WAV via `localAudio.path`                                        | Audio delimiters around `input_audio.audio_url` with a WAV data URL.                                                                                                                 |
| `audio.url` with WAV data URL / `audio.fileId`                   | Ordered `input_text`, `input_audio`, `input_text`; respectively `audio_url` or `file_id` on the middle part.                                                                         |

**P0 native-video acceptance gate:** run a consented official desktop turn with an original silent clip showing two randomly chosen numbers in opposite temporal order in two variants. Use neutral filenames, identical audio and no transcript. Record the surface, model slug, policy, version, upload lifecycle, final message shape and visual answer for both. Compare with an audio-only control and a deliberately invalid video. Keep only sanitized structural fixtures. An HTTP 200 or echoed filename cannot pass. A bridge, screenshot sequence or transcript is not native parity.

## Differential wire results

Stable npm was `0.180.0`; the registry's alpha tag was `0.181.0-alpha.34` (metadata only). `Dockerfile:500` and `src/shared/constants/codexClient.ts:6` both pin `0.177.4`. `open-sse/config/codexClient.ts` supports lookup and override. With the captured client headers both clients produced `Version: 0.180.0` from OmniRoute, dropping the embedded alpha suffix. The isolated video fixture without a caller version used `0.177.4`. Keep release provenance distinct from the backend's numeric compatibility version.

### Reference HTTP from both executables

Executed each binary with a custom loopback Responses endpoint, high effort and no real credentials. Collected 20 POSTs (10 per build). Successful mock responses confirm serialization only. No OAuth traffic was intercepted. The desktop executable was exercised directly and over stdio; no GUI click is implied.

| Boundary    | Observation                                                                                                                                                                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request     | `POST /v1/responses`, JSON, accepts `text/event-stream`, `model:gpt-6.3-astra`, `stream:true`, `store:false`, `tool_choice:auto`, `parallel_tool_calls:false`.                                                                                                                                          |
| Reasoning   | `reasoning:{effort:high,context:all_turns}`, `include:[reasoning.encrypted_content]`, `text:{verbosity:low}`. No explicit summary or top-level instructions in the controls.                                                                                                                            |
| Tools       | First of seven items: developer `additional_tools` with `functions`, `clock`, `collaboration` in this isolated setup. Six following messages. Tool selection varies with environment.                                                                                                                   |
| Session     | Initial control `prompt_cache_key` matched `session-id` and `thread-id`. The request ID differed from the turn ID. Metadata included thread/session/turn/root-turn IDs, originator, installation, window and nested turn metadata. Test resumed and forked sessions separately.                         |
| Negotiation | Controls included `x-openai-internal-codex-responses-lite: true`, `x-codex-beta-features: remote_compaction_v2`, `x-codex-exclude: tools,usage.attribution`, `x-codex-exclude-stream-fields: delta.sequence_number,reasoning.added.encrypted_content`. Compare semantics only on compatible transports. |

### Replay through OmniRoute

Passed each parsed request plus client headers to `CodexExecutor.execute` twice with synthetic credentials, a matching test catalog, mocked HTTP, and the internal native marker set or unset. This isolates the executor from route middleware. Destination observed: `https://chatgpt.com/backend-api/codex/responses`. The separate WebSocket branch builds `response.create` without `stream` or `stream_options` (`open-sse/executors/codex.ts:1060–1098`); compact HTTP removes stream, client metadata and include (`:1497–1504`). These latter branches were inspected in source, not compared live.

| Difference        | Reproduced                                                                                                                                                      | Interpretation                                                                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Content and tools | 40/40 retained all seven items, exact final user content and first tool list.                                                                                   | Includes the client's omission notices; transport equality alone cannot establish video delivery.                                                                       |
| IDs               | 40/40 stripped all seven top-level item IDs.                                                                                                                    | Evaluate specific replay semantics before changing existing sanitizers. Keep malformed-ID protection and valid video call correlation.                                  |
| Metadata          | 40/40 changed `session_id`, `thread_id`, `turn_id`, `x-codex-installation-id`, `x-codex-window-id`, `x-codex-turn-metadata`.                                    | Test equality relationships within a session and isolation across accounts. Preserve privacy boundaries.                                                                |
| Defaults          | Non-native 20/20 also added instructions and `reasoning.summary:auto`. Native 20/20 differed only in `input` and `client_metadata` at top level.                | Avoid changing explicitly supplied reasoning and cache prefixes. Verify intentional defaults separately.                                                                |
| Headers           | PNG controls: executor used `codex_cli_rs` vs `codex_exec`, added version and session alias, omitted the four negotiation headers listed above at mocked fetch. | Different upstream surfaces can require different headers. Verify capability support; never blindly forward credentials, privileged flags or another client's identity. |

## Implementation backlog and release gates

### P0 — Native video and transport integrity

- [ ] **V1: Host selection.** Distinguish public OpenAI Responses, Codex OAuth and app-server. Prove hosted and client reads separately with an authorized account. Return an actionable unsupported response for an incompatible route. Keep legacy `input_video` / `video_url` bridge behavior separate (`src/shared/constants/modalityBridgeDefaults.ts:29`, `src/lib/guardrails/videoBridge.ts:187–205`).
- [ ] **V2: File ownership.** Map local file to an authorized provider file only with explicit upload consent. Bind by owner, project and connection. Test expiry, deletion, quota, retry, cross-account rejection and failover. Keep original video and inline audio out of diagnostic logs.
- [ ] **V3: Client loop.** Preserve metadata/read calls, output objects, encrypted reasoning and order through SSE, JSON, replay and compaction. Let capable callers execute reads. If providing an opt-in local reader, bound time, pixels, bytes and decoder resources; reject arbitrary filesystem paths and private network URLs. Test silent media, audio-only reads, partial coverage, crop, variable frame rate and diagnostics.
- [ ] **V4: End-to-end fixtures.** Promote the six serialization checks into `tests/` alongside `tests/unit/codex-video-read-22723.test.ts`. Verify both public routes and direct provider behavior. Assert unknown tool-only responses survive streaming and empty-turn retry, and a failed attachment cannot be reported as a successful visual analysis.

### P1 — Client parity

- [ ] **C1: Versions.** Update the Docker CLI pin and fallback together following supported-platform smoke tests. Verify startup without registry access, TTL refresh, override precedence and prerelease handling. Compare public releases versus the desktop wrapper independently.
- [ ] **C2: Astra policy.** Local discovery listed `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`, default `low`, Fast priority, `code_mode_only`, 272000 context and 872000 maximum. `open-sse/config/gpt62Models.ts:2` lists five fixed levels. `open-sse/executors/codex/astraPolicy.ts:82–112` gates availability, version, tier and effort, and rejects Astra on app-server. Prove special modes with their required orchestration before exposing them; do not blindly extend the enum.
- [ ] **C3: Audio and order.** `open-sse/executors/codex.ts:846–862` refuses inline audio on the generic app-server adapter. `open-sse/executors/codex-app-server.ts:427–428,501` gathers text then images. Map ordered text/image/audio with URL or authorized file ID for supported models; verify interleaved input and invalid types. Astra has the earlier independent transport gate in C2.
- [ ] **C4: Sessions and negotiation.** Compare HTTP vs WebSocket, first turn, follow-up, `previous_response_id`, turn-state echo, compact, cancel, retry, 429 and account rotation. Record event types/order, usage, first-token delay and completion count. Ensure one final response and no cross-account state reuse. Verify which deltas above are required adaptations.

### Verification record

- REA `inspect-macho`: npm UUID `38102088-6835-37BA-86A1-BB4F3BDB8974`; desktop CLI UUID `C2B82382-6B40-339C-926A-4CACF2657769`. No literal `video_read` in either inspected binary; this provides no exclusion proof for dynamically supplied tools.
- REA `analyze-javascript-application`: `app.asar` selected `.vite/build/app-server-host.js`, `early-bootstrap-545-6b26b34b1b1da3c3.js` and `early-bootstrap-915-a53698242c07c3fc.js` under the same directory. Seven integrity contradictions recorded with `record-and-continue`; affected bytes treated as untrusted. Host member-mutation analysis hit the 524288 alias-state ceiling. Direct member checks supplement incomplete graph coverage.
- Renderer analysis: two selected sources, 17007318 bytes, structure-only, zero integrity contradictions, 9581 other inventory files outside the REA selection. Byte-context checks are separate static evidence. No inference of an active GUI route from a string alone.
- Focused Node tests: 154 passed across 17 files covering headers, session, turn state, compaction, WebSocket, Lite, Astra, audio and bridge; another 4 passed in `codex-video-read-22723.test.ts`. No skips or failures. These tests do not certify a live provider.
- Repeat on upgrades: hash both binaries and archives, regenerate each experimental schema, generate fresh synthetic fixtures, capture against an isolated loopback provider, compare both executor modes at mocked fetch and revalidate the authorized media flows. Preserve structural diffs only; exclude account data, signed URLs, raw media and personal prompts.
