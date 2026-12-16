/**
 * No-network guard for the API unit lane (AECI-2073).
 *
 * `setup-network-guard.ts` installs `guardedFetch` as `globalThis.fetch` before every spec
 * file. Any `fetch` to a host that is not this machine rejects with an error naming the
 * host, and the test fails in `afterEach` even when the code under test swallows the
 * error (the PostHog forward and the data-quality job's Algolia checks both catch and carry on).
 *
 * A test that stubs fetch (`vi.stubGlobal('fetch', ...)`, `vi.spyOn(globalThis, 'fetch')
 * .mockImplementation(...)`) replaces the guard for that test, as before. A spy with no
 * implementation calls through to the guard, so it is blocked too.
 *
 * The opt-out is `allowRealNetworkForThisTest()`. It lasts until the end of the current
 * test. No spec uses it today: a test that needs a real third party belongs in the
 * integration lane (`vitest.integration.config.ts`). `docs/UNIT_TESTING_GUIDE.md` states
 * the rule.
 */

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

const realFetch: typeof fetch = globalThis.fetch.bind(globalThis);

let allowRealNetwork = false;
const blockedHosts: string[] = [];

function urlOf(input: RequestInfo | URL): URL | null {
  const raw =
    typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
  try {
    return new URL(raw);
  } catch {
    // A relative URL has no host to reach. Let the real fetch reject it as it would anyway.
    return null;
  }
}

/** True when the URL stays on this machine. */
export function isLocalUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return LOCAL_HOSTNAMES.has(host) || host.endsWith('.localhost');
}

export const guardedFetch: typeof fetch = (input, init) => {
  const url = urlOf(input);
  if (url === null || allowRealNetwork || isLocalUrl(url)) {
    return realFetch(input, init);
  }
  blockedHosts.push(url.host);
  return Promise.reject(
    new Error(
      `Blocked a real network call to ${url.host} in an API unit test (AECI-2073). ` +
        `Stub fetch, or the module that calls it, at the boundary. ` +
        `See docs/UNIT_TESTING_GUIDE.md "Mocking rules".`,
    ),
  );
};

/** Lets the current test reach real hosts. Reset after every test. Prefer the integration lane. */
export function allowRealNetworkForThisTest(): void {
  allowRealNetwork = true;
}

/** Called from `afterEach`: clears the opt-out and returns the hosts blocked during the test. */
export function takeBlockedHosts(): string[] {
  allowRealNetwork = false;
  return blockedHosts.splice(0, blockedHosts.length);
}
