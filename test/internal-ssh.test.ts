// The internal-server SSH helper named in a Worker's TP_SSH_CONFIG. A Worker started before the
// TypeScript migration keeps its config, which names bin/ssh-tools/connect.mjs, across an upgrade.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { REPO } from "../orchestrator/lib.ts";

test("a Worker SSH config written before the TypeScript migration still selects its ControlPath", { skip: !existsSync("/usr/bin/ssh") && "/usr/bin/ssh is unavailable" }, async (context) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-ssh-")));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = "service-token";
  const requests: unknown[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const authorized = request.headers.authorization === `Bearer ${token}`;
      if (authorized) requests.push(JSON.parse(body));
      response.writeHead(authorized ? 200 : 403).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const env = { ...process.env, TP_SERVICE_PORT: String((server.address() as AddressInfo).port), TP_SERVICE_TOKEN: token };

  // The shape internal-ssh wrote before the migration, minus the Includes of the user's own config.
  const expand = async (helper: string) => {
    const socket = join(dir, "ctl");
    const config = join(dir, "config");
    const quoted = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    writeFileSync(config, [
      `Match originalhost internal-server exec "${quoted(process.execPath)} ${quoted(helper)}"`,
      `  ControlPath "${socket}"`,
      "Host internal-server", "  ProxyCommand /usr/bin/false", "  BatchMode yes", "",
    ].join("\n"), { mode: 0o600 });
    // ssh -G exits 0 whether or not the helper ran: only the expanded configuration tells.
    // Asynchronous, so the stub service in this process can answer the helper.
    const result = await promisify(execFile)("/usr/bin/ssh", ["-G", "-F", config, "internal-server"], { env, timeout: 20_000 });
    return { lines: result.stdout.split("\n"), socket, stderr: result.stderr };
  };

  for (const helper of ["connect.mjs", "connect.ts"]) {
    const { lines, socket, stderr } = await expand(join(REPO, "bin", "ssh-tools", helper));
    assert.ok(lines.includes(`controlpath ${socket}`), `${helper}: ${stderr}`);
    assert.ok(lines.includes("proxycommand /usr/bin/false"));
  }
  assert.deepEqual(requests, [{ action: "ssh-connect" }, { action: "ssh-connect" }]);

  // A helper that no longer exists leaves only the disabled ProxyCommand, as the upgrade did.
  const missing = await expand(join(REPO, "bin", "ssh-tools", "missing.mjs"));
  assert.equal(missing.lines.some((line) => line.startsWith("controlpath ")), false);
  assert.equal(requests.length, 2);
});
