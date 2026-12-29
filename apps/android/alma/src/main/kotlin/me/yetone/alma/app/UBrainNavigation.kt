package me.yetone.alma.app

import android.app.Activity
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import me.yetone.alma.design.NavTextButton

const val ACTION_RETURN_TO_UBRAIN = "ai.youbrain.mobile.RETURN_FROM_ALMA"

private fun Activity.returnToUBrain() {
    // An Alma notification can start a task without the host underneath.
    if (isTaskRoot) {
        packageManager.getLaunchIntentForPackage(packageName)?.let { host ->
            host.action = ACTION_RETURN_TO_UBRAIN
            host.flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            startActivity(host)
        }
    }
    finish()
}

@Composable
internal fun UBrainRootBackHandler() {
    val activity = LocalActivity.current ?: return
    // Keep Android's predictive back when the host is already on the stack.
    BackHandler(enabled = activity.isTaskRoot) { activity.returnToUBrain() }
}

@Composable
internal fun UBrainBackButton() {
    val activity = LocalActivity.current ?: return
    NavTextButton("← U-Brain") { activity.returnToUBrain() }
}

// Reserve just the button row. Alma pages still measure their own status bar.
@Composable
internal fun UBrainHome(
    modifier: Modifier = Modifier.fillMaxSize(),
    showBack: Boolean = true,
    content: @Composable BoxScope.() -> Unit,
) {
    if (!showBack) {
        Box(modifier, content = content)
        return
    }
    Box(modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        Box(Modifier.fillMaxSize().padding(top = 52.dp), content = content)
        Box(Modifier.statusBarsPadding().padding(start = 16.dp, top = 4.dp)) { UBrainBackButton() }
    }
}
