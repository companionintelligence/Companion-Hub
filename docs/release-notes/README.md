# Release notes

Each production Hub release has its notes here, written before the release: `docs/release-notes/<version>.md`, such as `0.3.28.md` for `v0.3.28`. Merge the file into `dev` first, then start Desktop Release from a `dev` that has it.

The first job of Desktop Release stops a production release that is not a prerelease when the file is missing or empty, before anything builds. The release job puts the file at the top of the GitHub Release, under "What's new". The downloads table comes next. GitHub's list of merged pull requests goes last, folded away. Dev releases and prereleases don't need a file. They use one if it's there.

Check a file the way the release does:

```bash
node scripts/release/release-notes.mjs check v0.3.28
```

## What goes in one

Write for someone who uses the Hub, not for the people who built it. They read it on the GitHub Release and in the Discord post, which is a copy of this file.

- Plain words. Say what changed for them: what they see, what works now that didn't, what they have to do. Leave out code names, file names and pull request numbers. GitHub's list below the downloads already has those.
- Group the lines by area, with a short label above each group (`Updates:`, `Apps:`, `Memory:`, `AI:`), the way the Discord posts have been.
- Put first anything someone has to act on, such as an update they should install by hand.
- Say what was tried on which device where it matters. Say what wasn't tried too. "Tried on a Galaxy Z Fold7 in December 2026. No other phone has been tried." Companion Scan's release notes do this. It saves people guessing.
- Markdown is fine. GitHub shows it as written. Discord shows lists and bold but not tables.
- Discord splits a message over 2,000 characters, so a long release goes out as two posts. Keep the most important lines in the first one.

The Play Store text for the Android app is a separate file, `packages/mobile/play-notes/<version>.txt`, 500 characters at most. Desktop Release asks for it only when the run sends a new phone app.

## Example

```markdown
Install this one by hand if your Hub's computer is off every night. The automatic update waits for the Hub to have run a full day.

Apps:
- Uninstalling an app keeps its data unless you switch on Delete all data
- The store labels apps with no build for this Hub's processor

Phone app:
- Sign-in works again on Android 15. Tried on a Pixel 8 only
```
