// Holds a lock in its own process, as another TP writer would: `project` takes a project's
// ordinary write lock, `root` the data-root lock (an older TP, or an in-flight final cleanup).
// Writes READY once held and READY.released after the lock is closed.
import { writeFileSync } from "node:fs";
import { withLifecycleLock } from "../../orchestrator/lifecycle-lock.mjs";
import { Project } from "../../orchestrator/project.mjs";

const [mode, root, slug, ready, ms] = process.argv.slice(2);
const hold = () => {
  writeFileSync(ready, "held");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms));
};
if (mode === "root") withLifecycleLock({ root }, hold);
else Project.open(root, slug).lock(hold);
writeFileSync(`${ready}.released`, String(Date.now()));
