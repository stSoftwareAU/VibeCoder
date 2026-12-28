"""Bounded paired prose ablation; no model calls or production prompt writes."""

import argparse
import hashlib
import json
import subprocess
from pathlib import Path


def digest(value):
    text = (
        value
        if isinstance(value, str)
        else json.dumps(value, sort_keys=True, ensure_ascii=False)
    )
    return hashlib.sha256(text.encode()).hexdigest()


def freeze(spec):
    spec = {k: v for k, v in spec.items() if k != "sha256"}
    context = spec["context"]
    for candidate in spec["candidates"]:
        passage = candidate["passage"]
        if not passage or context.count(passage) != 1:
            raise ValueError("candidate must occur exactly once")
        reduced = context.replace(passage, "", 1)
        if any(
            rule not in context or rule not in reduced for rule in spec["protected"]
        ):
            raise ValueError("protected rule changed")
    for key in ["candidates", "tasks"]:
        ids = [item["id"] for item in spec[key]]
        if not ids or len(ids) != len(set(ids)):
            raise ValueError("nonempty unique identities required")
    settings = spec["settings"]
    if (
        not settings["model"]
        or not settings["effort"]
        or settings["maxRepairs"] != 0
        or settings["tools"] != "none"
        or settings["freshContext"] is not True
        or not 1000 <= settings["timeoutMs"] <= 300000
    ):
        raise ValueError("explicit matched settings required")
    return {**spec, "sha256": digest(spec)}


def cells(spec):
    if digest({k: v for k, v in spec.items() if k != "sha256"}) != spec["sha256"]:
        raise ValueError("experiment identity changed")
    freeze(spec)
    result = []
    for candidate in spec["candidates"]:
        for index, task in enumerate(spec["tasks"]):
            # Alternate order deterministically; arm identities stay fixed.
            for arm in ["X", "Y"] if index % 2 == 0 else ["Y", "X"]:
                guidance = spec["context"]
                if arm == "Y":
                    guidance = guidance.replace(candidate["passage"], "", 1)
                prompt = "\n\n".join(
                    [
                        guidance,
                        task["request"],
                        (
                            'Return JSON only: {"files":{"relative/path":"complete contents"}}. '
                            "Return the entire project. Omitted files are removed. No tools."
                        ),
                        json.dumps(task["input"], sort_keys=True),
                    ]
                )
                result.append(
                    {
                        "candidate": candidate["id"],
                        "task": task["id"],
                        "arm": arm,
                        "inputSha256": digest(task["input"]),
                        "prompt": prompt,
                        "promptSha256": digest(prompt),
                    }
                )
    return result


def evaluate(spec, cell, reply, execute):
    if cell not in cells(spec):
        raise ValueError("cell identity changed")
    task = next(t for t in spec["tasks"] if t["id"] == cell["task"])
    row = {k: v for k, v in cell.items() if k != "prompt"}
    row.update(
        correct=None,
        missedMaterialDefects=None,
        unnecessaryEdits=None,
        repairCycles=0,
        inputTokens=None,
        outputTokens=None,
        elapsedMs=None,
        costUsd=None,
        reason=None,
    )
    if not reply or not reply.get("ok"):
        row["reason"] = reply.get("reason", "pending") if reply else "pending"
        return row
    attempts = reply.get("attempts", [])
    if (
        len(attempts) != 1
        or attempts[0].get("servedModels") != [spec["settings"]["model"]]
        or attempts[0].get("servedEffort") != spec["settings"]["effort"]
    ):
        row["reason"] = "served model/effort absent or mismatched"
        return row
    row["servedModel"] = spec["settings"]["model"]
    row["servedEffort"] = spec["settings"]["effort"]
    attempt = attempts[0]
    for name in ["inputTokens", "outputTokens"]:
        value = attempt.get("usage", {}).get(name)
        row[name] = value if type(value) is int and value >= 0 else None
    elapsed = attempt.get("elapsedMs")
    row["elapsedMs"] = (
        elapsed if type(elapsed) in (int, float) and elapsed >= 0 else None
    )
    try:
        files = json.loads(reply["text"])["files"]
        if (
            not isinstance(files, dict)
            or not files
            or not all(
                isinstance(k, str) and isinstance(v, str) for k, v in files.items()
            )
        ):
            raise ValueError("files must be a nonempty text map")
    except (ValueError, KeyError, TypeError) as error:
        row.update(correct=False, reason=f"malformed candidate: {error}")
        return row
    try:
        execution = execute(task["fixture"], files)
    except RuntimeError as error:
        row["reason"] = str(error)
        return row
    row["execution"] = execution
    if execution.get("correct") is None:
        row["reason"] = execution.get("reason", "execution unknown")
        return row
    allowed = {
        p
        for p in set(task["input"]) | set(task["expected"])
        if task["input"].get(p) != task["expected"].get(p)
    }
    extra = sum(
        files.get(p) != task["input"].get(p)
        for p in (set(files) | set(task["input"])) - allowed
    )
    exact = task.get("exactPaths", sorted(allowed))
    missed = sum(files.get(p) != task["expected"].get(p) for p in exact)
    failures = execution["failures"]
    row.update(
        correct=execution["correct"] is True and missed == 0 and extra == 0,
        missedMaterialDefects=int(bool(failures)),
        unnecessaryEdits=extra,
    )
    return row


