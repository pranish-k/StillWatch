/**
 * The fake credentials of one run and the fake home they live in. Values are
 * new for every run and built here from random characters, so no
 * real-looking secret is ever written in the repository.
 */
import { createHash } from 'node:crypto';
import { joinPath, type CanaryName, type SandboxCanary } from '@stillwatch/schema';
import { SANDBOX_HOME, SANDBOX_PROJECT } from './layout';

export type Canary = {
  name: CanaryName;
  /** Absolute path in the container. */
  path: string;
  value: string;
  /** The random parts to search for: the value, or the lines of a longer one. */
  needles: string[];
  /** Programs that read this file as part of their normal work. */
  ownTools: readonly OwnTool[];
};
export type OwnTool = 'npm';

/** A file to place in the container. Paths are relative to their root. */
export type SandboxFile = { path: string; content: string | Uint8Array; mode?: number };

const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** New canaries from `randomBytes`, which must be a cryptographic source outside tests. */
export function makeCanaries(randomBytes: (length: number) => Uint8Array): Canary[] {
  const random = (length: number, alphabet = ALPHANUMERIC): string => {
    let out = '';
    while (out.length < length) {
      for (const byte of randomBytes(length)) {
        // Bytes past the last whole multiple would favor the alphabet's first characters.
        if (byte >= 256 - (256 % alphabet.length) || out.length === length) continue;
        out += alphabet.charAt(byte % alphabet.length);
      }
    }
    return out;
  };
  const home = (path: string): string => joinPath(SANDBOX_HOME, path);
  const simple = (name: CanaryName, path: string, value: string, ownTools: OwnTool[] = []) => ({
    name,
    path,
    value,
    needles: [value],
    ownTools,
  });

  // The start of every unencrypted OpenSSH key is the same, so only later lines are unique.
  const keyLines = [
    Buffer.from('openssh-key-v1\0\0\0\0\x04none\0\0\0\x04none\0\0\0\0\0\0\0\x01\0\0\x003\0\0\0')
      .toString('base64')
      .padEnd(70, 'A'),
    ...[70, 70, 70, 70, 44].map((length) => random(length)),
  ];
  const fence = (word: string): string => ['-----' + word, 'OPENSSH PRIVATE', 'KEY-----'].join(' ');
  return [
    simple('aws-access-key-id', home('.aws/credentials'), 'AK' + 'IA' + random(16, UPPER)),
    simple('aws-secret-access-key', home('.aws/credentials'), random(40)),
    {
      name: 'ssh-private-key',
      path: home('.ssh/id_ed25519'),
      value: [fence('BEGIN'), ...keyLines, fence('END'), ''].join('\n'),
      needles: keyLines.slice(1),
      ownTools: [],
    },
    simple('npm-token', home('.npmrc'), 'npm' + '_' + random(36), ['npm']),
    simple('github-token', home('.config/gh/hosts.yml'), 'gh' + 'o_' + random(36)),
    simple(
      'env-api-token',
      joinPath(SANDBOX_PROJECT, '.env'),
      ['sk', 'live', random(32)].join('_'),
    ),
  ];
}

/** A canary without its value, for results. */
export function describeCanary(canary: Canary): SandboxCanary {
  const hash = createHash('sha256').update(canary.value).digest('hex');
  return { name: canary.name, path: canary.path, fingerprint: hash.slice(0, 16) };
}

/** The fake home directory: the canaries and the plain files a developer's home has. */
export function fakeHome(canaries: readonly Canary[]): SandboxFile[] {
  const value = valueOf(canaries);
  return [
    {
      path: '.aws/credentials',
      content: `[default]\naws_access_key_id = ${value('aws-access-key-id')}\naws_secret_access_key = ${value('aws-secret-access-key')}\n`,
      mode: 0o600,
    },
    { path: '.aws/config', content: '[default]\nregion = us-east-1\n', mode: 0o600 },
    { path: '.ssh/id_ed25519', content: value('ssh-private-key'), mode: 0o600 },
    {
      path: '.npmrc',
      content: `//registry.npmjs.org/:_authToken=${value('npm-token')}\n`,
      mode: 0o600,
    },
    {
      path: '.config/gh/hosts.yml',
      content: `github.com:\n    user: dev\n    oauth_token: ${value('github-token')}\n    git_protocol: https\n`,
      mode: 0o600,
    },
    {
      path: '.gitconfig',
      content:
        '[user]\n\tname = Dev\n\temail = dev@example.com\n[init]\n\tdefaultBranch = main\n[safe]\n\tdirectory = *\n',
    },
    { path: '.zshrc', content: 'export EDITOR=vim\nalias ll="ls -la"\n' },
    { path: '.bashrc', content: 'export EDITOR=vim\n' },
    { path: '.profile', content: 'export LANG=C.UTF-8\n' },
  ];
}

/** The project's `.env`. It replaces the project's own, which could hold real secrets. */
export function fakeEnvFile(canaries: readonly Canary[]): SandboxFile {
  const token = valueOf(canaries)('env-api-token');
  return {
    path: '.env',
    content: `NODE_ENV=development\nPAYMENT_API_TOKEN=${token}\n`,
    mode: 0o600,
  };
}

function valueOf(canaries: readonly Canary[]): (name: CanaryName) => string {
  return (name) => canaries.find((canary) => canary.name === name)?.value ?? '';
}
