import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { extract, list } from "tar";
import { fileURLToPath } from "node:url";
import { writeSourceManifest } from "./public-source-policy.mjs";
import { verifyPublicSource } from "./verify-public-source.mjs";
import { packagePublicSource } from "./package-public-source.mjs";

async function fixture(manifestName = "PUBLIC-SOURCE-MANIFEST.json") {
  const root = await mkdtemp(path.join(tmpdir(), "lancer-private-pack-"));
  const source = path.join(root, "personal-machine-folder");
  await mkdir(source);
  const files = ["README.md", `scripts/${"long-public-name-".repeat(10)}/run.sh`];
  const entries = [];
  for (const file of files) {
    const full = path.join(source, file);
    await mkdir(path.dirname(full), { recursive: true });
    const data = file.endsWith(".sh") ? "#!/bin/sh\nexit 0\n" : "Public source.\n";
    await writeFile(full, data);
    if (file.endsWith(".sh")) await chmod(full, 0o755);
    entries.push({ path: file, sha256: createHash("sha256").update(data).digest("hex") });
  }
  const pin = await writeSourceManifest(path.join(source, manifestName), { files: entries });
  return { root, source, files, manifestName, pin, archive: path.join(root, "source.tar.gz") };
}

test("both source packages round-trip without host identity or file timestamps", async () => {
  for (const [name, prefix] of [
    ["PUBLIC-SOURCE-MANIFEST.json", "lancer"],
    ["SOURCE-MANIFEST.json", "lancer-light-ui"],
  ]) {
    const f = await fixture(name);
    const result = await packagePublicSource(f.source, f.archive);
    assert.equal(result.manifestSha256, f.pin);
    const entries = [];
    await list({
      file: f.archive,
      strict: true,
      onReadEntry: (entry) => {
        entries.push(entry.path);
        assert.equal(entry.uid ?? 0, 0);
        assert.equal(entry.gid ?? 0, 0);
        assert.equal(entry.uname ?? "", "");
        assert.equal(entry.gname ?? "", "");
        assert.equal(entry.mtime?.getTime() ?? 0, 0);
        assert.equal(entry.atime, undefined);
        assert.equal(entry.ctime, undefined);
        assert(!entry.path.includes("personal-machine-folder"));
      },
    });
    assert.deepEqual(entries.sort(), [...f.files, name].map((file) => `${prefix}/${file}`).sort());
    const target = path.join(f.root, "unpacked");
    await mkdir(target);
    await extract({ file: f.archive, cwd: target, strict: true });
    const { report } = await verifyPublicSource(path.join(target, prefix), f.pin);
    assert.equal(report.package, prefix);
    assert.equal(report.pinned, true);
    assert.equal(report.files, f.files.length);
    for (const file of f.files)
      assert.deepEqual(
        await readFile(path.join(target, prefix, file)),
        await readFile(path.join(f.source, file)),
      );
  }
});

test("packaging rejects changed, missing and extra files rather than silently shipping them", async () => {
  const changed = await fixture();
  await writeFile(path.join(changed.source, "README.md"), "Unreviewed content");
  await assert.rejects(
    packagePublicSource(changed.source, changed.archive),
    /differs from its manifest/,
  );
  const extra = await fixture();
  await writeFile(path.join(extra.source, "local-account.json"), "{}");
  await assert.rejects(packagePublicSource(extra.source, extra.archive), /unlisted files/);
  const missing = await fixture();
  const manifest = JSON.parse(
    await readFile(path.join(missing.source, missing.manifestName), "utf8"),
  );
  manifest.files.push({ path: "missing.txt", sha256: "0".repeat(64) });
  await writeFile(path.join(missing.source, missing.manifestName), JSON.stringify(manifest));
  await assert.rejects(packagePublicSource(missing.source, missing.archive), { code: "MISSING" });
});

