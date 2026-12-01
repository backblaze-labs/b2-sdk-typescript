import { spawnSync } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isEntry, releaseTag } from './release-policy-common.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Checks that a release tag is an annotated tag naming itself, and returns the
 * commit it points at. Every lookup after the first is keyed on the resolved
 * object id, so moving the ref mid-check cannot change what is inspected.
 *
 * @param options.repo - Repository to inspect (defaults to this checkout).
 * @param options.tag - Release tag name or `refs/tags/` ref, such as `v1.2.3`.
 * @param options.event - Workflow event `{ ref, sha }` that must match the tag.
 * @param options.run - Process runner with the `spawnSync` signature; a test seam.
 * @returns The normalized tag name and its commit.
 * @throws If the tag is missing, not annotated, misnamed, or does not match the event.
 */
export async function verifyReleaseTag({
  repo = root,
  tag: input,
  event = null,
  run = spawnSync,
} = {}) {
  const tag = releaseTag(input)
  const target = `refs/tags/${tag}`
  const objectResult = run('git', ['rev-parse', '--verify', target], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (objectResult.status !== 0) throw new Error('Release tag does not resolve to an object')
  const object = objectResult.stdout.trim()
  const commitResult = run('git', ['rev-parse', '--verify', `${object}^{commit}`], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (commitResult.status !== 0) throw new Error('Release tag does not resolve to a commit')
  const commit = commitResult.stdout.trim()
  if (!/^[a-f\d]{40,64}$/.test(commit)) throw new Error('Unexpected release tag commit')
  if (event && (event.ref !== target || event.sha !== commit)) {
    throw new Error('Release workflow must run from the requested tag and its inspected commit')
  }
  // Release tags must be annotated with their own name so an annotation cannot
  // be replayed under another release. Signing is intentionally not required.
  const annotation = run('git', ['cat-file', 'tag', object], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (
    annotation.status !== 0 ||
    !annotation.stdout.split('\n\n', 1)[0].split('\n').includes(`tag ${tag}`)
  ) {
    throw new Error('Tag annotation does not match the requested release name')
  }
  return { tag, commit }
}

if (isEntry(import.meta.url)) {
  try {
    const result = await verifyReleaseTag({
      tag: process.argv[2],
      event:
        process.env.GITHUB_ACTIONS === 'true'
          ? { ref: process.env.GITHUB_REF, sha: process.env.GITHUB_SHA }
          : null,
    })
    console.log(`release-tag: ${result.tag}`)
    if (process.env.GITHUB_OUTPUT)
      await appendFile(process.env.GITHUB_OUTPUT, `commit=${result.commit}\n`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
