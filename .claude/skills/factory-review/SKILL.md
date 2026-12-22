---
name: factory-review
description: Review a PR, branch or working diff in this repo with two independent readers, and confirm each finding before acting on it. Use before merging any change, or when asked to review.
---

# factory review

The rubric is `.github/skills/code-review/SKILL.md`. Read it first.

1. **Get the diff.** Check out the change's head and write its diff against `main` to a file outside
   the checkout. After a push to a reviewed change, diff against the last reviewed commit.
2. **Run the checks** in `.github/workflows/test.yml`. A red check is Blocking.
3. **Launch two readers in parallel, on two different models**: readers on one model miss the same
   things. Each gets the brief below and nothing else: no summary, no reasoning. If one did not
   return, say so.

   > Review this change as an independent reviewer. You get no summary on purpose: read the change.
   > The repository at the change's head: `<checkout>`. The diff: `<diff file>`. Your scratch folder:
   > `<folder>`. Read `.github/skills/code-review/SKILL.md` first, apply all of it, and report in its
   > format. Change nothing in the checkout. Use git only to read. Do not read pull requests or issues,
   > launch no subagent, and do not load `factory-review`. You may run code in your scratch folder to
   > prove a finding.
4. **Confirm each finding** by running its input or reading the code it names. Fix what is real, with a
   test. Report what you could not confirm as unverified.
5. **Report** in the rubric's format. Merge only when the owner has asked for it, both readers
   returned, no Blocking or Warning is open, and CI is green on the head.
