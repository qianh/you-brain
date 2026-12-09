//! 新建/编辑 TODO 的规则（网页 `tasks.tsx` 的 `TaskEditor`、`tasks/project-picker.tsx`）：
//! 项目选择、附件数量和大小、保存请求体。界面在 `editor_view.rs`。

use serde_json::{Map, Value, json};

use super::logic::{PickerRow, folder_name};
use super::model::{Project, Task};

pub const IMAGE_MAX_BYTES: usize = 10 * 1024 * 1024;
pub const IMAGE_MAX_COUNT: usize = 4;
pub const PROJECT_MAX_COUNT: usize = 10;
pub const TITLE_MAX: usize = 200;
pub const DESCRIPTION_MAX: usize = 20_000;

/// 选中的项目：已有 T3 项目用编号，新项目在保存 TODO 时才登记到 T3。
#[derive(Clone, Debug, PartialEq)]
pub enum ProjectChoice {
    /// `project_id` 为空是「不关联项目」。
    Existing { project_id: String, related: Vec<String> },
    New { name: String, cwd: Option<String> },
}

impl ProjectChoice {
    pub fn none() -> Self {
        Self::Existing { project_id: String::new(), related: Vec::new() }
    }

    /// 主项目在前，再接相关项目。
    pub fn selected_ids(&self) -> Vec<String> {
        match self {
            Self::Existing { project_id, related } => {
                project_id.is_empty().then(Vec::new).unwrap_or_else(|| [project_id.clone()].into_iter().chain(related.iter().cloned()).collect())
            }
            Self::New { .. } => Vec::new(),
        }
    }
}

pub fn choose_existing(ids: &[String]) -> ProjectChoice {
    ProjectChoice::Existing { project_id: ids.first().cloned().unwrap_or_default(), related: ids.iter().skip(1).cloned().collect() }
}

/// 打开编辑器时的初始项目：编辑沿用任务的，新建沿用列表上正在筛选的项目（筛选的是「全部」等就不关联）。
pub fn initial_choice(task: Option<&Task>, filter: &str, projects: &[Project]) -> ProjectChoice {
    match task {
        Some(task) => ProjectChoice::Existing { project_id: task.project_id.clone().unwrap_or_default(), related: task.related_project_ids.clone() },
        None if projects.iter().any(|project| project.id == filter) => ProjectChoice::Existing { project_id: filter.to_string(), related: Vec::new() },
        None => ProjectChoice::none(),
    }
}

/// 点选项目选择器里一行的结果。
#[derive(Debug, PartialEq)]
pub enum Commit {
    /// 去选一个本机文件夹。
    PickFolder,
    /// 换成这个选择；`close` 为 true 时收起列表（多选时不收）。
    Choose { choice: ProjectChoice, close: bool },
    /// 不能选（已满）。
    Ignore,
}

/// `max_projects` 为 1 时是单选（远端设备只能关联一个项目）。
pub fn commit_row(choice: &ProjectChoice, row: &PickerRow, max_projects: usize) -> Commit {
    let selected = choice.selected_ids();
    match row {
        PickerRow::Folder => Commit::PickFolder,
        PickerRow::None => Commit::Choose { choice: ProjectChoice::none(), close: true },
        PickerRow::Create(name) => Commit::Choose { choice: ProjectChoice::New { name: name.clone(), cwd: None }, close: true },
        PickerRow::Project { project, .. } if max_projects == 1 => Commit::Choose { choice: choose_existing(&[project.id.clone()]), close: true },
        PickerRow::Project { project, .. } => {
            if selected.contains(&project.id) {
                let rest: Vec<String> = selected.into_iter().filter(|id| *id != project.id).collect();
                Commit::Choose { choice: choose_existing(&rest), close: false }
            } else if selected.len() < max_projects {
                let mut next = selected;
                next.push(project.id.clone());
                Commit::Choose { choice: choose_existing(&next), close: false }
            } else {
                Commit::Ignore
            }
        }
    }
}

fn same_folder(left: &str, right: &str) -> bool {
    left.trim_end_matches('/') == right.trim_end_matches('/')
}

