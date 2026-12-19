#!/usr/bin/env python3
"""Batch-add SIWC/Codex accounts to a running SIWC Gateway via automated browser login.

Input file: one account per line, `email----password----totp_secret`
(optionally a 4th field: a mail-code API URL polled when the login flow asks
for an emailed verification code instead of / after rejecting TOTP).
The secret is the base32 authenticator key; lines starting with # are ignored.

For each account the script:
  1. GET  /login/new?type=siwc  -> fresh PKCE authorize URL (new device UUID)
  2. drives a brand-new browser context (fresh cookies/storage = fresh device,
     which avoids the per-browser "device limit" on auth.openai.com)
  3. logs in with email + password + generated TOTP, clicks through consent
  4. captures the http://127.0.0.1:1455/auth/callback?... redirect URL
  5. POST /login/submit         -> gateway exchanges the code and stores tokens

Runs inside the official Playwright docker image on the gateway host, e.g.:
  docker run --rm --network host \
    -v ~/siwc-automation:/work -v ~/siwc-gateway:/data:ro \
    -e HOME=/tmp --user 1000:1000 \
    mcr.microsoft.com/playwright/python:v1.66.0-jammy \
    python3 /work/siwc_add_accounts.py --accounts /work/accounts.txt \
      --key-file /data/credentials.json --gateway http://100.64.0.6:8318

No credentials are stored in this file. Screenshots on failure go to --shots-dir.
"""
import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import struct
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CALLBACK_MARKERS = ("127.0.0.1:1455", "localhost:1455")
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/160.0.0.0 Safari/537.36")

EMAIL_SEL = ['input[type="email"]', 'input[name="username"]', 'input[name="email"]',
             'input[autocomplete="username"]', 'input[id="email-input"]']
PASSWORD_SEL = ['input[type="password"]', 'input[name="password"]']
OTP_SEL = ['input[name="code"]', 'input[autocomplete="one-time-code"]',
           'input[name="otp"]', 'input[inputmode="numeric"]', 'input[type="tel"]']
SUBMIT_SEL = ['button[type="submit"]', 'button:has-text("Continue")',
              'button:has-text("Next")', 'button:has-text("继续")', 'button:has-text("下一步")']
CONSENT_SEL = ['button:has-text("Allow")', 'button:has-text("Authorize")',
               'button:has-text("Accept")', 'button:has-text("Agree")',
               'button:has-text("Continue")', 'button:has-text("允许")',
               'button:has-text("授权")', 'button:has-text("同意")']
BAD_PHRASES = ["too many devices", "device limit", "maximum number of devices",
               "reached the maximum", "unusual activity", "you have been blocked",
               "account has been suspended", "account has been deactivated",
               "deleted or deactivated", "account_deactivated", "you do not have an account",
               "verify you are human", "设备数", "设备数量", "too many requests"]
CAPTCHA_SEL = ['iframe[src*="arkose"]', 'iframe[src*="funcaptcha"]',
               'iframe[title*="challenge"]', 'iframe[src*="captcha"]']
WRONG_CODE = ["invalid code", "incorrect code", "wrong code", "code is invalid",
              "invalid verification", "doesn't match", "did not match", "code expired"]


def totp(secret, digits=6, period=30):
    s = secret.strip().upper().replace(" ", "")
    key = base64.b32decode(s + "=" * (-len(s) % 8))
    counter = int(time.time()) // period
    h = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    o = h[-1] & 0x0F
    code = (struct.unpack(">I", h[o:o + 4])[0] & 0x7FFFFFFF) % (10 ** digits)
    return str(code).zfill(digits)


def totp_fresh(secret):
    """Avoid submitting a code that expires mid-flight."""
    rem = time.time() % 30
    if rem > 25:
        time.sleep(30 - rem + 0.5)
    return totp(secret)


def api(base, path, key, payload=None):
    req = urllib.request.Request(
        base.rstrip("/") + path,
        method="POST" if payload is not None else "GET",
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:300]
        raise RuntimeError(f"{path} -> HTTP {e.code}: {body}") from None


def first_visible(page, selectors):
    for s in selectors:
        try:
            loc = page.locator(s).first
            if loc.is_visible():
                return loc
        except Exception:
            continue
    return None


def click_submit(page, fallback_input=None):
    btn = first_visible(page, SUBMIT_SEL)
    if btn:
        try:
            btn.click(timeout=5000)
            return
        except Exception:
            pass
    if fallback_input:
        try:
            fallback_input.press("Enter")
        except Exception:
            pass


