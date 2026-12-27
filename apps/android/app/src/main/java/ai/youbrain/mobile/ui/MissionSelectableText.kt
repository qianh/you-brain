// Port of Alma chat/SelectableScrollText and agents/AgentFileQuoteSheet (MIT).
// Copyright (c) 2025-2026 yetone. See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.ui.theme.IosTheme
import android.graphics.Typeface
import android.util.TypedValue
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.viewinterop.AndroidView

import android.content.Context
import android.text.Selection
import android.text.Spannable
import android.text.method.LinkMovementMethod
import android.text.method.Touch
import android.text.style.ClickableSpan
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.ViewConfiguration
import android.widget.OverScroller
import android.widget.TextView
import kotlin.math.abs

/**
 * Select Text's text, scrolling itself (Discord: flyingcrp, on 4.67 and
 * before; SelectTextDragTest). Three things the platform doesn't do for a
 * long selectable text, measured on an emulator:
 * - a drag-select (long press, then drag) held at the top or bottom edge
 *   stopped at what showed; here the text scrolls on under the finger and
 *   the selection follows it ([edgeTick]);
 * - a selection handle dragged to the edge stopped there too; here each
 *   move of the handle near the edge scrolls a line on ([onSelectionChanged]);
 * - scrolling with something selected dropped the selection:
 *   LinkMovementMethod removes it on any touch that isn't on a link
 *   ([KeepSelection]).
 * Drags scroll through the movement method; this adds the fling it lacks,
 * claims touches from the sheet's drag-to-dismiss while the text can
 * scroll, and hands a pull down at the top back to the sheet.
 */
private open class SelectableScrollText(context: Context) : TextView(context) {
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private val minFling = ViewConfiguration.get(context).scaledMinimumFlingVelocity
    private val maxFling = ViewConfiguration.get(context).scaledMaximumFlingVelocity
    private val scroller = OverScroller(context)
    private var velocity: VelocityTracker? = null
    private var downY = 0f
    private var downScroll = 0
    private var selectionMoved = false
    private var released = false
    private var touching = false
    /** The last finger event of a drag-select, replayed while the text scrolls under it. */
    private var lastMove: MotionEvent? = null
    private val edge = 56 * context.resources.displayMetrics.density
    private val edgeTick = object : Runnable {
        override fun run() {
            val ev = lastMove ?: return
            val step = edgeStep(ev.y)
            if (step == 0) return
            val to = (scrollY + step).coerceIn(0, maxScroll)
            if (to == scrollY) return
            scrollTo(0, to)
            // The finger hasn't moved, the text has: tell the selection.
            val replay = MotionEvent.obtain(ev).apply { setLocation(ev.x, ev.y) }
            super@SelectableScrollText.dispatchTouchEvent(replay)
            replay.recycle()
            postOnAnimation(this)
        }
    }

    init {
        isVerticalScrollBarEnabled = true
        isVerticalFadingEdgeEnabled = false
    }

    private val maxScroll: Int
        get() {
            val l = layout ?: return 0
            return (l.height + totalPaddingTop + totalPaddingBottom - height).coerceAtLeast(0)
        }

    /** How far to scroll this frame for a finger at [y]: faster the deeper into the edge band. */
    private fun edgeStep(y: Float): Int {
        val max = edge / 4
        return when {
            y > height - edge -> (max * ((y - (height - edge)) / edge).coerceIn(0.25f, 1f)).toInt().coerceAtLeast(1)
            y < edge -> -(max * ((edge - y) / edge).coerceIn(0.25f, 1f)).toInt().coerceAtLeast(1)
            else -> 0
        }
    }

    private var lastSel = -1 to -1

    override fun onSelectionChanged(selStart: Int, selEnd: Int) {
        super.onSelectionChanged(selStart, selEnd)
        selectionMoved = true
        val (a, b) = lastSel
        lastSel = selStart to selEnd
        // A handle drag: its touches go to the handle's own window, not here.
        if (touching || selStart == selEnd || selStart < 0 || a < 0) return
        val l = layout ?: return
        val moved = when {
            selEnd != b && selStart == a -> selEnd
            selStart != a && selEnd == b -> selStart
            else -> return
        }
        val line = l.getLineForOffset(moved)
        val top = l.getLineTop(line) + totalPaddingTop - scrollY
        val bottom = l.getLineBottom(line) + totalPaddingTop - scrollY
        val lineH = l.getLineBottom(line) - l.getLineTop(line)
        val to = when {
            bottom > height - edge -> scrollY + lineH
            top < edge -> scrollY - lineH
            else -> return
        }.coerceIn(0, maxScroll)
        if (to != scrollY) post { scrollTo(0, to) }
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                touching = true
                scroller.forceFinished(true)
                downY = ev.y
                downScroll = scrollY
                selectionMoved = false
                released = false
                velocity?.recycle()
                velocity = VelocityTracker.obtain()
                if (maxScroll > 0) parent?.requestDisallowInterceptTouchEvent(true)
            }
            MotionEvent.ACTION_MOVE -> {
                // A pull down with the text at its top is the sheet's.
                if (!released && scrollY == 0 && downScroll == 0 && ev.y - downY > slop && !selectionMoved) {
                    released = true
                    parent?.requestDisallowInterceptTouchEvent(false)
                }
                // A drag-select at the edge: keep the text coming.
                if (selectionMoved && hasSelection() && maxScroll > 0) {
                    val had = lastMove != null && edgeStep(lastMove!!.y) != 0
                    lastMove?.recycle()
                    lastMove = MotionEvent.obtain(ev)
                    if (!had && edgeStep(ev.y) != 0) postOnAnimation(edgeTick)
                }
            }
        }
        velocity?.addMovement(ev)
        val handled = super.dispatchTouchEvent(ev)
        if (ev.actionMasked == MotionEvent.ACTION_UP || ev.actionMasked == MotionEvent.ACTION_CANCEL) {
            touching = false
            removeCallbacks(edgeTick)
            lastMove?.recycle()
            lastMove = null
            val v = velocity
            velocity = null
            if (v != null && ev.actionMasked == MotionEvent.ACTION_UP && !selectionMoved && scrollY != downScroll) {
                v.computeCurrentVelocity(1000, maxFling.toFloat())
                val vy = -v.yVelocity
                if (abs(vy) > minFling) fling(vy.toInt())
            }
            v?.recycle()
        }
        return handled
    }

    private fun fling(vy: Int) {
        scroller.fling(0, scrollY, 0, vy, 0, 0, 0, maxScroll)
        postInvalidateOnAnimation()
    }

    override fun computeScroll() {
        super.computeScroll()
        if (scroller.computeScrollOffset()) {
            scrollTo(0, scroller.currY.coerceIn(0, maxScroll))
            postInvalidateOnAnimation()
        }
    }
}

