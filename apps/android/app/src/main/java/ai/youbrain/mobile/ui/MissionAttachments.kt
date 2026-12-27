// Adapted from Alma AgentPendingTab, AgentPaneView and AgentComposerCard (MIT).
// Copyright (c) 2025-2026 yetone. See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.theme.IosTheme
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.*
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.withPermit
import java.io.File
import java.util.UUID

private fun fileUri(context: Context, file: File) =
    FileProvider.getUriForFile(context, "${context.packageName}.rdfiles", file)

internal fun MissionSession.attach(context: Context, uris: List<Uri>) {
    if (uris.isEmpty() || busy) return
    if (options?.obj("capabilities")?.yes("attachments") != true) {
        error = "请更新执行电脑上的 U-Brain 后再上传附件"
        return
    }
    val room = MISSION_FILE_COUNT - input.files.size
    if (uris.size > room) error = "一次最多添加 6 个附件"
    uris.take(room).forEach { uri ->
        val upload = MissionUpload(uri, File(missionCache(context), UUID.randomUUID().toString()))
        input.files.add(upload)
        upload.begin(context.applicationContext, this)
    }
}

@Composable
internal fun MissionAttachButton(s: MissionSession, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val input = s.input
    val supported = s.options?.obj("capabilities")?.yes("attachments") == true
    val enabled = !s.busy && input.files.size < MISSION_FILE_COUNT
    var menu by remember { mutableStateOf(false) }
    var cameraFile by rememberSaveable { mutableStateOf("") }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(MISSION_FILE_COUNT)) {
        uris -> if (s.input === input) s.attach(context, uris)
    }
    val docs = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris -> if (s.input === input) s.attach(context, uris) }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        if (cameraFile.isNotEmpty()) {
            val file = File(missionCache(context), cameraFile)
            if (!ok || s.input !== input) file.delete()
            else {
                val uri = fileUri(context, file)
                s.attach(context, listOf(uri))
                val upload = input.files.find { it.uri == uri }
                if (upload == null) file.delete() else upload.job?.invokeOnCompletion { file.delete() }
            }
            cameraFile = ""
        }
    }
    Box(modifier) {
        Box(Modifier.size(32.dp).clip(CircleShape).clickable(enabled) {
            if (supported) menu = true else s.error = "请更新执行电脑上的 U-Brain 后再上传附件"
        }, contentAlignment = Alignment.Center) {
            Icon(MissionIcons.Plus, "添加附件", Modifier.size(18.dp),
                tint = IosTheme.colors.label.copy(alpha = if (enabled) 1f else 0.35f))
        }
        DropdownMenu(menu, { menu = false }) {
            DropdownMenuItem(text = { Text("照片和视频") }, leadingIcon = { Icon(MissionIcons.PhotoOnRectangle, null, Modifier.size(18.dp)) }, onClick = {
                menu = false
                runCatching { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) }
                    .onFailure { s.error = "无法打开相册，请从文件选择" }
            })
            if (context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
                DropdownMenuItem(text = { Text("拍照") }, leadingIcon = { Icon(MissionIcons.Camera, null, Modifier.size(18.dp)) }, onClick = {
                    menu = false
                    cameraFile = UUID.randomUUID().toString() + ".jpg"
                    runCatching { camera.launch(fileUri(context, File(missionCache(context), cameraFile))) }
                        .onFailure { s.error = "无法启动系统相机" }
                })
            }
            DropdownMenuItem(text = { Text("文件") }, leadingIcon = { Icon(MissionIcons.Folder, null, Modifier.size(18.dp)) }, onClick = {
                menu = false
                runCatching { docs.launch(arrayOf("*/*")) }.onFailure { s.error = "无法打开系统文件选择器" }
            })
        }
    }
}

