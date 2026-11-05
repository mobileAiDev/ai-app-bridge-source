package io.github.mobileaidev.aiappbridge.android

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.os.Build
import android.util.Log
import java.io.BufferedReader
import java.io.IOException
import java.util.UUID

internal interface LogcatLineSource : AutoCloseable {
    fun readLine(): String?
}

internal class ProcessLogcatSource(
    private val process: Process,
) : LogcatLineSource {
    private val reader: BufferedReader = process.inputStream.bufferedReader()
    private val marker = UUID.randomUUID().toString()
    private var started = false
    private var diagnostic: String? = null

    init { Log.i(LOGCAT_BOUNDARY_TAG, marker) }

    override fun readLine(): String? {
        // A new logcat process replays its readable ring buffer. Admit lines only after our
        // exact marker, so previous runtimes cannot refill the writer or acquire a new epoch.
        // This boundary also works on API 19, whose logcat has no timestamp-follow option.
        while (!started) {
            val line = reader.readLine() ?: throw IOException(
                "logcat ended before the capture boundary${diagnostic?.let { ": $it" } ?: ""}",
            )
            val parsed = LogcatLineParser.parse(line)
            if (!parsed.parsed && !line.startsWith("---------")) diagnostic = line.take(512)
            started = parsed.processId == android.os.Process.myPid() &&
                parsed.tag == LOGCAT_BOUNDARY_TAG && parsed.message == marker
        }
        return reader.readLine()
    }

    override fun close() {
        process.destroy()
        reader.close()
    }
}

internal class ProcessLogcatCollector(
    private val openSource: () -> LogcatLineSource,
    private val persist: (CapturedLogLine) -> Unit,
) {
    private val lock = Any()

    @Volatile
    private var stopped = true
    private var thread: Thread? = null
    private var source: LogcatLineSource? = null
    private var access: String? = null
    private var linesRead = 0L
    private var lastError: String? = null

    fun start(access: String = "app-uid", restart: Boolean = false) {
        synchronized(lock) {
            if (!stopped && this.access == access && !restart) {
                return
            }
            stop()
            this.access = access
            linesRead = 0
            lastError = null
            stopped = false
            val opened = try {
                openSource()
            } catch (error: Throwable) {
                lastError = error.message ?: error.javaClass.name
                stopped = true
                return
            }
            source = opened
            thread = Thread(
                {
                    try {
                        while (synchronized(lock) { source === opened && !stopped }) {
                            val line = opened.readLine() ?: break
                            synchronized(lock) {
                                if (source === opened && !stopped) {
                                    persist(LogcatLineParser.parse(line))
                                    linesRead++
                                }
                            }
                        }
                    } catch (error: Throwable) {
                        synchronized(lock) {
                            if (source === opened) lastError = error.message ?: error.javaClass.name
                        }
                    } finally {
                        synchronized(lock) {
                            if (source === opened) {
                                if (lastError == null) lastError = "logcat_stream_closed"
                                stopped = true
                                source = null
                                thread = null
                            }
                        }
                        try {
                            opened.close()
                        } catch (_: Throwable) {
                        }
                    }
                },
                "aab-logcat",
            ).apply {
                isDaemon = true
                start()
            }
        }
    }

    fun stop() {
        synchronized(lock) {
            stopped = true
            val previous = source
            source = null
            thread = null
            try {
                previous?.close()
            } catch (_: Throwable) {
            }
        }
    }

    fun status(): org.json.JSONObject = synchronized(lock) {
        org.json.JSONObject().put("running", !stopped).put("requestedAccess", access ?: org.json.JSONObject.NULL)
            .put("linesRead", linesRead).put("lastError", lastError ?: org.json.JSONObject.NULL)
    }
}

private const val LOGCAT_BOUNDARY_TAG = "AabLogcatStart"
internal fun logcatFollowCommand(): List<String> = listOf("logcat", "-v", "time", "$LOGCAT_BOUNDARY_TAG:I")

internal fun isMainProcess(context: Context): Boolean {
    if (Build.VERSION.SDK_INT >= 28) {
        return Application.getProcessName() == context.packageName
    }
    val pid = android.os.Process.myPid()
    val processes = (context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager)
        .runningAppProcesses
    val current = processes?.firstOrNull { it.pid == pid }
    return current != null && current.processName == context.packageName
}
