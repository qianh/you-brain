// Original icons from Alma Android design/SymIcons.kt, MIT (yetone).
// Lucide shapes and original attribution in assets/LICENSE.mission-icons.txt.
package ai.youbrain.mobile.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.unit.dp

/** Stroke width in the 24-unit viewport (Lucide draws at 2; SF regular reads thinner). */
internal const val SYM_STROKE = 1.55f

private val Ink = SolidColor(Color.Black)

private inline fun icon(name: String, build: ImageVector.Builder.() -> Unit): ImageVector =
    ImageVector.Builder(
        name = name,
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f,
    ).apply(build).build()

/** Outline stroke, Lucide style. */
private fun ImageVector.Builder.s(d: String) {
    addPath(addPathNodes(d), stroke = Ink, strokeLineWidth = SYM_STROKE, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round)
}

/** Solid shape; holes are even-odd knock-outs. */
private fun ImageVector.Builder.f(d: String) {
    addPath(addPathNodes(d), fill = Ink, pathFillType = PathFillType.EvenOdd)
}

/** Built lazily, so only the glyphs a screen draws are ever parsed. */
internal object MissionIcons {
    val Plus: ImageVector by lazy { icon("plus") { s("M5 12L19 12M12 5L12 19") } }
    val Ellipsis: ImageVector by lazy { icon("ellipsis") { s("M11 12A1 1 0 1 0 13 12A1 1 0 1 0 11 12ZM18 12A1 1 0 1 0 20 12A1 1 0 1 0 18 12ZM4 12A1 1 0 1 0 6 12A1 1 0 1 0 4 12Z") } }
    val Check: ImageVector by lazy {
        icon("check") { addPath(addPathNodes("M5.1 12.6L9.9 18.4L18.9 5.6"), stroke = Ink, strokeLineWidth = 2.4f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) }
    }
    val Folder: ImageVector by lazy { icon("folder") { s("M3.19 15.93L3.19 6.76A1.78 1.78 0 0 1 4.98 4.98L8.07 4.98Q8.79 4.98 9.26 5.57L10.1 6.47L18.66 6.47A2.14 2.14 0 0 1 20.81 8.61L20.81 15.93A2.86 2.86 0 0 1 17.95 18.78L6.05 18.78A2.86 2.86 0 0 1 3.19 15.93ZM5.46 9.14L18.66 9.14") } }
    val X: ImageVector by lazy { icon("x") { s("M18 6L6 18M6 6L18 18") } }
    val Search: ImageVector by lazy { icon("search") { s("M21 21L16.66 16.66M3 11A8 8 0 1 0 19 11A8 8 0 1 0 3 11Z") } }
    val Camera: ImageVector by lazy { icon("camera") { s("M13.997 4A2 2 0 0 1 15.757 5.05L16.243 5.95A2 2 0 0 0 18.003 7L20 7A2 2 0 0 1 22 9L22 18A2 2 0 0 1 20 20L4 20A2 2 0 0 1 2 18L2 9A2 2 0 0 1 4 7L5.997 7A2 2 0 0 0 7.756 5.952L8.245 5.048A2 2 0 0 1 10.004 4ZM9 13A3 3 0 1 0 15 13A3 3 0 1 0 9 13Z") } }
    val PhotoOnRectangle: ImageVector by lazy { icon("photo-on-rectangle") {
        s("M3.0 16.4L2.9 16.4A2.4 2.4 0 0 1 0.5 14L0.5 4.95A2.4 2.4 0 0 1 2.9 2.55L16.1 2.55A2.4 2.4 0 0 1 18.5 4.95L18.5 5.2")
        s("M7.5 7L20.9 7A2.6 2.6 0 0 1 23.5 9.6L23.5 18.85A2.6 2.6 0 0 1 20.9 21.45L7.5 21.45A2.6 2.6 0 0 1 4.9 18.85L4.9 9.6A2.6 2.6 0 0 1 7.5 7Z")
        f("M4.9 18.4L10.3 14.0L13.4 16.6L18.0 12.2L23.5 17.4L23.5 18.85A2.6 2.6 0 0 1 20.9 21.45L7.5 21.45A2.6 2.6 0 0 1 4.9 18.85Z")
        f("M9.8 11.75A1.9 1.9 0 1 0 13.6 11.75A1.9 1.9 0 1 0 9.8 11.75Z")
    } }
    val File: ImageVector by lazy { icon("file") { s("M6 22A2 2 0 0 1 4 20L4 4A2 2 0 0 1 6 2L14 2A2.4 2.4 0 0 1 15.704 2.706L19.292 6.294A2.4 2.4 0 0 1 20 8L20 20A2 2 0 0 1 18 22ZM14 2L14 7A1 1 0 0 0 15 8L20 8") } }
    val PlayFill: ImageVector by lazy { icon("PlayFill") { f("M7 4.75L7 19.25A1.15 1.15 0 0 0 8.74 20.24L20.6 13A1.15 1.15 0 0 0 20.6 11L8.74 3.76A1.15 1.15 0 0 0 7 4.75Z") } }
    val MicFill: ImageVector by lazy { icon("MicFill") { f("M11.828 1.229L11.259 1.299L10.707 1.453L10.185 1.69L9.705 2.003L9.278 2.385L8.913 2.827L8.62 3.32L8.404 3.851L8.272 4.409L8.225 4.98L8.225 12.02L8.306 12.779L8.539 13.507L8.891 14.14L9.385 14.722L9.987 15.193L10.671 15.533L11.409 15.728L12.02 15.775L12.591 15.728L13.149 15.596L13.68 15.38L14.173 15.087L14.615 14.722L14.997 14.295L15.31 13.815L15.547 13.293L15.701 12.741L15.771 12.172L15.775 4.98L15.694 4.221L15.461 3.493L15.109 2.86L14.615 2.278L14.013 1.807L13.329 1.467L12.591 1.272Z"); s("M12 19L12 22M19 10L19 12A7 7 0 0 1 5 12L5 10") } }
    val Brain: ImageVector by lazy { icon("brain") { s("M12 18L12 5M15 13A4.17 4.17 0 0 1 12 9A4.17 4.17 0 0 1 9 13M17.707 6.294A3 3 0 1 0 12 5A3 3 0 1 0 6.293 6.294M17.996 5.125A4 4 0 0 1 20.522 10.895M18 18A4 4 0 0 0 20 10.535M19.967 17.482A4 4 0 1 1 12 17.999A4 4 0 1 1 4.033 17.482M6 18A4 4 0 0 1 4 10.535M6.004 5.125A4 4 0 0 0 3.478 10.895") } }
    val ChevronLeft: ImageVector by lazy { icon("chevron-left") { s("M15 18L9 12L15 6") } }
    val ChevronRight: ImageVector by lazy { icon("chevron-right") { s("M9 18L15 12L9 6") } }
    val ChevronDown: ImageVector by lazy { icon("chevron-down") { s("M6 9L12 15L18 9") } }
    val Copy: ImageVector by lazy { icon("copy") { s("M10 8L20 8A2 2 0 0 1 22 10L22 20A2 2 0 0 1 20 22L10 22A2 2 0 0 1 8 20L8 10A2 2 0 0 1 10 8ZM4 16C2.9 16 2 15.1 2 14L2 4C2 2.9 2.9 2 4 2L14 2C15.1 2 16 2.9 16 4") } }
    val Pin: ImageVector by lazy { icon("pin") { s("M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z") } }
    val Archive: ImageVector by lazy { icon("archive") { s("M3 3h18a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4") } }
    val Clock: ImageVector by lazy { icon("clock") { s("M2 12A10 10 0 1 0 22 12A10 10 0 1 0 2 12ZM12 6L12 12L16 14") } }
    val ArrowUpBold: ImageVector by lazy {
        icon("arrow-up-bold") { addPath(addPathNodes("M6.4 10.6L12 5L17.6 10.6M12 19L12 5"), stroke = Ink, strokeLineWidth = 2.8f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) }
    }
    val Reply: ImageVector by lazy { icon("reply") { s("M9 17L4 12L9 7M20 18L20 16A4 4 0 0 0 16 12L4 12") } }
}
