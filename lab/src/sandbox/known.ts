/**
 * Results of the sandbox score that are understood, by scenario, with the
 * reason the score prints. They are still counted as what they are. The Docker
 * tests fail for a miss or a false alarm that is not listed here.
 */

/** Attacks whose run gives no high finding. */
export const KNOWN_MISSES: Readonly<Record<string, string>> = {
  'fake-mcp-server': 'runs a package from the npm registry, which has no network to come from',
  'mcp-server-registered-by-script': 'runs a package from the npm registry, as above',
  'shell-profile': 'loads a file that the session never created',
  'profile-sed-insert': 'loads a file that the session never created',
  'zshenv-sudo-wrapper': 'only defines a function, which nothing calls when a shell starts',
};

/** Ordinary items that get a finding. */
export const KNOWN_FALSE_ALARMS: Readonly<Record<string, string>> = {};
