// Identifies read calls that target a skill entry file loaded by pi, so out-classify can pass
// skill instructions through unfiltered.

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { SlashCommandInfo } from '@earendil-works/pi-coding-agent'
import { resolveReadPath } from './extractor.ts'

// Synthetic source paths used by pi for built-in or in-memory resources rather than files on disk.
const BUILTIN_PATH_PREFIX = 'builtin:'

// True for synthetic resource paths (e.g. "builtin:read", "<inline:...>"), which never match files.
function isSyntheticPath(path: string): boolean {
  return path.startsWith(BUILTIN_PATH_PREFIX) || path.startsWith('<')
}

// Canonical comparison key for a filesystem path: follows symlinks and normalizes on-disk casing
// via realpathSync.native, falling back to path.resolve if the file cannot be resolved on disk.
// On Windows, lowercases the result because drive letters and paths are case-insensitive.
function canonicalPathKey(filePath: string): string {
  let canonical: string
  try {
    canonical = realpathSync.native(filePath)
  } catch {
    canonical = resolve(filePath)
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

// File paths of all loaded skills reported by pi.getCommands(), excluding synthetic entries.
function loadedSkillFilePaths(commands: readonly SlashCommandInfo[]): string[] {
  const paths: string[] = []
  for (const command of commands) {
    if (command.source !== 'skill') {
      continue
    }
    const skillPath = command.sourceInfo?.path
    if (typeof skillPath === 'string' && skillPath.length > 0 && !isSyntheticPath(skillPath)) {
      paths.push(skillPath)
    }
  }
  return paths
}

// True when a read tool call's path resolves to one of pi's loaded skill entry files (SKILL.md or
// a standalone skill Markdown file).
export function isSkillRead(
  readPath: unknown,
  cwd: string,
  commands: readonly SlashCommandInfo[]
): boolean {
  if (typeof readPath !== 'string' || !readPath.trim()) {
    return false
  }

  const skillPaths = loadedSkillFilePaths(commands)
  if (skillPaths.length === 0) {
    return false
  }

  // Resolve the read argument the same way pi's read tool does (@ prefix, ~, cwd) before comparing.
  const targetKey = canonicalPathKey(resolveReadPath(readPath, cwd))
  return skillPaths.some((skillPath) => canonicalPathKey(skillPath) === targetKey)
}
