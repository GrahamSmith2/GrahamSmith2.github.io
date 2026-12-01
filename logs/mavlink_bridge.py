#!/usr/bin/env python3
"""Relay MAVLink between a ground station and the ArduPilot Log Viewer's live dashboard.

Your ground station keeps the USB/radio link and forwards a copy of the telemetry here; this
script passes it to the web page over a WebSocket, and passes the page's requests back.

    python mavlink_bridge.py                          # listen for UDP on 14551 (default)
    python mavlink_bridge.py --udp-connect 127.0.0.1:14550   # GCS is a UDP *host* (listening)
    python mavlink_bridge.py --tcp 127.0.0.1:14550           # GCS is a TCP host

Mission Planner: Ctrl+F > Mirror Stream > UDP to 127.0.0.1:14551, with write access.
QGroundControl: Application Settings > MAVLink > MAVLink forwarding to 127.0.0.1:14551.
MAVProxy:       --out udp:127.0.0.1:14551

Then open http://127.0.0.1:14552/ (the viewer, served by this script) and click
"Connect to Mission Planner". The public site works too once the browser allows it to reach
apps on this computer.
Standard library only. The WebSocket accepts only the origins in ALLOWED, so other websites
you visit cannot read the telemetry or send commands to the vehicle.
"""
import argparse
import asyncio
import base64
import hashlib
import re
import socket
import struct
import sys
import urllib.request
from pathlib import Path

# No 'null' origin: any website can produce it from a sandboxed iframe.
ALLOWED = [r'https://grahamsmith2\.github\.io', r'http://(localhost|127\.0\.0\.1)(:\d+)?']
SITE = 'https://grahamsmith2.github.io/logs/'   # where the viewer's files come from
PAGE_FILES = {'index.html': 'text/html', 'app.js': 'text/javascript', 'live.js': 'text/javascript',
              'parser.js': 'text/javascript', 'mavlink_defs.js': 'text/javascript', 'style.css': 'text/css'}
page_cache = {}
WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
clients = set()          # open WebSocket writers
to_gcs = None            # function that sends bytes back to the ground station
stats = {'in': 0, 'out': 0}


def log(*a):
    print(*a, flush=True)


# ---------- WebSocket (RFC 6455, binary frames only) ----------

def ws_frame(payload, opcode=2):
    n = len(payload)
    if n < 126:
        head = struct.pack('!BB', 0x80 | opcode, n)
    elif n < 65536:
        head = struct.pack('!BBH', 0x80 | opcode, 126, n)
    else:
        head = struct.pack('!BBQ', 0x80 | opcode, 127, n)
    return head + payload


async def ws_read(reader):
    b1, b2 = await reader.readexactly(2)
    opcode, masked, n = b1 & 0x0F, b2 & 0x80, b2 & 0x7F
    if n == 126:
        n, = struct.unpack('!H', await reader.readexactly(2))
    elif n == 127:
        n, = struct.unpack('!Q', await reader.readexactly(8))
    mask = await reader.readexactly(4) if masked else b'\0\0\0\0'
    data = bytearray(await reader.readexactly(n))
    for i in range(n):
        data[i] ^= mask[i % 4]
    return opcode, bytes(data)


