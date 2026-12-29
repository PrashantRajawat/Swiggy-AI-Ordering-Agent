import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

// Inspect exactly the current index plus untracked, non-ignored candidates.
// Findings report filenames/categories only; never print credential values.
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const forbidden = /(^|\/)(?:\.env(?:\..*)?|\.envrc|\.DS_Store|Thumbs\.db|Desktop\.ini|(?:credentials|secrets|tokens|cookies|storageState).*\.json|[^/]+\.(?:db(?:-.*)?|sqlite3?(?:-.*)?|pem|key|p12|pfx|keystore|bak|backup|har|trace|log))$|(^|\/)(?:\.swiggy-browser-profile|\.auth|\.agents|\.codex|\.claude|\.gstack|\.aws|\.ssh|backups|exports|screenshots|test-results|playwright-report|docs|notes|plans)\//i;
const credential = /sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{30,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const personalPath = /\/Users\/[^/\s<>]+\/|[A-Z]:\\Users\\[^\\\s<>]+\\/i;
const findings = [];
for (const file of files) {
  if ((forbidden.test(file) && file !== '.env.example') || (/\.mdx?$/i.test(file) && file !== 'README.md')) findings.push([file, 'private/local file would be shared']);
  let text;
  try { if (statSync(file).size > 2_000_000) continue; text = readFileSync(file, 'utf8'); } catch { continue; }
  if (text.includes('\0')) continue;
  if (credential.test(text)) findings.push([file, 'possible credential']);
  if (personalPath.test(text)) findings.push([file, 'personal absolute path']);
  if (file === '.env.example' && text.split(/\r?\n/).some(line => /^(?:OPENAI_API_KEY|SWIGGY_MCP_ACCESS_TOKEN|SWIGGY_MCP_CLIENT_ID)\s*=\s*\S/.test(line))) findings.push([file, 'credential template must contain empty credential fields']);
}
if (findings.length) {
  for (const [file, reason] of findings) console.error(`${file}: ${reason}`);
  console.error('Privacy check failed. Ignoring a file does not remove it from the Git index or older commits.');
  process.exitCode = 1;
} else console.log(`Privacy check passed: ${files.length} shareable files checked. No detected private files, credential patterns or personal paths. Review changes before pushing; pattern checks cannot prove the absence of all personal data.`);
