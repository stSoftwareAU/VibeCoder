"""Credential-free contracts for the explicitly invoked offline experiment."""

import copy
import json
import unittest
from pathlib import Path

from evaluate import cells, compare, digest, evaluate, freeze, totals


def fixture():
    return freeze(
        {
            "revision": "test",
            "context": "Safety. Tests. Scope.\nOPTIONAL\nOther.",
            "protected": ["Safety.", "Tests.", "Scope."],
            "candidates": [{"id": "tidy", "passage": "OPTIONAL\n"}],
            "settings": {
                "model": "test-model",
                "effort": "medium",
                "timeoutMs": 1000,
                "maxRepairs": 0,
                "tools": "none",
                "freshContext": True,
            },
            "tasks": [
                {
                    "id": "typo",
                    "fixture": "required-safety",
                    "split": "held-out",
                    "input": {"README.md": "teh"},
                    "expected": {"README.md": "the"},
                    "request": "Replace teh with the only.",
                }
            ],
        }
    )


class EvaluationTests(unittest.TestCase):
    def test_pairing_and_identity(self):
        spec = fixture()
        matrix = cells(spec)
        self.assertEqual(
            [(x["task"], x["arm"]) for x in matrix], [("typo", "X"), ("typo", "Y")]
        )
        self.assertEqual(matrix[0]["inputSha256"], matrix[1]["inputSha256"])
        self.assertNotEqual(matrix[0]["promptSha256"], matrix[1]["promptSha256"])
        for cell in matrix:
            for rule in spec["protected"]:
                self.assertIn(rule, cell["prompt"])
        for change in ["context", "settings", "tasks"]:
            bad = copy.deepcopy(spec)
            bad[change] = "changed"
            with self.assertRaisesRegex(ValueError, "identity"):
                cells(bad)
        bad = copy.deepcopy(spec)
        bad["candidates"][0]["passage"] = "Safety."
        with self.assertRaisesRegex(ValueError, "protected"):
            freeze(bad)

    def test_missing_malformed_and_wrong_identity(self):
        spec = fixture()
        cell = cells(spec)[0]
        execute = lambda *_: {"correct": True, "failures": []}
        for reply, reason in [
            (None, "pending"),
            ({"ok": False, "reason": "bad JSON"}, "bad JSON"),
            (self.reply("the", model="other"), "model/effort"),
            (self.reply("the", effort="low"), "model/effort"),
        ]:
            result = evaluate(spec, cell, reply, execute)
            self.assertIsNone(result["correct"])
            self.assertIn(reason, result["reason"])
        reply = self.reply("the")
        reply["text"] = "{"
        self.assertFalse(evaluate(spec, cell, reply, execute)["correct"])

    @staticmethod
    def reply(text, model="test-model", effort="medium"):
        return {
            "ok": True,
            "text": json.dumps({"files": {"README.md": text}}),
            "attempts": [
                {
                    "servedModels": [model],
                    "servedEffort": effort,
                    "elapsedMs": 7,
                    "usage": {"inputTokens": 10, "outputTokens": 5},
                }
            ],
        }

    def test_scoring_execution_failure_and_totals(self):
        spec = fixture()
        matrix = cells(spec)
        good = lambda *_: {
            "correct": True,
            "failures": [],
            "isolation": "worker-container",
        }
        passed = evaluate(spec, matrix[0], self.reply("the"), good)
        self.assertTrue(passed["correct"])
        self.assertEqual(passed["unnecessaryEdits"], 0)
        self.assertEqual(passed["missedMaterialDefects"], 0)
        wrong = evaluate(spec, matrix[1], self.reply("teh"), good)
        self.assertFalse(wrong["correct"])
        self.assertEqual(wrong["missedMaterialDefects"], 0)
        failed = evaluate(
            spec,
            matrix[0],
            self.reply("the"),
            lambda *_: {
                "correct": False,
                "failures": ["safety"],
                "isolation": "worker-container",
            },
        )
        self.assertFalse(failed["correct"])
        self.assertEqual(failed["missedMaterialDefects"], 1)

        def unavailable(*_):
            raise RuntimeError("execution crashed")

        crashed = evaluate(spec, matrix[0], self.reply("the"), unavailable)
        self.assertIsNone(crashed["correct"])
        self.assertEqual(crashed["reason"], "execution crashed")
        unknown = evaluate(
            spec,
            matrix[0],
            self.reply("the"),
            lambda *_: {"correct": None, "reason": "executor failed"},
        )
        self.assertIsNone(unknown["correct"])
        self.assertIn("executor failed", unknown["reason"])
        extra = self.reply("the")
        extra["text"] = json.dumps({"files": {"README.md": "the", "extra.md": "tidy"}})
        self.assertEqual(evaluate(spec, matrix[0], extra, good)["unnecessaryEdits"], 1)
        report = totals(spec, [passed, wrong])
        self.assertEqual(report["tidy"]["matchedPairs"], 1)
        self.assertEqual(report["tidy"]["bothCorrect"], 0)
        self.assertEqual(report["tidy"]["arms"]["X"]["correct"], 1)
        self.assertEqual(report["tidy"]["arms"]["Y"]["missedMaterialDefects"], 0)
        self.assertEqual(report["tidy"]["arms"]["X"]["inputTokens"], 10)
        self.assertEqual(report["tidy"]["arms"]["Y"]["elapsedMs"], 7)
        with self.assertRaisesRegex(ValueError, "complete pairing"):
            totals(spec, [passed])
        with self.assertRaisesRegex(ValueError, "complete pairing"):
            totals(spec, [passed, passed])
        self.assertEqual(
            digest("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        )

    def test_failed_preflight_preserves_unknown_pair(self):
        spec = fixture()

        def bridge(operation, **data):
            return {"correct": None, "reason": "container unavailable"}

        report = compare(spec, bridge, "/unused")
        self.assert_unknown_pair(report, "container unavailable")

    def test_failed_preflight_without_stderr_and_failed_provider(self):
        def failed(operation, **data):
            return {"correct": False, "reason": ""}

        report = compare(fixture(), failed, "/unused")
        self.assert_unknown_pair(report, "preflight failed")

        def provider_failure(operation, **data):
            if operation == "reply":
                raise RuntimeError("provider unavailable")
            return {"correct": True, "failures": []}

        report = compare(fixture(), provider_failure, "/unused")
        self.assert_unknown_pair(report, "provider unavailable")

    def test_comparison_scores_both_arms(self):
        def bridge(operation, **data):
            if operation == "reply":
                return self.reply("the")
            return {"correct": True, "failures": [], "isolation": "worker-container"}

        report = compare(fixture(), bridge, "/unused")
        self.assertEqual({row["arm"] for row in report["outcomes"]}, {"X", "Y"})
        self.assertEqual(len(report["outcomes"]), 2)
        for row in report["outcomes"]:
            self.assertTrue(row["correct"])
            self.assertIsNone(row["reason"])
            for metric, expected in [
                ("missedMaterialDefects", 0),
                ("unnecessaryEdits", 0),
                ("repairCycles", 0),
                ("inputTokens", 10),
                ("outputTokens", 5),
                ("elapsedMs", 7),
                ("costUsd", None),
            ]:
                self.assertEqual(row[metric], expected)
        self.assertEqual(report["summary"]["tidy"]["matchedPairs"], 1)
        for arm in report["summary"]["tidy"]["arms"].values():
            self.assertEqual(arm["correct"], 1)
            self.assertEqual(arm["unknown"], 0)
            self.assertEqual(arm["inputTokens"], 10)
            self.assertEqual(arm["outputTokens"], 5)
            self.assertEqual(arm["elapsedMs"], 7)
        self.assertEqual(report["summary"]["tidy"]["bothCorrect"], 1)
        self.assertEqual(report["actualModel"], ["test-model"])
        self.assertEqual(report["actualEffort"], ["medium"])
        self.assertEqual(report["billing"], "unknown")

    def test_candidates_with_one_baseline_prompt_keep_separate_replies(self):
        spec = freeze(
            {
                **fixture(),
                "context": "Safety. Tests. Scope.\nOPTIONAL\nSECOND\n",
                "candidates": [
                    {"id": "tidy", "passage": "OPTIONAL\n"},
                    {"id": "small", "passage": "SECOND\n"},
                ],
            }
        )
        baseline = [c for c in cells(spec) if c["arm"] == "X"]
        self.assertEqual(baseline[0]["promptSha256"], baseline[1]["promptSha256"])
        sha256 = baseline[0]["promptSha256"]
        records = {("/replies/tidy", sha256): self.reply("the")}

        def bridge(operation, **data):
            if operation == "reply":
                key = (data["directory"], digest(data["prompt"]))
                return records.get(key, {"ok": False, "reason": "pending"})
            return {"correct": True, "failures": []}

        def verdicts():
            return {
                row["candidate"]: row["correct"]
                for row in compare(spec, bridge, "/replies")["outcomes"]
                if row["arm"] == "X"
            }

        self.assertEqual(verdicts(), {"tidy": True, "small": None})
        records[("/replies/small", sha256)] = self.reply("teh")
        self.assertEqual(verdicts(), {"tidy": True, "small": False})

    def assert_unknown_pair(self, report, reason):
        self.assertEqual(len(report["outcomes"]), 2)
        self.assertEqual({row["arm"] for row in report["outcomes"]}, {"X", "Y"})
        self.assertEqual(report["summary"]["tidy"]["matchedPairs"], 0)
        for row in report["outcomes"]:
            self.assertEqual(row["candidate"], "tidy")
            self.assertEqual(row["task"], "typo")
            self.assertEqual(row["reason"], reason)
            self.assertEqual(row["repairCycles"], 0)
            for metric in [
                "correct",
                "missedMaterialDefects",
                "unnecessaryEdits",
                "inputTokens",
                "outputTokens",
                "elapsedMs",
                "costUsd",
            ]:
                self.assertIsNone(row[metric])
        for arm in report["summary"]["tidy"]["arms"].values():
            self.assertEqual(arm["unknown"], 1)
            self.assertEqual(arm["correct"], 0)
        self.assertIsNone(report["actualModel"])
        self.assertIsNone(report["actualEffort"])

    def test_recorded_offline_artifact(self):
        root = Path(__file__).parent
        spec = json.loads((root / "experiment.json").read_text())
        report = json.loads((root / "comparison-20261228.json").read_text())
        self.assertEqual(report["experimentSha256"], spec["sha256"])
        self.assertEqual(totals(spec, report["outcomes"]), report["summary"])
        self.assertEqual(len(report["outcomes"]), 12)
        for path, identity in report["implementation"].items():
            self.assertEqual(digest((root / path).read_text()), identity)
        for entry in report["summary"].values():
            self.assertEqual(entry["plannedPairs"], 3)
            self.assertEqual(entry["matchedPairs"], 0)
            for arm in entry["arms"].values():
                self.assertEqual(arm["unknown"], 3)
                self.assertEqual(arm["correct"], 0)
                self.assertIsNone(arm["costUsd"])


if __name__ == "__main__":
    unittest.main()
