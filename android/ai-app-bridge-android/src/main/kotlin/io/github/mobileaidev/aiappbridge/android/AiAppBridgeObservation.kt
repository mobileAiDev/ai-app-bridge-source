package io.github.mobileaidev.aiappbridge.android

/** Controls when in-process observation runs without changing the bridge transport. */
enum class AiAppBridgeObservationMode {
    /** Observe while [AiAppBridge.start] is active. This preserves the existing behavior. */
    AUTO,

    /** Keep observation stopped even when the bridge transport is active. */
    OFF,

    /** Observe independently from the bridge transport lifecycle. */
    ON,
}

/** Observation channels are explicit so more channels can be added without widening the mode interface. */
data class AiAppBridgeObservationChannels(
    val ui: Boolean = true,
)

internal enum class ObservationTransition {
    NONE,
    START,
    STOP,
}

internal data class ObservationRuntimeStatus(
    val mode: AiAppBridgeObservationMode,
    val channels: AiAppBridgeObservationChannels,
    val running: Boolean,
    val bridgeStarted: Boolean,
)

/**
 * Pure lifecycle policy for observation. Platform hooks execute only the returned transition.
 *
 * AUTO follows the bridge, ON is independent, and OFF is a hard disable. Channels control their
 * observers without stopping the observation runtime or its persistent fact store.
 */
internal class ObservationRuntimeController(
    initialMode: AiAppBridgeObservationMode = AiAppBridgeObservationMode.AUTO,
    initialChannels: AiAppBridgeObservationChannels = AiAppBridgeObservationChannels(),
) {
    var mode: AiAppBridgeObservationMode = initialMode
        private set
    var channels: AiAppBridgeObservationChannels = initialChannels
        private set
    var isRunning: Boolean = false
        private set
    private var bridgeStarted = false

    @Synchronized
    fun configure(
        mode: AiAppBridgeObservationMode,
        channels: AiAppBridgeObservationChannels,
    ): ObservationTransition {
        this.mode = mode
        this.channels = channels
        return reconcile()
    }

    @Synchronized
    fun onBridgeStarted(): ObservationTransition {
        bridgeStarted = true
        return reconcile()
    }

    @Synchronized
    fun onBridgeStopped(): ObservationTransition {
        bridgeStarted = false
        return reconcile()
    }

    @Synchronized
    fun running(): Boolean = isRunning

    @Synchronized
    fun status(): ObservationRuntimeStatus = ObservationRuntimeStatus(
        mode = mode,
        channels = channels,
        running = isRunning,
        bridgeStarted = bridgeStarted,
    )

    private fun reconcile(): ObservationTransition {
        val shouldRun = when (mode) {
            AiAppBridgeObservationMode.AUTO -> bridgeStarted
            AiAppBridgeObservationMode.OFF -> false
            AiAppBridgeObservationMode.ON -> true
        }
        if (shouldRun == isRunning) {
            return ObservationTransition.NONE
        }
        isRunning = shouldRun
        return if (shouldRun) ObservationTransition.START else ObservationTransition.STOP
    }
}