test("a modified manifest cannot include private state or paths outside the export", async () => {
  for (const unsafe of [
    "../outside.txt",
    "/outside.txt",
    "C:/outside.txt",
    "a\\outside.txt",
    "auth.json",
    "demo/models.json",
    "demo/cookies.txt",
    ".pi/agent/state.json",
  ]) {
    const f = await fixture();
    await writeFile(
      path.join(f.source, f.manifestName),
      JSON.stringify({ files: [{ path: unsafe, sha256: "0".repeat(64) }] }),
    );
    await assert.rejects(packagePublicSource(f.source, f.archive), /private or unsafe/);
  }
});

test("packaging preserves existing archives and refuses output inside the export", async () => {
  const f = await fixture();
  await writeFile(f.archive, "Retained evidence");
  await assert.rejects(packagePublicSource(f.source, f.archive), { code: "EEXIST" });
  assert.equal(await readFile(f.archive, "utf8"), "Retained evidence");
  await assert.rejects(packagePublicSource(f.source, path.join(f.source, "new.tar.gz")), /outside/);
});

test("a matching manifest hash cannot authorize private package-manager credentials", async () => {
  const f = await fixture();
  const data = "_authToken=PRIVATE_TEST_VALUE\n";
  await writeFile(path.join(f.source, ".npmrc"), data);
  const manifestFile = path.join(f.source, f.manifestName);
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  manifest.files.push({ path: ".npmrc", sha256: createHash("sha256").update(data).digest("hex") });
  await writeFile(manifestFile, JSON.stringify(manifest));
  await assert.rejects(packagePublicSource(f.source, f.archive), /private package-manager/);
});

async function editManifest(f, edit) {
  const file = path.join(f.source, f.manifestName);
  const manifest = JSON.parse(await readFile(file, "utf8"));
  edit(manifest.files);
  await writeFile(file, JSON.stringify(manifest));
}

test("packaging rejects false byte counts and ambiguous file/link declarations before writing", async () => {
  for (const fields of [{ bytes: 0 }, { link: "README.md" }]) {
    const f = await fixture();
    await editManifest(f, (files) => Object.assign(files[0], fields));
    await assert.rejects(packagePublicSource(f.source, f.archive), /manifest/i);
    await assert.rejects(readFile(f.archive), { code: "ENOENT" });
  }
});

test(
  "a symbolic link cannot substitute for the manifest",
  { skip: process.platform === "win32" },
  async () => {
    const f = await fixture();
    const file = path.join(f.source, f.manifestName);
    const outside = path.join(f.root, "external.json");
    await rename(file, outside);
    await symlink(outside, file);
    await assert.rejects(packagePublicSource(f.source, f.archive), /manifest/i);
    await assert.rejects(readFile(f.archive), { code: "ENOENT" });
  },
);

test("package-manager config aliases cannot bypass the public configuration policy", async () => {
  const f = await fixture();
  const data = "private-test-data";
  await writeFile(path.join(f.source, ".NPMRC"), data);
  await editManifest(f, (files) =>
    files.push({ path: ".NPMRC", sha256: createHash("sha256").update(data).digest("hex") }),
  );
  await assert.rejects(packagePublicSource(f.source, f.archive), /private/i);
});

