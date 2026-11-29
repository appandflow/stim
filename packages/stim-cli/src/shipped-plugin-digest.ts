import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export function shippedPluginDigestModule(plugins: string): string {
  if (!lstatSync(plugins).isDirectory()) throw new Error(`Shipped plugin root ${plugins} must be a real directory`);
  const files = [];
  for (const entry of readdirSync(plugins, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile()) throw new Error(`Shipped plugin entry ${path} must be a regular file`);
    if (process.platform !== 'win32' && (lstatSync(path).mode & 0o111) !== 0)
      throw new Error(`Shipped plugin entry ${path} must be non-executable`);
    files.push(relative(plugins, path).split(sep).join('/'));
  }
  const digest = createHash('sha256');
  for (const file of files.toSorted()) {
    const content = createHash('sha256')
      .update(readFileSync(join(plugins, file)))
      .digest('hex');
    digest.update(`${file}\0${content}`);
  }
  return `export default '${digest.digest('hex')}';\n`;
}

export function verifyShippedPluginDigest(dist: string): void {
  if (
    readFileSync(join(dist, 'shipped-plugins-digest.mjs'), 'utf8') !== shippedPluginDigestModule(join(dist, 'plugins'))
  )
    throw new Error('Shipped plugin digest does not match the installed files.');
}
