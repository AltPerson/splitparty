import console from 'node:console'
import { appendFileSync, readFileSync } from 'node:fs'
import process from 'node:process'
import {
  isExactHeadApproval, isOwnerReviewForHead, latestReviewForHead, newestReviewFirst,
} from './review-evidence.mjs'

const repository = 'AltPerson/splitparty'
const events = {
  pull_request: ['opened', 'reopened', 'synchronize', 'edited'],
  pull_request_review: ['submitted', 'edited', 'dismissed'],
}
const sha = /^[a-f0-9]{40}$/

function requireThat(condition, message) {
  if (!condition) throw new Error(message)
}

export function validatePull(pull, { number, head, base }) {
  requireThat(pull?.number === number && pull.state === 'open' && pull.base?.ref === 'master'
    && pull.base.repo?.full_name === repository, 'The pull request is outside the open master release context.')
  requireThat(pull.head?.sha === head && pull.base.sha === base,
    'The pull request head or base moved. Wait for a check on the latest revision.')
}

export function reviewsToVerify(head, reviews) {
  requireThat(Array.isArray(reviews) && reviews.every(review => review && typeof review.state === 'string'
    && (review.body === null || typeof review.body === 'string')), 'GitHub returned malformed review data.')
  const ownerReviews = reviews.filter(review => isOwnerReviewForHead(head, review) && review.state !== 'PENDING')
  requireThat(ownerReviews.every(review => Number.isSafeInteger(review.id) && Number.isFinite(Date.parse(review.submitted_at))),
    'GitHub returned an invalid submitted review.')
  const approval = latestReviewForHead(head, ownerReviews)
  requireThat(isExactHeadApproval(head, approval), 'The current head has no valid approval from the repository owner.')
  const latest = ownerReviews.filter(review => newestReviewFirst(review, approval) <= 0).sort(newestReviewFirst)
  requireThat(latest.every(review => typeof review.node_id === 'string' && review.node_id.length > 0
    && review.state !== 'DISMISSED' && review.state !== 'CHANGES_REQUESTED'
    && (review === approval || !/^\s*(REVIEW_VERDICT|HEAD_SHA|BLOCKERS):/m.test(review.body ?? ''))),
  'The approval was dismissed or superseded. Submit a new approval for this head.')
  return latest
}

export function verifyReviewRevisions(head, reviews, nodes) {
  requireThat(Array.isArray(nodes) && nodes.length === reviews.length, 'GitHub review revision data is incomplete.')
  for (const [index, review] of reviews.entries()) {
    const node = nodes[index]
    requireThat(node?.id === review.node_id && node.commit?.oid === head && node.state === review.state
      && node.body === (review.body ?? '') && node.submittedAt === review.submitted_at,
    'Review evidence changed during the check. Wait for the latest review check.')
    requireThat(node.lastEditedAt === null, 'A review was edited. Submit a new approval for this head.')
  }
}

async function github(path, payload) {
  const response = await globalThis.fetch('https://api.github.com/' + path, {
    headers: {
      Authorization: 'Bearer ' + process.env.GH_TOKEN,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'SplitParty-review-gate',
    },
    ...(payload && { method: 'POST', body: JSON.stringify(payload) }),
    redirect: 'error',
    signal: globalThis.AbortSignal.timeout(8000),
  })
  requireThat(response.ok, `GitHub review evidence is unavailable (HTTP ${response.status}). Check permissions or rate limits.`)
  return response
}

async function check() {
  let label = 'Pull request unavailable'
  let result
  try {
    const env = process.env
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
    const pull = event.pull_request
    const expected = { number: pull?.number, head: pull?.head?.sha, base: pull?.base?.sha }
    requireThat(env.GH_TOKEN && env.GITHUB_REPOSITORY === repository && event.repository?.full_name === repository
      && Number.isSafeInteger(expected.number) && expected.number > 0
      && env.GITHUB_REF === `refs/pull/${expected.number}/merge` && sha.test(env.GITHUB_SHA)
      && sha.test(expected.head) && sha.test(expected.base)
      && events[env.GITHUB_EVENT_NAME]?.includes(event.action), 'Untrusted GitHub Actions event context.')
    label = `PR #${expected.number} · head \`${expected.head.slice(0, 12)}\``
    validatePull(pull, expected)
    const path = `repos/${repository}/pulls/${expected.number}`
    validatePull(await (await github(path)).json(), expected)

    const reviews = []
    for (let page = 1; ; page++) {
      const response = await github(`${path}/reviews?per_page=100&page=${page}`)
      const batch = await response.json()
      requireThat(Array.isArray(batch), 'GitHub returned malformed review data.')
      reviews.push(...batch)
      if (!response.headers.get('link')?.includes('rel="next"')) break
    }

    const relevant = reviewsToVerify(expected.head, reviews)
    for (let index = 0; index < relevant.length; index += 100) {
      const batch = relevant.slice(index, index + 100)
      const response = await github('graphql', {
        query: `query ($ids: [ID!]!) {
          nodes(ids: $ids) { ... on PullRequestReview { id body state lastEditedAt submittedAt commit { oid } } }
        }`,
        variables: { ids: batch.map(review => review.node_id) },
      })
      const { data, errors } = await response.json()
      requireThat(!errors, 'GitHub review revision data is unavailable. Check pull-request read permissions.')
      verifyReviewRevisions(expected.head, batch, data?.nodes)
    }
    validatePull(await (await github(path)).json(), expected)
    result = 'Approved review verified. Wait for the remaining required checks before merging.'
  } catch (error) {
    result = `Blocked: ${error.message} Check the workflow result and submit a new review if needed.`
    process.exitCode = 1
  }
  console.log(`${label} — ${result}`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Review gate\n\n${label}\n\n${result}\n`)
  }
}

if (process.argv[2] === 'check') await check()
