import { useQuery } from '@tanstack/react-query';
import { getStatusOptions } from '@/api-client/@tanstack/react-query.gen';
import { POLLING } from '@/lib/polling-budget';
import type { RegistrationStatus } from '@/lib/registration-status';

/**
 * @param options.pollMs ask this often whatever the phase. A page anyone can open, such as `/login`, asks
 * gently: every visitor's browser would otherwise ask the Hub every few seconds.
 */
export const useRegistrationStatus = (options: { pollMs?: number } = {}) => {
  return useQuery({
    ...getStatusOptions(),
    select: (data) => data as RegistrationStatus,
    refetchInterval: (query) => {
      if (options.pollMs !== undefined) {
        return options.pollMs;
      }
      const status = query.state.data as RegistrationStatus | undefined;
      return status?.phase === 'locally_ready' ? 30_000 : POLLING.REGISTRATION_MS;
    },
    retry: 2,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 5000),
  });
};
