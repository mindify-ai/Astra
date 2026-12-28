//! Jira Cloud, over its REST API v2 (v3 sends descriptions as a document tree, v2 as text). A classic API token
//! works on the person's own site; one with scopes only through Atlassian's gateway, by the site's cloud id.

use reqwest::Method;
use serde_json::{Value, json};

use crate::http::{names, send, text, unreadable};
use crate::{
    Account, Client, Issue, IssueList, IssuesError, PAGE, Scope, Stage, Tracker, clip, time,
};

const T: Tracker = Tracker::Jira;
const FIELDS: &str = "summary,description,status,project,assignee,labels,priority,updated";

/// `team.atlassian.net` from what was typed: the name alone, the host, or an address copied from the browser. No
/// other host is accepted, since the token goes there.
pub(crate) fn site(typed: &str) -> Result<String, IssuesError> {
    let typed = typed.trim().to_ascii_lowercase();
    let host = typed
        .strip_prefix("https://")
        .unwrap_or(&typed)
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let name = host.strip_suffix(".atlassian.net").unwrap_or(host);
    let ok = (1..=63).contains(&name.len())
        && !name.starts_with('-')
        && !name.ends_with('-')
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if ok {
        Ok(format!("{name}.atlassian.net"))
    } else {
        Err(IssuesError::Invalid(
            "Enter your Jira Cloud site, like team.atlassian.net.".into(),
        ))
    }
}

/// `new`, `indeterminate` and `done` are Jira's own keys, the same on every site.
fn stage(category: &Value) -> Stage {
    match category["key"].as_str() {
        Some("done") => Stage::Done,
        Some("indeterminate") => Stage::Started,
        _ => Stage::Open,
    }
}

fn parse(v: &Value, site: &str) -> Option<Issue> {
    let id = text(&v["key"]).filter(|k| crate::valid_id(T, k))?;
    let f = &v["fields"];
    Some(Issue {
        tracker: T,
        url: format!("https://{site}/browse/{id}"),
        id,
        title: text(&f["summary"])?,
        body: clip(f["description"].as_str().unwrap_or_default()),
        stage: stage(&f["status"]["statusCategory"]),
        status: text(&f["status"]["name"]).unwrap_or_default(),
        project: text(&f["project"]["name"]),
        assignee: text(&f["assignee"]["displayName"]),
        labels: names(&f["labels"]),
        priority: text(&f["priority"]["name"]),
        updated_at: time(f["updated"].as_str()),
    })
}

/// The transition that takes an issue to `to`. Won't do and Duplicate are "done" to Jira too, so with several ways
/// to finish and none of the usual names, the choice is the person's.
fn transition(v: &Value, to: Stage) -> Result<String, IssuesError> {
    let usual: &[&str] = match to {
        Stage::Done => &["done", "closed", "resolved", "completed"],
        _ => &["in progress"],
    };
    let ways: Vec<(String, String)> = v["transitions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| stage(&t["to"]["statusCategory"]) == to)
        .filter_map(|t| Some((text(&t["id"])?, text(&t["to"]["name"])?)))
        .collect();
    let named = usual
        .iter()
        .find_map(|u| ways.iter().find(|(_, name)| name.eq_ignore_ascii_case(u)));
    match (named, ways.as_slice()) {
        (Some((id, _)), _) | (None, [(id, _)]) => Ok(id.clone()),
        (None, []) => Err(IssuesError::Invalid(
            "Its Jira workflow does not allow that from where it stands.".into(),
        )),
        (None, several) if to == Stage::Done => Err(IssuesError::Invalid(format!(
            "Jira has several ways to finish it ({}). Choose one in Jira.",
            several
                .iter()
                .map(|(_, name)| name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ))),
        (None, [(id, _), ..]) => Ok(id.clone()),
    }
}

impl Client {
    fn site(&self) -> &str {
        self.credential.site.as_deref().unwrap_or_default()
    }

    fn jira(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        let base = match &self.credential.cloud_id {
            Some(id) => format!("{}/ex/jira/{id}", self.at("https://api.atlassian.com")),
            None => self.at(&format!("https://{}", self.site())),
        };
        self.http
            .request(method, format!("{base}/rest/api/2{path}"))
            .basic_auth(
                self.credential.email.as_deref().unwrap_or_default(),
                Some(&self.credential.token),
            )
            .header("accept", "application/json")
    }

    /// The site's cloud id, which it tells anyone; asked without the token.
    pub(crate) async fn jira_cloud_id(&self) -> Result<String, IssuesError> {
        let base = self.at(&format!("https://{}", self.site()));
        let v = send(T, self.http.get(format!("{base}/_edge/tenant_info"))).await?;
        text(&v["cloudId"])
            .filter(|id| {
                id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
            .ok_or_else(|| unreadable(T))
    }

    pub(crate) async fn jira_account(&self) -> Result<Account, IssuesError> {
        let v = send(T, self.jira(Method::GET, "/myself")).await?;
        Ok(Account {
            name: text(&v["displayName"]).ok_or_else(|| unreadable(T))?,
            place: Some(self.site().to_string()),
        })
    }

    pub(crate) async fn jira_list(&self, scope: Scope) -> Result<IssueList, IssuesError> {
        // Jira refuses a query without a restriction; the status is one.
        let jql = match scope {
            Scope::Mine => {
                "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC"
            }
            Scope::All => "statusCategory != Done ORDER BY updated DESC",
        };
        let body = json!({
            "jql": jql,
            "maxResults": PAGE,
            "fields": FIELDS.split(',').collect::<Vec<_>>(),
        });
        let v = send(T, self.jira(Method::POST, "/search/jql").json(&body)).await?;
        let page = v["issues"].as_array().ok_or_else(|| unreadable(T))?;
        Ok(IssueList {
            issues: page.iter().filter_map(|i| parse(i, self.site())).collect(),
            more: v["nextPageToken"].is_string(),
        })
    }

    pub(crate) async fn jira_get(&self, id: &str) -> Result<Issue, IssuesError> {
        let path = format!("/issue/{id}?fields={FIELDS}");
        let v = send(T, self.jira(Method::GET, &path)).await?;
        parse(&v, self.site()).ok_or_else(|| unreadable(T))
    }

    pub(crate) async fn jira_comment(&self, id: &str, body: &str) -> Result<(), IssuesError> {
        let path = format!("/issue/{id}/comment");
        send(
            T,
            self.jira(Method::POST, &path)
                .json(&json!({ "body": body })),
        )
        .await
        .map(drop)
    }

    pub(crate) async fn jira_advance(&self, id: &str, to: Stage) -> Result<(), IssuesError> {
        let path = format!("/issue/{id}/transitions");
        let way = transition(&send(T, self.jira(Method::GET, &path)).await?, to)?;
        let body = json!({ "transition": { "id": way } });
        send(T, self.jira(Method::POST, &path).json(&body))
            .await
            .map(drop)
    }
}
