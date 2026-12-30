import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { acquireAstraLease, AstraWorkerError } from "../../src/lib/astraVideo/worker";
import { clip, fixture, help, longClip, media, owner, supported } from "../helpers/astraWorker";

test("lease rejects invalid v1 owners before opening a socket", async () => {
  for (const change of [
    { keyId: "self-loop" },
    { keyId: "env-key" },
    { principalId: "x".repeat(257) },
    { workspaceId: "" },
    { connectionId: " c" },
    { revision: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await assert.rejects(acquireAstraLease({ ...owner(), ...change }, ""), { status: 400 });
  }
});

function pcm(url: string, ms: number) {
  assert.match(url, /^data:audio\/wav;base64,/);
  const wav = Buffer.from(url.split(",")[1], "base64");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), ms * 32);
  assert.equal(wav.length, 44 + ms * 32);
  return wav.subarray(44);
}

async function revoked(signal: AbortSignal) {
  if (!signal.aborted) await once(signal, "abort", { signal: AbortSignal.timeout(3500) });
  return signal.reason.status;
}

test(
  "lease spans inference across processes; workspace and host capacity, policy revision and restart",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t);
    const a = await f.get();
    await assert.rejects(f.get(owner("b")), { status: 429 });
    await assert.rejects(f.get(owner("b", "forged")), { status: 403 });
    const c = await f.get(owner("c", "c"));
    await assert.rejects(f.get(owner("d", "d")), { status: 429 });
    await c.checkpoint();
    f.policy(2);
    assert.deepEqual(await Promise.all([revoked(a.signal), revoked(c.signal)]), [403, 403]);
    await assert.rejects(a.checkpoint(), { status: 403 });
    const next = await f.get(owner("a", "w", 2));
    await f.stop();
    assert.equal(await revoked(next.signal), 503);
    await f.start();
    f.policy(1);
    await assert.rejects(f.get(), { status: 503 });
    f.policy(3);
    await (await f.get(owner("a", "w", 3))).close();
  }
);
for (const [mode, status] of [
  ["missing", 503],
  ["deny", 403],
] as const)
  test(`worker fails closed: ${mode}`, { skip: !supported }, async (t) => {
    const f = await fixture(t, mode);
    await assert.rejects(f.get(), { status });
  });

for (const webm of [false, true])
  test(`real ${webm ? "WebM" : "MP4"} variable PTS and empty bins`, { skip: !media }, async (t) => {
    const f = await fixture(t, webm ? "normal" : "pipe");
    const lease = await f.get();
    const input = clip(f.dir, webm);
    const meta = await lease.probe(input);
    assert.equal(meta.duration_ms, 2000);
    assert.equal(meta.has_audio, false);
    const windows = [{ start_ms: 0, end_ms: 2000 }];
    const result = await lease.read(windows, "1", "256");
    assert.equal("audio" in result, false);
    assert.deepEqual(
      result.frames.map((frame) => frame.pts_ms),
      [250, 1500]
    );
    const png = Buffer.from(result.frames[0].image_url.split(",")[1], "base64");
    assert.equal(png.readUInt32BE(20), 256);
    await assert.rejects(lease.read(windows, "4", "256"), { status: 422 });
    const audio = await f.get();
    await assert.rejects(audio.probe(clip(f.dir, webm, true)), { status: 403 });
  });

for (const webm of [false, true])
  test(
    `real ${webm ? "WebM Opus" : "MP4 AAC"} uses video origin, gaps and per-window WAV`,
    { skip: !media },
    async (t) => {
      const f = await fixture(t, webm ? "normal" : "pipe");
      f.policy(2, true);
      const lease = await f.get(owner("a", "w", 2));
      assert.equal((await lease.probe(clip(f.dir, webm, "offset"))).has_audio, true);
      const windows = [
        { start_ms: 0, end_ms: 1000 },
        { start_ms: 1000, end_ms: 1857 },
      ];
      const { audio } = await lease.read(windows, "1", "256");
      assert.ok(audio);
      assert.deepEqual(
        audio.map(({ start_ms, end_ms }) => ({ start_ms, end_ms })),
        windows
      );
      const first = pcm(audio[0].audio_url, 1000);
      const second = pcm(audio[1].audio_url, 857);
      // Video starts at 250 ms, audio at 750 ms with a gap from 1050 to 1450 ms.
      assert.ok(!first.subarray(0, 450 * 32).some(Boolean));
      assert.ok(first.subarray(550 * 32, 700 * 32).some(Boolean));
      assert.ok(!first.subarray(900 * 32).some(Boolean));
      assert.ok(!second.subarray(0, 100 * 32).some(Boolean));
      assert.ok(second.subarray(275 * 32, 425 * 32).some(Boolean));
      assert.ok(!second.subarray(600 * 32).some(Boolean));
      const again = await lease.read([windows[1]], "1", "256");
      assert.deepEqual(again.audio, [audio[1]]);
      f.policy(3);
      await assert.rejects(lease.read(windows, "1", "256"), { status: 403 });
    }
  );