@Composable
internal fun MissionAttachmentStrip(s: MissionSession, compact: Boolean) {
    val context = LocalContext.current
    val files = s.input.files
    if (files.isEmpty()) return
    val c = IosTheme.colors
    val edge = if (compact) 38.dp else 64.dp
    Column {
        if (!compact) files.firstOrNull { it.error.isNotBlank() }?.let {
            Text(it.error, Modifier.fillMaxWidth().padding(horizontal = 16.dp), fontSize = 12.sp, color = c.dangerText)
        }
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            files.toList().forEach { a -> key(a) {
                val appear = remember { MutableTransitionState(false) }.apply { targetState = true }
                AnimatedVisibility(appear, enter = scaleIn(initialScale = 0.7f) + fadeIn()) {
                    var preview by remember { mutableStateOf(false) }
                    val ref = a.ref
                    Box(Modifier.padding(top = 6.dp, end = 6.dp)) {
                        Box(Modifier.clip(RoundedCornerShape(12.dp)).clickable(!s.busy && (a.error.isNotEmpty() || ref != null)) {
                            if (a.error.isNotEmpty()) a.begin(context.applicationContext, s) else preview = true
                        }, contentAlignment = Alignment.Center) {
                            val thumb = a.thumbnail
                            if (thumb != null) Image(thumb, ref?.name, Modifier.size(edge), contentScale = ContentScale.Crop)
                            else Column(Modifier.size(88.dp, edge).background(c.label.copy(alpha = 0.06f)).padding(6.dp),
                                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically)) {
                                if (!compact) Icon(MissionIcons.File, null, Modifier.size(20.dp), tint = c.secondaryLabel)
                                Text(ref?.name ?: "文件", color = c.label, fontSize = 11.sp, lineHeight = 13.sp,
                                    maxLines = 2, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
                            }
                            if (a.error.isNotEmpty()) Text("重试", color = Color.White, fontSize = 13.sp,
                                modifier = Modifier.background(c.dangerText, CircleShape).padding(horizontal = 8.dp, vertical = 3.dp))
                            else if (!a.complete) {
                                Box(Modifier.size(32.dp).background(Color.Black.copy(alpha = 0.5f), CircleShape), contentAlignment = Alignment.Center) {
                                    if (ref == null || ref.size == 0) CircularProgressIndicator(Modifier.size(22.dp), color = Color.White, strokeWidth = 2.dp)
                                    else CircularProgressIndicator({ a.offset.toFloat() / ref.size }, Modifier.size(22.dp), color = Color.White, strokeWidth = 2.dp)
                                }
                            } else if (ref?.mime?.startsWith("video/") == true) Icon(MissionIcons.PlayFill, "视频",
                                Modifier.size(26.dp).background(Color.Black.copy(alpha = 0.45f), CircleShape).padding(5.dp), tint = Color.White)
                        }
                        Box(Modifier.align(Alignment.TopEnd).offset(6.dp, (-6).dp).size(20.dp).clip(CircleShape)
                            .background(Color.Black.copy(alpha = 0.6f)).clickable(!s.busy) {
                                files.remove(a)
                                a.discard()
                            }.semantics { contentDescription = "移除附件" }, contentAlignment = Alignment.Center) {
                            Icon(MissionIcons.X, null, Modifier.size(10.dp), tint = Color.White)
                        }
                    }
                    if (preview && ref != null) MissionPreview(s, ref, a.cache) { preview = false }
                }
            } }
        }
    }
}

internal fun MissionSession.requestThumbnail(task: String, ref: MissionFile): Boolean {
    if (ref.size !in 1..1_000_000 || !ref.mime.startsWith("image/") || ref.mime == "image/svg+xml") return false
    if (route != task || this.task?.str("id") != task || !MissionLink.validId(task) || pair || connection.isNotEmpty() ||
        options?.obj("capabilities")?.yes("attachments") != true) return false
    return thumbnailRequests.size < 6 && thumbnailRequests.add(ref.id)
}

@Composable
private fun historicalImage(s: MissionSession, ref: MissionFile, seen: Boolean): ImageBitmap? {
    val context = LocalContext.current
    val route = s.route
    val source = LocalAttachmentTurn.current ?: route
    val revision = s.grantRevision
    var image by remember(route, ref, revision) { mutableStateOf(s.drafts.thumbnail(ref.id)) }
    LaunchedEffect(route, ref, seen) {
        if (!seen || image != null || !s.requestThumbnail(route, ref)) return@LaunchedEffect
        try {
            s.thumbnailSlots.withPermit {
                if (s.route != route || revision != s.grantRevision) return@withPermit
                val bitmap = withContext(Dispatchers.IO) {
                    val temp = File.createTempFile("thumb", null, missionCache(context))
                    try {
                        temp.outputStream().use { output ->
                            downloadMissionFile(output, ref, { offset -> s.call("$source/attachment/${ref.id}/$offset") }) {}
                        }
                        missionThumbnail(temp, ref.mime, 320)
                    } finally { temp.delete() }
                }
                if (bitmap != null && s.task?.str("id") == route && revision == s.grantRevision) {
                    s.drafts.rememberThumbnail(ref.id, bitmap)
                    image = bitmap
                }
            }
        } catch (e: Exception) {
            currentCoroutineContext().ensureActive()
            if (e is MissionFailure && s.route == route && revision == s.grantRevision) s.handleDenied(e)
        }
    }
    return image
}

