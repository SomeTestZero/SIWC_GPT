#!/usr/bin/env python3
"""Probe upstream prompt-cache behaviour on one pinned gateway account.

Sends the same ~1600-token prefix twice per channel (responses with an explicit
prompt_cache_key, and chat) and prints the raw usage objects, so cached_tokens /
cache-write fields show whether the upstream writes and hits prompt cache on
that account type (siwc subscription-sharing vs codex OAuth).

Isolation: temporarily disables every other account via /accounts/toggle and
restores the previous enabled/disabled state afterwards (finally-block).

Example (on the gateway host):
  KEY=$(python3 ~/siwc-gateway/siwc_gateway.py key)
  python3 siwc_cache_probe.py --account acct14 --key "$KEY"
"""
import argparse
import json
import time
import urllib.error
import urllib.request

PREFIX_PARA = ("The gateway relays OpenAI-compatible requests to upstream subscription "
               "accounts. Prompt caching reduces repeated prefix cost when the upstream "
               "writes and hits cache entries for identical leading tokens. ")


def api(base, path, key, payload=None):
    req = urllib.request.Request(
        base.rstrip("/") + path,
        method="POST" if payload is not None else "GET",
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"{path} HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:300]}") from None


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--gateway", default="http://127.0.0.1:8318")
    ap.add_argument("--key", required=True)
    ap.add_argument("--key-file", help="read api_key from credentials.json instead of --key")
    ap.add_argument("--account", required=True, help="account id to pin, e.g. acct14")
    ap.add_argument("--model", help="default: first model listed for the account")
    ap.add_argument("--prefix-tokens", type=int, default=1600)
    ap.add_argument("--gap", type=float, default=3.0)
    args = ap.parse_args()
    key = args.key
    if args.key_file:
        with open(args.key_file, encoding="utf-8") as f:
            key = json.load(f)["api_key"]

    status = api(args.gateway, "/status", key)
    accts = status["accounts"]
    target = next(a for a in accts if a["id"] == args.account)
    model = args.model or (target.get("models") or ["gpt-5.6-sol"])[0]
    others = [a for a in accts if a["id"] != args.account]
    prev = {a["id"]: a["status"] for a in others}
    for a in others:
        if a["status"] != "disabled":
            api(args.gateway, "/accounts/toggle", key, {"id": a["id"], "enabled": False})
    if target["status"] == "disabled":
        api(args.gateway, "/accounts/toggle", key, {"id": args.account, "enabled": True})
    print(f"pinned={args.account} type={target['type']} model={model} "
          f"disabled_others={len(others)}", flush=True)

    prefix = (PREFIX_PARA * (args.prefix_tokens * 4 // len(PREFIX_PARA) + 1))
    question = prefix + "\n\nReply with the single word: OK."
    cache_key = f"cache-probe-{args.account}-{int(time.time())}"
    results = {}
    try:
        for channel in ("responses", "chat"):
            for i in (1, 2):
                if channel == "responses":
                    payload = {"model": model, "input": question, "stream": False,
                               "max_output_tokens": 16, "prompt_cache_key": cache_key}
                    path = "/v1/responses"
                else:
                    payload = {"model": model, "max_tokens": 16,
                               "messages": [{"role": "user", "content": question}]}
                    path = "/v1/chat/completions"
                t0 = time.time()
                r = api(args.gateway, path, key, payload)
                usage = r.get("usage")
                results[f"{channel}#{i}"] = usage
                print(f"{channel} send#{i} dur={time.time() - t0:.1f}s "
                      f"usage={json.dumps(usage, ensure_ascii=False)}", flush=True)
                if i == 1:
                    time.sleep(args.gap)
    finally:
        for a in others:
            if prev[a["id"]] != "disabled":
                api(args.gateway, "/accounts/toggle", key, {"id": a["id"], "enabled": True})
        print("restored other accounts", flush=True)
    print(json.dumps(results, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
