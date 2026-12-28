"""Explicit integration checks; starts existing isolated fixture processes, no model."""

import json
import tempfile
import unittest
from pathlib import Path

from evaluate import Bridge, cells, evaluate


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
                lambda fixture, files: bridge("execute", fixture=fixture, files=files),
            )
            self.assertEqual(row["correct"], expected)
            self.assertEqual(row["missedMaterialDefects"], missed)
            self.assertEqual(row["execution"]["isolation"], "worker-container")
            if not expected:
                self.assertIn("behaviour", row["execution"]["failures"])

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
