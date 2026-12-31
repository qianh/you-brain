package ai.youbrain.mobile

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.net.AppTab
import ai.youbrain.mobile.ui.*
import ai.youbrain.mobile.ui.components.*
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

class MobileReleaseTest {
    private val branch = GitBranch("release/2", "a".repeat(40))
    private val project = ReleaseProject("prod_advance", "demo", "https://git.example/demo.git", "dpaas", "dpaas", listOf(branch))
    private val draft = ReleaseDraft("prod_advance", project, branch, "发布 2", "publish")
    private val release = Release("123", 4, "demo", "发布 2", "prod_advance", branch.branch, branch.sha,
        project.git, "dpaas", "dpaas", "publish", "online", false, true, pid = "101", image = "a:v2")

    @Test fun layoutFollowsAvailableSpace() {
        assertFalse(useWorkspaceRail(390, 830))
        assertTrue(useWorkspaceRail(720, 830))
        assertTrue(useWorkspaceRail(905, 650))
        assertFalse(useWorkspaceRail(895, 330))
        assertTrue(useSplitPanes(720 - 76))
        assertFalse(useSplitPanes(440))
        assertTrue(allowExpandedRail(840, null))
        assertFalse(allowExpandedRail(840, 407))
        assertTrue(allowExpandedRail(960, 475))
        assertEquals(listOf(AppTab.AGENT, AppTab.TODOS, AppTab.DPAAS, AppTab.MAIL, AppTab.PUSHES),
            mainNavItems(1, 2).map { it.tab })
    }

    @Test fun immutableReviewRequiresExplicitTargetAndMatchingCommit() {
        assertFalse(ReleaseDraft().valid)
        assertFalse(draft.copy(env = "prod").valid)
        assertFalse(draft.copy(branch = branch.copy(sha = "b".repeat(40))).valid)
        assertFalse(draft.copy(name = "bad;name").valid)
        assertEquals(JsonPrimitive(branch.sha), draft.command("request")["sha"])
        assertEquals(JsonPrimitive("publish"), draft.command("request")["mode"])
        assertEquals(JsonPrimitive("package"), draft.copy(mode = "package").command("request")["mode"])
    }

    @Test fun actionsRespectApprovalsAndUncertainReceipts() {
        assertEquals(listOf("refresh","cancel","promote"), release.actions)
        assertEquals(listOf("refresh","confirm"), release.copy(env = "prod").actions)
        assertEquals(listOf("refresh","start"), release.copy(phase = "ready").actions)
        assertEquals(listOf("refresh"), release.copy(phase = "approval").actions)
        assertTrue(release.copy(busy = true).actions.isEmpty())
        val unknown = release.copy(phase = "uncertain", pending = "create", pid = null)
        assertEquals(listOf("attach"), unknown.actions)
        assertEquals(JsonNull, unknown.follow("attach", "abc")["pid"])
        assertEquals(listOf("refresh"), release.copy(phase = "uncertain", pending = "start").actions)
        assertEquals(JsonPrimitive(4), release.follow("cancel")["revision"])
        assertEquals(JsonPrimitive("101"), release.follow("promote")["pid"])
    }

    @Test fun lostReceiptOnlyReadsOriginalDeviceAndNeverAutoReleases() = runTest {
        val calls = mutableListOf<String>()
        var result = ReleaseBoard("ready", emptyList())
        val ws = ReleaseWorkspace({ device, path, _ ->
            calls.add(device + path)
            if (path == "/dpaas/action") throw IOException("disconnect")
            Json.encodeToString(result)
        }, this)
        val a = ws.session("a")
        a.draft = draft
        a.refresh()
        a.prepare()
        val cmd = requireNotNull(a.review)
        a.send(cmd)
        a.send(cmd)
        yield()
        assertNotNull(a.uncertain)
        assertFalse(ws.session("b").draft.valid)
        assertEquals(draft, ws.session("a").draft)
        a.refresh()
        a.prepare()
        assertNull(a.review)
        result = ReleaseBoard("ready", listOf(release.copy(id = cmd.id)))
        a.refresh()
        assertNull(a.uncertain)
        assertEquals(cmd.id, a.current?.id)
        assertEquals(1, calls.count { it == "a/dpaas/action" })
        assertTrue(calls.all { it.startsWith("a/") })
    }

    @Test fun missingServerReceiptRequiresCheckingAndReusesOriginalBuildId() = runTest {
        val s = ReleaseSession("a", { _, path, _ ->
            if (path == "/dpaas/action") throw ai.youbrain.mobile.net.MailRequestException("timeout", 500)
            Json.encodeToString(ReleaseBoard("ready", emptyList()))
        }, this)
        s.draft = draft
        s.refresh()
        s.prepare()
        val original = requireNotNull(s.review)
        s.send(original)
        yield()
        s.acknowledgeMissingReceipt()
        assertNotNull(s.uncertain)
        s.refresh()
        s.acknowledgeMissingReceipt()
        s.prepare()
        assertEquals(original, s.review)
        s.draft = draft.copy(mode = "package")
        s.prepare()
        assertNotEquals(original.id, s.review?.id)
    }

