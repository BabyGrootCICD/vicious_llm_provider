"""python3 -I -m unittest discover -s modal_llm  (stdlib only; does not import modal)."""
import calendar
import unittest
from decimal import Decimal

import meter


class MeterTest(unittest.TestCase):
    def test_month_is_utc_calendar_month(self):
        ts = calendar.timegm((2026, 12, 31, 23, 59, 59))
        self.assertEqual(meter.month_of(ts), "2026-12")
        self.assertEqual(meter.month_of(ts + 1), "2027-01")

    def test_hourly_cost_includes_cpu_and_memory(self):
        self.assertEqual(meter.hourly_cost("A10G", 2, 16384), Decimal("0.99") + Decimal("0.0946") + Decimal("0.128"))
        with self.assertRaises(ValueError):
            meter.hourly_cost("H100", 2, 16384)

    def test_cost_per_second(self):
        self.assertEqual(meter.cost_usd(3600, Decimal("1.2")), Decimal("1.2"))
        with self.assertRaises(ValueError):
            meter.cost_usd(-1, Decimal(1))

    def test_own_total_only_this_month(self):
        items = {"c/2026-12/a": "1.5", "c/2026-12/b": "0.25", "c/2026-11/a": "9", "heartbeat": 1.0}
        self.assertEqual(meter.own_total(items, "2026-12"), Decimal("1.75"))

    def test_unreadable_value_raises(self):
        with self.assertRaises(Exception):
            meter.own_total({"c/2026-12/a": "nope"}, "2026-12")

    def test_cap_and_bounds(self):
        self.assertEqual(meter.usd_cap(30, 0.8), Decimal("24.00"))
        for credit, ratio in ((31, 0.8), (0, 0.8), (30, 1.1), (30, 0)):
            with self.assertRaises(ValueError):
                meter.usd_cap(credit, ratio)

    def test_used_takes_higher_count(self):
        self.assertEqual(meter.used_usd(Decimal(3), Decimal(5)), Decimal(5))
        self.assertEqual(meter.used_usd(Decimal(3), None), Decimal(3))
        self.assertTrue(meter.exhausted(Decimal("24.00"), Decimal("24.00")))
        self.assertFalse(meter.exhausted(Decimal("23.99"), Decimal("24.00")))

    def test_running_window(self):
        self.assertTrue(meter.is_running(1000, 1100))
        self.assertFalse(meter.is_running(1000, 1000 + meter.RUNNING_WINDOW_S + 1))
        self.assertFalse(meter.is_running(None, 1000))

    def test_auth(self):
        self.assertTrue(meter.authorized("Bearer k", "k"))
        self.assertFalse(meter.authorized("Bearer x", "k"))
        self.assertFalse(meter.authorized(None, "k"))
        self.assertFalse(meter.authorized("Bearer ", ""))


class PrepareTest(unittest.TestCase):
    def test_pins_model_clamps_tokens_adds_system(self):
        out = meter.prepare({"model": "x", "max_tokens": 99999, "messages": [{"role": "user", "content": "hi"}]},
                            "m", 2048, "SYS")
        self.assertEqual(out["model"], "m")
        self.assertEqual(out["max_tokens"], 2048)
        self.assertEqual(out["messages"][0], {"role": "system", "content": "SYS"})

    def test_keeps_caller_system_and_smaller_limit(self):
        msgs = [{"role": "system", "content": "mine"}, {"role": "user", "content": "hi"}]
        out = meter.prepare({"max_completion_tokens": 100, "messages": msgs}, "m", 2048, "SYS")
        self.assertEqual(out["messages"], msgs)
        self.assertEqual(out["max_tokens"], 100)
        self.assertNotIn("max_completion_tokens", out)


if __name__ == "__main__":
    unittest.main()
