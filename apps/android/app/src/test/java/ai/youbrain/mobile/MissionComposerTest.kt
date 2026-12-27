package ai.youbrain.mobile

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.util.UUID

class MissionComposerTest {
    private val caps = buildJsonObject { put("attachments", true); put("agent", true) }
    private val ref = MissionFile.new("photo.png", "image/png", 4)
    private fun id() = UUID.randomUUID().toString()

    @Test
    fun attachmentsOnlyAndLegacyHost() {
        val start = MissionDraft().payload(caps, listOf(ref))
        assertEquals("", start.str("brief"))
        assertEquals(ref.metadata(), start.rows("attachments").single())
        val follow = missionMessage("", listOf(ref), caps)
        assertFalse("note" in follow)
        assertEquals(ref.metadata(), follow.rows("attachments").single())
        assertTrue(runCatching { MissionDraft().payload() }.isFailure)
        assertTrue(runCatching { MissionDraft("文字").payload(attachments = listOf(ref)) }.isFailure)
        assertFalse("attachments" in MissionDraft("兼容").payload())
        assertTrue(runCatching { missionMessage("", List(7) { ref.copy(id = id()) }, caps) }.isFailure)
        assertTrue(runCatching { missionMessage("", listOf(ref, ref), caps) }.isFailure)
        assertTrue(runCatching { ref.copy(size = 30_000_001) }.isFailure)
        assertTrue(runCatching { ref.copy(name = "../file") }.isFailure)
        assertEquals(200_000_000, ref.copy(mime = "video/mp4", size = 200_000_000).size)
    }

    @Test
    fun rejectsTruncatedOrMisorderedReads() = runBlocking {
        val bytes = ByteArrayOutputStream()
        suspend fun read(offset: Int, complete: Boolean) = downloadMissionFile(bytes, ref, {
            buildJsonObject { put("data", "AQIDBA=="); put("offset", offset); put("complete", complete) }
        }) {}
        assertTrue(runCatching { read(8, true) }.isFailure)
        assertTrue(runCatching { read(4, false) }.isFailure)
        assertEquals(0, bytes.size())
        read(4, true)
        assertArrayEquals(byteArrayOf(1, 2, 3, 4), bytes.toByteArray())
    }

    @Test
    fun submitOnlyClearsConfirmedDraftAndNeverApprovesOperations() = runBlocking {
        val task = buildJsonObject { put("id", id()); put("version", 2); put("status", "passed") }
        val options = buildJsonObject { put("capabilities", caps); putJsonArray("providers") {} }
        var reject = true
        var requests = 0
        val screen = MissionSession({ _, body ->
            requests++
            check(!reject) { "测试断线" }
            assertNotNull(body)
            task
        }, this, "new")
        screen.options = options
        screen.edit("保留消息")
        screen.submit()
        yield()
        assertEquals("保留消息", screen.input.text)
        assertEquals("测试断线", screen.error)
        reject = false
        screen.submit()
        yield()
        assertEquals(task.str("id"), screen.route)
        assertTrue(screen.drafts.input("new").text.isEmpty())
        screen.edit("另一条消息")
        screen.navigate("new")
        assertEquals("", screen.input.text)
        screen.navigate(task.str("id"), task)
        assertEquals("另一条消息", screen.input.text)
        val approval = JsonObject(task + mapOf("waiting" to JsonPrimitive("operation"), "status" to JsonPrimitive("paused")))
        screen.task = approval
        screen.submit(approval)
        yield()
        assertEquals(2, requests)
        assertEquals("另一条消息", screen.input.text)
        screen.handleDenied(MissionFailure("TRUST_REQUIRED", "已撤销"))
        assertEquals("", screen.input.text)
    }

