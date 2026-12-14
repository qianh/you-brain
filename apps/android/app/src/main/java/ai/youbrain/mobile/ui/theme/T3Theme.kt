package ai.youbrain.mobile.ui.theme

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb

internal fun IosColors.t3ThemeScript(): String {
    fun Color.hex() = "#" + (toArgb() and 0xffffff).toString(16).padStart(6, '0')
    val css = buildString {
        append("html:root,html:root [data-app-sidebar]{")
        fun properties(color: Color, vararg names: String) {
            for (name in names) append("--$name:${color.hex()} !important;")
        }
        properties(groupedBg, "background", "app-chrome-background", "toolbar-background")
        properties(label, "foreground", "toolbar-foreground", "toolbar-control-foreground", "card-foreground",
            "popover-foreground", "secondary-foreground", "accent-foreground", "message-foreground", "sidebar-foreground")
        properties(cardBg, "surface-raised", "toolbar-control", "card", "popover", "sidebar-row-selected", "sidebar-row-active")
        properties(s2, "secondary", "muted", "accent", "toolbar-control-hover", "sidebar", "sidebar-stage-fade", "code-background")
        properties(s3, "message-surface", "sidebar-control-surface", "sidebar-row-hover")
        properties(secondaryLabel, "muted-foreground", "placeholder", "sidebar-muted-foreground")
        properties(separator, "border", "toolbar-border", "sidebar-border", "input")
        properties(accentSolid, "primary", "message-action", "message-action-hover")
        properties(Color.White, "primary-foreground", "message-action-foreground")
        properties(accentText, "ring")
        append("}html:root body{background-color:${groupedBg.hex()} !important}")
    }
    return """
        (() => {
          if (location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') return;
          const root = document.documentElement;
          const style = document.getElementById('ubrain-theme') || document.createElement('style');
          style.id = 'ubrain-theme';
          style.textContent = '$css';
          if (!style.isConnected) (document.head || root).appendChild(style);
          root.classList.toggle('dark', $isDark);
          root.style.colorScheme = '${if (isDark) "dark" else "light"}';
        })();
    """.trimIndent()
}
