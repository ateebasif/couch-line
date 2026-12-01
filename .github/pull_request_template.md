<!--
Title: type(scope): short description   (max 72 chars, imperative, lowercase, no period)
e.g.   feat(sync): add pause for anyone buffering
Draft? Open as a GitHub Draft and prefix the title with [WIP].
-->

## What

<!-- One or two sentences: what does this PR do? -->

## Why

<!-- The motivation. Link the issue: Closes #n / Fixes #n / Refs #n -->

## Changes

<!-- What a reviewer needs to understand, grouped by area (app, room, extension, …). Not a commit log. -->

-

## How to Test

<!-- Exact steps. Say whether you tested over a real invite link (tunnel), with the extension, on Windows. -->

1.
2.
3.

## Screenshots / Recordings

<!-- Required for any visible change (app window, extension popup/panel/player tab). Delete if not applicable. -->

## Checklist

- [ ] Self-reviewed the diff
- [ ] No debug logs, test-only code or commented-out code left in
- [ ] `npm test` passes
- [ ] Ran `npm run build:ext` if `src/renderer/` changed (CI checks the extension is up to date)
- [ ] Tested the affected flow end to end (app ↔ app, app ↔ extension, over a real invite link where relevant)
- [ ] README / TEST-REPORT / BACKLOG updated if behaviour changed
- [ ] Breaking changes documented (`!` in the title, `BREAKING CHANGE:` footer)
