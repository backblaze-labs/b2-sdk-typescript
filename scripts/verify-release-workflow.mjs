#!/usr/bin/env node
// Verify release workflow trust-boundary invariants. Keep this dependency-free
// so the artifact-producing release job does not install another verifier-only
// parser before packing the npm tarball.

import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const attwVersion = '0.18.3'

const forbiddenDirectDependencies = ['@arethetypeswrong/cli', '@arethetypeswrong/core']
const forbiddenLockPackages = [
  '@andrewbranch/untar.js@',
  '@arethetypeswrong/cli@',
  '@arethetypeswrong/core@',
  '@braidai/lang@',
  '@loaderkit/resolve@',
  '@sindresorhus/is@',
  'ansi-escapes@7.3.0',
  'ansi-regex@5.0.1',
  'ansi-styles@4.3.0',
  'any-promise@',
  'chalk@4.1.2',
  'char-regex@',
  'cjs-module-lexer@1.4.3',
  'cli-highlight@',
  'cli-table3@',
  'cliui@7.0.4',
  'color-convert@2.0.1',
  'color-name@1.1.4',
  'commander@10.0.1',
  'emoji-regex@8.0.0',
  'emojilib@',
  'environment@',
  'fflate@0.8.3',
  'get-caller-file@',
  'highlight.js@',
  'marked-terminal@',
  'marked@9.1.6',
  'typescript@5.6.1-rc',
  'validate-npm-package-name@',
  'wrap-ansi@7.0.0',
  'y18n@5.0.8',
  'yargs-parser@20.2.9',
  'yargs@16.2.2',
]

const dynamicPackageExecution =
  /\b(?:npx|pnpm\s+(?:dlx|exec)|npm\s+exec|yarn\s+(?:dlx|exec)|bunx|bun\s+x)\b/
const dependencyInstall = /\b(?:pnpm|npm|yarn|bun)\s+(?:install|i|ci)\b/
const packageScriptRun = /\b(?:pnpm|npm|yarn|bun)\s+run\b/
const checkedOutRepositoryScript = /\b(?:node|bun)\s+(?:\.\/)?scripts\//

async function read(rel) {
  return await fs.readFile(join(repo, rel), 'utf8')
}

function extractJobs(workflow) {
  const jobsSectionMatch = /^jobs:\s*\n/m.exec(workflow)
  if (jobsSectionMatch === null) return { hasJobsSection: false, jobs: [] }

  const jobLines = workflow.slice(jobsSectionMatch.index + jobsSectionMatch[0].length).split('\n')
  const starts = []
  for (const [index, line] of jobLines.entries()) {
    const match = /^ {2}([A-Za-z0-9_-]+):$/.exec(line)
    if (match) starts.push({ index, name: match[1] })
  }

  return {
    hasJobsSection: true,
    jobs: starts.map((start, index) => {
      const end = starts[index + 1]?.index ?? jobLines.length
      return {
        body: jobLines.slice(start.index, end).join('\n'),
        name: start.name,
      }
    }),
  }
}

function includesInOrder(haystack, first, second) {
  const firstIndex = haystack.indexOf(first)
  const secondIndex = haystack.indexOf(second)
  return firstIndex !== -1 && secondIndex !== -1 && firstIndex < secondIndex
}

function hasLockPackage(lockfile, packageKey) {
  return lockfile.includes(`  ${packageKey}`) || lockfile.includes(`  '${packageKey}`)
}

function executableLines(body) {
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
}

function stripYamlLineComment(line) {
  return line.replace(/\s+#.*$/, '').trimEnd()
}

function hasOidcWritePermission(body) {
  const lines = body.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^ {4}permissions:\s*$/.test(stripYamlLineComment(lines[index]))) continue

    for (let childIndex = index + 1; childIndex < lines.length; childIndex += 1) {
      const line = stripYamlLineComment(lines[childIndex])
      if (line.trim() === '') continue
      if (/^ {4}\S/.test(line)) break
      if (/^ {6}id-token:\s*write\s*$/.test(line)) return true
    }
  }

  return false
}

