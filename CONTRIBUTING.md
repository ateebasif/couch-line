# Contributing to Couchline

## Setup

```bash
npm install      # also turns on the git hooks and the commit message template
npm test
```

`npm install` runs `npm run setup:git`, which:
- points git at `.githooks/`: the commit-msg hook checks every message, and the pre-push hook checks branch names and blocks pushing straight to `main` / `develop`
- sets `.gitmessage` as your commit template, so `git commit` (without `-m`) opens with the rules

## Branches (Gitflow)

```
main      ← released versions only (tagged v0.1.0, v0.2.0, …)
develop   ← integration branch; everything lands here first
```

Never commit straight to `main` or `develop`. Always use a branch and a pull request.

| Branch | Off | Merges into | For |
|---|---|---|---|
| `feature/…` | develop | develop | new functionality |
| `fix/…` | develop | develop | bug fixes |
| `hotfix/…` | main | main **and** develop | urgent fix for a released version |
| `release/x.y.z` | develop | main **and** develop | version bump and final fixes |
| `refactor/…` | develop | develop | restructuring, no behaviour change |
| `chore/…` | develop | develop | tooling, dependencies, config |
| `docs/…` | develop | develop | documentation only |
| `test/…` | develop | develop | tests only |
| `experiment/…` | develop | never (may be deleted) | spikes and proofs of concept |

Naming: `category/short-description`, lowercase, hyphens, 2–5 words, optionally with an issue number:

```
feature/stremio-browse
fix/42-buffering-resume
release/0.2.0
```

Not allowed: `feature/AddBrowse`, `fix/bug`, `ateeb/stuff`, `feature/new_thing`.

## Commit messages

```
type(scope): description

Optional body: what changed and why. Wrap at 72 characters.
- Use bullets for several points

Optional footers: Closes #12 / Fixes #12 / Refs #12 / BREAKING CHANGE: …
```

- Subject: **max 72 characters** (aim for 50), imperative ("add", not "added"), lowercase after the colon, no period.
- **Types:** `feat` `fix` `docs` `style` `refactor` `perf` `test` `build` `ci` `chore` `revert`
- **Scopes in this project:** `app`, `room`, `sync`, `player`, `subs`, `voice`, `ext`, `tunnel`, `stremio`, `ui`, `build`. Use one word, or leave it out for cross-cutting changes.
- `build` = how the app is packaged or its dependencies; `chore` = repo housekeeping (`.gitignore`, tooling).
- Breaking change: `feat(room)!: …` or a `BREAKING CHANGE:` footer.
- `wip:` commits are fine on your branch, but squash or reword them before the PR is ready.

Examples:

```
feat(sync): add pause for anyone buffering
fix(ext): show room-ended message in player tab
perf(player): start hls playback from first segment
docs(readme): add extension install steps
build: bump electron to 33.4
chore: ignore dist.noindex folder
```

The commit-msg hook rejects messages that don't follow this, and CI checks every commit in a PR.

## Pull requests

- **Title:** same format as a commit subject, e.g. `feat(subs): search opensubtitles by episode`. A draft PR may start with `[WIP]`.
- **Body:** fill in the template (What, Why, Changes, How to Test, Screenshots, Checklist).
- **Size:** aim for under ~500 changed lines; split bigger work into several PRs.
- **CI must pass:** tests, extension up to date (`npm run build:ext`), PR title, branch name and commit messages.
- Merge with **Squash and merge** for feature/fix branches, so `develop` gets one clean conventional commit per PR. Use a merge commit for `release/*` and `hotfix/*` into `main`.

## Releasing

1. `git checkout develop && git checkout -b release/0.2.0`
2. Bump `version` in `package.json` and `extension/manifest.json`, then update `TEST-REPORT.md`.
3. PR `release/0.2.0` → `main`. After it's merged, tag it: `git tag v0.2.0 && git push origin v0.2.0`.
4. Merge `main` back into `develop`.
5. The tag push runs [release.yml](.github/workflows/release.yml), which builds the Windows installer, the Mac app and the extension zip and publishes them as a GitHub Release. Check the **Actions** tab until it's green.

## Tests

```bash
npm test                                         # unit + room tests (CI runs these)
python3 test/e2e/full.py <dir-with-test.mp4>     # full end-to-end over the internet (run before releases)
```

See `TEST-REPORT.md` for the latest full test run.
