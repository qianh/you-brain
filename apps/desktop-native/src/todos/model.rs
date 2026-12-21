//! `GET /api/tasks` 的数据（网页 `@you-brain/core/tasks/types.ts`）和操作请求体。
//! 条目格式不对就跳过，不让一条坏数据拖垮整个列表。

use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub cwd: String,
    pub enabled: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Queued,
    Preparing,
    Planning,
    Running,
    Review,
    Merging,
    Done,
    Failed,
}

impl Status {
    pub const ALL: [Status; 8] = [Self::Queued, Self::Preparing, Self::Planning, Self::Running, Self::Review, Self::Merging, Self::Done, Self::Failed];

    pub fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|status| status.as_str() == text)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Preparing => "preparing",
            Self::Planning => "planning",
            Self::Running => "running",
            Self::Review => "review",
            Self::Merging => "merging",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Pending,
    Merged,
    Published,
    Delivered,
    Skipping,
    Skipped,
}

impl Phase {
    pub fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "pending" => Self::Pending,
            "merged" => Self::Merged,
            "published" => Self::Published,
            "delivered" => Self::Delivered,
            "skipping" => Self::Skipping,
            "skipped" => Self::Skipped,
            _ => return None,
        })
    }

    /// 网页 `REPOSITORY_PHASE_KEYS`。
    pub fn text_key(self) -> &'static str {
        match self {
            Self::Pending => "tasksRepoPending",
            Self::Merged => "tasksRepoMerged",
            Self::Published => "tasksRepoPublished",
            Self::Delivered => "tasksRepoDelivered",
            Self::Skipping => "tasksRepoSkipping",
            Self::Skipped => "tasksRepoSkipped",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Image {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    /// `image` 可预览，`file` 是普通附件；旧数据没有这个字段，按 mime 推断。
    pub kind: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorktreeBlock {
    pub uncommitted: u32,
    pub untracked: u32,
    /// 最多 20 个相对路径，其余只计数；旧数据没有。
    pub files: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RepoRun {
    pub project_id: String,
    pub branch: String,
    pub worktree_path: String,
    pub phase: Phase,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Batch {
    pub repositories: Vec<RepoRun>,
    pub token: Option<String>,
    pub approved: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub branch: Option<String>,
    pub worktree_path: Option<String>,
    pub thread_id: Option<String>,
    pub thread_url: Option<String>,
    pub summary: String,
    pub error: Option<String>,
    pub batch: Option<Batch>,
    /// 已合入本地 develop，只差推送或清理。
    pub merged: bool,
    /// 有一条消息还没确认发给 T3。
    pub pending_feedback: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DingTalkSource {
    pub task_uuid: String,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Task {
    pub id: String,
    pub title: String,
    pub description: String,
    pub dingtalk: Option<DingTalkSource>,
    pub images: Vec<Image>,
    pub project_id: Option<String>,
    pub related_project_ids: Vec<String>,
    /// 0 最高。
    pub priority: u8,
    pub status: Status,
    pub created_at: String,
    pub updated_at: String,
    pub run: Option<Run>,
    pub pending_cleanup: bool,
    pub error: Option<String>,
    pub worktree_block: Option<WorktreeBlock>,
}

impl Task {
    pub fn can_merge(&self) -> bool {
        self.status == Status::Queued && self.run.is_none()
    }

    pub fn can_merge_with(&self, other: &Task, remote: bool) -> bool {
        self.id != other.id && self.can_merge() && other.can_merge() && (!remote || (
            self.related_project_ids.is_empty() && other.related_project_ids.is_empty()
                && (self.project_id.is_none() || other.project_id.is_none() || self.project_id == other.project_id)
        ))
    }

    /// 网页 `canDeleteTask`：合并中不能删，其余只删记录和附件。
    pub fn can_delete(&self, remote: bool) -> bool {
        (!remote || self.related_project_ids.is_empty()) && self.status != Status::Merging
    }

    /// 网页 `deleteLeavesWorkspace`：删了会留下任务分支和工作树。
    pub fn delete_leaves_workspace(&self) -> bool {
        self.run.as_ref().is_some_and(|run| run.branch.is_some()) && (self.status != Status::Done || self.pending_cleanup)
    }

    pub fn version(&self) -> TaskVersion {
        TaskVersion { id: self.id.clone(), updated_at: self.updated_at.clone() }
    }

    /// 网页 `taskProjectIds`：主项目在前，再接相关项目。
    pub fn project_ids(&self) -> Vec<&str> {
        self.project_id.iter().chain(&self.related_project_ids).map(String::as_str).collect()
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Board {
    pub projects: Vec<Project>,
    pub tasks: Vec<Task>,
    pub connection_error: Option<String>,
    /// 钉钉听记收件箱（只有本机的任务板有）。
    pub inbox: Option<super::meeting::Inbox>,
    /// 钉钉聊天里识别出的待办（只有本机的任务板有）。
    pub chat: Option<super::meeting::ChatInbox>,
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(str::to_string)
}

fn items<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value.get(key).and_then(Value::as_array).into_iter().flatten()
}

fn parse_project(value: &Value) -> Option<Project> {
    Some(Project { id: text(value, "id")?, name: text(value, "name")?, cwd: text(value, "cwd").unwrap_or_default(), enabled: value.get("enabled")?.as_bool()? })
}

fn parse_image(value: &Value) -> Option<Image> {
    Some(Image {
        id: text(value, "id")?,
        name: text(value, "name").unwrap_or_default(),
        mime_type: text(value, "mimeType").unwrap_or_default(),
        size_bytes: value.get("sizeBytes").and_then(Value::as_u64).unwrap_or(0),
        kind: text(value, "kind"),
    })
}

fn parse_repo(value: &Value) -> Option<RepoRun> {
    Some(RepoRun {
        project_id: text(value, "projectId")?,
        branch: text(value, "branch").unwrap_or_default(),
        worktree_path: text(value, "worktreePath").unwrap_or_default(),
        phase: Phase::parse(value.get("phase")?.as_str()?)?,
    })
}

fn parse_run(value: &Value) -> Run {
    let batch = value.get("batch").filter(|batch| batch.is_object()).map(|batch| Batch {
        repositories: items(batch, "repositories").filter_map(parse_repo).collect(),
        token: text(batch, "token"),
        approved: batch.get("approved").and_then(Value::as_bool).unwrap_or(false),
    });
    Run {
        branch: text(value, "branch"),
        worktree_path: text(value, "worktreePath"),
        thread_id: text(value, "threadId"),
        thread_url: text(value, "threadUrl"),
        summary: text(value, "summary").unwrap_or_default(),
        error: text(value, "error"),
        batch,
        merged: value.get("merged").and_then(Value::as_bool).unwrap_or(false),
        pending_feedback: value.get("pendingFeedback").is_some_and(Value::is_object),
    }
}

pub fn parse_task(value: &Value) -> Option<Task> {
    let priority = u8::try_from(value.get("priority")?.as_u64()?).ok().filter(|priority| *priority <= 3)?;
    Some(Task {
        id: text(value, "id")?,
        title: text(value, "title")?,
        description: text(value, "description").unwrap_or_default(),
        dingtalk: value.get("dingtalk").filter(|source| source.is_object()).and_then(|source| {
            Some(DingTalkSource { task_uuid: text(source, "taskUuid")?, title: text(source, "title").unwrap_or_default() })
        }),
        images: items(value, "images").filter_map(parse_image).collect(),
        project_id: text(value, "projectId"),
        related_project_ids: items(value, "relatedProjectIds").filter_map(|id| id.as_str().map(str::to_string)).collect(),
        priority,
        status: Status::parse(value.get("status")?.as_str()?)?,
        created_at: text(value, "createdAt").unwrap_or_default(),
        updated_at: text(value, "updatedAt").unwrap_or_default(),
        run: value.get("run").filter(|run| run.is_object()).map(parse_run),
        pending_cleanup: items(value, "pendingCleanupProjectIds").next().is_some(),
        error: text(value, "error"),
        worktree_block: value.get("worktreeBlock").filter(|block| block.is_object()).map(|block| WorktreeBlock {
            uncommitted: block.get("uncommitted").and_then(Value::as_u64).unwrap_or(0) as u32,
            untracked: block.get("untracked").and_then(Value::as_u64).unwrap_or(0) as u32,
            files: items(block, "files").filter_map(|file| file.as_str().map(str::to_string)).collect(),
        }),
    })
}

pub fn parse_board(body: &Value) -> Board {
    Board {
        projects: items(body, "projects").filter_map(parse_project).collect(),
        tasks: items(body, "tasks").filter_map(parse_task).collect(),
        connection_error: text(body, "connectionError").filter(|error| !error.is_empty()),
        inbox: body.get("dingtalkInbox").filter(|inbox| inbox.is_object()).map(super::meeting::parse_inbox),
        chat: body.get("dingtalkChat").filter(|chat| chat.is_object()).map(super::meeting::parse_chat),
    }
}

/// 一个仓库待合并的变更。
#[derive(Clone, Debug, PartialEq)]
pub struct Diff {
    pub head_sha: String,
    pub base_sha: String,
    pub stat: String,
    pub diff: String,
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ReviewRepo {
    pub project_id: String,
    pub name: String,
    pub phase: Phase,
    /// 没有变更的仓库没有差异。
    pub diff: Option<Diff>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ReviewBatch {
    pub token: String,
    pub repositories: Vec<ReviewRepo>,
}

/// `GET /api/tasks/review` 的响应：任务、主仓库的差异，多仓库任务还有每个仓库的。
#[derive(Clone, Debug, PartialEq)]
pub struct Review {
    pub task: Task,
    pub diff: Diff,
    pub batch: Option<ReviewBatch>,
}

fn parse_diff(value: &Value) -> Option<Diff> {
    Some(Diff {
        head_sha: text(value, "headSha")?,
        base_sha: text(value, "baseSha").unwrap_or_default(),
        stat: text(value, "stat").unwrap_or_default(),
        diff: text(value, "diff").unwrap_or_default(),
        truncated: value.get("truncated").and_then(Value::as_bool).unwrap_or(false),
    })
}

pub fn parse_review(body: &Value) -> Option<Review> {
    Some(Review {
        task: parse_task(body.get("task")?)?,
        diff: parse_diff(body)?,
        batch: body.get("batch").filter(|batch| batch.is_object()).and_then(|batch| {
            Some(ReviewBatch {
                token: text(batch, "token")?,
                repositories: items(batch, "repositories")
                    .filter_map(|repo| {
                        Some(ReviewRepo {
                            project_id: text(repo, "projectId")?,
                            name: text(repo, "name").unwrap_or_default(),
                            phase: Phase::parse(repo.get("phase")?.as_str()?)?,
                            diff: repo.get("diff").filter(|diff| diff.is_object()).and_then(parse_diff),
                        })
                    })
                    .collect(),
            })
        }),
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct TaskVersion {
    pub id: String,
    pub updated_at: String,
}

impl TaskVersion {
    pub fn matches(&self, task: &Task) -> bool {
        self.id == task.id && self.updated_at == task.updated_at
    }
}

/// `POST /api/tasks/action` 的请求体（网页 `TaskActionInput`）。
#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    Project { project_id: String, enabled: bool },
    Start(String),
    Complete(String),
    Delete(TaskVersion),
    Merge { target: TaskVersion, source: TaskVersion },
    Retry(String),
    /// 把未提交的工作树交回原 T3 会话提交。
    Commit(String),
    Approve { id: String, review_sha: String },
    ApproveBatch { id: String, review_token: String },
    Reject { id: String, feedback: String },
    InboxSync,
    InboxInstall,
    InboxLogin,
    InboxConfirm { task_uuid: String, ids: Vec<String> },
    InboxIgnore { task_uuid: String, ids: Vec<String> },
    ChatEnable { consent_key: String },
    ChatDisable,
    ChatSync,
    ChatConfirm { conversation_id: String, ids: Vec<String> },
    ChatIgnore { conversation_id: String, ids: Vec<String> },
}

impl Action {
    pub fn body(&self) -> Value {
        match self {
            Self::Project { project_id, enabled } => json!({ "action": "project", "projectId": project_id, "enabled": enabled }),
            Self::Start(id) => json!({ "action": "start", "id": id }),
            Self::Complete(id) => json!({ "action": "complete", "id": id }),
            Self::Delete(task) => json!({ "action": "delete", "id": task.id, "updatedAt": task.updated_at }),
            Self::Merge { target, source } => json!({ "action": "merge", "id": target.id, "updatedAt": target.updated_at, "sourceId": source.id, "sourceUpdatedAt": source.updated_at }),
            Self::Retry(id) => json!({ "action": "retry", "id": id }),
            Self::Commit(id) => json!({ "action": "commit", "id": id }),
            Self::Approve { id, review_sha } => json!({ "action": "approve", "id": id, "reviewSha": review_sha }),
            Self::ApproveBatch { id, review_token } => json!({ "action": "approveBatch", "id": id, "reviewToken": review_token }),
            Self::Reject { id, feedback } => json!({ "action": "reject", "id": id, "feedback": feedback }),
            Self::InboxSync => json!({ "action": "dingtalk-sync" }),
            Self::InboxInstall => json!({ "action": "dingtalk-install" }),
            Self::InboxLogin => json!({ "action": "dingtalk-login" }),
            Self::InboxConfirm { task_uuid, ids } => json!({ "action": "dingtalk-confirm", "taskUuid": task_uuid, "ids": ids }),
            Self::InboxIgnore { task_uuid, ids } => json!({ "action": "dingtalk-ignore", "taskUuid": task_uuid, "ids": ids }),
            Self::ChatEnable { consent_key } => json!({ "action": "chat-enable", "consentKey": consent_key }),
            Self::ChatDisable => json!({ "action": "chat-disable" }),
            Self::ChatSync => json!({ "action": "chat-sync" }),
            Self::ChatConfirm { conversation_id, ids } => json!({ "action": "chat-confirm", "conversationId": conversation_id, "ids": ids }),
            Self::ChatIgnore { conversation_id, ids } => json!({ "action": "chat-ignore", "conversationId": conversation_id, "ids": ids }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_board_and_skips_bad_entries() {
        let board = parse_board(&json!({
            "projects": [{ "id": "p1", "name": "you-brain", "cwd": "/w/you-brain", "enabled": true }, { "id": 5 }],
            "tasks": [
                {
                    "id": "t1", "title": "修复", "description": "说明", "projectId": "p1", "relatedProjectIds": ["p2"],
                    "priority": 1, "status": "review", "createdAt": "2026-12-08T01:00:00.000Z", "updatedAt": "2026-12-08T02:00:00.000Z",
                    "images": [{ "id": "i1", "name": "a.png", "mimeType": "image/png", "sizeBytes": 2048 }],
                    "dingtalk": { "taskUuid": "u", "title": "周会" },
                    "run": { "branch": "task/t1", "worktreePath": "/w/t1", "threadId": "a", "threadUrl": "http://127.0.0.1:3773/env/a/b", "summary": "好了", "error": null,
                             "batch": { "token": "tok", "repositories": [{ "projectId": "p1", "branch": "b", "worktreePath": "/w", "phase": "merged" }] } },
                    "worktreeBlock": { "uncommitted": 2, "untracked": 0, "files": ["a.rs", 3, "b.rs"] }
                },
                { "id": "bad", "title": "优先级越界", "priority": 9, "status": "queued" },
                { "id": "bad2", "title": "状态未知", "priority": 1, "status": "paused" }
            ],
            "connectionError": ""
        }));
        assert_eq!(board.projects.len(), 1);
        assert_eq!(board.tasks.len(), 1);
        assert_eq!(board.connection_error, None);
        let task = &board.tasks[0];
        assert_eq!((task.status, task.priority), (Status::Review, 1));
        assert_eq!(task.project_ids(), ["p1", "p2"]);
        assert_eq!(task.images[0].size_bytes, 2048);
        assert_eq!(task.dingtalk.as_ref().map(|source| source.title.as_str()), Some("周会"));
        let run = task.run.as_ref().unwrap();
        assert_eq!(run.batch.as_ref().unwrap().repositories[0].phase, Phase::Merged);
        assert_eq!((run.thread_id.as_deref(), run.merged, run.pending_feedback), (Some("a"), false, false));
        assert_eq!(task.worktree_block, Some(WorktreeBlock { uncommitted: 2, untracked: 0, files: vec!["a.rs".into(), "b.rs".into()] }));
    }

    #[test]
    fn action_bodies_match_the_web_requests() {
        assert_eq!(Action::Project { project_id: "p".into(), enabled: false }.body(), json!({ "action": "project", "projectId": "p", "enabled": false }));
        assert_eq!(Action::Approve { id: "t".into(), review_sha: "abc".into() }.body(), json!({ "action": "approve", "id": "t", "reviewSha": "abc" }));
        assert_eq!(Action::ApproveBatch { id: "t".into(), review_token: "tok".into() }.body(), json!({ "action": "approveBatch", "id": "t", "reviewToken": "tok" }));
        assert_eq!(Action::Reject { id: "t".into(), feedback: "改".into() }.body(), json!({ "action": "reject", "id": "t", "feedback": "改" }));
        assert_eq!(Action::Commit("t".into()).body(), json!({ "action": "commit", "id": "t" }));
        assert_eq!(Action::Start("t".into()).body(), json!({ "action": "start", "id": "t" }));
        let target = TaskVersion { id: "keep".into(), updated_at: "v1".into() };
        let source = TaskVersion { id: "other".into(), updated_at: "v2".into() };
        assert_eq!(Action::Delete(target.clone()).body(), json!({ "action": "delete", "id": "keep", "updatedAt": "v1" }));
        assert_eq!(Action::Merge { target, source }.body(), json!({ "action": "merge", "id": "keep", "updatedAt": "v1", "sourceId": "other", "sourceUpdatedAt": "v2" }));
    }

    #[test]
    fn parses_a_single_and_a_batch_review() {
        let task = json!({ "id": "t1", "title": "改", "priority": 1, "status": "review" });
        let single = parse_review(&json!({ "task": task, "headSha": "abc", "baseSha": "def", "stat": " a.rs | 2 +-", "diff": "+x\n-y\n", "truncated": true })).unwrap();
        assert_eq!(single.diff, Diff { head_sha: "abc".into(), base_sha: "def".into(), stat: " a.rs | 2 +-".into(), diff: "+x\n-y\n".into(), truncated: true });
        assert!(single.batch.is_none());
        let batch = parse_review(&json!({
            "task": task, "headSha": "h", "baseSha": "b", "stat": "", "diff": "", "truncated": false,
            "batch": { "token": "tok", "repositories": [
                { "projectId": "p1", "name": "api", "phase": "pending", "diff": { "headSha": "h1", "baseSha": "b1", "stat": "s", "diff": "d", "truncated": false } },
                { "projectId": "p2", "name": "web", "phase": "pending", "diff": null },
                { "projectId": "p3", "name": "bad", "phase": "nope", "diff": null }
            ] }
        }))
        .unwrap();
        let repos = batch.batch.unwrap();
        assert_eq!(repos.token, "tok");
        assert_eq!(repos.repositories.len(), 2);
        assert!(repos.repositories[0].diff.is_some() && repos.repositories[1].diff.is_none());
        assert!(parse_review(&json!({ "headSha": "h" })).is_none());
    }

    #[test]
    fn statuses_round_trip() {
        for status in Status::ALL {
            assert_eq!(Status::parse(status.as_str()), Some(status));
        }
        assert_eq!(Status::parse("x"), None);
    }
}
