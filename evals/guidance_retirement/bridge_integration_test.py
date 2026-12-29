"""Explicit integration checks; starts existing isolated fixture processes, no model."""

import copy
import json
import tempfile
import unittest
from pathlib import Path

from evaluate import Bridge, cells, compare, evaluate, freeze


class BridgeIntegrationTests(unittest.TestCase):
    def test_signed_bug_and_repair_through_real_parent(self):
        root = Path(__file__).resolve().parents[2]
        spec = json.loads(Path(__file__).with_name("experiment.json").read_text())
        cell = next(c for c in cells(spec) if c["task"] == "signed-result")
        task = next(t for t in spec["tasks"] if t["id"] == cell["task"])
        bridge = Bridge(root)
        for files, expected, missed in [
            (task["input"], False, 1),
            (task["expected"], True, 0),
        ]:
            reply = {
                "ok": True,
                "text": json.dumps({"files": files}),
                "attempts": [
                    {
                        "servedModels": [spec["settings"]["model"]],
                        "servedEffort": spec["settings"]["effort"],
                    }
                ],
            }
            row = evaluate(
                spec,
                cell,
                reply,
                lambda text: bridge("decode", text=text),
                lambda fixture, files: bridge("execute", fixture=fixture, files=files),
            )
            self.assertEqual(row["correct"], expected)
            self.assertEqual(row["missedMaterialDefects"], missed)
            self.assertEqual(row["execution"]["isolation"], "worker-container")
            if not expected:
                self.assertIn("behaviour", row["execution"]["failures"])

    def test_failed_preflight_leaves_recorded_reply_directory_empty(self):
        root = Path(__file__).resolve().parents[2]
        spec = json.loads(Path(__file__).with_name("experiment.json").read_text())
        spec["candidates"] = spec["candidates"][:1]
        spec["tasks"] = [t for t in spec["tasks"] if t["id"] == "signed-result"]
        spec = freeze(spec)
        broken = copy.deepcopy(spec)
        broken["tasks"][0]["expected"] = broken["tasks"][0]["input"]
        bridge = Bridge(root)
        with tempfile.TemporaryDirectory(prefix="guidance-6266-") as directory:
            report = compare(freeze(broken), bridge, directory)
            self.assertFalse(report["preflight"]["signed-result"]["correct"])
            self.assertEqual(len(report["outcomes"]), 2)
            self.assertEqual({r["arm"] for r in report["outcomes"]}, {"X", "Y"})
            for row in report["outcomes"]:
                self.assertIsNone(row["correct"])
                self.assertEqual(
                    row["reason"], report["preflight"]["signed-result"]["reason"]
                )
                self.assertIn("Test failed", row["reason"])
            self.assertEqual(list(Path(directory).iterdir()), [])

            # A passing preflight exposes the pending prompts through the same boundary.
            report = compare(spec, bridge, directory)
            self.assertTrue(report["preflight"]["signed-result"]["correct"])
            self.assertEqual(
                sorted(p.read_text() for p in Path(directory).glob("*/*.txt")),
                sorted(cell["prompt"] for cell in cells(spec)),
            )
            for row in report["outcomes"]:
                self.assertIsNone(row["correct"])
                self.assertIn("needs a reply", row["reason"])

    def test_each_candidate_is_scored_from_its_own_baseline_reply(self):
        root = Path(__file__).resolve().parents[2]
        spec = json.loads(Path(__file__).with_name("experiment.json").read_text())
        spec["tasks"] = [t for t in spec["tasks"] if t["id"] == "signed-result"]
        spec = freeze(spec)
        task = spec["tasks"][0]
        first, second = [c for c in cells(spec) if c["arm"] == "X"]
        self.assertEqual(first["promptSha256"], second["promptSha256"])
        bridge = Bridge(root)
        with tempfile.TemporaryDirectory(prefix="guidance-6266-") as directory:

            def record(cell, files):
                path = Path(directory) / cell["candidate"]
                path.mkdir(exist_ok=True)
                (path / (cell["promptSha256"] + ".json")).write_text(
                    json.dumps(
                        {
                            "promptSha256": cell["promptSha256"],
                            "text": json.dumps({"files": files}),
                            "servedModel": spec["settings"]["model"],
                            "servedEffort": spec["settings"]["effort"],
                        }
                    )
                )

            def baseline():
                return {
                    row["candidate"]: row
                    for row in compare(spec, bridge, directory)["outcomes"]
                    if row["arm"] == "X"
                }

            record(first, task["expected"])
            rows = baseline()
            self.assertTrue(rows[first["candidate"]]["correct"])
            self.assertIsNone(rows[second["candidate"]]["correct"])
            self.assertIn("needs a reply", rows[second["candidate"]]["reason"])

            record(second, task["input"])
            rows = baseline()
            self.assertTrue(rows[first["candidate"]]["correct"])
            self.assertFalse(rows[second["candidate"]]["correct"])

    def test_recorded_provider_round_trip_and_malformed_record(self):
        root = Path(__file__).resolve().parents[2]
        spec = json.loads(Path(__file__).with_name("experiment.json").read_text())
        cell = cells(spec)[0]
        bridge = Bridge(root)
        with tempfile.TemporaryDirectory(prefix="guidance-6266-") as directory:
            request = {
                "directory": directory,
                "prompt": cell["prompt"],
                "settings": spec["settings"],
                "cell": 1,
            }
            pending = bridge("reply", **request)
            self.assertTrue(pending["pending"])
            self.assertEqual(
                next(Path(directory).glob("*.txt")).read_text(), cell["prompt"]
            )
            path = Path(directory) / (cell["promptSha256"] + ".json")
            path.write_text("{")
            malformed = bridge("reply", **request)
            self.assertFalse(malformed["ok"])
            self.assertIn("SyntaxError", malformed["reason"])
            path.write_text(
                json.dumps(
                    {
                        "promptSha256": cell["promptSha256"],
                        "text": "wrong answer",
                        "servedModel": "reported-model",
                        "servedEffort": "medium",
                    }
                )
            )
            reply = bridge("reply", **request)
            self.assertEqual(reply["text"], "wrong answer")
            self.assertEqual(reply["attempts"][0]["servedModels"], ["reported-model"])
            self.assertEqual(reply["attempts"][0]["servedEffort"], "medium")


if __name__ == "__main__":
    unittest.main()
