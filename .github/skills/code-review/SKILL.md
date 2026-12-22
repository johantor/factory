---
name: code-review
description: Review a pull request or diff in the factory repository — the TypeScript service, its site, the container setup and the Azure DevOps calls. Use when asked to review code, a PR or a diff in this repository.
---

# Reviewing a factory change

This is the one rubric. Every reviewer reads it, and it owns the output format. `README.md` says what
the factory promises; a change that breaks a promise there is a finding.

## Scope: one full pass, then only what changed

- **First review: read every changed hunk.** Also read what the diff
  makes newly reachable: a new caller, a new state of an item, a value that now comes from the agent.
- **Read each touched file whole.** Is each rule still stated once? What did the change make
  unnecessary, and is it deleted here? A file the diff leaves worse is a Warning.
- **Re-review after a push: review the new commits.** Raise an unchanged hunk only if it is Blocking.
- **One root cause, one finding.** A defect the diff did not cause is a follow-up under Passed.

## Severity: earn it with an input

- **Blocking** needs a concrete input, state or order of events, and the wrong result it gives. No
  input, no Blocking.
- **Warning** is a real defect or a broken rule with a limited effect. It names its input too.
- **A gap that `README.md` documents is not a finding**, unless the diff widens it.
- **Prefer less code.** When a fix grows a parser or a special case, suggest removing the rule.
- Style is not a finding.

## The boundary around the agent

Everything that comes out of a run is untrusted: the result, the branch name, commit messages, file
names, plan files, the event log. So is a work item's text.

- **Nothing the agent wrote runs on the host.** On this computer, git runs only in the factory's
  own bare copy, never in the agent's clone. No hook, git config, external diff or script from the repository is used there.
- **Agent text never becomes a flag, a path, a ref or HTML** without a check. The site writes text,
  never markup.
- **The container gets no way out**: no Docker socket, no bind mount, no capability beyond the two
  that `src/sandbox.ts` explains, no host route, and no network host outside the allowlist.
- **Secrets stay where they are needed.** The Azure DevOps and GitHub tokens never enter a container. No secret
  appears in a process list, a log, a run folder, an error message or an API answer of the site.
- **Pushes only add.** No force, no dropped commits, no change to a branch that the factory did not
  make, nothing on the base branch, no completed pull request.

A change that breaks one of these is Blocking.

## State and failure

- **A crash at any line leaves a queue that can go on.** Ask what is on disk and what is on the remote
  if the process dies between two steps, and what the restart does with it.
- **Two things at once**: two runs of one repository, two clicks, a click during a run, a remove or a
  stop during a delivery.
- **Everything started is removed**: containers, networks, volumes and timers, on success, failure,
  stop and time limit.
- **Every failure reaches the person** on the site, in words that say what to do.

## The site

- A route that changes something needs the access key and the Origin check.
- A refresh takes away no typed text, focus or open dialog. It works on a phone and with a keyboard,
  and each control has a name.

## Outside facts, tests and docs

- **A claim about Azure DevOps, Claude Code, Docker or git is checked against its documentation.** One
  you could not check is listed under Passed as unchecked.
- **A behavior change without a test that would catch its regression** is a Warning. A new test must
  fail without the change.
- **`README.md` matches the code** in the same change, limits included.
- **`AGENTS.md` holds for the change**: the version, the changelog entry, nothing private in the repository.

## Output

`## Blocking`, `## Warnings`, `## Passed`. One bullet per finding: `path:line`, the defect, the failing
input, the smallest fix. Under Passed, one line per section above.
