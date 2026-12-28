//! Issues from the trackers a team already uses, for Mission Control: GitHub Issues, Linear, Jira Cloud and Asana.
//!
//! It lists open issues, reads one, comments on one and moves one on. Nothing here runs by itself: every write is
//! a call the person made. A key is only ever sent to its own tracker, at an address fixed here (Jira's is the
//! person's own `*.atlassian.net` site), and redirects are never followed with it.
//!
//! The text of an issue is written by other people. It is data: this crate never interprets it.

mod asana;
mod github;
mod http;
mod jira;
mod linear;

use serde::{Deserialize, Serialize};

/// Most issues asked of a tracker at once, newest activity first.
pub const PAGE: usize = 100;
/// Longest issue text kept, in characters.
const BODY_CHARS: usize = 16_000;
/// Longest comment sent, in characters (Jira's own limit is the smallest).
pub const MAX_COMMENT_CHARS: usize = 32_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Tracker {
    Github,
    Linear,
    Jira,
    Asana,
}

impl Tracker {
    pub const ALL: [Tracker; 4] = [
        Tracker::Github,
        Tracker::Linear,
        Tracker::Jira,
        Tracker::Asana,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Tracker::Github => "GitHub",
            Tracker::Linear => "Linear",
            Tracker::Jira => "Jira",
            Tracker::Asana => "Asana",
        }
    }
}

/// Where an issue stands, in the three steps every tracker has in some form.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    Open,
    Started,
    /// Finished, or closed for another reason.
    Done,
}

/// Whose issues to list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Scope {
    /// Assigned to the person whose key it is.
    Mine,
    /// Every open one they can see. Asana has no such list; it answers with theirs.
    All,
}

/// `@astra/client` `Issue`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub tracker: Tracker,
    /// What the tracker is asked by: `owner/repo#12`, `ENG-12`, or an Asana task's number.
    pub id: String,
    pub title: String,
    pub body: String,
    pub url: String,
    pub stage: Stage,
    /// The tracker's own word for where it stands ("In Review").
    pub status: String,
    /// The repository, team or project it is in.
    pub project: Option<String>,
    pub assignee: Option<String>,
    pub labels: Vec<String>,
    pub priority: Option<String>,
    /// RFC 3339.
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueList {
    pub issues: Vec<Issue>,
    /// The tracker has more than were asked for.
    pub more: bool,
}

/// Who a key belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub name: String,
    /// The workspace or site it opens; `None` where a key is not bound to one.
    pub place: Option<String>,
}

/// What signs in to a tracker.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    pub token: String,
    /// Jira: `team.atlassian.net`.
    #[serde(default)]
    pub site: Option<String>,
    /// Jira: the account the token was made by.
    #[serde(default)]
    pub email: Option<String>,
    /// Jira: set by [`Client::connect`] when the token has scopes, which only work through Atlassian's gateway.
    #[serde(default)]
    pub cloud_id: Option<String>,
}

impl Credential {
    pub fn token(token: impl Into<String>) -> Self {
        Self {
            token: token.into(),
            site: None,
            email: None,
            cloud_id: None,
        }
    }
}

/// Never the token.
impl std::fmt::Debug for Credential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credential")
            .field("site", &self.site)
            .finish_non_exhaustive()
    }
}

/// Messages are shown to people as they are; none contains a key.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum IssuesError {
    #[error("{} is not connected yet.", .0.name())]
    NotConnected(Tracker),
    #[error("{} did not accept the key. Check it, or connect again.", .0.name())]
    BadKey(Tracker),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Http(String),
}

/// One tracker, signed in to.
#[derive(Debug)]
pub struct Client {
    tracker: Tracker,
    credential: Credential,
    http: reqwest::Client,
    /// Tests only: every address is on this mock server.
    base: Option<String>,
}

impl Client {
    pub fn new(tracker: Tracker, credential: Credential) -> Result<Self, IssuesError> {
        Self::build(tracker, credential, None)
    }

    fn build(
        tracker: Tracker,
        mut credential: Credential,
        base: Option<String>,
    ) -> Result<Self, IssuesError> {
        if tracker == Tracker::Jira {
            credential.site = Some(jira::site(credential.site.as_deref().unwrap_or_default())?);
            if credential.email.as_deref().is_none_or(str::is_empty) {
                return Err(IssuesError::Invalid(
                    "Jira needs the email of the account the token was made by.".into(),
                ));
            }
        }
        Ok(Self {
            tracker,
            credential,
            http: http::client(base.is_none())?,
            base,
        })
    }

    /// Checks a new credential with its tracker. Returns it as it should be saved, with whose it is.
    pub async fn connect(
        tracker: Tracker,
        credential: Credential,
    ) -> Result<(Credential, Account), IssuesError> {
        Self::new(tracker, credential)?.sign_in().await
    }