function rejectOidcJobHazards(jobName, body, errors) {
  if (/actions\/checkout@/.test(body)) {
    errors.push(
      `release.yml ${jobName} job must not checkout repository code with id-token: write.`,
    )
  }
  if (dependencyInstall.test(body)) {
    errors.push(`release.yml ${jobName} job must not install dependencies with id-token: write.`)
  }
  if (checkedOutRepositoryScript.test(body)) {
    errors.push(
      `release.yml ${jobName} job must not execute checked-out repository scripts with id-token: write.`,
    )
  }
  if (dynamicPackageExecution.test(body)) {
    errors.push(
      `release.yml ${jobName} job must not run dynamic package execution with id-token: write.`,
    )
  }
  if (packageScriptRun.test(body)) {
    errors.push(`release.yml ${jobName} job must not run package scripts with id-token: write.`)
  }

  const publishLines = executableLines(body).filter((line) => /\bnpm\s+publish\b/.test(line))
  if (publishLines.length === 0) {
    errors.push(`release.yml ${jobName} job must publish the prebuilt tarball.`)
    return
  }

  for (const line of publishLines) {
    if (
      !line.includes('npm publish "$TARBALL"') &&
      !line.includes("npm publish '$TARBALL'") &&
      !line.includes('npm publish $TARBALL')
    ) {
      errors.push(`release.yml ${jobName} job must publish the downloaded tarball: ${line}`)
    }
  }

  if (!/find\s+\.release\b[\s\S]*-name\s+['"]\*\.tgz['"]/.test(body)) {
    errors.push(`release.yml ${jobName} job must resolve a .release/*.tgz artifact.`)
  }
}

function rejectUnsealedArtifactHazards(jobName, body, errors) {
  const artifactSealIndex = body.indexOf('actions/upload-artifact@')
  if (artifactSealIndex === -1) return

  if (body.includes('path: .release/*') && !/include-hidden-files:\s*true/.test(body)) {
    errors.push(
      `release.yml ${jobName} job uploads from hidden .release/ and must set include-hidden-files: true.`,
    )
  }

  const beforeSeal = body.slice(0, artifactSealIndex)
  if (dynamicPackageExecution.test(beforeSeal)) {
    errors.push(
      `release.yml ${jobName} job must not run dynamic package execution before uploading an artifact.`,
    )
  }
}

function rejectInstallScripts(jobName, body, errors) {
  for (const line of executableLines(body)) {
    if (dependencyInstall.test(line) && !line.includes('--ignore-scripts')) {
      errors.push(`release.yml ${jobName} dependency install must use --ignore-scripts.`)
    }
  }
}

/** @type {string[]} */
const errors = []

const pkg = JSON.parse(await read('package.json'))
const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}

if (scripts['build:release'] !== 'node scripts/build-release-artifact.mjs') {
  errors.push('package.json build:release must run scripts/build-release-artifact.mjs.')
}
if (scripts['verify:release-channel'] !== 'node scripts/verify-release-channel.mjs') {
  errors.push('package.json verify:release-channel must run scripts/verify-release-channel.mjs.')
}
if (typeof scripts.prepublishOnly !== 'string') {
  errors.push('package.json must define a prepublishOnly release gate.')
} else {
  if (/\bB2_SDK_RELEASE_CHANNEL=published\b/.test(scripts.prepublishOnly)) {
    errors.push('package.json prepublishOnly must not use POSIX-only inline env assignment.')
  }
  if (
    !includesInOrder(
      scripts.prepublishOnly,
      'pnpm run build:release',
      'pnpm run verify:release-channel -- --published',
    )
  ) {
    errors.push('package.json prepublishOnly must verify the release channel after build:release.')
  }
}

for (const section of [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]) {
  const deps = pkg[section]
  if (!deps || typeof deps !== 'object') continue

  for (const dependencyName of forbiddenDirectDependencies) {
    if (Object.hasOwn(deps, dependencyName)) {
      errors.push(
        `package.json ${section} must not include ${dependencyName}; release build installs project dependencies before packing.`,
      )
    }
  }
}

const lockfile = await read('pnpm-lock.yaml')
for (const packageKey of forbiddenLockPackages) {
  if (hasLockPackage(lockfile, packageKey)) {
    errors.push(
      `pnpm-lock.yaml must not include ${packageKey}; attw runs only through the isolated pinned npx analysis job.`,
    )
  }
}

const workflow = (await read('.github/workflows/release.yml')).replace(/\r\n?/g, '\n')
const { hasJobsSection, jobs } = extractJobs(workflow)
if (!hasJobsSection) errors.push('release workflow does not define a jobs section.')

if (
  !hasOidcWritePermission(`  publish:
    permissions:
      contents: read
      id-token: write # OIDC token for npm trusted publishing
    steps: []`)
) {
  errors.push('release workflow OIDC permission detector must accept inline id-token comments.')
}

