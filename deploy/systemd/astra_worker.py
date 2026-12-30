"""Private, socket-scoped Astra video leases. Requires Python 3.10+ and pinned FFmpeg binaries."""

import asyncio
import base64
from bisect import bisect_left
import contextlib
import fcntl
import hashlib
import io
import json
import math
import os
from pathlib import Path
import pwd
import secrets
import socket
import stat
import struct
import tempfile
import time
import wave
from fractions import Fraction

SOCKET = Path('/run/astra-video/worker.sock')
POLICY = Path('/etc/omniroute/astra-video.json')
STATE = Path('/var/lib/astra-video')
BIN = Path('/opt/omniroute/astra-video/bin')
DECODER_ENV = {'LC_ALL': 'C'}
POLICY_UID = 0
MIB = 1024 * 1024
UPLOAD_LIMIT = 128 * MIB
UPLOAD_TTL = 900
OWNER_FIELDS = ('keyId', 'principalId', 'workspaceId', 'revision')
MAX_VIDEO_MS = 300000
MAX_FRAMES = 18000
AUDIO_TAIL_MS = 150
POLICY_SCHEMA_VERSION = 1
SYNTHETIC_KEYS = ('env-key', 'self-loop')


class Failure(Exception):
    def __init__(self, status):
        self.status = status


def require(condition, status=400):
    if not condition:
        raise Failure(status)


def fields(obj, names, status=400):
    require(type(obj) is dict and obj.keys() == set(names.split()), status)


def identifier(value):
    return (type(value) is str and 0 < len(value) <= 256 and value.strip() == value
            and not value.startswith('\ufeff') and not value.endswith('\ufeff')
            and not any('\ud800' <= char <= '\udfff' for char in value))


def valid_revision(value):
    return type(value) is int and 0 < value < 2**53


def load_policy():
    fd = os.open(POLICY, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as file:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == POLICY_UID and not info.st_mode & 0o022, 503)
        raw = file.read(MIB + 1)
    require(len(raw) <= MIB, 503)
    policy = json.loads(raw.decode('utf-8'))
    require(type(policy) is dict, 503)
    schema = policy.pop('schemaVersion', 1)  # Original unversioned files are v1.
    require(type(schema) is int and schema == POLICY_SCHEMA_VERSION, 503)
    fields(policy, 'revision bindings', 503)
    revision = policy['revision']
    require(valid_revision(revision), 503)
    require(type(policy['bindings']) is list, 503)
    keys = {}
    for item in policy['bindings']:
        fields(item, 'keyId principalId workspaceId connectionIds visual audio active', 503)
        require(all(identifier(item[k]) for k in ('keyId', 'principalId', 'workspaceId')), 503)
        require(item['keyId'] not in SYNTHETIC_KEYS, 503)
        ids = item['connectionIds']
        require(type(ids) is list and ids and all(map(identifier, ids)), 503)
        require(len(set(ids)) == len(ids) and item['keyId'] not in keys, 503)
        require(all(type(item[k]) is bool for k in ('visual', 'audio', 'active')), 503)
        keys[item['keyId']] = item
    # Keep the high-water mark across worker generations; never persist bindings.
    mark = STATE / 'revision'
    version = [revision, hashlib.sha256(raw).hexdigest()]
    previous = json.loads(mark.read_bytes()) if mark.exists() else [0, '']
    if previous != version:
        require(previous[0] < revision, 503)
        tmp = STATE / 'revision.new'
        tmp.write_text(json.dumps(version))
        tmp.replace(mark)
    return revision, keys


def authorize_binding(owner, audio=False):
    try:
        revision, keys = load_policy()
    except (OSError, ValueError, TypeError, IndexError, KeyError):
        raise Failure(503) from None
    grant = keys.get(owner['keyId'])
    require(grant and grant['active'] and grant['visual'], 403)
    require(not audio or grant['audio'], 403)
    require(owner['revision'] == revision, 403)
    for key in ('principalId', 'workspaceId'):
        require(owner[key] == grant[key], 403)

    return grant


def authorize(owner, audio=False):
    grant = authorize_binding(owner, audio)
    require(owner['connectionId'] in grant['connectionIds'], 403)
    if '_upload' in owner:
        owner['_upload'].check(owner)


@contextlib.asynccontextmanager
async def deadline(seconds):
    task = asyncio.current_task()
    timer = asyncio.get_running_loop().call_later(seconds, task.cancel, 504)
    try:
        yield
    finally:
        timer.cancel()


