import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const [label, treeDir, nodeBin, seedScript, checkoutDir] = process.argv.slice(2);
const buildInfo = JSON.parse(fs.readFileSync(path.join(treeDir, "dist", "build-info.json"), "utf8"));
const entry = path.join(treeDir, "dist", "entry.js");
console.log(
  `##### LABEL=${label} commit=${buildInfo.commit} buildId=${buildInfo.buildId} node=${spawnSync(nodeBin, ["-v"], { encoding: "utf8" }).stdout.trim()} #####`,
);

function dirHash(dir) {
  const out = [];
  function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else {
        const h = crypto
          .createHash("sha256")
          .update(fs.readFileSync(p))
          .digest("hex")
          .slice(0, 16);
        out.push(`${path.relative(dir, p)}:${h}`);
      }
    }
  }
  walk(dir);
  return out.join("\n");
}

function seedIsolatedHome(tag) {
  const tmpRoot = fs.mkdtempSync(path.join("/tmp", `oc-htask-${label}-${tag}-`));
  const r = spawnSync(nodeBin, ["--import", path.join(checkoutDir, "scripts/tsx.mjs"), seedScript], {
    encoding: "utf8",
    env: { ...process.env, CHECKOUT_DIR: checkoutDir, TARGET_HOME: tmpRoot },
    timeout: 120000,
  });
  if (r.status !== 0) {
    console.error("SEED FAILED:", r.stderr, r.stdout);
    process.exit(1);
  }
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

function runCli(home, args, extraEnv = {}) {
  const env = {
    PATH: path.dirname(nodeBin) + ":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: home,
    LANG: "C.UTF-8",
    TERM: "dumb",
    ...extraEnv,
  };
  const r = spawnSync(nodeBin, [entry, ...args], {
    encoding: "utf8",
    timeout: 120000,
    input: "",
    env,
  });
  return { ...r, args: `node dist/entry.js ${args.join(" ")}` };
}

const lintArgs = [
  "--profile",
  "default",
  "doctor",
  "--lint",
  "--only",
  "core/doctor/heartbeat-task-cron-migration",
  "--json",
];

function extractFixHints(stdout) {
  return [...(stdout || "").matchAll(/"fixHint"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
}

function extractStorePath(stdout) {
  const m = (stdout || "").match(/"path"\s*:\s*"([^"]+)"/);
  return m ? m[1] : "<none>";
}

function assertHint(tag, fixHints, expectScoped) {
  const scoped = fixHints.length > 0 && fixHints.every((h) => h.includes("openclaw --profile default doctor --fix"));
  const bare = fixHints.some((h) => /Run openclaw doctor --fix/.test(h));
  console.log(`[${tag}] scoped=${scoped} bare=${bare} expectedScoped=${expectScoped}`);
  if (expectScoped && !scoped) {
    console.error(`FAIL[${tag}]: expected scoped hint`);
    process.exit(1);
  }
  if (!expectScoped && !bare) {
    console.error(`FAIL[${tag}]: expected bare hint`);
    process.exit(1);
  }
}

// Scenario A: explicit `--profile default` with OPENCLAW_PROFILE=work exported.
// The hint must name the explicitly selected profile.
{
  const iso = seedIsolatedHome("explicit");
  const r = runCli(iso.home, lintArgs, { OPENCLAW_PROFILE: "work" });
  console.log(`\n----- SCENARIO A: EXPLICIT --profile default (OPENCLAW_PROFILE=work exported) (${label}) -----`);
  console.log(`$ HOME=<isolated> OPENCLAW_PROFILE=work ${r.args}`);
  console.log(`exit=${r.status} signal=${r.signal}`);
  const fixHints = extractFixHints(r.stdout);
  console.log(`storePath=${extractStorePath(r.stdout).replaceAll(iso.home, "<ISOLATED_HOME>")}`);
  console.log(`Extracted fixHints (${fixHints.length}): ${JSON.stringify(fixHints)}`);
  assertHint(`explicit-${label}`, fixHints, label === "HEAD");
  fs.rmSync(iso.home, { recursive: true, force: true });
}

// Scenario B: inherited OPENCLAW_PROFILE=default plus ~/.openclaw/.env redirecting
// OPENCLAW_STATE_DIR to a separate SQLite cron store. The lint run inspects the .env
// store; the hint must stay bare so replay keeps honoring that .env.
{
  const iso = seedIsolatedHome("env");
  const envDir = iso.envDir;
  const envStoreDir = iso.envStoreDir;
  fs.writeFileSync(
    path.join(iso.defaultDir, ".env"),
    `OPENCLAW_STATE_DIR=${envStoreDir}\n`,
  );
  const r = runCli(iso.home, ["doctor", "--lint", "--only", "core/doctor/heartbeat-task-cron-migration", "--json"], {
    OPENCLAW_PROFILE: "default",
  });
  console.log(`\n----- SCENARIO B: INHERITED OPENCLAW_PROFILE=default + ~/.openclaw/.env redirect (${label}) -----`);
  console.log(`$ HOME=<isolated> OPENCLAW_PROFILE=default node dist/entry.js doctor --lint --only core/doctor/heartbeat-task-cron-migration --json`);
  console.log(`exit=${r.status} signal=${r.signal}`);
  const fixHints = extractFixHints(r.stdout);
  const storePath = extractStorePath(r.stdout).replaceAll(iso.home, "<ISOLATED_HOME>");
  console.log(`storePath=${storePath}`);
  console.log(`Extracted fixHints (${fixHints.length}): ${JSON.stringify(fixHints)}`);
  const pathInEnvStore = storePath.includes(path.basename(envStoreDir));
  console.log(`lintInspectedEnvStore=${pathInEnvStore}`);
  if (!pathInEnvStore) {
    console.error("FAIL: lint did not inspect the .env-redirected store");
    process.exit(1);
  }
  assertHint(`inherited-env-${label}`, fixHints, false);

  if (label === "HEAD") {
    // Replay the bare command the hint printed (no --profile flag) with the same inherited env.
    const beforeDefault = dirHash(iso.defaultDir);
    const beforeEnvStore = dirHash(envStoreDir);
    const replay = runCli(iso.home, ["doctor", "--fix", "--non-interactive"], {
      OPENCLAW_PROFILE: "default",
      OPENCLAW_SERVICE_REPAIR_POLICY: "external",
    });
    const afterDefault = dirHash(iso.defaultDir);
    const afterEnvStore = dirHash(envStoreDir);
    console.log(`\n----- REPLAY BARE REPAIR (HEAD) -----`);
    console.log(
      `$ (OPENCLAW_PROFILE=default, OPENCLAW_SERVICE_REPAIR_POLICY=external) openclaw doctor --fix --non-interactive`,
    );
    console.log(
      `replayExit=${replay.status} signal=${replay.signal} defaultStateFilesChanged=${beforeDefault !== afterDefault} envStoreFilesChanged=${beforeEnvStore !== afterEnvStore}`,
    );
    const repOut = (replay.stdout || "").replaceAll(iso.home, "<ISOLATED_HOME>");
    const lines = repOut.split("\n").filter((l) => /heartbeat|task|convert|cron/i.test(l));
    console.log("[replay stdout heartbeat/task lines]");
    process.stdout.write(lines.join("\n") + "\n");
  }
  fs.rmSync(iso.home, { recursive: true, force: true });
}

console.log("ALL ASSERTIONS PASSED");
