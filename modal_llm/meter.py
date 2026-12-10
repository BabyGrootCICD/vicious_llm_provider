"""Pure parts of the Modal credit meter (stdlib only, unit-tested in test_modal.py).

Modal's Starter plan gives a fixed amount of credit per **UTC calendar month** (the billing cycle
`Workspace.billing.summary()` uses). Two counts are kept and the higher one wins:

* our own: every GPU container adds (GPU + CPU + RAM rate) x its running seconds to a per-container
  key in a `modal.Dict`, so the count is current to the minute;
* Modal's: `metered_cost` of the workspace billing summary (authoritative, but it lags).

New GPU work is refused once the higher count reaches credit x safety ratio.
"""
from __future__ import annotations

import hmac
import time
from decimal import Decimal

# `modal billing rates`, read 2026-12-10 (USD per hour; memory per GiB-hour).
RATES_PER_HOUR = {
    "T4": Decimal("0.54"),
    "L4": Decimal("0.74"),
    "A10G": Decimal("0.99"),
    "cpu_core": Decimal("0.0473"),
    "memory_gib": Decimal("0.008"),
}
CONTAINER_PREFIX = "c/"
HEARTBEAT_KEY = "heartbeat"
#: A heartbeat older than this means no GPU container is running (containers beat every 30 s).
RUNNING_WINDOW_S = 120


def month_of(ts: float) -> str:
    """UTC calendar month, the Modal billing cycle."""
    return time.strftime("%Y-%m", time.gmtime(ts))


def hourly_cost(gpu: str, cpu: float, memory_mib: int) -> Decimal:
    if gpu not in RATES_PER_HOUR:
        raise ValueError(f"no rate for GPU {gpu!r}")
    return (RATES_PER_HOUR[gpu]
            + RATES_PER_HOUR["cpu_core"] * Decimal(str(cpu))
            + RATES_PER_HOUR["memory_gib"] * Decimal(memory_mib) / 1024)


def cost_usd(seconds: float, hourly: Decimal) -> Decimal:
    if seconds < 0:
        raise ValueError("seconds must be >= 0")
    return hourly * Decimal(str(seconds)) / 3600


def container_key(month: str, container_id: str) -> str:
    return f"{CONTAINER_PREFIX}{month}/{container_id}"


def own_total(items: dict, month: str) -> Decimal:
    """Sum of this month's per-container costs. A malformed value raises: unreadable means deny."""
    prefix = f"{CONTAINER_PREFIX}{month}/"
    return sum((Decimal(str(v)) for k, v in items.items() if isinstance(k, str) and k.startswith(prefix)),
               Decimal(0))


def usd_cap(monthly_credit: float, safety_ratio: float) -> Decimal:
    if not (0 < monthly_credit <= 30):
        raise ValueError("monthly credit must be 0 < x <= 30 (Starter plan)")
    if not (0 < safety_ratio <= 1):
        raise ValueError("safety ratio must be 0 < x <= 1")
    return (Decimal(str(monthly_credit)) * Decimal(str(safety_ratio))).quantize(Decimal("0.01"))


def used_usd(own: Decimal, billed_metered: Decimal | None) -> Decimal:
    """The higher of the two counts; Modal's own number may be unavailable (None)."""
    return max(own, billed_metered) if billed_metered is not None else own


def exhausted(used: Decimal, cap: Decimal) -> bool:
    return used >= cap


def is_running(heartbeat_ts: float | None, now: float) -> bool:
    return heartbeat_ts is not None and 0 <= now - heartbeat_ts <= RUNNING_WINDOW_S


def authorized(header: str | None, api_key: str) -> bool:
    """Constant-time bearer check; an empty configured key never authorizes."""
    if not api_key:
        return False
    return hmac.compare_digest((header or "").encode(), f"Bearer {api_key}".encode())


def prepare(body: dict, model_id: str, max_tokens: int, system_prompt: str) -> dict:
    """Pin the model, clamp output tokens, add the default system prompt if none is given."""
    out = dict(body)
    out["model"] = model_id
    for k in ("max_tokens", "max_completion_tokens"):
        out.pop(k, None)
    asked = body.get("max_completion_tokens", body.get("max_tokens"))
    out["max_tokens"] = min(asked, max_tokens) if isinstance(asked, int) and asked > 0 else max_tokens
    msgs = list(out["messages"])
    if system_prompt and not any(isinstance(m, dict) and m.get("role") == "system" for m in msgs):
        msgs.insert(0, {"role": "system", "content": system_prompt})
    out["messages"] = msgs
    return out