async def capability(*args):
    process = await asyncio.create_subprocess_exec(
        str(BIN / 'ffmpeg'), '-v', 'error', *args, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, env=DECODER_ENV)
    output, _ = await process.communicate()
    return output


async def run(source, binary, options, limit, *input_options):
    source.seek(0)
    command = [str(BIN / binary), '-v', 'error', '-max_alloc', str(64 * MIB),
               '-protocol_whitelist', 'fd' if SEEKABLE else 'pipe', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
               '-threads', '1', *input_options, *(['-fd', '0', '-i', 'fd:'] if SEEKABLE else ['-i', 'pipe:0']), *options]
    process = await asyncio.create_subprocess_exec(
        *command, stdin=source, stdout=asyncio.subprocess.PIPE,
        # ffprobe can exit successfully after decode errors. Invalidate its JSON in that case.
        stderr=asyncio.subprocess.STDOUT if binary == 'ffprobe' else asyncio.subprocess.DEVNULL,
        env=DECODER_ENV)
    result = bytearray()
    try:
        async with deadline(25):
            while data := await process.stdout.read(65536):
                result.extend(data)
                require(len(result) <= limit, 413)
            require(await process.wait() == 0, 415)
        return result
    finally:
        if process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                process.kill()
            await process.communicate()


async def inspect(source, entries, *extra, skip_discovery=False):
    flags = ['-nofind_stream_info'] if skip_discovery else []
    # Compact JSON retains named fields across ffprobe 4.4 (pkt_pts) and newer versions.
    limit = 4*MIB if entries.startswith('frame=') else 2*MIB
    data = await run(source, 'ffprobe', ['-of', 'json=compact=1', '-show_entries', entries, *extra], limit, *flags)
    return json.loads(data)


def signature(source):
    source.seek(0)
    raw = source.read(128)
    if raw[4:8] == b'ftyp' and raw[8:12] in (b'isom', b'iso2', b'mp41', b'mp42', b'avc1', b'iso6'):
        return 'video/mp4'
    require(raw.startswith(b'\x1aE\xdf\xa3') and b'\x42\x82\x84webm' in raw, 415)
    return 'video/webm'


