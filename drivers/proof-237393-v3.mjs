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

function shq(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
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
  walk(root);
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

function cleanup(iso) {
  const stateFiles = listFiles(iso.state);
  fs.rmSync(iso.home, { recursive: true, force: true });
  fs.rmSync(iso.workDir, { recursive: true, force: true });
  return stateFiles;
}

function runPty({ id, args, invalidConfig, merged }) {
  const iso = makeIsolated(invalidConfig, id);
  const errFile = path.join(iso.workDir, "stderr.bin");
  const envPairs = Object.entries(iso.env).map(([k, v]) => `${k}=${shq(v)}`);
  const innerArgs = [nodeBin, entry, ...args].map(shq).join(" ");
  const redirect = merged ? "" : ` 2>${shq(errFile)}`;
  const innerCmd = `env -i ${envPairs.join(" ")} ${innerArgs}${redirect}`;
  const r = spawnSync("script", ["-qec", innerCmd, "/dev/null"], {
    encoding: "utf8",
    timeout: 90000,
    env: { PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
    input: "",
    maxBuffer: 16 * 1024 * 1024,
  });
  const stateFiles = cleanup(iso);
  const stdoutClean = stripAnsi(r.stdout ?? "");
  const stderrRaw = !merged && fs.existsSync(errFile) ? fs.readFileSync(errFile, "utf8") : "";
  const stderrClean = stripAnsi(stderrRaw);
  return {
    id, mode: "pty", merged, invalidConfig, args,
    exit: r.status, signal: r.signal,
    stdoutRaw: r.stdout ?? "", stdoutClean,
    stderrRaw: merged ? "" : stderrRaw, stderrClean,
    stderrRawBytes: merged ? null : Buffer.byteLength(stderrRaw),
    stderrCleanBytes: merged ? null : Buffer.byteLength(stderrClean),
    stateFilesCreated: stateFiles,
  };
}

function runPiped({ id, args, invalidConfig }) {
  const iso = makeIsolated(invalidConfig, id);
  const r = spawnSync(nodeBin, [entry, ...args], {
    encoding: "utf8",
    timeout: 90000,
    env: iso.env,
    input: "",
    maxBuffer: 16 * 1024 * 1024,
  });
  const stateFiles = cleanup(iso);
  return {
    id, mode: "piped", invalidConfig, args,
    exit: r.status, signal: r.signal,
    stdoutRaw: r.stdout ?? "", stdoutClean: stripAnsi(r.stdout ?? ""),
    stderrRaw: r.stderr ?? "", stderrClean: stripAnsi(r.stderr ?? ""),
    stderrRawBytes: Buffer.byteLength(r.stderr ?? ""),
    stderrCleanBytes: Buffer.byteLength(stripAnsi(r.stderr ?? "")),
    stateFilesCreated: stateFiles,
  };
}

const scenarios = [
  { key: "bare-fresh", args: (g) => ["models", g], invalidConfig: false },
  { key: "bare-invalid", args: (g) => ["models", g], invalidConfig: true },
  { key: "help-flag", args: (g) => ["models", g, "--help"], invalidConfig: false },
  { key: "help-sub", args: (g) => ["models", g, "help"], invalidConfig: false },
  { key: "help-leaf", args: (g) => ["models", g, "help", "list"], invalidConfig: false },
  { key: "agent-before", args: (g) => ["models", "--agent", "worker", g], invalidConfig: false },
  { key: "agent-after", args: (g) => ["models", g, "--agent", "worker"], invalidConfig: false },
  { key: "agent-before-invalid", args: (g) => ["models", "--agent", "worker", g], invalidConfig: true },
  { key: "leaf-list-invalid", args: (g) => ["models", g, "list", "--plain"], invalidConfig: true },
  { key: "unknown", args: (g) => ["models", g, "nope"], invalidConfig: false },
  { key: "json-bare", args: (g) => ["models", g, "--json"], invalidConfig: false },
];

const groups = ["image-fallbacks", "fallbacks"];
const results = {};
console.log(`##### LABEL=${label} commit=${buildInfo.commit} buildId=${buildInfo.buildId} node=${spawnSync(nodeBin, ["-v"], { encoding: "utf8" }).stdout.trim()} #####`);

for (const group of groups) {
  for (const sc of scenarios) {
    for (const variant of ["pty-split", "pty-merged", "piped"]) {
      // Keep runtime bounded: run all variants for primary 4 help scenarios + agent scenarios,
      // and piped + pty-split for remaining controls.
      const primary = ["bare-fresh", "bare-invalid", "agent-before", "agent-after", "agent-before-invalid"].includes(sc.key);
      if (!primary && variant === "pty-merged") continue;
      const id = `${group}--${sc.key}--${variant}`;
      const args = sc.args(group);
      const common = { id, args, invalidConfig: sc.invalidConfig };
      const res = variant === "pty-merged"
        ? runPty({ ...common, merged: true })
        : variant === "pty-split"
          ? runPty({ ...common, merged: false })
          : runPiped(common);
      results[id] = res;
      const firstOut = (stripAnsi(res.stdoutClean).split("\n").find((l) => l.trim()) || "");
      const firstErr = (res.stderrClean.split("\n").find((l) => l.trim()) || "");
      console.log(`CASE ${id} | exit=${res.exit} | stderrRawB=${res.stderrRawBytes} | stderrCleanB=${res.stderrCleanBytes} | stdoutB=${Buffer.byteLength(res.stdoutRaw)} | stateFiles=${res.stateFilesCreated.length} | outFirst=${JSON.stringify(firstOut)} | errFirst=${JSON.stringify(firstErr)}`);
    }
  }
}

// Full raw transcript dump for image-fallbacks on HEAD so body can embed verbatim blocks.
if (label === "HEAD") {
  console.log("\n##### BEGIN VERBATIM TRANSCRIPTS (HEAD, image-fallbacks, OPENCLAW_HIDE_BANNER unset) #####");
  const pick = [
    "image-fallbacks--bare-fresh--pty-split",
    "image-fallbacks--bare-fresh--pty-merged",
    "image-fallbacks--bare-fresh--piped",
    "image-fallbacks--bare-invalid--pty-split",
    "image-fallbacks--bare-invalid--pty-merged",
    "image-fallbacks--bare-invalid--piped",
    "image-fallbacks--agent-before--piped",
    "image-fallbacks--agent-after--piped",
    "fallbacks--agent-before--piped",
  ];
  for (const id of pick) {
    const r = results[id];
    console.log(`\n----- VERBATIM ${id} -----`);
    console.log(`$ node dist/entry.js ${r.args.join(" ")}${r.invalidConfig ? "   (OPENCLAW_CONFIG_PATH=<isolated>/invalid.json)" : ""}`);
    console.log(`mode=${r.mode}${r.merged ? " (stdin/stdout/stderr all on one PTY)" : r.mode === "pty" ? " (stdin/stdout on PTY, stderr captured separately)" : " (stdin/stdout/stderr pipes, captured separately)"} | exit=${r.exit} | stderrRawBytes=${r.stderrRawBytes} | stateFilesCreated=${JSON.stringify(r.stateFilesCreated)}`);
    if (r.mode === "pty" && !r.merged) {
      console.log("[stdout on PTY, ANSI/CR-stripped for display]");
      process.stdout.write(r.stdoutClean);
      if (!r.stdoutClean.endsWith("\n")) process.stdout.write("\n");
      console.log("[stderr file, raw byte count=" + Buffer.byteLength(r.stderrRaw) + "]");
      if (r.stderrRaw) process.stdout.write(stripAnsi(r.stderrRaw));
    } else if (r.mode === "pty" && r.merged) {
      console.log("[merged PTY transcript, ANSI/CR-stripped for display]");
      process.stdout.write(r.stdoutClean);
      if (!r.stdoutClean.endsWith("\n")) process.stdout.write("\n");
    } else {
      console.log(`[stdout pipe, ${Buffer.byteLength(r.stdoutRaw)} raw bytes, verbatim]`);
      process.stdout.write(r.stdoutRaw);
      if (!r.stdoutRaw.endsWith("\n")) process.stdout.write("\n");
      console.log(`[stderr pipe, ${Buffer.byteLength(r.stderrRaw)} raw bytes, ANSI-stripped]`);
      process.stdout.write(stripAnsi(r.stderrRaw));
      if (r.stderrRaw && !stripAnsi(r.stderrRaw).endsWith("\n")) process.stdout.write("\n");
    }
  }
  console.log("\n##### END VERBATIM TRANSCRIPTS #####");
}

fs.writeFileSync(path.join(outDir, `${label}.json`), JSON.stringify(results, null, 2));
