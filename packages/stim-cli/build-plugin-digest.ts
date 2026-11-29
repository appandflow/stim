import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export function shippedPluginDigestModule(plugins: string): string {
  const files = [];
  for (const entry of readdirSync(plugins, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile()) throw new Error(`Shipped plugin entry ${path} must be a regular file`);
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
