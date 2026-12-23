# factory

Takes a work item, runs [crew](https://github.com/johantor/crew) on it in a container, and opens a
pull request. The plan for version 1 is
[issue #1](https://github.com/johantor/factory/issues/1).

**Status: the plan for version 1 is built.** You add work on a site, from a saved query or by a label; the factory runs it
and opens a pull request in Azure Repos or on GitHub. It has not been tried yet with the real Claude, a real Azure DevOps
project or a real GitHub repository.

## Run it

You need Docker 28 or later, git and Node 26 or later. The repository you point it at needs a committed
`.claude/crew.md` (`/crew:init` writes one).

```bash
npm install
export CLAUDE_CODE_OAUTH_TOKEN=…              # from `claude setup-token`
export FACTORY_ADO_TOKEN=…                    # or FACTORY_GITHUB_TOKEN; see Tokens

node src/cli.ts init https://dev.azure.com/acme/Site/_git/Site --name site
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

### Add a repository

`init` reads the repository's default branch, and drafts `~/.factory/repos/<name>` with a `factory.yml` and a
`Dockerfile` from the example for .NET or Node. It refuses a repository without a committed `.claude/crew.md`, and one
that has only .NET Framework projects.

Then it does what a run does before crew starts: build the image, start the services, load the pages. That uses no
Claude usage. Expect it to fail the first time when the repository needs more than the example has. The draft has an empty
database, since `init` cannot know where your backup is, and the versions of the example, not yours. Edit the two files, then
repeat the check:

```bash
node src/cli.ts check site
```

The check does not run your tests, and does not try what the tokens may write. For another stack, copy a folder from
`examples/` to `~/.factory/repos` yourself.

### Tokens

The factory needs a token for the place where the code and the work items live. Both can be set.

- `FACTORY_ADO_TOKEN`, for Azure DevOps: code read and write, work items read and write, build read.
- `FACTORY_GITHUB_TOKEN`, for github.com: a fine-grained token for the repositories, with contents, issues and pull
  requests read and write, and actions read. To push a change to a workflow, it needs workflows write too.

Give the factory an account of its own. With your token its pull requests count as yours, and a policy can then
stop you from approving them. On GitHub such an account has to be a member of the organization that owns the
repositories, since a fine-grained token covers one owner. For a repository of your own account, use your own token.

### Send a plan

Planning goes best with a person there. When you planned something with crew in your own session, add its plan file
under **Plan from crew** on the site, next to the text of the task. The factory builds that plan and does not plan
again. It takes a plan only when every step is still `pending`, and it starts from `baseBranch` on the remote.

From a script on the same computer:

```bash
jq -n --rawfile plan .crew/plans/plan-date.md '{repo: "site", brief: "Show the date", $plan}' |
  curl --fail-with-body -H @<(printf 'Cookie: factory-key=%s\n' "$(cat ~/.factory/access-key)") -H "Origin: http://localhost:4700" --data @- http://localhost:4700/api/items
```

### On GitHub

Set `repo` to the `https://github.com/…` address. With `githubIssues: true` the work items are that repository's
issues, and `people` holds user names. `examples/node` shows it. This differs from Azure DevOps:

- With `azureBoards` and a repository on GitHub, `people` needs both names of a person: the sign-in address and the user name.
- Only GitHub Actions counts as a build. Other checks do not send a pull request back to crew.
- A picture of the proof is a commit under `refs/factory/proof/`, on no branch. In a public repository everyone can see it.
- Crew reads the text of an issue as it was typed, with what the page hides, such as an HTML comment. Look at it
  under **Edit** before you approve what a stranger wrote.
- Every comment by a listed person counts, except a review that approves or was dismissed. Only comments on a line can be resolved first.
- Merging closes the issue only when `baseBranch` is the repository's default branch.
- In a private repository on GitHub's free plan there are no drafts, so the title starts with `Draft:`.

## Let a query fill the queue

With `people` and `feed` in `factory.yml`, the factory checks a saved Azure Boards query every five
minutes and queues what it finds, in the query's order. Such a query can match a column, an assignee or a tag.
With GitHub issues, `feed: { label: factory }` takes the open issues with that label, oldest first.

An item is taken only when someone under `people` was the last to change it. Any change counts, a new
priority too: it approves the whole text as it is then, whoever wrote it. On GitHub only a change to the title or the
text counts, so an issue that someone else opened is taken once a listed person has edited it. A later edit does not reach a run
that is already queued. Do not list the factory's own identity.

Each item is taken once. To run it again, take it out of the query after its run has finished, and put it
back after the next check. At most 10 items per repository wait in the queue; the rest stays in the board.
A query that finds more than 200 items is an error, and nothing is taken.

## What happens with the result

| crew says | The factory |
|---|---|
| `go` | pushes the branch and opens a pull request, linked to the work item |
| `no-go`, or `go` with a check that did not run | the same, as a draft that says why |
| `blocked` | shows the question on the site and adds it to the work item's discussion |

Your answer on the site puts the item first in the queue. The run goes on from its branch and plan;
work that crew had not committed is lost. When you push to the pull request before you answer, crew's commits
that were not on it yet are left out, and crew is told to check its plan.

A push can start a pipeline, and a pipeline can read secrets. So when crew changed a pipeline file
(`azure-pipelines*.yml`, `.azure-pipelines/`, `.azuredevops/`, `.github/workflows/`), nothing is
pushed until you press the button. The factory does not see a pipeline file with another name, or a
script that a pipeline calls: protect those with the pipeline's own permissions.

The factory pushes only to branches it made, all named `factory/…`, and never forces a push. A pipeline
that runs for every branch runs for these too. It never completes a pull request. A repository without an
`https://` address in Azure Repos or on GitHub keeps its commits in the run folder.

### Proof on the pull request

Crew saves proof of its work, and the factory puts it in a comment on the pull request: screenshots before
and after a visible change, request and response for an API, the output of a job. The site shows it too.

It takes at most 20 files of 5 MB each: `.png`, `.jpg`, `.gif`, `.txt`, `.md`, `.json` and `.log`. The comment shows
the first 3000 characters of a text; the run folder has all of it.

Everyone who can read the pull request sees it, so give the run test data only. The factory takes the values
of `secrets` and the Claude login out of text files, but not when they are encoded, as in a `Basic` header, and
not out of a picture.

### Feedback on the pull request

Every five minutes the factory looks at its open pull requests. These send the work back to crew:

- a failed build of the pull request, with the errors and the end of the log of each failed step;
- a comment that is not resolved, last written or edited by someone under `people`. The factory waits until the last comment is
  ten minutes old, so write all of them first.

Crew goes on from the pull request's branch as it is then, your own commits included. New commits go on top,
and the factory adds a comment that says what happened. Resolve the comments yourself; each is
handed over once. A round never changes whether the pull request is a draft, so read the factory's comment:
a round can end as `no-go` on a pull request that you published.

After three rounds (`limits.rounds`) the site says that a person is needed. 0 turns this off.

## Settings and secrets of a project

- **Files that are not in git**, such as `appsettings.user.json`: list them under `files`. Put a copy for the
  factory beside `factory.yml`, with test keys only. They are kept out of crew's commits,
  and a run does not start when git tracks one.
- **Secrets**, such as a token for a private package feed: list the variable's name under `secrets`
  and set it in the terminal that runs `start`. The factory does not save the value.

Crew can read all of these during a run. What it prints is saved in the run folder, and what it reports
can reach the pull request, so hand over only keys you can replace.

## Without the site

To run one task without the site, use `node src/cli.ts run 1234 --repo ~/.factory/repos/site`, or
`--brief task.md` in place of the ID. The exit code is 0 for `go`, 1 for any other outcome and 2
when the run could not start. The commits stay in the run folder.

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
- It gets the Claude login and what `factory.yml` names. The tokens for Azure DevOps and GitHub stay outside.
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
git fetch --tags && git checkout v0.3.0   # the version you want
npm install
```

The queue and the run folders are in `~/.factory`, so they stay.

## Not covered yet

- Git LFS files and submodules are not in the container's clone.
- The result is crew's own report. The factory checks that a `go` has commits, not that the review
  gate ran.

## Develop

`AGENTS.md` holds the rules for a change.


```bash
npm run typecheck
npm test                # no Docker
npm run test:docker     # real containers, with a stand-in for Claude
```
