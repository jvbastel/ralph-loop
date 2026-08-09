#!/usr/bin/env node
// ralph-loop — take a ready GitHub issue, implement it, review it, ship it.
//
// The scheduler is GitHub's own dependency graph: every iteration re-asks for
// open, unblocked, unassigned tickets, and because we wait for the merge before
// taking the next one, a ticket's dependents are already unblocked by the time
// the next query runs. No state file, no topological sort.

import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WIN = process.platform === "win32";

const DEFAULTS = {
  label: "ready-for-agent",
  base: "main",
  timeout: 1200, // seconds to wait for CI + merge
  check: null, // shell command run before push; null = CI is the only gate
  prompt: null, // path (in the target repo) to extra instructions for the implementer
  models: {
    implement: { model: "opus", effort: "high" },
    checkfix: { model: "sonnet", effort: "medium" },
    review: { model: "fable", effort: "high" },
    rereview: { model: "sonnet", effort: "medium" },
    cifix: { model: "sonnet", effort: "medium" },
  },
};

const FAIL_LABEL = "needs-human";
const MODEL_ALIASES = ["opus", "sonnet", "haiku", "fable"];
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

// ---------------------------------------------------------------- process I/O

// On Windows `gh` and `claude` are .cmd shims, which Node will not spawn
// without a shell — so there we go through the shell and quote by hand. No
// argument ever carries a newline: long text travels by stdin or --body-file.
function quote(arg) {
  if (!WIN || /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

function capture(cmd, args, opts = {}) {
  const r = spawnSync(cmd, WIN ? args.map(quote) : args, {
    cwd: opts.cwd,
    input: opts.input,
    shell: WIN,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: r.status ?? 1,
    stdout: (r.stdout || "").trim(),
    stderr: (r.stderr || "").trim(),
  };
}

function must(cmd, args, opts = {}) {
  const r = capture(cmd, args, opts);
  if (r.code !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  }
  return r.stdout;
}

// Streams to the terminal live and tees into a log file, returning everything
// it saw so the caller can grep a sentinel or quote a tail on failure.
// `onLine` splits stdout into whole lines and hands them over instead of
// echoing — that's how the NDJSON from `claude --output-format stream-json`
// becomes readable progress. Without it, stdout is echoed as it arrives.
function stream(cmd, args, { cwd, logPath, input, shell, onLine } = {}) {
  const useShell = shell ?? WIN;
  return new Promise((done) => {
    const child = spawn(cmd, useShell && WIN ? args.map(quote) : args, {
      cwd,
      shell: useShell,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const sink = logPath ? createWriteStream(logPath) : null;
    let captured = "";
    let partial = "";
    const tee = (chunk, out) => {
      const text = chunk.toString();
      captured += text;
      sink?.write(text);
      if (!onLine || out !== process.stdout) {
        out.write(text);
        return;
      }
      partial += text;
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) onLine(line);
    };
    child.stdout.on("data", (c) => tee(c, process.stdout));
    child.stderr.on("data", (c) => tee(c, process.stderr));
    child.on("error", (e) => {
      captured += `\n${e.message}`;
      sink?.end();
      done({ code: 1, output: captured });
    });
    child.on("close", (code) => {
      sink?.end();
      done({ code: code ?? 1, output: captured });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// -------------------------------------------------------------------- logging

const C = process.stdout.isTTY
  ? { dim: "\x1b[2m", bold: "\x1b[1m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", off: "\x1b[0m" }
  : { dim: "", bold: "", red: "", green: "", yellow: "", off: "" };

const say = (msg) => console.log(`${C.bold}ralph${C.off} ${msg}`);
const note = (msg) => console.log(`${C.dim}ralph ${msg}${C.off}`);
const warn = (msg) => console.log(`${C.yellow}ralph ${msg}${C.off}`);
const bad = (msg) => console.log(`${C.red}ralph ${msg}${C.off}`);
const good = (msg) => console.log(`${C.green}ralph ${msg}${C.off}`);

class TicketFailure extends Error {
  constructor(phase, detail) {
    super(`${phase}: ${detail}`);
    this.phase = phase;
    this.detail = detail;
  }
}

// --------------------------------------------------------------------- config

function parseArgs(argv) {
  const out = { flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.flags.dryRun = true;
    else if (a === "--help" || a === "-h") out.flags.help = true;
    else if (a === "--version" || a === "-v") out.flags.version = true;
    else if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split("=");
      const value = inline !== undefined ? inline : argv[++i];
      if (value === undefined) throw new Error(`--${k} needs a value`);
      out.flags[k.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    } else throw new Error(`unexpected argument: ${a}`);
  }
  return out;
}

function loadConfig(repoRoot, flags) {
  const path = join(repoRoot, ".ralph.json");
  let file = {};
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      throw new Error(`.ralph.json is not valid JSON: ${e.message}`);
    }
  }
  const cfg = {
    ...DEFAULTS,
    ...file,
    models: { ...DEFAULTS.models },
  };
  for (const [phase, slot] of Object.entries(file.models || {})) {
    if (!DEFAULTS.models[phase]) throw new Error(`.ralph.json: unknown model phase "${phase}"`);
    cfg.models[phase] = { ...DEFAULTS.models[phase], ...slot };
  }
  if (flags.label) cfg.label = flags.label;
  if (flags.base) cfg.base = flags.base;
  if (flags.timeout) cfg.timeout = Number(flags.timeout);
  if (flags.check) cfg.check = flags.check;
  cfg.maxTickets = flags.maxTickets ? Number(flags.maxTickets) : Infinity;
  cfg.dryRun = !!flags.dryRun;

  for (const [phase, slot] of Object.entries(cfg.models)) {
    if (!MODEL_ALIASES.includes(slot.model)) {
      throw new Error(`.ralph.json: ${phase}.model "${slot.model}" is not one of ${MODEL_ALIASES.join(", ")}`);
    }
    if (!EFFORT_LEVELS.includes(slot.effort)) {
      throw new Error(`.ralph.json: ${phase}.effort "${slot.effort}" is not one of ${EFFORT_LEVELS.join(", ")}`);
    }
  }
  if (!Number.isFinite(cfg.timeout) || cfg.timeout <= 0) throw new Error("--timeout must be a positive number of seconds");
  return cfg;
}

// -------------------------------------------------------------------- the map

// One API call carries number, title, body, labels, assignees and — the part
// that makes the scheduler free — issue_dependencies_summary.blocked_by, which
// counts only *open* blockers.
let warnedNoDeps = false;

function frontier(repo, cfg) {
  const raw = must("gh", ["api", `repos/${repo}/issues?state=open&labels=${encodeURIComponent(cfg.label)}&per_page=100`]);
  const issues = JSON.parse(raw).filter((i) => !i.pull_request);

  // Without this field every ticket looks unblocked, which would quietly work
  // dependents before their blockers. Say so rather than shipping in the wrong
  // order.
  if (issues.length && !issues.some((i) => i.issue_dependencies_summary) && !warnedNoDeps) {
    warnedNoDeps = true;
    warn(`${repo} reports no issue dependencies — every ticket will be treated as unblocked`);
  }

  return orderFrontier(issues);
}

// Takeable = unassigned and no open blocker. Ordered so the ticket that frees
// the most work goes first, draining the critical path instead of the leaves.
function orderFrontier(issues) {
  return issues
    .filter((i) => (i.assignees || []).length === 0)
    .filter((i) => (i.issue_dependencies_summary?.blocked_by ?? 0) === 0)
    .map((i) => ({
      number: i.number,
      title: i.title,
      body: i.body || "",
      labels: (i.labels || []).map((l) => (typeof l === "string" ? l : l.name)),
      unblocks: i.issue_dependencies_summary?.blocking ?? 0,
    }))
    .sort((a, b) => b.unblocks - a.unblocks || a.number - b.number);
}

// A gnarly ticket can pay for a better implementer: `ralph:opus`,
// `ralph:effort:max`. Applies to the implement slot only.
function slotFor(cfg, phase, ticket) {
  const slot = { ...cfg.models[phase] };
  if (phase !== "implement" || !ticket) return slot;
  for (const label of ticket.labels) {
    const m = /^ralph:(.+)$/.exec(label);
    if (!m) continue;
    const value = m[1];
    if (MODEL_ALIASES.includes(value)) slot.model = value;
    const e = /^effort:(.+)$/.exec(value);
    if (e && EFFORT_LEVELS.includes(e[1])) slot.effort = e[1];
  }
  return slot;
}

// ------------------------------------------------------------------- prompts

const NO_PLUMBING = `
Ground rules for this run:
- You are on branch \`{branch}\`, cut from \`origin/{base}\`. Stay on it.
- Commit your work to that branch before you finish. Small, honest commit messages.
- Do NOT push, do NOT create or merge a pull request, do NOT touch \`{base}\`, do NOT
  force-push, and do NOT rebase. The harness owns every remote operation.
- Do NOT weaken, skip, or delete tests to make something pass.`;

function implementPrompt(ticket, ctx, extra) {
  return `You are implementing GitHub issue #${ticket.number} in this repository.

# Ticket #${ticket.number}: ${ticket.title}

${ticket.body || "_(no body)_"}

---

Run \`/mattpocock-skills:implement\` for the work described above.

One change to that skill for this run: **skip its code-review step entirely.** A
separate reviewer with fresh context handles review — running it here wastes the
independence that makes it worth anything.
${NO_PLUMBING.replace("{branch}", ctx.branch).replaceAll("{base}", ctx.base)}
${extra ? `\n# Repository-specific instructions\n\n${extra}\n` : ""}`;
}

function checkFixPrompt(ticket, ctx, command, output) {
  return `The repository's check command failed on branch \`${ctx.branch}\`, which holds
the work for issue #${ticket.number} ("${ticket.title}").

Command: \`${command}\`

Output (tail):

\`\`\`
${tail(output, 200)}
\`\`\`

Fix the failure at its cause. Touch nothing unrelated.
${NO_PLUMBING.replace("{branch}", ctx.branch).replaceAll("{base}", ctx.base)}`;
}

function reviewPrompt(ticket, ctx, { fix }) {
  return `Run \`/mattpocock-skills:code-review origin/${ctx.base}\`

The originating spec is GitHub issue #${ticket.number} ("${ticket.title}") in this
repository — fetch it and use its acceptance criteria as the Spec axis.

A finding is **hard** if it is either:
- a violation of a standard this repository actually documents, or
- a Spec-axis finding: a requirement missing or only partly done, a requirement
  implemented wrongly, or behaviour in the diff the ticket never asked for.

Everything else — the Fowler smell baseline, style opinions, "could be nicer" —
is a **judgement call** and is not hard.

${
  fix
    ? `After the review:
1. Fix every hard finding. Commit the fixes.
2. Do not act on judgement calls. Instead write them to \`${ctx.smellsPath}\` as a
   markdown bullet list, one line each. Write that file even if the list is empty.
3. End your final message with exactly this line, giving the number of hard
   findings the review produced:

RALPH_REVIEW_HARD_FINDINGS: <count>
${NO_PLUMBING.replace("{branch}", ctx.branch).replaceAll("{base}", ctx.base)}`
    : `This is a **verification pass**. Change nothing: do not edit files, do not
commit, do not push. Report only.

End your final message with exactly this line, giving the number of hard
findings that remain:

RALPH_REVIEW_HARD_FINDINGS: <count>`
}`;
}

function ciFixPrompt(ticket, ctx, log) {
  return `CI failed on the pull request for issue #${ticket.number} ("${ticket.title}"),
on branch \`${ctx.branch}\`. The work already passed local checks, so this is
likely environment-shaped — a lockfile, a path, a platform assumption.

Failing job log (tail):

\`\`\`
${tail(log, 300)}
\`\`\`

Fix it.
${NO_PLUMBING.replace("{branch}", ctx.branch).replaceAll("{base}", ctx.base)}`;
}

function tail(text, lines) {
  const all = (text || "").split("\n");
  return all.slice(-lines).join("\n");
}

// --------------------------------------------------------------------- phases

async function runAgent(phase, cfg, ticket, ctx, prompt) {
  const slot = slotFor(cfg, phase, ticket);
  say(`#${ticket.number} ${phase} ${C.dim}(${slot.model}, effort ${slot.effort})${C.off}`);

  // `-p` with the default text format prints nothing until the agent is
  // finished, which on a big ticket is twenty silent minutes. NDJSON gives a
  // line per tool call, so the run visibly breathes.
  const said = [];
  const { code } = await stream(
    "claude",
    [
      "-p",
      "--model",
      slot.model,
      "--effort",
      slot.effort,
      "--output-format",
      "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
    ],
    {
      cwd: ctx.repoRoot,
      logPath: join(ctx.logDir, `${phase}.jsonl`),
      input: prompt,
      onLine: (line) => renderEvent(line, said),
    },
  );
  if (code !== 0) throw new TicketFailure(phase, `the agent exited ${code}`);
  sweepUncommitted(phase, ctx);
  return said.join("\n");
}

const clip = (text, max) => {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

// The most useful single argument to show per tool — a path beats a 400-line
// file body every time.
function toolTarget(input = {}) {
  const salient = input.file_path ?? input.path ?? input.command ?? input.pattern ?? input.url ?? input.skill ?? input.prompt;
  return salient ? clip(salient, 90) : "";
}

function renderEvent(line, said) {
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    return;
  }
  if (ev.type === "assistant") {
    for (const block of ev.message?.content ?? []) {
      if (block.type === "text" && block.text.trim()) {
        said.push(block.text);
        console.log(`  ${C.dim}${clip(block.text, 220)}${C.off}`);
      } else if (block.type === "tool_use") {
        console.log(`  ${C.dim}→ ${block.name}${C.off} ${C.dim}${toolTarget(block.input)}${C.off}`);
      }
    }
    return;
  }
  if (ev.type === "result") {
    if (ev.result) said.push(ev.result);
    const cost = typeof ev.total_cost_usd === "number" ? ` · $${ev.total_cost_usd.toFixed(2)}` : "";
    const turns = ev.num_turns != null ? ` · ${ev.num_turns} turns` : "";
    if (ev.subtype === "success") note(`agent done${turns}${cost}`);
    else warn(`agent ended: ${ev.subtype}${turns}${cost}`);
  }
}

// An agent that edits and forgets to commit would have its work silently
// dropped at push time. Rather than fail the ticket over a missing `git commit`,
// take the changes and say so.
function sweepUncommitted(phase, ctx) {
  if (!capture("git", ["status", "--porcelain"], { cwd: ctx.repoRoot }).stdout) return;
  note(`#${ctx.number} ${phase} left uncommitted changes — committing them`);
  capture("git", ["add", "-A"], { cwd: ctx.repoRoot });
  capture("git", ["commit", "-m", `ralph: uncommitted changes from ${phase}`], { cwd: ctx.repoRoot });
}

function commitsOnBranch(ctx) {
  return Number(must("git", ["rev-list", `origin/${ctx.base}..HEAD`, "--count"], { cwd: ctx.repoRoot }));
}

function hardFindings(output, phase) {
  const matches = [...output.matchAll(/RALPH_REVIEW_HARD_FINDINGS:\s*(\d+)/g)];
  if (!matches.length) throw new TicketFailure(phase, "the reviewer never reported a finding count");
  return Number(matches[matches.length - 1][1]);
}

async function runCheck(cfg, ticket, ctx) {
  if (!cfg.check) return;
  say(`#${ticket.number} check ${C.dim}(${cfg.check})${C.off}`);
  const first = await stream(cfg.check, [], { cwd: ctx.repoRoot, logPath: join(ctx.logDir, "check.log"), shell: true });
  if (first.code === 0) return;

  warn(`#${ticket.number} check failed — one local repair round`);
  await runAgent("checkfix", cfg, ticket, ctx, checkFixPrompt(ticket, ctx, cfg.check, first.output));

  const second = await stream(cfg.check, [], { cwd: ctx.repoRoot, logPath: join(ctx.logDir, "check-2.log"), shell: true });
  if (second.code !== 0) throw new TicketFailure("check", `still red after one repair round:\n\n${tail(second.output, 40)}`);
}

async function review(cfg, ticket, ctx) {
  const first = await runAgent("review", cfg, ticket, ctx, reviewPrompt(ticket, ctx, { fix: true }));
  const found = hardFindings(first, "review");
  if (found === 0) {
    note(`#${ticket.number} review clean — skipping the verification pass`);
    return;
  }
  note(`#${ticket.number} review found ${found} hard finding(s), fixed; verifying`);

  const second = await runAgent("rereview", cfg, ticket, ctx, reviewPrompt(ticket, ctx, { fix: false }));
  const left = hardFindings(second, "rereview");
  if (left > 0) throw new TicketFailure("rereview", `${left} hard finding(s) survived the fix round`);
}

// A rollup entry is either a CheckRun (status/conclusion) or a legacy
// StatusContext (state). Normalise both to pending / green / red.
function rollupVerdict(rollup) {
  let pending = 0;
  const red = [];
  for (const c of rollup || []) {
    if (c.state) {
      if (c.state === "PENDING" || c.state === "EXPECTED") pending++;
      else if (c.state !== "SUCCESS") red.push(c.context || c.name || "status");
      continue;
    }
    if (c.status !== "COMPLETED") pending++;
    else if (!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion)) red.push(c.name || "check");
  }
  return { pending, red };
}

async function shipAndWait(cfg, ticket, ctx) {
  must("git", ["push", "--force-with-lease", "-u", "origin", ctx.branch], { cwd: ctx.repoRoot });

  let pr = capture("gh", ["pr", "view", ctx.branch, "--json", "number", "--jq", ".number"], { cwd: ctx.repoRoot }).stdout;
  if (!pr) {
    const bodyPath = join(ctx.logDir, "pr-body.md");
    writeText(bodyPath, `Closes #${ticket.number}\n\nOpened by [ralph-loop](https://github.com/jvbastel/ralph-loop).\n`);
    must("gh", ["pr", "create", "--base", cfg.base, "--head", ctx.branch, "--title", prTitle(ticket), "--body-file", bodyPath], {
      cwd: ctx.repoRoot,
    });
    pr = must("gh", ["pr", "view", ctx.branch, "--json", "number", "--jq", ".number"], { cwd: ctx.repoRoot });
    postSmells(ctx, pr);
  }
  ctx.pr = pr;
  say(`#${ticket.number} PR #${pr} open — waiting for CI`);

  const auto = capture("gh", ["pr", "merge", pr, "--auto", "--squash"], { cwd: ctx.repoRoot });
  if (auto.code !== 0) note(`auto-merge unavailable, will merge by hand when green`);

  let repaired = false;
  const deadline = Date.now() + cfg.timeout * 1000;
  while (Date.now() < deadline) {
    const view = JSON.parse(must("gh", ["pr", "view", pr, "--json", "state,statusCheckRollup"], { cwd: ctx.repoRoot }));
    if (view.state === "MERGED") return pr;
    if (view.state === "CLOSED") throw new TicketFailure("ci", `PR #${pr} was closed without merging`);

    const { pending, red } = rollupVerdict(view.statusCheckRollup);
    if (red.length) {
      if (repaired) throw new TicketFailure("ci", `CI still red after one repair round: ${red.join(", ")}`);
      repaired = true;
      warn(`#${ticket.number} CI red (${red.join(", ")}) — one repair round`);
      const log = failedRunLog(ctx);
      await runAgent("cifix", cfg, ticket, ctx, ciFixPrompt(ticket, ctx, log || "(no log available)"));
      must("git", ["push", "--force-with-lease", "origin", ctx.branch], { cwd: ctx.repoRoot });
      await sleep(15000);
      continue;
    }
    if (pending === 0) {
      const merged = capture("gh", ["pr", "merge", pr, "--squash"], { cwd: ctx.repoRoot });
      if (merged.code === 0) return pr;
      note(`merge not accepted yet (${tail(merged.stderr, 1)}) — still waiting`);
    }
    await sleep(15000);
  }
  throw new TicketFailure("ci", `timed out after ${cfg.timeout}s waiting for CI and merge`);
}

// `gh run view` with no run id is interactive, so resolve the branch's most
// recent failed run first.
function failedRunLog(ctx) {
  const listed = capture(
    "gh",
    ["run", "list", "--branch", ctx.branch, "--limit", "1", "--json", "databaseId", "--jq", ".[0].databaseId"],
    { cwd: ctx.repoRoot },
  );
  if (listed.code !== 0 || !listed.stdout) return "(no workflow run found for this branch)";
  const log = capture("gh", ["run", "view", listed.stdout, "--log-failed"], { cwd: ctx.repoRoot });
  return log.stdout || log.stderr || "(the failed run produced no log)";
}

function prTitle(ticket) {
  const t = ticket.title.replace(/[\r\n]+/g, " ").trim();
  return t.length > 70 ? `${t.slice(0, 67)}...` : t;
}

function postSmells(ctx, pr) {
  if (!existsSync(ctx.smellsPath)) return;
  const body = readFileSync(ctx.smellsPath, "utf8").trim();
  if (!body || body.replace(/[-*\s]/g, "") === "") return;
  const path = join(ctx.logDir, "smells-comment.md");
  writeText(path, `### Review — judgement calls (not blocking)\n\n${body}\n`);
  capture("gh", ["pr", "comment", pr, "--body-file", path], { cwd: ctx.repoRoot });
}

const writeText = (path, text) => writeFileSync(path, text, "utf8");

// ------------------------------------------------------------------ the cycle

function ensureFailLabel(repoRoot) {
  const existing = capture("gh", ["label", "list", "--limit", "200", "--json", "name", "--jq", ".[].name"], { cwd: repoRoot });
  if (existing.stdout.split("\n").includes(FAIL_LABEL)) return;
  capture("gh", ["label", "create", FAIL_LABEL, "--color", "B60205", "--description", "ralph-loop could not finish this ticket"], {
    cwd: repoRoot,
  });
}

function parkTicket(cfg, ticket, ctx, failure) {
  bad(`#${ticket.number} failed in ${failure.phase} — parking as ${FAIL_LABEL}`);

  let stranded = "";
  if (commitsOnBranchSafe(ctx) > 0) {
    const push = capture("git", ["push", "--force-with-lease", "-u", "origin", ctx.branch], { cwd: ctx.repoRoot });
    stranded =
      push.code === 0
        ? `\nThe work so far is pushed to \`${ctx.branch}\`${ctx.pr ? ` (PR #${ctx.pr}, left open)` : " (no PR opened)"}.`
        : `\nThe work so far is on local branch \`${ctx.branch}\` — pushing it failed.`;
  }

  const bodyPath = join(ctx.logDir, "failure.md");
  writeText(
    bodyPath,
    `**ralph-loop stopped on this ticket.**

- Phase: \`${failure.phase}\`
- Reason: ${failure.detail}
${stranded}

Logs: \`${ctx.logDir}\`

Removed \`${cfg.label}\` so the loop will not pick this up again. Re-add it once the
blocker here is understood.
`,
  );
  capture("gh", ["issue", "comment", String(ticket.number), "--body-file", bodyPath], { cwd: ctx.repoRoot });
  capture("gh", ["issue", "edit", String(ticket.number), "--remove-label", cfg.label, "--add-label", FAIL_LABEL], {
    cwd: ctx.repoRoot,
  });
  capture("gh", ["issue", "edit", String(ticket.number), "--remove-assignee", "@me"], { cwd: ctx.repoRoot });
}

function commitsOnBranchSafe(ctx) {
  try {
    return commitsOnBranch(ctx);
  } catch {
    return 0;
  }
}

function slug(title) {
  const words = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (words.length <= 40) return words || "ticket";
  // Cut on a word boundary — `...and-legacy` reads; `...and-legacy-co` doesn't.
  const cut = words.slice(0, 40);
  const lastDash = cut.lastIndexOf("-");
  return (lastDash > 0 ? cut.slice(0, lastDash) : cut) || "ticket";
}

async function workTicket(cfg, repo, ticket, gitDir, repoRoot) {
  const branch = `ralph/${ticket.number}-${slug(ticket.title)}`;
  const logDir = join(gitDir, "ralph", String(ticket.number));
  mkdirSync(logDir, { recursive: true });
  const ctx = { repoRoot, number: ticket.number, base: cfg.base, branch, logDir, smellsPath: join(logDir, "smells.md"), pr: null };

  say(`#${ticket.number} ${C.bold}${ticket.title}${C.off} ${C.dim}(unblocks ${ticket.unblocks})${C.off}`);
  must("gh", ["issue", "edit", String(ticket.number), "--add-assignee", "@me"], { cwd: repoRoot });

  try {
    must("git", ["fetch", "origin", cfg.base], { cwd: repoRoot });
    must("git", ["checkout", "-B", branch, `origin/${cfg.base}`], { cwd: repoRoot });

    const extra = cfg.prompt && existsSync(join(repoRoot, cfg.prompt)) ? readFileSync(join(repoRoot, cfg.prompt), "utf8") : null;
    await runAgent("implement", cfg, ticket, ctx, implementPrompt(ticket, ctx, extra));
    if (commitsOnBranch(ctx) === 0) throw new TicketFailure("implement", "the agent finished without committing anything");

    await runCheck(cfg, ticket, ctx);
    await review(cfg, ticket, ctx);
    const pr = await shipAndWait(cfg, ticket, ctx);

    good(`#${ticket.number} merged via PR #${pr}`);
    return true;
  } catch (e) {
    const failure = e instanceof TicketFailure ? e : new TicketFailure("harness", e.message);
    parkTicket(cfg, ticket, ctx, failure);
    return false;
  } finally {
    // A half-finished ticket must not leave the tree dirty, or the next
    // iteration refuses to start. Stash rather than discard — that's real work.
    if (capture("git", ["status", "--porcelain"], { cwd: repoRoot }).stdout) {
      capture("git", ["stash", "push", "-u", "-m", `ralph #${ticket.number}`], { cwd: repoRoot });
      warn(`#${ticket.number} left changes behind — stashed as "ralph #${ticket.number}"`);
    }
    capture("git", ["checkout", cfg.base], { cwd: repoRoot });
    capture("git", ["pull", "--ff-only"], { cwd: repoRoot });
  }
}

// ----------------------------------------------------------------------- main

const HELP = `ralph-loop — take a ready GitHub issue, implement it, review it, ship it.

Usage: ralph-loop [options]      (run from inside a git clone)

  --dry-run            print the ordered frontier and exit
  --max-tickets <n>    stop after n tickets (default: until the frontier is empty)
  --label <name>       label that marks a ticket takeable (default: ready-for-agent)
  --base <branch>      branch to cut from and merge into (default: main)
  --check <command>    shell command to run before pushing (overrides .ralph.json)
  --timeout <seconds>  how long to wait for CI and merge (default: 1200)

Optional .ralph.json in the target repo:

  {
    "check": "npm run lint && npm run typecheck && npm test",
    "prompt": ".ralph/prompt.md",
    "models": {
      "implement": { "model": "opus",   "effort": "high" },
      "checkfix":  { "model": "sonnet", "effort": "medium" },
      "review":    { "model": "fable",  "effort": "high" },
      "rereview":  { "model": "sonnet", "effort": "medium" },
      "cifix":     { "model": "sonnet", "effort": "medium" }
    }
  }

A ticket may carry ralph:opus / ralph:sonnet / ralph:haiku / ralph:fable or
ralph:effort:<level> to override the implement slot for that ticket alone.`;

async function main() {
  const { flags } = parseArgs(process.argv.slice(2));
  if (flags.help) return console.log(HELP);
  if (flags.version) return console.log(JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version);

  for (const tool of ["git", "gh", "claude"]) {
    if (capture(tool, ["--version"]).code !== 0) throw new Error(`\`${tool}\` is not on PATH — ralph-loop needs it`);
  }

  const repoRoot = must("git", ["rev-parse", "--show-toplevel"]);
  const gitDir = must("git", ["rev-parse", "--absolute-git-dir"], { cwd: repoRoot });
  const repo = must("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], { cwd: repoRoot });
  const cfg = loadConfig(repoRoot, flags);

  if (must("git", ["status", "--porcelain"], { cwd: repoRoot })) {
    throw new Error("the working tree is dirty — commit or stash before running ralph-loop");
  }

  if (cfg.dryRun) {
    const queue = frontier(repo, cfg);
    if (!queue.length) return say(`no takeable tickets in ${repo}`);
    say(`${queue.length} takeable ticket(s) in ${repo}, in order:`);
    for (const t of queue) {
      const slot = slotFor(cfg, "implement", t);
      console.log(`  #${String(t.number).padEnd(5)} unblocks ${String(t.unblocks).padEnd(3)} ${slot.model}/${slot.effort}  ${t.title}`);
    }
    return;
  }

  ensureFailLabel(repoRoot);

  let done = 0;
  let shipped = 0;
  while (done < cfg.maxTickets) {
    const queue = frontier(repo, cfg);
    if (!queue.length) {
      say(done === 0 ? `no takeable tickets in ${repo} — nothing to do` : `frontier empty — ${shipped}/${done} shipped`);
      return;
    }
    if (await workTicket(cfg, repo, queue[0], gitDir, repoRoot)) shipped++;
    done++;
  }
  say(`hit --max-tickets ${cfg.maxTickets} — ${shipped}/${done} shipped`);
}

// Only run when invoked as the binary, so the pure logic above stays testable.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    bad(e.message);
    process.exit(1);
  });
}

export { slug, slotFor, rollupVerdict, hardFindings, loadConfig, orderFrontier, renderEvent, toolTarget, clip, DEFAULTS };
