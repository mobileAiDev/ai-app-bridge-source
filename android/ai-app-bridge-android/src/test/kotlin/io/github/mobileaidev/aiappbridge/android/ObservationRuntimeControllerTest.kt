package io.github.mobileaidev.aiappbridge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ObservationRuntimeControllerTest {
    @Test
    fun autoStartsAndStopsWithBridgeLifecycle() {
        val controller = ObservationRuntimeController()

        assertEquals(ObservationTransition.START, controller.onBridgeStarted())
        assertTrue(controller.running())
        assertEquals(ObservationTransition.NONE, controller.onBridgeStarted())
        assertEquals(ObservationTransition.STOP, controller.onBridgeStopped())
        assertFalse(controller.running())
    }

    @Test
    fun onModeRunsIndependentlyAndOffStopsIt() {
        val controller = ObservationRuntimeController()

        assertEquals(
            ObservationTransition.START,
            controller.configure(
                AiAppBridgeObservationMode.ON,
                AiAppBridgeObservationChannels(ui = true),
            ),
        )
        assertEquals(ObservationTransition.NONE, controller.onBridgeStopped())
        assertTrue(controller.running())
        assertEquals(
            ObservationTransition.STOP,
            controller.configure(
                AiAppBridgeObservationMode.OFF,
                AiAppBridgeObservationChannels(ui = true),
            ),
        )
    }

    @Test
    fun disabledUiChannelKeepsFactRuntimeRunningWithoutUiObservation() {
        val controller = ObservationRuntimeController()

        assertEquals(
            ObservationTransition.START,
            controller.configure(
                AiAppBridgeObservationMode.ON,
                AiAppBridgeObservationChannels(ui = false),
            ),
        )
        assertEquals(ObservationTransition.NONE, controller.onBridgeStarted())
        assertTrue(controller.running())
        assertFalse(controller.status().channels.ui)
    }

    @Test
    fun disablingUiDoesNotStopAutoFactRuntime() {
        val controller = ObservationRuntimeController()

        assertEquals(ObservationTransition.START, controller.onBridgeStarted())
        assertEquals(
            ObservationTransition.NONE,
            controller.configure(
                AiAppBridgeObservationMode.AUTO,
                AiAppBridgeObservationChannels(ui = false),
            ),
        )
        assertTrue(controller.running())
        assertFalse(controller.status().channels.ui)
    }
}