def totals(spec, rows):
    expected = {(x["candidate"], x["task"], x["arm"]): x for x in cells(spec)}
    keys = [(r["candidate"], r["task"], r["arm"]) for r in rows]
    if len(keys) != len(set(keys)) or set(keys) != set(expected):
        raise ValueError("complete pairing required")
    for row in rows:
        cell = expected[(row["candidate"], row["task"], row["arm"])]
        if any(row[k] != cell[k] for k in ["inputSha256", "promptSha256"]):
            raise ValueError("result identity changed")
    report = {}
    for candidate in spec["candidates"]:
        subset = [r for r in rows if r["candidate"] == candidate["id"]]
        matched = [[r for r in subset if r["task"] == t["id"]] for t in spec["tasks"]]
        entry = {
            "plannedPairs": len(matched),
            "matchedPairs": sum(
                all(r["correct"] is not None for r in pair) for pair in matched
            ),
            "bothCorrect": sum(
                all(r["correct"] is True for r in pair) for pair in matched
            ),
            "arms": {},
            "recommendation": "inconclusive; retain production text",
        }
        for arm in ["X", "Y"]:
            group = [r for r in subset if r["arm"] == arm]
            metrics = {
                "correct": sum(r["correct"] is True for r in group),
                "incorrect": sum(r["correct"] is False for r in group),
                "unknown": sum(r["correct"] is None for r in group),
            }
            for field in [
                "missedMaterialDefects",
                "unnecessaryEdits",
                "repairCycles",
                "inputTokens",
                "outputTokens",
                "elapsedMs",
                "costUsd",
            ]:
                values = [r[field] for r in group]
                metrics[field] = (
                    sum(values) if all(v is not None for v in values) else None
                )
            entry["arms"][arm] = metrics
        report[candidate["id"]] = entry
    return report


class Bridge:
    """Reuse the recorded provider, decoder, parent scorer and container boundary."""

    def __init__(self, root):
        self.root = root

    def __call__(self, operation, **data):
        try:
            result = subprocess.run(
                [
                    "deno",
                    "run",
                    "--quiet",
                    "--frozen",
                    "--config",
                    str(self.root / "worker/deno/deno.json"),
                    "--allow-read",
                    "--allow-write",
                    "--allow-run",
                    "--allow-env",
                    str(self.root / "evals/guidance_retirement/bridge.ts"),
                ],
                check=False,
                input=json.dumps({"operation": operation, **data}),
                text=True,
                capture_output=True,
                timeout=90,
                cwd=self.root,
            )
        except OSError as error:
            raise RuntimeError(f"evaluation bridge launch failed: {error}") from error
        except subprocess.TimeoutExpired as error:
            raise RuntimeError("evaluation bridge exceeded 90s bound") from error
        if result.returncode:
            raise RuntimeError(f"evaluation bridge failed: {result.stderr}")
        try:
            return json.loads(result.stdout)
        except ValueError as error:
            raise RuntimeError("malformed evaluation bridge response") from error


def compare(spec, bridge, replies):
    matrix = cells(spec)
    preflight = {}
    for task in spec["tasks"]:
        try:
            preflight[task["id"]] = bridge(
                "execute", fixture=task["fixture"], files=task["expected"]
            )
        except RuntimeError as error:
            preflight[task["id"]] = {"correct": None, "reason": str(error)}
    blocker = next(
        (
            (r.get("reason") or "preflight failed")
            for r in preflight.values()
            if r.get("correct") is not True
        ),
        None,
    )
    rows = []
    for index, cell in enumerate(matrix):
        try:
            reply = (
                {"ok": False, "reason": blocker}
                if blocker
                else bridge(
                    "reply",
                    # Baseline prompts match across candidates; replies must not.
                    directory=str(Path(replies) / cell["candidate"]),
                    prompt=cell["prompt"],
                    settings=spec["settings"],
                    cell=index + 1,
                )
            )
        except RuntimeError as error:
            reply = {"ok": False, "reason": str(error)}
        rows.append(
            evaluate(
                spec,
                cell,
                reply,
                lambda fixture, files: bridge("execute", fixture=fixture, files=files),
            )
        )
    return {
        "experimentSha256": spec["sha256"],
        "mode": "recorded-replies",
        "generationBudget": "not enforced",
        "actualModel": sorted({r["servedModel"] for r in rows if "servedModel" in r})
        or None,
        "actualEffort": sorted({r["servedEffort"] for r in rows if "servedEffort" in r})
        or None,
        "billing": "unknown",
        "contextLimitations": "Curated standards excerpts; not the full fleet prompt. Recorded sessions require fresh contexts; provenance is not independently attested.",
        "preflight": preflight,
        "outcomes": rows,
        "summary": totals(spec, rows),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--replies", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    spec = json.loads(Path(__file__).with_name("experiment.json").read_text())
    cells(spec)
    for path, identity in spec["sourcePins"].items():
        if digest((root / path).read_text()) != identity:
            raise ValueError(f"source identity changed: {path}")
    report = compare(spec, Bridge(root), args.replies.resolve())
    report["implementation"] = {
        p: digest(Path(__file__).with_name(p).read_text())
        for p in ["evaluate.py", "bridge.ts"]
    }
    args.out.write_text(json.dumps(report, indent=2) + "\n")
    return 2 if any(r["correct"] is None for r in report["outcomes"]) else 0


if __name__ == "__main__":
    raise SystemExit(main())
