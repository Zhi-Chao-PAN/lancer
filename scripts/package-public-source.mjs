import { createWriteStream } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { create } from "tar";
import { verifyPublicSource } from "./verify-public-source.mjs";

export async function packagePublicSource(directory, destination) {
  const { source, paths, report } = await verifyPublicSource(directory);
  // Canonicalize the parent too: macOS /var and /private/var can name the same folder.
  const archive = path.join(
    await realpath(path.dirname(path.resolve(destination))),
    path.basename(destination),
  );
  if (archive === source || archive.startsWith(`${source}${path.sep}`))
    throw new Error("Write the archive outside the source export.");
  // Do not serialize the maintainer's account, file times, device IDs or inode data.
  // PAX stays enabled so long source paths remain intact; portable removes its host metadata.
  await pipeline(
    create(
      {
        cwd: source,
        prefix: report.package,
        gzip: true,
        portable: true,
        noMtime: true,
        noDirRecurse: true,
        follow: false,
        strict: true,
      },
      paths,
    ),
    createWriteStream(archive, { flags: "wx", mode: 0o600 }),
  );
  return {
    archive: path.basename(archive),
    files: report.files,
    manifestSha256: report.manifestSha256,
    metadata: "anonymous",
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4)
    throw new Error(
      "Usage: node scripts/package-public-source.mjs SOURCE_EXPORT NEW_ARCHIVE.tar.gz",
    );
  console.log(JSON.stringify(await packagePublicSource(process.argv[2], process.argv[3]), null, 2));
}
