package io.github.mobileaidev.aiappbridge.android

internal data class ForegroundWindowRootCandidate<T : Any>(
    val root: T,
    val attached: Boolean,
    val hasBounds: Boolean,
    val ownedByActivityContext: Boolean,
    val applicationWindowToken: Any?,
    val windowToken: Any?,
    val layoutToken: Any?,
)

/**
 * Selects only roots attributable to the current Activity window stack.
 * WindowManagerGlobal is process-wide, so a merely attached/visible decor can
 * still belong to the Activity that was just put in the background.
 */
internal fun <T : Any> selectForegroundWindowRoots(
    activityDecor: ForegroundWindowRootCandidate<T>,
    reflectedRoots: List<ForegroundWindowRootCandidate<T>>,
): List<ForegroundWindowRootCandidate<T>> {
    val selected = mutableListOf<ForegroundWindowRootCandidate<T>>()
    reflectedRoots.forEach { candidate ->
        if (
            !belongsToForegroundActivity(activityDecor, candidate) ||
            selected.any { it.root === candidate.root }
        ) {
            return@forEach
        }
        selected.add(candidate)
    }
    if (selected.none { it.root === activityDecor.root }) selected.add(activityDecor)
    return selected
}

private fun <T : Any> belongsToForegroundActivity(
    activityDecor: ForegroundWindowRootCandidate<T>,
    candidate: ForegroundWindowRootCandidate<T>,
): Boolean {
    if (candidate.root === activityDecor.root) return true
    if (!candidate.attached || !candidate.hasBounds) return false
    if (candidate.ownedByActivityContext) return true

    val activityTokens = listOfNotNull(
        activityDecor.applicationWindowToken,
        activityDecor.windowToken,
        activityDecor.layoutToken,
    )
    if (activityTokens.isEmpty()) return false
    return listOfNotNull(
        candidate.applicationWindowToken,
        candidate.layoutToken,
    ).any { candidateToken ->
        activityTokens.any { activityToken -> activityToken == candidateToken }
    }
}
