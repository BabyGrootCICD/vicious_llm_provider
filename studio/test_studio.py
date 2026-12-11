"""python3 -I -m unittest discover -s studio  (stdlib only; proxy helpers need no aiohttp at import time)."""
import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def load(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, f"{name}.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# proxy.py imports aiohttp; stub it so the pure helpers can be tested anywhere.
if "aiohttp" not in sys.modules:
    stub = types.ModuleType("aiohttp")
    stub.ClientSession = stub.ClientTimeout = object
    stub.web = types.SimpleNamespace(middleware=lambda f: f, Request=object, Response=object, StreamResponse=object, Application=object)
    sys.modules["aiohttp"] = stub

wd = load("watchdog")
px = load("proxy")


class Watchdog(unittest.TestCase):
    def test_decide(self):
        self.assertIsNone(wd.decide(10, 8000, 9 * 60, 10))
        self.assertIn("idle", wd.decide(10, 8000, 10 * 60, 10))
        self.assertIn("cap", wd.decide(8000, 8000, 0, 10))

    def test_merge_never_lowers_count_or_raises_cap(self):
        self.assertEqual(wd.merge_remote(100, 8000, None), (100, 8000))
        self.assertEqual(wd.merge_remote(100, 8000, {"minutes_used": 500, "minutes_cap": 9000}), (500, 8000))
        self.assertEqual(wd.merge_remote(600, 8000, {"minutes_used": 500, "minutes_cap": 7000}), (600, 7000))
        self.assertEqual(wd.merge_remote(600, 8000, {"minutes_used": "x", "minutes_cap": 0}), (600, 8000))

    def test_month_is_beijing_time(self):
        import datetime as dt
        ts = dt.datetime(2026, 11, 30, 16, 0, tzinfo=dt.timezone.utc).timestamp()
        self.assertEqual(wd.month_of(ts), "2026-12")
        self.assertEqual(wd.month_of(ts - 1), "2026-11")

    def test_state_roundtrip_and_new_month(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "m.json")
            self.assertEqual(wd.load_state(p, "2026-12"), {"month": "2026-12", "minutes": 0})
            wd.save_state(p, {"month": "2026-12", "minutes": 42})
            self.assertEqual(wd.load_state(p, "2026-12")["minutes"], 42)
            self.assertEqual(wd.load_state(p, "2027-01")["minutes"], 0)
            with open(p, "w") as f:
                f.write("garbage")
            self.assertEqual(wd.load_state(p, "2026-12")["minutes"], 0)


class Proxy(unittest.TestCase):
    def body(self, text):
        return {"model": "m", "messages": [{"role": "system", "content": "s"}, {"role": "user", "content": text}]}

    def test_search_query(self):
        self.assertEqual(px.search_query(self.body("/search  red team tools ")), "red team tools")
        self.assertIsNone(px.search_query(self.body("hello /search x")))
        self.assertIsNone(px.search_query(self.body("/search ")))
        self.assertIsNone(px.search_query({"messages": []}))

    def test_augment_inserts_sources_before_question(self):
        b = self.body("/search q")
        out = px.augment(b, "q", [{"title": "T", "url": "https://u", "content": "c"}])
        self.assertEqual(out["messages"][-1], {"role": "user", "content": "q"})
        self.assertEqual(out["messages"][-2]["role"], "system")
        self.assertIn("[1] T - https://u", out["messages"][-2]["content"])
        self.assertEqual(b["messages"][-1]["content"], "/search q", "input not mutated")
        empty = px.augment(self.body("/search q"), "q", [])
        self.assertIn("no results", empty["messages"][-2]["content"])


if __name__ == "__main__":
    unittest.main()
