import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { acquireAstraLease } from "../../src/lib/astraVideo/worker";

export const supported =
  ["linux", "darwin"].includes(process.platform) &&
  spawnSync("python3", ["-c", "import sys;assert sys.version_info >= (3,10)"]).status === 0;
export const media =
  supported && ["ffmpeg", "ffprobe"].every((name) => spawnSync(name, ["-version"]).status === 0);
export const help = media
  ? execFileSync("ffmpeg", ["-v", "error", "-h", "full"], { maxBuffer: 8000000 })
  : Buffer.alloc(0);
const bootstrap = `
import os,sys,asyncio,shutil
sys.path.insert(0, 'deploy/systemd')
import astra_worker as w
w.STATE = w.Path(sys.argv[1])
w.POLICY = w.STATE / 'policy'
w.SOCKET = w.STATE / 'sock'
w.POLICY_UID = os.getuid()
w.BIN = w.STATE
# Test-only shared libraries for unpacked distro binaries.
if os.environ.get('LD_LIBRARY_PATH'):
 w.DECODER_ENV['LD_LIBRARY_PATH']=os.environ['LD_LIBRARY_PATH']
if sys.argv[2]!='missing':
 for tool in ['ffmpeg','ffprobe']:
  path=w.STATE / tool
  if not path.exists():path.symlink_to(shutil.which(tool) or '/bin/false')
original=w.capability
async def no_fd(*args):return b'' if args[0]=='-protocols' else await original(*args)
if sys.argv[2]=='pipe':w.capability=no_fd
asyncio.run(w.serve(os.getuid()+int(sys.argv[2]=='deny')))
`;
export function owner(keyId = "a", workspaceId = "w", revision = 1) {
  return { keyId, workspaceId, principalId: "p", connectionId: "c", revision };
}
export async function fixture(t: TestContext, mode = "normal", binding = owner()) {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "astra-"));
  const socket = join(dir, "sock");
  const policy = (revision: number, audio = false) => {
    const bindings = [binding.keyId, "b", "c", "d"].map((keyId, index) => ({
      keyId,
      principalId: binding.principalId,
      workspaceId: index < 2 ? binding.workspaceId : keyId,
      connectionIds: [binding.connectionId],
      active: true,
      visual: true,
      audio: index === 0 && audio,
    }));
    writeFileSync(
      join(dir, "new"),
      JSON.stringify({ schemaVersion: revision === 1 ? undefined : 1, revision, bindings }),
      { mode: 0o600 }
    );
    renameSync(join(dir, "new"), join(dir, "policy"));
  };
  policy(1);
  let child: ReturnType<typeof spawn> | undefined;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.kill("SIGKILL");
      await done;
    }
    rmSync(socket, { force: true });
  }
  async function start() {
    child = spawn("python3", ["-I", "-B", "-c", bootstrap, dir, mode], { stdio: "inherit" });
    for (
      let i = 0;
      i < 200 &&
      (!existsSync(socket) || (statSync(socket).mode & 0o777) !== 0o660) &&
      child.exitCode === null;
      i++
    )
      await delay(20);
    assert.equal(statSync(socket).mode & 0o777, 0o660);
  }
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await start();
  return {
    dir,
    socket,
    policy,
    start,
    stop,
    get: (who = binding) => acquireAstraLease(who, socket),
  };
}
export function clip(
  dir: string,
  webm: boolean,
  audio: boolean | "offset" | "budget" | "full" = false
) {
  const output = join(dir, webm ? "clip.webm" : "clip.mp4");
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=160x90:d=${audio === "budget" ? 31 : 2}:r=4`,
    ...(audio
      ? [
          "-f",
          "lavfi",
          "-i",
          `sine=sample_rate=48000:duration=${audio === "full" ? 2 : 1}`,
          "-c:a",
          webm ? "libopus" : "aac",
        ]
      : []),
    ...(audio === "offset"
      ? ["-af", "aselect=not(between(t\\,0.3\\,0.7)),asetpts=PTS+0.75/TB"]
      : []),
    "-vf",
    "select=not(eq(n\\,2))" + (audio === "offset" ? ",setpts=PTS+0.25/TB" : ""),
    ...(help.includes("-fps_mode") ? ["-fps_mode", "passthrough"] : ["-vsync", "0"]),
    "-c:v",
    webm ? "libvpx-vp9" : "libx264",
    ...(webm ? [] : ["-movflags", "+faststart"]),
    output,
  ]);
  return readFileSync(output);
}

export function longClip(
  dir: string,
  webm: boolean,
  seconds = 300,
  fps = 60,
  audio: boolean | "late" = true
) {
  const output = join(dir, webm ? "long.webm" : "long.mp4");
  execFileSync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=s=64x48:r=${fps}:d=${seconds}`,
    ...(audio
      ? [
          "-f",
          "lavfi",
          "-i",
          `sine=sample_rate=48000:duration=${audio === "late" ? 1 : seconds}`,
          "-af",
          audio === "late" ? "asetpts=PTS+75/TB" : "volume=0:enable=lt(t\\,299.5)",
          "-c:a",
          webm ? "libopus" : "aac",
        ]
      : []),
    "-c:v",
    webm ? "libvpx" : "libx264",
    "-threads",
    "1",
    ...(webm
      ? ["-deadline", "realtime", "-cpu-used", "8"]
      : ["-preset", "ultrafast", "-movflags", "+faststart"]),
    output,
  ]);
  return readFileSync(output);
}
