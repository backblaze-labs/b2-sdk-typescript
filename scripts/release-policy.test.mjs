import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

function command(program, args, cwd, options = {}) {
  const result = spawnSync(program, args, { cwd, encoding: 'utf8', timeout: 30_000, ...options })
  assert.equal(result.status, 0, `${program} ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

// Release tags are annotated and unsigned; `lightweight` creates a bare ref instead.
async function tagFixture(t, { lightweight = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'b2-tag-policy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  await mkdir(repo)
  command('git', ['init', '-q'], repo)
  command('git', ['config', 'user.name', 'Fixture Maintainer'], repo)
  command('git', ['config', 'user.email', 'fixture@example.invalid'], repo)
  command('git', ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture'], repo)
  command(
    'git',
    lightweight
      ? ['tag', 'v1.2.3']
      : ['-c', 'tag.gpgsign=false', 'tag', '-a', 'v1.2.3', '-m', 'fixture'],
    repo,
  )
  return { repo, commit: command('git', ['rev-parse', 'HEAD'], repo) }
}

test('an annotated unsigned release tag is accepted', async (t) => {
  const fixture = await tagFixture(t)
  const { verifyReleaseTag } = await import('./verify-release-tag.mjs')
  const result = await verifyReleaseTag({ ...fixture, tag: 'refs/tags/v1.2.3' })
  assert.deepEqual(result, { tag: 'v1.2.3', commit: fixture.commit })
})

test('a lightweight release tag is rejected', async (t) => {
  const fixture = await tagFixture(t, { lightweight: true })
  const { verifyReleaseTag } = await import('./verify-release-tag.mjs')
  await assert.rejects(verifyReleaseTag({ ...fixture, tag: 'v1.2.3' }), /annotation/i)
})

test('tag verification stays bound to the object inspected first', async (t) => {
  const fixture = await tagFixture(t)
  command(
    'git',
    ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'next'],
    fixture.repo,
  )
  command('git', ['-c', 'tag.gpgsign=false', 'tag', '-a', 'v1.2.4', '-m', 'next'], fixture.repo)
  const replacement = command('git', ['rev-parse', 'refs/tags/v1.2.4'], fixture.repo)
  const calls = []
  const run = (program, args, options) => {
    const result = spawnSync(program, args, options)
    calls.push(args)
    // Move the ref right after the initial lookup, before any later one.
    if (calls.length === 1) {
      command('git', ['update-ref', 'refs/tags/v1.2.3', replacement], fixture.repo)
    }
    return result
  }
  const { verifyReleaseTag } = await import('./verify-release-tag.mjs')
  const result = await verifyReleaseTag({ ...fixture, tag: 'v1.2.3', run })
  assert.equal(result.commit, fixture.commit)
  assert.ok(calls.length > 1, 'the verifier must make later lookups')
  for (const args of calls.slice(1)) {
    assert.ok(
      !args.some((arg) => arg.includes('refs/tags/')),
      `later lookup must use the resolved object id: git ${args.join(' ')}`,
    )
  }
})

test('a tag annotation cannot be reused under another release name', async (t) => {
  const fixture = await tagFixture(t)
  const object = command('git', ['rev-parse', 'refs/tags/v1.2.3'], fixture.repo)
  command('git', ['update-ref', 'refs/tags/v1.2.4', object], fixture.repo)
  const { verifyReleaseTag } = await import('./verify-release-tag.mjs')
  await assert.rejects(verifyReleaseTag({ ...fixture, tag: 'v1.2.4' }), /annotation/i)
})

test('a tag that does not exist is rejected', async (t) => {
  const fixture = await tagFixture(t)
  const { verifyReleaseTag } = await import('./verify-release-tag.mjs')
  await assert.rejects(verifyReleaseTag({ ...fixture, tag: 'v9.9.9' }), /does not resolve/)
})

test('the workflow event must match the inspected tag and commit', async (t) => {
  const fixture = await tagFixture(t)
  const { verifyReleaseTag } = await import('./verify-release-tag.mjs')
  const ok = { ref: 'refs/tags/v1.2.3', sha: fixture.commit }
  assert.equal(
    (await verifyReleaseTag({ ...fixture, tag: 'v1.2.3', event: ok })).commit,
    fixture.commit,
  )
  for (const event of [
    { ...ok, ref: 'refs/heads/main' },
    { ...ok, sha: '0'.repeat(40) },
  ]) {
    await assert.rejects(
      verifyReleaseTag({ ...fixture, tag: 'v1.2.3', event }),
      /requested tag and its inspected commit/,
    )
  }
})

test('invalid tag refs are rejected', async (t) => {
  const fixture = await tagFixture(t)
  const { verifyReleaseTag } = await import('./verify-release-tag.mjs')
  await assert.rejects(verifyReleaseTag({ ...fixture, tag: 'refs/heads/main' }), /release tag/i)
})

function apiFixture(overrides = {}) {
  const paths = []
  const api = async (path) => {
    paths.push(path)
    if (path.includes('/code-scanning/alerts?state=open&per_page=100')) return overrides.code ?? []
    if (path.endsWith('/dependabot/alerts?state=open&per_page=100'))
      return overrides.dependencies ?? []
    if (path.endsWith('/secret-scanning/alerts?state=open&per_page=100'))
      return overrides.secrets ?? []
    if (path.includes('/security-advisories?state=')) {
      const state = new URLSearchParams(path.split('?')[1]).get('state')
      return (overrides.advisories ?? []).filter((advisory) => advisory.state === state)
    }
    if (path.endsWith('/milestones?state=all&per_page=100'))
      return overrides.milestones ?? [{ number: 7, title: 'v1.2.3' }]
    if (path.endsWith('/issues?milestone=7&state=open&per_page=100')) return overrides.items ?? []
    throw new Error(`unexpected request ${path}`)
  }
  return { api, paths }
}

test('security gate reads every triage source and allows an empty result', async () => {
  const { checkReleaseSecurity } = await import('./release-security-check.mjs')
  const fixture = apiFixture()
  const result = await checkReleaseSecurity({
    repo: 'example/sdk',
    tag: 'v1.2.3',
    api: fixture.api,
  })
  assert.deepEqual(result.holds, [])
  assert.equal(fixture.paths.length, 5)
  assert.ok(fixture.paths.some((path) => path.includes('ref=refs%2Fheads%2Fmain')))
})

test('security gate explicitly requests unpublished advisory states', async () => {
  const { checkReleaseSecurity } = await import('./release-security-check.mjs')
  const { api, paths } = apiFixture()
  await checkReleaseSecurity({ repo: 'example/sdk', tag: 'v1.2.3', api })
  assert.ok(paths.some((path) => path.includes('security-advisories?state=draft&')))
  assert.ok(paths.some((path) => path.includes('security-advisories?state=triage&')))
})

for (const [name, overrides] of [
  ['code scanning', { code: [{ number: 1 }] }],
  [
    'fixable dependency',
    {
      dependencies: [
        { security_vulnerability: { first_patched_version: { identifier: '1.2.4' } } },
      ],
    },
  ],
  ['secret scanning', { secrets: [{ secret: 'fixture-value-must-not-appear' }] }],
  [
    'draft advisory',
    {
      advisories: [
        {
          ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
          state: 'draft',
          summary: 'fixture-summary-must-not-appear',
        },
      ],
    },
  ],
  ['triage advisory', { advisories: [{ ghsa_id: 'GHSA-xxxx-yyyy-zzzz', state: 'triage' }] }],
]) {
  test(`security gate holds on ${name} without including private details`, async () => {
    const { checkReleaseSecurity } = await import('./release-security-check.mjs')
    const { api } = apiFixture(overrides)
    const result = await checkReleaseSecurity({ repo: 'example/sdk', tag: 'v1.2.3', api })
    assert.ok(result.holds.length > 0)
    assert.ok(
      result.holds.every((hold) => hold.startsWith('HOLD:')),
      JSON.stringify(result.holds),
    )
    assert.ok(!JSON.stringify(result).includes('must-not-appear'))
    assert.ok(!JSON.stringify(result).includes('GHSA-xxxx-yyyy-zzzz'))
  })
}

test('dependency alerts without a fix are reported as notes', async () => {
  const { checkReleaseSecurity } = await import('./release-security-check.mjs')
  const { api } = apiFixture({
    dependencies: [{ security_vulnerability: { first_patched_version: null } }],
  })
  const result = await checkReleaseSecurity({ repo: 'example/sdk', tag: 'v1.2.3', api })
  assert.deepEqual(result.holds, [])
  assert.ok(result.notes.some((note) => /no patched version/i.test(note)))
})

test('unreadable security data is an UNVERIFIED hold', async () => {
  const { checkReleaseSecurity } = await import('./release-security-check.mjs')
  const api = async () => {
    throw new Error('fixture-private-api-body')
  }
  const result = await checkReleaseSecurity({ repo: 'example/sdk', tag: 'v1.2.3', api })
  assert.equal(result.holds.length, 4)
  assert.ok(result.holds.every((hold) => /UNVERIFIED/.test(hold)))
  assert.ok(!JSON.stringify(result).includes('fixture-private-api-body'))
})

test('malformed security responses are holds rather than clear results', async () => {
  const { checkReleaseSecurity } = await import('./release-security-check.mjs')
  const result = await checkReleaseSecurity({
    repo: 'example/sdk',
    tag: 'v1.2.3',
    api: async () => ({}),
  })
  assert.equal(result.holds.length, 4)
  assert.ok(result.holds.every((hold) => hold.startsWith('UNVERIFIED:')))
})

test('private fixed-advisory approval is scoped to the exact release and only draft state', async () => {
  const { checkReleaseSecurity } = await import('./release-security-check.mjs')
  const { api } = apiFixture({ advisories: [{ ghsa_id: 'GHSA-xxxx-yyyy-zzzz', state: 'draft' }] })
  const approval = JSON.stringify({ tag: 'v1.2.3', advisories: ['GHSA-xxxx-yyyy-zzzz'] })
  const result = await checkReleaseSecurity({ repo: 'example/sdk', tag: 'v1.2.3', api, approval })
  assert.deepEqual(result.holds, [])
  await assert.rejects(
    checkReleaseSecurity({ repo: 'example/sdk', tag: 'v1.2.4', api, approval }),
    /approval/i,
  )
  const triage = apiFixture({ advisories: [{ ghsa_id: 'GHSA-xxxx-yyyy-zzzz', state: 'triage' }] })
  const blocked = await checkReleaseSecurity({
    repo: 'example/sdk',
    tag: 'v1.2.3',
    api: triage.api,
    approval,
  })
  assert.ok(blocked.holds.length > 0)
})

test('release milestone must exist and contain no open issues or pull requests', async () => {
  const { checkReleaseMilestone } = await import('./verify-release-milestone.mjs')
  assert.equal(
    (await checkReleaseMilestone({ repo: 'example/sdk', tag: 'v1.2.3', api: apiFixture().api }))
      .number,
    7,
  )
  await assert.rejects(
    checkReleaseMilestone({
      repo: 'example/sdk',
      tag: 'v1.2.3',
      api: apiFixture({ milestones: [] }).api,
    }),
    /milestone/i,
  )
  for (const item of [{ number: 1 }, { number: 2, pull_request: {} }]) {
    await assert.rejects(
      checkReleaseMilestone({
        repo: 'example/sdk',
        tag: 'v1.2.3',
        api: apiFixture({ items: [item] }).api,
      }),
      /open/i,
    )
  }
})

test('milestone API access failures do not pass readiness', async () => {
  const { checkReleaseMilestone } = await import('./verify-release-milestone.mjs')
  await assert.rejects(
    checkReleaseMilestone({
      repo: 'example/sdk',
      tag: 'v1.2.3',
      api: async () => {
        throw new Error('unavailable')
      },
    }),
    /UNVERIFIED/i,
  )
})

test('release milestone requires one exact title rather than a prefix or duplicates', async () => {
  const { checkReleaseMilestone } = await import('./verify-release-milestone.mjs')
  for (const milestones of [
    [{ number: 7, title: 'v1.2.30' }],
    [{ number: 7, title: 'v1.2.3-rc.0' }],
    [
      { number: 7, title: 'v1.2.3' },
      { number: 8, title: 'v1.2.3' },
    ],
  ]) {
    await assert.rejects(
      checkReleaseMilestone({
        repo: 'example/sdk',
        tag: 'v1.2.3',
        api: apiFixture({ milestones }).api,
      }),
      /must exist exactly once/,
    )
  }
})

test('GitHub policy lists include every page and fail on missing API access', async () => {
  const { githubList } = await import('./release-policy-common.mjs')
  const run = (_program, args) => {
    assert.ok(args.includes('--paginate'))
    assert.ok(args.includes('--slurp'))
    return { status: 0, stdout: JSON.stringify([[{ number: 1 }], [{ number: 2 }]]) }
  }
  assert.deepEqual(await githubList('repos/example/sdk/milestones', run), [
    { number: 1 },
    { number: 2 },
  ])
  await assert.rejects(
    githubList('repos/example/sdk/milestones', () => ({
      status: 1,
      stderr: 'private API details',
    })),
    /unavailable/,
  )
})

for (const script of [
  'release-security-check.mjs',
  'verify-release-milestone.mjs',
  'verify-release-tag.mjs',
]) {
  test(`${script} executes through a symlinked checkout path`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'b2-policy-entry-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
    const alias = join(root, 'checkout')
    await symlink(repo, alias, 'junction')
    const result = spawnSync(process.execPath, [join(alias, 'scripts', script), 'invalid-tag'], {
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.equal(result.status, 1, 'the CLI must run and reject the invalid release tag')
    assert.match(result.stderr, /release tag|UNVERIFIED/i)
  })
}

async function tagCliFixture(t) {
  const fixture = await tagFixture(t)
  const source = join(dirname(fileURLToPath(import.meta.url)), '..')
  await mkdir(join(fixture.repo, 'scripts'))
  for (const file of ['verify-release-tag.mjs', 'release-policy-common.mjs']) {
    await copyFile(join(source, 'scripts', file), join(fixture.repo, 'scripts', file))
  }
  const output = join(fixture.repo, 'github-output')
  const env = {
    ...process.env,
    GITHUB_OUTPUT: output,
    GITHUB_ACTIONS: 'true',
    GITHUB_REF: 'refs/tags/v1.2.3',
    GITHUB_SHA: fixture.commit,
  }
  const run = (extraEnv = {}) =>
    spawnSync(process.execPath, [join(fixture.repo, 'scripts/verify-release-tag.mjs'), 'v1.2.3'], {
      cwd: fixture.repo,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...env, ...extraEnv },
    })
  return { ...fixture, output, run }
}

test('tag CLI accepts an unsigned annotated tag and writes the inspected commit output', async (t) => {
  const fixture = await tagCliFixture(t)
  const result = fixture.run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /release-tag: v1\.2\.3/)
  assert.equal(result.stderr, '')
  assert.equal(await readFile(fixture.output, 'utf8'), `commit=${fixture.commit}\n`)
})

test('fixed-advisory approval does not cover another draft advisory', async () => {
  const { checkReleaseSecurity } = await import('./release-security-check.mjs')
  const { api } = apiFixture({
    advisories: [
      { ghsa_id: 'GHSA-aaaa-bbbb-cccc', state: 'draft' },
      { ghsa_id: 'GHSA-dddd-eeee-ffff', state: 'draft' },
    ],
  })
  const result = await checkReleaseSecurity({
    repo: 'example/sdk',
    tag: 'v1.2.3',
    api,
    approval: JSON.stringify({ tag: 'v1.2.3', advisories: ['GHSA-aaaa-bbbb-cccc'] }),
  })
  assert.deepEqual(result.holds, ['HOLD: 1 draft or triage advisories need resolution'])
  assert.deepEqual(result.notes, [
    '1 draft advisories declared fixed for this release; publish them after tagging',
  ])
})

for (const [name, advisories] of [
  ['an invalid advisory ID', ['not-an-advisory']],
  ['a non-array advisory list', 'GHSA-aaaa-bbbb-cccc'],
]) {
  test(`fixed-advisory approval rejects ${name}`, async () => {
    const { checkReleaseSecurity } = await import('./release-security-check.mjs')
    await assert.rejects(
      checkReleaseSecurity({
        repo: 'example/sdk',
        tag: 'v1.2.3',
        api: apiFixture().api,
        approval: JSON.stringify({ tag: 'v1.2.3', advisories }),
      }),
      /Private security approval must name this exact release tag and advisory IDs/,
    )
  })
}

test('security gate queries the explicitly configured default branch', async () => {
  const { checkReleaseSecurity } = await import('./release-security-check.mjs')
  const { api, paths } = apiFixture()
  const result = await checkReleaseSecurity({
    repo: 'example/sdk',
    tag: 'v1.2.3',
    api,
    defaultBranch: 'release/default',
  })
  assert.deepEqual(result.holds, [])
  assert.deepEqual(
    paths.filter((path) => path.includes('/code-scanning/')),
    [
      'repos/example/sdk/code-scanning/alerts?state=open&per_page=100&ref=refs%2Fheads%2Frelease%2Fdefault',
    ],
  )
})

test('malformed milestone readiness data is an UNVERIFIED rejection', async () => {
  const { checkReleaseMilestone } = await import('./verify-release-milestone.mjs')
  await assert.rejects(
    checkReleaseMilestone({
      repo: 'example/sdk',
      tag: 'v1.2.3',
      api: apiFixture({ items: {} }).api,
    }),
    /UNVERIFIED: release milestone readiness could not be checked/,
  )
})

for (const [name, env] of [
  ['a branch dispatch', { GITHUB_REF: 'refs/heads/main' }],
  ['another tag dispatch', { GITHUB_REF: 'refs/tags/v1.2.4' }],
  ['another event commit', { GITHUB_SHA: '0'.repeat(40) }],
  ['a missing event commit', { GITHUB_SHA: '' }],
]) {
  test(`tag CLI rejects ${name} before emitting an artifact commit`, async (t) => {
    const fixture = await tagCliFixture(t)
    const result = fixture.run(env)
    assert.equal(result.status, 1, 'the tag must match both the workflow ref and event commit')
    assert.match(result.stderr, /workflow must run from the requested tag and its inspected commit/)
    await assert.rejects(readFile(fixture.output), { code: 'ENOENT' })
  })
}

test('non-array milestone records are an UNVERIFIED rejection', async () => {
  const { checkReleaseMilestone } = await import('./verify-release-milestone.mjs')
  await assert.rejects(
    checkReleaseMilestone({
      repo: 'example/sdk',
      tag: 'v1.2.3',
      api: apiFixture({ milestones: {} }).api,
    }),
    /UNVERIFIED: release milestone could not be read/,
  )
})

test('milestone issue-list API errors are an UNVERIFIED rejection', async () => {
  const { checkReleaseMilestone } = await import('./verify-release-milestone.mjs')
  const fixture = apiFixture()
  await assert.rejects(
    checkReleaseMilestone({
      repo: 'example/sdk',
      tag: 'v1.2.3',
      api: async (path) => {
        if (path.includes('/issues?')) throw new Error('fixture issue-list failure')
        return fixture.api(path)
      },
    }),
    /UNVERIFIED: release milestone readiness could not be checked/,
  )
})

for (const [name, blocked] of [
  ['clear', false],
  ['held', true],
]) {
  test(`security CLI exits ${blocked ? 1 : 0} for ${name} triage`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'b2-security-cli-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const preload = join(root, 'github-fixture.mjs')
    await writeFile(
      preload,
      `import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
const original = childProcess.spawnSync
childProcess.spawnSync = (program, args, options) => {
  if (program !== 'gh') return original(program, args, options)
  const alerts = ${blocked} && args.at(-1).includes('/code-scanning/') ? [{ number: 1 }] : []
  return { status: 0, stdout: JSON.stringify([alerts]), stderr: '' }
}
syncBuiltinESMExports()
`,
    )
    const script = join(dirname(fileURLToPath(import.meta.url)), 'release-security-check.mjs')
    const env = { ...process.env, GITHUB_DEFAULT_BRANCH: 'main' }
    delete env.RELEASE_SECURITY_APPROVAL
    const result = spawnSync(
      process.execPath,
      ['--import', preload, script, 'v1.2.3', 'example/sdk'],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env,
      },
    )
    assert.equal(result.status, blocked ? 1 : 0, result.stderr)
    if (blocked) {
      assert.match(result.stderr, /HOLD: 1 code-scanning alerts are open on the default branch/)
      assert.doesNotMatch(result.stdout, /triage gate passed/)
    } else {
      assert.match(result.stdout, /release-security: triage gate passed/)
      assert.equal(result.stderr, '')
    }
  })
}

test('release tag parsing accepts full release names and rejects other refs', async () => {
  const { releaseTag } = await import('./release-policy-common.mjs')
  for (const [input, expected] of [
    ['v0.0.0', 'v0.0.0'],
    ['refs/tags/v1.2.3', 'v1.2.3'],
    ['v1.2.3-rc.1+build.2', 'v1.2.3-rc.1+build.2'],
  ]) {
    assert.equal(releaseTag(input), expected)
  }
  for (const input of ['', '1.2.3', 'v1.2', 'v01.2.3', 'refs/heads/v1.2.3', 'v1.2.3\n', '--help']) {
    assert.throws(() => releaseTag(input), /A release tag such as v1.2.3 is required/)
  }
})

const releaseCommit = 'a'.repeat(40)
const liveHead = 'b'.repeat(40)

// GitHub API fixture: integration.yml runs plus the compare endpoint, which
// says whether a run's head contains the release commit and is on main.
function liveRunsApi(runs, { contains = true, onMain = true, seen = [] } = {}) {
  return async (path) => {
    seen.push(path)
    if (path.startsWith('repos/example/sdk/actions/workflows/integration.yml/runs?'))
      return { total_count: runs.length, workflow_runs: runs }
    const compare = /^repos\/example\/sdk\/compare\/([^.]+)\.\.\.([0-9a-f]{40})$/.exec(path)
    if (compare?.[1] === releaseCommit) return { status: contains ? 'ahead' : 'diverged' }
    if (compare?.[1] === 'main') return { status: onMain ? 'behind' : 'diverged' }
    throw new Error(`unexpected request ${path}`)
  }
}

const liveNow = Date.parse('2026-11-27T12:00:00Z')
const liveRun = (overrides = {}) => ({
  id: 1,
  event: 'schedule',
  head_branch: 'main',
  head_sha: liveHead,
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-11-23T06:00:00Z',
  html_url: 'https://github.com/example/sdk/actions/runs/1',
  ...overrides,
})
const check = async (runs, options = {}) => {
  const { checkLiveB2Run } = await import('./verify-live-b2-run.mjs')
  return checkLiveB2Run({
    repo: 'example/sdk',
    commit: releaseCommit,
    now: liveNow,
    api: liveRunsApi(runs, options),
  })
}

test('release requires the latest live B2 run on main to be green, recent and include the release', async () => {
  const seen = []
  const run = await check([liveRun()], { seen })
  assert.equal(run.id, 1)
  assert.match(seen[0], /[?&]branch=main\b/)
  assert.match(seen[0], /[?&]status=completed\b/)
  assert.ok(seen.includes(`repos/example/sdk/compare/${releaseCommit}...${liveHead}`))
  assert.ok(seen.includes(`repos/example/sdk/compare/main...${liveHead}`))
  // The run may be on the release commit itself.
  assert.equal((await check([liveRun({ head_sha: releaseCommit })])).id, 1)

  // A manual dispatch counts as evidence, as does a pre-#467 push run on main.
  for (const event of ['workflow_dispatch', 'push']) {
    assert.equal((await check([liveRun({ event })])).event, event)
  }
})

test('a failed, stale or missing live B2 run blocks the release', async () => {
  const cases = [
    [
      [liveRun({ id: 2, conclusion: 'failure', created_at: '2026-11-26T06:00:00Z' }), liveRun()],
      /failure/,
    ],
    [[liveRun({ created_at: '2026-11-18T06:00:00Z' })], /older than 8 days/],
    [[], /no completed/i],
    // Runs from pull requests or other branches are not release evidence.
    [[liveRun({ event: 'pull_request' })], /no completed/i],
    [[liveRun({ head_branch: 'feature' })], /no completed/i],
  ]
  for (const [runs, message] of cases) await assert.rejects(check(runs), message)
})

test('a green live B2 run that predates the release commit blocks the release', async () => {
  // Monday's run is green at A; a wire change merges as B on Tuesday; a tag at
  // B on Wednesday must not ship on Monday's evidence.
  await assert.rejects(check([liveRun()], { contains: false }), /does not include/)
})

test('a green run whose commit is not on main blocks the release', async () => {
  // For example a dispatch on a tag named `main` that points elsewhere.
  await assert.rejects(check([liveRun()], { onMain: false }), /not on main/)
})

test('the release commit must be a full commit SHA', async () => {
  const { checkLiveB2Run } = await import('./verify-live-b2-run.mjs')
  for (const commit of [undefined, '', 'main', 'abc123', `${releaseCommit}x`]) {
    await assert.rejects(
      checkLiveB2Run({ repo: 'example/sdk', commit, now: liveNow, api: liveRunsApi([liveRun()]) }),
      /commit SHA/,
    )
  }
})

test('a cancelled newer live B2 run does not hide the latest real result', async () => {
  const cancelled = liveRun({ id: 3, conclusion: 'cancelled', created_at: '2026-11-26T06:00:00Z' })
  assert.equal((await check([cancelled, liveRun()])).id, 1)
  await assert.rejects(check([cancelled, liveRun({ conclusion: 'failure' })]), /failure/)
})

test('live B2 run API failures do not pass the release', async () => {
  const { checkLiveB2Run } = await import('./verify-live-b2-run.mjs')
  const runsOnly = liveRunsApi([liveRun()])
  for (const api of [
    async () => {
      throw new Error('unavailable')
    },
    async () => ({ message: 'Not Found' }),
    // The runs are readable but the compare endpoint is not.
    async (path) => (path.includes('/compare/') ? { message: 'Not Found' } : runsOnly(path)),
  ]) {
    await assert.rejects(
      checkLiveB2Run({ repo: 'example/sdk', commit: releaseCommit, now: liveNow, api }),
      /UNVERIFIED/,
    )
  }
})
