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
  createLostReceipt joinLostReceipt durableReadRetry staleWakeCancellation coalescedWake identitySwitch lateCreate createReadRetry
  label hint scenario phase actor conditional documents screens
  resultBytes dbBytes elapsed session authorization changes diagnostics returned
`.trim().split(/\s+/))

// Exact matches only. In particular, never pass through arbitrary SP- or PASS-prefixed text.
const labels = new Set([
  'PASS', 'GET', 'POST', 'PATCH', 'DELETE', 'PUT', 'read-only', 'landscape', '200%',

  // History observations and expense lifecycle cases.
  'cold settled history', 'settled reconnect', 'visible tab focus', 'peer rename',
  'warm reopen', 'manual retry', 'returned membership starts cold',
  'finalized', 'deleted', 'revoked', 'pending', 'impact',

  // Capacity, invitation and expense traffic.
  'landing', 'create', 'history', 'calculation', 'back', 'reopen', 'invite', 'leave-warm', 'leave-changed', 'old-worker',
  'initial', 'wake-closed', 'save', 'failed-refresh', 'manual-retry', 'overlap', 'late-receipt', 'uncertain',
  'explicit-retry', 'finalize', 'peer', 'owner setup', 'owner tab', 'owner held GET (underlying)', 'owner lost POST (underlying)',

  // Sync recovery.
  'SP-001 authoritative roster for consumers', 'SP-001 authoritative roster for payer',
  'SP-001 acknowledged read retry and stale scope', 'SP-009 expense', 'SP-009 settlement',
  ...['payer', 'consumers'].flatMap(role => ['left', 'kicked', 'active'].map(state =>
    `SP-001 claimed profile retry · ${role} · ${state}`)),

  // Text scaling and room lifecycle.
  'home', 'my rooms', 'join', 'room', 'people', 'Видалити кімнату?', 'Запросити друзів', 'Люди', 'Додати витрату',
  'people with one and two actions at 100%', 'people with one and two actions at 200%',
  'people with departed member at 100%', 'people with departed member at 200%',
  'settlement confirmation', 'finalized history', 'expanded calculations', 'recovery',
  ...[320, 1440].map(width => `PASS ${width}px · join overlays, early physical deletion, kick/grant/return, leave, private finance`),

  // Calculation reuse returns one fixed label per completed assertion.
  'No balance entry in an empty room',
  'Cold empty response is complete',
  'Warm response carries fresh pending involvement',
  'Peer finalization invalidates both financial fields',
  'First dialog read fetches settled balances',
  'Warm read returns current room name',
  'Personal calculations omit the redundant room badge',
  'Peer roster mutation refreshes the financial projection',
  'Another member gets their own authoritative projection',
  'A failed refresh hides cached financial data',
  'Manual recovery revalidates the cached result using only GET',
  'Active panels never start a second standalone calculation read',
  'Former participant retains the same personal financial history',
  'Deleted room and unrelated session reject the hint',
])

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
  let helper
  for (const frame of stack.split('\n')) {
    if (!frame.trimStart().startsWith('at ')) continue
    const position = frame.slice(frame.lastIndexOf('/') + 1).match(/([\w.-]+):(\d+):(\d+)\)?$/)
    if (!position) continue
    const location = position[0].replace(/\)$/, '')
    if (position[1] === file) return location
    if (['scenario.mjs', 'run.mjs', 'room-fixture.mjs', 'finance.mjs'].includes(position[1])) helper ??= location
  }
  return helper
}
