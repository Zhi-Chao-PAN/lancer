import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { globSync } from "glob";
import { minimatch } from "minimatch";
import semver from "semver";
import { approvedDependencyRange } from "./dependency-overrides.mjs";
import { spawnProcess } from "./launcher.mjs";

const parent = { name: "@earendil-works/pi-coding-agent", version: "1.4.0" };
const overrides = { "undici@>=8 <8.12.3": "8.12.3" };

test("packaging requires the exact approved security backport, not the vulnerable pin", () => {
  const range = approvedDependencyRange(parent, "undici", "8.10.2", overrides);
  assert.equal(range, "8.12.3");
  assert.equal(semver.satisfies("8.12.3", range), true);
  assert.equal(semver.satisfies("8.10.2", range), false);
  assert.equal(semver.satisfies("8.13.0", range), false);
});

test("unrelated, broad, invalid or non-pinned overrides do not relax the requirement", () => {
  assert.equal(approvedDependencyRange(parent, "undici", "7.0.0", overrides), "7.0.0");
  assert.equal(approvedDependencyRange(parent, "undici", "*", overrides), "*");
  assert.equal(approvedDependencyRange(parent, "undici", "8.10.2", {}), "8.10.2");
  assert.equal(
    approvedDependencyRange(parent, "undici", "8.10.2", { undici: "^8.12.3" }),
    "8.10.2",
  );
  assert.equal(
    approvedDependencyRange(parent, "undici", "8.10.2", { "undici@invalid": "8.12.3" }),
    "8.10.2",
  );
});

test("parent-scoped overrides apply only to the intended consumer", () => {
  const scoped = { "@electron/rebuild>node-abi": "4.40.0" };
  assert.equal(
    approvedDependencyRange(
      { name: "@electron/rebuild", version: "4.0.4" },
      "node-abi",
      "^4.2.0",
      scoped,
    ),
    "4.40.0",
  );
  assert.equal(approvedDependencyRange(parent, "node-abi", "^4.2.0", scoped), "^4.2.0");
});

test("desktop glob and Pi matching agree on nested source files", () => {
  const pattern = "scripts/**/dependency-overrides*.mjs";
  const files = globSync(pattern, {
    cwd: new URL("../", import.meta.url),
    nodir: true,
    posix: true,
  });
  assert.deepEqual(files.sort(), [
    "scripts/dependency-overrides.mjs",
    "scripts/dependency-overrides.test.mjs",
  ]);
  for (const file of files) assert.equal(minimatch(file, pattern), true);
  assert.equal(minimatch("scripts/.local/dependency-overrides.mjs", pattern), false);
});

test("desktop launcher preserves argument boundaries and child exit status", async () => {
  const args = ["a path with spaces", "left&right", "扩展"];
  const child = spawnProcess(
    process.execPath,
    [
      "-e",
      "process.stdout.write(JSON.stringify(process.argv.slice(1))); process.exitCode = 7",
      ...args,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  const [code] = await once(child, "close");
  assert.equal(code, 7);
  assert.deepEqual(JSON.parse(output), args);
});

test("the Electron builder resolves compatible CommonJS archive and plist APIs", () => {
  const fromDesktop = createRequire(import.meta.url);
  const fromBuilder = createRequire(fromDesktop.resolve("electron-builder"));
  const fromAppBuilder = createRequire(fromBuilder.resolve("app-builder-lib"));
  const plist = fromAppBuilder("plist");
  const archive = fromAppBuilder("tar");
  const info = { CFBundleName: "Lancer & Tools", LSUIElement: false, Tags: ["one", "two"] };
  assert.deepEqual(plist.parse(plist.build(info)), info);
  assert.equal(typeof archive.create, "function");
  assert.equal(typeof archive.extract, "function");
});
