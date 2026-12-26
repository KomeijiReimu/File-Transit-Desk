package desk.transit

import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger

// Only built by -PemulatorTest=true into the isolated x86_64 debug target.
// Never substitute a successful snapshot or a synthetic network address.
class EmulatorApplication : DeskApplication() {
    @Volatile var failReads = false
    // Remove only the test binding from the reported addresses; no radio or OS network changes.
    @Volatile var hideLoopback = false
    val failedReads = AtomicInteger()

    internal override fun createDesk() = Desk(this, readSnapshot = { client ->
        if (failReads) {
            failedReads.incrementAndGet()
            throw IOException()
        }
        client.snapshot()
    }, availableAddresses = { if (hideLoopback) interfaces() - Loopback else interfaces() })
}
