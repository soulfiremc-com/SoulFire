// Bun types `resolves` and `rejects` matchers as synchronous, but they return promises that the
// tests must await.
// oxlint-disable typescript/await-thenable, typescript/no-confusing-void-expression -- See above.
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import * as tar from "tar";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { extractTarGz, extractZip } from "../src/archive.js";

let workspace: string;
let output: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(os.tmpdir(), "soulfire-archive-"));
  output = path.join(workspace, "output");
  await mkdir(output);
});

afterEach(async () => {
  await rm(workspace, { force: true, recursive: true });
});

async function createTarGz(cwd: string, entries: string[], preservePaths = false): Promise<string> {
  const file = path.join(workspace, "archive.tar.gz");
  await tar.c({ cwd, file, gzip: true, preservePaths }, entries);
  return file;
}

async function writeZip(zip: AdmZip): Promise<string> {
  const file = path.join(workspace, "archive.zip");
  await writeFile(file, zip.toBuffer());
  return file;
}

describe("extractTarGz", () => {
  it.skipIf(process.platform === "win32")(
    "restores files, modes, long paths, and links",
    async () => {
      const source = path.join(workspace, "source");
      const longDirectory = path.join(source, "jre", "a".repeat(60), "b".repeat(60));
      await mkdir(path.join(source, "jre", "bin"), { recursive: true });
      await mkdir(path.join(source, "jre", "Contents", "MacOS"), { recursive: true });
      await mkdir(longDirectory, { recursive: true });
      await writeFile(path.join(source, "jre", "bin", "java"), "#!/bin/sh\n", { mode: 0o755 });
      await writeFile(path.join(longDirectory, "deep.txt"), "deep");
      await writeFile(path.join(source, "jre", "modules"), Buffer.alloc(300_000, 7));
      await link(path.join(source, "jre", "modules"), path.join(source, "jre", "modules-link"));
      await symlink("../../bin/java", path.join(source, "jre", "Contents", "MacOS", "java"));

      await extractTarGz(await createTarGz(source, ["jre"]), output);

      const java = path.join(output, "jre", "bin", "java");
      await expect(readFile(java, "utf8")).resolves.toBe("#!/bin/sh\n");
      const { mode } = await stat(java);
      expect(mode & 0o111).not.toBe(0);
      await expect(
        readFile(path.join(output, "jre", "a".repeat(60), "b".repeat(60), "deep.txt"), "utf8"),
      ).resolves.toBe("deep");
      await expect(readFile(path.join(output, "jre", "modules-link"))).resolves.toStrictEqual(
        Buffer.alloc(300_000, 7),
      );
      const macLink = path.join(output, "jre", "Contents", "MacOS", "java");
      await expect(readlink(macLink)).resolves.toBe("../../bin/java");
      await expect(readFile(macLink, "utf8")).resolves.toBe("#!/bin/sh\n");
    },
  );

  it("rejects entries outside the destination", async () => {
    const source = path.join(workspace, "source", "nested");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(workspace, "source", "evil.txt"), "evil");

    const archive = await createTarGz(source, ["../evil.txt"], true);

    await expect(extractTarGz(archive, output)).rejects.toThrow("escapes the extraction directory");
  });

  it.skipIf(process.platform === "win32")(
    "rejects symbolic links that point outside the destination",
    async () => {
      const source = path.join(workspace, "source");
      await mkdir(source);
      await symlink("../../outside", path.join(source, "escape"));

      const archive = await createTarGz(source, ["escape"]);

      await expect(extractTarGz(archive, output)).rejects.toThrow(
        "escapes the extraction directory",
      );
    },
  );

  it("rejects a truncated archive", async () => {
    const source = path.join(workspace, "source");
    await mkdir(source);
    await writeFile(path.join(source, "file.bin"), Buffer.alloc(4096, 1));
    const archive = await createTarGz(source, ["file.bin"]);
    const truncated = path.join(workspace, "truncated.tar.gz");
    const { gunzipSync, gzipSync } = await import("node:zlib");
    await writeFile(truncated, gzipSync(gunzipSync(await readFile(archive)).subarray(0, 2048)));

    await expect(extractTarGz(truncated, output)).rejects.toThrow("ended unexpectedly");
  });
});

describe("extractZip", () => {
  it("restores stored and deflated files in nested directories", async () => {
    const zip = new AdmZip();
    zip.addFile("jre/", Buffer.alloc(0));
    zip.addFile("jre/bin/java.exe", Buffer.from("binary"));
    zip.addFile("jre/lib/modules", Buffer.alloc(300_000, 3));
    // Already compressed data is often stored without compression.
    zip.addFile("jre/lib/stored.bin", Buffer.from("stored"));
    const stored = zip.getEntry("jre/lib/stored.bin");
    if (stored !== null) {
      stored.header.method = 0;
    }

    await extractZip(await writeZip(zip), output);

    await expect(readFile(path.join(output, "jre", "bin", "java.exe"), "utf8")).resolves.toBe(
      "binary",
    );
    await expect(readFile(path.join(output, "jre", "lib", "modules"))).resolves.toStrictEqual(
      Buffer.alloc(300_000, 3),
    );
    await expect(readFile(path.join(output, "jre", "lib", "stored.bin"), "utf8")).resolves.toBe(
      "stored",
    );
  });

  it("rejects entries outside the destination", async () => {
    const zip = new AdmZip();
    zip.addFile("xx/evil.txt", Buffer.from("evil"));
    // adm-zip normalizes "../" when adding, so write the name into the bytes.
    const archive = Buffer.from(
      zip.toBuffer().toString("latin1").replaceAll("xx/evil.txt", "../evil.txt"),
      "latin1",
    );
    const file = path.join(workspace, "archive.zip");
    await writeFile(file, archive);

    await expect(extractZip(file, output)).rejects.toThrow("escapes the extraction directory");
  });

  it("rejects entries whose content fails verification", async () => {
    const zip = new AdmZip();
    zip.addFile("data.txt", Buffer.from("original"));
    const stored = zip.getEntry("data.txt");
    if (stored !== null) {
      stored.header.method = 0;
    }
    const archive = Buffer.from(
      zip.toBuffer().toString("latin1").replace("original", "tampered"),
      "latin1",
    );
    const file = path.join(workspace, "archive.zip");
    await writeFile(file, archive);

    await expect(extractZip(file, output)).rejects.toThrow("failed verification");
  });
});
