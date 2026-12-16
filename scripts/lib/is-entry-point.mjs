/**
 * Symlink-safe "am I the entry point" check for repo scripts (AECI-2274).
 *
 * A script that is also imported by its test runs its `main()` only when Node
 * started it. The usual check compares `import.meta.url` with `process.argv[1]`.
 * Node resolves symlinks in the first and not in the second, so through a
 * symlinked folder (macOS `/tmp`, a symlinked checkout) the two never match.
 * The script then does nothing and exits 0. For a lint gate that is a false pass.
 * The `file://${process.argv[1]}` form also breaks on a path with a space, since
 * the URL side is percent-encoded and the string side is not.
 *
 * This helper compares the real path of both sides. AECI-2273 fixed the same
 * fault in `apps/web/scripts/build-third-party-notices.mjs` first.
 *
 * Use:
 *
 *   import { isEntryPoint } from '../scripts/lib/is-entry-point.mjs';
 *   if (isEntryPoint(import.meta.url)) main();
 */

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * True when the module at `moduleUrl` is the script Node was started with.
 *
 * @param {string} moduleUrl the caller's `import.meta.url`
 * @param {string | undefined} [argv1] the started script path; defaults to `process.argv[1]`
 * @returns {boolean}
 */
export function isEntryPoint(moduleUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argv1);
  } catch {
    // A path that does not resolve (`node -e`, a deleted file) is not this module.
    return false;
  }
}
