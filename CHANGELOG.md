# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0 a minor version can break something.

## [0.12.0] - 2026-12-23

### Changed

- The site has a new design, after board: what needs you comes first, and adding work opens in a dialog. You can pick a light or dark theme.

### Fixed

- A refresh no longer takes the keyboard focus or closes what you opened.

## [0.11.0] - 2026-12-22

### Added

- `init` drafts the settings of a repository from its address, and tries them. `check` tries them again after you edit them.

## [0.10.1] - 2026-12-22

### Fixed

- Stop during the start of a run no longer leaves a container or a network behind now and then.

## [0.10.0] - 2026-12-22

### Added

- Send a plan that you made with crew along with the task. The factory builds it and does not plan again.

### Fixed

- A problem while the proof is collected no longer fails a finished run.

## [0.9.0] - 2026-12-22

### Added

- GitHub: `repo` can be a `https://github.com/` address, and `githubIssues: true` takes work from the repository's issues, by hand or by label. Failed GitHub Actions and open review comments go back to crew. Set `FACTORY_GITHUB_TOKEN`; the README lists its permissions.

### Security

- What crew says can no longer load a picture, add HTML or notify a person in a pull request.

## [0.8.0] - 2026-12-22

### Added

- `examples/node`: a Node service with Postgres. It needed no change to the factory's code.

## [0.7.0] - 2026-12-22

### Added

- Crew saves proof of its work, such as screenshots before and after or an API's answer. The factory puts it in a comment on the pull request, and the site shows it.

## [0.6.0] - 2026-12-22

### Added

- A failed build or an unresolved comment by one of `people` sends a pull request back to crew, at most `limits.rounds` times. New commits go on top of the branch, and a comment says what happened.
- The site shows whether a pull request was merged or closed.

### Changed

- `FACTORY_ADO_TOKEN` needs read access to builds.
- A result that failed to send before this update cannot be sent after it. Run the item again. A held result can still be pushed.

### Fixed

- A file for a folder outside the repository no longer makes crew the owner of all of that folder.

## [0.5.0] - 2026-12-22

### Added

- `people` and `feed` in `factory.yml`: a saved Azure Boards query fills the queue. An item starts only when a listed person changed it last.
- The site shows when each query was checked and what it left out, with a button to check now.

### Changed

- The site says so when a question could not go to the work item because `FACTORY_ADO_TOKEN` is not set.

## [0.4.0] - 2026-12-22

### Changed

- The factory needs Node 26 or later. Runs keep the Node version of their own image.

## [0.3.0] - 2026-12-22

### Added

- A finished run opens a pull request in Azure Repos, linked to its work item: a draft on `no-go` or a skipped check.
- A change to a pipeline file waits for a person before anything is pushed.
- Answer a blocked run's question on the site, and the run goes on from its branch and plan.
- `secrets` in `factory.yml`: variables to hand to the run by name.

### Changed

- `FACTORY_ADO_TOKEN` needs write access to code and work items.
- Files under `files` stay out of crew's commits; a run stops when git tracks one.
- When Claude crashes, the site shows its error text.

## [0.2.0] - 2026-12-22

### Added

- `start`: a site to add, edit, reorder, stop and remove work, with live progress. The queue survives a restart.
- `--lan`: reach the site from other devices on the network, with an access key.
- A setting for how many runs go at the same time.

## [0.1.0] - 2026-12-22

### Added

- `run`: one work item or brief through crew in a container, with the commits as a git bundle.
- `claudeLogin`: a Claude subscription or an API key.
