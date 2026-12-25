/** The user documentation. Every link the Hub shows to it takes its address from this file. */
export const DOCS_URL = 'https://docs.ci.computer';

/**
 * The page that says where to get help. The desktop app can't import this file, so its tray menu
 * (`tray.rs`) and its startup page (`bootstrap/index.html`) spell the address out again;
 * `docs-links.test.ts` fails when one of them differs.
 */
export const GETTING_HELP_URL = `${DOCS_URL}/docs/troubleshooting/getting-help`;
