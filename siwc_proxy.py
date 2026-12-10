#!/usr/bin/env python3
"""SIWC Proxy — optional HTTP CONNECT proxy for localhost or trusted peers.

HTTPS is tunneled end-to-end (CONNECT, no MITM). Plain http:// absolute-URI
requests are forwarded too. The proxy can reach any destination reachable by
the host, so never expose it to untrusted clients.

  python3 siwc_proxy.py  # loopback 127.0.0.1:8319 by default

Set SIWC_PROXY_KEY to require Proxy-Authorization (Basic or Bearer).
Authentication is mandatory for non-loopback listeners.
"""

import argparse
import base64
import ipaddress
import json
import logging
import os
import secrets
import select
import socket
import socketserver
import sys
import time
import urllib.parse
from logging.handlers import RotatingFileHandler

BASE_DIR = os.path.expanduser(os.getenv("SIWC_DATA_DIR") or "~/.siwc-gateway")
LOG_PATH = os.path.join(BASE_DIR, "proxy.log")
BIND_HOST = "127.0.0.1"
PORT = 8319
CONNECT_TIMEOUT = 15              # upstream TCP connect timeout (s)
HEADER_TIMEOUT = 30               # client request-head read timeout (s)
IDLE_TIMEOUT = 600                # drop tunnels idle this long (s)
MAX_HEAD = 65536

log = logging.getLogger("siwc-proxy")
PROXY_KEY = None                  # required outside loopback; SIWC_PROXY_KEY or --key


def setup_logging():
    log.setLevel(logging.INFO)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(message)s")
    fh = RotatingFileHandler(LOG_PATH, maxBytes=5_000_000, backupCount=3)
    fh.setFormatter(fmt)
    sh = logging.StreamHandler(sys.stdout)
    sh.setFormatter(fmt)
    log.addHandler(fh)
    log.addHandler(sh)


def read_head(sock):
    """Read request line + headers; return (line, headers_dict, leftover_bytes)."""
    buf = b""
    while b"\r\n\r\n" not in buf:
        if len(buf) > MAX_HEAD:
            raise ValueError("header too large")
        chunk = sock.recv(4096)
        if not chunk:
            break
        buf += chunk
    if b"\r\n\r\n" not in buf:
        raise ValueError("incomplete request head")
    head, rest = buf.split(b"\r\n\r\n", 1)
    lines = head.decode("latin-1").split("\r\n")
    headers = {}
    for ln in lines[1:]:
        if ":" in ln:
            k, v = ln.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    return lines[0], headers, rest


def auth_ok(headers):
    if not PROXY_KEY:
        return True
    scheme, _, value = headers.get("proxy-authorization", "").partition(" ")
    key = PROXY_KEY.encode()
    if scheme.lower() == "bearer":
        return secrets.compare_digest(value.strip().encode(), key)
    if scheme.lower() == "basic":
        try:
            _, sep, password = base64.b64decode(value.strip(), validate=True).partition(b":")
        except ValueError:
            return False
        return bool(sep) and secrets.compare_digest(password, key)
    return False


def pump(c, r):
    """Blind bidirectional relay with half-close handling. Returns (up, down) bytes."""
    up = down = 0
    socks = [c, r]
    idle = time.monotonic()
    while socks:
        try:
            rd, _, _ = select.select(socks, [], [], 30)
        except (OSError, ValueError):
            break
        if not rd:
            if time.monotonic() - idle > IDLE_TIMEOUT:
                break
            continue
        idle = time.monotonic()
        for s in rd:
            other = r if s is c else c
            try:
                data = s.recv(65536)
            except OSError:
                data = b""
            if not data:                      # EOF: half-close toward the peer
                socks.remove(s)
                try:
                    other.shutdown(socket.SHUT_WR)
                except OSError:
                    pass
                continue
            try:
                other.sendall(data)
            except OSError:
                return up, down
            if s is c:
                up += len(data)
            else:
                down += len(data)
    return up, down


