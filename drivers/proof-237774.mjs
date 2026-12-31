#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [label, treeDir, nodeBin, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const entry = path.join(treeDir, "dist", "entry.js");
const buildInfo = JSON.parse(fs.readFileSync(path.join(treeDir, "dist", "build-info.json"), "utf8"));

const stripAnsi = (s) =>
  s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][A-Za-z0-9]/g, "")
    .replace(/\r/g, "");

function shq(v) {
  return `'${String(v).replaceAll("'", "'\\''")}'`;
}

function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full);
      else out.push(`${path.relative(root, full)} (${st.size}B)`);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

function makeIsolated(invalidConfig, tag) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `oc-${label}-${tag}-home-`));
  const state = path.join(home, "state");
  fs.mkdirSync(state, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `oc-${label}-${tag}-work-`));
  const env = {
    PATH: `${path.dirname(nodeBin)}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    HOME: home,
    OPENCLAW_STATE_DIR: state,
  };
  if (invalidConfig) {
    const badCfg = path.join(workDir, "invalid.json");
    fs.writeFileSync(badCfg, '{"unknownTopLevelKeyForTest": true}\n');
    env.OPENCLAW_CONFIG_PATH = badCfg;
  }
  return { home, state, workDir, env };
}

function runCase({ id, args, invalidConfig, mode }) {
  const iso = makeIsolated(invalidConfig, id);
  const errFile = path.join(iso.workDir, "stderr.bin");
  const envPairs = Object.entries(iso.env).map(([k, v]) => `${k}=${shq(v)}`);
  const innerArgs = [nodeBin, entry, ...args].map(shq).join(" ");

  let cmd, r, stderrRaw;
  if (mode === "piped") {
    r = spawnSync(nodeBin, [entry, ...args], {
      encoding: "utf8",
      timeout: 45000,
      env: iso.env,
      input: "",
      maxBuffer: 16 * 1024 * 1024,
    });
    // Read stderr before cleanup (stderr is a pipe here, already captured in r.stderr).
    stderrRaw = r.stderr ?? "";
  } else {
    // mode === "pty-split": stdin/stdout on PTY, stderr redirected to a separate file
    const innerCmd = `env -i ${envPairs.join(" ")} ${innerArgs} 2>${shq(errFile)}`;
    r = spawnSync("script", ["-qec", innerCmd, "/dev/null"], {
      encoding: "utf8",
      timeout: 45000,
      env: { PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
      input: "",
      maxBuffer: 16 * 1024 * 1024,
    });
    // IMPORTANT: read stderr.bin BEFORE cleanup deletes iso.workDir!
    stderrRaw = fs.existsSync(errFile) ? fs.readFileSync(errFile, "utf8") : "";
  }

  // Now clean up temporary state and check state files written
  const stateFiles = listFiles(iso.state);
  fs.rmSync(iso.home, { recursive: true, force: true });
  fs.rmSync(iso.workDir, { recursive: true, force: true });

  const stdoutClean = stripAnsi(r.stdout ?? "");
  const stderrClean = stripAnsi(stderrRaw);
  return {
    id, mode, invalidConfig, args,
    exit: r.status, signal: r.signal,
    stdoutRaw: r.stdout ?? "", stdoutClean,
    stderrRaw, stderrClean,
    stderrRawBytes: Buffer.byteLength(stderrRaw),
    stderrCleanBytes: Buffer.byteLength(stderrClean),
    stateFilesCreated: stateFiles,
  };
}

const scenarios = [
  { key: "bare-fresh", args: ["models", "auth", "order"], invalidConfig: false },
  { key: "bare-invalid", args: ["models", "auth", "order"], invalidConfig: true },
  { key: "loglevel-after-invalid", args: ["models", "auth", "order", "--log-level", "debug"], invalidConfig: true },
  { key: "agent-before-invalid", args: ["models", "--agent", "worker", "auth", "order"], invalidConfig: true },
  { key: "help-flag", args: ["models", "auth", "order", "--help"], invalidConfig: false },
  { key: "help-sub", args: ["models", "auth", "order", "help"], invalidConfig: false },
  { key: "help-get", args: ["models", "auth", "order", "help", "get"], invalidConfig: false },
  { key: "unknown-invalid", args: ["models", "auth", "order", "nope"], invalidConfig: true },
  { key: "excess-get-invalid", args: ["models", "auth", "order", "get", "--provider", "openai", "extra"], invalidConfig: true },
  { key: "leaf-get-invalid", args: ["models", "auth", "order", "get", "--provider", "openai"], invalidConfig: true },
  { key: "after-double-dash", args: ["models", "auth", "order", "--", "--help"], invalidConfig: false },
];

const results = {};
console.log(`##### LABEL=${label} commit=${buildInfo.commit} buildId=${buildInfo.buildId} node=${spawnSync(nodeBin, ["-v"], { encoding: "utf8" }).stdout.trim()} #####`);
console.log("##### OPENCLAW_HIDE_BANNER / NO_COLOR / CI UNSET (env -i / env object without them); invalid config = {\"unknownTopLevelKeyForTest\": true} #####");

for (const sc of scenarios) {
  for (const mode of ["piped", "pty-split"]) {
    const id = `${sc.key}--${mode}`;
    const res = runCase({ id, args: sc.args, invalidConfig: sc.invalidConfig, mode });
    results[id] = res;
    const firstOut = (res.stdoutClean.split("\n").find((l) => l.trim()) || "").slice(0, 90);
    const firstErr = (res.stderrClean.split("\n").find((l) => l.trim()) || "").slice(0, 90);
    console.log(`CASE ${id} | exit=${res.exit} | stderrRawB=${res.stderrRawBytes} | stdoutB=${Buffer.byteLength(res.stdoutRaw)} | stateFiles=${JSON.stringify(res.stateFilesCreated)} | outFirst=${JSON.stringify(firstOut)} | errFirst=${JSON.stringify(firstErr)}`);
  }
}

console.log(`\n##### BEGIN VERBATIM TRANSCRIPTS (${label}, OPENCLAW_HIDE_BANNER unset) #####`);
const pick = [
  "bare-invalid--piped",
  "bare-invalid--pty-split",
  "loglevel-after-invalid--piped",
  "loglevel-after-invalid--pty-split",
  "agent-before-invalid--piped",
  "agent-before-invalid--pty-split",
  "unknown-invalid--piped",
  "excess-get-invalid--piped",
  "leaf-get-invalid--piped",
];
for (const id of pick) {
  const r = results[id];
  console.log(`\n----- VERBATIM ${id} -----`);
  console.log(`$ node dist/entry.js ${r.args.join(" ")}${r.invalidConfig ? "   (OPENCLAW_CONFIG_PATH=<isolated>/invalid.json)" : ""}`);
  console.log(`mode=${r.mode}${r.mode === "pty-split" ? " (stdin/stdout on PTY, stderr file read BEFORE cleanup)" : " (stdin/stdout/stderr pipes, captured separately)"} | exit=${r.exit} | stderrRawBytes=${r.stderrRawBytes} | stateFilesCreated=${JSON.stringify(r.stateFilesCreated)}`);
  console.log("[stdout, ANSI/CR-stripped for display]");
  process.stdout.write(r.stdoutClean);
  if (!r.stdoutClean.endsWith("\n")) process.stdout.write("\n");
  console.log(`[stderr, ${r.stderrRawBytes} raw bytes, ANSI/CR-stripped for display]`);
  process.stdout.write(r.stderrClean);
  if (r.stderrClean && !r.stderrClean.endsWith("\n")) process.stdout.write("\n");
}
console.log("\n##### END VERBATIM TRANSCRIPTS #####");
fs.writeFileSync(path.join(outDir, `${label}.json`), JSON.stringify(results, null, 2));
