---
title: "Kira fork: what it is and how to keep it"
lastUpdated: 2026-11-27
---

# Kira fork: what it is and how to keep it

This repository is a fork of [cheaper-inference/OmniRoute](https://github.com/cheaper-inference/OmniRoute),
kept by Kairos Utama Indonesia for the Kira model gateway. It carries **one small patch on top of upstream**
and nothing else. The patch exists because Kira's per-member token limits climbed far faster than the
work done. Kira's side of the arrangement (how the gateway is deployed and operated) is in the Kira repository,
`docs/omniroute-fork.md`.

If you are about to change this fork, read this page first. The aim is for the fork to stay one patch that
rebases in minutes. A second patch is a decision, see "Adding a patch".

## What the patch does

Per-API-key token limits count `input + output`. Prompt-cache **read** tokens sit inside `input`, and for a
coding agent about 97% of what is counted is cache reads: each call resends the whole conversation. A member's
meter therefore climbs about eight times faster than the real work.

The patch adds the setting `tokenLimitCacheReadWeight` (a number from 0 to 1, default 1). A cache-read token
counts as that fraction of a token toward the key's token limit:

`billable = (input - cacheRead) + cacheRead x weight + output (+ reasoning when it exceeds output)`

- **Default 1 changes nothing.** Until someone sets it, the fork behaves like upstream.
- **One formula, two callers.** `src/lib/usage/tokenLimitWeight.ts` holds it. The live counter
  (`computeBillableTokens`) and the seed from `usage_history` (`seedWindowUsageFromHistory`) both call it, so the
  live count and a counter rebuilt after a restart agree.
- **Per-key tpm/rpm quota still counts full tokens.** It is a rate guard, not an allowance.
- **Counters already in a window are not rewritten** when the weight changes. Only usage recorded afterwards
  uses the new weight.

Setting it: `PATCH /api/settings` with `{"tokenLimitCacheReadWeight": 0.1}`, with management auth. It takes
effect within about 5 seconds. 0.1 is the ratio Anthropic bills a cache read at.

The commit is the whole patch. Find it with `git log --grep "Kira fork patch"`. In upstream-owned files it
changes about 50 lines, in `open-sse/services/tokenLimitCounter.ts` and
`open-sse/handlers/chatCore/upstreamTimeouts.ts` (both rewritten often upstream), plus a few added lines in the two
usage-stats files, `src/lib/db/settings.ts` and `src/shared/validation/settingsSchemas.ts`.

## Branches and tags

| Name                      | What it is                                                | Rule                                                                            |
| ------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `release/v*` (and `main`) | Mirrors of upstream, updated with `git fetch`.            | Never commit here. They exist so a fork can be compared with upstream.          |
| `kira/stable`             | The patch commit(s) on top of the upstream commit we run. | The only branch with our work. Rebase it, never merge upstream into it.         |
| `kira-v<upstream>.<n>`    | A tag on `kira/stable`, such as `kira-v3.8.54.1`.         | One tag is one deployable image. Never move a tag: a change is the next number. |

`<upstream>` is the upstream version the base commit belongs to. `<n>` counts our builds on that base and starts
again at 1 on a new base.

**The base today** is upstream `release/v3.8.55` at `1a6849265d` (30 November 2026).

**The base is not always a release tag.** Kira's gateway runs upstream's `:next` image because `:next` carries bug
fixes that have not been released. So `kira/stable` can sit on a commit of an upstream `release/vX.Y.Z` branch
rather than on its tag. Record the exact upstream commit in the tag message, and in `docs/omniroute-fork.md` in the
Kira repository, whenever you rebase.

## Taking a new upstream base

1. `git fetch origin` (the `origin` remote is upstream). The repository is large (several GB of history); fetch
   with `--depth=400` for a single branch when a full fetch is slow, and fetch a single commit by hash with
   `git fetch origin <sha>`.
2. Choose the base. Prefer the commit that Kira's gateway needs: its current `:next` build is made from the tip of
   the newest `release/v*` branch. State the commit in the tag message.
3. `git rebase --onto <new-base> <old-base> kira/stable`. Resolve conflicts in the two files named above.
4. Run the token-limit tests (see "Checks before a tag"). A rebase that applies cleanly can still break the
   counter when upstream changes what `computeBillableTokens` does, so the tests matter more than the merge result.
5. Tag (which builds the image, see "Building the image"), then deploy to the canary and production as
   `docs/omniroute-fork.md` in the Kira repository says.

A migration that upstream adds runs when the new image starts and is **not reversible**: OmniRoute does not
support downgrading its schema (`docs/ops/DATABASE_GUIDE.md`). Back up the data volume before the first start of
a new base.

## Building the image

`.github/workflows/kira-image.yml` builds the image that Kira's gateway runs. It exists only in this fork.

- **A tag builds and pushes.** Pushing a tag `kira-v<upstream>.<n>` runs the token-limit tests and the typecheck,
  then builds the plain image (Dockerfile target `runner-base`, `linux/amd64`) and pushes it to
  `ghcr.io/<owner, lowercased>/omniroute:<tag>`. The tag is the only name pushed: the workflow never writes `latest` or `next`.
- **A `kira-check-*` tag only checks.** It runs the same tests, build and smoke test (the image starts and
  answers `/api/health`) and pushes nothing. Use it before the release tag: `git tag kira-check-<n>` on
  `kira/stable`, then push the tag. GitHub offers a manual run only for a workflow file on the default branch, which
  in this fork is the synced upstream branch, so a tag is how this file is tried from `kira/stable`. Delete a check
  tag when it has done its job.
- **A tag with failing tests publishes nothing.**
- **No build cache.** An image that production runs is built from scratch. The first build of a base takes about an
  hour on a hosted runner.

Tag from `kira/stable` after its checks pass: `git tag -a kira-v3.8.55.1 -m "<upstream commit>"`, then
`git push <fork remote> kira-v3.8.55.1`. The tag message records the upstream commit the base is.

The other workflows in `.github/workflows/` belong to upstream and assume its organisation. In this fork they are
either not triggered by our branch names or fail for lack of upstream's secrets and runners. Do not rely on them.

## Checks before a tag

Run these in the fork, with the Node native runner and the flags that `npm test` uses:

```sh
node --import tsx/esm --import ./open-sse/utils/setupPolyfill.ts --import ./tests/_setup/isolateDataDir.ts \
  --test --test-force-exit \
  tests/unit/token-limit-cache-read-weight.test.ts \
  tests/unit/token-limits.test.ts \
  tests/unit/service-token-limit-counter.test.ts \
  tests/unit/token-limits-per-window.test.ts \
  tests/unit/chatcore-upstream-timeouts.test.ts \
  tests/unit/chatcore-streaming-usage-stats.test.ts \
  tests/unit/chatcore-non-streaming-usage-stats.test.ts \
  tests/unit/key-quota-enforcement-hotpath.test.ts \
  tests/unit/billable-tokens-reasoning-subset.test.ts \
  tests/unit/token-limit-seed-current-request-18898.test.ts
npm run typecheck:core
```

If upstream adds a test for the token-limit counter, add it to this list.

## Adding a patch

Prefer sending a change upstream. Keep a change here only when upstream will not take it or Kira cannot wait.

- One commit for each change, with a message that says what it does and why, and that it is a Kira fork patch.
- New code in new files, and one-line hooks in existing ones. A patch that rewrites an upstream function conflicts
  on every rebase.
- A test that fails without the patch.
- Update this page and `docs/omniroute-fork.md` in the Kira repository.

## Upstream

The weight setting is general and default-off, so it can go upstream as a pull request to
`cheaper-inference/OmniRoute`. When upstream ships it, drop our commit and the fork shrinks back to a mirror.
Track the pull request here once it exists: _not opened yet_.

## Why a fork and not the image

Upstream publishes images (`diegosouzapw/omniroute`, and `cheaperinference/omniroute` for `latest`), but the
patch changes how the counter works, and the gateway enforces the limit. Kira's Hub can only read and set limits;
it cannot see inside the counter. A weight in the Hub would be correct only between its polls.