const buildJob = jobs.find((job) => job.name === 'build')?.body ?? ''
const packageTypeJob = jobs.find((job) => job.name === 'package-type-analysis')?.body ?? ''
const publishJob = jobs.find((job) => job.name === 'publish')?.body ?? ''
const githubReleaseJob = jobs.find((job) => job.name === 'github-release')?.body ?? ''
const releasePolicyJob = jobs.find((job) => job.name === 'release-policy')?.body ?? ''
const securityJob = jobs.find((job) => job.name === 'security')?.body ?? ''

if (buildJob === '') errors.push('release.yml must define a build job.')
if (packageTypeJob === '') errors.push('release.yml must define a package-type-analysis job.')
if (publishJob === '') errors.push('release.yml must define a publish job.')
if (githubReleaseJob === '') errors.push('release.yml must define a github-release job.')
if (releasePolicyJob === '') errors.push('release.yml must define a release-policy job.')
if (securityJob === '') errors.push('release.yml must define a security triage job.')

for (const match of workflow.matchAll(/\buses:\s+([^\s#]+)/g)) {
  if (!/^[\w./-]+@[a-f\d]{40}$/.test(match[1])) {
    errors.push('release.yml actions must be pinned to full commit SHAs.')
  }
}

function needs(body, name) {
  const match = /^ {4}needs:\s*(?:\[([^\]]+)\]|([\w-]+))\s*$/m.exec(body)
  return (match?.[1] ?? match?.[2] ?? '')
    .split(',')
    .map((value) => value.trim())
    .includes(name)
}

if (workflow.includes('ENFORCE_SIGNED_TAGS')) {
  errors.push('release.yml must not reference ENFORCE_SIGNED_TAGS; release tags are not signed.')
}

if (releasePolicyJob !== '') {
  for (const snippet of [
    'node scripts/verify-release-tag.mjs',
    'node scripts/verify-release-milestone.mjs',
    `ref: \${{ github.event.repository.default_branch }}`,
    'fetch-depth: 0',
    `commit: \${{ steps.tag.outputs.commit }}`,
  ]) {
    if (!releasePolicyJob.includes(snippet))
      errors.push(`release.yml release-policy must include ${snippet}.`)
  }
  if (!releasePolicyJob.includes('node scripts/verify-live-b2-run.mjs')) {
    errors.push(
      'release.yml release-policy must check for a recent green live B2 run (node scripts/verify-live-b2-run.mjs).',
    )
  }
  if (
    !releasePolicyJob.includes(`RELEASE_COMMIT: \${{ steps.tag.outputs.commit }}`) ||
    !releasePolicyJob.includes('node scripts/verify-live-b2-run.mjs "$RELEASE_COMMIT"')
  ) {
    errors.push(
      'release.yml release-policy must pass the inspected release commit to the live B2 run check.',
    )
  }
  if (!/^ {6}actions: read\b/m.test(releasePolicyJob)) {
    errors.push('release.yml release-policy needs actions: read to check the live B2 run.')
  }
}
if (securityJob !== '') {
  if (!/^ {4}environment: release-security\s*$/m.test(securityJob)) {
    errors.push('release.yml security must use the release-security environment.')
  }
  if (!needs(securityJob, 'release-policy'))
    errors.push('release.yml security must depend on release-policy.')
  if (!securityJob.includes('node scripts/release-security-check.mjs')) {
    errors.push('release.yml security must execute the security triage command.')
  }
  if (!securityJob.includes(`GH_TOKEN: \${{ secrets.RELEASE_SECURITY_TOKEN }}`)) {
    errors.push('release.yml security must use its configured security-read credential.')
  }
  if (!securityJob.includes(`ref: \${{ github.event.repository.default_branch }}`)) {
    errors.push('release.yml security must use the trusted default-branch policy.')
  }
}
for (const [name, body] of [
  ['release-policy', releasePolicyJob],
  ['security', securityJob],
]) {
  if (/continue-on-error:\s*(?!false\b)\S/.test(body) || /^\s+if:/m.test(body)) {
    errors.push(`release.yml ${name} must not bypass its required checks.`)
  }
}

for (const { body, name } of jobs) {
  if (hasOidcWritePermission(body)) rejectOidcJobHazards(name, body, errors)
  rejectUnsealedArtifactHazards(name, body, errors)
  rejectInstallScripts(name, body, errors)
}

if (buildJob !== '') {
  if (!needs(buildJob, 'release-policy') || !needs(buildJob, 'security')) {
    errors.push('release.yml build must depend on release-policy and security.')
  }
  if (!buildJob.includes(`ref: \${{ github.sha }}`)) {
    errors.push(
      'release.yml build must checkout the immutable event commit verified by release-policy.',
    )
  }
  if (/\battw\b|@arethetypeswrong\/cli|npx\s/.test(buildJob)) {
    errors.push(
      'release.yml build job must not run or install attw before packing the verified artifact.',
    )
  }
  if (!buildJob.includes('run: pnpm run build:release')) {
    errors.push('release.yml build job must build the artifact through build:release.')
  }
  if (
    !includesInOrder(
      buildJob,
      'run: pnpm run build:release',
      'run: pnpm run verify:release-channel -- --published',
    )
  ) {
    errors.push('release.yml build job must verify the release channel after build:release.')
  }
  if (
    !includesInOrder(
      buildJob,
      'run: pnpm run verify:release-channel -- --published',
      '- name: Pack verified release artifact',
    )
  ) {
    errors.push('release.yml build job must verify the release channel before packing.')
  }
  if (
    !includesInOrder(
      buildJob,
      '- run: pnpm run verify:release',
      '- name: Pack verified release artifact',
    )
  ) {
    errors.push('release.yml build job must run verify:release before packing the artifact.')
  }
  if (
    !includesInOrder(
      buildJob,
      '- name: Pack verified release artifact',
      '- name: Upload release artifact',
    )
  ) {
    errors.push('release.yml build job must pack the verified artifact before uploading it.')
  }
}

if (packageTypeJob !== '') {
  if (
    !needs(packageTypeJob, 'release-policy') ||
    !packageTypeJob.includes(`ref: \${{ github.sha }}`)
  ) {
    errors.push(
      'release.yml package-type-analysis must checkout the immutable event commit verified by release-policy.',
    )
  }
  const pinnedAttwCommand = `npx --yes -p @arethetypeswrong/cli@${attwVersion} attw --pack . --profile node16`
  if (!packageTypeJob.includes(pinnedAttwCommand)) {
    errors.push(
      `release.yml package-type-analysis job must run attw through pinned ephemeral command: ${pinnedAttwCommand}`,
    )
  }
}

if (publishJob !== '') {
  if (!publishJob.includes('needs: build')) {
    errors.push('release.yml publish job must consume the build artifact through needs: build.')
  }
  if (/pnpm\s+(install|build|test|lint)|npm\s+install/.test(publishJob)) {
    errors.push('release.yml publish job must not install dependencies, build, test, or lint.')
  }
  if (!/node-version:\s*24\b/.test(publishJob)) {
    errors.push(
      'release.yml publish job must use Node 24 so npm trusted publishing has npm >= 11.5.1.',
    )
  }
  for (const requiredSnippet of [
    'LOCAL_INTEGRITY=',
    'PUBLISHED_INTEGRITY=',
    'PUBLISHED_SHASUM=',
    'EXPECTED=',
    'OBSERVED=',
    'ALLOW_REGISTRY_ARTIFACT_MISMATCH',
    'already published with different bytes',
  ]) {
    if (!publishJob.includes(requiredSnippet)) {
      errors.push(
        `release.yml publish job must compare existing npm artifact integrity before skipping publish; missing ${requiredSnippet}.`,
      )
    }
  }
}

if (githubReleaseJob !== '') {
  const ghReleaseLines = githubReleaseJob
    .split(/\r?\n/)
    .filter((line) => /\bgh release (view|edit|create)\b/.test(line))
  if (ghReleaseLines.length === 0) {
    errors.push('release.yml github-release job must invoke gh release.')
  }

  for (const line of ghReleaseLines) {
    if (!/--repo\s+["']?\$\{?GITHUB_REPOSITORY\}?["']?/.test(line)) {
      errors.push(
        `release.yml github-release command must pass --repo "$GITHUB_REPOSITORY": ${line.trim()}`,
      )
    }
  }
}

if (errors.length > 0) {
  console.error(`verify-release-workflow: ${errors.length} problem(s) found`)
  errors.forEach((error, index) => {
    console.error(`  ${index + 1}. ${error}`)
  })
  process.exit(1)
}

console.log('verify-release-workflow: OK')
