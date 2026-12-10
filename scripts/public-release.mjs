import { Buffer } from 'node:buffer'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'

const origin = 'https://app.splitparty.workers.dev'
const database = 'splitparty-public'
const repository = 'AltPerson/splitparty'
const repositoryOwner = 39427362
const localConfig = 'wrangler.public.local.jsonc'
const readConfig = path => JSON.parse(readFileSync(path, 'utf8'))
const hash = data => createHash('sha256').update(data).digest('hex')

function requireThat(condition, message) {
  if (!condition) throw new Error(message)
}

export function requireApprovedMigrations(approved, current) {
  requireThat(/^[a-f0-9]{40}$/.test(approved) && approved === current,
    'The production migration tree must be verified and approved separately before deploying')
}

export function hasApprovedReview(pull, reviews) {
  const review = reviews
    .filter(item => item.user?.id === repositoryOwner && item.commit_id === pull.head.sha
      && Date.parse(item.submitted_at) <= Date.parse(pull.merged_at)
      && (item.state === 'CHANGES_REQUESTED' || /^REVIEW_VERDICT:/m.test(item.body ?? '')))
    .sort((a, b) => Date.parse(b.submitted_at) - Date.parse(a.submitted_at) || b.id - a.id)[0]
  if (!review || !['COMMENTED', 'APPROVED'].includes(review.state)) return false
  const lines = (review.body ?? '').split(/\r?\n/).map(line => line.trim())
  const hasField = (name, value) => {
    const fields = lines.filter(line => line.startsWith(name + ':'))
    return fields.length === 1 && fields[0] === name + ': ' + value
  }
  return hasField('REVIEW_VERDICT', 'APPROVED') && hasField('HEAD_SHA', pull.head.sha)
    && hasField('BLOCKERS', '0')
}

async function github(path) {
  const response = await globalThis.fetch('https://api.github.com/repos/' + repository + '/' + path, {
    headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json' },
    redirect: 'error',
    signal: globalThis.AbortSignal.timeout(8000),
  })
  requireThat(response.ok, 'GitHub release evidence is unavailable')
  return response
}

async function requireReview() {
  const commit = process.env.GITHUB_SHA ?? ''
  requireThat(process.env.GITHUB_REPOSITORY === repository && process.env.GITHUB_REF === 'refs/heads/master'
    && process.env.GITHUB_EVENT_NAME === 'push' && /^[a-f0-9]{40}$/.test(commit) && process.env.GH_TOKEN,
  'Unexpected production review context')
  const associated = await (await github('commits/' + commit + '/pulls?per_page=100')).json()
  const candidates = associated.filter(pull =>
    pull.merged_at && pull.merge_commit_sha === commit && pull.base?.ref === 'master'
    && pull.base.repo?.full_name === repository)
  requireThat(candidates.length === 1, 'Production requires a merged pull request for this master commit')
  const pull = candidates[0]
  const reviews = []
  for (let page = 1; ; page++) {
    const response = await github('pulls/' + pull.number + '/reviews?per_page=100&page=' + page)
    reviews.push(...await response.json())
    if (!response.headers.get('link')?.includes('rel="next"')) break
  }
  requireThat(hasApprovedReview(pull, reviews), 'Production requires independent exact-head approval before merge')
  console.log('Verified review and merge for PR #' + pull.number)
}

export function verifyTarget(config, account, databaseId) {
  const [binding] = config.d1_databases ?? []
  requireThat(config.name === 'app' && config.account_id === account && config.workers_dev === true
    && config.preview_urls === false && config.routes?.length === 0
    && config.triggers?.crons?.length === 1 && config.triggers.crons[0] === '*/5 * * * *',
  'Unexpected public Worker or routing configuration')
  requireThat(config.d1_databases?.length === 1 && binding.binding === 'DB'
    && binding.database_name === database && binding.database_id === databaseId,
  'Unexpected production database binding')
  requireThat(config.assets?.binding === 'ASSETS' && config.assets.run_worker_first === true
    && config.vars?.ROOM_DAILY_CREATION_LIMIT === '5'
    && config.durable_objects?.bindings?.length === 1
    && config.durable_objects.bindings[0].name === 'ROOM_SYNC'
    && config.durable_objects.bindings[0].class_name === 'RoomSync',
  'Unexpected public assets, limit or RoomSync configuration')
}

export function configuredTarget() {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? ''
  const id = process.env.PRODUCTION_D1_ID ?? ''
  requireThat(/^[a-f0-9]{32}$/.test(account) && !/^0+$/.test(account),
    'Set the production Cloudflare account ID')
  requireThat(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) && !id.startsWith('00000000-'),
    'Set the production D1 UUID')
  const template = readConfig('wrangler.public.example.jsonc')
  const config = {
    ...template,
    account_id: account,
    d1_databases: template.d1_databases.map(binding => ({ ...binding, database_id: id, database_name: database })),
  }
  verifyTarget(config, account, id)
  return config
}

function prepare() {
  requireApprovedMigrations(process.env.PRODUCTION_MIGRATIONS_TREE ?? '',
    execFileSync('git', ['rev-parse', 'HEAD:migrations'], { encoding: 'utf8' }).trim())
  writeFileSync(localConfig, JSON.stringify(configuredTarget(), null, 2) + '\n', { flag: 'wx' })
}

function verify() {
  const artifact = readConfig('dist/worker/wrangler.json')
  verifyTarget(artifact,
    process.env.CLOUDFLARE_ACCOUNT_ID, process.env.PRODUCTION_D1_ID)
  requireThat(artifact.main === 'index.js' && artifact.no_bundle === true && artifact.assets.directory === '../client',
    'Deploy the generated Worker and its paired client assets')
  requireThat(!existsSync('dist/worker/.dev.vars'), 'Local credentials must not be present in the Worker output')
  requireThat(readFileSync('dist/client/index.html', 'utf8').includes(origin + '/brand/link-preview.jpg'),
    'The built social preview must use the public origin')
}

async function smoke() {
  const script = readFileSync('dist/client/index.html', 'utf8').match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  requireThat(script, 'The built page is missing its client entry')
  const expected = hash(readFileSync('dist/client' + script))
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const [health, home, asset] = await Promise.all(['/api/health', '/', script].map(path =>
        globalThis.fetch(origin + path, { signal: globalThis.AbortSignal.timeout(8000), redirect: 'error' })))
      requireThat(health.ok && (await health.json()).status === 'ok' && home.ok
        && home.headers.get('strict-transport-security') === 'max-age=31536000'
        && (await home.text()).includes(script) && asset.ok
        && hash(Buffer.from(await asset.arrayBuffer())) === expected, 'Public release smoke failed')
      console.log('Published Worker health and client asset verified')
      return
    } catch (error) {
      if (attempt === 5) throw error
      await delay(5000)
    }
  }
}

if (process.argv[2] === 'prepare') prepare()
if (process.argv[2] === 'verify') verify()
if (process.argv[2] === 'smoke') await smoke()
if (process.argv[2] === 'require-review') await requireReview()
