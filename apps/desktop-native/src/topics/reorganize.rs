//! 「重新整理」话题（网页 `pages/topics/reorganize-logic.ts` 和 `reorganize-dialog.tsx` 的数据部分）：
//! daemon 里跑一次模型规划，给出要合并的几组话题，人勾选后才应用。

use std::collections::HashSet;

use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Member {
    pub id: String,
    pub name: String,
    pub session_count: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Group {
    pub name: String,
    pub reason: String,
    /// 合并后留下的话题；一组靠它区分，不会和别的组重复。
    pub into_id: String,
    /// 第一个是留下的那条。
    pub members: Vec<Member>,
    /// 合并后标记完成。
    pub archive: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub topic_count: u64,
    pub reviewed_count: u64,
    pub groups: Vec<Group>,
}

/// daemon 对这次规划的说法。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlanStatus {
    Idle,
    /// 排在别的模型调用后面。
    Queued(String),
    Running(String),
    Ready(Plan),
    Failed(String),
}

fn text(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

pub fn parse_status(value: &Value) -> Option<PlanStatus> {
    match value.get("state")?.as_str()? {
        "idle" => Some(PlanStatus::Idle),
        "queued" => Some(PlanStatus::Queued(text(value, "startedAt"))),
        "running" => Some(PlanStatus::Running(text(value, "startedAt"))),
        "failed" => Some(PlanStatus::Failed(text(value, "message"))),
        "ready" => {
            let plan = value.get("plan")?;
            let groups = plan
                .get("groups")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|group| {
                            Some(Group {
                                name: text(group, "name"),
                                reason: text(group, "reason"),
                                into_id: group.get("intoTopicId")?.as_str()?.to_string(),
                                members: group
                                    .get("members")
                                    .and_then(Value::as_array)
                                    .map(|members| {
                                        members
                                            .iter()
                                            .filter_map(|member| {
                                                Some(Member {
                                                    id: member.get("topicId")?.as_str()?.to_string(),
                                                    name: text(member, "name"),
                                                    session_count: member.get("sessionCount").and_then(Value::as_u64).unwrap_or(0),
                                                })
                                            })
                                            .collect()
                                    })
                                    .unwrap_or_default(),
                                archive: group.get("archive").and_then(Value::as_bool).unwrap_or(false),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Some(PlanStatus::Ready(Plan {
                topic_count: plan.get("topicCount").and_then(Value::as_u64).unwrap_or(0),
                reviewed_count: plan.get("reviewedCount").and_then(Value::as_u64).unwrap_or(0),
                groups,
            }))
        }
        _ => None,
    }
}

/// 还接受的组（没被取消勾选的）。
pub fn selected_groups<'a>(plan: &'a Plan, declined: &HashSet<String>) -> Vec<&'a Group> {
    plan.groups.iter().filter(|group| !declined.contains(&group.into_id)).collect()
}

/// 应用已接受的组之后还剩多少话题。
pub fn topics_after(plan: &Plan, declined: &HashSet<String>) -> u64 {
    let absorbed: u64 = selected_groups(plan, declined).iter().map(|group| (group.members.len() as u64).saturating_sub(1)).sum();
    plan.topic_count.saturating_sub(absorbed)
}

/// 在集合里有就去掉、没有就加上。
pub fn toggle(set: &mut HashSet<String>, id: &str) {
    if !set.remove(id) {
        set.insert(id.to_string());
    }
}

/// `3:07`，超过一小时是 `1:02:07`，各语言一样。
pub fn format_elapsed(ms: i64) -> String {
    let total = (ms.max(0) / 1000) as u64;
    let (hours, minutes, seconds) = (total / 3600, total % 3600 / 60, total % 60);
    if hours > 0 { format!("{hours}:{minutes:02}:{seconds:02}") } else { format!("{minutes}:{seconds:02}") }
}

/// 应用请求的正文：每组留下第一个成员，其余并进来。
pub fn apply_body(groups: &[&Group]) -> Value {
    json!({
        "groups": groups
            .iter()
            .map(|group| json!({
                "intoTopicId": group.into_id,
                "fromTopicIds": group.members.iter().skip(1).map(|member| member.id.clone()).collect::<Vec<_>>(),
                "name": group.name,
                "archive": group.archive,
            }))
            .collect::<Vec<_>>(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(id: &str, sessions: u64) -> Member {
        Member { id: id.into(), name: id.into(), session_count: sessions }
    }

    fn plan() -> Plan {
        Plan {
            topic_count: 10,
            reviewed_count: 10,
            groups: vec![
                Group { name: "甲".into(), reason: String::new(), into_id: "a".into(), members: vec![member("a", 1), member("b", 2), member("c", 3)], archive: false },
                Group { name: "乙".into(), reason: "同一件事".into(), into_id: "d".into(), members: vec![member("d", 1), member("e", 1)], archive: true },
            ],
        }
    }

    #[test]
    fn status_parses_every_state() {
        assert_eq!(parse_status(&json!({ "state": "idle" })), Some(PlanStatus::Idle));
        assert_eq!(parse_status(&json!({ "state": "queued", "startedAt": "t" })), Some(PlanStatus::Queued("t".into())));
        assert_eq!(parse_status(&json!({ "state": "running", "startedAt": "t" })), Some(PlanStatus::Running("t".into())));
        assert_eq!(parse_status(&json!({ "state": "failed", "message": "错了" })), Some(PlanStatus::Failed("错了".into())));
        assert_eq!(parse_status(&json!({ "state": "other" })), None);
        let ready = json!({ "state": "ready", "plan": { "topicCount": 10, "reviewedCount": 8, "topicCountAfter": 7, "groups": [
            { "name": "甲", "reason": "r", "intoTopicId": "a", "archive": false, "members": [{ "topicId": "a", "name": "A", "sessionCount": 2 }, { "topicId": "b", "name": "B", "sessionCount": 1 }] },
            { "name": "坏", "reason": "", "archive": false, "members": [] }
        ] } });
        let Some(PlanStatus::Ready(parsed)) = parse_status(&ready) else { panic!("应该解析成计划") };
        assert_eq!((parsed.topic_count, parsed.reviewed_count, parsed.groups.len()), (10, 8, 1));
        assert_eq!(parsed.groups[0].members[1], Member { id: "b".into(), name: "B".into(), session_count: 1 });
    }

    #[test]
    fn declining_a_group_keeps_its_topics() {
        let plan = plan();
        let mut declined = HashSet::new();
        assert_eq!(topics_after(&plan, &declined), 7);
        toggle(&mut declined, "a");
        assert_eq!(topics_after(&plan, &declined), 9);
        assert_eq!(selected_groups(&plan, &declined).len(), 1);
        toggle(&mut declined, "a");
        assert!(declined.is_empty());
    }

    #[test]
    fn elapsed_reads_like_a_clock() {
        assert_eq!(format_elapsed(-5), "0:00");
        assert_eq!(format_elapsed(7_000), "0:07");
        assert_eq!(format_elapsed(187_000), "3:07");
        assert_eq!(format_elapsed(3_727_000), "1:02:07");
    }

    #[test]
    fn apply_body_keeps_the_survivor_out_of_from() {
        let plan = plan();
        let chosen: Vec<&Group> = plan.groups.iter().collect();
        let body = apply_body(&chosen);
        assert_eq!(body["groups"][0]["fromTopicIds"], json!(["b", "c"]));
        assert_eq!(body["groups"][0]["intoTopicId"], "a");
        assert_eq!(body["groups"][1]["archive"], true);
    }
}
