package ai.youbrain.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.youbrain.mobile.data.str
import ai.youbrain.mobile.net.AppUiState
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.net.supportsAlma
import ai.youbrain.mobile.ui.theme.IosTheme
import ai.youbrain.mobile.ui.components.tideBackground
import androidx.compose.ui.draw.clip
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

/**
 * Alma 入口与电脑端手机授权页。
 */
@Composable
internal fun AlmaAccessScreen(
    state: AppUiState,
    repository: UBrainRepository,
    nativeAlma: Boolean,
    connecting: Boolean,
    onOpenAlma: () -> Unit,
    onSwitchAgent: () -> Unit,
) {
    val c = IosTheme.colors
    val scope = rememberCoroutineScope()
    val devices = remember(state.relayState.devices, state.deviceId) {
        repository.managedDevices().filter { it.online && it.dispatch?.viewT3 == true }
    }
    var selectedId by remember { mutableStateOf("") }
    val selected = devices.firstOrNull { it.id == selectedId } ?: devices.firstOrNull()
    var menuOpen by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var code by remember { mutableStateOf("") }
    var authorized by remember { mutableStateOf<Boolean?>(null) }
    var feedback by remember { mutableStateOf("") }

    LaunchedEffect(selected?.id) {
        code = ""
        feedback = ""
        val devId = selected?.id
        if (devId == null) {
            authorized = null
            return@LaunchedEffect
        }
        authorized = runCatching { repository.supportsAlma(devId) }.getOrNull()
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .wrapContentWidth(Alignment.CenterHorizontally).widthIn(max = 680.dp).fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Alma", fontSize = 27.sp, fontWeight = FontWeight.SemiBold, color = c.label)
            TextButton(onClick = onSwitchAgent) {
                Text("主控助手")
            }
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(20.dp))
                .tideBackground()
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = if (nativeAlma) "通过 U-Brain 加密隧道访问电脑端 Alma" else "需要 Android 9 及以上系统",
                fontSize = 15.sp,
                fontWeight = FontWeight.Medium,
                color = c.label,
            )
            Text(
                text = if (nativeAlma) {
                    "选择一台在线电脑并完成手机授权，即可在 Alma 中使用这台电脑的工作区、模型、文件和终端。"
                } else {
                    "当前系统版本不支持内置 Alma 客户端，可点右上角「主控助手」或切换到其他标签继续使用。"
                },
                fontSize = 13.sp,
                lineHeight = 19.sp,
                color = c.secondaryLabel,
            )
            if (nativeAlma) {
                Button(
                    onClick = onOpenAlma,
                    enabled = !connecting,
                    colors = ButtonDefaults.buttonColors(containerColor = c.accentSolid, contentColor = c.onAccent),
                ) {
                    Text(if (connecting) "正在连接 Alma…" else "打开 Alma")
                }
            }
        }

        if (nativeAlma) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(c.cardBg, RoundedCornerShape(14.dp))
                    .border(1.dp, c.border, RoundedCornerShape(14.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text("电脑端手机授权", fontSize = 15.sp, fontWeight = FontWeight.Medium, color = c.label)
                if (selected == null) {
                    Text(
                        "暂无在线且开启远程查看的电脑。请确认电脑端 U-Brain 在线，并在跨设备派活设置中开启远程查看并信任这台手机。",
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        color = c.secondaryLabel,
                    )
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(state.displayName(selected), fontSize = 14.sp, fontWeight = FontWeight.Medium, color = c.label)
                            Text(
                                text = when (authorized) {
                                    true -> "已开启 Alma 授权，可直接打开"
                                    false -> "尚未开启 Alma 授权"
                                    null -> "未确认授权状态，可先申请授权"
                                },
                                fontSize = 12.sp,
                                color = c.secondaryLabel,
                            )
                        }
                        if (devices.size > 1) {
                            OutlinedButton(onClick = { menuOpen = true }) {
                                Text("切换电脑")
                            }
                            DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                devices.forEach { dev ->
                                    DropdownMenuItem(
                                        text = { Text(state.displayName(dev)) },
                                        onClick = {
                                            selectedId = dev.id
                                            menuOpen = false
                                        },
                                    )
                                }
                            }
                        }
                    }

                    Text(
                        "点击「申请授权」后，在电脑端 U-Brain「Alma → 手机授权」刷新并核对下方 8 位识别码（5 分钟内有效）。",
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        color = c.secondaryLabel,
                    )

                    if (code.isNotEmpty()) {
                        Text(
                            text = code,
                            color = c.accentText,
                            fontSize = 26.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                    if (feedback.isNotEmpty()) {
                        Text(feedback, fontSize = 12.sp, color = c.secondaryLabel)
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            enabled = !busy,
                            onClick = {
                                scope.launch {
                                    busy = true
                                    feedback = ""
                                    runCatching {
                                        repository.mission(selected.id, "pair", JsonObject(emptyMap()))
                                    }.onSuccess { res ->
                                        code = res.str("code")
                                        authorized = runCatching { repository.supportsAlma(selected.id) }.getOrNull()
                                        feedback = if (authorized == true) "该电脑已授权，可直接点上方「打开 Alma」" else "已发送申请，请在电脑端核对识别码"
                                    }.onFailure { err ->
                                        feedback = err.message ?: "申请失败，请稍后重试"
                                    }
                                    busy = false
                                }
                            },
                        ) {
                            Text(if (code.isEmpty()) "申请授权" else "重新申请")
                        }
                        OutlinedButton(
                            enabled = !busy,
                            onClick = {
                                scope.launch {
                                    busy = true
                                    feedback = ""
                                    authorized = runCatching { repository.supportsAlma(selected.id) }.getOrNull()
                                    if (authorized == true) onOpenAlma()
                                    else feedback = "电脑端尚未开启这台手机的 Alma 权限"
                                    busy = false
                                }
                            },
                        ) {
                            Text("检查状态")
                        }
                    }
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }
}