@Composable
internal fun SentMissionFiles(s: MissionSession, attachments: List<Obj>) {
    val c = IosTheme.colors
    attachments.forEach { entry ->
        val ref = remember(entry) { runCatching { MissionFile.from(entry) }.getOrNull() }
        if (ref != null) {
            var preview by remember(ref.id) { mutableStateOf(false) }
            var seen by remember(ref.id) { mutableStateOf(false) }
            val thumb = historicalImage(s, ref, seen)
            if (thumb != null) {
                Box(contentAlignment = Alignment.Center) {
                    Image(thumb, ref.name, Modifier.sizeIn(maxWidth = 220.dp, maxHeight = 220.dp)
                        .clip(RoundedCornerShape(20.dp)).clickable { preview = true }, contentScale = ContentScale.Fit)
                    if (ref.mime.startsWith("video/")) Icon(MissionIcons.PlayFill, "视频",
                        Modifier.size(26.dp).background(Color.Black.copy(alpha = 0.45f), CircleShape).padding(5.dp), tint = Color.White)
                }
            } else Row(Modifier.onGloballyPositioned {
                if (!seen && !it.boundsInWindow().isEmpty) seen = true
            }.clip(RoundedCornerShape(10.dp)).background(c.label.copy(alpha = 0.06f))
                .clickable { preview = true }.padding(horizontal = 10.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                Icon(if (ref.mime.startsWith("video/")) MissionIcons.PlayFill else MissionIcons.File,
                    "查看附件", Modifier.size(14.dp), tint = c.secondaryLabel)
                Text(ref.name, color = c.label, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (preview) MissionPreview(s, ref, null) { preview = false }
        }
    }
}

@Composable
private fun MissionPreview(s: MissionSession, ref: MissionFile, local: File?, dismiss: () -> Unit) {
    val context = LocalContext.current
    val route = s.route
    val source = LocalAttachmentTurn.current ?: route
    var attempt by remember { mutableIntStateOf(0) }
    var thumbnail by remember { mutableStateOf<ImageBitmap?>(null) }
    var error by remember { mutableStateOf("") }
    var ready by remember { mutableStateOf(false) }
    var handedOff by remember { mutableStateOf(false) }
    var received by remember { mutableIntStateOf(0) }
    val file = remember { local ?: File(missionCache(context), UUID.randomUUID().toString()) }
    LaunchedEffect(attempt) {
        error = ""
        received = 0
        try {
            withContext(Dispatchers.IO) {
                if (local == null && !ready) {
                    check(MissionLink.validId(route))
                    file.outputStream().use { output ->
                        downloadMissionFile(output, ref, { offset -> s.call("$source/attachment/${ref.id}/$offset") }) { received = it }
                    }
                }
                check(file.length() == ref.size.toLong()) { "附件已过期" }
                thumbnail = missionThumbnail(file, ref.mime, 1536)
            }
            ready = true
        } catch (t: Exception) {
            currentCoroutineContext().ensureActive()
            if (t is MissionFailure) s.handleDenied(t)
            error = "未能打开附件，请检查执行设备或重试"
        }
    }
    DisposableEffect(Unit) { onDispose { if (local == null && !handedOff) file.delete() } }
    AlertDialog(onDismissRequest = dismiss, title = { Text(ref.name, maxLines = 2, overflow = TextOverflow.Ellipsis) }, text = {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            thumbnail?.let { Image(it, ref.name, Modifier.fillMaxWidth().heightIn(max = 360.dp), contentScale = ContentScale.Fit) }
            MHint("${ref.mime} · ${(ref.size + 1023) / 1024} KB")
            if (error.isNotEmpty()) Text(error, color = IosTheme.colors.dangerText)
            else if (!ready) LinearProgressIndicator({ received.toFloat() / ref.size.coerceAtLeast(1) }, Modifier.fillMaxWidth())
        }
    }, dismissButton = { TextButton(onClick = dismiss) { Text("关闭") } }, confirmButton = {
        if (ready) TextButton(onClick = {
            runCatching {
                val intent = Intent(Intent.ACTION_VIEW).setDataAndType(fileUri(context, file), ref.mime)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                context.startActivity(Intent.createChooser(intent, "打开附件"))
                handedOff = true
            }.onFailure { error = "找不到可以打开此附件的应用" }
        }) { Text("用其他应用打开") }
        else if (error.isNotEmpty()) TextButton(onClick = { attempt++ }) { Text("重试") }
    })
}
