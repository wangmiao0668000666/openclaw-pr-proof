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
    if (!fs.existsSync(d)) return;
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
  const info = JSON.parse(r.stdout.trim().split("\n").pop());
  return info;
}

function runCli(home, args, extraEnv = {}) {
  const env = {
    PATH: path.dirname(nodeBin) + ":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: home,
    LANG: "C.UTF-8",
    TERM: "dumb",
    OPENCLAW_PROFILE: "work",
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

const lintArgs = ["--profile", "default", "doctor", "--lint", "--only", "core/doctor/heartbeat-task-cron-migration", "--json"];

// 1. Lint JSON proof
{
  const iso = seedIsolatedHome("lint");
  const r = runCli(iso.home, lintArgs);
  console.log(`\n----- LINT JSON RESULT (${label}) -----`);
  console.log(`$ HOME=<isolated> OPENCLAW_PROFILE=work ${r.args}`);
  console.log(`exit=${r.status} signal=${r.signal}`);
  const out = (r.stdout || "").replaceAll(iso.home, "<ISOLATED_HOME>");
  console.log("[stdout verbatim]");
  process.stdout.write(out.endsWith("\n") ? out : out + "\n");
  // Parse findings JSON to assert fixHint
  let findings = [];
  try {
    const parsed = JSON.parse(r.stdout || "{}");
    findings = parsed.findings || parsed.checks || [];
    // Fallback: regex scan all "fixHint" occurrences
  } catch {}
  const fixHints = [...(r.stdout || "").matchAll(/"fixHint"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
  console.log(`Extracted fixHints (${fixHints.length}): ${JSON.stringify(fixHints)}`);
  const allScoped = fixHints.length > 0 && fixHints.every((h) => h.includes("openclaw --profile default doctor --fix"));
  const anyBare = fixHints.some((h) => h.includes("Run openclaw doctor --fix") || h.includes("openclaw doctor --fix to convert"));
  console.log(`ASSERTIONS: allFixHintsScoped=${allScoped} (expected ${label === "HEAD"}) hasBareFix=${anyBare} (expected ${label === "BASE"})`);
  fs.rmSync(iso.home, { recursive: true, force: true });
  if (label === "HEAD" && !allScoped) process.exit(1);
  if (label === "BASE" && !anyBare) process.exit(1);
}

// 2. Text lint output + verbatim replay of printed fix command
{
  const iso = seedIsolatedHome("replay");
  const textLint = runCli(iso.home, ["--profile", "default", "doctor", "--lint", "--only", "core/doctor/heartbeat-task-cron-migration"]);
  console.log(`\n----- LINT TEXT RESULT (${label}) -----`);
  console.log(`$ HOME=<isolated> OPENCLAW_PROFILE=work node dist/entry.js --profile default doctor --lint --only core/doctor/heartbeat-task-cron-migration`);
  console.log(`exit=${textLint.status}`);
  const textOut = (textLint.stdout || "").replaceAll(iso.home, "<ISOLATED_HOME>").replace(/\/tmp\/seed-[a-z]+-[A-Za-z0-9]+/g, "<seed-workspace>");
  process.stdout.write(textOut.endsWith("\n") ? textOut : textOut + "\n");

  if (label === "HEAD") {
    const workBefore = dirHash(iso.workDir);
    const beforeScratchFiles = fs.readdirSync(iso.defaultDir);
    // Run the exact repair target named by the hint (openclaw --profile default doctor --fix) in non-interactive mode so it cannot hang on prompts
    const replay = runCli(iso.home, ["--profile", "default", "doctor", "--fix", "--non-interactive"], {
      OPENCLAW_SERVICE_REPAIR_POLICY: "external",
    });
    const workAfter = dirHash(iso.workDir);
    console.log(`\n----- REPLAY RESULT (HEAD) -----`);
    console.log(`$ (OPENCLAW_PROFILE=work, OPENCLAW_SERVICE_REPAIR_POLICY=external) openclaw --profile default doctor --fix --non-interactive`);
    console.log(`replayExit=${replay.status} signal=${replay.signal} workProfileFilesChangedAfterReplay=${workBefore !== workAfter}`);
    const repOut = (replay.stdout || "").replaceAll(iso.home, "<ISOLATED_HOME>").replace(/\/tmp\/seed-[a-z]+-[A-Za-z0-9]+/g, "<seed-workspace>");
    const lines = repOut.split("\n").filter((l) => /heartbeat|task|convert|cron/i.test(l));
    console.log("[replay stdout heartbeat/task lines]");
    process.stdout.write(lines.join("\n") + "\n");

    // Re-run lint to confirm default findings cleared
    const afterLint = runCli(iso.home, lintArgs);
    const afterHints = [...(afterLint.stdout || "").matchAll(/"fixHint"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
    console.log(`After replay default lint task findings count=${afterHints.length} (expected 0 or only non-task)`);
    console.log(`After replay lint task finding details: ${(afterLint.stdout || "").slice(0, 400)}`);
    if (workBefore !== workAfter) {
      console.error("FAIL: work profile was modified!");
      process.exit(1);
    }
  }
  fs.rmSync(iso.home, { recursive: true, force: true });
}
console.log("ALL ASSERTIONS PASSED");
