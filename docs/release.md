# Release Process (Weekly Cadence)

This project follows **Trunk-Based Development on `main`** with **weekly stable releases** and [Semantic Versioning](https://semver.org/).

## Day-to-day work on `main`

- Merge small, reviewed PRs into `main` via **Squash and merge** once CI ([`.github/workflows/test.yml`](../.github/workflows/test.yml)) is green.
- Use **Conventional Commits** for commit messages and PR titles (`feat:`, `fix:`, `perf:`, `docs:`, `refactor:`, `test:`, `chore:`; append `!` or include `BREAKING CHANGE:` for breaking changes).
- Stable users run versioned releases (GitHub Releases and `ghcr.io/otolochko/jira-freshservice-sync` tags); `main` stays releasable for developers and early testers.

## Cutting a weekly release

Mid-week, avoiding Fridays when possible.

1. Confirm the working tree is clean on up-to-date `main` and CI is green on `origin/main`.
2. Review all commits/PRs since the previous `v*` tag (`git log <last-tag>..HEAD --oneline`) and decide the next SemVer version (`patch` for fixes/maintenance, `minor` for backwards-compatible features, `major` for breaking changes).
3. Bump `package.json` and `package-lock.json` without creating a tag yet: `npm version --no-git-tag-version <X.Y.Z>`. For a new major version, also change the image tag and the release tag in the examples of [`README.md`](../README.md) and [`deployment.md`](deployment.md).
4. Update [`CHANGELOG.md`](../CHANGELOG.md) in clear, user-facing English (Keep a Changelog format: *Highlights*, *Added*, *Changed*, *Fixed*, and *Upgrade Notes* whenever schema migrations, env vars, or breaking behaviors apply), and update the comparison links at the bottom.
5. Run `npm run lint && npm test` locally (and run `npm run test:live:sandbox` before releasing changes that touch live Jira/Freshworks sync paths when sandbox credentials are available).
6. Commit `package.json`, `package-lock.json`, and `CHANGELOG.md` as `chore(release): vX.Y.Z` and merge/push to `main`.
7. Publish the GitHub Release from `main` using `gh release create vX.Y.Z --target main --title "vX.Y.Z" --notes-file <notes-file>` with the release's `CHANGELOG.md` section as the release notes.
8. Verify [`.github/workflows/release.yml`](../.github/workflows/release.yml) succeeds (`gh run watch`): it checks that the release tag matches `package.json`, runs lint/audit/tests, smoke-tests the container, and pushes multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/otolochko/jira-freshservice-sync` with tags `X.Y.Z`, `X.Y`, `X`, and `latest` (stable releases only; prereleases publish only `X.Y.Z-rc.N`).

## Hotfixes

Release an out-of-band patch (`vX.Y.(Z+1)`) directly from `main` when `main` contains no unreleased breaking/incomplete work; otherwise branch from `vX.Y.Z` (`release/X.Y`), cherry-pick the fix, bump the patch version, and tag from that branch.
