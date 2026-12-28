//! Asana, with a personal access token. Asana lists the tasks of one assignee in one workspace, so what is listed
//! is the person's own, across their workspaces; a list of everybody's needs a paid plan.

use reqwest::Method;
use serde_json::{Value, json};

use crate::http::{send, text, unreadable};
use crate::{Account, Client, Issue, IssueList, IssuesError, PAGE, Stage, Tracker, clip, time};

const T: Tracker = Tracker::Asana;
const FIELDS: &str = "name,notes,permalink_url,completed,modified_at,assignee.name,tags.name,\
                      memberships.project.name,memberships.section.name";
/// Most workspaces asked: each one is a request.
const WORKSPACES: usize = 5;

fn parse(v: &Value) -> Option<Issue> {
    let url = text(&v["permalink_url"]).filter(|u| u.starts_with("https://app.asana.com/"))?;
    let done = v["completed"].as_bool() == Some(true);
    let place = &v["memberships"][0];
    Some(Issue {
        tracker: T,
        id: text(&v["gid"]).filter(|id| crate::valid_id(T, id))?,
        title: text(&v["name"])?,
        body: clip(v["notes"].as_str().unwrap_or_default()),
        url,
        stage: if done { Stage::Done } else { Stage::Open },
        status: if done {
            "Completed".into()
        } else {
            text(&place["section"]["name"]).unwrap_or_else(|| "Open".into())
        },
        project: text(&place["project"]["name"]),
        assignee: text(&v["assignee"]["name"]),
        labels: crate::http::names(&v["tags"]),
        priority: None,
        updated_at: time(v["modified_at"].as_str()),
    })
}

impl Client {
    fn asana(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(
                method,
                format!("{}/api/1.0{path}", self.at("https://app.asana.com")),
            )
            .bearer_auth(&self.credential.token)
            .header("accept", "application/json")
    }

    async fn asana_me(&self) -> Result<Value, IssuesError> {
        let path = "/users/me?opt_fields=name,workspaces.name";
        let mut v = send(T, self.asana(Method::GET, path)).await?;
        Ok(v["data"].take())
    }

    pub(crate) async fn asana_account(&self) -> Result<Account, IssuesError> {
        let me = self.asana_me().await?;
        let places = crate::http::names(&me["workspaces"]);
        Ok(Account {
            name: text(&me["name"]).ok_or_else(|| unreadable(T))?,
            place: (!places.is_empty()).then(|| places.join(", ")),
        })
    }

    pub(crate) async fn asana_list(&self) -> Result<IssueList, IssuesError> {
        let me = self.asana_me().await?;
        let spaces: Vec<String> = me["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|w| text(&w["gid"]))
            .filter(|id| crate::valid_id(T, id))
            .collect();
        let mut list = IssueList {
            issues: Vec::new(),
            more: spaces.len() > WORKSPACES,
        };
        for space in spaces.iter().take(WORKSPACES) {
            let path = format!(
                "/tasks?assignee=me&workspace={space}&completed_since=now&limit={PAGE}&opt_fields={FIELDS}"
            );
            let v = send(T, self.asana(Method::GET, &path)).await?;
            let page = v["data"].as_array().ok_or_else(|| unreadable(T))?;
            list.issues.extend(page.iter().filter_map(parse));
            list.more |= !v["next_page"].is_null();
        }
        Ok(list)
    }

    pub(crate) async fn asana_get(&self, id: &str) -> Result<Issue, IssuesError> {
        let path = format!("/tasks/{id}?opt_fields={FIELDS}");
        let v = send(T, self.asana(Method::GET, &path)).await?;
        parse(&v["data"]).ok_or_else(|| unreadable(T))
    }

    pub(crate) async fn asana_comment(&self, id: &str, body: &str) -> Result<(), IssuesError> {
        let request = self
            .asana(Method::POST, &format!("/tasks/{id}/stories"))
            .json(&json!({ "data": { "text": body } }));
        send(T, request).await.map(drop)
    }

    pub(crate) async fn asana_complete(&self, id: &str) -> Result<(), IssuesError> {
        let request = self
            .asana(Method::PUT, &format!("/tasks/{id}"))
            .json(&json!({ "data": { "completed": true } }));
        send(T, request).await.map(drop)
    }
}
