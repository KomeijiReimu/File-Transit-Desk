package desk.transit

import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Bundle
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts.OpenMultipleDocuments
import androidx.core.app.ActivityOptionsCompat
import androidx.lifecycle.ViewModelProvider
import androidx.test.platform.app.InstrumentationRegistry

internal enum class PickerStep {
    LAUNCH, MAP, BEFORE, DISPATCH, CONSUME, WAIT, AFTER, FILES, ORIGINAL, COPIES, BYTES,
    REPLAY, CANCEL, DELETE_SOURCE, REMOVE_COPY, CLEAN,
}

// Main-thread only. Keep neither an Activity nor a callback across recreation.
internal class PickerRequest private constructor(private val key: String, private val code: Int) {
    companion object {
        private fun pending(activity: MainActivity) = ViewModelProvider(activity)[FilePickerState::class.java].key

        fun launch(activity: MainActivity, mark: (PickerStep) -> Unit): PickerRequest {
            mark(PickerStep.LAUNCH)
            check(pending(activity) == null)
            val instrumentation = InstrumentationRegistry.getInstrumentation()
            // Blocking with a null result leaves the real launch pending. Never
            // open DocumentsUI, even if the outgoing contract unexpectedly changes.
            val filter = IntentFilter(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                addDataType("*/*")
            }
            val block = instrumentation.addMonitor(filter, null, true)
            val unexpected = object : Instrumentation.ActivityMonitor() {
                override fun onStartActivity(intent: Intent) = Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
            }
            instrumentation.addMonitor(unexpected)
            try {
                activity.pick()
                check(block.hits == 1)
            } finally {
                instrumentation.removeMonitor(unexpected)
                instrumentation.removeMonitor(block)
            }
            mark(PickerStep.MAP)
            val key = checkNotNull(pending(activity))
            return PickerRequest(key, requestCode(activity, key))
        }

        private fun requestCode(activity: MainActivity, key: String): Int {
            // The framework monitor doesn't expose the request code. Ask a
            // detached registry for the saved key's mapping via public APIs.
            // Never edit the Activity's registry or inspect private Bundle keys.
            val snapshot = Bundle()
            activity.activityResultRegistry.onSaveInstanceState(snapshot)
            val lookup = object : ActivityResultRegistry() {
                var code: Int? = null
                override fun <I, O> onLaunch(
                    requestCode: Int, contract: ActivityResultContract<I, O>, input: I, options: ActivityOptionsCompat?,
                ) { code = requestCode }
            }
            lookup.onRestoreInstanceState(snapshot)
            lookup.register(key, OpenMultipleDocuments()) { error("unexpected pending result") }.launch(arrayOf("*/*"))
            return checkNotNull(lookup.code)
        }
    }

    fun assertPending(activity: MainActivity) = check(pending(activity) == key)

    fun deliver(activity: MainActivity, document: Uri?, mark: (PickerStep) -> Unit) {
        mark(PickerStep.MAP)
        assertPending(activity)
        check(requestCode(activity, key) == code)
        val registry = activity.activityResultRegistry
        mark(PickerStep.DISPATCH)
        val dispatched = if (document == null) registry.dispatchResult(code, Activity.RESULT_CANCELED, null)
            else registry.dispatchResult(code, Activity.RESULT_OK, Intent().setData(document))
        check(dispatched)
        // A known code alone does not prove delivery to the registered callback.
        mark(PickerStep.CONSUME)
        check(pending(activity) == null)
    }

    fun replayDuring(activity: MainActivity, document: Uri, next: PickerRequest) {
        check(next.key != key && next.code != code)
        next.assertPending(activity)
        // AndroidX may drop an unregistered code or retain an unmatched result.
        // Neither outcome may consume the new request or publish anything.
        activity.activityResultRegistry.dispatchResult(code, Activity.RESULT_OK, Intent().setData(document))
        next.assertPending(activity)
    }
}