class LoginError(RuntimeError):
    pass


class CallbackCatcher(BaseHTTPRequestHandler):
    """Listen on the OAuth redirect port so the callback URL is observable."""
    captured = []

    def do_GET(self):
        self.__class__.captured.append("http://127.0.0.1:1455" + self.path)
        body = b"<html><body><h3>Authorization captured. You can close this tab.</h3></body></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


def start_catcher():
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", 1455), CallbackCatcher)
    except OSError as e:
        print(f"warning: cannot bind 127.0.0.1:1455 ({e}); relying on request events", flush=True)
        return None
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def wants_email_code(text):
    if "authenticator" in text:
        return False
    return any(k in text for k in ("sent to", "sent a code", "check your email",
                                   "inbox", "email code", "we emailed", "code we sent"))


def fetch_mail_code(url, deadline):
    """Poll a getcode-style mail API until a numeric code arrives."""
    end = min(deadline, time.time() + 120)
    last = ""
    while time.time() < end:
        try:
            with urllib.request.urlopen(url, timeout=20) as r:
                raw = r.read().decode("utf-8", "replace")
            last = raw[:200]
            try:
                d = json.loads(raw)
            except ValueError:
                d = None
            c = d.get("code") if isinstance(d, dict) else None
            if isinstance(c, (str, int)) and str(c).strip().isdigit():
                return str(c).strip()
            m = re.findall(r"\b(\d{6,8})\b", raw)
            if m:
                return m[-1]
        except Exception as e:
            last = str(e)[:120]
        time.sleep(5)
    raise LoginError(f"mail code not arrived (last response: {last})")


def pick_callback(captured):
    """Ignore favicon/asset requests to the callback port; need code+state."""
    for u in reversed(captured):
        if "code=" in u and "state=" in u:
            return u
    return None


def drive_login(page, email, password, secret, shots_dir, tag, timeout, captured,
                mail_url=None):
    done = set()
    deadline = time.time() + timeout

    def shot(name):
        try:
            os.makedirs(shots_dir, exist_ok=True)
            p = os.path.join(shots_dir, f"{tag}_{name}.png")
            page.screenshot(path=p, full_page=True)
            print(f"    screenshot: {p}", flush=True)
        except Exception:
            pass

    while time.time() < deadline:
        cb = pick_callback(captured)
        if cb:
            q = urllib.parse.urlparse(cb)
            print(f"    callback captured: {q.scheme}://{q.netloc}{q.path} "
                  f"params={sorted(urllib.parse.parse_qs(q.query).keys())}", flush=True)
            return cb
        url = page.url
        if any(m in url for m in CALLBACK_MARKERS) and "code=" in url:
            return url
        try:
            text = page.inner_text("body", timeout=2000)[:4000].lower()
        except Exception:
            text = ""
        for bad in BAD_PHRASES:
            if bad in text:
                shot("blocked")
                raise LoginError(f"blocked phrase detected: {bad!r} (url={url})")
        if first_visible(page, CAPTCHA_SEL):
            shot("captcha")
            raise LoginError(f"captcha challenge shown (url={url})")

        if "email" not in done:
            el = first_visible(page, EMAIL_SEL)
            if el:
                el.fill(email)
                pw = first_visible(page, PASSWORD_SEL)
                if pw:  # combined identifier+password page
                    pw.fill(password)
                    done.add("password")
                click_submit(page, el)
                done.add("email")
                print("    step: email submitted", flush=True)
                page.wait_for_timeout(1500)
                continue
        if "password" not in done:
            el = first_visible(page, PASSWORD_SEL)
            if el:
                el.fill(password)
                click_submit(page, el)
                done.add("password")
                print("    step: password submitted", flush=True)
                page.wait_for_timeout(1500)
                continue
        if "otp" in done and "mailcode" not in done and mail_url:
            if any(w in text for w in WRONG_CODE):
                el = first_visible(page, OTP_SEL)
                if el:
                    el.fill(fetch_mail_code(mail_url, deadline))
                    click_submit(page, el)
                    done.add("mailcode")
                    print("    step: email code submitted (TOTP rejected)", flush=True)
                    page.wait_for_timeout(1500)
                    continue
        if "otp" not in done and "mailcode" not in done:
            el = first_visible(page, OTP_SEL)
            if el:
                if mail_url and wants_email_code(text):
                    el.fill(fetch_mail_code(mail_url, deadline))
                    done.add("mailcode")
                    print("    step: email code submitted", flush=True)
                else:
                    el.fill(totp_fresh(secret))
                    done.add("otp")
                    print("    step: TOTP submitted", flush=True)
                click_submit(page, el)
                page.wait_for_timeout(1500)
                continue
        btn = first_visible(page, CONSENT_SEL)
        if btn:
            try:
                btn.click(timeout=5000)
                print("    step: consent/continue clicked", flush=True)
            except Exception:
                pass
            page.wait_for_timeout(1500)
            continue
        page.wait_for_timeout(800)
    shot("timeout")
    raise LoginError(f"timeout waiting for callback; last url={page.url}")


