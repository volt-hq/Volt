//! Host-only PR receipts. Validate the whole retry identity, including the
//! provider and its placement, before retaining it for another daemon.
use super::{HashSet, MAX_GENERATION, Value, lower_hex, valid_id};

fn text(value: &Value) -> bool {
    value.text().is_some_and(|s| {
        !s.is_empty() && s.chars().count() <= 4096 && !s.bytes().any(|b| b.is_ascii_control())
    })
}

fn pull_request(pr: &Value) -> bool {
    pr.only(&[
        "provider",
        "url",
        "number",
        "title",
        "repository",
        "headRefName",
        "headRefOid",
    ]) && matches!(pr.string("provider"), Some("github" | "azure-devops"))
        && pr
            .string("url")
            .is_some_and(|s| (1..=2000).contains(&s.chars().count()))
        && matches!(pr.get("number"), Some(Value::Number(1..=2147483647)))
        && ["title", "repository", "headRefName"]
            .iter()
            .all(|k| pr.get(k).is_some_and(text))
        && pr
            .string("headRefOid")
            .is_some_and(|s| matches!(s.len(), 40 | 64) && lower_hex(s))
}

fn placement(place: &Value) -> bool {
    place.only(&[
        "workspaceName",
        "workspaceGeneration",
        "worktreeId",
        "cwd",
        "sourceCwd",
        "sourceRootRelativePath",
        "commonDirectory",
        "pullRequest",
        "repositoryId",
        "headRepositoryId",
        "remote",
    ]) && [
        "workspaceName",
        "cwd",
        "sourceCwd",
        "commonDirectory",
        "repositoryId",
        "headRepositoryId",
        "remote",
    ]
    .iter()
    .all(|key| place.get(key).is_some_and(text))
        && matches!(
            place.get("workspaceGeneration"),
            Some(Value::Number(1..=MAX_GENERATION))
        )
        && place.string("worktreeId").is_some_and(valid_id)
        && place.get("sourceRootRelativePath").is_none_or(text)
        && place.get("pullRequest").is_some_and(pull_request)
}

pub(super) fn launches(value: &Value) -> bool {
    let Value::Array(launches) = value else {
        return false;
    };
    let mut seen = HashSet::new();
    launches.len() <= 64
        && launches.iter().all(|launch| {
            launch.only(&[
                "sessionId",
                "requestFingerprint",
                "placement",
                "disposition",
                "sessionGeneration",
                "storeId",
            ]) && launch.string("sessionId").is_some_and(|id| {
                (1..=128).contains(&id.len())
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
                    && seen.insert(id)
            }) && launch
                .string("requestFingerprint")
                .is_some_and(|s| s.len() == 64 && lower_hex(s))
                && matches!(launch.string("disposition"), Some("created" | "reused"))
                && launch.get("placement").is_some_and(placement)
                && launch.get("sessionGeneration").is_some() == launch.get("storeId").is_some()
                && launch.get("sessionGeneration").is_none_or(text)
                && launch.get("storeId").is_none_or(text)
        })
}

pub(super) fn recorded(tree: &Value) -> bool {
    matches!(tree.get("prReviewLaunches"), Some(Value::Array(records)) if !records.is_empty())
}
