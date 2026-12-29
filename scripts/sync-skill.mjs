#!/usr/bin/env node
// Copies SKILL.md into skills/xread/SKILL.md and bin/xread.mjs so both
// Agent Skills discovery paths and offline `xread skill install` stay identical.
// Usage: node scripts/sync-skill.mjs [--check]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillPath = path.join(root, 'SKILL.md');
const nestedSkillPath = path.join(root, 'skills', 'xread', 'SKILL.md');
const binPath = path.join(root, 'bin', 'xread.mjs');
const BEGIN = '// --- BEGIN SKILL.md';
const END = '// --- END SKILL.md ---';

const skill = fs.readFileSync(skillPath, 'utf8');
const source = fs.readFileSync(binPath, 'utf8');
const start = source.indexOf(BEGIN);
const stop = source.indexOf(END);
if (start < 0 || stop < start) throw new Error('SKILL.md markers not found in bin/xread.mjs');
const headerEnd = source.indexOf('\n', start) + 1;
const lines = skill.split('\n').map((line) => `  ${JSON.stringify(line)},`);
const block = `export const SKILL_MD = [\n${lines.join('\n')}\n].join('\\n');\n`;
const next = source.slice(0, headerEnd) + block + source.slice(stop);
const nestedCurrent = fs.existsSync(nestedSkillPath) ? fs.readFileSync(nestedSkillPath, 'utf8') : null;

if (process.argv.includes('--check')) {
  let dirty = false;
  if (next !== source) {
    console.error('bin/xread.mjs is out of sync with SKILL.md. Run: npm run sync-skill');
    dirty = true;
  }
  if (nestedCurrent !== skill) {
    console.error('skills/xread/SKILL.md is out of sync with SKILL.md. Run: npm run sync-skill');
    dirty = true;
  }
  if (dirty) process.exit(1);
  console.log('SKILL.md is in sync.');
} else {
  let changed = false;
  if (next !== source) {
    fs.writeFileSync(binPath, next);
    changed = true;
  }
  if (nestedCurrent !== skill) {
    fs.mkdirSync(path.dirname(nestedSkillPath), { recursive: true });
    fs.writeFileSync(nestedSkillPath, skill);
    changed = true;
  }
  console.log(changed ? 'Synced SKILL.md into skills/xread/SKILL.md and bin/xread.mjs' : 'Already in sync.');
}
