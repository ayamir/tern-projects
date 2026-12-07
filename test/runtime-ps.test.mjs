import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ps = fileURLToPath(new URL("../bin/runtime-tools/ps", import.meta.url));
const run = (...args) => spawnSync(ps, args, { encoding: "utf8" });

test("runtime ps answers -p/-o queries in either order without the setuid /bin/ps", {
  skip: process.platform !== "darwin",
}, async t => {
  // A detached child leads its own process group, so pgid differs from ppid.
  const child = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  await once(child, "spawn");
  const { pid } = child;
  for (const args of [["-o", "pgid=", "-p", `${pid}`], ["-p", `${pid}`, "-o", "pgid="], [`-p${pid}`, "-opgid="]]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `${pid}`, args.join(" "));
  }
  const columns = run("-p", `${pid}`, "-o", "ppid=,pgid=,uid=");
  assert.equal(columns.status, 0, columns.stderr);
  assert.deepEqual(columns.stdout.trim().split(/\s+/), [`${process.pid}`, `${pid}`, `${process.getuid()}`]);
  const repeated = run("-o", "pid=", "-o", "comm=", "-p", `${process.pid},${pid}`);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(repeated.stdout.trim().split("\n").map(line => line.trim().split(/\s+/)[0]), [`${process.pid}`, `${pid}`]);
  assert.match(repeated.stdout, /\bsleep\n?$/);

  const header = run("-p", `${pid}`, "-o", "pid,state,command");
  assert.equal(header.status, 0, header.stderr);
  const [names, row] = header.stdout.trimEnd().split("\n");
  assert.deepEqual(names.trim().split(/\s+/), ["PID", "STAT", "COMMAND"]);
  assert.match(row, new RegExp(`^\\s*${pid} [A-Z] /bin/sleep 30$`));
  assert.match(run("-p", `${pid}`, "-o", "pid=Child,lstart=").stdout, /^Child\s/);
  assert.match(run("-p", `${pid}`, "-o", "lstart=").stdout.trim(), /^\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4}$/);

  for (const args of [["-axo", "pid=,ppid=,pgid=,args="], ["-ax", "-o", "pid=,ppid=,pgid=,args="]]) {
    const listing = run(...args);
    assert.equal(listing.status, 0, listing.stderr);
    assert.match(listing.stdout, new RegExp(`^${pid} ${process.pid} ${pid} /bin/sleep 30$`, "m"), args.join(" "));
  }
});

test("runtime ps exits 1 for a process that does not exist", { skip: process.platform !== "darwin" }, () => {
  const missing = run("-o", "pgid=", "-p", "2147483646");
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.equal(missing.stderr, "");
});
