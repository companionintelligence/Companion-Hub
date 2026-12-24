/** Why the desktop app's own Portal sign-in failed (desktop-portal-sign-in.ts). */
export class DesktopSignInError extends Error {
  readonly status: number | null;
  /**
   * The Hub's own sentence for why it refused the sign-in, as a translation key (one of
   * `HUB_WORDED_SIGN_IN_REFUSALS`). Null for every other failure.
   */
  readonly messageKey: string | null;
  /** The Portal sign-in worked and this Hub then turned it down. */
  readonly refusedByHub: boolean;

  constructor(message: string, status: number | null = null, messageKey: string | null = null, refusedByHub = false) {
    super(message);
    this.name = 'DesktopSignInError';
    this.status = status;
    this.messageKey = messageKey;
    this.refusedByHub = refusedByHub;
  }
}
