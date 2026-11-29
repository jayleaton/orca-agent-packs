#!/usr/bin/env node
/**
 * Release script for orca-agent-packs.
 *
 * Orca's `orca plugin install owner/repo` expects `orca-plugin.json` at the repo root,
 * so releases are published from the `release` branch produced by `git subtree split --prefix=plugin`
 * and tagged `vX.Y.Z`.
 *
 * Usage:
 *   node scripts/release.mjs <version> [--dry-run] [--no-push]
 *
 * Examples:
 *   node scripts/release.mjs 0.1.1
 *   node scripts/release.mjs v0.1.2 --dry-run
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    ...opts
  })?.trim() ?? ''
}

function fail(msg) {
  console.error(`Error: ${msg}`)
  process.exit(1)
}

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const noPush = args.includes('--no-push')
const positional = args.filter((a) => !a.startsWith('-'))

if (positional.length !== 1) {
  fail('Usage: node scripts/release.mjs <version> [--dry-run] [--no-push]')
}

const rawVersion = positional[0].trim().replace(/^v/i, '')
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(rawVersion)) {
  fail(`Invalid semantic version "${positional[0]}". Expected X.Y.Z (for example: 0.1.1).`)
}
const tag = `v${rawVersion}`
const repoRoot = run('git', ['rev-parse', '--show-toplevel'])
const manifestPath = resolve(repoRoot, 'plugin', 'orca-plugin.json')

const currentBranch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
if (currentBranch !== 'main') {
  fail(`Releases must be cut from "main" (currently on "${currentBranch}").`)
}

const dirty = run('git', ['status', '--porcelain'])
if (dirty) {
  fail('Working tree has uncommitted changes. Commit or stash them before releasing.')
}

const existingLocalTag = run('git', ['tag', '-l', tag])
if (existingLocalTag === tag) {
  fail(`Tag ${tag} already exists locally.`)
}

if (!noPush) {
  try {
    const remoteTag = run('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`])
    if (remoteTag) {
      fail(`Tag ${tag} already exists on origin.`)
    }
  } catch (err) {
    fail(`Could not query origin tags: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const manifestRaw = readFileSync(manifestPath, 'utf8')
const manifest = JSON.parse(manifestRaw)
const needsVersionBump = manifest.version !== rawVersion

console.log(`Preparing release ${tag} (manifest version: ${manifest.version} -> ${rawVersion})${dryRun ? ' [DRY RUN]' : ''}`)

if (dryRun) {
  console.log('[dry-run] Would bump plugin/orca-plugin.json version (if needed), validate plugin/, split plugin/ -> release, tag ' + tag + ', and push.')
  process.exit(0)
}

if (needsVersionBump) {
  manifest.version = rawVersion
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  try {
    run('orca', ['plugin', 'validate', 'plugin'], { cwd: repoRoot, inherit: true })
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') {
      console.warn('Warning: `orca` CLI not found in PATH; skipped `orca plugin validate plugin`.')
    } else {
      throw err
    }
  }
  run('git', ['add', 'plugin/orca-plugin.json'], { cwd: repoRoot })
  run('git', ['commit', '-m', `release: ${tag}`], { cwd: repoRoot, inherit: true })
  if (!noPush) {
    run('git', ['push', 'origin', 'main'], { cwd: repoRoot, inherit: true })
  }
} else {
  try {
    run('orca', ['plugin', 'validate', 'plugin'], { cwd: repoRoot, inherit: true })
  } catch (err) {
    if (!(err && typeof err === 'object' && err.code === 'ENOENT')) {
      throw err
    }
  }
}

console.log('Splitting plugin/ subtree onto release branch...')
const splitSha = run('git', ['subtree', 'split', '--prefix=plugin', 'HEAD'], { cwd: repoRoot })
if (!splitSha) {
  fail('git subtree split returned an empty commit SHA.')
}

run('git', ['branch', '-f', 'release', splitSha], { cwd: repoRoot })
run('git', ['tag', '-a', tag, splitSha, '-m', `Agent Packs ${tag}`], { cwd: repoRoot })
console.log(`Updated branch "release" -> ${splitSha} and created annotated tag ${tag}.`)

if (!noPush) {
  run('git', ['push', 'origin', 'release', `refs/tags/${tag}`], { cwd: repoRoot, inherit: true })
  console.log(`\nPublished ${tag} (${splitSha.slice(0, 7)}) to origin.`)
  console.log(`Verify clean install: orca plugin install jayleaton/orca-agent-packs`)
} else {
  console.log(`\nCreated local release branch and tag ${tag} (--no-push set).`)
}
