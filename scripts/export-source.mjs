import { execFileSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

execFileSync(process.execPath, ['scripts/privacy-check.mjs'], { stdio: 'inherit' });
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const destination = await mkdtemp(path.join(tmpdir(), 'crave-source-'));
let count = 0;
for (const file of files) {
  const source = path.resolve(file);
  const relative = path.relative(process.cwd(), source);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Export path is outside the repository.');
  const stat = await lstat(source);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Export accepts regular source files only.');
  const target = path.join(destination, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await cp(source, target, { errorOnExist: true, force: false });
  count++;
}
console.log(`Exported ${count} reviewed source files to ${destination}`);
console.log('This folder contains no Git history, local credentials, databases, browser sessions or ignored documentation. Review it, then archive this folder for distribution.');