/// 选了一个文件夹：已在 T3 里的直接选中（不重复登记），否则作为新项目。
pub fn add_folder(projects: &[Project], choice: &ProjectChoice, cwd: &str, max_projects: usize) -> ProjectChoice {
    match projects.iter().find(|project| same_folder(&project.cwd, cwd)) {
        None => ProjectChoice::New { name: folder_name(cwd), cwd: Some(cwd.to_string()) },
        Some(known) => {
            let selected = choice.selected_ids();
            if selected.contains(&known.id) || selected.len() >= max_projects {
                choice.clone()
            } else {
                let mut next = selected;
                next.push(known.id.clone());
                choose_existing(&next)
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum AttachmentError {
    /// 超过 4 个。
    Count,
    /// 为空或超过 10 MB。
    Size,
}

/// 添加附件前的检查：`existing` 是已有的个数，`sizes` 是这次要加的各个大小。
pub fn check_attachments(existing: usize, sizes: &[usize]) -> Result<(), AttachmentError> {
    if existing + sizes.len() > IMAGE_MAX_COUNT {
        return Err(AttachmentError::Count);
    }
    if sizes.iter().any(|size| *size == 0 || *size > IMAGE_MAX_BYTES) {
        return Err(AttachmentError::Size);
    }
    Ok(())
}

/// 按扩展名猜类型：只有这四种图片能预览，其他当普通附件。
pub fn mime_for_name(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, extension)| extension.to_ascii_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        _ => "application/octet-stream",
    }
}

pub fn is_previewable(mime: &str) -> bool {
    matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp")
}

/// 保存 TODO 的请求体。`local` 为 false（远端设备）时不带相关项目；
/// 编辑时带上任务编号和保留的附件编号（`retain`）。
pub fn save_body(title: &str, description: &str, choice: &ProjectChoice, priority: u8, local: bool, edit: Option<(&str, &[String])>) -> Value {
    let mut body = Map::new();
    if let Some((id, retain)) = edit {
        body.insert("id".into(), json!(id));
        body.insert("retainImageIds".into(), json!(retain));
    }
    body.insert("title".into(), json!(title.trim()));
    body.insert("description".into(), json!(description.trim()));
    match choice {
        ProjectChoice::New { name, cwd } => {
            let mut project = Map::new();
            project.insert("name".into(), json!(name));
            if let Some(cwd) = cwd {
                project.insert("cwd".into(), json!(cwd));
            }
            body.insert("newProject".into(), Value::Object(project));
        }
        ProjectChoice::Existing { project_id, related } => {
            body.insert("projectId".into(), if project_id.is_empty() { Value::Null } else { json!(project_id) });
            if local {
                body.insert("relatedProjectIds".into(), json!(if project_id.is_empty() { &[][..] } else { related.as_slice() }));
            }
        }
    }
    body.insert("priority".into(), json!(priority));
    Value::Object(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(id: &str, name: &str, cwd: &str) -> Project {
        Project { id: id.into(), name: name.into(), cwd: cwd.into(), enabled: false }
    }

    fn row(project: &Project) -> PickerRow<'_> {
        PickerRow::Project { project, hint: None }
    }

    #[test]
    fn multi_select_adds_and_removes_projects_and_keeps_the_primary_first() {
        let (a, b) = (project("a", "A", "/a"), project("b", "B", "/b"));
        let start = ProjectChoice::none();
        let Commit::Choose { choice: one, close } = commit_row(&start, &row(&a), PROJECT_MAX_COUNT) else { panic!() };
        assert!(!close);
        assert_eq!(one.selected_ids(), ["a"]);
        let Commit::Choose { choice: two, .. } = commit_row(&one, &row(&b), PROJECT_MAX_COUNT) else { panic!() };
        assert_eq!(two, ProjectChoice::Existing { project_id: "a".into(), related: vec!["b".into()] });
        // 取消主项目后，相关项目里的第一个升为主项目。
        let Commit::Choose { choice: rest, .. } = commit_row(&two, &row(&a), PROJECT_MAX_COUNT) else { panic!() };
        assert_eq!(rest, ProjectChoice::Existing { project_id: "b".into(), related: vec![] });
    }

    #[test]
    fn a_full_selection_ignores_more_and_single_mode_replaces() {
        let ids: Vec<String> = (0..PROJECT_MAX_COUNT).map(|index| format!("p{index}")).collect();
        let full = choose_existing(&ids);
        let extra = project("x", "X", "/x");
        assert_eq!(commit_row(&full, &row(&extra), PROJECT_MAX_COUNT), Commit::Ignore);
        let (a, b) = (project("a", "A", "/a"), project("b", "B", "/b"));
        let single = choose_existing(&["a".to_string()]);
        assert_eq!(commit_row(&single, &row(&b), 1), Commit::Choose { choice: choose_existing(&["b".to_string()]), close: true });
        assert_eq!(commit_row(&single, &row(&a), 1), Commit::Choose { choice: choose_existing(&["a".to_string()]), close: true });
    }

    #[test]
    fn none_create_and_folder_rows() {
        let start = choose_existing(&["a".to_string()]);
        assert_eq!(commit_row(&start, &PickerRow::None, 10), Commit::Choose { choice: ProjectChoice::none(), close: true });
        assert_eq!(
            commit_row(&start, &PickerRow::Create("新项目".into()), 10),
            Commit::Choose { choice: ProjectChoice::New { name: "新项目".into(), cwd: None }, close: true }
        );
        assert_eq!(commit_row(&start, &PickerRow::Folder, 10), Commit::PickFolder);
    }

    #[test]
    fn a_picked_folder_selects_the_known_project_or_becomes_a_new_one() {
        let projects = vec![project("a", "legal", "/w/legal")];
        let empty = ProjectChoice::none();
        assert_eq!(add_folder(&projects, &empty, "/w/legal/", 10), choose_existing(&["a".to_string()]));
        assert_eq!(add_folder(&projects, &choose_existing(&["a".to_string()]), "/w/legal", 10), choose_existing(&["a".to_string()]));
        assert_eq!(add_folder(&projects, &empty, "/w/new-app/", 10), ProjectChoice::New { name: "new-app".into(), cwd: Some("/w/new-app/".into()) });
    }

    #[test]
    fn new_tasks_start_on_the_filtered_project_only_when_it_exists() {
        let projects = vec![project("a", "A", "/a")];
        assert_eq!(initial_choice(None, "a", &projects), choose_existing(&["a".to_string()]));
        assert_eq!(initial_choice(None, "all", &projects), ProjectChoice::none());
        assert_eq!(initial_choice(None, "unassigned", &projects), ProjectChoice::none());
    }

    #[test]
    fn attachments_are_limited_by_count_and_size() {
        assert_eq!(check_attachments(0, &[1, 2, 3, 4]), Ok(()));
        assert_eq!(check_attachments(3, &[1, 2]), Err(AttachmentError::Count));
        assert_eq!(check_attachments(0, &[0]), Err(AttachmentError::Size));
        assert_eq!(check_attachments(0, &[IMAGE_MAX_BYTES + 1]), Err(AttachmentError::Size));
        assert_eq!(check_attachments(0, &[IMAGE_MAX_BYTES]), Ok(()));
        assert_eq!(mime_for_name("a.JPG"), "image/jpeg");
        assert_eq!(mime_for_name("notes.pdf"), "application/octet-stream");
        assert!(is_previewable("image/webp") && !is_previewable("application/pdf"));
    }

    #[test]
    fn save_body_matches_the_web_request() {
        let linked = ProjectChoice::Existing { project_id: "a".into(), related: vec!["b".into()] };
        assert_eq!(
            save_body("  标题 ", " 说明\n", &linked, 1, true, None),
            json!({ "title": "标题", "description": "说明", "projectId": "a", "relatedProjectIds": ["b"], "priority": 1 })
        );
        // 远端设备不带相关项目。
        assert_eq!(
            save_body("t", "", &linked, 2, false, None),
            json!({ "title": "t", "description": "", "projectId": "a", "priority": 2 })
        );
        assert_eq!(
            save_body("t", "", &ProjectChoice::none(), 2, true, Some(("task-1", &["i1".to_string()]))),
            json!({ "id": "task-1", "retainImageIds": ["i1"], "title": "t", "description": "", "projectId": null, "relatedProjectIds": [], "priority": 2 })
        );
        assert_eq!(
            save_body("t", "", &ProjectChoice::New { name: "N".into(), cwd: Some("/w/n".into()) }, 3, true, None),
            json!({ "title": "t", "description": "", "newProject": { "name": "N", "cwd": "/w/n" }, "priority": 3 })
        );
        assert_eq!(
            save_body("t", "", &ProjectChoice::New { name: "N".into(), cwd: None }, 3, true, None)["newProject"],
            json!({ "name": "N" })
        );
    }
}
