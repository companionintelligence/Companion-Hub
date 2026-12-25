import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/fixtures';
import { testUser } from './helpers/constants';
import { clearDatabase, seedOrganization } from './helpers/db';

/** Sign in as the paired Hub's first admin, who goes on to the onboarding wizard. */
async function signInToSetup(page: Page) {
  await page.goto('/login');

  await page.getByPlaceholder('you@example.com').fill(testUser.email);
  await page.getByPlaceholder('Enter your password').fill(testUser.password);
  await page.getByRole('button', { name: 'Login' }).click();

  await expect(page.getByRole('heading', { name: 'Set up Companion Hub' })).toBeVisible({ timeout: 15000 });
}

/** Go through setup to its last screen. No AI engine runs here, so the AI part is skipped. */
async function goToInstallScreen(page: Page) {
  await page.route('**/api/inference/onboarding-profile*', (route) => route.abort());
  await signInToSetup(page);
  await page.getByRole('button', { name: 'Skip AI setup' }).click();
  await page.getByTestId('finish-setup-btn').click();
  await expect(page.getByRole('heading', { name: 'May this Hub send crash reports?' })).toBeVisible({ timeout: 15000 });
}

/** Finish setup, and return the settings the Hub then holds. */
async function finishSetup(page: Page) {
  const appContext = page.waitForResponse((response) => response.url().endsWith('/api/app-context') && response.ok());
  await page.getByTestId('install-continue-btn').click();
  await expect(page).toHaveURL(/\/home/, { timeout: 15000 });
  return (await (await appContext).json()).userSettings;
}

test.describe('First-Time User Experience', () => {
  test.beforeEach(async () => {
    await clearDatabase();
    await seedOrganization();
  });

  // A paired Hub with no admin opens on sign-in, with the CI Account button (#2061).
  test('should show sign-in on first access', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/login/, { timeout: 15000 });
    await expect(page.getByRole('heading', { name: /Login to your local admin account/i })).toBeVisible();
    await expect(page.getByText('Sign in using your CI Account')).toBeVisible();
  });

  test('should open onboarding after the first sign-in', async ({ page }) => {
    await signInToSetup(page);
  });

  // A saved answer cannot be taken back to none, so the walk without one comes first.
  test('should finish setup and save nothing when the question about crash reports is left open', async ({ page }) => {
    await goToInstallScreen(page);
    await expect(page.getByRole('button', { name: 'Yes', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByRole('button', { name: 'No', exact: true })).toHaveAttribute('aria-pressed', 'false');

    expect(await finishSetup(page)).not.toHaveProperty('allowErrorMonitoring');
  });

  test('should save an answer about crash reports during setup', async ({ page }) => {
    await goToInstallScreen(page);
    await page.getByRole('button', { name: 'No', exact: true }).click();
    await expect(page.getByText('Saved. This Hub sends no crash reports.')).toBeVisible();

    expect(await finishSetup(page)).toHaveProperty('allowErrorMonitoring', false);
  });
});