/**
 * LinkMovementMethod, minus its habit of removing the selection on every
 * touch that misses a link: a scroll with a passage selected lost it. A
 * drag off the links only scrolls ([Touch]); a tap off them still clears
 * the selection, as before.
 */
private object KeepSelection : LinkMovementMethod() {
    private var downX = 0f
    private var downY = 0f
    private var downScroll = 0

    override fun onTouchEvent(widget: TextView, buffer: Spannable, event: MotionEvent): Boolean {
        val a = event.actionMasked
        if (a == MotionEvent.ACTION_DOWN) {
            downX = event.x; downY = event.y; downScroll = widget.scrollY
        }
        if (a == MotionEvent.ACTION_UP || a == MotionEvent.ACTION_DOWN) {
            val x = event.x.toInt() - widget.totalPaddingLeft + widget.scrollX
            val y = event.y.toInt() - widget.totalPaddingTop + widget.scrollY
            val l = widget.layout ?: return Touch.onTouchEvent(widget, buffer, event)
            val line = l.getLineForVertical(y)
            val off = l.getOffsetForHorizontal(line, x.toFloat())
            val onLink = buffer.getSpans(off, off, ClickableSpan::class.java).isNotEmpty()
            val selected = Selection.getSelectionStart(buffer) != Selection.getSelectionEnd(buffer)
            // With a passage selected a tap on a link stays a tap on the text.
            if (!onLink || selected) {
                val slop = ViewConfiguration.get(widget.context).scaledTouchSlop
                val tap = abs(event.x - downX) < slop && abs(event.y - downY) < slop && widget.scrollY == downScroll
                if (a == MotionEvent.ACTION_UP && tap) Selection.removeSelection(buffer)
                return Touch.onTouchEvent(widget, buffer, event)
            }
        }
        return super.onTouchEvent(widget, buffer, event)
    }
}


private const val FILE_QUOTE_ID = 0x51A1
private const val FILE_REFERENCE_ID = 0x51A2

@Composable
internal fun MissionFileSelectableText(text: String, modifier: Modifier, onSelection: (Int, Int) -> Unit, onPick: (Boolean) -> Unit) {
    val label = IosTheme.colors.label.toArgb()
    val currentSelection by rememberUpdatedState(onSelection)
    val currentPick by rememberUpdatedState(onPick)
    AndroidView(
        factory = { ctx ->
            val view = object : SelectableScrollText(ctx) {
                override fun onSelectionChanged(selStart: Int, selEnd: Int) {
                    super.onSelectionChanged(selStart, selEnd)
                    currentSelection(minOf(selStart, selEnd).coerceAtLeast(0), maxOf(selStart, selEnd).coerceAtLeast(0))
                }
            }
            view.apply {
                // Quote and Add as Reference first over a selection, then
                // the system's own (Copy, Translate…).
                customSelectionActionModeCallback = object : android.view.ActionMode.Callback {
                    override fun onCreateActionMode(mode: android.view.ActionMode, menu: android.view.Menu): Boolean {
                        menu.add(android.view.Menu.NONE, FILE_QUOTE_ID, 0, "引用原文")
                        menu.add(android.view.Menu.NONE, FILE_REFERENCE_ID, 1, "添加为引用")
                        return true
                    }
                    override fun onPrepareActionMode(mode: android.view.ActionMode, menu: android.view.Menu) = false
                    override fun onActionItemClicked(mode: android.view.ActionMode, item: android.view.MenuItem): Boolean {
                        val kind = when (item.itemId) {
                            FILE_QUOTE_ID -> false
                            FILE_REFERENCE_ID -> true
                            else -> return false
                        }
                        currentSelection(minOf(selectionStart, selectionEnd).coerceAtLeast(0), maxOf(selectionStart, selectionEnd).coerceAtLeast(0))
                        currentPick(kind)
                        mode.finish()
                        return true
                    }
                    override fun onDestroyActionMode(mode: android.view.ActionMode) {}
                }
                setTextIsSelectable(true)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                typeface = Typeface.MONOSPACE
                val d = ctx.resources.displayMetrics.density
                setPadding((16 * d).toInt(), (12 * d).toInt(), (16 * d).toInt(), (32 * d).toInt())
                setLineSpacing(3 * d, 1f)
                autoLinkMask = 0
                movementMethod = KeepSelection
                contentDescription = "fileQuote.text"
            }
            view
        },
        update = { view ->
            view.setTextColor(label)
            if (view.tag != text) {
                view.tag = text
                view.setText(text, TextView.BufferType.SPANNABLE)
            }
        },
        modifier = modifier,
    )
}
