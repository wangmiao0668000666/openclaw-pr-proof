#!/usr/bin/env node
// Compares a PR's nested bare-help command against main's already-merged `system` and root `openclaw`
// in interactive PTY terminal setups, with a loopback TCP listener counting any Gateway connection attempts.
// Usage: node terminal-compare-proof.mjs <LABEL> <treeDir> <cmd> <nested> <leafCmdLine...> <nodeBin> <outDir>

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const [label, treeDir, cmd, nested, leafCmdLine, nodeBin, outDir] = process.argv.slice(2);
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

// Start a loopback TCP listener on an ephemeral port to count incoming connections (Gateway-attempt detector).
const connCounts = new Map();
const server = net.createServer((sock) => {
  const tag = sock.remotePort ? "conn" : "conn";
  connCounts.set(tag, (connCounts.get(tag) ?? 0) + 1);
  sock.on("error", () => {});
  sock.end();
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

// Hook process-level connection count per case by running a tiny inline preload script that wraps net.Socket.prototype.connect.
const preloadPath = path.join(outDir, "count-net-connect.cjs");
fs.writeFileSync(
  preloadPath,
  `
const net = require("node:net");
const origConnect = net.Socket.prototype.connect;
let count = 0;
net.Socket.prototype.connect = function(...args) {
  count++;
  process.stderr.write("\\n__TCP_CONNECT_ATTEMPT #" + count + " to " + JSON.stringify(args.slice(0, 2)) + "__\\n");
  return origConnect.apply(this, args);
};
`,
);

function runCase({ id, args, invalidConfig, mode }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `oc-cmp-home-`));
  const state = path.join(home, "state");
  fs.mkdirSync(state, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `oc-cmp-work-`));
  const errFile = path.join(workDir, "stderr.bin");
  let badCfg = "";
  if (invalidConfig) {
    badCfg = path.join(workDir, "invalid.json");
    fs.writeFileSync(badCfg, '{"unknownTopLevelKeyForTest": true}\n');
  }

  const envPairs = [
    `PATH=${shq(path.dirname(nodeBin) + ":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")}`,
    `LANG=C.UTF-8`,
    `TERM=xterm-256color`,
    `HOME=${shq(home)}`,
    `OPENCLAW_STATE_DIR=${shq(state)}`,
  ];
  if (invalidConfig) envPairs.push(`OPENCLAW_CONFIG_PATH=${shq(badCfg)}`);
  // Point Gateway URL at our loopback TCP counter too (extra belt-and-suspenders).
  envPairs.push(`OPENCLAW_GATEWAY_URL=${shq(`ws://127.0.0.1:${port}`)}`);

  const nodeArgs = [nodeBin, "--require", preloadPath, entry, ...args].map(shq).join(" ");
  // mode:
  //  "all-pty": stdin/stdout/stderr all on the PTY (script default)
  //  "pty-out-err-pipe": stdin/stderr to files (non-TTY), stdout on PTY
  //  "pty-in-out-err-pipe": stdin from PTY, stdout on PTY, stderr to file
  let inner;
  if (mode === "all-pty") {
    inner = `env -i ${envPairs.join(" ")} ${nodeArgs}`;
  } else if (mode === "pty-out-err-pipe") {
    inner = `env -i ${envPairs.join(" ")} ${nodeArgs} </dev/null 2>${shq(errFile)}`;
  } else {
    inner = `env -i ${envPairs.join(" ")} ${nodeArgs} 2>${shq(errFile)}`;
  }

  const r = spawnSync("script", ["-qec", inner, "/dev/null"], {
    encoding: "utf8",
    timeout: 60000,
    env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
    input: mode === "all-pty" ? "n\n" : "",
    maxBuffer: 16 * 1024 * 1024,
  });

  const termClean = stripAnsi(r.stdout ?? "");
  const errRaw = fs.existsSync(errFile) ? fs.readFileSync(errFile, "utf8") : "";
  const errClean = stripAnsi(errRaw);
  const connAttemptsInTerm = (termClean.match(/__TCP_CONNECT_ATTEMPT/g) ?? []).length;
  const connAttemptsInErr = (errClean.match(/__TCP_CONNECT_ATTEMPT/g) ?? []).length;

  const stateFiles = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d).sort()) {
      const full = path.join(d, f);
      if (fs.statSync(full).isDirectory()) walk(full);
      else stateFiles.push(path.relative(state, full));
    }
  };
  walk(state);

  const outCleanForPty = mode === "all-pty" ? termClean : termClean;
  const firstLineOut = outCleanForPty.split("\n").find((l) => l.trim() !== "") ?? "";

  const res = {
    id,
    mode,
    argv: `node dist/entry.js ${args.join(" ")}`,
    invalidConfig,
    exitStatus: r.status,
    signal: r.signal,
    ptyTranscriptBytesClean: Buffer.byteLength(termClean),
    stderrFileBytesRaw: mode === "all-pty" ? null : Buffer.byteLength(errRaw),
    stderrFileBytesClean: mode === "all-pty" ? null : Buffer.byteLength(errClean),
    firstNonEmptyPtyLine: firstLineOut,
    tcpConnectAttempts: connAttemptsInTerm + connAttemptsInErr,
    stateFilesCreated: stateFiles,
  };

  const base = path.join(outDir, `${label}-${id}`);
  fs.writeFileSync(`${base}.pty.txt`, termClean);
  if (mode !== "all-pty") fs.writeFileSync(`${base}.stderr.txt`, errClean);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workDir, { recursive: true, force: true });
  return { ...res, ptyText: termClean, stderrText: errClean };
}

