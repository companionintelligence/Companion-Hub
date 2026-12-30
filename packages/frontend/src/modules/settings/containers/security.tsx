import { Key, Lock, User } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Input } from '@/components/ui/Input';
import { useRegistrationStatus } from '@/lib/hooks/use-registration-status';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { ChangePasswordForm } from '../components/change-password-form/change-password-form';
import { ChangeUsernameForm } from '../components/change-username-form/change-username-form';
import { OtpForm } from '../components/otp-form/otp-form';
import { ApiKeysContainer } from './api-keys';
import { DidLinksCard } from '../components/did-links-card';
import { OperatorsList } from '../components/operators-list/operators-list';

/** `manageHub`: whether this person may manage the Hub's API keys, an owner's or admin's (`useHubAccess`). */
export const SecurityContainer = (props: { totpEnabled: boolean; username?: string; manageHub?: boolean }) => {
  const { totpEnabled, username, manageHub = true } = props;
  const { t } = useTranslation();
  const { data: registration } = useRegistrationStatus();
  // Only a Hub that says it is unpaired offers a change. A paired one refuses it (`AuthService.changeUsername`).
  const canChangeUsername = registration?.phase === 'unregistered';

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <User className="h-5 w-5 shrink-0 text-muted-foreground" />
            <CardTitle className="text-xl">{t(canChangeUsername ? 'COMMON_CHANGE_USERNAME' : 'COMMON_USERNAME')}</CardTitle>
          </div>
          <CardDescription>
            {t(canChangeUsername ? 'SETTINGS_SECURITY_CHANGE_USERNAME_SUBTITLE' : 'SETTINGS_SECURITY_USERNAME_FROM_PORTAL')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {canChangeUsername ? (
            <ChangeUsernameForm username={username} />
          ) : (
            <Input disabled type="email" value={username ?? ''} aria-label={t('COMMON_USERNAME')} />
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Key className="h-5 w-5 shrink-0 text-muted-foreground" />
            <CardTitle className="text-xl">{t('COMMON_CHANGE_PASSWORD')}</CardTitle>
          </div>
          <CardDescription>{t('SETTINGS_SECURITY_CHANGE_PASSWORD_SUBTITLE')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ChangePasswordForm />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Lock className="h-5 w-5 shrink-0 text-muted-foreground" />
            <CardTitle className="text-xl">{t('COMMON_TWO_FACTOR_AUTHENTICATION')}</CardTitle>
          </div>
          <CardDescription>
            {t('SETTINGS_SECURITY_2FA_SUBTITLE')}
            <br />
            {t('SETTINGS_SECURITY_2FA_SUBTITLE_2')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <OtpForm totpEnabled={totpEnabled} />
        </CardContent>
      </Card>

      <OperatorsList />

      <DidLinksCard />

      {/* Hub-wide API keys (agents + apps). Renders its own Card; moved here from the MCP tab. */}
      {manageHub && <ApiKeysContainer />}
    </div>
  );
};
