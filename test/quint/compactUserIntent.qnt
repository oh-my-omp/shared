module compactUserIntent {
  type Req = {
    valid: bool,
    compactCut: int,
    resetAt: int,
    effectiveReminder: int,
    effectiveSnap: int,
    placement: str,
    resumeKind: str,
    hasUserPrompt: bool,
    prePromptCompacted: bool,
    superseded: bool,
    autonomousIdle: bool,
  }

  pure val NO_REQ: Req = {
    valid: false,
    compactCut: 0,
    resetAt: 0,
    effectiveReminder: 0,
    effectiveSnap: 0,
    placement: "none",
    resumeKind: "none",
    hasUserPrompt: false,
    prePromptCompacted: false,
    superseded: false,
    autonomousIdle: false,
  }

  pure val MAX_TURNS = 3
  pure val MAX_COMPACTS = 2

  var legacy: bool
  var turnSeq: int
  var resetAt: int
  var compactCount: int
  var snapTarget: int
  var snapResetAt: int
  var snapAtCompact: int
  var inFlightTarget: int
  var inFlightResetAt: int
  var inFlightForced: bool
  var pendingBg: bool
  var compactWindow: str
  var preparedSnap: int
  var compactReconcileFailed: bool
  var staleBgPreempted: bool
  var staleBgCoalesced: bool
  var servedThisCompact: bool
  var servedClaim: bool
  var servedGuidanceTarget: int
  var servedSummaryUserIntent: bool
  var servedHadPreCutIntent: bool
  var servedTurnSeq: int
  var hasActiveCompact: bool
  var activeCompactCut: int
  var persistedReminder: int
  var resumeMode: str
  var prePromptCompactedInTurn: bool
  var oldPromptPlacedInTurn: bool
  var oldIdleSteerArmed: bool
  var epochValid: bool
  var sameEpochAsPrev: bool
  var prevReminder: int
  var prevSnap: int
  var lastReq: Req

  def visibleSnap: int =
    if (legacy) snapTarget
    else if (snapResetAt == resetAt) snapTarget
    else 0

  def effectiveReset: int =
    if (legacy) 0 else resetAt

  def evalPostCompactSnap: int =
    if (not(hasActiveCompact)) 0
    else if (legacy) snapTarget
    else snapAtCompact

  def hasPreCutIntent: bool =
    turnSeq > effectiveReset

  action init = all {
    legacy' = false,
    turnSeq' = 0,
    resetAt' = 0,
    compactCount' = 0,
    snapTarget' = 0,
    snapResetAt' = 0,
    snapAtCompact' = 0,
    inFlightTarget' = 0,
    inFlightResetAt' = 0,
    inFlightForced' = false,
    pendingBg' = false,
    compactWindow' = "none",
    preparedSnap' = -1,
    compactReconcileFailed' = false,
    staleBgPreempted' = false,
    staleBgCoalesced' = false,
    servedThisCompact' = false,
    servedClaim' = false,
    servedGuidanceTarget' = -1,
    servedSummaryUserIntent' = false,
    servedHadPreCutIntent' = false,
    servedTurnSeq' = 0,
    hasActiveCompact' = false,
    activeCompactCut' = 0,
    persistedReminder' = 0,
    resumeMode' = "idle",
    prePromptCompactedInTurn' = false,
    oldPromptPlacedInTurn' = false,
    oldIdleSteerArmed' = false,
    epochValid' = false,
    sameEpochAsPrev' = false,
    prevReminder' = 0,
    prevSnap' = 0,
    lastReq' = NO_REQ,
  }

  action initLegacy = all {
    legacy' = true,
    turnSeq' = 0,
    resetAt' = 0,
    compactCount' = 0,
    snapTarget' = 0,
    snapResetAt' = 0,
    snapAtCompact' = 0,
    inFlightTarget' = 0,
    inFlightResetAt' = 0,
    inFlightForced' = false,
    pendingBg' = false,
    compactWindow' = "none",
    preparedSnap' = -1,
    compactReconcileFailed' = false,
    staleBgPreempted' = false,
    staleBgCoalesced' = false,
    servedThisCompact' = false,
    servedClaim' = false,
    servedGuidanceTarget' = -1,
    servedSummaryUserIntent' = false,
    servedHadPreCutIntent' = false,
    servedTurnSeq' = 0,
    hasActiveCompact' = false,
    activeCompactCut' = 0,
    persistedReminder' = 0,
    resumeMode' = "idle",
    prePromptCompactedInTurn' = false,
    oldPromptPlacedInTurn' = false,
    oldIdleSteerArmed' = false,
    epochValid' = false,
    sameEpochAsPrev' = false,
    prevReminder' = 0,
    prevSnap' = 0,
    lastReq' = NO_REQ,
  }

  action userTurn: bool = all {
    turnSeq < MAX_TURNS,
    compactWindow == "none",
    resumeMode == "idle",
    turnSeq' = turnSeq + 1,
    legacy' = legacy,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    snapAtCompact' = snapAtCompact,
    inFlightTarget' = inFlightTarget,
    inFlightResetAt' = inFlightResetAt,
    inFlightForced' = inFlightForced,
    pendingBg' = pendingBg,
    compactWindow' = compactWindow,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    persistedReminder' = persistedReminder,
    resumeMode' = resumeMode,
    prePromptCompactedInTurn' = prePromptCompactedInTurn,
    oldPromptPlacedInTurn' = oldPromptPlacedInTurn,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action resetBoundary: bool = all {
    resumeMode == "idle",
    compactWindow == "none",
    turnSeq > resetAt,
    resetAt' = turnSeq,
    inFlightTarget' = 0,
    inFlightResetAt' = 0,
    inFlightForced' = false,
    pendingBg' = false,
    persistedReminder' = 0,
    staleBgPreempted' = false,
    staleBgCoalesced' = false,
    oldIdleSteerArmed' = false,
    epochValid' = false,
    sameEpochAsPrev' = false,
    prevReminder' = 0,
    prevSnap' = 0,
    hasActiveCompact' = if (legacy) hasActiveCompact else false,
    activeCompactCut' = if (legacy) activeCompactCut else 0,
    snapAtCompact' = if (legacy) snapAtCompact else 0,
    servedThisCompact' = if (legacy) servedThisCompact else false,
    servedClaim' = if (legacy) servedClaim else false,
    servedGuidanceTarget' = if (legacy) servedGuidanceTarget else -1,
    servedSummaryUserIntent' = if (legacy) servedSummaryUserIntent else false,
    servedHadPreCutIntent' = if (legacy) servedHadPreCutIntent else false,
    servedTurnSeq' = if (legacy) servedTurnSeq else 0,
    legacy' = legacy,
    turnSeq' = turnSeq,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    compactWindow' = compactWindow,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    resumeMode' = resumeMode,
    prePromptCompactedInTurn' = prePromptCompactedInTurn,
    oldPromptPlacedInTurn' = oldPromptPlacedInTurn,
    lastReq' = lastReq,
  }

  action bgReconcileStart: bool = all {
    compactWindow == "none",
    turnSeq > visibleSnap,
    turnSeq > effectiveReset,
    if (inFlightTarget == 0) all {
      inFlightTarget' = turnSeq,
      inFlightResetAt' = resetAt,
      inFlightForced' = false,
      pendingBg' = false,
    } else all {
      inFlightTarget' = inFlightTarget,
      inFlightResetAt' = inFlightResetAt,
      inFlightForced' = inFlightForced,
      pendingBg' = if (legacy) pendingBg else true,
    },
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    snapAtCompact' = snapAtCompact,
    compactWindow' = compactWindow,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    persistedReminder' = persistedReminder,
    resumeMode' = resumeMode,
    prePromptCompactedInTurn' = prePromptCompactedInTurn,
    oldPromptPlacedInTurn' = oldPromptPlacedInTurn,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action bgReconcileCommit: bool = all {
    inFlightTarget > 0,
    not(inFlightForced),
    snapTarget' = inFlightTarget,
    snapResetAt' = inFlightResetAt,
    inFlightTarget' = 0,
    inFlightResetAt' = 0,
    inFlightForced' = false,
    pendingBg' = false,
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapAtCompact' = snapAtCompact,
    compactWindow' = compactWindow,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    persistedReminder' = persistedReminder,
    resumeMode' = resumeMode,
    prePromptCompactedInTurn' = prePromptCompactedInTurn,
    oldPromptPlacedInTurn' = oldPromptPlacedInTurn,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action bgReconcileFailOrTimeout: bool = all {
    inFlightTarget > 0,
    not(inFlightForced),
    inFlightTarget' = 0,
    inFlightResetAt' = 0,
    inFlightForced' = false,
    pendingBg' = false,
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    snapAtCompact' = snapAtCompact,
    compactWindow' = compactWindow,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    persistedReminder' = persistedReminder,
    resumeMode' = resumeMode,
    prePromptCompactedInTurn' = prePromptCompactedInTurn,
    oldPromptPlacedInTurn' = oldPromptPlacedInTurn,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action beginBeforeCompact: bool = all {
    compactCount < MAX_COMPACTS,
    compactWindow == "none",
    resumeMode.in(Set("idle", "prompt_setup", "continue_ready", "midturn_ready")),
    compactWindow' = "before_compact",
    preparedSnap' = visibleSnap,
    compactReconcileFailed' = false,
    staleBgPreempted' = false,
    staleBgCoalesced' = false,
    servedThisCompact' = false,
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    snapAtCompact' = snapAtCompact,
    inFlightTarget' = inFlightTarget,
    inFlightResetAt' = inFlightResetAt,
    inFlightForced' = inFlightForced,
    pendingBg' = pendingBg,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    persistedReminder' = persistedReminder,
    resumeMode' = resumeMode,
    prePromptCompactedInTurn' = prePromptCompactedInTurn,
    oldPromptPlacedInTurn' = oldPromptPlacedInTurn,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action userIntentBeforeCompact(succeed: bool): bool = all {
    compactWindow == "before_compact",
    compactWindow' = "compacting_ready",
    val curSnap = visibleSnap
    val hasWork = turnSeq > curSnap and turnSeq > effectiveReset
    val staleInFlight = inFlightTarget > 0 and inFlightTarget < turnSeq
    val freshInFlight = inFlightTarget > 0 and inFlightTarget == turnSeq
    if (legacy) {
      if (staleInFlight) {
        if (succeed) all {
          snapTarget' = inFlightTarget,
          snapResetAt' = inFlightResetAt,
          inFlightTarget' = 0,
          inFlightResetAt' = 0,
          inFlightForced' = false,
          pendingBg' = false,
          preparedSnap' = -1,
          compactReconcileFailed' = false,
          staleBgPreempted' = false,
          staleBgCoalesced' = true,
        } else all {
          snapTarget' = snapTarget,
          snapResetAt' = snapResetAt,
          inFlightTarget' = 0,
          inFlightResetAt' = 0,
          inFlightForced' = false,
          pendingBg' = false,
          preparedSnap' = preparedSnap,
          compactReconcileFailed' = true,
          staleBgPreempted' = false,
          staleBgCoalesced' = true,
        }
      } else if (freshInFlight) {
        if (succeed) all {
          snapTarget' = turnSeq,
          snapResetAt' = resetAt,
          inFlightTarget' = 0,
          inFlightResetAt' = 0,
          inFlightForced' = false,
          pendingBg' = false,
          preparedSnap' = -1,
          compactReconcileFailed' = false,
          staleBgPreempted' = false,
          staleBgCoalesced' = false,
        } else all {
          snapTarget' = snapTarget,
          snapResetAt' = snapResetAt,
          inFlightTarget' = 0,
          inFlightResetAt' = 0,
          inFlightForced' = false,
          pendingBg' = false,
          preparedSnap' = preparedSnap,
          compactReconcileFailed' = true,
          staleBgPreempted' = false,
          staleBgCoalesced' = false,
        }
      } else if (hasWork) {
        if (succeed) all {
          snapTarget' = turnSeq,
          snapResetAt' = resetAt,
          inFlightTarget' = 0,
          inFlightResetAt' = 0,
          inFlightForced' = false,
          pendingBg' = false,
          preparedSnap' = -1,
          compactReconcileFailed' = false,
          staleBgPreempted' = false,
          staleBgCoalesced' = false,
        } else all {
          snapTarget' = snapTarget,
          snapResetAt' = snapResetAt,
          inFlightTarget' = 0,
          inFlightResetAt' = 0,
          inFlightForced' = false,
          pendingBg' = false,
          preparedSnap' = preparedSnap,
          compactReconcileFailed' = true,
          staleBgPreempted' = false,
          staleBgCoalesced' = false,
        }
      } else all {
        snapTarget' = snapTarget,
        snapResetAt' = snapResetAt,
        inFlightTarget' = inFlightTarget,
        inFlightResetAt' = inFlightResetAt,
        inFlightForced' = inFlightForced,
        pendingBg' = pendingBg,
        preparedSnap' = preparedSnap,
        compactReconcileFailed' = false,
        staleBgPreempted' = false,
        staleBgCoalesced' = false,
      }
    } else {
      if (staleInFlight or (hasWork and not(freshInFlight))) {
        if (succeed) all {
          snapTarget' = turnSeq,
          snapResetAt' = resetAt,
          inFlightTarget' = 0,
          inFlightResetAt' = 0,
          inFlightForced' = false,
          pendingBg' = false,
          preparedSnap' = -1,
          compactReconcileFailed' = false,
          staleBgPreempted' = staleInFlight,
          staleBgCoalesced' = false,
        } else all {
          snapTarget' = snapTarget,
          snapResetAt' = snapResetAt,
          inFlightTarget' = 0,
          inFlightResetAt' = 0,
          inFlightForced' = false,
          pendingBg' = false,
          preparedSnap' = if (curSnap != preparedSnap) -1 else preparedSnap,
          compactReconcileFailed' = true,
          staleBgPreempted' = staleInFlight,
          staleBgCoalesced' = false,
        }
      } else if (freshInFlight) {
        if (succeed) all {
          snapTarget' = turnSeq,
          snapResetAt' = resetAt,
          inFlightTarget' = 0,
          inFlightResetAt' = 0,
          inFlightForced' = false,
          pendingBg' = false,
          preparedSnap' = -1,
          compactReconcileFailed' = false,
          staleBgPreempted' = false,
          staleBgCoalesced' = false,
        } else all {
          snapTarget' = snapTarget,
          snapResetAt' = snapResetAt,
          inFlightTarget' = 0,
          inFlightResetAt' = 0,
          inFlightForced' = false,
          pendingBg' = false,
          preparedSnap' = if (curSnap != preparedSnap) -1 else preparedSnap,
          compactReconcileFailed' = true,
          staleBgPreempted' = false,
          staleBgCoalesced' = false,
        }
      } else all {
        snapTarget' = snapTarget,
        snapResetAt' = snapResetAt,
        inFlightTarget' = inFlightTarget,
        inFlightResetAt' = inFlightResetAt,
        inFlightForced' = inFlightForced,
        pendingBg' = pendingBg,
        preparedSnap' = if (curSnap != preparedSnap) -1 else preparedSnap,
        compactReconcileFailed' = false,
        staleBgPreempted' = false,
        staleBgCoalesced' = false,
      }
    },
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapAtCompact' = snapAtCompact,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    persistedReminder' = persistedReminder,
    resumeMode' = resumeMode,
    prePromptCompactedInTurn' = prePromptCompactedInTurn,
    oldPromptPlacedInTurn' = oldPromptPlacedInTurn,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action serveCompacting: bool = all {
    compactWindow == "compacting_ready",
    val usedSnap = if (preparedSnap != -1) preparedSnap else visibleSnap
    val hasIntent = hasPreCutIntent
    all {
      compactWindow' = "served",
      servedThisCompact' = true,
      servedHadPreCutIntent' = hasIntent,
      servedTurnSeq' = turnSeq,
      servedClaim' = if (legacy) true else hasIntent,
      servedGuidanceTarget' = if (hasIntent) usedSnap else -1,
      servedSummaryUserIntent' = if (legacy) false else not(hasIntent),
    },
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    snapAtCompact' = snapAtCompact,
    inFlightTarget' = inFlightTarget,
    inFlightResetAt' = inFlightResetAt,
    inFlightForced' = inFlightForced,
    pendingBg' = pendingBg,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    persistedReminder' = persistedReminder,
    resumeMode' = resumeMode,
    prePromptCompactedInTurn' = prePromptCompactedInTurn,
    oldPromptPlacedInTurn' = oldPromptPlacedInTurn,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action commitCompaction(keepOldReminder: bool, idleOverflowSteer: bool): bool = all {
    compactWindow == "served",
    val cut = if (hasPreCutIntent) turnSeq else 0
    all {
      compactCount' = compactCount + 1,
      compactWindow' = "none",
      preparedSnap' = -1,
      hasActiveCompact' = true,
      activeCompactCut' = cut,
      snapAtCompact' = visibleSnap,
      persistedReminder' = if (keepOldReminder) persistedReminder else 0,
      resumeMode' = if (resumeMode == "prompt_setup") "prompt_ready" else resumeMode,
      prePromptCompactedInTurn' = if (resumeMode == "prompt_setup") true else prePromptCompactedInTurn,
      oldIdleSteerArmed' = if (legacy and resumeMode == "idle" and idleOverflowSteer) true else false,
      epochValid' = false,
      sameEpochAsPrev' = false,
      prevReminder' = 0,
      prevSnap' = 0,
    },
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    inFlightTarget' = inFlightTarget,
    inFlightResetAt' = inFlightResetAt,
    inFlightForced' = inFlightForced,
    pendingBg' = pendingBg,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    oldPromptPlacedInTurn' = oldPromptPlacedInTurn,
    lastReq' = lastReq,
  }

  action startPrompt: bool = all {
    resumeMode == "idle",
    compactWindow == "none",
    not(oldIdleSteerArmed),
    resumeMode' = "prompt_setup",
    prePromptCompactedInTurn' = false,
    if (legacy and hasActiveCompact and activeCompactCut > 0 and persistedReminder == 0) all {
      persistedReminder' = activeCompactCut,
      oldPromptPlacedInTurn' = true,
    } else all {
      persistedReminder' = persistedReminder,
      oldPromptPlacedInTurn' = false,
    },
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    snapAtCompact' = snapAtCompact,
    inFlightTarget' = inFlightTarget,
    inFlightResetAt' = inFlightResetAt,
    inFlightForced' = inFlightForced,
    pendingBg' = pendingBg,
    compactWindow' = compactWindow,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action proceedPromptNoCompact: bool = all {
    resumeMode == "prompt_setup",
    compactWindow == "none",
    resumeMode' = "prompt_ready",
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    snapAtCompact' = snapAtCompact,
    inFlightTarget' = inFlightTarget,
    inFlightResetAt' = inFlightResetAt,
    inFlightForced' = inFlightForced,
    pendingBg' = pendingBg,
    compactWindow' = compactWindow,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    persistedReminder' = persistedReminder,
    prePromptCompactedInTurn' = prePromptCompactedInTurn,
    oldPromptPlacedInTurn' = oldPromptPlacedInTurn,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action startContinue: bool = all {
    resumeMode == "idle",
    compactWindow == "none",
    not(oldIdleSteerArmed),
    hasActiveCompact,
    resumeMode' = "continue_ready",
    prePromptCompactedInTurn' = false,
    oldPromptPlacedInTurn' = false,
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    snapAtCompact' = snapAtCompact,
    inFlightTarget' = inFlightTarget,
    inFlightResetAt' = inFlightResetAt,
    inFlightForced' = inFlightForced,
    pendingBg' = pendingBg,
    compactWindow' = compactWindow,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    persistedReminder' = persistedReminder,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action startMidTurn: bool = all {
    resumeMode == "idle",
    compactWindow == "none",
    not(oldIdleSteerArmed),
    resumeMode' = "midturn_ready",
    prePromptCompactedInTurn' = false,
    oldPromptPlacedInTurn' = false,
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    snapAtCompact' = snapAtCompact,
    inFlightTarget' = inFlightTarget,
    inFlightResetAt' = inFlightResetAt,
    inFlightForced' = inFlightForced,
    pendingBg' = pendingBg,
    compactWindow' = compactWindow,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
    persistedReminder' = persistedReminder,
    oldIdleSteerArmed' = oldIdleSteerArmed,
    epochValid' = epochValid,
    sameEpochAsPrev' = sameEpochAsPrev,
    prevReminder' = prevReminder,
    prevSnap' = prevSnap,
    lastReq' = lastReq,
  }

  action dispatchRequest: bool = all {
    compactWindow == "none",
    resumeMode.in(Set("prompt_ready", "continue_ready", "midturn_ready")) or oldIdleSteerArmed,
    val rKind =
      if (oldIdleSteerArmed) "idle_steer"
      else if (resumeMode == "prompt_ready") "prompt"
      else if (resumeMode == "continue_ready") "continue"
      else "midturn"
    val hasPrompt = (rKind == "prompt")
    val wanted = if (hasActiveCompact and activeCompactCut > effectiveReset) activeCompactCut else 0
    val newReminder =
      if (legacy) persistedReminder
      else wanted
    val newSnap =
      if (newReminder > 0) evalPostCompactSnap else 0
    val newPlacement =
      if (legacy) (if (hasPrompt and oldPromptPlacedInTurn) "after_prompt" else "none")
      else (if (newReminder > 0 and hasPrompt) "before_prompt" else "none")
    val didSupersede =
      not(legacy) and wanted > 0 and persistedReminder > 0 and persistedReminder != wanted
    val req: Req = {
      valid: true,
      compactCut: if (hasActiveCompact) activeCompactCut else 0,
      resetAt: resetAt,
      effectiveReminder: newReminder,
      effectiveSnap: newSnap,
      placement: newPlacement,
      resumeKind: rKind,
      hasUserPrompt: hasPrompt,
      prePromptCompacted: prePromptCompactedInTurn,
      superseded: didSupersede,
      autonomousIdle: oldIdleSteerArmed,
    }
    all {
      persistedReminder' = newReminder,
      lastReq' = req,
      resumeMode' = "idle",
      prePromptCompactedInTurn' = false,
      oldPromptPlacedInTurn' = false,
      oldIdleSteerArmed' = false,
      epochValid' = true,
      sameEpochAsPrev' = epochValid,
      prevReminder' = if (epochValid) lastReq.effectiveReminder else 0,
      prevSnap' = if (epochValid) lastReq.effectiveSnap else 0,
    },
    legacy' = legacy,
    turnSeq' = turnSeq,
    resetAt' = resetAt,
    compactCount' = compactCount,
    snapTarget' = snapTarget,
    snapResetAt' = snapResetAt,
    snapAtCompact' = snapAtCompact,
    inFlightTarget' = inFlightTarget,
    inFlightResetAt' = inFlightResetAt,
    inFlightForced' = inFlightForced,
    pendingBg' = pendingBg,
    compactWindow' = compactWindow,
    preparedSnap' = preparedSnap,
    compactReconcileFailed' = compactReconcileFailed,
    staleBgPreempted' = staleBgPreempted,
    staleBgCoalesced' = staleBgCoalesced,
    servedThisCompact' = servedThisCompact,
    servedClaim' = servedClaim,
    servedGuidanceTarget' = servedGuidanceTarget,
    servedSummaryUserIntent' = servedSummaryUserIntent,
    servedHadPreCutIntent' = servedHadPreCutIntent,
    servedTurnSeq' = servedTurnSeq,
    hasActiveCompact' = hasActiveCompact,
    activeCompactCut' = activeCompactCut,
  }

  action step = {
    nondet succeed = Set(true, false).oneOf()
    nondet keepOldReminder = Set(true, false).oneOf()
    nondet idleOverflowSteer = Set(true, false).oneOf()
    any {
      userTurn,
      resetBoundary,
      bgReconcileStart,
      bgReconcileCommit,
      bgReconcileFailOrTimeout,
      beginBeforeCompact,
      userIntentBeforeCompact(succeed),
      serveCompacting,
      commitCompaction(keepOldReminder, idleOverflowSteer),
      startPrompt,
      proceedPromptNoCompact,
      startContinue,
      startMidTurn,
      dispatchRequest,
    }
  }

  val InvNoIntentBlackHole =
    (lastReq.valid and not(lastReq.autonomousIdle) and lastReq.compactCut > lastReq.resetAt) implies
      (lastReq.effectiveReminder == lastReq.compactCut)

  val InvNoEmptyClaim =
    servedThisCompact implies
      (servedClaim iff servedHadPreCutIntent)

  val InvFreshGuidanceAfterPreempt = and {
    (compactWindow == "compacting_ready" and preparedSnap != -1) implies (preparedSnap == visibleSnap),
    (servedThisCompact and not(compactReconcileFailed) and servedHadPreCutIntent) implies
      (servedGuidanceTarget == servedTurnSeq),
  }

  val InvPrePromptOrdering =
    (lastReq.valid and lastReq.hasUserPrompt and lastReq.effectiveReminder > 0) implies
      (lastReq.placement == "before_prompt")

  val InvNoIdleAutonomousWake =
    lastReq.valid implies not(lastReq.autonomousIdle)

  val InvNoPostResetLeak = and {
    (persistedReminder > 0) implies (persistedReminder > resetAt),
    (hasActiveCompact and activeCompactCut > 0) implies (activeCompactCut > resetAt),
    (lastReq.valid and lastReq.resetAt == resetAt and lastReq.effectiveReminder > 0) implies
      (lastReq.effectiveReminder > resetAt),
  }

  val InvPrefixMonotonicity = and {
    (lastReq.valid and sameEpochAsPrev) implies and {
      lastReq.effectiveReminder == prevReminder,
      lastReq.effectiveSnap == prevSnap,
      not(lastReq.superseded),
    },
    hasActiveCompact implies (evalPostCompactSnap == snapAtCompact),
  }

  val safety = and {
    InvNoIntentBlackHole,
    InvNoEmptyClaim,
    InvFreshGuidanceAfterPreempt,
    InvPrePromptOrdering,
    InvNoIdleAutonomousWake,
    InvNoPostResetLeak,
    InvPrefixMonotonicity,
  }

  val witnessStaleBgPreemptedByCompact =
    compactWindow == "none" and hasActiveCompact and staleBgPreempted and
    servedThisCompact and not(compactReconcileFailed) and servedGuidanceTarget == servedTurnSeq and servedTurnSeq >= 2

  val witnessAgentContinueGetsHandoff =
    lastReq.valid and lastReq.resumeKind == "continue" and
    lastReq.effectiveReminder > 0 and lastReq.effectiveReminder == lastReq.compactCut

  val witnessPrePromptIdleCompactGetsHandoff =
    lastReq.valid and lastReq.resumeKind == "prompt" and lastReq.prePromptCompacted and
    lastReq.placement == "before_prompt" and lastReq.effectiveReminder > 0 and
    lastReq.effectiveReminder == lastReq.compactCut

  val witnessMultiCompactionKeptTailSupersede =
    compactCount == 2 and lastReq.valid and lastReq.compactCut == 2 and
    lastReq.effectiveReminder == 2 and lastReq.superseded

  val witnessResetBoundaryClearsPriorCompact =
    compactCount >= 1 and resetAt > 0 and turnSeq > resetAt and
    lastReq.valid and lastReq.resetAt == resetAt and
    lastReq.compactCut == 0 and lastReq.effectiveReminder == 0 and not(hasActiveCompact)
}
