/**
 * Vitest `setupFiles` entry for the API unit lane. Installs the no-network guard
 * (AECI-2073). The logic and the opt-out live in `network-guard.ts`.
 */

import { afterEach } from 'vitest';

import { guardedFetch, takeBlockedHosts } from './network-guard';

globalThis.fetch = guardedFetch;

afterEach(() => {
  const hosts = takeBlockedHosts();
  // A blocked call fails the test here too, because the code under test may catch the
  // rejected fetch and carry on.
  if (hosts.length > 0) {
    const unique = [...new Set(hosts)].join(', ');
    throw new Error(
      `This test tried to make a real network call to ${unique} (AECI-2073). ` +
        `Stub fetch, or the module that calls it, at the boundary. ` +
        `See docs/UNIT_TESTING_GUIDE.md "Mocking rules".`,
    );
  }
});
