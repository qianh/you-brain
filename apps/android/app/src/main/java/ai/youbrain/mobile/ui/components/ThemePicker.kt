package ai.youbrain.mobile.ui.components

import ai.youbrain.mobile.R
import ai.youbrain.mobile.ui.theme.IosTheme
import ai.youbrain.mobile.ui.theme.ThemeGroup
import ai.youbrain.mobile.ui.theme.ThemeMode
import ai.youbrain.mobile.ui.theme.resolveThemeColors
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ThemePicker(
    current: ThemeMode,
    onSelect: (String) -> Unit,
    trigger: @Composable (open: () -> Unit) -> Unit,
) {
    var open by rememberSaveable { mutableStateOf(false) }
    trigger { open = true }
    if (!open) return

    val colors = IosTheme.colors
    val systemDark = isSystemInDarkTheme()
    var group by rememberSaveable { mutableStateOf(current.group) }
    ModalBottomSheet(
        modifier = Modifier.statusBarsPadding(),
        onDismissRequest = { open = false },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.groupedBg,
        contentColor = colors.label,
        scrimColor = colors.scrim,
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("主题", fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
            Text(current.label, modifier = Modifier.weight(1f).padding(start = 10.dp), fontSize = 14.sp, color = colors.secondaryLabel)
            IconButton(onClick = { open = false }) {
                Icon(IosIcons.Close, contentDescription = "关闭主题选择", modifier = Modifier.size(20.dp))
            }
        }
        IosSegmentedControl(
            items = ThemeGroup.entries.map { it.name to it.label },
            selectedKey = group.name,
            onSelect = { group = ThemeGroup.valueOf(it) },
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        )
        LazyVerticalGrid(
            columns = GridCells.Adaptive(142.dp * LocalDensity.current.fontScale.coerceAtLeast(1f)),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 24.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.fillMaxWidth().selectableGroup(),
        ) {
            items(
                items = ThemeMode.entries.filter { it.group == group },
                key = { it.id },
                span = { GridItemSpan(if (it == ThemeMode.SYSTEM) maxLineSpan else 1) },
            ) { mode ->
                ThemeSwatch(mode, systemDark, selected = mode == current, onClick = { onSelect(mode.id) })
            }
        }
    }
}

@Composable
private fun ThemeSwatch(mode: ThemeMode, systemDark: Boolean, selected: Boolean, onClick: () -> Unit) {
    val preview = resolveThemeColors(mode, systemDark)
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier = Modifier
            .clip(shape)
            .background(Brush.linearGradient(listOf(preview.railStart, preview.cardBg, preview.railEnd)))
            .border(if (selected) 1.5.dp else almaHairlineWidth, if (selected) preview.accent else preview.border, shape)
            .selectable(selected, role = Role.RadioButton, onClick = onClick)
            .padding(14.dp),
    ) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Icon(painterResource(R.drawable.ic_ubrain_brand), contentDescription = null, tint = preview.brand, modifier = Modifier.size(28.dp))
            if (selected) {
                Icon(IosIcons.CheckCircle, contentDescription = null, tint = preview.brand, modifier = Modifier.size(20.dp))
            }
        }
        Text(mode.label, modifier = Modifier.padding(top = 10.dp), color = preview.label, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        Text(
            text = if (mode == ThemeMode.SYSTEM) "当前：${if (systemDark) "深色" else "浅色"}" else mode.subtitle,
            color = preview.secondaryLabel,
            fontSize = 13.sp,
            lineHeight = 18.sp,
        )
    }
}
