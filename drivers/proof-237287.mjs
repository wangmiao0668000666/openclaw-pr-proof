import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const [label, treeDir, nodeBin, seedScript, checkoutDir] = process.argv.slice(2);
const buildInfo = JSON.parse(fs.readFileSync(path.join(treeDir, "dist", "build-info.json"), "utf8"));
const entry = path.join(treeDir, "dist", "entry.js");
console.log(`##### LABEL=${label} commit=${buildInfo.commit} buildId=${buildInfo.buildId} node=${spawnSync(nodeBin, ["-v"], { encoding: "utf8" }).stdout.trim()} #####`);

function dirHash(dir) {
  const out = [];
  function walk(d) {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else {
        const h = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").slice(0, 16);
        out.push(`${path.relative(dir, p)}:${h}`);
      }
    }
  }
  walk(dir);
  return out.join("\n");
}

function seedIsolatedHome(tag) {
  const tmpRoot = fs.mkdtempSync(path.join("/tmp", `oc-237287-${label}-${tag}-`));
  const r = spawnSync(nodeBin, ["--import", path.join(checkoutDir, "scripts/tsx.mjs"), seedScript], {
    encoding: "utf8",
    env: { ...process.env, CHECKOUT_DIR: checkoutDir, TARGET_HOME: tmpRoot },
    timeout: 120000,
  });
  if (r.status !== 0) {
    console.error("SEED FAILED:", r.stderr, r.stdout);
    process.exit(1);
  }
  const info = JSON.parse(r.stdout.trim().split("\n").pop());
  return info;
}

function runCli(home, extraArgs, extraEnv = {}) {
  const env = {
    PATH: path.dirname(nodeBin) + ":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: home,
    LANG: "C.UTF-8",
    TERM: "dumb",
    OPENCLAW_PROFILE: "work",
    ...extraEnv,
  };
  const args = extraArgs[0] === "__ROOT__" ? extraArgs.slice(1) : [...extraArgs];
  const r = spawnSync(nodeBin, [entry, ...args], {
    encoding: "utf8",
    timeout: 120000,
    input: "",
    env,
  });
  return { ...r, args: `node dist/entry.js ${args.join(" ")}` };
}

const scenarios = [
  { id: "explicit-default-ambient-work", args: ["__ROOT__", "--profile", "default", "doctor", "--non-interactive"] },
  { id: "explicit-work-control", args: ["__ROOT__", "--profile", "work", "doctor", "--non-interactive"] },
];

const summary = [];
for (const sc of scenarios) {
  const iso = seedIsolatedHome(sc.id);
  const beforeWork = dirHash(path.join(iso.home, ".openclaw-work"));
  const r = runCli(iso.home, sc.args);
  const afterWork = dirHash(path.join(iso.home, ".openclaw-work"));

  console.log(`\n----- RESULT ${label} ${sc.id} -----`);
  console.log(`$ HOME=<isolated> OPENCLAW_PROFILE=work ${r.args}`);
  console.log(`exit=${r.status} signal=${r.signal} workProfileFilesChanged=${beforeWork !== afterWork}`);
  const out = r.stdout || "";
  const err = r.stderr || "";
  // Print full stdout/stderr verbatim (redacting the isolated tmp path only for readability)
  const cleanOut = out.replaceAll(iso.home, "<ISOLATED_HOME>");
  const cleanErr = err.replaceAll(iso.home, "<ISOLATED_HOME>");
  console.log("[stdout verbatim, isolated home path replaced]");
  process.stdout.write(cleanOut.endsWith("\n") || !cleanOut ? cleanOut : cleanOut + "\n");
  console.log(`[stderr verbatim, ${Buffer.byteLength(err)} raw bytes, isolated home path replaced]`);
  process.stdout.write(cleanErr.endsWith("\n") || !cleanErr ? cleanErr : cleanErr + "\n");

  const combined = cleanOut + "\n" + cleanErr;
  const hasScopedFix = combined.includes("openclaw --profile default doctor --fix to reconstruct the journal");
  const hasBareFix = combined.includes("Run openclaw doctor --fix to reconstruct the journal");
  console.log(`ASSERTIONS: hasScopedFix(${label === "HEAD" ? "expected" : "expected absent"})=${hasScopedFix} hasBareFix(${label === "HEAD" ? "expected absent" : "expected"})=${hasBareFix}`);

  if (label === "HEAD" && sc.id === "explicit-default-ambient-work") {
    if (!hasScopedFix) {
      console.error("FAIL: HEAD missing scoped reconstruction hint!");
      process.exit(1);
    }
    // Replay the printed command verbatim in the same shell (with OPENCLAW_PROFILE=work) via CLI
    const defaultBeforeFix = fs.existsSync(path.join(iso.defaultDir, "state", "openclaw.sqlite"));
    const workBeforeReplay = dirHash(path.join(iso.home, ".openclaw-work"));
    const replay = runCli(iso.home, ["__ROOT__", "--profile", "default", "doctor", "--fix", "--non-interactive"]);
    const afterWorkReplay = dirHash(path.join(iso.home, ".openclaw-work"));
    const defaultDb = new (await import("node:sqlite")).DatabaseSync(path.join(iso.defaultDir, "state", "openclaw.sqlite"), { readOnly: true });
    const tables = defaultDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_deletion_journal'").all();
    defaultDb.close();
    console.log(`\n----- REPLAY RESULT (${label}) -----`);
    console.log(`$ (OPENCLAW_PROFILE=work) openclaw --profile default doctor --fix --non-interactive`);
    console.log(`replayExit=${replay.status} defaultStateDbExists=${defaultBeforeFix} defaultJournalTablePresentAfterFix=${tables.length === 1} workProfileFilesChangedAfterReplay=${workBeforeReplay !== afterWorkReplay}`);
    if (tables.length !== 1 || workBeforeReplay !== afterWorkReplay) {
      console.error("FAIL: replay did not restore default journal or modified work!");
      process.exit(1);
    }
    fs.rmSync(iso.home, { recursive: true, force: true });
  } else {
    if (!hasBareFix && label === "BASE" && sc.id === "explicit-default-ambient-work") {
      console.error("FAIL: BASE did not reproduce bare openclaw doctor --fix hint!");
      process.exit(1);
    }
    fs.rmSync(iso.home, { recursive: true, force: true });
  }
  summary.push({ id: sc.id, exit: r.status, hasScopedFix, hasBareFix });
}
console.log("SUMMARY " + JSON.stringify(summary));