    @Test
    fun commandsQuotesAndSectionsMatchTheActiveTask() {
        assertEquals("model", missionSlashQuery("/model"))
        assertNull(missionSlashQuery("/model name"))
        assertEquals("file" to 3, missionMentionQuery("引用 @file", '@'))
        assertNull(missionMentionQuery("a@work", '@'))
        assertEquals("@test.txt:2-3", missionFileQuote("test.txt", "a\nb\nc", 2, 5, true))
        assertEquals("> b\n> c\n>\n> — test.txt:2-3", missionFileQuote("test.txt", "a\nb\nc", 2, 5, false))
        val later = buildJsonObject { put("laterUntil", 1000); put("project", "A") }
        val active = buildJsonObject { put("status", "running"); put("project", "B") }
        val archived = buildJsonObject { put("archived", true); put("status", "passed"); put("project", "C") }
        val pinned = buildJsonObject { put("pinned", true) }
        val list = listOf(later, active, archived, pinned)
        val groups = missionGroups(list, "", false, false, false, 900)
        assertEquals(listOf("置顶", "进行中", "稍后"), groups.keys.toList())
        assertEquals(listOf(archived), missionGroups(list, "C", true, false, false, 900).values.single())
        assertEquals(listOf(later), missionGroups(list, "A", false, true, false, 1000)["项目 · A"])
    }

    @Test
    fun searchDateAndReplyFilesAreScoped() {
        assertEquals(listOf(0..4), MissionFind.ranges("café", "Cafe\u0301"))
        assertEquals(listOf(1..5), MissionFind.ranges("don't", " don’t"))
        val now = java.time.Instant.parse("2026-12-26T16:30:00Z")
        val zone = java.time.ZoneId.of("Asia/Shanghai")
        assertEquals("昨天", missionTimeSection(now.minusSeconds(3600), now, zone))
        assertEquals(3, laterChoices(now.atZone(zone)).size)
        assertEquals(2, laterChoices(now.atZone(zone).withHour(18)).size)
        val next = ref.copy(id = id())
        val task = buildJsonObject {
            putJsonObject("request") {
                putJsonArray("attachments") { add(ref.metadata()); add(next.metadata()) }
            }
            putJsonArray("notes") { add("追加") }
            putJsonObject("noteFiles") { putJsonArray("0") { add(next.id) } }
        }
        assertEquals(listOf(ref.metadata()), missionFilesByNote(task)[-1])
        assertEquals(listOf(next.metadata()), missionFilesByNote(task)[0])
    }

    @Test
    fun revocationDiscardsAnAlreadyInFlightReply() = runBlocking {
        val paused = CompletableDeferred<Unit>()
        val task = buildJsonObject { put("id", id()); put("version", 2); put("status", "paused") }
        val screen = MissionSession({ _, _ -> paused.await(); task }, this, task.str("id"))
        screen.task = task
        screen.options = buildJsonObject { put("capabilities", caps) }
        screen.edit("测试")
        screen.submit(task)
        yield()
        screen.handleDenied(MissionFailure("TRUST_REQUIRED", "已撤销"))
        paused.complete(Unit)
        yield()
        assertNull(screen.task)
        assertNull(screen.options)
        assertTrue(screen.input.text.isEmpty())
        assertEquals("已撤销", screen.connection)
    }

    @Test
    fun onlyTheUnconfirmedBlockIsRetried() = runBlocking {
        val local = java.nio.file.Files.createTempFile("mission-attachment", ".txt").toFile()
        try {
            local.writeBytes(ByteArray(MISSION_CHUNK_SIZE + 7) { 42 })
            val file = MissionFile.new("sample.txt", "text/plain", local.length().toInt())
            var next = 0
            val offsets = mutableListOf<Int>()
            suspend fun send(body: Obj): Obj {
                offsets.add(body.num("offset"))
                if (offsets.size == 2) error("中断")
                val end = body.num("offset") + java.util.Base64.getDecoder().decode(body.str("data")).size
                return buildJsonObject { put("offset", end); put("complete", end == file.size) }
            }
            assertTrue(runCatching { uploadMissionFile(local, file, ::send) { next = it } }.isFailure)
            uploadMissionFile(local, file, ::send, next) { next = it }
            assertEquals(file.size, next)
            assertEquals(listOf(0, MISSION_CHUNK_SIZE, MISSION_CHUNK_SIZE), offsets)
        } finally {
            local.delete()
        }
    }

