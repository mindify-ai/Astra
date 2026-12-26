//! GitHub Issues, with the token of the app's own GitHub sign-in.

use reqwest::Method;
use serde_json::{Value, json};

use crate::http::{names, send, text, unreadable};
use crate::{
    Account, Client, Issue, IssueList, IssuesError, PAGE, Scope, Stage, Tracker, clip, time,
};

const T: Tracker = Tracker::Github;

/// `owner/repo#12` as (`owner/repo`, `12`).
pub(crate) fn parts(id: &str) -> Option<(&str, &str)> {
    let (repo, n) = id.split_once('#')?;
    let (owner, name) = repo.split_once('/')?;
    let ok = |s: &str| {
        !s.is_empty()
            && !s.starts_with('.')
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    let number = (1..=12).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit());
    (ok(owner) && ok(name) && number).then_some((repo, n))
}

/// An issue as GitHub sends it; `None` for a pull request, which GitHub lists among them.
fn parse(v: &Value) -> Option<Issue> {
    if !v["pull_request"].is_null() {
        return None;
    }
    let url = text(&v["html_url"])?;
    let path = url.strip_prefix("https://github.com/")?;
    let (repo, _) = path.split_once("/issues/")?;
    let id = format!("{repo}#{}", v["number"].as_u64()?);
    parts(&id)?;
    let closed = v["state"].as_str() == Some("closed");
    Some(Issue {
        tracker: T,
        project: Some(repo.to_string()),
        id,
        title: text(&v["title"])?,
        body: clip(v["body"].as_str().unwrap_or_default()),
        stage: if closed { Stage::Done } else { Stage::Open },
        status: if closed { "Closed" } else { "Open" }.into(),
        assignee: text(&v["assignee"]["login"]),
        labels: names(&v["labels"]),
        priority: None,
        updated_at: time(v["updated_at"].as_str()),
        url,
    })
}

impl Client {
    fn github(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(
                method,
                format!("{}{path}", self.at("https://api.github.com")),
            )
            .bearer_auth(&self.credential.token)
            .header("accept", "application/vnd.github+json")
    }

    fn github_path(id: &str) -> Result<String, IssuesError> {
        parts(id)
            .map(|(repo, n)| format!("/repos/{repo}/issues/{n}"))
            .ok_or_else(|| IssuesError::Invalid("Not a GitHub issue.".into()))
    }

    pub(crate) async fn github_account(&self) -> Result<Account, IssuesError> {
        let v = send(T, self.github(Method::GET, "/user")).await?;
        Ok(Account {
            name: text(&v["login"]).ok_or_else(|| unreadable(T))?,
            place: None,
        })
    }

    pub(crate) async fn github_list(&self, scope: Scope) -> Result<IssueList, IssuesError> {
        let filter = match scope {
            Scope::Mine => "assigned",
            Scope::All => "all",
        };
        let path = format!(
            "/issues?filter={filter}&state=open&pulls=false&sort=updated&direction=desc&per_page={PAGE}"
        );
        let v = send(T, self.github(Method::GET, &path)).await?;
        let page = v.as_array().ok_or_else(|| unreadable(T))?;
        Ok(IssueList {
            issues: page.iter().filter_map(parse).collect(),
            more: page.len() >= PAGE,
        })
    }

    pub(crate) async fn github_get(&self, id: &str) -> Result<Issue, IssuesError> {
        let v = send(T, self.github(Method::GET, &Self::github_path(id)?)).await?;
        parse(&v).ok_or_else(|| unreadable(T))
    }

    pub(crate) async fn github_comment(&self, id: &str, body: &str) -> Result<(), IssuesError> {
        let path = format!("{}/comments", Self::github_path(id)?);
        send(
            T,
            self.github(Method::POST, &path)
                .json(&json!({ "body": body })),
        )
        .await
        .map(drop)
    }

    pub(crate) async fn github_close(&self, id: &str) -> Result<(), IssuesError> {
        let body = json!({ "state": "closed", "state_reason": "completed" });
        send(
            T,
            self.github(Method::PATCH, &Self::github_path(id)?)
                .json(&body),
        )
        .await
        .map(drop)
    }
}
