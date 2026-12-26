import { join } from "node:path";
import { now, writeJson } from "../../core/lib.ts";
import type { RuntimeRecord } from "../../core/types.ts";

export const runtimeFile = (location: string): string => join(location, "runtime.json");

export function writeState(location: string, state: RuntimeRecord): void {
  writeJson(runtimeFile(location), { ...state, pid: process.pid, at: now() }, true);
}
