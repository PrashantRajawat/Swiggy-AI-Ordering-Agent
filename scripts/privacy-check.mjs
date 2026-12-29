import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

// Report filenames/categories only; never print credentials or account values.
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const forbidden = /(^|\/)(?:\.env(?:\..*)?|\.envrc|\.DS_Store|Thumbs\.db|Desktop\.ini|(?:credentials|secrets|tokens|cookies|storageState).*\.json|[^/]+\.(?:db(?:-.*)?|sqlite3?(?:-.*)?|pem|key|p12|pfx|keystore|bak|backup|har|trace|log))$|(^|\/)(?:\.swiggy-browser-profile|\.auth|\.agents|\.codex|\.claude|\.gstack|\.aws|\.ssh|backups|exports|screenshots|test-results|playwright-report|docs|notes|plans)\//i;
const privateFile = file => (forbidden.test(file) && file !== '.env.example') || (/\.mdx?$/i.test(file) && file !== 'README.md');
const credential = /sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{30,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const personalPath = /\/Users\/[^/\s<>]+\/|[A-Z]:\\Users\\[^\\\s<>]+\\/i;
const findings = new Set();
function inspect(file, text) {
  if (text.includes('\0')) return;
  if (credential.test(text)) findings.add(`${file}: possible credential`);
  if (personalPath.test(text)) findings.add(`${file}: personal absolute path`);
  if (file === '.env.example' && text.split(/\r?\n/).some(line => /^(?:OPENAI_API_KEY|SWIGGY_MCP_ACCESS_TOKEN|SWIGGY_MCP_CLIENT_ID)\s*=\s*\S/.test(line))) findings.add(`${file}: credential template must contain empty credential fields`);
}
let checked = 0;
if (process.argv.includes('--history')) {
  const commits = git('rev-list', '--all').trim().split('\n').filter(Boolean);
  const blobs = new Map();
  for (const commit of commits) {
    for (const entry of git('ls-tree', '-rz', '--full-tree', commit).split('\0').filter(Boolean)) {
      const tab = entry.indexOf('\t');
      const [, type, sha] = entry.slice(0, tab).split(' ');
      const file = entry.slice(tab + 1);
      if (privateFile(file)) findings.add(`${file}: private/local file exists in history`);
      if (type === 'blob') blobs.set(sha, file);
    }
    const identities = git('show', '-s', '--format=%ae%n%ce', commit).trim().split('\n');
    if (identities.some(email => !email.endsWith('@users.noreply.github.com') && !['noreply@github.com', 'contributors@crave.invalid'].includes(email))) findings.add('commit metadata: non-public author/committer email exists in history');
    inspect('commit message', git('show', '-s', '--format=%B', commit));
  }
  for (const [sha, file] of blobs) { inspect(file, git('cat-file', 'blob', sha)); checked++; }
} else {
  const files = git('ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  for (const file of files) {
    if (privateFile(file)) findings.add(`${file}: private/local file would be shared`);
    try { if (statSync(file).size <= 2_000_000) inspect(file, readFileSync(file, 'utf8')); } catch { /* Deleted files do not have working-tree contents. */ }
    checked++;
  }
}
if (findings.size) {
  for (const finding of findings) console.error(finding);
  console.error('Privacy check failed. Ignoring a file does not remove it from the Git index or older commits.');
  process.exitCode = 1;
} else console.log(`Privacy check passed: ${checked} ${process.argv.includes('--history') ? 'historical blobs' : 'shareable files'} checked. No detected private files, credential patterns or personal paths. Pattern checks cannot prove the absence of all personal data.`);
