// Stands in for bin/acp-agent.mjs (TP_RUNNER) where a test sets launch states by hand: it holds the
// launch's agent lock and writes its start marker like the runner, then exits on shutdown.json,
// except while a `stuck` file is in the launch directory. It also exits once the directory is gone.
// Like the runner, it reports an open (idle) session before its start marker, so runs.ready() returns.
import { closeSync, existsSync, openSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readJson, writeJson } from "../../orchestrator/lib.mjs";
import { withLifecycleLock } from "../../orchestrator/lifecycle-lock.mjs";

const location = dirname(process.argv[2]);
await withLifecycleLock({ root: location }, async () => {
  if (!existsSync(join(location, "runtime.json"))) writeJson(join(location, "runtime.json"), { state: "idle", session: `stand-in-${process.pid}` });
  const marker = openSync(join(location, "started"), "wx", 0o600);
  try { writeSync(marker, String(process.pid)); } finally { closeSync(marker); }
  while (existsSync(location) && (!existsSync(join(location, "shutdown.json")) || existsSync(join(location, "stuck")))) await sleep(20);
  if (existsSync(location)) writeJson(join(location, "runtime.json"), { ...readJson(join(location, "runtime.json"), {}), state: "exited", ended: true });
}, ".agent.lock", { wait: 2000 });
