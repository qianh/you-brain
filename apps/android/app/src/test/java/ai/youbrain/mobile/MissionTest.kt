package ai.youbrain.mobile

import ai.youbrain.mobile.crypto.Base64Url
import ai.youbrain.mobile.crypto.CommandSigner
import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.net.CommandOutcome
import ai.youbrain.mobile.net.TunnelClient
import ai.youbrain.mobile.net.missionRequest
import ai.youbrain.mobile.ui.MissionSession
import ai.youbrain.mobile.ui.canUseChoice
import ai.youbrain.mobile.ui.groupMissions
import ai.youbrain.mobile.ui.missionStatus
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class MissionTest {
    @Test
    fun agentPermissionsAndOneTimeApproval() {
        val draft = MissionDraft(brief = "核对项目", project = "demo")
        val caps = buildJsonObject { put("agent", true); put("execute", true); put("devices", true); put("webFetch", true) }
        val enabled = draft.payload(caps)
        assertEquals("agent", enabled.str("flow"))
        assertFalse(enabled.yes("reviewPlan"))
        assertEquals("project", enabled.str("workspace"))
        assertTrue(enabled.yes("devices"))
        assertTrue(enabled.yes("network"))
        assertFalse("network" in draft.copy(network = false).payload(caps))
        assertFalse("devices" in draft.copy(deviceTools = false).payload(caps))
        assertEquals("staged", draft.payload(buildJsonObject { put("agent", true) }).str("workspace"))
        assertEquals("sprint", draft.copy(requirements = "验收").payload(caps).str("flow"))
        assertEquals("sprint", draft.copy(brief = "请先规划，再执行任务").payload(caps).str("flow"))
        assertEquals("agent", draft.copy(brief = "请先规划，再执行任务", stagedPlan = false).payload(caps).str("flow"))
        assertFalse("flow" in draft.payload())
        val approval = UUID.randomUUID().toString()
        fun request(name: String, includeId: Boolean) = buildJsonObject {
            put("waiting", "operation"); put("version", 4)
            put("pendingTool", buildJsonObject { put("tool", name) })
            if (includeId) put("approvalId", approval)
        }
        assertEquals(approval, decision(request("dispatch_to_device", true), "approve").str("approvalId"))
        assertEquals(approval, decision(request("web_search", true), "approve").str("approvalId"))
        assertTrue(runCatching { decision(request("web_fetch", false), "approve") }.isFailure)
        assertTrue(runCatching { decision(request("project_shell", false), "approve") }.isFailure)
        assertTrue(runCatching { decision(request("unknown", true), "approve") }.isFailure)
    }

    @Test
    fun suppressOnlyVisibleHostAndTask() {
        val active = MissionLink("a", "task")
        VisibleMission.enter(active)
        try {
            assertTrue(VisibleMission.matches(active.copy(seq = 19)))
            assertFalse(VisibleMission.matches(active.copy(device = "b")))
            assertFalse(VisibleMission.matches(active.copy(id = "other")))
            VisibleMission.leave(active.copy())
            assertTrue(VisibleMission.matches(active))
        } finally { VisibleMission.leave(active) }
        assertFalse(VisibleMission.matches(active))
    }

    @Test
    fun chooseModelAndContinueInNewTurn() = runBlocking {
        val options = Json.parseToJsonElement("""{"ready":false,"providers":[{"id":"work","enabled":true,"models":["a","b"],"hidden":["b"]}]}""").jsonObject
        val choice = buildJsonObject { put("profile", "work"); put("model", "a"); put("effort", "medium") }
        assertTrue(options.canUseChoice(choice))
        assertFalse(options.canUseChoice(JsonObject(choice + ("model" to JsonPrimitive("b")))))
        assertFalse(options.canUseChoice(null))
        val payload = MissionDraft(brief = "样本", choice = choice).payload()
        assertEquals(choice, payload.obj("choice"))
        assertTrue(payload.obj("models").isEmpty())
        val old = buildJsonObject { put("id", UUID.randomUUID().toString()); put("version", 3) }
        val next = buildJsonObject { put("id", UUID.randomUUID().toString()); put("version", 1) }
        val screen = MissionSession({ _, input ->
            assertEquals("followup", input?.str("action"))
            assertEquals(3, input?.num("version"))
            assertEquals(choice, input?.obj("choice"))
            next
        }, this, old.str("id"))
        screen.task = old
        screen.act(old, "followup", args = buildJsonObject { put("note", "解释原因"); put("choice", choice) })
        yield()
        assertEquals(next.str("id"), screen.route)
        assertEquals(next, screen.task)
    }

    @Test
    fun draftPermissionsAndValidation() {
        val basic = MissionDraft(brief = "测试").payload()
        assertTrue(basic.yes("reviewPlan"))
        listOf("shell", "web", "mcp", "goal", "accessLibrary", "remote").forEach { assertFalse(it in basic) }
        val draft = MissionDraft(brief = "校对", shell = "ask", origins = "https://demo.invalid", interactive = true,
            team = true, skills = listOf("demo"), target = "demo", learning = "review", goal = "符合要求",
            check = "test", html = "proof.html", expected = "ok")
        val payload = draft.copy(fallback = "standby", maxInput = "120000", contextChars = "40000").payload()
        assertEquals("standby", payload.str("fallback"))
        assertEquals(120000, payload.num("maxInput"))
        assertEquals(40000, payload.num("contextChars"))
        assertTrue(runCatching { draft.copy(contextChars = "30").payload() }.isFailure)
        assertTrue(runCatching { draft.copy(check = "run").payload() }.isFailure)
        assertEquals("ask", payload.str("shell"))
        assertEquals("ask", payload.obj("web").str("mode"))
        assertEquals("ask", payload.obj("verification").str("mode"))
        assertEquals("demo", payload.obj("learning").str("target"))
        assertNull(draft.workspace("other").payload()["skillIds"])
        assertTrue(runCatching { draft.copy(origins = "https://demo.invalid/path").payload() }.isFailure)
        assertTrue(runCatching { draft.copy(rounds = "0").payload() }.isFailure)
        assertTrue(runCatching { decision(buildJsonObject {}, "approve") }.isFailure)
    }

    @Test
    fun taskSearchPreservesOrderAndSeparatesActionableTasks() {
        fun row(title: String, status: String, needsInput: Boolean = false) = buildJsonObject {
            put("title", title)
            put("status", status)
            put("project", "Studio")
            put("needsInput", needsInput)
        }
        val active = row("新任务", "running")
        val failed = row("需要检查", "failed")
        val paused = row("手动暂停", "paused")
        val waiting = row("检查计划", "paused", true)
        val rows = listOf(active, failed, paused, waiting)
        val (pending, recent) = groupMissions(rows, " studio ")
        assertEquals(listOf(failed, waiting), pending)
        assertEquals(listOf(active, paused), recent)
        assertEquals(listOf(waiting), groupMissions(rows, "计划").first)
        assertTrue(groupMissions(rows, "无匹配").second.isEmpty())
    }

    @Test
    fun notificationOnlySelectsTheOriginTask() {
        val id = UUID.randomUUID().toString()
        val item = MobilePushItem(1, 1, "a", "电脑", "notice", title = "", body = "", link = "/missions/" + id)
        assertTrue(MissionLink.validId(id))
        assertFalse(MissionLink.validId(id + "/file/0"))
        assertEquals(MissionLink("a", id, 1), MissionLink.parse(item))
        assertNull(MissionLink.parse(item.copy(link = item.link + "?action=approve")))
        assertNull(MissionLink.parse(item.copy(kind = "tty7")))
        assertNull(MissionLink.parse(item.copy(deviceId = "")))
    }

    @Test
    fun lateResponsesAndChangedApprovalsCannotSwitchTasks() = runBlocking {
        val first = CompletableDeferred<JsonObject>()
        var revision = 1
        var sent = 0
        val screen = MissionSession({ route, body ->
            when (route) {
                "options" -> buildJsonObject { put("ready", true) }
                "old" -> first.await()
                else -> buildJsonObject {
                    if (body != null) sent++
                    put("id", "new-id"); put("status", "paused")
                    put("needsInput", true); put("version", revision)
                }
            }
        }, this, "old")
        val stale = launch(start = CoroutineStart.UNDISPATCHED) { screen.load() }
        screen.navigate("new-id")
        screen.load()
        first.complete(buildJsonObject { put("id", "old") })
        stale.join()
        val shown = requireNotNull(screen.task)
        assertEquals("new-id", shown.str("id"))
        assertEquals("等你处理", missionStatus(shown))
        screen.act(shown, "approve", "请确认")
        assertNotNull(screen.confirm)
        revision++
        screen.load()
        assertNull(screen.confirm)
        screen.act(shown, "approve")
        yield()
        assertEquals(0, sent)
        assertTrue(screen.error.contains("变化"))
    }

    @Test
    fun revocationClearsSensitiveState() = runBlocking {
        var memory = true
        var trusted = true
        val screen = MissionSession({ _, _ ->
            if (!trusted) throw MissionFailure("TRUST_REQUIRED", "已取消信任")
            buildJsonObject { put("memory", memory) }
        }, this, "memory")
        screen.load()
        screen.draft = MissionDraft(brief = "合成内容", library = true)
        screen.perform("确认合并") { error("must not be called") }
        memory = false
        screen.load()
        assertNull(screen.confirm)
        assertFalse(screen.draft.library)
        assertFalse(requireNotNull(screen.options).yes("memory"))
        trusted = false
        screen.load()
        assertNull(screen.options)
        assertEquals(MissionDraft(), screen.draft)
        assertEquals("已取消信任", screen.connection)
    }

    @Test(timeout = 50000)
    fun encryptedPhoneToLocalHost() {
        val bun = System.getenv("UBRAIN_TEST_BUN").orEmpty()
        assumeTrue("Set UBRAIN_TEST_BUN to run the two-process fixture", bun.isNotBlank())
        val fixture = generateSequence(File(requireNotNull(System.getProperty("user.dir")))) { it.parentFile }
            .map { it.resolve("packages/core/test/harness/phone-fixture.ts") }.first { it.isFile }
        val dir = Files.createTempDirectory("mission-phone-").toFile()
        val remote = dir.resolve("host").apply { mkdirs() }
        val project = remote.resolve("project").apply { mkdirs() }
        val delivered = project.resolve("proof.txt")
        val child = ProcessBuilder(bun, "--no-env-file", fixture.absolutePath, remote.absolutePath)
            .directory(remote).apply {
                environment().clear()
                environment().putAll(mapOf("HOME" to remote.absolutePath, "TMPDIR" to remote.absolutePath, "PATH" to "/usr/bin:/bin"))
            }.start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val phone = "android-fixture"
        val device = "desktop-fixture"
        val identity = CommandSigner.generateIdentity()
        val output = child.outputStream.bufferedWriter()
        val input = child.inputStream.bufferedReader()
        fun send(o: JsonObject) = synchronized(output) { output.write(o.toString()); output.newLine(); output.flush() }
        val replies = LinkedBlockingQueue<JsonObject>()
        fun control(o: JsonObject): JsonObject {
            send(o)
            return checkNotNull(replies.poll(6, TimeUnit.SECONDS)) { "fixture did not answer" }
        }
        try {
            send(buildJsonObject { put("register", identity.publicKey) })
            val hello = Json.parseToJsonElement(input.readLine()).jsonObject
            assertTrue(hello.num("pid") > 0)
            val client = TunnelClient(
                scope, { phone }, { hello.str("key") }, PeerPinStore(dir.resolve("pins.json")),
                dispatchOpen = { to, sid, epk, caps ->
                    val cmd = buildJsonObject {
                        put("kind", "t3.tunnel.open")
                        putJsonObject("args") {
                            put("sid", sid); put("epk", epk); put("caps", JsonArray(caps.map(::JsonPrimitive)))
                        }
                    }
                    val id = UUID.randomUUID().toString()
                    val ts = System.currentTimeMillis()
                    val nonce = Base64Url.newNonce(16)
                    val response = control(buildJsonObject {
                        putJsonObject("open") {
                            put("t", "cmd"); put("cmdId", id); put("from", phone); put("to", to)
                            put("ts", ts); put("nonce", nonce); put("cmd", cmd)
                            put("sig", CommandSigner.signCommand(identity.privateSeed, id, phone, to, ts, nonce, cmd))
                        }
                    })
                    if (response.yes("ok")) CommandOutcome.Ok(response.obj("result")) else CommandOutcome.Err("fixture rejected")
                },
                sendTun = { _, sid, data, _ -> send(buildJsonObject { put("sid", sid); put("data", data) }) },
            )
            scope.launch {
                while (true) {
                    val message = Json.parseToJsonElement(input.readLine() ?: break).jsonObject
                    if ("sid" in message) client.onFrame(device, message.str("sid"), message.str("data"))
                    else replies.add(message)
                }
            }
            runBlocking {
                suspend fun api(route: String, input: JsonObject? = null) = missionRequest(client, device, route, input)
                suspend fun until(id: String, field: String, expected: String): JsonObject {
                    repeat(80) {
                        val current = api(id)
                        if (current.str(field) == expected) return current
                        delay(30)
                    }
                    error("Task failed to reach " + expected)
                }
                assertEquals("PAIR_REQUIRED", (runCatching { api("options") }.exceptionOrNull() as MissionFailure).code)
                val code = api("pair", buildJsonObject {}).str("code")
                fun grant(enabled: Boolean) = assertTrue(control(buildJsonObject {
                    put("grant", enabled); put("code", code)
                }).yes("ok"))
                grant(true)
                val options = api("options")
                assertTrue(options.yes("ready"))
                val selected = options.rows("projects").single().str("id")
                assertEquals("sample", selected)
                val id = api("start", MissionDraft(brief = "合成样本", project = selected, origins = "https://demo.invalid").payload()).str("id")
                val planned = until(id, "waiting", "plan")
                api(id, decision(planned, "resume"))
                val pending = until(id, "waiting", "operation")
                assertEquals("web", pending.obj("pendingTool").str("tool"))
                fun share(enabled: Boolean) = assertTrue(control(buildJsonObject {
                    put("share", enabled); put("id", id)
                }).yes("ok"))
                val screen = MissionSession(::api, this, id)
                screen.load()
                screen.act(pending, "approve", "确认允许？")
                assertNotNull(screen.confirm)
                share(false)
                screen.load()
                assertNull(screen.confirm)
                assertNull(screen.task)
                assertEquals("TASK_HIDDEN", (runCatching { api(id, decision(pending, "approve")) }.exceptionOrNull() as MissionFailure).code)
                assertTrue(api("list").rows("items").isEmpty())
                share(true)
                screen.load()
                assertEquals("operation", screen.task?.str("waiting"))
                assertTrue(runCatching { api(id, decision(planned, "deny")) }.isFailure)
                api(id, decision(requireNotNull(screen.task), "deny"))
                val done = until(id, "status", "passed")
                assertEquals("denied", done.rows("toolRuns").single().str("state"))
                assertEquals("合成内容", api(id + "/file/0").str("content"))
                assertEquals("proof.txt", api(id + "/history/1/1").rows("files").single().str("path"))
                assertEquals("合成内容", api(id + "/revision/1/1/0").str("content"))
                assertEquals(id, api("list").rows("items").single().str("id"))
                assertFalse(delivered.exists())
                val applied = api(id, decision(done, "apply"))
                assertTrue(applied.yes("applied"))
                assertEquals("合成内容", delivered.readText())
                assertTrue(runCatching { api(id, decision(done, "apply")) }.isFailure)
                val saved = api(id, decision(applied, "saveSkill", buildJsonObject {
                    putJsonObject("skill") {
                        put("name", "校对流程")
                        put("description", "核对最终文件")
                        put("procedure", "先读后验收")
                    }
                }))
                assertEquals("校对流程", api("options").rows("skills").single().str("name"))
                val disabled = api(id, decision(saved, "disableSkill"))
                assertTrue(api("options").rows("skills").isEmpty())
                val restored = api(id, decision(disabled, "restoreSkill"))
                assertTrue(restored.obj("skill").yes("enabled"))
                assertEquals(3, restored.obj("skill").num("revision"))
                val draft = MissionDraft(brief = "真实读取", project = selected)
                assertEquals("FORBIDDEN", (runCatching {
                    api("start", draft.payload(buildJsonObject { put("agent", true); put("execute", true) }))
                }.exceptionOrNull() as MissionFailure).code)
                fun allowExecution() = assertTrue(control(buildJsonObject {
                    put("grant", true); put("code", code); put("execute", true)
                }).yes("ok"))
                allowExecution()
                val capabilities = api("options").obj("capabilities")
                assertTrue(capabilities.yes("execute"))
                val direct = api("start", draft.payload(capabilities)).str("id")
                val command = until(direct, "waiting", "operation")
                assertEquals("cat proof.txt", command.obj("pendingTool").str("command"))
                assertTrue(command.str("approvalId").isNotEmpty())
                grant(true)
                assertEquals("TASK_HIDDEN", (runCatching { api(direct, decision(command, "approve")) }.exceptionOrNull() as MissionFailure).code)
                allowExecution()
                api(direct, decision(command, "approve"))
                val completed = until(direct, "status", "passed")
                assertEquals("读取到合成内容", completed.str("answer"))
                assertTrue(completed.obj("executionReview").yes("passed"))
                assertTrue(completed.rows("toolRuns").single().str("output").contains("合成内容"))
                grant(false)
                assertEquals("PAIR_REQUIRED", (runCatching { api(id) }.exceptionOrNull() as MissionFailure).code)
            }
            client.closeAll()
        } finally {
            scope.cancel()
            output.close()
            if (!child.waitFor(3, TimeUnit.SECONDS)) child.destroyForcibly()
            input.close()
            dir.deleteRecursively()
        }
    }
}
