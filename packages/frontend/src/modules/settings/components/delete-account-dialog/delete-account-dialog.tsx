import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { openExternal } from '@/lib/helpers/open-external';
import { portalAccountSettingsUrl } from '@/lib/hub-removal-watch';
import { exchangePortalSignIn, OidcCancelledError, signInToPortal } from '@/modules/mobile-connect/oidc';
import {
  AccountDeletionError,
  type BlockingOrganization,
  deleteCompanionAccount,
  readAccountDeletionPreview,
  readPersistedPortalUrl,
} from '@/modules/mobile-connect/portal-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { deletionErrorKey, emailMatches, endSessionOnThisPhone } from './delete-account-flow';

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** Where the flow is. The access token is held here for the length of the flow and never stored. */
type Phase =
  | { name: 'intro'; error?: string }
  | { name: 'signing-in' }
  | { name: 'confirm'; accessToken: string; email: string; error?: string }
  | { name: 'deleting'; accessToken: string; email: string }
  | { name: 'blocked'; organizations: BlockingOrganization[] };

/**
 * Deletes the person's Companion account from this phone. Portal first confirms it is them with a fresh sign-in
 * and shows what blocks the deletion. Nothing is deleted until they type the account's address back.
 */
export function DeleteAccountDialog({ open, onOpenChange }: Props) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>({ name: 'intro' });
  const [typed, setTyped] = useState('');
  const signInRef = useRef<AbortController | null>(null);

  const stopSignIn = useCallback(() => {
    signInRef.current?.abort();
    signInRef.current = null;
  }, []);

  useEffect(() => {
    if (open) return;
    stopSignIn();
    setTyped('');
    setPhase({ name: 'intro' });
  }, [open, stopSignIn]);

  useEffect(() => () => stopSignIn(), [stopSignIn]);

  const startSignIn = async () => {
    stopSignIn();
    const controller = new AbortController();
    signInRef.current = controller;
    const portalUrl = readPersistedPortalUrl();
    setPhase({ name: 'signing-in' });
    try {
      const signIn = await signInToPortal(portalUrl, { signal: controller.signal });
      const { accessToken } = await exchangePortalSignIn(signIn);
      const preview = await readAccountDeletionPreview(accessToken, portalUrl);
      if (controller.signal.aborted) return;
      if (preview.blockingOrganizations.length > 0) {
        setPhase({ name: 'blocked', organizations: preview.blockingOrganizations });
        return;
      }
      if (!preview.email) {
        throw new Error('Companion Portal did not name the account.');
      }
      setTyped('');
      setPhase({ name: 'confirm', accessToken, email: preview.email });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof OidcCancelledError) {
        setPhase({ name: 'intro' });
        return;
      }
      const step = error instanceof AccountDeletionError ? 'preview' : 'sign-in';
      setPhase({ name: 'intro', error: t(deletionErrorKey(error, step)) });
    } finally {
      if (signInRef.current === controller) signInRef.current = null;
    }
  };

  const cancelSignIn = () => {
    stopSignIn();
    setPhase({ name: 'intro' });
  };

  const deleteAccount = async (accessToken: string, email: string) => {
    setPhase({ name: 'deleting', accessToken, email });
    try {
      await deleteCompanionAccount(accessToken, email, readPersistedPortalUrl());
    } catch (error) {
      if (error instanceof AccountDeletionError && error.status === 409) {
        setPhase({ name: 'blocked', organizations: error.blockingOrganizations });
      } else if (error instanceof AccountDeletionError && error.status === 401) {
        setPhase({ name: 'intro', error: t(deletionErrorKey(error, 'delete')) });
      } else {
        setPhase({ name: 'confirm', accessToken, email, error: t(deletionErrorKey(error, 'delete')) });
      }
      return;
    }
    await endSessionOnThisPhone();
  };

  const close = () => onOpenChange(false);
  const deleting = phase.name === 'deleting';

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next || !deleting) onOpenChange(next);
      }}
    >
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{t('SETTINGS_COMPANION_ACCOUNT_DELETE_DIALOG_TITLE')}</DialogTitle>
        </DialogHeader>

        {phase.name === 'intro' ? (
          <>
            <DialogDescription className="space-y-3 py-2">
              <p>{t('SETTINGS_COMPANION_ACCOUNT_DELETE_INTRO')}</p>
              <p>{t('SETTINGS_COMPANION_ACCOUNT_DELETE_HUBS')}</p>
              <p>{t('SETTINGS_COMPANION_ACCOUNT_DELETE_SIGN_IN_FIRST')}</p>
            </DialogDescription>
            {phase.error ? (
              <p role="alert" className="text-sm text-destructive">
                {phase.error}
              </p>
            ) : null}
            <DialogFooter>
              <Button variant="ghost" onClick={close}>
                {t('COMMON_CANCEL')}
              </Button>
              <Button onClick={() => void startSignIn()} data-testid="delete-account-continue-btn">
                {t('COMMON_CONTINUE')}
              </Button>
            </DialogFooter>
          </>
        ) : null}

        {phase.name === 'signing-in' ? (
          <>
            <DialogDescription className="py-2">{t('SETTINGS_COMPANION_ACCOUNT_DELETE_SIGNING_IN')}</DialogDescription>
            <DialogFooter>
              <Button variant="ghost" onClick={cancelSignIn}>
                {t('COMMON_CANCEL')}
              </Button>
            </DialogFooter>
          </>
        ) : null}

        {phase.name === 'confirm' || phase.name === 'deleting' ? (
          <>
            <DialogDescription className="space-y-3 py-2">
              <p>{t('SETTINGS_COMPANION_ACCOUNT_DELETE_CONFIRM_DESC', { email: phase.email })}</p>
            </DialogDescription>
            <div className="space-y-2">
              <label htmlFor="delete-account-email" className="block text-sm font-medium">
                {t('SETTINGS_COMPANION_ACCOUNT_DELETE_CONFIRM_LABEL', { email: phase.email })}
              </label>
              <Input
                id="delete-account-email"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                disabled={deleting}
                data-testid="delete-account-email-input"
              />
            </div>
            {phase.name === 'confirm' && phase.error ? (
              <p role="alert" className="text-sm text-destructive">
                {phase.error}
              </p>
            ) : null}
            <DialogFooter>
              <Button variant="ghost" onClick={close} disabled={deleting}>
                {t('COMMON_CANCEL')}
              </Button>
              <Button
                intent="danger"
                loading={deleting}
                disabled={deleting || !emailMatches(typed, phase.email)}
                onClick={() => void deleteAccount(phase.accessToken, phase.email)}
                data-testid="delete-account-confirm-btn"
              >
                {t('SETTINGS_COMPANION_ACCOUNT_DELETE_BUTTON')}
              </Button>
            </DialogFooter>
          </>
        ) : null}

        {phase.name === 'blocked' ? (
          <>
            <DialogDescription className="space-y-3 py-2">
              <p>{t('SETTINGS_COMPANION_ACCOUNT_DELETE_BLOCKED')}</p>
            </DialogDescription>
            {phase.organizations.length > 0 ? (
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {phase.organizations.map((organization) => (
                  <li key={organization.id}>{organization.name}</li>
                ))}
              </ul>
            ) : null}
            <DialogFooter>
              <Button variant="ghost" onClick={close}>
                {t('COMMON_CLOSE')}
              </Button>
              <Button variant="outline" onClick={() => void openExternal(portalAccountSettingsUrl(readPersistedPortalUrl()))}>
                {t('SETTINGS_COMPANION_ACCOUNT_DELETE_OPEN_PORTAL')}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
