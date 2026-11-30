#!/usr/bin/env python3
"""Run every code example in the printing skill's design documents and say which ones fail.

    ~/.edmund/cad/bin/python skills/printing/scripts/check_doc_examples.py [FILE.md ...]

With no arguments it checks references/design.md and references/cad-kit.md.
Each document's examples run in order in one empty scratch folder, so a
later example can use a file an earlier one wrote. A ```python block runs
in a fresh interpreter of the shared CAD environment; a ```bash block runs
with `bash -e`. Blocks in any other fence (```text, ```json) are not code
and are not run. Exit status is the number of examples that failed.

An example that cannot run here on purpose says so on the line before its
fence, in an HTML comment the reader of the rendered page never sees:

    <!-- example: not run, needs the printer -->
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REFERENCES = os.path.join(os.path.dirname(HERE), "references")
CAD_PYTHON = os.path.expanduser("~/.edmund/cad/bin/python")
DEFAULT = [os.path.join(REFERENCES, "design.md"), os.path.join(REFERENCES, "cad-kit.md")]
TIMEOUT = 300  # seconds for any one example

FENCE = re.compile(r"^```(\w*)[^\n]*\n(.*?)^```[ \t]*$", re.S | re.M)
SKIP = re.compile(r"<!--\s*example:\s*not run\b[^>]*-->\s*$")


def examples(text: str) -> list[tuple[int, str, str, bool]]:
    """(line number, language, code, skipped) for every fenced block."""
    out = []
    for m in FENCE.finditer(text):
        before = text[: m.start()].rstrip("\n")
        last_line = before.rsplit("\n", 1)[-1] if before else ""
        out.append((text.count("\n", 0, m.start()) + 1, m.group(1).lower(), m.group(2), bool(SKIP.search(last_line))))
    return out


def run_document(path: str, keep: bool = False) -> tuple[int, int, int]:
    """Run one document's examples. Returns (ran, failed, not run)."""
    with open(path, encoding="utf8") as fh:
        text = fh.read()
    work = tempfile.mkdtemp(prefix="doc-examples-")
    env = {**os.environ, "PATH": os.path.dirname(CAD_PYTHON) + os.pathsep + os.environ.get("PATH", "")}
    ran = failed = skipped = 0
    name = os.path.basename(path)
    try:
        for line, lang, code, skip in examples(text):
            if lang not in ("python", "bash"):
                continue
            if skip:
                skipped += 1
                print(f"  not run  {name}:{line}  ({lang}, marked)")
                continue
            cmd = [CAD_PYTHON, "-"] if lang == "python" else ["/bin/bash", "-e", "-o", "pipefail", "-s"]
            t0 = time.perf_counter()
            try:
                r = subprocess.run(cmd, input=code, text=True, capture_output=True, cwd=work, env=env, timeout=TIMEOUT)
                code_out, tail = r.returncode, (r.stderr or r.stdout).strip().splitlines()[-6:]
            except subprocess.TimeoutExpired:
                code_out, tail = -1, [f"took more than {TIMEOUT} s"]
            ran += 1
            took = time.perf_counter() - t0
            if code_out == 0:
                print(f"  ok       {name}:{line}  ({lang}, {took:.1f} s)")
            else:
                failed += 1
                print(f"  FAILED   {name}:{line}  ({lang}, exit {code_out})")
                for t in tail:
                    print(f"             {t}")
    finally:
        if keep:
            print(f"  files left in {work}")
        else:
            shutil.rmtree(work, ignore_errors=True)
    return ran, failed, skipped


def main(argv: list[str]) -> int:
    keep = "--keep" in argv
    paths = [a for a in argv if not a.startswith("--")] or DEFAULT
    if not os.path.exists(CAD_PYTHON):
        print(f"{CAD_PYTHON} is missing: run skills/printing/scripts/cad-setup.sh first", file=sys.stderr)
        return 1
    total = bad = notrun = 0
    for p in paths:
        print(p)
        r, f, s = run_document(p, keep)
        total, bad, notrun = total + r, bad + f, notrun + s
    print(f"{total} examples run, {bad} failed, {notrun} marked not to run")
    return min(bad, 100) if total else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
