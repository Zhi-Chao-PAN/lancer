import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPrivateRuntimePath, publicSourceBytes } from "./public-source-policy.mjs";

const manifests = new Map([
  ["PUBLIC-SOURCE-MANIFEST.json", "lancer"],
  ["SOURCE-MANIFEST.json", "lancer-light-ui"],
]);
const digest = /^[a-f0-9]{64}$/i;

// Only fixed diagnostics and a one-based manifest index are safe to print.
// OS errors, parser messages and candidate paths can all contain private data.
class SourceError extends Error {
  constructor(code, message, entry) {
    super(message);
    this.code = code;
    this.entry = entry;
  }
}

function safePath(file) {
  return (
    typeof file === "string" &&
    Buffer.byteLength(file) <= 4096 &&
    !/[\\:\x00-\x1f]/.test(file) &&
    file.split("/").every((part) => part && !/[. ]$/.test(part)) &&
    !isPrivateRuntimePath(file)
  );
}

function indexManifest(data) {
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
  } catch {
    throw new SourceError("MANIFEST", "Invalid source manifest JSON.");
  }
  if (!Array.isArray(manifest?.files) || !manifest.files.length)
    throw new SourceError("MANIFEST", "Expected a non-empty manifest file list.");

  const files = new Map();
  const directories = new Set();
  for (const [index, entry] of manifest.files.entries()) {
    const number = index + 1;
    const file = entry?.path;
    if (!safePath(file))
      throw new SourceError("PATH", "Manifest contains a private or unsafe file path.", number);
    if (files.has(file) || manifests.has(file))
      throw new SourceError(
        "DUPLICATE",
        "Manifest contains duplicate or reserved entries.",
        number,
      );

    const { bytes, sha256, link } = entry;
    if (link !== undefined) {
      if (
        typeof link !== "string" ||
        !link ||
        sha256 !== undefined ||
        bytes !== undefined ||
        file === ".npmrc"
      )
        throw new SourceError("MANIFEST", "Invalid symbolic link in manifest.", number);
    } else if (
      typeof sha256 !== "string" ||
      !digest.test(sha256) ||
      (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0))
    ) {
      throw new SourceError("MANIFEST", "Invalid file digest or size in manifest.", number);
    }
    files.set(file, { bytes, sha256, link, number });
    for (
      let dir = path.posix.dirname(file);
      dir !== "." && !directories.has(dir);
      dir = path.posix.dirname(dir)
    )
      directories.add(dir);
  }
  return { files, directories };
}

// Walk only declared directories. Never descend through a symlink or inspect the
// contents of an unexpected folder such as a local installation or Git history.
async function checkInventory(source, manifestName, files, directories) {
  let count = 0;
  async function visit(dir) {
    for (const entry of await readdir(path.join(source, dir), { withFileTypes: true })) {
      const file = dir ? `${dir}/${entry.name}` : entry.name;
      if (file === manifestName) continue;
      if (entry.isDirectory() && directories.has(file)) {
        await visit(file);
      } else if (files.has(file)) {
        const { link, number } = files.get(file);
        if (link === undefined ? !entry.isFile() : !entry.isSymbolicLink())
          throw new SourceError("TYPE", "Entry type differs from its manifest.", number);
        count++;
      } else {
        throw new SourceError(
          "EXTRA",
          "Export has unlisted files or directories. Use a fresh export.",
        );
      }
    }
  }
  await visit("");
  if (count !== files.size)
    throw new SourceError("MISSING", "Export is missing listed files. Use a fresh export.");
}

// Resolve against the verified inventory, without following candidate links on
// the host. Both exporters only need links directly to regular source files.
function safeLink(file, link, files, directories) {
  if (link.startsWith("/") || /[\\:\x00-\x1f]/.test(link)) return false;
  const parts = file.split("/").slice(0, -1);
  const components = link.split("/");
  const name = components.pop();
  for (const part of components) {
    if (part === "." || !part) continue;
    if (part === "..") {
      if (!parts.length) return false;
      parts.pop();
    } else {
      parts.push(part);
      if (!directories.has(parts.join("/"))) return false;
    }
  }
  const target = files.get([...parts, name].join("/"));
  return target?.sha256 !== undefined;
}

async function verifyFile(full, file, entry) {
  const { bytes, sha256, number } = entry;
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(full)) {
    hash.update(chunk);
    size += chunk.length;
  }
  const actual = hash.digest("hex");
  if (file === ".npmrc") {
    const allowed = publicSourceBytes(file, Buffer.alloc(0));
    if (actual !== createHash("sha256").update(allowed).digest("hex"))
      throw new SourceError(
        "CONFIG",
        "Export contains private package-manager configuration.",
        number,
      );
  }
  if ((bytes !== undefined && size !== bytes) || actual !== sha256.toLowerCase())
    throw new SourceError(
      "CONTENT",
      "Export content differs from its manifest. Create a fresh export.",
      number,
    );
  return size;
}

export async function verifyPublicSource(directory, pin) {
  if (pin !== undefined && (typeof pin !== "string" || !digest.test(pin)))
    throw new SourceError("USAGE", "Expected a 64-digit hexadecimal manifest SHA-256.");
  const source = await realpath(directory);
  const names = (await readdir(source)).filter((name) => manifests.has(name));
  if (names.length !== 1)
    throw new SourceError("MANIFEST", "Choose a pristine source export with one manifest.");
  const manifestName = names[0];
  const fullManifest = path.join(source, manifestName);
  const stat = await lstat(fullManifest);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
    throw new SourceError("MANIFEST", "Expected a regular manifest file up to 16 MiB.");
  const data = await readFile(fullManifest);
  const manifestSha256 = createHash("sha256").update(data).digest("hex");
  if (pin !== undefined && manifestSha256 !== pin.toLowerCase())
    throw new SourceError("PIN", "Source manifest differs from the trusted SHA-256.");

  const { files, directories } = indexManifest(data);
  await checkInventory(source, manifestName, files, directories);
  let bytes = 0;
  let symlinks = 0;
  for (const [file, entry] of files) {
    const full = path.join(source, file);
    if (entry.link === undefined) {
      bytes += await verifyFile(full, file, entry);
    } else {
      if ((await readlink(full)) !== entry.link || !safeLink(file, entry.link, files, directories))
        throw new SourceError(
          "LINK",
          "Export contains an unsafe or changed symbolic link.",
          entry.number,
        );
      symlinks++;
    }
  }
  return {
    source,
    paths: [...files.keys(), manifestName].sort(),
    report: {
      ok: true,
      package: manifests.get(manifestName),
      files: files.size,
      symlinks,
      bytes,
      manifestSha256,
      pinned: pin !== undefined,
    },
  };
}

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (
      !args[0] ||
      args[0].startsWith("--") ||
      (args.length !== 1 && !(args.length === 3 && args[1] === "--manifest-sha256"))
    )
      throw new SourceError(
        "USAGE",
        "Usage: node scripts/verify-public-source.mjs SOURCE_EXPORT [--manifest-sha256 HEX]",
      );
    const { report } = await verifyPublicSource(args[0], args[2]);
    console.log(JSON.stringify(report));
  } catch (error) {
    const { code, message, entry } =
      error instanceof SourceError
        ? error
        : new SourceError(
            "IO",
            "Could not read the source export. Check the directory and permissions.",
          );
    console.error(JSON.stringify({ ok: false, code, message, entry }));
    process.exitCode = code === "USAGE" ? 2 : 1;
  }
}
