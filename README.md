# ralph-loop

Take a ready GitHub issue, implement it, review it, ship it. Repeat until the frontier is empty.

One file, no npm dependencies. Run it from inside any git clone:

```bash
npx github:jvbastel/ralph-loop --dry-run     # see what it would pick, in order
npx github:jvbastel/ralph-loop --max-tickets 1
npx github:jvbastel/ralph-loop               # until nothing is left to do
```

Needs `git`, [`gh`](https://cli.github.com) (authenticated), and [`claude`](https://claude.com/claude-code) on PATH.

## What one iteration does

| Step | Owner |
|------|-------|
| Pick the frontier's first ticket: open, labelled `ready-for-agent`, unassigned, no open blocker | script |
| Assign it to you, branch `ralph/<n>-<slug>` from `origin/main` | script |
| `/mattpocock-skills:implement` the ticket, commit | **implement** agent |
| Verify by effect — no new commits means it failed, whatever it claimed | script |
| Run the repo's `check` command; if red, one local repair round | **checkfix** agent |
| `/mattpocock-skills:code-review origin/main`, fix hard findings, commit | **review** agent |
| Re-review once to confirm; surviving hard findings fail the ticket | **rereview** agent |
| Push, open a PR with `Closes #<n>`, post judgement-call findings as a comment | script |
| Enable auto-merge, wait for CI (20 min); if red, one repair round from the job log | script + **cifix** agent |
| Merge closes the issue, which unblocks its dependents | GitHub |

Then it asks GitHub for the frontier again.

## How blocked tickets get scheduled

They don't — not by this tool. There is no scheduler, no state file, no topological sort.

Every iteration re-asks GitHub for open tickets whose `blocked_by` count is zero, using
[native issue dependencies](https://docs.github.com/en/issues). Because the loop waits for the
merge before taking the next ticket, and merging closes the issue, a ticket's dependents are
already unblocked by the time the next query runs. GitHub's dependency graph *is* the queue.

The one refinement: the frontier is ordered by how many issues each ticket **unblocks**,
descending. The critical path drains before the leaves.

```
$ ralph-loop --dry-run
ralph 5 takeable ticket(s) in jvbastel/RPGCompanion, in order:
  #38    unblocks 3   opus/high  Character, Build core, and the spine sheet
  #52    unblocks 3   opus/high  Bridge transport
  #47    unblocks 2   opus/high  Portraits
  #49    unblocks 0   opus/high  Campaign Overview graph
  #50    unblocks 0   opus/high  Recap read-mode and copy-as-text
```

Native dependencies are the only truth. A `## Blocked by` section in an issue body is prose;
if the two disagree, the graph wins.

## When a ticket fails

At any step: the branch is pushed so nothing is stranded, the issue loses `ready-for-agent`
and gains `needs-human`, a comment records the phase and reason, any PR is left open, the
assignee is cleared — and **the loop moves to the next ticket**. One bad ticket doesn't
stop the other seven. `needs-human` is created automatically if the repo lacks it.

## Watching it work

Agents run with `--output-format stream-json`, so you get a line per tool call as it happens:

```
ralph #38 implement (opus, effort high)
  → Read server/src/app.ts
  → Edit shared/src/character.ts
  → Bash npm run typecheck
ralph agent done · 84 turns · $6.41
```

This matters more than it looks: `claude -p` with the default text format prints **nothing**
until the agent is completely finished, which on a large ticket is twenty silent minutes with
no way to tell a working run from a hung one.

Raw NDJSON is teed to `.git/ralph/<issue>/<phase>.jsonl` (and the check command's output to
`.git/ralph/<issue>/check.log`) — inside `.git`, so it never dirties the tree and needs no
gitignore entry.

## Models

Two agents generate judgement from scratch and get the expensive slots. The other three are
handed a failing test log, a findings list, or a CI log — the thinking is already done, so
they get cheap ones. `review` deliberately runs a different model from `implement`, so the
gate doesn't share the implementer's blind spots.

| Phase | Default | Why |
|-------|---------|-----|
| `implement` | `opus` / high | Sets the quality of everything downstream |
| `checkfix` | `sonnet` / medium | Fix from a failing test log |
| `review` | `fable` / high | The real gate — and a different mind from the implementer |
| `rereview` | `sonnet` / medium | Narrow: did the listed findings get addressed |
| `cifix` | `sonnet` / medium | Fix from a CI log |

## Configuration

Everything is optional. Zero config runs on `ready-for-agent` → `main` with CI as the gate.

`.ralph.json` in the target repo:

```json
{
  "check": "npm run lint && npm run typecheck && npm test",
  "prompt": ".ralph/prompt.md",
  "base": "main",
  "label": "ready-for-agent",
  "timeout": 1200,
  "models": {
    "implement": { "model": "opus", "effort": "max" }
  }
}
```

- **`check`** — run before pushing. A local red is 30 seconds to find; the same red via
  push → CI → poll is four minutes and a PR full of "fix CI" commits.
- **`prompt`** — a file of repo-specific instructions appended to the implement prompt. The
  repo's own `CLAUDE.md` already applies; this is for the rest.

Flags override the file: `--label`, `--base`, `--check`, `--timeout`, `--max-tickets`, `--dry-run`.

Per-ticket, a label overrides the implement slot alone — `ralph:opus`, `ralph:sonnet`,
`ralph:haiku`, `ralph:fable`, `ralph:effort:max`. Ticket difficulty varies more than any
default can.

## Guarantees

- Never edits `main`, never force-pushes it. Work reaches `main` only through a green-CI PR.
- Refuses to start on a dirty working tree.
- Agents run with `--dangerously-skip-permissions`, confined by construction: one repo, a
  fresh branch, and the PR gate. They are told not to push, merge, rebase, or open PRs —
  every remote operation belongs to the script, where it's deterministic and greppable.

## Tests

```bash
npm test
```
