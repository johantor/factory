# factory

Takes a work item, runs [crew](https://github.com/johantor/crew) on it in a container, and hands
back reviewed commits. The plan for version 1 is
[issue #1](https://github.com/johantor/factory/issues/1).

**Status: milestone 1.** One run, started by hand. It reads the work item from Azure Boards and
leaves the commits in the run's folder. It does not push, open a pull request, or watch a queue.

## Run it

You need Docker, git and Node 22.18 or later. The repository you point it at needs a committed
`.claude/crew.md` (`/crew:init` writes one).

```bash
npm install
mkdir -p ~/.factory/repos
cp -R examples/dotnet ~/.factory/repos/site   # then edit factory.yml

export CLAUDE_CODE_OAUTH_TOKEN=…              # from `claude setup-token`
export FACTORY_ADO_TOKEN=…                    # work items: read, code: read
node src/cli.ts run 1234 --repo ~/.factory/repos/site
```

Use `--brief task.md` in place of the ID to run a task from a file.

The exit code is 0 for `go`, 1 for any other outcome and 2 when the run could not start. Each run
leaves a folder in `~/.factory/runs/` (`FACTORY_HOME` moves it) with the brief, crew's plan,
Claude's event log, `result.json` and, when there are commits, `result.bundle`. To look at the
commits, fetch them into your own clone:

```bash
git fetch ~/.factory/runs/<run>/result.bundle refs/factory/result:review/1234
```

## Claude login

`claudeLogin` in `factory.yml` picks who pays. `subscription`, the default, uses the token from
`claude setup-token` and draws on your plan's limits. `api-key` uses `ANTHROPIC_API_KEY` and is
billed per token. A run gets only the one you picked, so a key that happens to be set is not used.
If usage credits are on for your plan, a run past the plan's limit can draw on them.

## What a run can reach

The container is the boundary; crew's own guards are not a sandbox.

- The agent runs as an ordinary user, without the Docker socket or any folder of this computer.
- It gets the Claude login and the values in `factory.yml`. The Azure DevOps token stays outside.
- Its network has no route out except a proxy that allows HTTPS to `api.anthropic.com` and the
  hosts in `allowHosts`. A run can read its own Claude token, so keep that list short: any host on
  it is a place the token could be sent.
- Its commits come back as a git bundle, read into a separate clone. Git never runs in the agent's
  clone on this computer.

`factory.yml` lives on this computer and not in the repository, so a run cannot change its own
limits. The service containers (`services`) are not restricted beyond the network.

## Not covered yet

- Git LFS files and submodules are not in the container's clone.
- The result is crew's own report. The factory checks that a `go` has commits, not that the review
  gate ran.

## Develop

```bash
npm run typecheck
npm test                # no Docker
npm run test:docker     # real containers, with a stand-in for Claude
```
