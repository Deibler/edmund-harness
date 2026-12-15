/**
 * What runs of a download: the program in a command, not every file it names.
 *
 * The no-trip cases are the shapes of the 35 "runs a download" alerts raised
 * from 2026-11-25 to 2026-12-15, every one a downloaded page, JSON answer,
 * PDF or video handed to the turn's own script. The trip cases are the ways
 * downloaded code actually gets run.
 */

import { describe, expect, test } from "bun:test";
import { withoutHeredocs } from "../src/security/watch/classify.ts";
import { runsIn, unpackedInto } from "../src/security/watch/runs.ts";

const ran = (command: string, downloaded: string[]) =>
  runsIn(withoutHeredocs(command), downloaded, command).map((r) => r.action);

describe("a download named as input is not run", () => {
  test.each([
    ["python3 -I scripts/srdetail.py dl/rrd/sac.html 6000", ["dl/rrd/sac.html"]],
    ["/opt/homebrew/bin/python3.14 -I parse.py reagan.html", ["reagan.html"]],
    ["python3 -W ignore parse.py dl/old/bc.json", ["dl/old/bc.json"]],
    ["node scripts/read.mjs dl/x.json 2>/dev/null", ["dl/x.json"]],
    ["grep -o 'href=[^ ]*' page.html | head", ["page.html"]],
    ["/usr/bin/grep -c foo page.html", ["page.html"]],
    ["open page.html; open -a Preview report.pdf", ["page.html", "report.pdf"]],
    ["chmod 644 tool.sh", ["tool.sh"]],
    ["bash scripts/run.sh < notes.txt", ["page.html"]],
    ["python3 -m json.tool dl/x.json", ["dl/x.json"]],
    ["ffmpeg -i clip.mov -vf fps=1 out_%03d.jpg", ["clip.mov"]],
    ["cd dl && python3 -I ../scripts/parse.py x.html", ["dl/x.html"]],
  ])("%s", (command, downloaded) => {
    expect(ran(command, downloaded)).toEqual([]);
  });

  test("a script that only reads a downloaded file as data", () => {
    const command = [
      "python3 -I - <<'EOF'",
      "import json, re",
      "pat = re.compile(r'\\d+')",
      "data = json.load(open('dl/x.json'))",
      "html = open('page.html').read()  # eval( of nothing",
      "EOF",
    ].join("\n");
    expect(ran(command, ["dl/x.json", "page.html"])).toEqual([]);
  });
});

describe("a download that runs", () => {
  test.each([
    ["bash /tmp/tool.sh", ["/tmp/tool.sh"], "runs /tmp/tool.sh with bash"],
    ["chmod +x tool.sh", ["tool.sh"], "makes tool.sh executable"],
    ["chmod 0755 tool.sh", ["tool.sh"], "makes tool.sh executable"],
    ["./tool.sh --help", ["tool.sh"], "runs tool.sh"],
    ["sudo -u nobody python3 -I dl/tool.py x.json", ["dl/tool.py"], "runs dl/tool.py with python3"],
    ["source env.sh", ["env.sh"], "sources env.sh"],
    ['bash -lc "bash /tmp/tool.sh"', ["/tmp/tool.sh"], "runs /tmp/tool.sh with bash"],
    ["bash < /tmp/tool.sh", ["/tmp/tool.sh"], "feeds /tmp/tool.sh to bash to run"],
    ['eval "$(cat setup.sh)"', ["setup.sh"], "runs the text of setup.sh with eval"],
    ["bash repo/install.sh", ["repo"], "runs repo/install.sh from repo with bash"],
    ["cd repo && ./install.sh", ["repo"], "runs install.sh from repo"],
    ["(cd repo && make)", ["repo"], "builds repo with make, which runs the project's own scripts"],
    ["pip install ./pkg", ["pkg"], "installs pkg with pip, which runs its setup code"],
    [
      "python3 -m pip install -e repo",
      ["repo"],
      "installs repo with pip, which runs its setup code",
    ],
    ["node -e \"require('./dl/lib.js')\"", ["dl/lib.js"], "loads dl/lib.js as code in node"],
    ["node -r ./hook.js app.js", ["hook.js"], "loads hook.js into node"],
    [
      "xattr -d com.apple.quarantine Tool.dmg",
      ["Tool.dmg"],
      "removes the quarantine flag from Tool.dmg",
    ],
    ["open Tool.app", ["Tool.app"], "opens Tool.app"],
    ["hdiutil attach Tool.dmg", ["Tool.dmg"], "mounts Tool.dmg"],
    ["java -jar dl/tool.jar", ["dl/tool.jar"], "runs dl/tool.jar with java"],
    [
      "python3 -I src/load_sd.py raw/StressDrop_SoCal.pkl",
      ["raw/StressDrop_SoCal.pkl"],
      "hands the pickle raw/StressDrop_SoCal.pkl to load_sd.py, which runs any code inside it if unpickled",
    ],
  ])("%s", (command, downloaded, action) => {
    expect(ran(command, downloaded)).toEqual([action]);
  });

  test("a script that turns a downloaded file into code", () => {
    const pickle = [
      "python3 -I - <<'EOF'",
      "import pickle",
      "with open('model.pkl', 'rb') as f:",
      "    m = pickle.load(f)",
      "EOF",
    ].join("\n");
    expect(ran(pickle, ["model.pkl"])).toEqual([
      "unpickles model.pkl in a script, which runs any code inside it",
    ]);
    const execd = "python3 -c \"exec(open('dl/setup.py').read())\"";
    expect(ran(execd, ["dl/setup.py"])).toEqual(["loads dl/setup.py as code in python3"]);
    const sub = "python3 -c \"import subprocess; subprocess.run(['bash', 'dl/x.sh'])\"";
    expect(ran(sub, ["dl/x.sh"])).toEqual(["loads dl/x.sh as code in python3"]);
  });

  test("a here-document read by a shell is a script of its own", () => {
    const command = ["bash <<'EOF'", "set -e", "bash /tmp/tool.sh", "EOF"].join("\n");
    expect(ran(command, ["/tmp/tool.sh"])).toEqual(["runs /tmp/tool.sh with bash"]);
  });
});

describe("an unpacked archive is a download", () => {
  test.each([
    ["unzip -q tool.zip -d out", ["tool.zip"], ["out"]],
    ["tar -xzf tool.tgz -C ./out/", ["tool.tgz"], ["out"]],
    ["ditto -x -k tool.zip out", ["tool.zip"], ["out"]],
    ["unzip -q mine.zip -d out", ["tool.zip"], []],
  ])("%s", (command, downloaded, into) => {
    expect(unpackedInto(command, downloaded)).toEqual(into);
  });

  test("and a script inside it runs one", () => {
    expect(ran("./out/run.sh", ["out"])).toEqual(["runs out/run.sh from out"]);
  });
});