    @Test
    fun planAndDefaultModelRemainExplicit() = runBlocking {
        val options = Json.parseToJsonElement("""{"model":"sample","provider":"codex-cli","providers":[{"id":"device-codex-cli","enabled":true,"models":["sample"]}]}""").jsonObject
        assertTrue(options.canUseChoice(null))
        val plan = buildJsonObject {
            put("id", id()); put("version", 3); put("status", "paused"); put("waiting", "plan")
        }
        var sent = false
        val screen = MissionSession({ _, _ -> sent = true; plan }, this, plan.str("id"))
        screen.task = plan
        screen.options = options
        screen.edit("加一个验收条件")
        screen.submit(plan)
        yield()
        assertNotNull(screen.confirm)
        assertFalse(sent)
        screen.task = JsonObject(plan + ("version" to JsonPrimitive(5)))
        screen.confirm?.second?.invoke()
        yield()
        assertFalse(sent)
        assertEquals("加一个验收条件", screen.input.text)
    }

    @Test
    fun scheduledSendsRequireHostSupportAndDoNotResumeUnsentMessages() = runBlocking {
        val at = System.currentTimeMillis() + 3600000L
        val before = buildJsonObject { put("id", id()); put("version", 2); put("status", "passed") }
        val after = buildJsonObject {
            put("id", id()); put("version", 1); put("status", "scheduled"); put("calls", 0)
            putJsonObject("request") { put("sendAt", at) }
        }
        val options = buildJsonObject { putJsonArray("providers") {} }
        val sent = mutableListOf<Obj>()
        val screen = MissionSession({ _, body -> sent.add(checkNotNull(body)); after }, this, before.str("id"))
        screen.options = options
        screen.task = before
        screen.edit("定时消息")
        screen.submit(before, sendAt = at)
        yield()
        assertTrue(sent.isEmpty())
        assertEquals("定时消息", screen.input.text)
        screen.options = JsonObject(options + ("capabilities" to buildJsonObject { put("schedule", true) }))
        screen.submit(before, sendAt = at)
        yield()
        assertEquals(at.toString(), sent.single().str("sendAt"))
        assertEquals("followup", sent.single().str("action"))
        assertEquals(at, scheduledMissionTime(screen.task!!))
        val failed = JsonObject(after + ("status" to JsonPrimitive("failed")))
        assertEquals(at, scheduledMissionTime(failed))
        assertNull(missionSendAction(failed, options))
        assertNull(scheduledMissionTime(JsonObject(after + ("calls" to JsonPrimitive(1)))))
        assertNull(scheduledMissionTime(JsonObject(after + ("status" to JsonPrimitive("cancelled")))))
    }

    @Test
    fun onlyVisibleAuthorizedSmallImagesCanAutoLoadOncePerVisit() = runBlocking {
        val target = id()
        val task = buildJsonObject { put("id", target) }
        val screen = MissionSession({ _, _ -> task }, this, target)
        screen.options = buildJsonObject { put("capabilities", caps) }
        assertFalse(screen.requestThumbnail(target, ref))
        screen.task = task
        assertFalse(screen.requestThumbnail(id(), ref))
        assertFalse(screen.requestThumbnail(target, ref.copy(size = 1_000_001)))
        assertFalse(screen.requestThumbnail(target, ref.copy(mime = "video/mp4")))
        assertTrue(screen.requestThumbnail(target, ref))
        assertFalse(screen.requestThumbnail(target, ref))
        repeat(5) { assertTrue(screen.requestThumbnail(target, ref.copy(id = id()))) }
        assertFalse(screen.requestThumbnail(target, ref.copy(id = id())))
        screen.navigate(target, task)
        assertTrue(screen.requestThumbnail(target, ref))
        screen.handleDenied(MissionFailure("TASK_HIDDEN", "未授权"))
        assertFalse(screen.requestThumbnail(target, ref.copy(id = id())))
    }

    @Test
    fun splitQuestionsAndAssociateEachAttachmentWithItsReply() {
        val note = "问题「第一行\n第二行」\n答复「内容「测试」」"
        val turn = buildJsonObject {
            put("brief", "首条")
            putJsonArray("notes") { add(note); add(""); add(note) }
            putJsonObject("questions") { put("0", "第一行\n第二行"); put("1", "请提供图片") }
            putJsonArray("attachments") { add(ref.metadata()) }
            putJsonObject("noteFiles") { putJsonArray("1") { add(ref.id) } }
        }
        assertEquals("第一行\n第二行" to "内容「测试」", missionQuestion(turn, 0, note))
        assertEquals("请提供图片" to "", missionQuestion(turn, 1, ""))
        assertEquals(listOf(ref.metadata()), missionFilesByNote(turn)[1])
        assertEquals("" to note, missionQuestion(turn, 2, note))
        assertEquals("第一行\n第二行" to "内容「测试」", missionQuestion(blankObject, 0, note))
    }

