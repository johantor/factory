# factory

Takes a work item, runs [crew](https://github.com/johantor/crew) on it in a container, and hands
back reviewed commits. The plan for version 1 is
[issue #1](https://github.com/johantor/factory/issues/1).

**Status: milestone 2.** You add work on a site; the factory runs it and leaves the
commits in the run's folder. It does not push or open a pull request yet, and it has not been tried
with the real Claude on a real project.

## Run it

You need Docker 28 or later, git and Node 22.18 or later. The repository you point it at needs a committed
`.claude/crew.md` (`/crew:init` writes one).

```bash
npm install
mkdir -p ~/.factory/repos
cp -R examples/dotnet ~/.factory/repos/site   # then edit factory.yml

export CLAUDE_CODE_OAUTH_TOKEN=…              # from `claude setup-token`
export FACTORY_ADO_TOKEN=…                    # work items: read, code: read
node src/cli.ts start                         # --lan to reach it from your phone
```

`start` prints a link to the site. Each folder in `~/.factory/repos` with a `factory.yml` is a
repository you can pick there.

The queue is saved on every change. If the factory stops or crashes during a run, that item goes
back in the queue and starts over; after three times the queue pauses. A failed run pauses it too,
since a used-up plan or a broken image would fail the next item as well.

**Runs at the same time**, at the top of the site, is 1 until you change it. Each run has its own
containers, database and network, so runs of the same repository do not touch each other. What they
share is your Claude plan and this computer: every run can use up to its `limits.memory`, plus its
database. Two items that change the same code still end as branches that conflict.

To run one task without the site, use `node src/cli.ts run 1234 --repo ~/.factory/repos/site`, or
`--brief task.md` in place of the ID. The exit code is 0 for `go`, 1 for any other outcome and 2
when the run could not start.

Each run leaves a folder in `~/.factory/runs/` (`FACTORY_HOME` moves it) with the brief, crew's plan,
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

## Who can open the site

Whoever has the access key can start work on this computer. The key is in the link that `start`
prints and in `~/.factory/access-key`; delete that file and restart to log every browser out.

Without `--lan` only this computer can connect. With it, so can every device on the network, and
the connection is plain HTTP: someone who can read the traffic can read the key. Use it on a network
you trust, and do not forward the port to the internet.

## What a run can reach

The container is the boundary; crew's own guards are not a sandbox.

- The agent runs as an ordinary user, without the Docker socket or any folder of this computer.
- It gets the Claude login and the values in `factory.yml`. The Azure DevOps token stays outside.
- Its network has no route out except a proxy that allows HTTPS to `api.anthropic.com` and the
  hosts in `allowHosts`. A run can read its own Claude token, so keep that list short: any host on
  it is a place the token could be sent. It cannot reach programs on this computer or on your
  network either, the site included.
- Its commits come back as a git bundle, read into a separate clone. Git never runs in the agent's
  clone on this computer.

`factory.yml` lives on this computer and not in the repository, so a run cannot change its own
limits. The service containers (`services`) are not restricted beyond the network.

## Update

[Releases](https://github.com/johantor/factory/releases) say what changed in each version. Stop the factory,
then:

```bash
git fetch --tags && git checkout v0.2.0   # the version you want
npm install
```

The queue and the run folders are in `~/.factory`, so they stay.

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