class ProxyHandler(socketserver.BaseRequestHandler):
    @staticmethod
    def reply(sock, code, reason, body=b"", extra=""):
        sock.sendall((f"HTTP/1.1 {code} {reason}\r\n{extra}"
                      f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
                      ).encode("latin-1") + body)

    def handle(self):
        c = self.request
        peer = self.client_address[0]
        c.settimeout(HEADER_TIMEOUT)
        t0 = time.monotonic()
        remote = None
        target = "?"
        try:
            line, headers, rest = read_head(c)
            parts = line.split()
            if len(parts) < 3:
                raise ValueError("bad request line")
            method, target = parts[0].upper(), parts[1]
            if not auth_ok(headers):
                self.reply(c, 407, "Proxy Authentication Required",
                           extra='Proxy-Authenticate: Basic realm="siwc-proxy"\r\n')
                log.warning("%s 407 %s %s", peer, method, target)
                return
            if method == "CONNECT":
                host, sep, port = target.rpartition(":")
                if not sep:
                    host, port = target, "443"
                port = int(port)
                remote = socket.create_connection((host.strip("[]"), port),
                                                  timeout=CONNECT_TIMEOUT)
                remote.settimeout(None)
                c.settimeout(None)
                c.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
                if rest:
                    remote.sendall(rest)
                up, down = pump(c, remote)
                log.info("%s CONNECT %s:%d up=%dB down=%dB %.1fs",
                         peer, host, port, up, down, time.monotonic() - t0)
            elif target.lower().startswith("http://"):
                u = urllib.parse.urlsplit(target)
                host = u.hostname
                port = u.port or 80
                remote = socket.create_connection((host, port), timeout=CONNECT_TIMEOUT)
                remote.settimeout(None)
                c.settimeout(None)
                path = u.path or "/"
                if u.query:
                    path += "?" + u.query
                fwd = [f"{method} {path} HTTP/1.1"]
                for k, v in headers.items():
                    if k in ("proxy-authorization", "proxy-connection"):
                        continue
                    fwd.append(f"{k}: {v}")
                if "host" not in headers:
                    fwd.append(f"Host: {u.netloc}")
                remote.sendall(("\r\n".join(fwd) + "\r\n\r\n").encode("latin-1") + rest)
                up, down = pump(c, remote)
                log.info("%s %s %s%s up=%dB down=%dB %.1fs",
                         peer, method, host, path.split("?")[0], up, down,
                         time.monotonic() - t0)
            elif target == "/" and method == "GET":
                body = json.dumps({"ok": True, "service": "siwc-proxy",
                                   "bind": f"{BIND_HOST}:{PORT}",
                                   "auth": bool(PROXY_KEY)}).encode()
                self.reply(c, 200, "OK", body, "Content-Type: application/json\r\n")
            else:
                self.reply(c, 400, "Bad Request", b"use CONNECT or absolute http:// URI")
                log.warning("%s 400 %s %s", peer, method, target)
        except (socket.timeout, ConnectionError) as e:
            log.debug("%s closed %s: %s", peer, target, e)
        except (ValueError, OSError) as e:
            log.warning("%s error %s: %s", peer, target, e)
            try:
                self.reply(c, 502, "Bad Gateway")
            except OSError:
                pass
        finally:
            for s in (c, remote):
                if s is not None:
                    try:
                        s.close()
                    except OSError:
                        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    global BIND_HOST, PORT, PROXY_KEY
    ap = argparse.ArgumentParser(description="SIWC CONNECT proxy (trusted networks only)")
    ap.add_argument("--host", default=os.getenv("SIWC_PROXY_HOST") or BIND_HOST)
    ap.add_argument("--port", type=int, default=os.getenv("SIWC_PROXY_PORT") or PORT)
    ap.add_argument("--key", default=os.getenv("SIWC_PROXY_KEY") or None,
                    help="proxy auth key (Basic/Bearer); prefer SIWC_PROXY_KEY")
    args = ap.parse_args()
    try:
        address = ipaddress.IPv4Address("127.0.0.1" if args.host == "localhost" else args.host)
    except ipaddress.AddressValueError:
        ap.error("--host must be localhost or a specific IPv4 address")
    if address.is_unspecified:
        ap.error("--host must not be a wildcard address")
    if not 1 <= args.port <= 65535:
        ap.error("--port must be between 1 and 65535")
    if not address.is_loopback and not (args.key or "").strip():
        ap.error("a non-loopback bind requires SIWC_PROXY_KEY (or --key)")
    BIND_HOST, PORT, PROXY_KEY = str(address), args.port, args.key
    os.umask(0o077)
    os.makedirs(BASE_DIR, exist_ok=True)
    setup_logging()
    srv = None
    for _ in range(40):                     # tolerate tailscale coming up late
        try:
            srv = Server((BIND_HOST, PORT), ProxyHandler)
            break
        except OSError as e:
            log.warning("bind %s:%s failed (%s); retry in 3s", BIND_HOST, PORT, e)
            time.sleep(3)
    if srv is None:
        log.error("cannot bind %s:%s; exiting", BIND_HOST, PORT)
        sys.exit(1)
    print(f"SIWC proxy listening on {BIND_HOST}:{PORT} "
          f"(auth={'on' if PROXY_KEY else 'off, loopback only'})", flush=True)
    log.info("proxy started on %s:%s auth=%s", BIND_HOST, PORT, bool(PROXY_KEY))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
