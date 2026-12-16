import { readFileSync, writeFileSync } from 'fs';

// Single source of truth: package.json version. Everything that shows a
// version is updated together so releases never drift apart:
// package.json, src/version.ts, Android versionName/versionCode,
// README heading, and the service-worker cache name.
const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const write = (p, s) => writeFileSync(new URL(p, root), s);

const pkg = JSON.parse(read('package.json'));
const [major, minor, patch] = String(pkg.version || '1.0.0').split('.').map(Number);
const next = `${major}.${minor}.${(patch || 0) + 1}`;
pkg.version = next;
write('package.json', JSON.stringify(pkg, null, 2) + '\n');
write('src/version.ts', `export const APP_VERSION = '${next}';\n`);

let gradle = read('android/app/build.gradle');
gradle = gradle.replace(/versionName "[^"]+"/, `versionName "${next}"`);
gradle = gradle.replace(/versionCode (\d+)/, (_, n) => `versionCode ${Number(n) + 1}`);
write('android/app/build.gradle', gradle);

write('README.md', read('README.md').replace(/VoidChat v\d+\.\d+\.\d+/, `VoidChat v${next}`));

// Cache name carries the full version so every release busts old caches.
write('public/sw.js', read('public/sw.js').replace(
  /const CACHE_NAME = 'voidchat-[^']+';/,
  `const CACHE_NAME = 'voidchat-${next}';`,
));
console.log(`Version updated to v${next} (package, version.ts, Android, README, SW cache)`);
