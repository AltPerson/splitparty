import { describe, expect, it } from 'vitest'
import { reviewsToVerify, validatePull, verifyReviewRevisions } from './review-gate.mjs'

const head = 'a'.repeat(40)
const changedHead = 'b'.repeat(40)
const body = `REVIEW_VERDICT: APPROVED\nHEAD_SHA: ${head}\nBLOCKERS: 0`
const submittedAt = '2026-12-11T14:00:00Z'
const approval = {
  id: 1, node_id: 'review-1', user: { id: 39427362 }, commit_id: head,
  submitted_at: submittedAt, state: 'COMMENTED', body,
}
const later = { ...approval, id: 2, node_id: 'review-2' }

function revision(review, edits = {}) {
  return {
    id: review.node_id, body: review.body, state: review.state, commit: { oid: head },
    submittedAt: review.submitted_at, lastEditedAt: null, ...edits,
  }
}

describe('pre-merge review evidence', () => {
  it('accepts an exact-head COMMENTED or native review on an unmerged PR', () => {
    for (const state of ['COMMENTED', 'APPROVED']) {
      const review = { ...approval, state }
      expect(reviewsToVerify(head, [review])).toEqual([review])
      expect(() => verifyReviewRevisions(head, [review], [revision(review)])).not.toThrow()
    }
  })

  it.each([
    { name: 'no review', reviews: [] },
    { name: 'another identity', reviews: [{ ...approval, user: { id: 1 } }] },
    { name: 'an obsolete commit', reviews: [{ ...approval, commit_id: changedHead }] },
    { name: 'a mismatched SHA in the body', reviews: [{ ...approval, body: body.replace(head, changedHead) }] },
    { name: 'a malformed set of fields', reviews: [{ ...approval, body: 'REVIEW_VERDICT: APPROVED' }] },
    { name: 'an unsubmitted review', reviews: [{ ...approval, state: 'PENDING' }] },
    { name: 'a dismissed review', reviews: [{ ...approval, state: 'DISMISSED' }] },
    { name: 'a review with blockers', reviews: [{ ...approval, body: body.replace('BLOCKERS: 0', 'BLOCKERS: 1') }] },
    ...body.split('\n').map(line => ({ name: `duplicate ${line.split(':')[0]}`, reviews: [{ ...approval, body: `${body}\n${line}` }] })),
  ])('blocks $name', ({ reviews }) => {
    expect(() => reviewsToVerify(head, reviews)).toThrow(/no valid approval/)
  })

  it('blocks a newer veto and accepts a subsequent approval on the same commit', () => {
    const vetoes = [
      { ...later, state: 'CHANGES_REQUESTED', body: '' },
      { ...later, body: body.replace('APPROVED', 'BLOCKED') },
      { ...later, body: `HEAD_SHA: ${head}\nBLOCKERS: 1` },
      { ...later, body: '  REVIEW_VERDICT: BLOCKED' },
      { ...later, state: 'DISMISSED', body: '' },
    ]
    const fresh = { ...approval, id: 3, node_id: 'review-3' }
    for (const veto of vetoes) {
      expect(() => reviewsToVerify(head, [approval, veto])).toThrow()
      expect(reviewsToVerify(head, [fresh, approval, veto])).toEqual([fresh])
    }
  })

  it('requires fresh approval after an edit, even if the edited body still passes or lost its verdict', () => {
    expect(() => verifyReviewRevisions(head, [approval], [revision(approval, { lastEditedAt: submittedAt })]))
      .toThrow(/edited/)
    const edited = { ...later, body: 'Previous verdict removed' }
    const reviews = reviewsToVerify(head, [approval, edited])
    expect(reviews).toEqual([edited, approval])
    expect(() => verifyReviewRevisions(head, reviews, [revision(edited), revision(approval)])).not.toThrow()
    expect(() => verifyReviewRevisions(head, reviews, [revision(edited, { lastEditedAt: submittedAt }), revision(approval)]))
      .toThrow(/edited/)
  })

  it('fails closed when GitHub returns incomplete or inconsistent evidence', () => {
    expect(() => reviewsToVerify(head, {})).toThrow(/malformed/)
    expect(() => reviewsToVerify(head, [{ ...approval, submitted_at: null }])).toThrow(/invalid submitted/)
    expect(() => verifyReviewRevisions(head, [approval], [null])).toThrow(/changed/)
    expect(() => verifyReviewRevisions(head, [approval], [revision(approval, { state: 'DISMISSED' })])).toThrow(/changed/)
  })

  it('validates an open master PR and rejects a changed base, head, or release context', () => {
    const expected = { number: 22, head, base: 'c'.repeat(40) }
    const pull = { number: 22, state: 'open', head: { sha: head },
      base: { ref: 'master', sha: expected.base, repo: { full_name: 'AltPerson/splitparty' } } }
    expect(() => validatePull(pull, expected)).not.toThrow()
    expect(() => validatePull({ ...pull, head: { sha: changedHead } }, expected)).toThrow(/moved/)
    expect(() => validatePull({ ...pull, base: { ...pull.base, sha: changedHead } }, expected)).toThrow(/moved/)
    expect(() => validatePull({ ...pull, base: { ...pull.base, ref: 'main' } }, expected)).toThrow(/context/)
    expect(() => validatePull({ ...pull, state: 'closed' }, expected)).toThrow(/context/)
  })
})
