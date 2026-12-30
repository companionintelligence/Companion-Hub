import { render, screen } from '@/tests/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { registration } = vi.hoisted(() => ({ registration: { phase: 'publicly_ready' as string | undefined } }));
vi.mock('@/lib/hooks/use-registration-status', () => ({
  useRegistrationStatus: () => ({ data: registration.phase ? { phase: registration.phase } : undefined }),
}));

vi.mock('../../components/change-username-form/change-username-form', () => ({ ChangeUsernameForm: () => <div>Username form</div> }));
vi.mock('../../components/change-password-form/change-password-form', () => ({ ChangePasswordForm: () => <div>Password form</div> }));
vi.mock('../../components/otp-form/otp-form', () => ({ OtpForm: () => <div>Two-factor form</div> }));
vi.mock('../../components/operators-list/operators-list', () => ({ OperatorsList: () => <div>Operators</div> }));
vi.mock('../api-keys', () => ({ ApiKeysContainer: () => <div>API keys</div> }));

import { SecurityContainer } from '../security';

describe('SecurityContainer', () => {
  beforeEach(() => {
    registration.phase = 'publicly_ready';
  });

  it('shows a person on a paired Hub their username without a way to change it', () => {
    render(<SecurityContainer totpEnabled={false} username="member@example.com" />);

    expect(screen.getByDisplayValue('member@example.com')).toBeDisabled();
    expect(screen.queryByText('Username form')).not.toBeInTheDocument();
  });

  it.each([undefined, 'starting'])('offers no change while the Hub has not said whether it is paired (%s)', (phase) => {
    registration.phase = phase;
    render(<SecurityContainer totpEnabled={false} username="member@example.com" />);

    expect(screen.queryByText('Username form')).not.toBeInTheDocument();
  });

  it('keeps the change on an unpaired Hub', () => {
    registration.phase = 'unregistered';
    render(<SecurityContainer totpEnabled={false} username="owner@example.com" />);

    expect(screen.getByText('Username form')).toBeInTheDocument();
  });

  it("shows an owner or admin the Hub's API keys", () => {
    render(<SecurityContainer totpEnabled={false} username="owner@example.com" manageHub />);

    expect(screen.getByText('API keys')).toBeInTheDocument();
  });

  // The Hub's API keys are an owner's or admin's to create, change and revoke.
  it('shows a member their own account and the operators, without the API keys', () => {
    render(<SecurityContainer totpEnabled={false} username="member@example.com" manageHub={false} />);

    expect(screen.getByDisplayValue('member@example.com')).toBeInTheDocument();
    expect(screen.getByText('Password form')).toBeInTheDocument();
    expect(screen.getByText('Two-factor form')).toBeInTheDocument();
    expect(screen.getByText('Operators')).toBeInTheDocument();
    expect(screen.queryByText('API keys')).not.toBeInTheDocument();
    expect(screen.queryByTestId('did-links-card')).not.toBeInTheDocument();
  });
});