    async fn sign_in(mut self) -> Result<(Credential, Account), IssuesError> {
        let account = match self.account().await {
            Err(IssuesError::BadKey(Tracker::Jira)) if self.credential.cloud_id.is_none() => {
                self.credential.cloud_id = Some(self.jira_cloud_id().await?);
                self.account().await?
            }
            other => other?,
        };
        Ok((self.credential, account))
    }

    pub async fn account(&self) -> Result<Account, IssuesError> {
        match self.tracker {
            Tracker::Github => self.github_account().await,
            Tracker::Linear => self.linear_account().await,
            Tracker::Jira => self.jira_account().await,
            Tracker::Asana => self.asana_account().await,
        }
    }

    /// Open issues, the most recently updated first.
    pub async fn list(&self, scope: Scope) -> Result<IssueList, IssuesError> {
        let mut list = match self.tracker {
            Tracker::Github => self.github_list(scope).await,
            Tracker::Linear => self.linear_list(scope).await,
            Tracker::Jira => self.jira_list(scope).await,
            Tracker::Asana => self.asana_list().await,
        }?;
        list.issues.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(list)
    }

    pub async fn get(&self, id: &str) -> Result<Issue, IssuesError> {
        self.check(id)?;
        match self.tracker {
            Tracker::Github => self.github_get(id).await,
            Tracker::Linear => self.linear_get(id).await,
            Tracker::Jira => self.jira_get(id).await,
            Tracker::Asana => self.asana_get(id).await,
        }
    }

    /// Posts a comment, as the person whose key it is.
    pub async fn comment(&self, id: &str, body: &str) -> Result<(), IssuesError> {
        self.check(id)?;
        let body = body.trim();
        if body.is_empty() {
            return Err(IssuesError::Invalid("The comment is empty.".into()));
        }
        if body.chars().count() > MAX_COMMENT_CHARS {
            return Err(IssuesError::Invalid("The comment is too long.".into()));
        }
        match self.tracker {
            Tracker::Github => self.github_comment(id, body).await,
            Tracker::Linear => self.linear_comment(id, body).await,
            Tracker::Jira => self.jira_comment(id, body).await,
            Tracker::Asana => self.asana_comment(id, body).await,
        }
    }

    /// Moves an issue on to started or done, and returns it as it is then. One already there is left as it is.
    pub async fn advance(&self, id: &str, to: Stage) -> Result<Issue, IssuesError> {
        let issue = self.get(id).await?;
        if issue.stage == to {
            return Ok(issue);
        }
        if to == Stage::Open || issue.stage == Stage::Done {
            return Err(IssuesError::Invalid(format!(
                "Reopen it in {}.",
                self.tracker.name()
            )));
        }
        match (self.tracker, to) {
            (Tracker::Github, Stage::Done) => self.github_close(id).await?,
            (Tracker::Linear, _) => self.linear_advance(id, to).await?,
            (Tracker::Jira, _) => self.jira_advance(id, to).await?,
            (Tracker::Asana, Stage::Done) => self.asana_complete(id).await?,
            (t, _) => {
                return Err(IssuesError::Invalid(format!(
                    "{} has no started state.",
                    t.name()
                )));
            }
        }
        self.get(id).await
    }

    /// Ids come from the webview and go into addresses: anything but the tracker's own form is refused.
    fn check(&self, id: &str) -> Result<(), IssuesError> {
        if valid_id(self.tracker, id) {
            Ok(())
        } else {
            Err(IssuesError::Invalid(format!(
                "Not a {} issue.",
                self.tracker.name()
            )))
        }
    }

    fn at(&self, base: &str) -> String {
        self.base.clone().unwrap_or_else(|| base.to_string())
    }
}

/// `owner/repo#12`, `ENG-12`, or digits.
pub fn valid_id(tracker: Tracker, id: &str) -> bool {
    let digits = |s: &str| (1..=20).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit());
    match tracker {
        Tracker::Github => github::parts(id).is_some(),
        Tracker::Linear | Tracker::Jira => id.split_once('-').is_some_and(|(team, n)| {
            digits(n)
                && team.len() <= 32
                && team.starts_with(|c: char| c.is_ascii_alphabetic())
                && team.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        }),
        Tracker::Asana => digits(id),
    }
}

fn clip(text: &str) -> String {
    match text.char_indices().nth(BODY_CHARS) {
        Some((i, _)) => format!("{}…", &text[..i]),
        None => text.to_string(),
    }
}

/// A tracker's time as RFC 3339 in UTC, so times from different trackers sort and every browser reads them.
fn time(text: Option<&str>) -> Option<String> {
    let text = text?;
    chrono::DateTime::parse_from_rfc3339(text)
        // Jira: `2026-12-24T12:51:40.718-0600`.
        .or_else(|_| chrono::DateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f%z"))
        .ok()
        .map(|t| {
            t.to_utc()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
}

#[cfg(test)]
mod tests;
