// Build the chat page into web/build/ (deployed by `cd web && npx wrangler pages deploy`):
// copies web/public/* and compiles web/src/app.ts -> web/build/app.js with tsc.
//   npm run web:build
import { cp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = path.join(root, 'web');

export async function buildWeb(): Promise<string> {
  const out = path.join(web, 'build');
  await rm(out, { recursive: true, force: true });
  await cp(path.join(web, 'public'), out, { recursive: true });
  execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', path.join(web, 'tsconfig.json')], { stdio: 'inherit' });
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`Chat page built at ${await buildWeb()}`);
}
