import assert from "node:assert/strict";
import { test } from "node:test";
import * as inbox from "../orchestrator/inbox.ts";
import { Project } from "../orchestrator/project.ts";
import { fixture } from "./fixtures/runs.ts";

test("archivePassive moves silent and seen passive inbox items to done while keeping actionable nudges", (context) => {
  const run = fixture(context), slug = "inbox-lifecycle";
  run.tp(["new", slug]);
  const project = Project.open(run.root, slug);

  const silentId = inbox.write(project, "thread-state", "t-0001", "resolved", "manual resolve", "", "resolved:t-0001", { silent: true });
  const passiveUnseen = inbox.write(project, "pr", "t-0002", "PR review activity", "new review comment", "", "own:1");
  const passiveSeen = inbox.write(project, "pr", "t-0003", "PR merged", "merged", "", "own:2");
  const actionable = inbox.write(project, "thread-completion", "t-0004", "completed", "done", "", "completed:abc");
  inbox.markSeen(project, [passiveSeen, actionable]);

  assert.equal(inbox.archivePassive(project), 2);
  const remaining = inbox.unhandled(project).map(({ id }) => id);
  assert.ok(!remaining.includes(silentId), "silent items archive immediately");
  assert.ok(!remaining.includes(passiveSeen), "seen passive items archive automatically");
  assert.ok(remaining.includes(passiveUnseen), "unseen passive items stay readable until seen");
  assert.ok(remaining.includes(actionable), "actionable items stay until explicitly handled");

  // Resolving/clearing a specific subject archives its unseen passive items too, without touching actionable items.
  const actionableForT2 = inbox.write(project, "cleanup", "t-0002", "resource blocked", "busy", "", "cleanup:busy");
  assert.equal(inbox.archivePassive(project, "t-0002"), 1);
  const afterSubject = inbox.unhandled(project).map(({ id }) => id);
  assert.ok(!afterSubject.includes(passiveUnseen));
  assert.ok(afterSubject.includes(actionableForT2));
  assert.ok(afterSubject.includes(actionable));
});
