// Checks a branch name against the Gitflow naming rules (CONTRIBUTING.md).
//   node scripts/git/check-branch.mjs [branch]   (defaults to the current branch)
import { execSync } from 'node:child_process';

const branch = process.argv[2] || execSync('git rev-parse --abbrev-ref HEAD').toString().trim();
const PROTECTED = ['main', 'develop'];
if (PROTECTED.includes(branch) || branch === 'HEAD') process.exit(0);

const ok = /^(feature|fix|hotfix|refactor|chore|docs|test|experiment)\/(\d+-)?[a-z0-9]+(-[a-z0-9]+){0,5}$/.test(branch)
  || /^release\/\d+\.\d+\.\d+(-[a-z0-9.]+)?$/.test(branch);
if (!ok) {
  console.error(`\n✖ Branch name "${branch}" doesn't follow the naming rules.`);
  console.error('   Use category/short-description, lowercase with hyphens, 2–5 words, e.g.');
  console.error('   feature/stremio-browse   fix/42-buffering-resume   release/0.2.0');
  console.error('   Categories: feature, fix, hotfix, release, refactor, chore, docs, test, experiment');
  console.error('   See CONTRIBUTING.md → Branches.\n');
  process.exit(1);
}