async def handle_ws(reader, writer):
    peer = writer.get_extra_info('peername')
    try:
        request = (await reader.readuntil(b'\r\n\r\n')).decode('latin-1')
    except (asyncio.IncompleteReadError, asyncio.LimitOverrunError):
        writer.close()
        return
    headers = {k.strip().lower(): v.strip() for k, v in
               (line.split(':', 1) for line in request.split('\r\n')[1:] if ':' in line)}
    origin = headers.get('origin', '')
    key = headers.get('sec-websocket-key')
    if not key or 'websocket' not in headers.get('upgrade', '').lower():
        await serve_page(request.split(' ')[1] if ' ' in request else '/', writer)
        return
    if not any(re.fullmatch(p, origin) for p in ALLOWED):
        log(f'Refused a connection from {origin or "an unknown page"} (not an allowed origin)')
        writer.write(b'HTTP/1.1 403 Forbidden\r\n\r\n')
        await writer.drain()
        writer.close()
        return
    accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
    writer.write(('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                  f'Sec-WebSocket-Accept: {accept}\r\n\r\n').encode())
    await writer.drain()
    clients.add(writer)
    log(f'Viewer connected from {origin} ({peer[0]})')
    try:
        while True:
            opcode, data = await ws_read(reader)
            if opcode == 8:                      # close
                writer.write(ws_frame(b'', 8))
                break
            if opcode == 9:                      # ping
                writer.write(ws_frame(data, 10))
            elif opcode in (1, 2) and to_gcs:
                to_gcs(data)
                stats['out'] += 1
    except (asyncio.IncompleteReadError, ConnectionError):
        pass
    finally:
        clients.discard(writer)
        writer.close()
        log('Viewer disconnected')


async def serve_page(path, writer):
    """Serve the viewer at http://127.0.0.1:<ws-port>/.

    A page from your own computer may talk to the bridge without the browser's "local network
    access" permission, which a public website needs. Files next to this script are used if
    present (a checkout of the viewer); otherwise they are fetched once from SITE.
    """
    name = path.split('?')[0].lstrip('/') or 'index.html'   # ?v=N only defeats browser caches
    if name not in PAGE_FILES:
        body, status, ctype = b'Not found', '404 Not Found', 'text/plain'
    else:
        if name not in page_cache:
            local = Path(__file__).resolve().parent / name
            try:
                page_cache[name] = local.read_bytes() if local.is_file() else \
                    await asyncio.to_thread(lambda: urllib.request.urlopen(SITE + name, timeout=15).read())
            except OSError as e:
                log(f'Could not get {name} from {SITE}: {e}')
        body = page_cache.get(name)
        status, ctype = ('200 OK', PAGE_FILES[name]) if body else ('502 Bad Gateway', 'text/plain')
        body = body or b'The viewer could not be downloaded; check the internet connection.'
    writer.write((f'HTTP/1.1 {status}\r\nContent-Type: {ctype}; charset=utf-8\r\n'
                  f'Content-Length: {len(body)}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n').encode() + body)
    await writer.drain()
    writer.close()


def to_viewers(data):
    stats['in'] += 1
    frame = ws_frame(data)
    for w in list(clients):
        if w.is_closing():
            clients.discard(w)
        else:
            w.write(frame)


# ---------- ground-station side ----------

def udp_socket(bind):
    """A non-blocking UDP socket.

    On Windows, sending to a closed port makes the next receive fail with "connection reset".
    The default (proactor) event loop then stops reading the socket for good, so the bridge
    would go deaf whenever the ground station restarts; main() therefore runs on the selector
    loop, which reports the error to error_received() and keeps reading.
    """
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind(bind)
    sock.setblocking(False)
    return sock


class Udp(asyncio.DatagramProtocol):
    def __init__(self, remote=None):
        self.fixed = remote is not None          # --udp-connect: always talk to that address
        self.remote = remote                     # otherwise: whoever last sent us MAVLink

    def connection_made(self, transport):
        global to_gcs
        self.transport = transport
        to_gcs = lambda b: self.remote and self.transport.sendto(b, self.remote)

    def datagram_received(self, data, addr):
        if not self.fixed and addr != self.remote:
            log(f'Receiving MAVLink from {addr[0]}:{addr[1]}')
            self.remote = addr
        to_viewers(data)

    def error_received(self, exc):
        pass                                     # a peer went away; keep listening


async def run_tcp(host, port):
    global to_gcs
    while True:
        try:
            reader, writer = await asyncio.open_connection(host, port)
        except OSError as e:
            log(f'Cannot reach {host}:{port} ({e.strerror}); retrying in 3 s')
            await asyncio.sleep(3)
            continue
        log(f'Connected to the ground station at {host}:{port}')
        to_gcs = writer.write
        try:
            while data := await reader.read(4096):
                to_viewers(data)
        except ConnectionError:
            pass
        to_gcs = None
        log('Ground station closed the TCP link; reconnecting')
        await asyncio.sleep(1)


def hostport(s):
    host, _, port = s.rpartition(':')
    return host or '127.0.0.1', int(port)


async def report():
    last = dict(stats)
    while True:
        await asyncio.sleep(10)
        log(f'{(stats["in"] - last["in"]) / 10:.0f} packets/s from the vehicle, '
            f'{stats["out"] - last["out"]} requests sent back, {len(clients)} viewer(s)')
        last = dict(stats)


async def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group()
    g.add_argument('--udp-listen', type=int, default=14551, metavar='PORT', help='receive UDP here (default 14551)')
    g.add_argument('--udp-connect', metavar='HOST:PORT', help='send to a ground station that listens on UDP')
    g.add_argument('--tcp', metavar='HOST:PORT', help='connect to a ground station that listens on TCP')
    ap.add_argument('--ws-port', type=int, default=14552, help='WebSocket port for the viewer (default 14552)')
    ap.add_argument('--allow-origin', action='append', default=[], metavar='URL',
                    help='also accept this page origin, e.g. https://example.com')
    args = ap.parse_args()
    ALLOWED.extend(re.escape(o.rstrip('/')) for o in args.allow_origin)

    loop = asyncio.get_running_loop()
    await asyncio.start_server(handle_ws, '127.0.0.1', args.ws_port)
    log(f'Viewer: open http://127.0.0.1:{args.ws_port}/ and click "Connect to Mission Planner"')
    if args.tcp:
        asyncio.ensure_future(run_tcp(*hostport(args.tcp)))
    elif args.udp_connect:
        remote = hostport(args.udp_connect)
        _, proto = await loop.create_datagram_endpoint(lambda: Udp(remote), sock=udp_socket(('0.0.0.0', 0)))
        # A ground station listening on UDP only answers once it hears from us: send a GCS heartbeat.
        hb = bytes([0xFD, 9, 0, 0, 0, 253, 190, 0, 0, 0, 0, 0, 0, 0, 6, 8, 0, 4, 3])
        crc = 0xFFFF
        for b in hb[1:] + bytes([50]):
            t = (b ^ crc) & 0xFF
            t = (t ^ (t << 4)) & 0xFF
            crc = ((crc >> 8) ^ (t << 8) ^ (t << 3) ^ (t >> 4)) & 0xFFFF
        proto.transport.sendto(hb + struct.pack('<H', crc), remote)
        log(f'Talking UDP to the ground station at {remote[0]}:{remote[1]}')
    else:
        await loop.create_datagram_endpoint(lambda: Udp(), sock=udp_socket(('127.0.0.1', args.udp_listen)))
        log(f'Ground station: forward MAVLink to UDP 127.0.0.1:{args.udp_listen}')
    await report()


if __name__ == '__main__':
    try:
        if sys.platform == 'win32':   # see udp_socket(): the proactor loop stops reading UDP after a reset
            asyncio.SelectorEventLoop().run_until_complete(main())
        else:
            asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
    except OSError as e:
        sys.exit(f'Could not start: {e}. Is another bridge already running?')
