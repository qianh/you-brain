package ai.youbrain.mobile.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.view.ViewGroup
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.zIndex
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import ai.youbrain.mobile.data.ActiveTerminalTarget
import ai.youbrain.mobile.data.ConnectionState
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.ui.components.IosIcons
import ai.youbrain.mobile.ui.components.IosModalSheet
import ai.youbrain.mobile.ui.components.UMenuItem
import ai.youbrain.mobile.ui.terminal.NativeTerminalCanvasView
import ai.youbrain.mobile.ui.terminal.NativeTerminalSession
import ai.youbrain.mobile.ui.terminal.TerminalConnectionStatus
import ai.youbrain.mobile.ui.terminal.TerminalGridSize
import ai.youbrain.mobile.ui.terminal.TerminalSessionSnapshot
import ai.youbrain.mobile.ui.terminal.TerminalWidthMode
import ai.youbrain.mobile.ui.theme.IosTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream

private data class QuickTermKey(
    val label: String,
    val bytes: ByteArray,
    val accent: Boolean = false,
)

private val QUICK_TERM_KEYS = listOf(
    QuickTermKey("Esc", byteArrayOf(0x1B)),
    QuickTermKey("⇥", byteArrayOf(0x09)),
    QuickTermKey("⇧⇥", byteArrayOf(0x1B, '['.code.toByte(), 'Z'.code.toByte())),
    QuickTermKey("^C", byteArrayOf(0x03), accent = true),
    QuickTermKey("↑", byteArrayOf(0x1B, '['.code.toByte(), 'A'.code.toByte())),
    QuickTermKey("↓", byteArrayOf(0x1B, '['.code.toByte(), 'B'.code.toByte())),
    QuickTermKey("←", byteArrayOf(0x1B, '['.code.toByte(), 'D'.code.toByte())),
    QuickTermKey("→", byteArrayOf(0x1B, '['.code.toByte(), 'C'.code.toByte())),
    // 换行不提交（Ctrl+J / LF，Claude Code / Codex / Shell 通用换行）
    QuickTermKey("换行", byteArrayOf(0x0A)),
    QuickTermKey("↵", byteArrayOf(0x0D)),
    QuickTermKey("^D", byteArrayOf(0x04)),
    QuickTermKey("^L", byteArrayOf(0x0C)),
)

private const val TERM_PREFS_NAME = "terminal_prefs"
private const val KEY_FONT_COMPACT = "font_sp_compact"
private const val KEY_FONT_WIDE = "font_sp_wide"
private const val KEY_WIDTH_MODE = "width_mode"

// 终端画面与桌面端 tty7 对齐，始终保持深色，避免电脑端深色 TrueColor 输出在白底上错乱；外围栏跟随主题。
private val TermCanvasBg = Color(NativeTerminalSession.DARK_BG)
private val TermOverlayBg = Color(0xFF181A20)
private val TermSecondaryText = Color(0xFF9CA3AF)
private val TermOverlayAccent = Color(0xFF8B84F5)

/**
 * 终端全屏页（手机）或会话详情（折叠屏展开）。
 * - embedded：嵌在折叠屏右半屏，不处理系统返回键；
 * - fullWidth / onToggleFullWidth：展开时「全宽」切换；
 * - onOpenDeviceT3：更多菜单里「打开这台设备的 T3」。
 */
