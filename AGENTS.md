# Working in this repository

`README.md` says what the factory does, what it promises, and how to run its tests.

This repository is public: no customer names, addresses, work items or keys, also not in tests.

## A change

- One branch and one pull request per change, from the latest `main`. Nobody pushes to `main`.
- Name the branch `<type>/<issue>-<slug>`, such as `fix/12-stop-during-start`. Without an issue, drop
  the number.
- The title follows Conventional Commits, `type: summary`, with the types `feat`, `fix`, `chore`, `docs`,
  `ci` and `refactor`. It becomes the commit on `main`.
- Keep to the change. List other improvements, do not add them.
- The description says why, and what a reader must know to approve it: at most 150 words and
  5 bullets of summary, 400 words in all. No story of how the work went and no pasted output. `Closes #N` when it resolves an issue.
- Say what you did not test.

## Review

- Before a merge, and after every push to an open pull request, run the `factory-review` skill: two
  readers on two models, each with the rubric in `.github/skills/code-review/SKILL.md` and no summary.
- Fix a correct finding now, whatever its label. Decline only a wrong one, and say why.
- Every review comment gets a reply, then the thread is resolved.
- Merge when the owner has asked for it, both readers returned, no Blocking or Warning is open, and CI is
  green on the head.

## Version and changelog

A change under `src/`, `images/` or `examples/` bumps `version` in `package.json` and
`package-lock.json`, and adds a `CHANGELOG.md` entry. CI checks it. Until 1.0.0: minor for an addition
or a break, patch for anything else. An entry is one line, two at most: what changed for the person who runs the
factory, not why. For a refactor that is "Internal changes only."
On `main`, `release.yml` turns a new version into a tag and a GitHub release with that entry.

## Prose

READMEs, changelogs, issues and pull requests read like a person wrote them. Name the catch next to
the claim. Use specifics, not adjectives. Leave out `robust`, `seamless`, `leverage` and "not just X, but
Y". Go easy on dashes.
