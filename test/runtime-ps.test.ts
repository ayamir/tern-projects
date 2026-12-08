import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ps = fileURLToPath(new URL("../bin/runtime-tools/ps", import.meta.url));
const run = (...args: string[]) => spawnSync(ps, args, { encoding: "utf8" });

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
  assert.deepEqual(columns.stdout.trim().split(/\s+/), [`${process.pid}`, `${pid}`, `${process.getuid!()}`]);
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

test("runtime ps exits 1 for a process that does not exist or an ID outside pid_t", { skip: process.platform !== "darwin" }, () => {
  // 4294967297, 2**32 + this PID and 2147483648 would wrap to PID 1, this process and a negative pid_t in a C int.
  for (const pid of ["2147483646", "2147483648", "4294967297", `${2 ** 32 + process.pid}`, "0", "abc"]) {
    const missing = run("-o", "pid=,comm=", "-p", pid);
    assert.equal(missing.status, 1, pid);
    assert.equal(missing.stdout, "", pid);
    assert.equal(missing.stderr, "", pid);
  }
  // With column headers, a query that matches nothing prints no header either.
  for (const args of [["-p", "2147483648", "-o", "pid"], ["-p", "2147483646", "-o", "pid,command"]]) {
    const missing = run(...args);
    assert.equal(missing.status, 1, args.join(" "));
    assert.equal(missing.stdout, "", args.join(" "));
    assert.equal(missing.stderr, "", args.join(" "));
  }
  const mixed = run("-o", "pid=", "-p", `4294967297,${process.pid}`);
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.equal(mixed.stdout.trim(), `${process.pid}`);
});

test("runtime ps keeps listing when one process's arguments cannot be read", { skip: process.platform !== "darwin" }, async t => {
  const children = ["31", "32"].map(seconds => spawn("/bin/sleep", [seconds], { stdio: "ignore" }));
  t.after(() => children.forEach(child => child.kill("SIGKILL")));
  await Promise.all(children.map(child => once(child, "spawn")));
  const [failing, readable] = children.map(child => child.pid);
  // Make KERN_PROCARGS2 fail with EIO for one process, as some host processes do.
  const harness = `
import ctypes, errno, runpy, sys
real = ctypes.CDLL
class Lib:
    def __init__(self, *args, **kwargs): self.lib = real(*args, **kwargs)
    def __getattr__(self, name): return getattr(self.lib, name)
    def sysctl(self, mib, *rest):
        if mib[2] == ${failing}:
            ctypes.set_errno(errno.EIO)
            return -1
        return self.lib.sysctl(mib, *rest)
ctypes.CDLL = Lib
sys.argv = [sys.argv[1], *sys.argv[2:]]
runpy.run_path(sys.argv[0], run_name="__main__")
`;
  const inject = (...args: string[]) => spawnSync("/usr/bin/python3", ["-I", "-c", harness, ps, ...args], { encoding: "utf8" });
  for (const args of [["-axo", "pid=,args="], ["-ax", "-o", "pid=,ppid=,command="]]) {
    const listing = inject(...args);
    assert.equal(listing.status, 0, listing.stderr);
    assert.match(listing.stdout, new RegExp(`^${readable} .*sleep 32$`, "m"));
    assert.doesNotMatch(listing.stdout, new RegExp(`^${failing} `, "m"));
  }
  const single = inject("-p", `${failing}`, "-o", "pid=,args=");
  assert.equal(single.status, 0, single.stderr);
  assert.equal(single.stdout, `${failing} (sleep)\n`);
});