    @Test fun revokedPhoneCannotKeepItsConfirmationOpen() = runTest {
        var allowed = true
        val s = ReleaseSession("a", { _, _, _ ->
            if (!allowed) throw ai.youbrain.mobile.net.MailRequestException("revoked", 403)
            Json.encodeToString(ReleaseBoard("ready", listOf(release)))
        }, this)
        s.refresh()
        s.selected = release.id
        s.follow(release, "promote")
        allowed = false
        s.refresh()
        assertNull(s.board)
        assertNull(s.review)
        assertNull(s.current)
    }

    @Test fun existingRecordsDoNotTriggerAlertsAndOneCompletionOnlyNotifiesOnce() = runTest {
        var row = release
        val notifications = mutableListOf<String>()
        val session = ReleaseSession("a", { _, _, _ ->
            Json.encodeToString(ReleaseBoard("ready", listOf(row)))
        }, this) { device, r -> notifications.add(device + r.phase) }
        session.refresh()
        assertTrue(notifications.isEmpty())
        row = row.copy(busy = true, revision = 5)
        session.refresh()
        row = row.copy(busy = false, revision = 6)
        session.refresh()
        session.refresh()
        assertEquals(listOf("aonline"), notifications)
        val state = ai.youbrain.mobile.net.AppUiState(mutedAlerts = setOf("release"))
        assertFalse(state.alertsEnabled("release"))
        assertTrue(state.alertsEnabled("mail"))
        assertFalse(state.copy(mutedAlerts = setOf("all")).alertsEnabled("mail"))
    }

    @Test fun restartReconcilesPersistedRequestBeforeAnyNewBuild() = runTest {
        val markers = mutableMapOf<String, ReleaseReceipt>()
        var writable = true
        val receipts = object : ReceiptStore {
            override fun get(host: String) = markers[host]
            override suspend fun save(host: String, receipt: ReleaseReceipt): Boolean {
                if (writable) markers[host] = receipt
                return writable
            }
            override fun remove(host: String) { markers.remove(host) }
        }
        var posts = 0
        var rows = emptyList<Release>()
        val host: PhoneRequest = { id, path, _ ->
            if (path.endsWith("/action")) {
                assertNotNull(markers[id])
                posts++
                throw IOException("disconnected")
            }
            Json.encodeToString(ReleaseBoard("ready", rows))
        }
        val first = ReleaseWorkspace(host, this, receipts).session("a")
        first.refresh()
        first.draft = draft
        first.prepare()
        val original = requireNotNull(first.review)
        first.send(original)
        yield()
        val restored = ReleaseWorkspace(host, this, receipts)
        val s = restored.session("a")
        assertNull(restored.session("b").uncertain)
        assertEquals(original.id, s.uncertain?.id)
        s.draft = draft
        s.prepare()
        assertNull(s.review)
        rows = listOf(release.copy(id = original.id))
        s.refresh()
        assertEquals(original.id, s.current?.id)
        assertTrue(markers.isEmpty())
        writable = false
        s.prepare()
        s.send(requireNotNull(s.review))
        yield()
        assertNotNull(s.problem)
        assertEquals(1, posts)
    }

    @Test fun backgroundOnlyReadsBusyOriginalHostsAndStopsAfterCompletion() = runTest {
        var busy = true
        val calls = mutableListOf<String>()
        val settled = mutableListOf<String>()
        val ws = ReleaseWorkspace({ device, path, _ ->
            calls.add(device + path)
            Json.encodeToString(ReleaseBoard("ready", listOf(release.copy(busy = busy, revision = if (busy) 1 else 2))))
        }, this) { host, _ -> settled.add(host) }
        ws.session("a").refresh()
        ws.deviceId = "b"
        busy = false
        ws.pollPending(setOf("b"), this)
        ws.pollPending(setOf("a", "b"), this)
        yield()
        ws.pollPending(setOf("a", "b"), this)
        yield()
        assertEquals(listOf("a/dpaas/board", "a/dpaas/board"), calls)
        assertEquals(listOf("a"), settled)
        assertEquals("b", ws.deviceId)
    }

    @Test fun onlySlowDpaasReadsAndLoginUseLongerTimeouts() {
        fun timeout(path: String, method: String = "GET", target: String = "device") =
            ai.youbrain.mobile.net.responseHeadTimeout(target, path, method)
        assertTrue(timeout("/dpaas/project/gray/demo") > 90000)
        assertTrue(timeout("/dpaas/login", "POST") > 30000)
        assertTrue(timeout("/dpaas/projects/gray") > 30000)
        assertEquals(12000L, timeout("/dpaas/project/gray/demo", target = "t3"))
        assertEquals(25000L, timeout("/dpaas/action", "POST"))
    }

    @Test fun staleFollowUpIsNotSent() = runTest {
        var revision = 4
        val s = ReleaseSession("a", { _, path, _ ->
            assertEquals("/dpaas/board", path)
            Json.encodeToString(ReleaseBoard("ready", listOf(release.copy(revision = revision))))
        }, this)
        s.refresh()
        s.selected = release.id
        s.follow(release, "promote")
        revision++
        s.refresh()
        s.send(requireNotNull(s.review))
        assertNull(s.review)
        assertNotNull(s.problem)
    }
}