@Composable
fun TerminalLiveScreen(
    target: ActiveTerminalTarget,
    deviceDisplayName: String,
    relayConnectionState: ConnectionState = ConnectionState.OK,
    repository: UBrainRepository,
    onClose: () -> Unit,
    embedded: Boolean = false,
    showBack: Boolean = true,
    fullWidth: Boolean = false,
    onToggleFullWidth: (() -> Unit)? = null,
    onOpenDeviceT3: (() -> Unit)? = null,
    subtitlePrefix: String? = null,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val c = IosTheme.colors
    val focusManager = LocalFocusManager.current
    val scope = rememberCoroutineScope()
    val termPrefs = remember { context.getSharedPreferences(TERM_PREFS_NAME, Context.MODE_PRIVATE) }
    val isCompactScreen = LocalConfiguration.current.screenWidthDp < 540

    fun loadSavedFontSp(compact: Boolean): Float {
        val key = if (compact) KEY_FONT_COMPACT else KEY_FONT_WIDE
        val fallback = if (compact) 10.5f else 11.0f
        return termPrefs.getFloat(key, fallback).coerceIn(8.5f, 20f)
    }

    var fontSizeSp by remember { mutableFloatStateOf(loadSavedFontSp(isCompactScreen)) }
    var widthMode by remember {
        val savedName = termPrefs.getString(KEY_WIDTH_MODE, null)
        val initial = TerminalWidthMode.entries.firstOrNull { it.name == savedName } ?: TerminalWidthMode.FIT
        mutableStateOf(initial)
    }
    var isScrolledUp by remember { mutableStateOf(false) }
    var ctrlArmed by remember { mutableStateOf(false) }
    var showCopyMenu by remember { mutableStateOf(false) }
    var showMoreMenu by remember { mutableStateOf(false) }
    var longPressRowText by remember { mutableStateOf("") }
    var longPressUrls by remember { mutableStateOf<List<String>>(emptyList()) }
    var copyToast by remember { mutableStateOf<String?>(null) }
    var uploadingImages by remember { mutableStateOf(false) }
    var inputDraft by remember(target.deviceId, target.pane) { mutableStateOf("") }
    var choicePrompt by remember(target.deviceId, target.pane) { mutableStateOf<TerminalChoicePrompt?>(null) }
    // 点了选项后短暂不再识别，避免画面还没刷新时按钮又冒出来被连点
    val suppressChoiceUntil = remember(target.deviceId, target.pane) { longArrayOf(0L) }

    var snapshot by remember(target.deviceId, target.pane) {
        mutableStateOf(TerminalSessionSnapshot(isDark = true))
    }
    var canvasViewRef by remember { mutableStateOf<NativeTerminalCanvasView?>(null) }
    var sessionRef by remember { mutableStateOf<NativeTerminalSession?>(null) }
    var startedSessionKey by remember(target.deviceId, target.pane) { mutableStateOf(false) }

    val isImeVisible = WindowInsets.ime.getBottom(LocalDensity.current) > 0

    // 折叠屏在紧凑态与展开态之间切换时，自动加载对应形态记住的舒适字号。
    LaunchedEffect(isCompactScreen) {
        val nextSp = loadSavedFontSp(isCompactScreen)
        if (kotlin.math.abs(nextSp - fontSizeSp) >= 0.05f) {
            fontSizeSp = nextSp
            canvasViewRef?.setFontSizeSp(nextSp, notify = false)
        }
    }

    // App 从后台切回前台（ON_RESUME）时主动校验并恢复终端连接。
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                sessionRef?.onAppResumed()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }

    fun ensureSessionStarted(grid: TerminalGridSize) {
        val existing = sessionRef
        if (existing != null && startedSessionKey) {
            existing.updateSize(grid)
            return
        }
        startedSessionKey = true
        val created = NativeTerminalSession(
            scope = scope,
            pane = target.pane,
            initialSize = grid,
            isDarkInitial = true,
            openSocket = { listener ->
                repository.openTty7TerminalSocket(target.deviceId, listener)
            },
            onStateChanged = { next ->
                scope.launch(Dispatchers.Main.immediate) {
                    snapshot = next
                }
            },
            onScreenDirty = { resetBottom ->
                canvasViewRef?.notifyContentChanged(resetBottom)
            },
            fetchEarlierScreen = { lines ->
                repository.fetchTty7Screen(target.deviceId, target.pane, lines)
            },
        )
        sessionRef = created
        canvasViewRef?.session = created
        created.start()
    }

    LaunchedEffect(relayConnectionState) {
        if (relayConnectionState == ConnectionState.OK) {
            sessionRef?.onRelayRecovered()
        }
    }

    LaunchedEffect(copyToast, uploadingImages) {
        // 图片上传进行中时不提前清除“正在上传图片…”提示，上传结束后再定时消失。
        if (copyToast != null && !uploadingImages) {
            delay(1_800L)
            copyToast = null
        }
    }

    // 切换不同终端会话（例如从通知直跳新 pane）时，若画布已测量过尺寸则立即启动新会话，防止永久转圈。
    LaunchedEffect(target.deviceId, target.pane) {
        val grid = canvasViewRef?.currentGridSize()
        if (grid != null && !startedSessionKey) {
            ensureSessionStarted(grid)
        }
    }

    DisposableEffect(target.deviceId, target.pane) {
        repository.setTty7ViewingAsync(target.deviceId, target.pane)
        onDispose {
            repository.setTty7ViewingAsync(target.deviceId, null)
            canvasViewRef?.hideSoftKeyboard()
            canvasViewRef?.session = null
            sessionRef?.close()
            sessionRef = null
        }
    }

    // 定时读一次当前屏幕，识别末尾的编号选择题（❯ 1. … / 2. …），识别到就显示大按钮。
    LaunchedEffect(sessionRef, snapshot.revealed) {
        val session = sessionRef ?: return@LaunchedEffect
        if (!snapshot.revealed) return@LaunchedEffect
        while (isActive) {
            // 屏幕缓冲在主线程更新，这里也在主线程读，避免并发读写
            choicePrompt = if (System.currentTimeMillis() < suppressChoiceUntil[0]) {
                null
            } else {
                TerminalChoiceLogic.detect(runCatching { session.copyVisibleScreen() }.getOrDefault(""))
            }
            delay(700L)
        }
    }

    fun openExternalUrl(url: String) {
        val ok = runCatching {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
        }.isSuccess
        if (!ok) {
            copyToast = "无法打开链接，已复制到剪贴板"
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("链接", url))
        }
    }

    BackHandler(enabled = !embedded || isImeVisible, onBack = {
        if (isImeVisible) {
            canvasViewRef?.hideSoftKeyboard()
            focusManager.clearFocus()
        } else {
            onClose()
        }
    })

    fun copyToClipboard(label: String, text: String) {
        val clean = text.trimEnd()
        if (clean.isEmpty()) {
            copyToast = "当前没有可复制的内容"
            return
        }
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText(label, clean))
        copyToast = "已复制$label"
    }

    fun uploadAndPasteImages(
        items: List<Pair<Uri, String?>>,
        onFinally: () -> Unit = {},
    ) {
        if (items.isEmpty()) {
            onFinally()
            return
        }
        if (uploadingImages) {
            copyToast = "正在上传上一张图片，请稍候"
            onFinally()
            return
        }
        scope.launch {
            uploadingImages = true
            copyToast = if (items.size > 1) "正在上传 ${items.size} 张图片…" else "正在上传图片…"
            try {
                val remotePaths = ArrayList<String>(items.size)
                var firstError: String? = null
                for ((uri, mimeHint) in items) {
                    val prepared = withContext(Dispatchers.IO) {
                        runCatching { prepareTerminalImageBytes(context, uri, mimeHint) }
                    }
                    val loaded = prepared.getOrNull()
                    if (loaded == null) {
                        if (firstError == null) firstError = prepared.exceptionOrNull()?.message ?: "读取图片失败"
                        continue
                    }
                    val (bytes, mime) = loaded
                    val res = repository.pasteTty7Image(target.deviceId, bytes, mime)
                    res.onSuccess { path ->
                        remotePaths.add(path)
                    }.onFailure { err ->
                        if (firstError == null) firstError = err.message ?: "上传图片失败"
                    }
                }
                if (remotePaths.isNotEmpty()) {
                    val payload = remotePaths.joinToString(" ") + " "
                    sessionRef?.sendPaste(payload)
                    canvasViewRef?.scrollToBottom()
                    copyToast = if (firstError != null) {
                        "已插入 ${remotePaths.size} 张图片（部分失败：$firstError）"
                    } else if (remotePaths.size > 1) {
                        "已插入 ${remotePaths.size} 张图片路径"
                    } else {
                        "已插入图片路径"
                    }
                } else {
                    copyToast = firstError ?: "图片上传失败"
                }
            } finally {
                uploadingImages = false
                onFinally()
            }
        }
    }

    val pickImagesLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickMultipleVisualMedia(6),
    ) { uris ->
        if (uris.isNotEmpty()) {
            uploadAndPasteImages(uris.map { it to null })
        }
    }

    fun pasteFromClipboard() {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        val clip = cm?.primaryClip
        if (clip == null || clip.itemCount <= 0) {
            copyToast = "剪贴板为空"
            return
        }
        val imageItems = ArrayList<Pair<Uri, String?>>()
        val clipHasImageMime = clip.description.hasMimeType("image/*")
        for (i in 0 until clip.itemCount) {
            val uri = clip.getItemAt(i)?.uri ?: continue
            val resolvedMime = runCatching { context.contentResolver.getType(uri) }.getOrNull()
            if (resolvedMime?.startsWith("image/", ignoreCase = true) == true || clipHasImageMime) {
                imageItems.add(uri to resolvedMime)
            }
        }
        if (imageItems.isNotEmpty()) {
            uploadAndPasteImages(imageItems)
            return
        }
        val text = clip.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
        if (text.isEmpty()) {
            copyToast = "剪贴板为空"
            return
        }
        sessionRef?.sendPaste(text)
        canvasViewRef?.scrollToBottom()
    }

    fun saveFontSp(sp: Float) {
        val key = if (isCompactScreen) KEY_FONT_COMPACT else KEY_FONT_WIDE
        termPrefs.edit().putFloat(key, sp).apply()
    }

    fun adjustFont(delta: Float) {
        val next = (fontSizeSp + delta).coerceIn(8.5f, 20f)
        if (kotlin.math.abs(next - fontSizeSp) < 0.05f) return
        fontSizeSp = next
        saveFontSp(next)
        canvasViewRef?.setFontSizeSp(next, notify = false)
    }

    fun cycleWidthMode() {
        val modes = TerminalWidthMode.entries
        val next = modes[(modes.indexOf(widthMode) + 1) % modes.size]
        widthMode = next
        termPrefs.edit().putString(KEY_WIDTH_MODE, next.name).apply()
        canvasViewRef?.setWidthMode(next)
    }

    val statusColor = when {
        snapshot.reconnecting -> c.warn
        snapshot.status == TerminalConnectionStatus.READY -> c.success
        snapshot.status == TerminalConnectionStatus.CONNECTING -> c.warn
        snapshot.status == TerminalConnectionStatus.EXITED -> c.secondaryLabel
        else -> c.red
    }
    val statusLabel = when {
        snapshot.reconnecting -> "重连中"
        snapshot.status == TerminalConnectionStatus.READY -> if (snapshot.revealed) "已连接" else "同步中"
        snapshot.status == TerminalConnectionStatus.CONNECTING -> "连接中"
        snapshot.status == TerminalConnectionStatus.EXITED -> "已退出"
        snapshot.status == TerminalConnectionStatus.DISCONNECTED -> "已断开"
        else -> "异常"
    }

    fun sendInputLine() {
        val text = inputDraft
        if (text.isEmpty()) {
            // 空输入时等同于按一下回车
            sessionRef?.sendBytes(byteArrayOf(0x0D))
        } else {
            sessionRef?.sendText(text, true)
            inputDraft = ""
        }
        canvasViewRef?.scrollToBottom()
    }

    fun openCopySheet() {
        longPressRowText = ""
        longPressUrls = NativeTerminalCanvasView.extractHttpUrls(sessionRef?.copyVisibleScreen().orEmpty())
        showCopyMenu = true
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(c.chromeBg)
            .then(if (embedded) Modifier else Modifier.navigationBarsPadding())
            .imePadding(),
    ) {
        // 顶部细栏：返回 / 会话标题 + 设备 · 状态 / 更多菜单（外围栏跟随主题，终端画面保持深色）
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .zIndex(2f)
                .background(c.chromeBg)
                .then(if (embedded) Modifier else Modifier.statusBarsPadding()),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp)
                    .padding(horizontal = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (showBack) {
                    Box(
                        modifier = Modifier
                            .size(44.dp)
                            .clip(CircleShape)
                            .clickable(onClick = onClose),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(IosIcons.ChevronLeft, contentDescription = "返回", tint = c.label, modifier = Modifier.size(22.dp))
                    }
                } else {
                    Spacer(modifier = Modifier.width(10.dp))
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = target.title.ifBlank { "终端 #%d".format(target.pane) },
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = c.label,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                        Box(modifier = Modifier.size(6.dp).clip(CircleShape).background(statusColor))
                        Text(
                            text = listOfNotNull(subtitlePrefix, deviceDisplayName, "%${target.pane}", statusLabel).joinToString(" · "),
                            fontSize = 11.5.sp,
                            color = c.secondaryLabel,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (onToggleFullWidth != null) {
                    Box(
                        modifier = Modifier
                            .height(32.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(if (fullWidth) c.accentSoft else c.s2)
                            .clickable(onClick = onToggleFullWidth)
                            .padding(horizontal = 12.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = if (fullWidth) "还原" else "全宽",
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (fullWidth) c.accentText else c.label,
                        )
                    }
                }
                Box {
                    Box(
                        modifier = Modifier
                            .size(44.dp)
                            .clip(CircleShape)
                            .clickable { showMoreMenu = true },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(IosIcons.More, contentDescription = "更多", tint = c.label, modifier = Modifier.size(20.dp))
                    }
                    DropdownMenu(
                        expanded = showMoreMenu,
                        onDismissRequest = { showMoreMenu = false },
                        containerColor = c.cardBg,
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text("字号", fontSize = 14.sp, color = c.label, modifier = Modifier.width(64.dp))
                            MenuStepButton(label = "A−", enabled = fontSizeSp > 8.6f) { adjustFont(-1f) }
                            MenuStepButton(label = "A+", enabled = fontSizeSp < 19.9f) { adjustFont(1f) }
                        }
                        UMenuItem(
                            label = "列宽：${widthMode.label}（点按切换）",
                            onClick = { cycleWidthMode() },
                        )
                        HorizontalDivider(thickness = 1.dp, color = c.border)
                        UMenuItem(label = "复制当前屏幕", onClick = {
                            showMoreMenu = false
                            copyToClipboard("当前终端屏幕", sessionRef?.copyVisibleScreen().orEmpty())
                        })
                        UMenuItem(label = "复制最近 200 行", onClick = {
                            showMoreMenu = false
                            copyToClipboard("最近终端输出", sessionRef?.copyRecentOutput(200).orEmpty())
                        })
                        UMenuItem(label = "选择复制 / 链接…", onClick = {
                            showMoreMenu = false
                            openCopySheet()
                        })
                        UMenuItem(label = if (uploadingImages) "正在上传图片…" else "发送图片…", enabled = !uploadingImages, onClick = {
                            showMoreMenu = false
                            pickImagesLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                        })
                        UMenuItem(label = "粘贴剪贴板", enabled = !uploadingImages, onClick = {
                            showMoreMenu = false
                            pasteFromClipboard()
                        })
                        if (onOpenDeviceT3 != null) {
                            UMenuItem(label = "打开这台设备的 T3", onClick = {
                                showMoreMenu = false
                                onOpenDeviceT3()
                            })
                        }
                        HorizontalDivider(thickness = 1.dp, color = c.border)
                        UMenuItem(label = "重新连接", onClick = {
                            showMoreMenu = false
                            sessionRef?.reconnect(preserveScreen = snapshot.revealed)
                        })
                    }
                }
            }
            HorizontalDivider(thickness = 1.dp, color = c.border)
        }

        if (snapshot.warning.isNotBlank()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .zIndex(2f)
                    .background(c.warnSoft)
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(text = snapshot.warning, fontSize = 12.sp, color = c.warnText, modifier = Modifier.weight(1f))
                Text(
                    text = "关闭",
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    color = c.warnText,
                    modifier = Modifier.clickable { sessionRef?.dismissWarning() }.padding(start = 8.dp),
                )
            }
        }

        if (snapshot.reconnecting ||
            snapshot.status == TerminalConnectionStatus.ERROR ||
            snapshot.status == TerminalConnectionStatus.DISCONNECTED ||
            snapshot.status == TerminalConnectionStatus.EXITED
        ) {
            val isExited = snapshot.status == TerminalConnectionStatus.EXITED
            val isAutoReconnecting = snapshot.reconnecting && !isExited
            val (bannerBg, bannerFg) = when {
                isExited -> c.s2 to c.secondaryLabel
                isAutoReconnecting -> c.warnSoft to c.warnText
                else -> c.dangerSoft to c.dangerText
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .zIndex(2f)
                    .background(bannerBg)
                    .padding(horizontal = 12.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = snapshot.detail.ifBlank { statusLabel },
                    fontSize = 12.5.sp,
                    color = bannerFg,
                    modifier = Modifier.weight(1f),
                )
                if (!isExited) {
                    Text(
                        text = if (isAutoReconnecting) "立即重连" else "重连",
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = c.accentText,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable { sessionRef?.reconnect(preserveScreen = snapshot.revealed) }
                            .padding(horizontal = 8.dp, vertical = 2.dp),
                    )
                }
            }
        }

        // 中间整屏原生深色 Canvas 终端视图（clipToBounds 严控绘制边界，绝不越界覆盖顶栏）
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .background(TermCanvasBg)
                .clipToBounds(),
        ) {
            AndroidView(
                modifier = Modifier
                    .fillMaxSize()
                    .clipToBounds(),
                factory = { ctx ->
                    NativeTerminalCanvasView(ctx).apply {
                        layoutParams = ViewGroup.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT,
                        )
                        setTheme(true)
                        setFontSizeSp(fontSizeSp, notify = false)
                        setWidthMode(widthMode)
                        onGridSizeMeasured = { grid ->
                            ensureSessionStarted(grid)
                        }
                        onFontSizeSpChanged = { nextSp ->
                            fontSizeSp = nextSp
                            saveFontSp(nextSp)
                        }
                        onScrolledUpChanged = { scrolledUp ->
                            isScrolledUp = scrolledUp
                        }
                        onOpenUrl = { url ->
                            openExternalUrl(url)
                        }
                        onCtrlArmedChanged = { armed ->
                            ctrlArmed = armed
                        }
                        onLongPressContext = { rowText, urls ->
                            longPressRowText = rowText
                            longPressUrls = urls
                            showCopyMenu = true
                        }
                        onLongPressMenu = {
                            openCopySheet()
                        }
                        onCommitImageUri = { uri, mimeHint, releasePermission ->
                            uploadAndPasteImages(listOf(uri to mimeHint), onFinally = releasePermission)
                        }
                        canvasViewRef = this
                        session = sessionRef
                    }
                },
            )

            // 后台静默接收并解析完完整回放之前保持遮罩，彻底消除“从头滚到尾”。
            if (!snapshot.revealed) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(TermCanvasBg),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(26.dp),
                            strokeWidth = 2.4.dp,
                            color = TermOverlayAccent,
                        )
                        val progressText = when {
                            snapshot.status != TerminalConnectionStatus.READY ->
                                "正在连接 $deviceDisplayName 终端流…"
                            snapshot.replayBytesReceived > 0 ->
                                "正在同步最新终端画面（${maxOf(1, snapshot.replayBytesReceived / 1024)} KB）…"
                            else ->
                                "正在读取 $deviceDisplayName 最新终端画面…"
                        }
                        Text(text = progressText, fontSize = 13.sp, color = TermSecondaryText)
                    }
                }
            }

            // 顶部居中提示胶囊统一垂直排布，避免“加载更早历史”与操作 Toast 相互重叠。
            val showLoadingHistory = snapshot.revealed && isScrolledUp && snapshot.earlierHistoryLoading
            if (showLoadingHistory || copyToast != null) {
                Column(
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .padding(top = 10.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (showLoadingHistory) {
                        Box(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(TermOverlayBg.copy(alpha = 0.92f))
                                .padding(horizontal = 12.dp, vertical = 5.dp),
                        ) {
                            Text(text = "正在加载更早历史…", fontSize = 11.5.sp, color = TermSecondaryText)
                        }
                    }
                    copyToast?.let { tip ->
                        Box(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(Color.Black.copy(alpha = 0.82f))
                                .padding(horizontal = 14.dp, vertical = 6.dp),
                        ) {
                            Text(text = tip, fontSize = 12.5.sp, color = Color.White, fontWeight = FontWeight.Medium)
                        }
                    }
                }
            }

            if (snapshot.revealed && isScrolledUp) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(end = 12.dp, bottom = 12.dp)
                        .clip(CircleShape)
                        .background(TermOverlayAccent.copy(alpha = 0.92f))
                        .clickable { canvasViewRef?.scrollToBottom() }
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                ) {
                    Text(text = "↓ 回到底部", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
                }
            }
        }

        // 识别到选择题时出现：点一下就发送对应数字键
        val prompt = choicePrompt
        if (prompt != null && snapshot.revealed) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(c.warnSoft)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = prompt.question?.let { "在等你选择：$it" } ?: "在等你选择",
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = c.warnText,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                ChoiceButtonsRow(
                    prompt = prompt,
                    enabled = true,
                    onPick = { opt ->
                        // 发完先收起按钮，下一轮识别时若选择题还在会重新出现
                        choicePrompt = null
                        suppressChoiceUntil[0] = System.currentTimeMillis() + 1_500L
                        sessionRef?.sendBytes(opt.key.toByteArray())
                        canvasViewRef?.scrollToBottom()
                    },
                )
            }
        }

        // 快捷键条：Ctrl（单次修饰）+ 常用按键
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(c.chromeBg)
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 10.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TermKeyChip(label = "Ctrl", active = ctrlArmed) {
                val next = !ctrlArmed
                ctrlArmed = next
                canvasViewRef?.setCtrlArmed(next)
                if (next && !isImeVisible) {
                    canvasViewRef?.showSoftKeyboard()
                }
            }
            QUICK_TERM_KEYS.forEach { key ->
                TermKeyChip(label = key.label, danger = key.accent) {
                    if (ctrlArmed) {
                        ctrlArmed = false
                        canvasViewRef?.setCtrlArmed(false)
                    }
                    sessionRef?.sendBytes(key.bytes)
                    canvasViewRef?.scrollToBottom()
                }
            }
            TermKeyChip(label = if (uploadingImages) "传图中…" else "图片", enabled = !uploadingImages) {
                pickImagesLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
            }
            TermKeyChip(label = "粘贴", enabled = !uploadingImages) { pasteFromClipboard() }
            TermKeyChip(label = "复制") { openCopySheet() }
        }

        // 输入行：键盘按钮（直接敲进终端）/ 文本框（整行发送）/ 发送
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(c.chromeBg)
                .padding(start = 10.dp, end = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(if (isImeVisible) c.accentSoft else c.s2)
                    .clickable {
                        if (isImeVisible) {
                            canvasViewRef?.hideSoftKeyboard()
                            focusManager.clearFocus()
                        } else {
                            canvasViewRef?.showSoftKeyboard()
                        }
                    },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = IosIcons.Keyboard,
                    contentDescription = if (isImeVisible) "收起键盘" else "直接在终端里打字",
                    tint = if (isImeVisible) c.accentText else c.text2,
                    modifier = Modifier.size(20.dp),
                )
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(44.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(c.groupedBg)
                    .border(1.dp, c.border, RoundedCornerShape(12.dp))
                    .padding(horizontal = 12.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                if (inputDraft.isEmpty()) {
                    Text("输入，回车发送到终端", fontSize = 14.sp, color = c.secondaryLabel, maxLines = 1)
                }
                BasicTextField(
                    value = inputDraft,
                    onValueChange = { inputDraft = it.replace("\n", "") },
                    singleLine = true,
                    textStyle = TextStyle(fontSize = 14.sp, color = c.label, fontFamily = FontFamily.Monospace),
                    cursorBrush = SolidColor(c.accent),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { sendInputLine() }),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(c.accent)
                    .clickable { sendInputLine() },
                contentAlignment = Alignment.Center,
            ) {
                Icon(IosIcons.Enter, contentDescription = "发送", tint = Color.White, modifier = Modifier.size(18.dp))
            }
        }
    }

    if (showCopyMenu) {
        IosModalSheet(
            title = "终端快捷操作",
            onDismiss = { showCopyMenu = false },
            confirmText = "复制当前屏幕",
            onConfirm = {
                showCopyMenu = false
                copyToClipboard("当前终端屏幕", sessionRef?.copyVisibleScreen().orEmpty())
            },
            secondaryText = "复制最近 200 行输出",
            onSecondary = {
                showCopyMenu = false
                copyToClipboard("最近终端输出", sessionRef?.copyRecentOutput(200).orEmpty())
            },
        ) {
            if (longPressRowText.isNotBlank()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(c.tertiaryFill)
                        .clickable {
                            val line = longPressRowText
                            showCopyMenu = false
                            copyToClipboard("所选行", line)
                        }
                        .padding(horizontal = 12.dp, vertical = 9.dp),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(text = "复制所选行", fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = c.accentText)
                        Text(
                            text = longPressRowText,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                            color = c.label,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            if (longPressUrls.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(text = "识别到的链接（点击打开）", fontSize = 12.sp, fontWeight = FontWeight.Medium, color = c.secondaryLabel)
                    longPressUrls.take(4).forEach { url ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(c.tertiaryFill)
                                .clickable {
                                    showCopyMenu = false
                                    openExternalUrl(url)
                                }
                                .padding(horizontal = 11.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = url,
                                fontSize = 12.sp,
                                color = c.accentText,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = "复制",
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = c.secondaryLabel,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(6.dp))
                                    .clickable {
                                        showCopyMenu = false
                                        copyToClipboard("链接", url)
                                    }
                                    .padding(horizontal = 6.dp, vertical = 2.dp),
                            )
                        }
                    }
                }
            }
            if (longPressRowText.isBlank() && longPressUrls.isEmpty()) {
                Text(
                    text = "单击终端中的链接可直接打开；长按任意行可复制该行、打开链接，或复制整屏/最近历史输出。",
                    fontSize = 13.5.sp,
                    lineHeight = 19.sp,
                    color = c.secondaryLabel,
                )
            }
        }
    }
}

