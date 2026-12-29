"""Manual paired review experiment: the native reviewer with and without a Graft bundle.

Fixture bytes are never executed.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent


def digest(value):
    return hashlib.sha256(value).hexdigest()


def bridge(op, **values):
    # The production reviewer spawns its own supervision tools.
    permissions = {"index": ["--allow-run=git,graft"],
                   "review": ["--allow-run", "--allow-sys=hostname"]}.get(op, ["--allow-run=git"])
    result = subprocess.run(
        ["deno", "run", "--frozen", "--lock=worker/deno/deno.lock",
         "--config=worker/deno/deno.json", "--allow-read", "--allow-write",
         "--allow-env", *permissions, str(HERE / "bridge.ts")], cwd=ROOT,
        input=json.dumps({"op": op, **values}), text=True, capture_output=True,
        timeout=values.get("settings", {}).get("timeoutMs", 0) / 1000 + 330, check=True)
    return json.loads(result.stdout.strip().splitlines()[-1])


def navigation(index, base, head):
    reason = None
    if index is None:
        reason = "unavailable"
    elif index.get("base") != base or index.get("head") != head:
        reason = "stale"
    elif index.get("status") != "ready":
        reason = index.get("status", "unavailable")
    elif index.get("notes"):
        reason = "partial"
    elif not index.get("bundle", "").strip():
        reason = "empty"
    return {"fallback": reason is not None, "reason": reason, "incomplete": True,
            "bundle": "" if reason else index["bundle"]}


def query(case, diff):
    return "\n".join(case["contract"]) + "\n\n" + diff


def changed(case):
    base, head = case["files"]["base"], case["files"]["head"]
    return sorted(path for path in set(base) | set(head) if base.get(path) != head.get(path))


def decision(base, candidate):
    required = ("recall", "success", "elapsed", "precision", "false_blocks", "caller_coverage",
                "critical_misses")
    if not all(arm.get("complete") and all(arm.get(k) is not None for k in required)
               for arm in (base, candidate)):
        return "inconclusive"
    comparable = [key for key in ("tokens", "cost")
                  if base.get(key) is not None and candidate.get(key) is not None and base[key] > 0]
    if not comparable:
        return "inconclusive"
    saving = any(candidate[k] <= base[k] * .9 for k in comparable)
    safe = (candidate["critical_misses"] == 0 and candidate["recall"] >= base["recall"]
            and candidate["success"] >= base["success"]
            and candidate["precision"] >= base["precision"]
            and candidate["false_blocks"] <= base["false_blocks"]
            and candidate["caller_coverage"] >= base["caller_coverage"]
            and candidate["elapsed"] <= base["elapsed"] * 1.1)
    return "retain for larger trial" if saving and safe else "drop"


def freeze(case, directory):
    """Build real, deterministic commits in an owned temp repo, without running source."""
    env = {"PATH": os.defpath, "HOME": str(directory), "GIT_CONFIG_NOSYSTEM": "1",
           "GIT_AUTHOR_NAME": "Offline fixture", "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
           "GIT_COMMITTER_NAME": "Offline fixture", "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
           "GIT_AUTHOR_DATE": "2026-01-01T00:00:00Z", "GIT_COMMITTER_DATE": "2026-01-01T00:00:00Z"}

    def git(*args):
        return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args],
                              cwd=directory, env=env, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=20, check=True).stdout.strip()

    git("init", "-q")
    revisions = {}
    previous = set()
    for rev in ("base", "head"):
        tree = case["files"][rev]
        for path in previous - set(tree):
            (directory / path).unlink()
        for path, content in tree.items():
            # This input is committed, but keep it confined if an operator edits it.
            parts = path.split("/")
            if not path or any(p in ("", ".", "..", ".git") for p in parts) or Path(path).is_absolute():
                raise ValueError("fixture paths must be visible relative paths")
            target = directory / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content)
        git("add", "--all")
        git("commit", "-qm", rev, "--allow-empty")
        revisions[rev] = git("rev-parse", "HEAD")
        previous = set(tree)
    return revisions, git("diff", "-U0", revisions["base"], revisions["head"])


def run_arm(case, revisions, diff, index, arm, settings, directory, scripted=None):
    start = time.monotonic()
    nav = navigation(index, **revisions) if arm == "candidate" else None
    bundle = nav.pop("bundle") if nav else ""
    paths = set(case["files"]["base"]) | set(case["files"]["head"])
    evidence = {"diff": diff.splitlines(),
                **{rev: {path: tree.get(path) for path in paths} for rev, tree in case["files"].items()},
                "earlier": []}
    try:
        out = bridge("review", cwd=str(directory), **revisions, contract=case["contract"],
                     files=changed(case), navigation=bundle, label=case["label"], evidence=evidence,
                     settings=settings, **({} if scripted is None else {"scripted": scripted}))
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        stderr = error.stderr if isinstance(error.stderr, str) else ""
        cause = next((line for line in stderr.splitlines() if line.startswith("error:")),
                     type(error).__name__)
        out = {"sent": None, "attempts": [], "reply": None, "result": None, "reason": cause,
               "toolCalls": None, "toolCallCounts": None, "reportedFiles": []}
    served = [a["servedModels"] for a in out["attempts"]]
    if out["result"] and scripted is None and not (
            len(served) == 1 and len(served[0]) == 1 and served[0][0].startswith(settings["model"])):
        out.update(result=None, reason="served model mismatch or unknown")
    prompt = out["sent"] if out["attempts"] else None
    if prompt:
        prompt["addedChars"] = len(prompt.pop("addedPrompt"))
        del prompt["productionPrompt"]
    if nav:
        nav.update(bundleSha256=digest(bundle.encode()), bundleChars=len(bundle))
    return {"arm": arm, "navigation": nav, "prompt": prompt,
            **{key: out[key] for key in ("attempts", "reply", "result", "reason", "toolCalls", "toolCallCounts")},
            "callerFilesReported": len(set(out["reportedFiles"]) & set(case["callers"])),
            "callerFilesExpected": len(case["callers"]),
            "elapsedMs": (time.monotonic() - start) * 1000}


def metrics(rows, arm):
    outcomes = [(row, a) for row in rows for a in row["arms"] if a["arm"] == arm]
    completed = [(row, a) for row, a in outcomes if a.get("result") and a["result"]["score"]["status"] == "scored"]
    attempts = [attempt for _, a in outcomes for attempt in a.get("attempts", [])]

    def known(key):
        return bool(outcomes) and all(a.get("attempts") and all(t.get(key) is not None for t in a["attempts"])
                                      for _, a in outcomes)
    tools = [a.get("toolCalls") for _, a in outcomes]
    found = sum(len(a["result"]["score"]["matched"]) for _, a in completed)
    missed = sum(len(a["result"]["score"]["missed"]) for _, a in completed)
    false = sum(a["result"]["score"]["falseFindings"] for _, a in completed)
    clean = [a for row, a in completed if row["expected"]["expected"] == "approve"]
    expected_callers = sum(a.get("callerFilesExpected", 0) for _, a in outcomes)
    complete = len(completed) == len(outcomes) and bool(outcomes)
    # With no critical finding to miss, zero misses would prove nothing.
    critical = any(f["critical"] for row, _ in outcomes for f in row["expected"]["findings"])
    return {"complete": complete,
            "unknown": len(outcomes) - len(completed),
            "recall": found / (found + missed) if found + missed else None,
            "precision": found / (found + false) if found + false else None,
            "false_blocks": sum(a["result"]["score"]["blocked"] for a in clean) / len(clean) if clean else None,
            "success": sum((a["result"]["score"]["blocked"] == (row["expected"]["expected"] == "block")) and not a["result"]["score"]["missed"] for row, a in completed) / len(outcomes) if complete else None,
            "critical_misses": sum(len(a["result"]["score"]["criticalMisses"]) for _, a in completed) if complete and critical else None,
            "tokens": sum(sum(a["usage"].values()) for a in attempts) if known("usage") else None,
            "cost": sum(a["costUsd"] for a in attempts) if known("costUsd") else None,
            "elapsed": sum(a.get("elapsedMs", 0) + (row["indexElapsedMs"] if arm == "candidate" else 0) for row, a in outcomes) if complete else None,
            "observedElapsedMs": sum(a.get("elapsedMs", 0) + (row["indexElapsedMs"] if arm == "candidate" else 0) for row, a in outcomes),
            "tool_calls": sum(tools) if tools and None not in tools else None,
            "caller_coverage": sum(a.get("callerFilesReported", 0) for _, a in outcomes) / expected_callers if expected_callers and complete else None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--split", choices=["development", "held-out", "all"], default="development")
    args = parser.parse_args()
    corpus = bridge("corpus")  # Verify every existing input hash before selecting cases.
    fixture_bytes = (HERE / "cases.json").read_bytes()
    cases = json.loads(fixture_bytes)
    bridge("validate", cases=[case["label"] for case in cases])
    original_labels = {c["id"]: c for c in corpus["corpus"]["cases"]}
    for case in cases:
        if case["label"]["id"] in original_labels and case["label"] != original_labels[case["label"]["id"]]:
            raise ValueError("existing corpus label differs from its verified original")
    settings = {"model": "claude-opus-5-6", "effort": "high", "timeoutMs": 600000}
    report = {"mode": "native-read-only-review" if args.live else "scripted-self-test",
              "settings": settings, "corpusSha256": corpus["corpusSha256"],
              "fixtureSha256": digest(fixture_bytes),
              "briefSha256": digest((ROOT / "prompts/pr_review_brief/prompt.md").read_bytes()),
              "rows": [], "recommendation": "inconclusive", "observedBillUsd": None,
              "host": os.uname().nodename, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}

    def save():
        args.out.parent.mkdir(parents=True, exist_ok=True)
        temp = args.out.with_suffix(".tmp")
        temp.write_text(json.dumps(report, indent=2) + "\n")
        temp.replace(args.out)

    failures = 0
    selected = [case for case in cases if args.split in ("all", case["label"]["split"])]
    for position, case in enumerate(selected):
        with tempfile.TemporaryDirectory(prefix="review-context-") as temp:
            revisions, diff = freeze(case, Path(temp))
            started = time.monotonic()
            index = {**revisions, **bridge("index", cwd=temp, query=query(case, diff))}
            index_ms = (time.monotonic() - started) * 1000
            stored = {key: value for key, value in index.items() if key not in ("base", "head", "bundle")}
            stored["bundleSha256"] = digest(index["bundle"].encode())
            row = {"case": case["label"]["id"], "split": case["label"]["split"],
                   "revisions": revisions, "contractSha256": digest(json.dumps(case["contract"]).encode()),
                   "expected": case["label"], "index": stored, "indexElapsedMs": index_ms,
                   "indexModelCostUsd": 0, "indexComputePriceUsd": None, "arms": []}
            report["rows"].append(row)
            save()
            scripted = None if args.live else json.dumps({
                "summary": "Scripted labels restated; no model ran.", "testChanges": "none",
                "findings": [{"file": f["files"][0], "line": 1, "problem": f["statement"], "fix": "scripted"}
                             for f in case["label"]["findings"]],
                "callers": [], "checklist": []})
            # Alternate so prompt caching does not always favour the same arm.
            for arm in ("baseline", "candidate")[::1 if position % 2 == 0 else -1]:
                if failures >= 2:
                    row["arms"].append({"arm": arm, "reason": "not run after two failures", "result": None})
                else:
                    result = run_arm(case, revisions, diff, index, arm, settings, Path(temp), scripted)
                    row["arms"].append(result)
                    failures = failures + 1 if result["result"] is None or result["result"]["score"]["status"] != "scored" else 0
                save()
    # Keep unknowns out of numerical scores; the report preserves every failed arm.
    report["scores"] = {}
    for arm in ("baseline", "candidate"):
        rows = [{"reviewCase": row["expected"], "score": a["result"]["score"] if a["result"] else {
            "status": "unknown", "reason": a["reason"], "blocked": None, "matched": [],
            "missed": [], "criticalMisses": [], "falseFindings": 0, "unadjudicated": 0}}
                for row in report["rows"] for a in row["arms"] if a["arm"] == arm]
        report["scores"][arm] = {"all": bridge("summary", rows=rows),
                               "byCategory": {category: bridge("summary", rows=[r for r in rows if r["reviewCase"]["category"] == category])
                                              for category in sorted({r["reviewCase"]["category"] for r in rows})},
                               "bySplit": {split: bridge("summary", rows=[r for r in rows if r["reviewCase"]["split"] == split])
                                           for split in ("development", "held-out")}}
    report["limitations"] = ("Production pre-PR verifier in read-only mode, not the fleet reviewer's GitHub session. "
                             "Small public sample; no production or fleet-wide inference. Scripted runs establish "
                             "harness behaviour only. Unknown live evidence cannot satisfy the trial bar.")
    report["metrics"] = {arm: metrics(report["rows"], arm) for arm in ("baseline", "candidate")}
    report["recommendation"] = decision(report["metrics"]["baseline"], report["metrics"]["candidate"]) if args.live else "inconclusive"
    save()
    print(f"{report['mode']}: {report['recommendation']}; wrote {args.out}")
    if args.live and any(a["result"] is None for row in report["rows"] for a in row["arms"]):
        raise SystemExit(2)


if __name__ == "__main__":
    main()
