package ai.youbrain.mobile

import ai.youbrain.mobile.ui.NormPoint
import ai.youbrain.mobile.ui.PanScrollSplit
import ai.youbrain.mobile.ui.RdTwoFingerGesture
import ai.youbrain.mobile.ui.RemoteDesktopMath
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteDesktopMathTest {
    @Test
    fun directTapsTargetTheFingerAndIgnoreBlackBars() {
        val box = RemoteDesktopMath.computeVideoBox(1000f, 1000f, 2000, 1000)
        fun hit(touchX: Float, touchY: Float, scale: Float = 1f) =
            RemoteDesktopMath.directHit(touchX, touchY, 1000f, 1000f, box, scale, 0f, 0f)
        assertEquals(NormPoint(0.8f, 0.2f), hit(800f, 350f))
        assertEquals(null, hit(800f, 100f))
        assertEquals(NormPoint(0.65f, 0.1f), hit(800f, 100f, 2f))
        assertTrue(RemoteDesktopMath.isDoubleTap(180, 5f, 8f))
        assertTrue(!RemoteDesktopMath.isDoubleTap(110, 200f, 8f))
        assertTrue(!RemoteDesktopMath.isDoubleTap(400, 1f, 8f))
    }

    @Test
    fun computeVideoBoxHandlesLetterboxAndPillarbox() {
        // 16:9 video in portrait 1080x1920 container -> letterbox top/bottom
        val portrait = RemoteDesktopMath.computeVideoBox(1080f, 1920f, 1920, 1080)
        assertEquals(0f, portrait.left, 0.01f)
        assertEquals(1080f, portrait.width, 0.01f)
        assertEquals(607.5f, portrait.height, 0.01f)
        assertEquals((1920f - 607.5f) * 0.5f, portrait.top, 0.01f)

        // 4:3 video in 2400x1080 ultrawide landscape phone -> pillarbox left/right
        val landscape = RemoteDesktopMath.computeVideoBox(2400f, 1080f, 1440, 1080)
        assertEquals(0f, landscape.top, 0.01f)
        assertEquals(1080f, landscape.height, 0.01f)
        assertEquals(1440f, landscape.width, 0.01f)
        assertEquals(480f, landscape.left, 0.01f)
    }

    @Test
    fun directTouchRoundTripsWithZoomAndPan() {
        val cw = 1080f
        val ch = 2200f
        val box = RemoteDesktopMath.computeVideoBox(cw, ch, 1920, 1080)
        val scale = 2.4f
        val (panX, panY) = RemoteDesktopMath.clampPan(180f, -260f, cw, ch, scale)

        val target = NormPoint(0.28f, 0.74f)
        val (sx, sy) = RemoteDesktopMath.normalizedToScreen(
            normX = target.x,
            normY = target.y,
            containerWidth = cw,
            containerHeight = ch,
            box = box,
            scale = scale,
            panX = panX,
            panY = panY,
        )
        val recovered = RemoteDesktopMath.screenToNormalizedDirect(
            touchX = sx,
            touchY = sy,
            containerWidth = cw,
            containerHeight = ch,
            box = box,
            scale = scale,
            panX = panX,
            panY = panY,
        )
        assertEquals(target.x, recovered.x, 1e-4f)
        assertEquals(target.y, recovered.y, 1e-4f)
    }

    @Test
    fun trackpadBallisticGainAcceleratesFastSwipesAndClamps() {
        val origin = NormPoint(0.5f, 0.5f)
        val slow = RemoteDesktopMath.applyTrackpadDelta(origin, deltaXDp = 2f, deltaYDp = 0f, referenceWidthDp = 380f)
        val fast = RemoteDesktopMath.applyTrackpadDelta(origin, deltaXDp = 20f, deltaYDp = 0f, referenceWidthDp = 380f)

        val slowStepPerDp = (slow.x - 0.5f) / 2f
        val fastStepPerDp = (fast.x - 0.5f) / 20f
        assertTrue("Fast swipe should have higher per-dp gain than slow nudge", fastStepPerDp > slowStepPerDp)

        val clamped = RemoteDesktopMath.applyTrackpadDelta(origin, deltaXDp = -9999f, deltaYDp = 9999f)
        assertEquals(0f, clamped.x, 1e-6f)
        assertEquals(1f, clamped.y, 1e-6f)
    }

    @Test
    fun clampPanAndScrollPixelsStayWithinBounds() {
        assertEquals(0f to 0f, RemoteDesktopMath.clampPan(120f, -80f, 1000f, 800f, 1.0f))
        assertEquals(500f to -400f, RemoteDesktopMath.clampPan(999f, -999f, 1000f, 800f, 2.0f))

        val (dx, dy) = RemoteDesktopMath.toMacScrollPixels(10f, -25f)
        assertEquals(24, dx)
        assertEquals(-60, dy)
    }

    @Test
    fun followCursorPanKeepsCursorVisibleWhenZoomed() {
        val cw = 1000f
        val ch = 800f
        val box = RemoteDesktopMath.computeVideoBox(cw, ch, 1000, 800)
        // 未放大：不平移
        assertEquals(0f to 0f, RemoteDesktopMath.followCursorPan(NormPoint(0.99f, 0.99f), cw, ch, box, 1f, 30f, 30f))

        // 2 倍居中放大，光标在右下角：画面向左上平移直到光标回到留白内
        val cursor = NormPoint(0.95f, 0.95f)
        val (px, py) = RemoteDesktopMath.followCursorPan(cursor, cw, ch, box, 2f, 0f, 0f)
        val (sx, sy) = RemoteDesktopMath.normalizedToScreen(cursor.x, cursor.y, cw, ch, box, 2f, px, py)
        assertTrue(px < 0f && py < 0f)
        assertTrue(sx <= cw * 0.9f + 0.5f && sy <= ch * 0.9f + 0.5f)

        // 光标已在可见区中部：不动
        assertEquals(10f to -20f, RemoteDesktopMath.followCursorPan(NormPoint(0.5f, 0.5f), cw, ch, box, 2f, 10f, -20f))
    }

    @Test
    fun panThenScrollPansZoomedViewBeforeScrollingRemote() {
        val cw = 1000f
        val ch = 800f
        // 未放大：全部交给远端滚动
        assertEquals(
            PanScrollSplit(0f, 0f, 30f, -40f),
            RemoteDesktopMath.panThenScroll(30f, -40f, 0f, 0f, cw, ch, 1f),
        )
        // 2 倍放大（可平移 ±500, ±400）：位移全部用于平移，不滚远端
        assertEquals(
            PanScrollSplit(130f, -140f, 0f, 0f),
            RemoteDesktopMath.panThenScroll(30f, -40f, 100f, -100f, cw, ch, 2f),
        )
        // 横向到边：剩下的横向位移滚远端，纵向仍平移
        assertEquals(
            PanScrollSplit(500f, -10f, 30f, 0f),
            RemoteDesktopMath.panThenScroll(50f, -10f, 480f, 0f, cw, ch, 2f),
        )
    }

    @Test
    fun classifyTwoFingerSeparatesPinchFromScroll() {
        val slop = 8f
        assertEquals(RdTwoFingerGesture.UNDECIDED, RemoteDesktopMath.classifyTwoFinger(3f, 4f, slop))
        assertEquals(RdTwoFingerGesture.SCROLL, RemoteDesktopMath.classifyTwoFinger(2f, 12f, slop))
        assertEquals(RdTwoFingerGesture.ZOOM, RemoteDesktopMath.classifyTwoFinger(20f, 5f, slop))
        // 间距变化小于重心位移时仍判为滚动
        assertEquals(RdTwoFingerGesture.SCROLL, RemoteDesktopMath.classifyTwoFinger(14f, 30f, slop))
    }
}
