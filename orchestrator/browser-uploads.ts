import {
  closeSync, constants, createReadStream, createWriteStream, fstatSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, realpathSync, rmSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, sep } from "node:path";
import { pipeline } from "node:stream/promises";

// macOS sys/fcntl.h. O_NOFOLLOW alone only protects the last component.
const noFollowAny = 0x20000000;
type CheckedFile = { path: string; stat: BigIntStats };

// Staged copies of worker files that Ego Lite may read until finish or close.
export interface BrowserUploads {
  stage(files: string[]): Promise<string[]>;
  close(): void;
}

const invalidFile = () => new Error("setFiles requires absolute paths to regular files inside this thread's upload directories");

function checkedFile(input: string, roots: string[]): CheckedFile {
  if (!isAbsolute(input)) throw invalidFile();
  const path = realpathSync(input);
  if (!roots.some(root => path.startsWith(root + sep))) throw invalidFile();
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw invalidFile();
  return { path, stat };
}

async function copyOpenedFile({ path, stat }: CheckedFile, destination: string): Promise<void> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollowAny);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino) throw invalidFile();
    // A null path makes the stream read the descriptor it is given.
    await pipeline(createReadStream(null as unknown as string, { fd, autoClose: false }),
      createWriteStream(destination, { flags: "wx", mode: 0o600 }));
  } finally {
    closeSync(fd);
  }
}

export function browserUploads(roots: string[], parent = homedir()): BrowserUploads {
  let staging: string | undefined;
  return {
    async stage(files) {
      let batch;
      try {
        const checked = files.map(file => checkedFile(file, roots));
        if (process.platform !== "darwin") throw new Error("browser uploads require macOS");
        // Ego Lite may read the files after setFiles returns. Keep copies under
        // the home prefix protected by sandbox/worker.sb until finish or close.
        staging ??= mkdtempSync(join(realpathSync(parent), ".tp-ego-upload-"));
        batch = mkdtempSync(join(staging, "batch-"));
        const paths = [];
        for (const [index, source] of checked.entries()) {
          const directory = join(batch, String(index));
          mkdirSync(directory, { mode: 0o700 });
          const destination = join(directory, basename(source.path));
          await copyOpenedFile(source, destination);
          paths.push(destination);
        }
        return paths;
      } catch {
        if (batch) rmSync(batch, { recursive: true, force: true });
        throw invalidFile();
      }
    },
    close() {
      if (staging) rmSync(staging, { recursive: true, force: true });
      staging = undefined;
    },
  };
}
