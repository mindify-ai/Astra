//! Linear, over its GraphQL API with a personal API key.

use serde_json::{Value, json};

use crate::http::{names, send, text, unreadable};
use crate::{
    Account, Client, Issue, IssueList, IssuesError, PAGE, Scope, Stage, Tracker, clip, time,
};

const T: Tracker = Tracker::Linear;

const FIELDS: &str = "id identifier title description url priority priorityLabel updatedAt \
    state { name type } team { name } project { name } assignee { displayName } \
    labels(first: 5) { nodes { name } }";

fn stage(kind: &str) -> Stage {
    match kind {
        "started" => Stage::Started,
        "completed" | "canceled" | "duplicate" => Stage::Done,
        _ => Stage::Open,
    }
}

fn parse(v: &Value) -> Option<Issue> {
    let url = text(&v["url"]).filter(|u| u.starts_with("https://linear.app/"))?;
    Some(Issue {
        tracker: T,
        id: text(&v["identifier"])?,
        title: text(&v["title"])?,
        body: clip(v["description"].as_str().unwrap_or_default()),
        url,
        stage: stage(v["state"]["type"].as_str().unwrap_or_default()),
        status: text(&v["state"]["name"]).unwrap_or_default(),
        project: text(&v["project"]["name"]).or_else(|| text(&v["team"]["name"])),
        assignee: text(&v["assignee"]["displayName"]),
        labels: names(&v["labels"]["nodes"]),
        // 0 is "No priority".
        priority: text(&v["priorityLabel"]).filter(|_| v["priority"].as_f64() != Some(0.0)),
        updated_at: time(v["updatedAt"].as_str()),
    })
}

impl Client {
    /// Linear answers a refused query with `errors`, often beside a 200.
    async fn linear(&self, query: &str, variables: Value) -> Result<Value, IssuesError> {
        let request = self
            .http
            .post(format!("{}/graphql", self.at("https://api.linear.app")))
            // A personal key goes without "Bearer".
            .header("authorization", &self.credential.token)
            .json(&json!({ "query": query, "variables": variables }));
        let mut v = send(T, request).await?;
        if let Some(e) = v["errors"].get(0) {
            let x = &e["extensions"];
            return Err(match x["code"].as_str() {
                Some("AUTHENTICATION_ERROR") => IssuesError::BadKey(T),
                Some("RATELIMITED") => IssuesError::Http(
                    "Linear is limiting requests. Try again in a few minutes.".into(),
                ),
                _ => IssuesError::Http(
                    text(&x["userPresentableMessage"])
                        .or_else(|| text(&e["message"]))
                        .map_or_else(
                            || "Linear refused the request.".into(),
                            |m| format!("Linear: {m}"),
                        ),
                ),
            });
        }
        match v["data"].take() {
            Value::Null => Err(unreadable(T)),
            data => Ok(data),
        }
    }

    pub(crate) async fn linear_account(&self) -> Result<Account, IssuesError> {
        let v = self
            .linear(
                "query { viewer { name organization { urlKey } } }",
                json!({}),
            )
            .await?;
        Ok(Account {
            name: text(&v["viewer"]["name"]).ok_or_else(|| unreadable(T))?,
            place: text(&v["viewer"]["organization"]["urlKey"]),
        })
    }

    pub(crate) async fn linear_list(&self, scope: Scope) -> Result<IssueList, IssuesError> {
        let mut filter =
            json!({ "state": { "type": { "nin": ["completed", "canceled", "duplicate"] } } });
        if scope == Scope::Mine {
            filter["assignee"] = json!({ "isMe": { "eq": true } });
        }
        let query = format!(
            "query($n: Int!, $f: IssueFilter) {{ issues(first: $n, filter: $f, orderBy: updatedAt) \
             {{ nodes {{ {FIELDS} }} pageInfo {{ hasNextPage }} }} }}"
        );
        let v = self
            .linear(&query, json!({ "n": PAGE, "f": filter }))
            .await?;
        let nodes = v["issues"]["nodes"]
            .as_array()
            .ok_or_else(|| unreadable(T))?;
        Ok(IssueList {
            issues: nodes.iter().filter_map(parse).collect(),
            more: v["issues"]["pageInfo"]["hasNextPage"].as_bool() == Some(true),
        })
    }

    pub(crate) async fn linear_get(&self, id: &str) -> Result<Issue, IssuesError> {
        let query = format!("query($id: String!) {{ issue(id: $id) {{ {FIELDS} }} }}");
        let v = self.linear(&query, json!({ "id": id })).await?;
        parse(&v["issue"]).ok_or_else(|| unreadable(T))
    }

    pub(crate) async fn linear_comment(&self, id: &str, body: &str) -> Result<(), IssuesError> {
        let v = self
            .linear(
                "query($id: String!) { issue(id: $id) { id } }",
                json!({ "id": id }),
            )
            .await?;
        let uuid = text(&v["issue"]["id"]).ok_or_else(|| unreadable(T))?;
        let v = self
            .linear(
                "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }",
                json!({ "input": { "issueId": uuid, "body": body } }),
            )
            .await?;
        succeeded(&v["commentCreate"])
    }

    /// To the team's first state of the kind: teams name theirs as they like.
    pub(crate) async fn linear_advance(&self, id: &str, to: Stage) -> Result<(), IssuesError> {
        let kind = if to == Stage::Done {
            "completed"
        } else {
            "started"
        };
        let v = self
            .linear(
                "query($id: String!) { issue(id: $id) { id team { states(first: 100) { nodes { id type position } } } } }",
                json!({ "id": id }),
            )
            .await?;
        let position = |s: &Value| s["position"].as_f64().unwrap_or(f64::MAX);
        let state = v["issue"]["team"]["states"]["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|s| s["type"].as_str() == Some(kind))
            .min_by(|a, b| position(a).total_cmp(&position(b)))
            .and_then(|s| text(&s["id"]))
            .ok_or_else(|| IssuesError::Invalid(format!("Its Linear team has no {kind} state.")))?;
        let v = self
            .linear(
                "mutation($id: String!, $state: String!) { issueUpdate(id: $id, input: { stateId: $state }) { success } }",
                json!({ "id": id, "state": state }),
            )
            .await?;
        succeeded(&v["issueUpdate"])
    }
}

fn succeeded(v: &Value) -> Result<(), IssuesError> {
    if v["success"].as_bool() == Some(true) {
        Ok(())
    } else {
        Err(IssuesError::Http("Linear did not save the change.".into()))
    }
}
