package io.github.mobileaidev.aiappbridge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.assertFalse
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ProcessLogcatCollectorTest {
    @Test
    fun persistsEveryReadableLineIncludingOtherPids() {
        val lines = LinkedBlockingQueue<CapturedLogLine>()
        val done = CountDownLatch(3)
        val collector = ProcessLogcatCollector(
            openSource = {
                QueueLogcatSource(
                    listOf(
                        "01-02 03:04:05.678 I/AppTag(  99): app line",
                        "01-02 03:04:05.679 W/System(  1): other process",
                        "--------- beginning of main",
                    ),
                )
            },
            persist = { line ->
                lines.add(line)
                done.countDown()
            },
        )

        collector.start()
        assertTrue(done.await(2, TimeUnit.SECONDS))
        collector.stop()

        assertEquals(3, lines.size)
        assertEquals(99, lines.take().processId)
        assertEquals(1, lines.take().processId)
        assertEquals(-1, lines.take().processId)
    }

    @Test
    fun startAfterSourceEndsPersistsASecondBatch() {
        val opens = AtomicInteger(0)
        val lines = LinkedBlockingQueue<CapturedLogLine>()
        val firstClosed = CountDownLatch(1)
        val second = CountDownLatch(1)
        val collector = ProcessLogcatCollector(
            openSource = {
                if (opens.incrementAndGet() == 1) {
                    QueueLogcatSource(
                        listOf("01-02 03:04:05.678 I/First(1): one"),
                        onClose = { firstClosed.countDown() },
                    )
                } else {
                    QueueLogcatSource(listOf("01-02 03:04:05.679 I/Second(2): two"))
                }
            },
            persist = { line ->
                lines.add(line)
                if (line.message == "two") second.countDown()
            },
        )

        collector.start()
        assertTrue(firstClosed.await(2, TimeUnit.SECONDS))
        collector.start()
        assertTrue(second.await(2, TimeUnit.SECONDS))
        collector.stop()

        assertEquals(listOf("one", "two"), lines.map { it.message })
        assertEquals(2, opens.get())
    }

    @Test
    fun failedOpenLeavesCollectorRestartable() {
        val opens = AtomicInteger(0)
        val lines = LinkedBlockingQueue<CapturedLogLine>()
        val done = CountDownLatch(1)
        val collector = ProcessLogcatCollector(
            openSource = {
                if (opens.incrementAndGet() == 1) {
                    throw IllegalStateException("logcat missing")
                }
                QueueLogcatSource(listOf("01-02 03:04:05.678 I/Recovered(1): ok"))
            },
            persist = { line ->
                lines.add(line)
                done.countDown()
            },
        )

        collector.start()
        collector.start()
        assertTrue(done.await(2, TimeUnit.SECONDS))
        collector.stop()

        assertEquals("ok", lines.take().message)
        assertEquals(2, opens.get())
    }

    @Test
    fun changedPermissionReopensOnceAndContinuesReadingOtherProcesses() {
        val sources = listOf(StreamingLogcatSource(), StreamingLogcatSource())
        val opens = AtomicInteger(0)
        val messages = LinkedBlockingQueue<String>()
        val collector = ProcessLogcatCollector(
            openSource = { sources[opens.getAndIncrement()] },
            persist = { messages.add(it.message) },
        )
        try {
            collector.start("app-uid")
            sources[0].lines.add("01-02 03:04:05.678 I/App(99): before")
            assertEquals("before", messages.poll(2, TimeUnit.SECONDS))
            collector.start("app-uid")
            assertEquals(1, opens.get())
            collector.start("device")
            assertTrue(sources[0].closed)
            sources[1].lines.add("01-02 03:04:05.679 W/System(1): after grant")
            sources[1].lines.add("01-02 03:04:05.680 I/Other(2): continued")
            assertEquals("after grant", messages.poll(2, TimeUnit.SECONDS))
            assertEquals("continued", messages.poll(2, TimeUnit.SECONDS))
            assertEquals(2, opens.get())
            val status = collector.status()
            assertTrue(status.getBoolean("running"))
            assertEquals("device", status.getString("requestedAccess"))
            assertEquals(2, status.getLong("linesRead"))
        } finally {
            collector.stop()
        }
        assertFalse(collector.status().getBoolean("running"))
    }

    @Test
    fun explicitRefreshRetriesTheSamePermissionAndFailedOpenIsVisible() {
        val first = StreamingLogcatSource()
        val opens = AtomicInteger(0)
        val collector = ProcessLogcatCollector(
            openSource = {
                if (opens.incrementAndGet() == 1) first else throw IllegalStateException("OEM denied logcat")
            },
            persist = {},
        )
        collector.start("device")
        collector.start("device", restart = true)
        assertTrue(first.closed)
        assertEquals(2, opens.get())
        val status = collector.status()
        assertFalse(status.getBoolean("running"))
        assertEquals("OEM denied logcat", status.getString("lastError"))
    }

    @Test
    fun aRetiredReaderCannotWriteAfterItsReplacementStarts() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val retiredDone = CountDownLatch(1)
        val opens = AtomicInteger(0)
        val next = StreamingLogcatSource()
        val messages = LinkedBlockingQueue<String>()
        val collector = ProcessLogcatCollector(
            openSource = {
                if (opens.incrementAndGet() != 1) next else object : LogcatLineSource {
                    override fun readLine(): String? {
                        entered.countDown()
                        check(release.await(2, TimeUnit.SECONDS))
                        return "01-02 03:04:05.678 I/Old(99): stale"
                    }
                    var closes = 0
                    override fun close() { if (++closes == 2) retiredDone.countDown() }
                }
            },
            persist = { messages.add(it.message) },
        )
        try {
            collector.start("app-uid")
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            collector.start("device")
            release.countDown()
            assertTrue(retiredDone.await(2, TimeUnit.SECONDS))
            next.lines.add("01-02 03:04:05.679 I/New(1): current")
            assertEquals("current", messages.poll(2, TimeUnit.SECONDS))
            assertTrue(messages.isEmpty())
        } finally {
            release.countDown()
            collector.stop()
        }
    }

    private class StreamingLogcatSource : LogcatLineSource {
        val lines = LinkedBlockingQueue<String>()
        @Volatile var closed = false
        override fun readLine(): String? = lines.take().takeIf { it.isNotEmpty() }
        override fun close() { closed = true; lines.add("") }
    }

    private class QueueLogcatSource(
        lines: List<String>,
        private val onClose: () -> Unit = {},
    ) : LogcatLineSource {
        private val remaining = ArrayList(lines)

        override fun readLine(): String? {
            return if (remaining.isEmpty()) {
                null
            } else {
                remaining.removeAt(0)
            }
        }

        override fun close() = onClose()
    }
}