async def probe(source, owner):
    mp4 = signature(source) == 'video/mp4'
    source.seek(0)
    if mp4:
        # Keep the three-byte overlap for tags split across blocks.
        carry = b''
        scanned = 0
        while block := source.read(65536):
            raw = carry + block
            require(not any(tag in raw for tag in (b'encv', b'enca', b'pssh', b'senc', b'sinf')), 415)
            carry = raw[-3:]
            scanned += len(block)
            if scanned >= 4 * MIB:
                scanned = 0
                await asyncio.sleep(0)
    else:
        header = source.read(4096).partition(b'\x1fC\xb6u')[0]
        require(b'\x50\x35' not in header, 415)
    authorize(owner)
    # Stream discovery normally decodes packets, even with -select_streams v:0.
    headers = await inspect(source, 'stream=codec_type', skip_discovery=True)
    has_audio = any(s['codec_type'] == 'audio' for s in headers['streams'])
    authorize(owner, has_audio)
    info = await inspect(source, 'format=format_name,duration:stream=codec_type,codec_name,width,height,'
                         'avg_frame_rate,time_base,sample_rate:stream_side_data_list:stream_disposition=attached_pic')
    fmt = info['format']
    require(('mov' if mp4 else 'webm') in fmt['format_name'].split(','), 415)
    duration = math.ceil(Fraction(fmt['duration']) * 1000)
    require(0 < duration <= 2 * MAX_VIDEO_MS + AUDIO_TAIL_MS, 413)
    streams = info['streams']
    videos = [s for s in streams if s['codec_type'] == 'video']
    audio = [s for s in streams if s['codec_type'] == 'audio']
    require(len(videos) == 1 and len(audio) <= 1 and len(streams) == 1 + len(audio), 415)
    video = videos[0]
    require(not video['disposition']['attached_pic'], 415)
    require(video['codec_name'] in (('h264',) if mp4 else ('vp8', 'vp9')), 415)
    width, height = video['width'], video['height']
    require(0 < min(width, height) <= 1080 and max(width, height) <= 1920, 413)
    rotation = next((s['rotation'] for s in video.get('side_data_list', []) if 'rotation' in s), 0)
    require(rotation % 90 == 0, 415)
    if rotation % 180:
        width, height = height, width
    require(bool(audio) == has_audio, 415)
    if audio:
        require(audio[0]['codec_name'] == ('aac' if mp4 else 'opus'), 415)
        authorize(owner, True)
    rate = video.get('avg_frame_rate', '0/0')
    if rate != '0/0':
        require(Fraction(rate) <= 60, 413)
    authorize(owner, has_audio)
    data = await inspect(source, 'frame=pts,pkt_pts,duration,pkt_duration,width,height', '-select_streams', 'v:0',
                         skip_discovery=True)
    frames = data['frames']
    require(0 < len(frames) <= MAX_FRAMES, 413)
    time_base = Fraction(video['time_base']) * 1000
    pts = []
    timestamp = 'pts' if 'pts' in frames[0] else 'pkt_pts'
    origin = frames[0][timestamp] * time_base
    tail = AUDIO_TAIL_MS if audio else 0
    require(duration <= MAX_VIDEO_MS + max(0, math.ceil(origin)) + tail, 413)
    for frame in frames:
        require((frame['width'], frame['height']) == (video['width'], video['height']), 415)
        t = (frame[timestamp] - frames[0][timestamp]) * time_base
        require((not pts or t > pts[-1]) and t < duration, 415)
        require(len(pts) < 60 or t - pts[-60] >= 1000, 413)
        pts.append(t)
    # Container duration includes audio priming and nonzero video starts. A final
    # audio-only fraction would otherwise demand a frame beyond the video clock.
    last = frames[-1]
    frame_ticks = last.get('duration') or last.get('pkt_duration')
    if frame_ticks and (audio or origin):
        visual_end = math.ceil(pts[-1] + int(frame_ticks) * time_base)
        require(pts[-1] < visual_end, 413)
        duration = visual_end
    # WebM truncates a 60 Hz final frame to 16 ms on its millisecond clock.
    minimum = (len(pts) * 1000 + 59) // 60
    if 0 < minimum - duration <= min(time_base, 1):
        duration = minimum
    require(duration <= MAX_VIDEO_MS, 413)
    fps = len(pts) * 1000 / duration
    require(fps <= 60, 413)
    meta = dict(width=width, height=height, duration_ms=duration, fps=fps, has_audio=has_audio)
    return meta, pts, (audio[0], origin) if audio else None


def select(request, duration, pts):
    fields(request, 'op windows fps short_side')
    require(request['fps'] in ('1', '2', '4', '8'))
    require(request['short_side'] in ('256', '512', '768'))
    step = 1000 // int(request['fps'])
    windows = request['windows']
    require(type(windows) is list and 1 <= len(windows) <= 8)
    previous = 0
    indices = []
    for window in windows:
        fields(window, 'start_ms end_ms')
        start, end = window['start_ms'], window['end_ms']
        require(type(start) is int and type(end) is int and previous <= start < end <= duration)
        previous = end
        for left in range(start, end, step):
            right = min(end, left + step)
            require(len(indices) < 32, 422)
            middle = Fraction(left + right, 2)
            pos = bisect_left(pts, middle)
            candidates = (i for i in (pos - 1, pos) if 0 <= i < len(pts) and left <= pts[i] < right)
            index = min(candidates, key=lambda i: abs(pts[i] - middle), default=None)
            require(index is not None, 422)
            indices.append(index)
    return indices


async def decode(source, meta, pts, indices, side):
    width, height = meta['width'], meta['height']
    require(max(width, height) * side <= min(width, height) * 4096, 413)
    size = f'{side}:-2' if width <= height else f'-2:{side}'
    expression = '+'.join(f'eq(n\\,{i})' for i in indices)
    options = ['-map', '0:v:0', '-an', '-sn', '-dn', '-filter_threads', '1',
               '-vf', f'select={expression},scale={size}', *SYNC, '-frames:v', str(len(indices)),
               '-threads', '1', '-c:v', 'png', '-pix_fmt', 'rgb24', '-f', 'image2pipe', 'pipe:1']
    # Leave room for base64 PCM and JSON under the 32 MiB IPC limit.
    data = await run(source, 'ffmpeg', options, (22 if meta['has_audio'] else 23)*MIB, '-xerror')
    frames = []
    offset = 0
    for index in indices:
        start = offset
        require(data.startswith(b'\x89PNG\r\n\x1a\n', offset), 422)
        offset += 8
        while True:
            require(offset + 12 <= len(data), 422)
            length, kind = struct.unpack_from('>I4s', data, offset)
            offset += length + 12
            require(offset <= len(data), 422)
            if kind == b'IEND':
                break
        image = base64.b64encode(memoryview(data)[start:offset]).decode('ascii')
        frames.append(dict(pts_ms=float(pts[index]), image_url='data:image/png;base64,' + image))
    require(offset == len(data), 422)
    return dict(frames=frames)


