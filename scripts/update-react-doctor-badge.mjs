#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const readmePath = join(repoRoot, "README.md");
const shouldCheckStaged = process.argv.includes("--staged");

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    stdio: options.stdio ?? "pipe",
    // On Windows, executables like `pnpm` resolve to `pnpm.cmd`, which Node's
    // spawnSync cannot launch without a shell (it returns ENOENT otherwise).
    shell: process.platform === "win32",
    env: { ...process.env, NO_COLOR: "1", ...options.env },
  });
}

function parseCountsFromDiagnosticsFile(output) {
  const dirMatch = output.match(/Full diagnostics written to\s+(.+)/);
  if (!dirMatch) return null;

  const diagnosticsPath = join(dirMatch[1].trim(), "diagnostics.json");
  if (!existsSync(diagnosticsPath)) return null;

  try {
    const diagnostics = JSON.parse(readFileSync(diagnosticsPath, "utf8"));
    if (!Array.isArray(diagnostics)) return null;

    let errorCount = 0;
    let warningCount = 0;
    const affectedFiles = new Set();

    for (const diagnostic of diagnostics) {
      if (diagnostic?.severity === "error") {
        errorCount += 1;
      } else {
        warningCount += 1;
      }
      if (typeof diagnostic?.filePath === "string" && diagnostic.filePath) {
        affectedFiles.add(diagnostic.filePath);
      }
    }

    return {
      errors: String(errorCount),
      warnings: String(warningCount),
      files: String(affectedFiles.size),
    };
  } catch {
    return null;
  }
}

if (shouldCheckStaged) {
  const diff = run("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"]);
  if (diff.status !== 0) {
    process.stderr.write(diff.stderr || "Failed to inspect staged changes.\n");
    process.exit(diff.status ?? 1);
  }

  const hasWebChanges = diff.stdout
    .split("\n")
    .some((file) => file === "web" || file.startsWith("web/"));

  if (!hasWebChanges) {
    console.log("React Doctor badge: no staged web changes; skipping.");
    process.exit(0);
  }
}

console.log("React Doctor badge: running pnpm react-doctor...");
const doctor = run("pnpm", ["react-doctor"]);
const output = `${doctor.stdout || ""}${doctor.stderr || ""}`;
process.stdout.write(doctor.stdout || "");
process.stderr.write(doctor.stderr || "");

if (doctor.status !== 0) {
  console.error("React Doctor failed; README badge was not updated.");
  process.exit(doctor.status ?? 1);
}

// 部分平台的 lint 启动失败仍返回 0；不完整扫描不能替换上次完整检查的徽章。
if (/lint checks failed/i.test(output)) {
  console.warn(
    "React Doctor lint scan was incomplete; keeping the existing README badge.",
  );
  process.exit(0);
}

const scoreMatch = output.match(/\b(\d{1,3})\s*\/\s*100\b/);
const issuesMatch = output.match(
  /\b(\d+)\s+issues?\s+across\s+(\d+)(?:\/\d+)?\s+files?\b/i,
);
const errorsMatch = output.match(/\b(\d+)\s+errors?\b/i);
const warningsMatch = output.match(/\b(\d+)\s+warnings?\b/i);

if (!scoreMatch) {
  console.error("React Doctor score was not found in output.");
  process.exit(1);
}

const score = Number(scoreMatch[1]);
if (!Number.isInteger(score) || score < 0 || score > 100) {
  console.error(`React Doctor score is invalid: ${scoreMatch[1]}`);
  process.exit(1);
}

const parsedDiagnostics = parseCountsFromDiagnosticsFile(output);
const totalIssues = Number(issuesMatch?.[1] ?? 0);
const parsedErrors = errorsMatch ? Number(errorsMatch[1]) : 0;
const parsedWarnings = warningsMatch
  ? Number(warningsMatch[1])
  : Math.max(0, totalIssues - parsedErrors);

const errors = parsedDiagnostics?.errors ?? String(parsedErrors);
const warnings = parsedDiagnostics?.warnings ?? String(parsedWarnings);
const files = parsedDiagnostics?.files ?? issuesMatch?.[2] ?? "0";
const badge = `[![React Doctor](https://www.react.doctor/share/badge?p=web&s=${score}&e=${errors}&w=${warnings}&f=${files})](https://www.react.doctor/share?p=web&s=${score}&e=${errors}&w=${warnings}&f=${files})`;
const badgePattern = /\s*\[!\[React Doctor\]\(https:\/\/www\.react\.doctor\/share\/badge\?[^\)]*\)\]\(https:\/\/www\.react\.doctor\/share\?[^\)]*\)/;

const original = readFileSync(readmePath, "utf8");
let next;

if (badgePattern.test(original)) {
  next = original.replace(badgePattern, ` ${badge}`);
} else {
  const lines = original.split("\n");
  const badgeLineIndex = lines.findIndex((line) => line.includes("[![Docker Image]"));
  if (badgeLineIndex === -1) {
    console.error("Could not find README badge line to update.");
    process.exit(1);
  }
  lines[badgeLineIndex] = `${lines[badgeLineIndex]} ${badge}`;
  next = lines.join("\n");
}

if (next !== original) {
  writeFileSync(readmePath, next);
  console.log(
    `React Doctor badge updated: ${score}/100 (${errors} errors, ${warnings} warnings across ${files} files).`,
  );
} else {
  console.log(`React Doctor badge already current: ${score}/100.`);
}