const leafArgs = leafCmdLine.split(" ");
const target = [cmd, nested];
const all = [];
const scenarios = [
  { id: "root-bare-all-pty", args: [], invalidConfig: false, mode: "all-pty" },
  { id: "ref-system-bare-all-pty", args: ["system"], invalidConfig: false, mode: "all-pty" },
  { id: "ref-system-bare-pty-out-err-pipe", args: ["system"], invalidConfig: false, mode: "pty-out-err-pipe" },
  { id: "ref-system-bare-invalid-pty-out-err-pipe", args: ["system"], invalidConfig: true, mode: "pty-out-err-pipe" },

  { id: "target-bare-all-pty", args: target, invalidConfig: false, mode: "all-pty" },
  { id: "target-bare-invalid-all-pty", args: target, invalidConfig: true, mode: "all-pty" },
  { id: "target-bare-pty-out-err-pipe", args: target, invalidConfig: false, mode: "pty-out-err-pipe" },
  { id: "target-bare-invalid-pty-out-err-pipe", args: target, invalidConfig: true, mode: "pty-out-err-pipe" },

  { id: "leaf-invalid-pty-out-err-pipe", args: [...target, ...leafArgs], invalidConfig: true, mode: "pty-out-err-pipe" },
  { id: "leaf-invalid-all-pty", args: [...target, ...leafArgs], invalidConfig: true, mode: "all-pty" },
];

console.log(`##### COMPARE PROOF ${label} commit=${buildInfo.commit} buildId=${buildInfo.buildId} node=${nodeBin} #####`);
console.log(`OPENCLAW_HIDE_BANNER unset (env -i); NO_COLOR unset; Gateway pointed at loopback ws://127.0.0.1:${port} + net.Socket.connect counter preload`);
for (const s of scenarios) {
  const res = runCase(s);
  all.push(res);
  console.log(`\n=== ${res.id} :: ${res.argv} (invalidConfig=${res.invalidConfig}, mode=${res.mode}) ===`);
  console.log(
    `exit=${res.exitStatus} signal=${res.signal} ptyCleanBytes=${res.ptyTranscriptBytesClean} stderrFileBytesRaw=${res.stderrFileBytesRaw} tcpConnectAttempts=${res.tcpConnectAttempts} stateFilesCreated=${JSON.stringify(res.stateFilesCreated)}`,
  );
  console.log(`--- PTY transcript (ANSI-stripped, CR removed, unfiltered) ---`);
  process.stdout.write(res.ptyText);
  console.log(`--- end PTY transcript ---`);
  if (res.mode !== "all-pty") {
    console.log(`--- separate stderr (${res.stderrFileBytesRaw} raw bytes) ---`);
    process.stdout.write(res.stderrText);
    console.log(`--- end separate stderr ---`);
  }
}

server.close();
fs.writeFileSync(
  path.join(outDir, `${label}.compare.json`),
  JSON.stringify(
    {
      label,
      commit: buildInfo.commit,
      buildId: buildInfo.buildId,
      nodeVersion: spawnSync(nodeBin, ["-v"], { encoding: "utf8" }).stdout.trim(),
      cases: all.map(({ ptyText, stderrText, ...r }) => r),
    },
    null,
    2,
  ),
);