    @Test
    fun onlyAnAuthorizedCurrentProjectCanReadFiles() = runBlocking {
        val replies = mutableListOf<Obj>()
        val screen = MissionSession({ route, body ->
            assertEquals("workspace", route)
            replies.add(checkNotNull(body))
            buildJsonObject { put("text", "样例") }
        }, this, "new")
        val options = buildJsonObject {
            putJsonObject("capabilities") { put("files", true) }
            putJsonArray("projects") { addJsonObject { put("id", "project") } }
        }
        screen.options = options
        assertNull(screen.workspaceProject())
        screen.workspace("other")
        assertTrue(runCatching { screen.workspaceLookup("other") }.isFailure)
        screen.workspace("project")
        assertEquals("project", screen.workspaceProject()?.str("id"))
        assertTrue(runCatching { screen.workspaceLookup("project", "../outside", read = true) }.isFailure)
        assertTrue(replies.isEmpty())
        assertEquals("样例", screen.workspaceLookup("project", "nested/test.md", read = true).str("text"))
        assertTrue(replies.single().yes("read"))
        screen.options = JsonObject(options - "capabilities")
        assertNull(screen.workspaceProject())
        screen.options = options
        val task = buildJsonObject { put("id", id()); put("status", "passed"); putJsonObject("request") {} }
        screen.navigate(task.str("id"), task)
        assertNull(screen.workspaceProject())
        val assigned = JsonObject(task + ("request" to buildJsonObject { put("projectId", "project") }))
        screen.task = assigned
        assertEquals("project", screen.workspaceProject()?.str("id"))
        screen.filesOpen = true
        screen.handleDenied(MissionFailure("TRUST_REQUIRED", "权限已撤销"))
        assertFalse(screen.filesOpen)
        assertNull(screen.workspaceProject())
    }

    @Test
    fun onlyProjectRelativePathsAreOfferedInFileLists() {
        val reply = buildJsonObject {
            putJsonArray("entries") {
                add("src/hello world.kt"); add("src/lib/"); add("src/../secret"); add("/outside")
                add("src/a.kt"); add("src/a.kt"); add("docs/extra")
            }
        }
        assertEquals(listOf("src/lib/", "src/a.kt", "src/hello world.kt"), workspaceEntries(reply, "src"))
        assertEquals("检查 @\"src/hello world.kt\" ", missionMentioning("src/hello world.kt", "检查"))
        assertEquals("@src/lib/ ", missionMentioning("src/lib/", ""))
        assertEquals("@\"two words:2\"", missionFileQuote("two words", "a\nb\n", 2, 4, true))
    }

    @Test
    fun cancellingScheduledRepliesChecksAccessBeforeReopeningTheParent() = runBlocking {
        val parent = buildJsonObject { put("id", id()); put("status", "passed") }
        val pending = buildJsonObject {
            put("id", id()); put("status", "scheduled"); put("calls", 0); put("version", 2)
            put("previousId", parent.str("id"))
            putJsonObject("request") { put("sendAt", System.currentTimeMillis() + 3600000) }
        }
        assertEquals(3000, missionScheduledLimit(pending))
        assertEquals(12000, missionScheduledLimit(JsonObject(pending - "previousId")))
        assertEquals(3000, missionScheduledLimit(parent))
        val cancelled = JsonObject(pending + ("status" to JsonPrimitive("cancelled")))
        for (allowed in listOf(true, false)) {
            val screen = MissionSession({ path, body ->
                if (path == pending.str("id")) {
                    assertEquals("cancel", body?.str("action"))
                    cancelled
                } else {
                    assertNull(body)
                    assertEquals(parent.str("id"), path)
                    if (!allowed) throw MissionFailure("TASK_HIDDEN", "不可见")
                    parent
                }
            }, this, pending.str("id"))
            screen.task = pending
            screen.act(pending, "cancel")
            yield()
            assertEquals(if (allowed) parent else cancelled, screen.task)
            assertEquals(screen.task?.str("id"), screen.route)
        }
    }
}
