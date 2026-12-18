/**
 * @module
 * Tests skill entry file detection (src/skills.ts): loaded SKILL.md and standalone skill files
 * bypass out-classify, while supporting files in skill directories, unloaded SKILL.md files, and
 * non-skill commands do not.
 *
 * Usage: npm run skills.test
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { SlashCommandInfo } from '@earendil-works/pi-coding-agent'
import { isSkillRead } from '../src/skills.ts'

let root: string
let dirSkillFile: string
let dirSkillReference: string
let standaloneSkillFile: string
let standaloneSiblingFile: string
let unloadedSkillFile: string
let symlinkedSkillFile: string
let symlinkedSkillDir: string

// Builds a minimal SlashCommandInfo entry matching what pi.getCommands() returns.
function command(
  name: string,
  source: SlashCommandInfo['source'],
  filePath: string
): SlashCommandInfo {
  return {
    name,
    source,
    sourceInfo: {
      path: filePath,
      source: 'local',
      scope: 'user',
      origin: 'top-level',
    },
  }
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'out-classify-skills-'))

  const codingDir = join(root, 'skills', 'coding')
  await mkdir(join(codingDir, 'references'), { recursive: true })
  dirSkillFile = join(codingDir, 'SKILL.md')
  dirSkillReference = join(codingDir, 'references', 'formats.md')
  await writeFile(dirSkillFile, '# coding skill\n')
  await writeFile(dirSkillReference, '# reference\n')

  standaloneSkillFile = join(root, 'skills', 'quick-check.md')
  standaloneSiblingFile = join(root, 'skills', 'notes.md')
  await writeFile(standaloneSkillFile, '# quick check\n')
  await writeFile(standaloneSiblingFile, '# unrelated notes\n')

  const unloadedDir = join(root, 'other-repo', 'skill')
  await mkdir(unloadedDir, { recursive: true })
  unloadedSkillFile = join(unloadedDir, 'SKILL.md')
  await writeFile(unloadedSkillFile, '# not loaded by pi\n')

  symlinkedSkillFile = join(root, 'coding-link.md')
  await symlink(dirSkillFile, symlinkedSkillFile)
  symlinkedSkillDir = join(root, 'coding-dir-link')
  await symlink(codingDir, symlinkedSkillDir)
})

after(async () => {
  await rm(root, { recursive: true, force: true })
})

test('matches loaded SKILL.md via absolute, relative, @-prefixed, and ~ paths', () => {
  const commands = [command('skill:coding', 'skill', dirSkillFile)]

  assert.equal(isSkillRead(dirSkillFile, root, commands), true)
  assert.equal(isSkillRead('skills/coding/SKILL.md', root, commands), true)
  assert.equal(isSkillRead('./SKILL.md', join(root, 'skills', 'coding'), commands), true)
  assert.equal(isSkillRead(`@${dirSkillFile}`, root, commands), true)
  assert.equal(isSkillRead('@skills/coding/SKILL.md', root, commands), true)

  // Verify ~ expansion against a temporary HOME without touching the real home directory.
  const previousHome = process.env.HOME
  process.env.HOME = root
  try {
    assert.equal(isSkillRead('~/skills/coding/SKILL.md', '/tmp', commands), true)
    assert.equal(isSkillRead('@~/skills/coding/SKILL.md', '/tmp', commands), true)
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME
    } else {
      process.env.HOME = previousHome
    }
  }
})

test('matches standalone skill files without matching siblings in the same folder', () => {
  const commands = [command('skill:quick-check', 'skill', standaloneSkillFile)]

  assert.equal(isSkillRead(standaloneSkillFile, root, commands), true)
  assert.equal(isSkillRead(standaloneSiblingFile, root, commands), false)
})

test('does not match supporting files inside a directory skill (Option 1 boundary)', () => {
  const commands = [command('skill:coding', 'skill', dirSkillFile)]

  assert.equal(isSkillRead(dirSkillReference, root, commands), false)
})

test('resolves symlinks on either the read path or the loaded skill path', () => {
  const realCommands = [command('skill:coding', 'skill', dirSkillFile)]
  assert.equal(isSkillRead(symlinkedSkillFile, root, realCommands), true)
  assert.equal(isSkillRead(join(symlinkedSkillDir, 'SKILL.md'), root, realCommands), true)

  const linkCommands = [command('skill:coding', 'skill', join(symlinkedSkillDir, 'SKILL.md'))]
  assert.equal(isSkillRead(dirSkillFile, root, linkCommands), true)
})

test('ignores unloaded SKILL.md files, non-skill commands, synthetic paths, and invalid input', () => {
  const commands = [
    command('skill:coding', 'skill', dirSkillFile),
    command('template', 'prompt', unloadedSkillFile),
    command('ext-cmd', 'extension', unloadedSkillFile),
    command('skill:builtin', 'skill', 'builtin:coding'),
    command('skill:inline', 'skill', '<inline:coding>'),
  ]

  assert.equal(isSkillRead(unloadedSkillFile, root, commands), false)
  assert.equal(isSkillRead('builtin:coding', root, commands), false)
  assert.equal(isSkillRead('<inline:coding>', root, commands), false)
  assert.equal(isSkillRead('', root, commands), false)
  assert.equal(isSkillRead('   ', root, commands), false)
  assert.equal(isSkillRead(undefined, root, commands), false)
  assert.equal(isSkillRead(dirSkillFile, root, []), false)
})
