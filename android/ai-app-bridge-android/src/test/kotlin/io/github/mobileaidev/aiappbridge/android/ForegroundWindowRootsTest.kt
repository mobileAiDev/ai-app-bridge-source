package io.github.mobileaidev.aiappbridge.android

import org.junit.Assert.assertEquals
import org.junit.Test

class ForegroundWindowRootsTest {
    @Test
    fun staleActivityDecorIsExcludedWhileCurrentPopupDialogAndOverlayRemain() {
        val settingsToken = Any()
        val settingsWindowToken = Any()
        val mainToken = Any()
        val settings = candidate(
            id = "settings-decor",
            ownedByActivity = true,
            applicationToken = settingsToken,
            windowToken = settingsWindowToken,
            layoutToken = settingsToken,
        )
        val reflected = listOf(
            candidate(
                id = "main-decor-stale",
                applicationToken = mainToken,
                layoutToken = mainToken,
            ),
            settings,
            candidate(
                id = "settings-popup",
                ownedByActivity = true,
                applicationToken = settingsToken,
                layoutToken = settingsWindowToken,
            ),
            candidate(
                id = "settings-dialog",
                applicationToken = settingsToken,
                layoutToken = settingsWindowToken,
            ),
            candidate(
                id = "settings-overlay",
                layoutToken = settingsWindowToken,
            ),
            candidate(
                id = "detached-settings-popup",
                attached = false,
                applicationToken = settingsToken,
            ),
            candidate(
                id = "unowned-process-window",
                applicationToken = Any(),
                layoutToken = Any(),
            ),
        )

        val selected = selectForegroundWindowRoots(settings, reflected)

        assertEquals(
            listOf("settings-decor", "settings-popup", "settings-dialog", "settings-overlay"),
            selected.map { it.root.id },
        )
    }

    @Test
    fun activityDecorIsAppendedExactlyOnceWhenReflectionMissesIt() {
        val activityToken = Any()
        val activity = candidate(
            id = "settings-decor",
            ownedByActivity = true,
            applicationToken = activityToken,
        )
        val popup = candidate(
            id = "settings-popup",
            applicationToken = activityToken,
        )

        val selected = selectForegroundWindowRoots(activity, listOf(popup, popup))

        assertEquals(listOf("settings-popup", "settings-decor"), selected.map { it.root.id })
    }

    private fun candidate(
        id: String,
        attached: Boolean = true,
        ownedByActivity: Boolean = false,
        applicationToken: Any? = null,
        windowToken: Any? = null,
        layoutToken: Any? = null,
    ): ForegroundWindowRootCandidate<Root> {
        return ForegroundWindowRootCandidate(
            root = Root(id),
            attached = attached,
            hasBounds = true,
            ownedByActivityContext = ownedByActivity,
            applicationWindowToken = applicationToken,
            windowToken = windowToken,
            layoutToken = layoutToken,
        )
    }

    private data class Root(val id: String)
}
