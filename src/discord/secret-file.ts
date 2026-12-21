import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export function secretPath(input: string): string {
  if (
    !process.getuid ||
    (!isAbsolute(input) && !input.startsWith('~/')) ||
    /[\p{Cc}\p{Cf}]/u.test(input) ||
    /\/(?:\.{0,2})$/.test(input) ||
    input.split('/').includes('..')
  )
    throw new Error('Invalid path');
  const path = input.startsWith('~/') ? join(homedir(), input.slice(2)) : resolve(input);
  // macOS system aliases are symlinks in the read-only root.
  return process.platform === 'darwin' && /^\/(tmp|var|etc)\//.test(path)
    ? `/private${path}`
    : path;
}

export function inspectTarget(path: string): string | undefined {
  let parent = '/';
  for (const part of dirname(path).split('/').filter(Boolean)) {
    parent = join(parent, part);
    if (!lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent, { mode: 0o700 });
    const dir = lstatSync(parent);
    if (
      !dir.isDirectory() ||
      (dir.uid !== 0 && dir.uid !== process.getuid!()) ||
      (dir.mode & 0o022 && !(dir.mode & 0o1000))
    )
      throw new Error('Unsafe directory');
  }
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Unsafe target');
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

export function writeSecret(path: string, value: string, expected?: string): void {
  if (inspectTarget(path) !== expected) throw new Error('Target changed');
  // Replace rather than truncate: existing readers and hard links must not
  // gain access. Only an empty inode may exist under the temporary name.
  const fresh = expected ? join(dirname(path), `.secret-${randomUUID()}`) : path;
  const fd = openSync(fresh, 'wx', 0o600);
  let installed = !expected;
  try {
    fchmodSync(fd, 0o600);
    if (expected) {
      if (inspectTarget(path) !== expected) throw new Error('Target changed');
      renameSync(fresh, path);
      installed = true;
    }
    writeFileSync(fd, value, 'utf8');
  } finally {
    closeSync(fd);
    if (!installed) unlinkSync(fresh);
  }
}
