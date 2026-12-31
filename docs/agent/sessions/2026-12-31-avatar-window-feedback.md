# Avatar window feedback

December 31, 2026 · [Session worksheet](2026-12-31-avatar-window.md)

The backend translation parity test caught the missing labels in `en.json` after the initial `en-US.json` edit. Both files now carry the same keys. The [app action tests](../../../packages/frontend/src/modules/app/containers/app-actions/app-actions.test.tsx) check the requested window features. The browser check verified the opener and referrer at the destination.
