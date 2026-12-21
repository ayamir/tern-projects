import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sha256 } from "../orchestrator/lib.ts";
import { acceptDelivery, beginDelivery, delivery, nextPrompt, queuePrompt, validatePrompt } from "../orchestrator/prompt-queue.ts";

test("delivery keeps an ACP payload while pending and a content fingerprint in its receipt", (context) => {
  const location = mkdtempSync(join(tmpdir(), "tp-prompt-"));
  context.after(() => rmSync(location, { recursive: true, force: true }));
  for (const folder of ["queue", "sent"]) mkdirSync(join(location, folder));
  const prompt = [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }];
  const key = "picture";
  queuePrompt(location, "", key, { prompt });
  const pending = nextPrompt(location)!;
  assert.deepEqual(pending.prompt, prompt);
  assert.equal(beginDelivery(location, pending.file), true);
  acceptDelivery(location, pending.file);
  const receipt = delivery(location, key)!;
  assert.equal(receipt.state, "accepted");
  assert.equal(receipt.prompt, undefined);
  queuePrompt(location, "", key, { prompt });
  assert.deepEqual(delivery(location, key), receipt);
  assert.equal(nextPrompt(location), undefined);
  assert.throws(() => queuePrompt(location, "", key, { prompt: [{ ...prompt[0], data: "bmV3" }] }), /different content/);

  queuePrompt(location, " old text ", "old");
  assert.equal(delivery(location, "old", "old text")!.fingerprint, sha256("old text"));
});

test("attachment sizing accepts 20 MiB of binary data and retains text and NUL checks", () => {
  const text = "x".repeat(128 * 1024);
  assert.doesNotThrow(() => validatePrompt(text));
  assert.throws(() => validatePrompt(text + "x"), /128 KiB/);
  assert.throws(() => validatePrompt("\0"), /nonempty text/);
  assert.throws(() => validatePrompt("", [{ type: "text", text: " " }]), /nonempty/);
  const data = Buffer.alloc(20 * 1024 * 1024).toString("base64");
  const image = { type: "image", mimeType: "image/png", data };
  assert.doesNotThrow(() => validatePrompt("", [image]));
  assert.throws(() => validatePrompt("", [image, image]), /28 MiB/);
  assert.throws(() => validatePrompt("", [{ ...image, data: "" }]), /valid ACP content/);
  assert.throws(() => validatePrompt("", [{ ...image, data: "AA==" }, { type: "text", text: "a\0b" }]), /cannot contain NUL/);
});
