import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliDir = resolve(scriptDir, "..");
const repoDir = resolve(cliDir, "..");

const pkg = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf-8"));
const mode = process.argv[2] === "mjs" ? "mjs" : "exe";

function resolveBunExecutable() {
  if (process.env.BUN_BIN) {
    return process.env.BUN_BIN;
  }
  if (process.platform !== "win32") {
    return "bun";
  }

  for (const candidate of ["bun.exe", "bun.cmd"]) {
    try {
      const output = execFileSync("where.exe", [candidate], {
        encoding: "utf-8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (!output) continue;
      if (output.toLowerCase().endsWith(".exe")) {
        return output;
      }
      const npmBundledExe = join(
        dirname(output),
        "node_modules",
        "bun",
        "bin",
        "bun.exe",
      );
      if (existsSync(npmBundledExe)) {
        return npmBundledExe;
      }
      return output;
    } catch {
      // Try next candidate.
    }
  }

  return "bun";
}

function runBun(args) {
  const bunBin = resolveBunExecutable();
  if (process.platform === "win32" && bunBin.toLowerCase().endsWith(".cmd")) {
    const comspec = process.env.ComSpec || "cmd.exe";
    execFileSync(comspec, ["/d", "/c", bunBin, ...args], {
      cwd: cliDir,
      stdio: "inherit",
    });
    return;
  }

  execFileSync(bunBin, args, {
    cwd: cliDir,
    stdio: "inherit",
  });
}

if (mode === "exe") {
  const outFile = join(
    repoDir,
    "desktop",
    "src-tauri",
    "binaries",
    "tokenarena-worker-x86_64-pc-windows-msvc.exe",
  );
  mkdirSync(dirname(outFile), { recursive: true });
  runBun([
    "build",
    join(cliDir, "src", "worker", "index.ts"),
    "--compile",
    "--minify",
    "--define",
    `__TOKEN_ARENA_VERSION__=${JSON.stringify(pkg.version)}`,
    "--outfile",
    outFile,
  ]);
} else {
  const outFile = join(cliDir, "dist", "worker.mjs");
  mkdirSync(dirname(outFile), { recursive: true });
  runBun([
    "build",
    join(cliDir, "src", "worker", "index.ts"),
    "--target=node",
    "--minify",
    "--define",
    `__TOKEN_ARENA_VERSION__=${JSON.stringify(pkg.version)}`,
    "--outfile",
    outFile,
  ]);
}
