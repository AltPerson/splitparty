// Only reviewed fields and fixed labels may leave a scenario. Traffic can contain
// room paths and queries, and even a short exception message can contain a name.
const fields = new Set(`
  pointer keyboard touch primaryPressed cardSurface editTarget payerMarker focusAndBulk keyboardDisclosures
  pendingScroll historyScroll stickyHeader focusRestoration legacyLink reachableActions keyboardAndFocus
  demoPreviews completedJourney screenshots scrolling participantsWindow insetFieldFocus routeFocus dialogFocus
  accessibilityTree directPreview retry memberRedirect cancelWithoutJoining codeAndToken claimedAndFreePagination
  liveProfileCap normalizedDuplicate claimRace draftRetained staleContinuation staleProfileClaim staleConflictOffer
  realWorker sameRoster codeAndLink identityRestoration isolation ownedAndForeign multipleForeignRooms retryAfter
  demoIsolation preflight createRequestLost createResponseLost joinResponseLost cancelledReturn wrongRoomOnRestore
  lateSuccess sessionRead directRoomSession createDraft invitationPreviewJoinRestore accessOptionsAndIssue
  receiverPreviewAndRedeem activeReceiverConnectAndTransfer changedOrUnverifiedReceiverFallback json429 nonJson429
  fallbackDelay noReplay recovery builtCsp ambiguousRecovery concurrentRedemption recoveryBusyControls
  oneToTwo twoToOne coalesced lateReadIgnored transferAvailable explicitRetry backoff hidden offline staleAfterDismiss
  exactQr cancel receiverPrecondition connect atCapacity transfer invitationMember closeOnlyOrganizer lazyFailureCopy
  exactFragments explicitRecovery sourceRevoked unrelatedSession replacement expiry longOrigin offlineRender
  roomManagement cancelledDeletion ambiguousDeletion ambiguousParticipant boundedRoster unverifiedMembershipRetry
  roomPermissions deleteHover returnFocus draft visibility reconnect draftVisibility emptyCalculationsGuidance
  memberRecovery privateBeforeConfirmation sameDayRefusal deleted retainedCounterAndControls claimAtCap restoredAddAfterRefresh
  headers cache frameDenial allNameWrites legacyPagination sameIdClaimAndReturn legacyFinance renderedTransferOrder
  legacy unassignedClosedRoom sealedValue equal rounded zero payerInclusion compactEditor preview clientProtocolReload
  immutablePolicyCache multiUser revisions tombstone allocations refresh finalized closed occupiedLimit unavailableReads
  ambiguousCreate ambiguousEdit ambiguousDelete profileFailures guestIsolation
  measured focus pickerName pickerCheck selection ratios payerLine primaryAction selectionBorder
  results widths width height before after sheetWidth sheetHeight liveRoster viewports counts
  fallback textScale longNames descriptionLength maximumKopecks added selected
  traffic peerTraffic workerRequests method status calls reads writes attempts covered gets sealed
  closedContributions expandedContributions sameDocument detailReadsIncludingFailures retryDetailReads retryTotalGets
  linkPolls sessionPolls sourceStatus sourceWrites statusRequests sessionWrites maxInFlight mutationReplays
  independentContexts removedBeforeBrowser droppedCommittedResponses activeListAfterDelete freeProfileCounts
  legacyProfiles pixelDecode problems calculations confirmedAndFailedRead staleRead retryAndFocus competingName
  ambiguousReceipt lostMembership restoredGeneration
`.trim().split(/\s+/))
const labels = new Set(['PASS', 'GET', 'POST', 'PATCH', 'DELETE', 'PUT', 'read-only', 'landscape', '200%'])

export function safeResult(value) {
  if (value === null || typeof value === 'boolean' || Number.isFinite(value) || labels.has(value)) return value
  // Preserve tuple positions when a request URL is omitted.
  if (Array.isArray(value)) return value.map(item => safeResult(item) ?? null)
  if (typeof value !== 'object') return undefined

  const result = {}
  for (const [key, item] of Object.entries(value)) {
    if (!fields.has(key)) continue
    const safe = safeResult(item)
    if (safe !== undefined) result[key] = safe
  }
  return result
}

export function failureLocation(error, file) {
  const stack = error?.stack
  if (typeof stack !== 'string') return
  for (const frame of stack.split('\n')) {
    if (!frame.trimStart().startsWith('at ')) continue
    const position = frame.slice(frame.lastIndexOf('/') + 1).match(/([\w.-]+):(\d+):(\d+)\)?$/)
    if (position && [file, 'run.mjs', 'room-fixture.mjs', 'finance.mjs'].includes(position[1])) return position[0].replace(/\)$/, '')
  }
}