@Composable
private fun TermKeyChip(
    label: String,
    active: Boolean = false,
    danger: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val c = IosTheme.colors
    Box(
        modifier = Modifier
            .defaultMinSize(minWidth = 44.dp)
            .height(36.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(
                when {
                    active -> c.accent
                    danger -> c.dangerSoft
                    else -> c.s2
                },
            )
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 11.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            fontSize = 13.sp,
            fontFamily = FontFamily.Monospace,
            fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
            color = when {
                active -> Color.White
                danger -> c.dangerText
                !enabled -> c.secondaryLabel
                else -> c.label
            },
            textAlign = TextAlign.Center,
            softWrap = false,
        )
    }
}

@Composable
private fun MenuStepButton(label: String, enabled: Boolean, onClick: () -> Unit) {
    val c = IosTheme.colors
    Box(
        modifier = Modifier
            .size(width = 52.dp, height = 34.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(c.s2)
            .clickable(enabled = enabled, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = if (enabled) c.label else c.secondaryLabel)
    }
}

private const val MAX_PASTE_IMAGE_BYTES = 10 * 1024 * 1024
private val SUPPORTED_TTY7_IMAGE_MIMES = setOf("image/png", "image/jpeg", "image/webp", "image/gif")

private fun sniffSupportedImageMime(bytes: ByteArray): String? {
    if (bytes.size >= 8 &&
        bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte() &&
        bytes[2] == 0x4E.toByte() && bytes[3] == 0x47.toByte()
    ) {
        return "image/png"
    }
    if (bytes.size >= 3 &&
        bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte() && bytes[2] == 0xFF.toByte()
    ) {
        return "image/jpeg"
    }
    if (bytes.size >= 6 &&
        bytes[0] == 'G'.code.toByte() && bytes[1] == 'I'.code.toByte() && bytes[2] == 'F'.code.toByte()
    ) {
        return "image/gif"
    }
    if (bytes.size >= 12 &&
        bytes[0] == 'R'.code.toByte() && bytes[1] == 'I'.code.toByte() &&
        bytes[2] == 'F'.code.toByte() && bytes[3] == 'F'.code.toByte() &&
        bytes[8] == 'W'.code.toByte() && bytes[9] == 'E'.code.toByte() &&
        bytes[10] == 'B'.code.toByte() && bytes[11] == 'P'.code.toByte()
    ) {
        return "image/webp"
    }
    return null
}

/**
 * 读取手机相册/剪贴板/输入法图片用于上传到对端 tty7：
 * - PNG / JPEG / WebP / GIF 且不超过 10 MB 直接原样无损上传；
 * - HEIC/HEIF/BMP 或超大拍照自动按合适分辨率解码并转码为 JPEG（<= 10 MB）。
 */
private fun prepareTerminalImageBytes(
    context: Context,
    uri: Uri,
    mimeHint: String?,
): Pair<ByteArray, String> {
    val resolver = context.contentResolver
    val rawMime = (resolver.getType(uri) ?: mimeHint).orEmpty()
        .substringBefore(';').trim().lowercase()
        .let { if (it == "image/jpg") "image/jpeg" else it }

    // 先尝试限量读取原字节（超过 10 MB + 1B 则走降采样转码）
    var overLimit = false
    val rawBytes = resolver.openInputStream(uri)?.use { input ->
        val bos = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            if (bos.size() + n > MAX_PASTE_IMAGE_BYTES) {
                overLimit = true
                break
            }
            bos.write(buf, 0, n)
        }
        bos.toByteArray()
    } ?: error("无法读取图片内容")

    if (!overLimit && rawBytes.isNotEmpty()) {
        val detected = sniffSupportedImageMime(rawBytes)
        val effectiveMime = detected ?: rawMime.takeIf { it in SUPPORTED_TTY7_IMAGE_MIMES }
        if (effectiveMime != null && effectiveMime in SUPPORTED_TTY7_IMAGE_MIMES) {
            return rawBytes to effectiveMime
        }
    }

    // HEIC / BMP / 超大原图：先量尺寸再降采样解码并压成 JPEG
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
    var sampleSize = 1
    val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
    if (maxDim > 2560) {
        while (maxDim / (sampleSize * 2) >= 1600) {
            sampleSize *= 2
        }
    }
    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
    val bitmap = resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, decodeOpts) }
        ?: error("不支持的图片格式或无法解码")
    try {
        for (quality in intArrayOf(90, 80, 68)) {
            val out = ByteArrayOutputStream()
            if (bitmap.compress(Bitmap.CompressFormat.JPEG, quality, out) && out.size() <= MAX_PASTE_IMAGE_BYTES) {
                return out.toByteArray() to "image/jpeg"
            }
        }
        error("图片压缩后仍超过 10 MB 上限")
    } finally {
        bitmap.recycle()
    }
}
