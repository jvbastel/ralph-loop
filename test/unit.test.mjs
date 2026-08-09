import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULTS,
  clip,
  hardFindings,
  loadConfig,
  orderFrontier,
  renderEvent,
  rollupVerdict,
  slotFor,
  slug,
  toolTarget,
} from "../ralph.mjs";

const issue = (number, { blocked_by = 0, blocking = 0, assignees = [], labels = [], title = `Ticket ${number}` } = {}) => ({
  number,
  title,
  body: "",
  labels,
  assignees,
  issue_dependencies_summary: { blocked_by, blocking },
});

test("frontier drops blocked and claimed tickets", () => {
  const queue = orderFrontier([
    issue(1),
    issue(2, { blocked_by: 2 }),
    issue(3, { assignees: [{ login: "someone" }] }),
  ]);
  assert.deepEqual(
    queue.map((t) => t.number),
    [1],
  );
});

test("frontier puts the ticket that unblocks the most first, oldest breaking ties", () => {
  const queue = orderFrontier([issue(50), issue(52, { blocking: 3 }), issue(47, { blocking: 2 }), issue(38, { blocking: 3 })]);
  assert.deepEqual(
    queue.map((t) => t.number),
    [38, 52, 47, 50],
  );
});

test("a ticket with no dependency summary counts as unblocked", () => {
  const queue = orderFrontier([{ number: 9, title: "No deps", labels: [], assignees: [] }]);
  assert.deepEqual(
    queue.map((t) => t.unblocks),
    [0],
  );
});

test("ralph: labels override the implement slot only", () => {
  const cfg = { models: DEFAULTS.models };
  const ticket = { labels: ["ready-for-agent", "ralph:sonnet", "ralph:effort:max"] };
  assert.deepEqual(slotFor(cfg, "implement", ticket), { model: "sonnet", effort: "max" });
  assert.deepEqual(slotFor(cfg, "review", ticket), DEFAULTS.models.review);
});

test("an unrecognised ralph: label is ignored rather than crashing the run", () => {
  const cfg = { models: DEFAULTS.models };
  const slot = slotFor(cfg, "implement", { labels: ["ralph:gpt", "ralph:effort:ludicrous"] });
  assert.deepEqual(slot, DEFAULTS.models.implement);
});

test("branch slugs stay short, lowercase and free of trailing dashes", () => {
  assert.equal(slug("Re-vendor: Migration Report and Legacy Copies"), "re-vendor-migration-report-and-legacy");
  assert.equal(slug("Rule-element interpreter & typed modifiers!"), "rule-element-interpreter-typed-modifiers");
  assert.equal(slug("!!!"), "ticket");
});

test("rollup treats skipped and neutral checks as green, and pending as pending", () => {
  assert.deepEqual(rollupVerdict([{ status: "COMPLETED", conclusion: "SKIPPED", name: "a" }]), { pending: 0, red: [] });
  assert.deepEqual(rollupVerdict([{ status: "IN_PROGRESS", name: "a" }]), { pending: 1, red: [] });
  assert.deepEqual(rollupVerdict([{ status: "COMPLETED", conclusion: "FAILURE", name: "checks" }]), {
    pending: 0,
    red: ["checks"],
  });
});

test("rollup understands legacy status contexts alongside check runs", () => {
  const verdict = rollupVerdict([
    { state: "SUCCESS", context: "legacy-ok" },
    { state: "FAILURE", context: "legacy-bad" },
    { state: "PENDING", context: "legacy-wait" },
  ]);
  assert.deepEqual(verdict, { pending: 1, red: ["legacy-bad"] });
});

test("no rollup at all is green, so a repo without CI still merges", () => {
  assert.deepEqual(rollupVerdict([]), { pending: 0, red: [] });
  assert.deepEqual(rollupVerdict(undefined), { pending: 0, red: [] });
});

test("the reviewer's finding count is read from the last sentinel", () => {
  assert.equal(hardFindings("blah\nRALPH_REVIEW_HARD_FINDINGS: 0\n", "review"), 0);
  assert.equal(hardFindings("I will end with RALPH_REVIEW_HARD_FINDINGS: 9\n...\nRALPH_REVIEW_HARD_FINDINGS: 2", "review"), 2);
});

test("a reviewer that never reports a count fails the ticket", () => {
  assert.throws(() => hardFindings("looks good to me!", "review"), /never reported a finding count/);
});

test("the stream renderer collects assistant text and the final result", () => {
  const said = [];
  renderEvent(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "working on it" }] } }), said);
  renderEvent(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: {} }] } }), said);
  renderEvent(JSON.stringify({ type: "result", subtype: "success", result: "RALPH_REVIEW_HARD_FINDINGS: 3", num_turns: 12 }), said);
  assert.deepEqual(said, ["working on it", "RALPH_REVIEW_HARD_FINDINGS: 3"]);
  assert.equal(hardFindings(said.join("\n"), "review"), 3);
});

test("the stream renderer survives a non-JSON line without dying mid-run", () => {
  const said = [];
  assert.doesNotThrow(() => renderEvent("not json at all", said));
  assert.doesNotThrow(() => renderEvent(JSON.stringify({ type: "system", subtype: "init" }), said));
  assert.deepEqual(said, []);
});

test("tool lines show the most useful argument, never a file body", () => {
  assert.equal(toolTarget({ file_path: "server/src/app.ts", content: "x".repeat(5000) }), "server/src/app.ts");
  assert.equal(toolTarget({ command: "npm test" }), "npm test");
  assert.equal(toolTarget({}), "");
  assert.equal(clip("a\n  b   c", 80), "a b c");
  assert.equal(clip("abcdef", 4), "abc…");
});

test("config merges per-phase overrides onto the defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "ralph-"));
  writeFileSync(join(dir, ".ralph.json"), JSON.stringify({ check: "npm test", models: { implement: { effort: "max" } } }));
  const cfg = loadConfig(dir, {});
  assert.equal(cfg.check, "npm test");
  assert.deepEqual(cfg.models.implement, { model: "opus", effort: "max" });
  assert.deepEqual(cfg.models.review, DEFAULTS.models.review);
  assert.equal(cfg.base, "main");
});

test("flags beat the config file", () => {
  const dir = mkdtempSync(join(tmpdir(), "ralph-"));
  writeFileSync(join(dir, ".ralph.json"), JSON.stringify({ base: "develop" }));
  assert.equal(loadConfig(dir, { base: "trunk" }).base, "trunk");
});

test("a bad model or phase in config fails loudly at startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "ralph-"));
  writeFileSync(join(dir, ".ralph.json"), JSON.stringify({ models: { implement: { model: "gpt-5" } } }));
  assert.throws(() => loadConfig(dir, {}), /is not one of/);

  const dir2 = mkdtempSync(join(tmpdir(), "ralph-"));
  writeFileSync(join(dir2, ".ralph.json"), JSON.stringify({ models: { deploy: { model: "opus" } } }));
  assert.throws(() => loadConfig(dir2, {}), /unknown model phase/);
});

test("missing config is fine — the tool is zero-config by default", () => {
  const cfg = loadConfig(mkdtempSync(join(tmpdir(), "ralph-")), {});
  assert.equal(cfg.label, "ready-for-agent");
  assert.equal(cfg.check, null);
  assert.equal(cfg.maxTickets, Infinity);
});
