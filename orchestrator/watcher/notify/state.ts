import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256, validateSlug, writeAtomic } from "../../lib.ts";
import { withLifecycleLock } from "../../lifecycle-lock.ts";
import { Project, rootOf } from "../../project.ts";
import { identity, privateDirectory, readRegular, regular } from "../../telemetry/segments.ts";
import { checkStateBudget } from "../../telemetry/store.ts";
import { assertDirectory, pathExists } from "../../thread-records.ts";
import { empty, type Queue } from "./queue.ts";

const limit = 32 * 1024 * 1024;
const lock = "notify.lock";

// E06 owns alerts.json. A damaged delivery checkpoint must never look like a new queue.
function checkpoint<T>(dir: string, name: string, initial: T, project?: Project) {
  const path = join(dir, name + ".json"), directory = privateDirectory(dir);
  let previous: string | undefined;
  const value = readRegular(path, (fd, st) => {
    if (st.size > limit) throw new Error("通知记录过大");
    previous = identity(st);
    const record = JSON.parse(readFileSync(fd, "utf8"));
    if (record?.version !== 1 || !record.data || record.digest !== sha256(JSON.stringify([dir, name, record.data]))) {
      throw new Error("无法核对通知记录");
    }
    return record.data as T;
  }, true) ?? initial;

  function save() {
    const digest = sha256(JSON.stringify([dir, name, value]));
    const text = JSON.stringify({ version: 1, digest, data: value }) + "\n";
    if (Buffer.byteLength(text) > limit || privateDirectory(dir) !== directory) throw new Error("无法保存通知记录");
    const existing = pathExists(path);
    if ((existing && regular(existing)) !== previous) throw new Error("通知记录已变更");
    if (project) checkStateBudget(project.root, project.slug, Buffer.byteLength(text));
    writeAtomic(path, text, true);
    if (privateDirectory(dir) !== directory) throw new Error("通知目录已变更");
    previous = regular(lstatSync(path));
  }
  return { value, save };
}

export function registered({ root, slug }: Project) {
  validateSlug(slug);
  root = rootOf(root);
  const dir = join(root, slug);
  assertDirectory(dir);
  assertDirectory(join(dir, ".state"));
  regular(lstatSync(join(dir, ".state", "project.json")), false);
  return Project.open(root, slug);
}

export function readQueue(project: Project) {
  const base = join(project.root, ".watcher"), dir = join(base, project.slug);
  if (!pathExists(base)) return empty();
  privateDirectory(base);
  if (!pathExists(dir)) return empty();
  return checkpoint(dir, "notifications", empty()).value;
}

// The lock covers only local state changes. Never hold it across a network wait.
export function transaction<T>(project: Project, update: (queue: Queue, save: () => void) => T) {
  const base = join(project.root, ".watcher"), dir = join(base, project.slug);
  const rootId = privateDirectory(base, true);
  return withLifecycleLock({ root: base }, () => {
    const lockId = regular(lstatSync(join(base, lock)));
    const check = () => {
      if (rootId !== privateDirectory(base) || lockId !== regular(lstatSync(join(base, lock)))) {
        throw new Error("通知目录或锁已变更");
      }
    };
    check();
    privateDirectory(dir, true);
    const file = checkpoint(dir, "notifications", empty(), project);
    return update(file.value, () => { check(); file.save(); check(); });
  }, lock);
}

// A single rolling window covers all projects, including ones no longer being scanned.
export function rates(project: Project) {
  return checkpoint<{ id: string; project: string; at: number }[]>(join(project.root, ".watcher"), "notify-rate", []);
}