for (const webm of [false, true])
  test(
    `300s ${webm ? "WebM Opus" : "MP4 AAC"}: 18000 frames, eight windows and late WAV`,
    { skip: !media },
    async (t) => {
      const f = await fixture(t, webm ? "normal" : "pipe");
      f.policy(1, true);
      const input = longClip(f.dir, webm);
      const lease = await f.get();
      const meta = await lease.probe(input);
      assert.equal(meta.duration_ms, 300000);
      assert.equal(meta.fps, 60);
      assert.equal(meta.has_audio, true);
      const windows = [0, 20000, 64000, 125000, 180000, 240000, 290000, 299000].map((start_ms) => ({
        start_ms,
        end_ms: start_ms + 1000,
      }));
      const { frames, audio } = await lease.read(windows, "1", "256");
      assert.deepEqual(
        frames.map((frame) => frame.pts_ms),
        windows.map((w) => w.start_ms + 500)
      );
      assert.ok(audio);
      assert.deepEqual(
        audio.map(({ start_ms, end_ms }) => ({ start_ms, end_ms })),
        windows
      );
      const late = pcm(audio[7].audio_url, 1000);
      const peak = (samples: Buffer) => {
        let max = 0;
        for (let i = 0; i < samples.length; i += 2)
          max = Math.max(max, Math.abs(samples.readInt16LE(i)));
        return max;
      };
      assert.ok(peak(late.subarray(0, 400 * 32)) < 100);
      assert.ok(peak(late.subarray(600 * 32)) > 1000);
      await assert.rejects(
        lease.read(
          [...windows.slice(0, 7), { start_ms: 295000, end_ms: 296000 }, windows[7]],
          "1",
          "256"
        ),
        { status: 400 }
      );
    }
  );

test(
  "an AAC track starting at 75s remains aligned with the video clock",
  { skip: !media },
  async (t) => {
    const f = await fixture(t, "pipe");
    f.policy(1, true);
    const input = longClip(f.dir, false, 80, 2, "late");
    const lease = await f.get();
    await lease.probe(input);
    const { audio } = await lease.read([{ start_ms: 74000, end_ms: 77000 }], "1", "256");
    assert.ok(audio);
    const samples = pcm(audio[0].audio_url, 3000);
    assert.ok(!samples.subarray(0, 900 * 32).some(Boolean));
    assert.ok(samples.subarray(1100 * 32, 1900 * 32).some(Boolean));
    assert.ok(!samples.subarray(2100 * 32).some(Boolean));
    await lease.close();
  }
);

test("worker rejects visual duration and source rate over limits", { skip: !media }, async (t) => {
  const f = await fixture(t);
  for (const [seconds, fps] of [
    [301, 1],
    [2, 61],
  ]) {
    const input = longClip(f.dir, false, seconds, fps, false);
    const lease = await f.get();
    await assert.rejects(lease.probe(input), { status: 413 });
  }
});

test("worker enforces 32 frames per read and 64 per lease", { skip: !media }, async (t) => {
  const f = await fixture(t);
  const input = longClip(f.dir, false, 90, 1, false);
  const read = [{ start_ms: 0, end_ms: 32000 }];
  const first = await f.get();
  await first.probe(input);
  await assert.rejects(first.read([{ start_ms: 0, end_ms: 33000 }], "1", "256"), { status: 422 });
  const next = await f.get();
  await next.probe(input);
  for (let i = 0; i < 2; i++) assert.equal((await next.read(read, "1", "256")).frames.length, 32);
  await assert.rejects(next.read([{ start_ms: 0, end_ms: 1000 }], "1", "256"), { status: 422 });
});

test("corrupt AAC cannot fall back to silent video", { skip: !media }, async (t) => {
  const f = await fixture(t);
  f.policy(1, true);
  const input = clip(f.dir, false, true);
  const packets = JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "packet=pos,size",
        "-of",
        "json",
        join(f.dir, "clip.mp4"),
      ],
      { encoding: "utf8" }
    )
  ).packets;
  const { pos, size } = packets[Math.floor(packets.length / 2)];
  input.fill(0, Number(pos), Number(pos) + Number(size));
  const lease = await f.get();
  await assert.rejects(
    async () => {
      await lease.probe(input);
      await lease.read([{ start_ms: 0, end_ms: 1000 }], "1", "256");
    },
    { status: 415 }
  );
});

