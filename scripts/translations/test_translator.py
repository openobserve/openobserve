# Copyright 2026 OpenObserve Inc.
"""Run with: python3 -m unittest test_translator (from scripts/translations)."""

import unittest

import translator as t

LINK = "@:{'brand.autobot'}"


class ValidateTest(unittest.TestCase):
    def test_linked_messages(self):
        src = f"Create with {LINK}"
        cases = [
            (src, f"Mit {LINK} erstellen", True),
            (src, "Mit KI erstellen", False),
            (src, "Mit @:{'brand.other'} erstellen", False),
            (src, "Mit @:{'brand.autobot' erstellen", False),
            ("Save @:common.name", "@:common.name speichern", True),
            ("Mail a{'@'}b.c", "Post a{'@'}b.c", True),
            ("Mail us", "Post a@b.c", False),
        ]
        for source, out, accepted in cases:
            with self.subTest(out=out):
                self.assertEqual(t._validate(source, out), out if accepted else None)


class RetryTest(unittest.TestCase):
    def run_once(self, source, targets, state, outputs):
        """One full run; `outputs` maps locale -> translated leaves that passed validation."""
        counters = t.new_counters()
        done = {
            loc: t.build_locale(source, targets[loc], state, outputs.get(loc, {}), counters, loc)
            for loc in targets
        }
        return done, t.build_state(source, done, counters["failed_paths"])

    def pending(self, source, targets, state):
        return [loc for loc in targets if t.collect_pending_leaves(source, targets[loc], state, loc)]

    def test_failed_string_stays_pending_only_where_it_failed(self):
        for name, state, targets in [
            ("changed", {"m": {"k": t._hash("Old")}}, {"de-DE": {"m": {"k": "Alt"}}, "fr-FR": {"m": {"k": "Vieux"}}}),
            ("new", {}, {"de-DE": {}, "fr-FR": {}}),
        ]:
            with self.subTest(name):
                source = {"m": {"k": "New"}}
                key = ("m", "k")
                targets, state = self.run_once(source, targets, state, {"fr-FR": {key: "Neuf"}})
                self.assertEqual(self.pending(source, targets, state), ["de-DE"])

                self.assertEqual(self.pending({"m": {"k": "Newer"}}, targets, state), ["de-DE", "fr-FR"])

                targets, state = self.run_once(source, targets, state, {"de-DE": {key: "Neu"}})
                self.assertEqual(self.pending(source, targets, state), [])
                self.assertEqual(targets["fr-FR"], {"m": {"k": "Neuf"}})
                self.assertEqual(state, {"m": {"k": t._hash("New")}})


if __name__ == "__main__":
    unittest.main()
