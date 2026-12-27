package ai.youbrain.mobile

import me.yetone.alma.app.AlmaApplication
import me.yetone.alma.app.Embedded
import ai.youbrain.mobile.net.AlmaBackend
import android.webkit.WebSettings
import ai.youbrain.mobile.net.UBrainRepository

class UBrainApp : AlmaApplication() {
    val repository: UBrainRepository by lazy { UBrainRepository(this) }

    override fun onCreate() {
        super.onCreate()
        Embedded.transport = { id -> AlmaBackend(repository, id) }
        // 后台预加载 Chromium 内核，消除首次创建 WebView 的冷启动卡顿
        Thread { runCatching { WebSettings.getDefaultUserAgent(this) } }.start()
    }
}