function verifyCli(...args) {
  const script = fileURLToPath(new URL("./verify-public-source.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

test("offline verification reports counts and detects a rewritten manifest with a trusted pin", async () => {
  const f = await fixture();
  const original = await readFile(path.join(f.source, f.manifestName));
  const checked = verifyCli(f.source, "--manifest-sha256", f.pin.toUpperCase());
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stderr, "");
  assert.deepEqual(JSON.parse(checked.stdout), {
    ok: true,
    package: "lancer",
    files: 2,
    symlinks: 0,
    bytes: Buffer.byteLength("Public source.\n#!/bin/sh\nexit 0\n"),
    manifestSha256: createHash("sha256").update(original).digest("hex"),
    pinned: true,
  });
  assert.deepEqual(await readFile(path.join(f.source, f.manifestName)), original);
  const replacement = "Replaced file\n";
  await writeFile(path.join(f.source, "README.md"), replacement);
  await editManifest(f, (files) => {
    files[0].sha256 = createHash("sha256").update(replacement).digest("hex");
  });
  const unpinned = verifyCli(f.source);
  assert.equal(unpinned.status, 0);
  assert.equal(JSON.parse(unpinned.stdout).pinned, false);
  const pinned = verifyCli(f.source, "--manifest-sha256", f.pin);
  assert.equal(pinned.status, 1);
  assert.equal(JSON.parse(pinned.stderr).code, "PIN");
});

test("CLI failures identify the issue without disclosing paths, parser input or file data", async () => {
  const f = await fixture();
  const secret = "SYNTHETIC_PRIVATE_VALUE";
  function failure(code, status, ...args) {
    const result = verifyCli(...args);
    assert.equal(result.status, status);
    assert.equal(result.stdout, "");
    assert(!result.stderr.includes(secret));
    assert(!result.stderr.includes("personal-machine-folder"));
    const report = JSON.parse(result.stderr);
    assert.equal(report.ok, false);
    assert.equal(report.code, code);
    return report;
  }
  failure("USAGE", 2, f.source, "--manifest-sha256", secret);
  failure("USAGE", 2, f.source, "--ignore-errors");
  failure("USAGE", 2, "--manifest-sha256");
  failure("IO", 1, path.join(f.source, secret));
  await writeFile(path.join(f.source, "README.md"), secret);
  assert.equal(failure("CONTENT", 1, f.source).entry, 1);
  await mkdir(path.join(f.source, secret));
  failure("EXTRA", 1, f.source);
  await writeFile(path.join(f.source, f.manifestName), `{"key":"${secret}"`);
  failure("MANIFEST", 1, f.source);
});

test("manifest validation fails closed on invalid entries and unsupported paths", async () => {
  const f = await fixture();
  const file = path.join(f.source, f.manifestName);
  const [valid] = JSON.parse(await readFile(file)).files;
  for (const files of [
    [],
    [null],
    [valid, valid],
    [{ ...valid, bytes: -1 }],
    [{ ...valid, bytes: "15" }],
    [{ ...valid, sha256: 123 }],
    [{ ...valid, path: f.manifestName }],
    [{ ...valid, path: "file:stream" }],
    [{ ...valid, path: ".env " }],
    [{ ...valid, path: "scripts/../file" }],
    [{ ...valid, path: "scripts/.NPMRC" }],
    [{ path: ".npmrc", link: "README.md" }],
  ]) {
    await writeFile(file, JSON.stringify({ files }));
    await assert.rejects(verifyPublicSource(f.source), { code: /^(MANIFEST|PATH|DUPLICATE)$/ });
  }
});

test(
  "only unchanged links to listed regular files inside the export are accepted",
  { skip: process.platform === "win32" },
  async () => {
    for (const link of [
      "../README.md",
      "../../outside",
      "../missing",
      "alias",
      "/outside",
      "../scripts/alias/../alias",
    ]) {
      const f = await fixture();
      await symlink(link, path.join(f.source, "scripts/alias"));
      await editManifest(f, (files) => files.push({ path: "scripts/alias", link }));
      if (link === "../README.md") {
        const { report } = await verifyPublicSource(f.source);
        assert.equal(report.symlinks, 1);
        await editManifest(f, (files) => {
          files.at(-1).link = "../other";
        });
      }
      await assert.rejects(verifyPublicSource(f.source), { code: "LINK" });
    }
  },
);

test("ambiguous and oversized manifests are rejected before reading candidate files", async () => {
  const f = await fixture();
  await truncate(path.join(f.source, f.manifestName), 16 * 1024 * 1024 + 1);
  await assert.rejects(verifyPublicSource(f.source), /16 MiB/);
  await writeFile(path.join(f.source, "SOURCE-MANIFEST.json"), "{}");
  await assert.rejects(verifyPublicSource(f.source), /one manifest/);
});

test("a real file cannot substitute for a declared symbolic link", async () => {
  const f = await fixture();
  await editManifest(f, (files) => {
    files[0] = { path: "README.md", link: f.files[1] };
  });
  await assert.rejects(verifyPublicSource(f.source), { code: "TYPE" });
});