async def soundtrack(source, owner, stream, origin, duration):
    authorize(owner, True)
    info = await inspect(source, 'frame=pts,pkt_pts,nb_samples', '-select_streams', 'a:0')
    frames = info['frames']
    require(frames, 415)
    tick = Fraction(stream['time_base']) * 1000
    rate = int(stream['sample_rate'])
    require(0 < tick <= 50 and rate > 0, 415)
    timestamp = 'pts' if 'pts' in frames[0] else 'pkt_pts'
    first = frames[0][timestamp] * tick - origin
    previous = end = None
    for frame in frames:
        start = frame[timestamp] * tick - origin
        require(-MAX_VIDEO_MS <= start < duration + AUDIO_TAIL_MS and frame['nb_samples'] > 0, 415)
        if previous is not None:
            require(start > previous and start >= end - max(tick, 2), 415)
        previous = start
        end = start + Fraction(frame['nb_samples'] * 1000, rate)
    require(first < duration and 0 < end <= duration + AUDIO_TAIL_MS, 415)
    require(end - first <= MAX_VIDEO_MS + AUDIO_TAIL_MS, 415)

    # Keep internal PTS gaps; position the first decoded sample on the video clock separately.
    authorize(owner, True)
    options = ['-map', '0:a:0', '-vn', '-sn', '-dn', '-filter_threads', '1',
               '-af', 'asetpts=PTS-STARTPTS,aresample=16000:async=1:min_hard_comp=0.002',
               '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1']
    # One decode per lease, including on non-seekable 4.4 pipes. Mono s16 at 16 kHz
    # costs 32 bytes/ms (<= 9,606,400 bytes including tail and 50 ms resampler slack).
    limit = (MAX_VIDEO_MS + AUDIO_TAIL_MS + 50) * 32
    pcm = await run(source, 'ffmpeg', options, limit, '-xerror', '-err_detect', 'explode', '-copyts')
    require(pcm and not len(pcm) % 2 and abs(len(pcm) - (end - first)*32) <= 50*32, 415)
    offset = round(first * 16) * 2
    require(max(0, offset) < min(duration * 32, offset + len(pcm)), 415)
    return pcm, offset


