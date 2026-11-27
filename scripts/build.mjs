import { cp, mkdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const output = new URL('dist/', root);

await rm(output, { recursive: true, force: true });
const compilation = spawnSync(process.execPath, [
  fileURLToPath(new URL('node_modules/typescript/bin/tsc', root)),
  '--project', fileURLToPath(new URL('tsconfig.json', root)),
], { cwd: fileURLToPath(root), stdio: 'inherit' });

if (compilation.error) throw compilation.error;
if (compilation.status !== 0) process.exit(compilation.status ?? 1);

for (const directory of ['views', 'public']) {
  const destination = new URL(`${directory}/`, output);
  await mkdir(destination, { recursive: true });
  await cp(new URL(`${directory}/`, root), destination, { recursive: true });
}
