const repositoryOwner = 39427362

export function isOwnerReviewForHead(head, review) {
  return review?.user?.id === repositoryOwner && review.commit_id === head
}

export function newestReviewFirst(a, b) {
  return Date.parse(b.submitted_at) - Date.parse(a.submitted_at) || b.id - a.id
}

export function latestReviewForHead(head, reviews, cutoff = Infinity) {
  return reviews
    .filter(item => isOwnerReviewForHead(head, item)
      && Date.parse(item.submitted_at) <= cutoff
      && (item.state === 'CHANGES_REQUESTED' || /^REVIEW_VERDICT:/m.test(item.body ?? '')))
    .sort(newestReviewFirst)[0]
}

export function isExactHeadApproval(head, review) {
  if (!review || !['COMMENTED', 'APPROVED'].includes(review.state)) return false
  const lines = (review.body ?? '').split(/\r?\n/).map(line => line.trim())
  const hasField = (name, value) => {
    const fields = lines.filter(line => line.startsWith(name + ':'))
    return fields.length === 1 && fields[0] === name + ': ' + value
  }
  return hasField('REVIEW_VERDICT', 'APPROVED') && hasField('HEAD_SHA', head)
    && hasField('BLOCKERS', '0')
}
