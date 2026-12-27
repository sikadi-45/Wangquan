#!/usr/bin/env node
// Build a dependency-free Windows executable using Node's SEA support.
//
//     npm run package:win
//
// Output: dist/忘荃.exe
//
// The generated executable embeds a Copy of the current Node runtime, the
// bundled local server and every file under app/ (HTML, CSS, JS, WASM, SQLite
// dictionary).  Node and Python are NOT required on the target computer.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { copyFileSync, existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { rollup } from "rollup";

const require = createRequire(import.meta.url);
const { inject } = require("postject");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_DIR = path.join(ROOT, "app");
const BUILD_DIR = path.join(ROOT, ".build-standalone");
const DIST_DIR = path.join(ROOT, "dist");
const OUTPUT = path.join(DIST_DIR, "忘荃.exe");
const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

async function listFiles(directory, relative = "") {
  const entries = await readdir(path.join(directory, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await listFiles(directory, next)));
    else if (entry.isFile()) files.push(next);
  }
  return files.sort();
}

async function main() {
  await rm(BUILD_DIR, { recursive: true, force: true });
  await mkdir(BUILD_DIR, { recursive: true });
  await mkdir(DIST_DIR, { recursive: true });

  const assetIndexPath = path.join(BUILD_DIR, "asset-index.json");
  const appFiles = await listFiles(APP_DIR);
  const assets = { "asset-index.json": assetIndexPath };
  await writeFile(assetIndexPath, JSON.stringify(appFiles), "utf8");
  for (const relativePath of appFiles) {
    assets[`app/${relativePath}`] = path.join(APP_DIR, ...relativePath.split("/"));
  }

  const bundledServer = path.join(BUILD_DIR, "standalone.cjs");
  const bundle = await rollup({
    input: path.join(ROOT, "scripts", "standalone.mjs"),
    external: (id) => id.startsWith("node:"),
  });
  await bundle.write({
    file: bundledServer,
    format: "cjs",
    exports: "auto",
    inlineDynamicImports: true,
  });
  await bundle.close();

  const blobPath = path.join(BUILD_DIR, "sea-prep.blob");
  const seaConfigPath = path.join(BUILD_DIR, "sea-config.json");
  await writeFile(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundledServer,
        output: blobPath,
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
        assets,
      },
      null,
      2,
    ),
    "utf8",
  );

  console.log("[package] generating SEA blob...");
  execFileSync(process.execPath, [`--experimental-sea-config=${seaConfigPath}`], {
    cwd: ROOT,
    stdio: "inherit",
  });
  if (!existsSync(blobPath)) throw new Error("sea-prep.blob was not generated");

  const targetExe = OUTPUT;
  copyFileSync(process.execPath, targetExe);
  console.log("[package] injecting app assets and server...");
  await inject(targetExe, "NODE_SEA_BLOB", await readFile(blobPath), {
    sentinelFuse: SEA_FUSE,
    overwrite: true,
  });

  const info = await import("node:fs/promises").then(({ stat }) => stat(targetExe));
  console.log(`[package] wrote ${targetExe}`);
  console.log(`[package] size: ${(info.size / 1024 / 1024).toFixed(1)} MB`);
  console.log("[package] all app files embedded:", appFiles.length);
  await rm(BUILD_DIR, { recursive: true, force: true });
}

main().catch((error) => {
  console.error("[package] failed:", error?.message || error);
  process.exitCode = 1;
});
