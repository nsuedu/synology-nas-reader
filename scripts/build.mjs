import { copyFile, readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const output = 'build/synology-nas-reader';
const [projectLicense, hashesLicense] = await Promise.all([
  readFile('LICENSE', 'utf8'),
  readFile('node_modules/@noble/hashes/LICENSE', 'utf8'),
]);

await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  external: ['obsidian'],
  platform: 'browser',
  format: 'cjs',
  target: 'es2020',
  outfile: output + '/main.js',
  banner: { js: '/*!\n' + projectLicense.trim() + '\n\n@noble/hashes\n' + hashesLicense.trim() + '\n*/' },
});
await copyFile('manifest.json', output + '/manifest.json');
