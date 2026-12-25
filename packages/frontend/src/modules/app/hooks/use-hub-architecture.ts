import { useAppContext } from '@/context/app-context';

/** The processor this Hub runs on, or `undefined` until the Hub has said: the app context fills in `amd64` meanwhile. */
export function useHubArchitecture(): string | undefined {
  const { architecture, isLoading, loadFailed } = useAppContext();
  return isLoading || loadFailed ? undefined : architecture;
}
