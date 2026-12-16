import { readFileSync, writeFileSync } from 'fs';

const pkgPath = new URL('../package.json', import.meta.url);
const verPath = new URL('../src/version.ts', import.meta.url);

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const [major, minor, patch] = String(pkg.version || '1.0.0').split('.').map(Number);
const next = `${major}.${minor}.${(patch || 0) + 1}`;
pkg.version = next;
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
writeFileSync(verPath, `export const APP_VERSION = '${next}';\n`);
console.log(`Version updated to v${next}`);
