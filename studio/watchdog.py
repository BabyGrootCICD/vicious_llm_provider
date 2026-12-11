#!/usr/bin/env python3
"""Cloud Studio GPU watchdog: the only thing that keeps the free GPU workspace inside its quota.

The free high-performance workspace has no API ("免费高性能工作空间暂不支持 API 调用",
https://cloud.tencent.com/document/api/1039/80553), so nothing outside can see or stop it, and
past the free 10,000 min/month Tencent bills pay-as-you-go. This process, started first by
start.sh, therefore:

  * counts every minute the machine is up (plus BOOT_OVERHEAD_MIN per boot, for the time
    before it started), persisted on disk per Beijing-time calendar month;
  * reports the count to the gateway (/v1/studio/usage) and adopts the higher of the two counts,
    so a rebuilt workspace continues from the real total;
  * shuts the machine down after IDLE_MIN minutes without a request through proxy.py, and at
    the cap (80% of the free minutes), including straight after boot when the cap is reached.

Stdlib only. Config via env (see env.example).
"""
import datetime as _dt
import json
import os
import subprocess
import sys
import time
import urllib.request

STATE_DIR = os.path.expanduser(os.environ.get("ZC_STUDIO_DIR", "~/.zc-studio"))
STATE_FILE = os.path.join(STATE_DIR, "minutes.json")
ACTIVITY_FILE = os.path.join(STATE_DIR, "last_activity")
LOG_FILE = os.path.join(STATE_DIR, "watchdog.log")

CAP = int(os.environ.get("ZC_STUDIO_MINUTE_CAP", "8000"))  # 80% of 10,000 free minutes
IDLE_MIN = int(os.environ.get("ZC_STUDIO_IDLE_MIN", "10"))
BOOT_OVERHEAD_MIN = int(os.environ.get("ZC_STUDIO_BOOT_OVERHEAD_MIN", "3"))
GATEWAY = os.environ.get("ZC_GATEWAY_URL", "").rstrip("/")
GATEWAY_TOKEN = os.environ.get("ZC_GATEWAY_TOKEN", "")
SHUTDOWN_CMD = os.environ.get(
    "ZC_STUDIO_SHUTDOWN_CMD",
    "sudo -n shutdown -h now || shutdown -h now || sudo -n poweroff || poweroff",
)
CST = _dt.timezone(_dt.timedelta(hours=8))


def month_of(ts: float) -> str:
    return _dt.datetime.fromtimestamp(ts, CST).strftime("%Y-%m")


def load_state(path: str, month: str) -> dict:
    try:
        with open(path) as f:
            s = json.load(f)
        if s.get("month") == month and isinstance(s.get("minutes"), (int, float)) and s["minutes"] >= 0:
            return {"month": month, "minutes": int(s["minutes"])}
    except (OSError, ValueError):
        pass
    return {"month": month, "minutes": 0}


def save_state(path: str, state: dict) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f)
    os.replace(tmp, path)


def decide(minutes: int, cap: int, idle_seconds: float, idle_min: int) -> str | None:
    """Reason to shut down now, or None."""
    if minutes >= cap:
        return f"monthly cap reached ({minutes}/{cap} min)"
    if idle_seconds >= idle_min * 60:
        return f"idle for {int(idle_seconds // 60)} min (limit {idle_min})"
    return None


def merge_remote(local: int, cap: int, remote: dict | None) -> tuple[int, int]:
    """Adopt the gateway's count when higher, and its cap when lower (never the other way)."""
    if not remote:
        return local, cap
    used = remote.get("minutes_used")
    rcap = remote.get("minutes_cap")
    if isinstance(used, (int, float)) and used > local:
        local = int(used)
    if isinstance(rcap, (int, float)) and 0 < rcap < cap:
        cap = int(rcap)
    return local, cap


def heartbeat(minutes: int) -> dict | None:
    if not GATEWAY or not GATEWAY_TOKEN:
        return None
    req = urllib.request.Request(
        f"{GATEWAY}/v1/studio/usage",
        data=json.dumps({"minutes": minutes}).encode(),
        headers={"authorization": f"Bearer {GATEWAY_TOKEN}", "content-type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.load(r)
    except Exception as e:  # network / gateway paused: keep counting locally
        log(f"heartbeat failed: {e}")
        return None


def idle_seconds(now: float, started: float) -> float:
    try:
        last = os.path.getmtime(ACTIVITY_FILE)
    except OSError:
        last = 0.0
    return now - max(last, started)


def log(msg: str) -> None:
    line = f"{_dt.datetime.now(CST).isoformat(timespec='seconds')} {msg}"
    print(line, flush=True)
    try:
        with open(LOG_FILE, "a") as f:
            f.write(line + "\n")
    except OSError:
        pass


def shutdown(reason: str) -> None:
    log(f"SHUTDOWN: {reason}")
    subprocess.run(["pkill", "-f", "ollama"], check=False)  # stop serving even if poweroff fails
    subprocess.run(SHUTDOWN_CMD, shell=True, check=False)
    # Still alive (no permission?): keep the GPU unused and say so loudly every minute.
    while True:
        log("STILL RUNNING after shutdown attempt: stop the workspace in the Cloud Studio console NOW")
        time.sleep(60)


def main() -> int:
    os.makedirs(STATE_DIR, exist_ok=True)
    started = time.time()
    state = load_state(STATE_FILE, month_of(started))
    state["minutes"] += BOOT_OVERHEAD_MIN
    cap = CAP
    state["minutes"], cap = merge_remote(state["minutes"], cap, heartbeat(state["minutes"]))
    save_state(STATE_FILE, state)
    log(f"started: {state['minutes']}/{cap} min this month ({state['month']}), idle stop {IDLE_MIN} min")
    if (reason := decide(state["minutes"], cap, 0, IDLE_MIN)):
        shutdown(reason)
    while True:
        time.sleep(60)
        now = time.time()
        month = month_of(now)
        if month != state["month"]:
            state = {"month": month, "minutes": 0}
        state["minutes"] += 1
        state["minutes"], cap = merge_remote(state["minutes"], cap, heartbeat(state["minutes"]))
        save_state(STATE_FILE, state)
        if (reason := decide(state["minutes"], cap, idle_seconds(now, started), IDLE_MIN)):
            shutdown(reason)


if __name__ == "__main__":
    sys.exit(main())