def audio_window(track, window):
    pcm, offset = track
    start = window['start_ms'] * 32 - offset
    end = window['end_ms'] * 32 - offset
    samples = bytearray(end - start)
    left, right = max(0, start), min(len(pcm), end)
    if left < right:
        samples[left-start:right-start] = memoryview(pcm)[left:right]
    output = io.BytesIO()
    with wave.open(output, 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        wav.writeframes(samples)
    data = base64.b64encode(output.getbuffer()).decode('ascii')
    return dict(**window, audio_url='data:audio/wav;base64,' + data)


async def receive(reader):
    line = await reader.readline()
    require(line.endswith(b'\n'))
    request = json.loads(line)
    require(type(request) is dict)
    return request


async def send(writer, reply):
    # Bound transport buffering even when two large reads complete together.
    encoder = json.JSONEncoder(separators=(',', ':'))
    for part in encoder.iterencode(reply):
        writer.write(part.encode())
        await writer.drain()
    writer.write(b'\n')
    await writer.drain()


class Upload:
    def __init__(self, owner, source, size):
        self.owner = {k: owner[k] for k in OWNER_FIELDS}
        self.source = source
        self.busy = False
        created = int(time.time())
        self.deadline = time.monotonic() + UPLOAD_TTL
        self.metadata = dict(id='file-av-' + secrets.token_hex(16), bytes=size, mime=owner['mime'],
                             created_at=created, expires_at=created + UPLOAD_TTL)

    def expired(self):
        return time.monotonic() >= self.deadline or time.time() >= self.metadata['expires_at']

    def check(self, owner):
        require(not self.source.closed and not self.expired()
                and all(self.owner[k] == owner[k] for k in OWNER_FIELDS), 404)


class Uploads:
    # All reservations and transitions run on the worker's single event loop.
    def __init__(self):
        self.files = {}
        self.pending = set()

    def discard(self, file_id):
        item = self.files.pop(file_id, None)
        if item:
            item.source.close()

    def prune(self, revision):
        for file_id, item in list(self.files.items()):
            if item.expired() or (revision is not None and item.owner['revision'] != revision):
                self.discard(file_id)

    def close(self):
        for file_id in list(self.files):
            self.discard(file_id)

    async def sweep(self):
        while True:
            await asyncio.sleep(1)
            if self.files:
                try:
                    revision, _ = load_policy()
                except (OSError, ValueError, TypeError, IndexError, KeyError):
                    # Access still fails closed. Only a confirmed policy revision invalidates live files.
                    revision = None
                self.prune(revision)

    def lookup(self, owner, file_id):
        require(type(file_id) is str and file_id in self.files, 404)
        item = self.files[file_id]
        item.check(owner)
        return item

    async def upload(self, owner, reader, writer):
        workspace = owner['workspaceId']
        self.prune(owner['revision'])
        require(workspace not in self.pending and len(self.files) + len(self.pending) < 4, 429)
        require(sum(item.owner['workspaceId'] == workspace for item in self.files.values()) < 2, 429)
        self.pending.add(workspace)
        source = None
        try:
            source = tempfile.TemporaryFile(dir='/tmp', buffering=0)
            await send(writer, {'ok': True})
            size = 0
            while True:
                length, = struct.unpack('>I', await reader.readexactly(4))
                if not length:
                    break
                require(length <= 65536, 400)
                size += length
                require(size <= UPLOAD_LIMIT, 413)
                require(source.write(await reader.readexactly(length)) == length, 503)
            require(signature(source) == owner['mime'], 415)
            authorize_binding(owner)
            item = Upload(owner, source, size)
            await send(writer, item.metadata)
            self.files[item.metadata['id']] = item
        except BaseException:
            if source:
                source.close()
            raise
        finally:
            self.pending.discard(workspace)


async def watch(owner, reader, parent, media):
    while True:
        await asyncio.sleep(1)
        try:
            require(not reader.at_eof(), 503)
            if owner['op'] == 'upload':
                authorize_binding(owner)
            else:
                authorize(owner, media.get('has_audio', False))
        except Failure as error:
            parent.cancel(error.status)
            return
        except Exception:
            parent.cancel(503)
            return


async def session(reader, writer, workspaces, uid, uploads):
    borrowed = None
    responded = False
    workspace = watcher = None
    status = None
    try:
        peer = writer.get_extra_info('socket')
        if hasattr(socket, 'SO_PEERCRED'):
            _, user, _ = struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        else:
            user = struct.unpack_from('II', peer.getsockopt(0, socket.LOCAL_PEERCRED, 128))[1]
        require(user == uid, 403)
        owner = await asyncio.wait_for(receive(reader), 3)
        action = owner.get('op')
        require(action in ('lease', 'upload', 'stat', 'delete'))
        extra = 'connectionId' if action == 'lease' else 'mime' if action == 'upload' else 'id'
        fields(owner, 'op keyId principalId workspaceId revision ' + extra)
        require(valid_revision(owner['revision']))
        require(all(identifier(owner[k]) for k in ('principalId', 'workspaceId', 'keyId')))
        require(owner['keyId'] not in SYNTHETIC_KEYS)
        if action != 'lease':
            authorize_binding(owner)
            if action == 'upload':
                require(owner['mime'] in ('video/mp4', 'video/webm'), 415)
                watcher = asyncio.create_task(watch(owner, reader, asyncio.current_task(), {}))
                async with deadline(90):
                    await uploads.upload(owner, reader, writer)
            else:
                item = uploads.lookup(owner, owner['id'])
                if action == 'delete':
                    uploads.discard(owner['id'])
                    await send(writer, {'ok': True})
                else:
                    await send(writer, item.metadata)
            responded = True
            return
        require(identifier(owner['connectionId']))
        authorize(owner)
        require(len(workspaces) < 2 and owner['workspaceId'] not in workspaces, 429)
        require(all(os.access(BIN / name, os.X_OK) for name in ('ffmpeg', 'ffprobe')), 503)
        workspace = owner['workspaceId']
        workspaces.add(workspace)
        meta = {}
        watcher = asyncio.create_task(watch(owner, reader, asyncio.current_task(), meta))
        async with deadline(90):
            with contextlib.ExitStack() as scratch:
                track = None
                reads = count = audio_ms = 0
                await send(writer, {'ok': True})
                while True:
                    request = await receive(reader)
                    op = request.get('op')
                    if op == 'close':
                        fields(request, 'op')
                        break
                    authorize(owner, meta.get('has_audio', False))
                    if op in ('probe', 'probe_file'):
                        require(not meta)
                        if op == 'probe_file':
                            fields(request, 'op id')
                            item = uploads.lookup(owner, request['id'])
                            require(not item.busy, 429)
                            borrowed = owner['_upload'] = item
                            item.busy = True
                            source = item.source
                        else:
                            fields(request, 'op size')
                            size = request['size']
                            require(type(size) is int and size > 0)
                            require(size <= 16*MIB, 413)
                            source = scratch.enter_context(tempfile.TemporaryFile(dir='/tmp', buffering=0))
                            while size:
                                block = await reader.readexactly(min(size, 65536))
                                require(source.write(block) == len(block), 503)
                                size -= len(block)
                        details, pts, audio = await probe(source, owner)
                        meta.update(details)
                        reply = meta
                    elif op == 'read':
                        require(meta)
                        indices = select(request, meta['duration_ms'], pts)
                        reads += 1
                        count += len(indices)
                        require(reads <= 4 and count <= 64, 422)
                        windows = request['windows']
                        if audio:
                            for window in windows:
                                length = window['end_ms'] - window['start_ms']
                                require(length >= 13, 422)
                                audio_ms += length
                            require(audio_ms <= 60000, 422)
                            if track is None:
                                track = await soundtrack(source, owner, *audio, meta['duration_ms'])
                        authorize(owner, bool(audio))
                        reply = await decode(source, meta, pts, indices, int(request['short_side']))
                        if audio:
                            authorize(owner, True)
                            reply['audio'] = [audio_window(track, w) for w in windows]
                    else:
                        require(op == 'check')
                        fields(request, 'op')
                        reply = {'ok': True}
                    authorize(owner, meta.get('has_audio', False))
                    await send(writer, reply)
                    del reply
    except Failure as error:
        status = error.status
    except asyncio.CancelledError as error:
        status = error.args[0] if error.args else 503
    except asyncio.TimeoutError:
        status = 504
    except (KeyError, ValueError, TypeError, ArithmeticError):
        status = 415
    except Exception:
        status = 503
    finally:
        if watcher:
            watcher.cancel()
        if borrowed:
            borrowed.busy = False
        if workspace:
            workspaces.remove(workspace)
        with contextlib.suppress(ConnectionError, asyncio.TimeoutError):
            if not responded:
                await asyncio.wait_for(send(writer, {'status': status} if status else {'ok': True}), 1)
        writer.close()


async def serve(uid):
    os.umask(0o077)
    global SEEKABLE, SYNC
    available = all(os.access(BIN / name, os.X_OK) for name in ('ffmpeg', 'ffprobe'))
    SEEKABLE = available and b'fd' in (await capability('-protocols')).split()
    modern = os.access(BIN / 'ffmpeg', os.X_OK) and b'-fps_mode' in await capability('-h', 'full')
    SYNC = ['-fps_mode', 'passthrough'] if modern else ['-vsync', '0']
    workspaces = set()
    uploads = Uploads()
    with (STATE / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        SOCKET.unlink(missing_ok=True)
        async def accept(reader, writer):
            await session(reader, writer, workspaces, uid, uploads)
        server = await asyncio.start_unix_server(accept, path=SOCKET, limit=8192)
        SOCKET.chmod(0o660)
        async with server:
            sweeper = asyncio.create_task(uploads.sweep())
            try:
                await server.serve_forever()
            finally:
                sweeper.cancel()
                uploads.close()


def gateway_uid():
    name = os.environ['ASTRA_GATEWAY_USER']
    require(identifier(name) and not name.isdecimal(), 503)
    account = pwd.getpwnam(name)
    require(account.pw_name == name and account.pw_uid not in (0, os.geteuid()), 503)
    return account.pw_uid


if __name__ == '__main__':
    asyncio.run(serve(gateway_uid()))
