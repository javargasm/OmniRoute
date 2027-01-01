# Astra video worker on Linux

Keep gateway admission disabled until the worker and a consented test key are ready.

1. Provision Python 3.10+ and pinned, patched `ffmpeg` and `ffprobe` binaries under `/opt/omniroute/astra-video/bin/`. Use static binaries or system library paths. Require H.264, VP8/VP9 and PNG support. Prefer `fd:` for seekable MP4; `pipe:` fallback may require fast-start MP4. Never enable `file:` or network protocols.
2. Create a dedicated system group `astra-video-ipc` and a non-login `astra-video` worker account with no other privileges. Install `astra_worker.py` under `/opt/omniroute/deploy/systemd/` and `astra-video.service` under `/etc/systemd/system/`. Keep code, binaries, units and parent directories root-owned and non-writable by either service.
3. Set the worker's gateway identity and the gateway's socket group using separate root-owned systemd drop-ins as below. Install the policy before starting either service.
4. Reload systemd, start one `astra-video.service` per host and verify `/run/astra-video/worker.sock` is `astra-video:astra-video-ipc` mode `0660`. Restart the gateway to apply group membership. Enable admission only by setting `Environment=OMNIROUTE_ASTRA_VIDEO_ENABLED=1` in its drop-in, reloading systemd and restarting the gateway.

## Identity

Worker drop-in for a gateway running as `User=ubuntu` (unit default: `omniroute`):

```ini
[Service]
Environment=ASTRA_GATEWAY_USER=ubuntu
```

Gateway drop-in:

```ini
[Service]
SupplementaryGroups=astra-video-ipc
Environment=OMNIROUTE_ASTRA_VIDEO_ENABLED=0
```

Use a dedicated non-root gateway UID distinct from the worker whenever possible. Linux `SO_PEERCRED` checks the configured account's UID, not a process name. Other processes sharing that UID are not isolated from the gateway. Do not grant unrelated users socket access.

## Policy

Atomically replace `/etc/omniroute/astra-video.json` as `root:astra-video-ipc` mode `0640`, with a traversable, root-controlled parent and no symlinks. Use persisted database key IDs, not key secrets. Replace these example IDs with the actual principal, workspace and permitted Codex OAuth connection:

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "bindings": [
    {
      "keyId": "key-1",
      "principalId": "principal-1",
      "workspaceId": "workspace-1",
      "connectionIds": ["codex-1"],
      "visual": true,
      "audio": false,
      "active": true
    }
  ]
}
```

Policy v1 accepts the original files without `schemaVersion`. Upgrade both services before adding `schemaVersion: 1`; omit it for mixed deployments. Other versions and unknown fields are rejected. Use UTF-8 without BOM (at most 1 MiB), integer tokens for the version and `revision` (1–9007199254740991), and explicit booleans for all three flags. IDs must contain 1–256 Unicode scalar values without surrounding whitespace. Key IDs must be unique and cannot be `env-key` or `self-loop`. Each binding needs at least one connection ID and no repeated connection IDs. Only active visual grants allow leases.

Increase `revision` on every replacement, including rollback. Changes invalidate leases. Preserve `/var/lib/astra-video/revision` across restarts.

## Synchronized soundtracks

Enable `audio: true` only for bindings authorized to transmit speech to the selected provider. Keep `visual: true` and increment `revision` when changing permissions. A video with audio and no soundtrack grant returns 403. The selected OAuth connection must independently advertise `supportsAudio: true` in live discovery; missing support returns 422. A failed audio read never retries silently as video only.

Use H.264/AAC in MP4 or VP8/VP9 with Opus in WebM. The worker requires decoders for both tracks, the `aresample` filter and the `pcm_s16le` encoder. It aligns the soundtrack to the first displayed frame, preserves silence in timeline gaps, and emits a mono 16 kHz WAV for each sampled window. Each audio window is at least 13 ms. The 60-second cumulative audio budget counts repeated and overlapping reads. Use `omniroute_video.audio_windows_ms` to inspect which intervals were delivered. Media bytes are never part of this coverage field.

## Temporary upload storage

Upgrade the worker, systemd unit and gateway together. Requests with `purpose=astra_video` on `POST /v1/files` stream to the worker in chunks of up to 64 KiB. Send `video/mp4` or `video/webm` and allow the multipart envelope in your reverse proxy. Actual ingress limits also apply. Allow 90 seconds for upload. Use host affinity across requests; replicas with different worker sockets do not share IDs.

The worker keeps unlinked files for at most 900 seconds from creation. At most one upload can be in progress per workspace. A workspace has two slots and a host has four, including pending transfers. Capacity exhaustion returns 429. Active visual grants are mandatory; owner identity includes API key ID, principal, workspace and policy revision. Worker restart drops the cache. Keep `audio` disabled unless soundtracks are authorized. The per-inference lease and quota checks still apply separately to each use.

## Limits and rollback

Maximum 16 MiB inline or 128 MiB by temporary reference, 300 seconds, 1080p, 60 fps and 18,000 source frames. One lease per workspace, two per host, 90 seconds per lease; four reads, 32 frames per read, 64 total. The service limits memory to 1152 MiB, CPU to 200% and private scratch to 576 MiB.

Upgrade the worker and gateway together. The extended IPC contract accepts up to eight overview windows and absolute timestamps up to 300,000 ms. A 5-minute overview samples 16 seconds across the clip; the remaining intervals are not observed unless requested. The worker indexes video timestamps and decodes authorized audio once per lease (up to 9,606,400 PCM bytes). Only the selected WAV slices are sent for inference. Each decoder subprocess still has a 25-second deadline. High-resolution or complex files may time out before the duration limit.

To roll back, publish an empty `bindings` array at a higher revision, set gateway admission to `0`, reload systemd and restart the gateway. Stop the worker to cancel any remaining leases. Keep the video bridge exclusion in place.
