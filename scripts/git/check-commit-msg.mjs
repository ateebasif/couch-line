// Checks a commit message against the project's commit style (CONTRIBUTING.md).
//   node scripts/git/check-commit-msg.mjs <file-with-message>   (used by the commit-msg hook)
//   node scripts/git/check-commit-msg.mjs --title "<PR title>"   (used by CI for PR titles)
import fs from 'node:fs';

const TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert'];
const isTitle = process.argv[2] === '--title';
const text = isTitle ? process.argv.slice(3).join(' ') : fs.readFileSync(process.argv[2], 'utf8');
const lines = text.split('\n').filter((l) => !l.startsWith('#'));
const subject = (lines[0] || '').trim();

// Let git's own messages through.
if (/^(Merge|Revert ")/.test(subject) || /^(fixup|squash)! /.test(subject)) process.exit(0);
// Draft PRs may be titled "[WIP] type(scope): …"; wip: commits are allowed on branches.
const s = isTitle ? subject.replace(/^\[WIP\]\s*/, '') : subject;
if (!isTitle && /^wip: \S/.test(s)) process.exit(0);

const errors = [];
const m = s.match(/^([a-z]+)(\(([a-z0-9-]+|[A-Za-z0-9]+)\))?(!)?: (.+)$/);
if (!m) errors.push('Format must be:  type(scope): description   e.g. "fix(sync): resume after buffering"');
else {
  const [, type, , , , desc] = m;
  if (!TYPES.includes(type)) errors.push(`Unknown type "${type}". Use one of: ${TYPES.join(', ')}`);
  if (/^[A-Z]/.test(desc)) errors.push('Start the description with a lowercase letter');
  if (/\.$/.test(desc)) errors.push('No period at the end of the subject');
  if (/^(added|adds|fixed|fixes|updated|updates|changed|changes|removed|removes)\b/i.test(desc)) errors.push('Use the imperative mood: "add", "fix", "update" (not "added"/"adds")');
}
if (subject.length > 72) errors.push(`Subject is ${subject.length} characters; the limit is 72 (aim for 50)`);
if (!isTitle && lines.length > 1 && lines[1].trim() !== '') errors.push('Leave a blank line between the subject and the body');
if (!isTitle) lines.slice(2).forEach((l, i) => { if (l.length > 72 && !/^\S+:\s|https?:\/\//.test(l)) errors.push(`Body line ${i + 3} is longer than 72 characters`); });

if (errors.length) {
  console.error(`\n✖ ${isTitle ? 'PR title' : 'Commit message'} doesn't follow the project style:\n   "${subject}"\n`);
  for (const e of errors) console.error(`   - ${e}`);
  console.error('\n   See CONTRIBUTING.md → Commit messages.\n');
  process.exit(1);
}