def parse_accounts(path):
    out = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split("----")
            if len(parts) not in (3, 4):
                raise SystemExit(f"bad line (need email----password----secret[----mailurl]): {line[:40]}...")
            p = [x.strip() for x in parts]
            out.append((p[0], p[1], p[2], p[3] if len(p) == 4 else None))
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--accounts", required=True, help="file with email----password----totp lines")
    ap.add_argument("--gateway", default=os.environ.get("SIWC_GATEWAY_URL", "http://100.64.0.6:8318"))
    ap.add_argument("--key", help="gateway API key (else read --key-file)")
    ap.add_argument("--key-file", default="/data/credentials.json", help="gateway credentials.json")
    ap.add_argument("--type", default="siwc", choices=["siwc", "codex"])
    ap.add_argument("--timeout", type=int, default=150, help="seconds per login attempt")
    ap.add_argument("--attempts", type=int, default=2)
    ap.add_argument("--only", help="only process accounts whose email contains this substring")
    ap.add_argument("--shots-dir", default="/work/shots")
    ap.add_argument("--proxy", help="optional proxy for browser traffic, e.g. socks5://host:port")
    ap.add_argument("--headed", action="store_true", help="needs a display (xvfb)")
    ap.add_argument("--print-callback", action="store_true",
                    help="print 'CALLBACK <url>' instead of submitting (gateway auto-relogin)")
    ap.add_argument("--delay", type=float, default=5.0, help="seconds between accounts")
    args = ap.parse_args()

    key = args.key
    if not key:
        with open(args.key_file, encoding="utf-8") as f:
            key = json.load(f)["api_key"]
    accounts = parse_accounts(args.accounts)
    if args.only:
        accounts = [a for a in accounts if args.only in a[0]]
    print(f"gateway={args.gateway} type={args.type} accounts={len(accounts)}", flush=True)

    from playwright.sync_api import sync_playwright
    added, failed = [], []
    srv = start_catcher()
    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=not args.headed, channel="chromium",
            args=["--disable-blink-features=AutomationControlled", "--no-sandbox"])
        for email, password, secret, mail_url in accounts:
            tag = email.split("@")[0]
            ok = False
            for attempt in range(1, args.attempts + 1):
                print(f"[{email}] attempt {attempt}/{args.attempts}", flush=True)
                ctx = browser.new_context(
                    viewport={"width": 1366, "height": 900}, locale="en-US",
                    user_agent=UA, proxy={"server": args.proxy} if args.proxy else None)
                ctx.add_init_script(
                    "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})")
                page = ctx.new_page()
                captured = CallbackCatcher.captured
                captured.clear()
                page.on("request", lambda r: captured.append(r.url)
                        if any(m in r.url for m in CALLBACK_MARKERS) else None)
                try:
                    pend = api(args.gateway, "/login/new?type=" + args.type, key)
                    page.goto(pend["authorize_url"], wait_until="domcontentloaded", timeout=60000)
                    cb = drive_login(page, email, password, secret, args.shots_dir,
                                     f"{tag}_a{attempt}", args.timeout, captured, mail_url)
                    if args.print_callback:
                        print(f"CALLBACK {cb}", flush=True)
                        added.append({"email": email, "id": None})
                        ok = True
                        break
                    res = api(args.gateway, "/login/submit", key, {"callback_url": cb})
                    acct = res.get("account", {})
                    print(f"[{email}] ADDED id={acct.get('id')} status={acct.get('status')}", flush=True)
                    added.append({"email": email, "id": acct.get("id")})
                    ok = True
                    break
                except Exception as e:
                    print(f"[{email}] FAILED: {e}", flush=True)
                finally:
                    ctx.close()
            if not ok:
                failed.append(email)
            time.sleep(args.delay)
        browser.close()
    if srv:
        srv.shutdown()
    print(json.dumps({"added": added, "failed": failed}, ensure_ascii=False), flush=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