test("audio windows require at least 13 ms", { skip: !media }, async (t) => {
  const f = await fixture(t);
  f.policy(1, true);
  const lease = await f.get();
  await lease.probe(clip(f.dir, false, true));
  const { audio } = await lease.read([{ start_ms: 0, end_ms: 13 }], "1", "256");
  assert.ok(audio);
  pcm(audio[0].audio_url, 13);
  await assert.rejects(lease.read([{ start_ms: 0, end_ms: 12 }], "1", "256"), { status: 422 });
});

test("audio budget includes silence and repeated windows", { skip: !media }, async (t) => {
  const f = await fixture(t);
  f.policy(2, true);
  const lease = await f.get(owner("a", "w", 2));
  await lease.probe(clip(f.dir, false, "budget"));
  const windows = [{ start_ms: 0, end_ms: 30000 }];
  for (let i = 0; i < 2; i++) {
    const { audio } = await lease.read(windows, "1", "256");
    assert.ok(audio);
    pcm(audio[0].audio_url, 30000);
  }
  await assert.rejects(lease.read([{ start_ms: 0, end_ms: 13 }], "1", "256"), { status: 422 });
});

test(
  "caller abort releases workspace; invalid policy revokes all access",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t);
    const controller = new AbortController();
    const lease = await acquireAstraLease(
      { ...owner(), signal: controller.signal },
      join(f.dir, "sock")
    );
    controller.abort();
    assert.equal(lease.signal.aborted, true);
    await delay(100);
    const next = await f.get(owner("b"));
    writeFileSync(join(f.dir, "policy"), "{");
    await assert.rejects(next.checkpoint(), { status: 503 });
    await assert.rejects(f.get(), { status: 503 });
  }
);

test(
  "MP4 rotation and half-open windows; read budget held through inference",
  { skip: !media },
  async (t) => {
    const f = await fixture(t);
    clip(f.dir, false);
    const path = join(f.dir, "rotated.mp4");
    execFileSync("ffmpeg", [
      "-v",
      "error",
      ...(help.includes("-display_rotation") ? ["-display_rotation", "90"] : []),
      "-i",
      join(f.dir, "clip.mp4"),
      "-c",
      "copy",
      ...(help.includes("-display_rotation") ? [] : ["-metadata:s:v:0", "rotate=90"]),
      "-movflags",
      "+faststart",
      path,
    ]);
    const lease = await f.get();
    const meta = await lease.probe(readFileSync(path));
    assert.deepEqual([meta.width, meta.height], [90, 160]);
    const windows = [
      { start_ms: 0, end_ms: 250 },
      { start_ms: 1500, end_ms: 1999 },
    ];
    for (let i = 0; i < 4; i++) {
      const result = await lease.read(windows, "1", "256");
      assert.deepEqual(
        result.frames.map((frame) => frame.pts_ms),
        [0, 1750]
      );
      const png = Buffer.from(result.frames[0].image_url.split(",")[1], "base64");
      assert.equal(png.readUInt32BE(16), 256);
    }
    await assert.rejects(lease.read(windows, "1", "256"), { status: 422 });
  }
);

test(
  "gateway identity resolves a named account, rejects root, worker and invalid values",
  { skip: !supported },
  () => {
    execFileSync("python3", [
      "-I",
      "-B",
      "-c",
      `
import os,sys,pwd
from unittest.mock import patch
sys.path.insert(0, 'deploy/systemd')
import astra_worker as w

def lookup(name):
 return pwd.struct_passwd((name, 'x', {'ubuntu':1000, 'root':0, 'astra-video':990}[name], 1, '', '/', ''))

with patch.object(w.pwd,'getpwnam',lookup), patch.object(w.os,'geteuid',return_value=990):
 os.environ['ASTRA_GATEWAY_USER']='ubuntu'
 assert w.gateway_uid()==1000
 for bad in ('root','astra-video','unknown','1000',' ubuntu','',None):
  if bad is None: del os.environ['ASTRA_GATEWAY_USER']
  else: os.environ['ASTRA_GATEWAY_USER']=bad
  try: w.gateway_uid()
  except (KeyError,w.Failure): continue
  raise AssertionError('unsafe gateway identity accepted')
`,
    ]);
  }
);

test(
  "revocation preserves permission status across socket cancellation",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t);
    const controller = new AbortController();
    const lease = await acquireAstraLease({ ...owner(), signal: controller.signal }, f.socket);
    controller.abort(new AstraWorkerError(403));
    await assert.rejects(lease.checkpoint(), { status: 403 });
    await lease.close();
  }
);
