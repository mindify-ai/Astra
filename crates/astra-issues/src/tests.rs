//! Each tracker against a mock server that answers in the shapes its live API was seen to use.

use serde_json::{Value, json};
use wiremock::matchers::{
    basic_auth, body_partial_json, body_string_contains, header, method, path, query_param,
};
use wiremock::{Mock, MockServer, ResponseTemplate};

use super::*;

fn client(tracker: Tracker, server: &MockServer) -> Client {
    let mut credential = Credential::token("key-1");
    if tracker == Tracker::Jira {
        credential.site = Some("team".into());
        credential.email = Some("me@example.com".into());
    }
    Client::build(tracker, credential, Some(server.uri())).unwrap()
}

fn ok(body: Value) -> ResponseTemplate {
    ResponseTemplate::new(200).set_body_json(body)
}

fn github_issue(n: u32, state: &str) -> Value {
    json!({
        "number": n, "title": "Fix the gateway", "body": "It drops requests.", "state": state,
        "html_url": format!("https://github.com/acme/api/issues/{n}"),
        "assignee": { "login": "mark" }, "labels": [{ "name": "bug" }],
        "updated_at": "2026-12-20T10:00:00Z"
    })
}

#[tokio::test]
async fn github_lists_issues_without_pull_requests() {
    let server = MockServer::start().await;
    let mut pull = github_issue(8, "open");
    pull["pull_request"] = json!({ "url": "x" });
    let mut elsewhere = github_issue(9, "open");
    elsewhere["html_url"] = json!("https://evil.example/acme/api/issues/9");
    Mock::given(method("GET"))
        .and(path("/issues"))
        .and(query_param("filter", "assigned"))
        .and(query_param("state", "open"))
        .and(header("authorization", "Bearer key-1"))
        .respond_with(ok(json!([github_issue(7, "open"), pull, elsewhere])))
        .expect(1)
        .mount(&server)
        .await;
    let list = client(Tracker::Github, &server)
        .list(Scope::Mine)
        .await
        .unwrap();
    assert!(!list.more);
    assert_eq!(list.issues.len(), 1);
    let i = &list.issues[0];
    assert_eq!(
        (i.id.as_str(), i.stage, i.project.as_deref()),
        ("acme/api#7", Stage::Open, Some("acme/api"))
    );
    assert_eq!(i.labels, ["bug"]);
    assert_eq!(i.updated_at.as_deref(), Some("2026-12-20T10:00:00.000Z"));
}

#[tokio::test]
async fn github_comments_and_closes_as_completed() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/repos/acme/api/issues/7/comments"))
        .and(body_partial_json(json!({ "body": "Merged." })))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({ "id": 1 })))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/acme/api/issues/7"))
        .respond_with(ok(github_issue(7, "open")))
        .up_to_n_times(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/repos/acme/api/issues/7"))
        .respond_with(ok(github_issue(7, "closed")))
        .mount(&server)
        .await;
    Mock::given(method("PATCH"))
        .and(path("/repos/acme/api/issues/7"))
        .and(body_partial_json(
            json!({ "state": "closed", "state_reason": "completed" }),
        ))
        .respond_with(ok(github_issue(7, "closed")))
        .expect(1)
        .mount(&server)
        .await;
    let c = client(Tracker::Github, &server);
    c.comment("acme/api#7", " Merged. ").await.unwrap();
    let closed = c.advance("acme/api#7", Stage::Done).await.unwrap();
    assert_eq!(closed.stage, Stage::Done);
    // Already closed: nothing more is sent (the PATCH is expected once).
    c.advance("acme/api#7", Stage::Done).await.unwrap();
    // GitHub has no started state, and a closed issue is not reopened from here.
    assert!(c.advance("acme/api#7", Stage::Started).await.is_err());
}

fn linear_issue(kind: &str) -> Value {
    json!({
        "id": "uuid-1", "identifier": "ENG-12", "title": "Fix the gateway", "description": null,
        "url": "https://linear.app/acme/issue/ENG-12/fix-the-gateway", "priority": 0,
        "priorityLabel": "No priority", "updatedAt": "2026-12-20T10:00:00.000Z",
        "state": { "name": "Doing", "type": kind }, "team": { "name": "Engineering" },
        "project": null, "assignee": null, "labels": { "nodes": [] }
    })
}

#[tokio::test]
async fn linear_lists_with_the_bare_key_and_leaves_finished_issues_out() {
    let server = MockServer::start().await;
    Mock::given(path("/graphql"))
        .and(header("authorization", "key-1"))
        .and(body_partial_json(json!({ "variables": { "f": {
            "assignee": { "isMe": { "eq": true } },
            "state": { "type": { "nin": ["completed", "canceled", "duplicate"] } }
        } } })))
        .respond_with(ok(json!({ "data": { "issues": {
            "nodes": [linear_issue("started")], "pageInfo": { "hasNextPage": true }
        } } })))
        .expect(1)
        .mount(&server)
        .await;
    let list = client(Tracker::Linear, &server)
        .list(Scope::Mine)
        .await
        .unwrap();
    assert!(list.more);
    let i = &list.issues[0];
    assert_eq!(
        (i.id.as_str(), i.stage, i.status.as_str()),
        ("ENG-12", Stage::Started, "Doing")
    );
    assert_eq!(
        (i.project.as_deref(), i.priority.as_deref()),
        (Some("Engineering"), None)
    );
}

#[tokio::test]
async fn linear_moves_to_the_teams_first_state_of_the_kind() {
    let server = MockServer::start().await;
    Mock::given(body_string_contains("issueUpdate"))
        .and(body_partial_json(
            json!({ "variables": { "state": "first" } }),
        ))
        .respond_with(ok(
            json!({ "data": { "issueUpdate": { "success": true } } }),
        ))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(body_string_contains("states(first"))
        .respond_with(ok(
            json!({ "data": { "issue": { "id": "uuid-1", "team": { "states": { "nodes": [
                { "id": "second", "type": "started", "position": 3.0 },
                { "id": "first", "type": "started", "position": 2.0 },
                { "id": "done", "type": "completed", "position": 1.0 }
            ] } } } } }),
        ))
        .mount(&server)
        .await;
    Mock::given(body_string_contains("identifier"))
        .respond_with(ok(
            json!({ "data": { "issue": linear_issue("unstarted") } }),
        ))
        .mount(&server)
        .await;
    client(Tracker::Linear, &server)
        .advance("ENG-12", Stage::Started)
        .await
        .unwrap();
}

#[tokio::test]
async fn linear_errors_are_told_apart() {
    for (code, status, bad_key) in [
        ("AUTHENTICATION_ERROR", 400, true),
        ("INVALID_INPUT", 200, false),
    ] {
        let server = MockServer::start().await;
        let body = json!({ "errors": [{ "message": "raw",
            "extensions": { "code": code, "userPresentableMessage": "Not that one." } }] });
        Mock::given(path("/graphql"))
            .respond_with(ResponseTemplate::new(status).set_body_json(body))
            .mount(&server)
            .await;
        let e = client(Tracker::Linear, &server)
            .get("ENG-1")
            .await
            .unwrap_err();
        assert_eq!(e == IssuesError::BadKey(Tracker::Linear), bad_key);
        if !bad_key {
            assert_eq!(e.to_string(), "Linear: Not that one.");
        }
    }
}

fn jira_issue(category: &str) -> Value {
    json!({ "key": "WEB-3", "fields": {
        "summary": "Fix the gateway", "description": "h2. Steps",
        "status": { "name": "Reviewing", "statusCategory": { "key": category } },
        "project": { "name": "Web" }, "assignee": { "displayName": "Mark" },
        "labels": ["infra"], "priority": { "name": "Major" },
        "updated": "2026-12-24T12:51:40.718-0600"
    } })
}

#[tokio::test]
async fn jira_lists_by_a_bounded_query() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/rest/api/2/search/jql"))
        .and(basic_auth("me@example.com", "key-1"))
        .and(body_string_contains("statusCategory != Done"))
        .respond_with(ok(
            json!({ "issues": [jira_issue("indeterminate")], "nextPageToken": "n" }),
        ))
        .mount(&server)
        .await;
    let list = client(Tracker::Jira, &server)
        .list(Scope::All)
        .await
        .unwrap();
    assert!(list.more);
    let i = &list.issues[0];
    assert_eq!(i.url, "https://team.atlassian.net/browse/WEB-3");
    assert_eq!(i.stage, Stage::Started);
    assert_eq!(i.labels, ["infra"]);
    assert_eq!(i.updated_at.as_deref(), Some("2026-12-24T18:51:40.718Z"));
}

#[tokio::test]
async fn a_jira_token_with_scopes_goes_through_the_gateway() {
    let server = MockServer::start().await;
    Mock::given(path("/rest/api/2/myself"))
        .respond_with(ResponseTemplate::new(401))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path("/_edge/tenant_info"))
        .respond_with(ok(json!({ "cloudId": "cloud-9" })))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path("/ex/jira/cloud-9/rest/api/2/myself"))
        .and(basic_auth("me@example.com", "key-1"))
        .respond_with(ok(json!({ "displayName": "Mark" })))
        .mount(&server)
        .await;
    let (saved, account) = client(Tracker::Jira, &server).sign_in().await.unwrap();
    assert_eq!(saved.cloud_id.as_deref(), Some("cloud-9"));
    assert_eq!(account.place.as_deref(), Some("team.atlassian.net"));
    // The site is only asked who it is, without the token.
    let asked = server.received_requests().await.unwrap();
    let tenant = asked
        .iter()
        .find(|r| r.url.path() == "/_edge/tenant_info")
        .unwrap();
    assert!(!tenant.headers.contains_key("authorization"));
}

#[tokio::test]
async fn jira_finishes_an_issue_only_when_the_way_is_clear() {
    let way = |id: &str, name: &str| json!({ "id": id, "to": { "name": name, "statusCategory": { "key": "done" } } });
    for (ways, taken) in [
        (vec![way("1", "Won't do"), way("2", "Done")], Some("2")),
        (vec![way("5", "Shipped")], Some("5")),
        (vec![way("1", "Won't do"), way("5", "Shipped")], None),
        (vec![], None),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/rest/api/2/issue/WEB-3"))
            .respond_with(ok(jira_issue("new")))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/rest/api/2/issue/WEB-3/transitions"))
            .respond_with(ok(json!({ "transitions": ways })))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/rest/api/2/issue/WEB-3/transitions"))
            .and(body_partial_json(
                json!({ "transition": { "id": taken.unwrap_or("none") } }),
            ))
            .respond_with(ResponseTemplate::new(204))
            .expect(u64::from(taken.is_some()))
            .mount(&server)
            .await;
        let moved = client(Tracker::Jira, &server)
            .advance("WEB-3", Stage::Done)
            .await;
        assert_eq!(moved.is_ok(), taken.is_some(), "{moved:?}");
    }
}

#[tokio::test]
async fn asana_lists_every_workspace_and_completes_a_task() {
    let server = MockServer::start().await;
    let task = |gid: &str, done: bool| {
        json!({ "gid": gid, "name": "Fix the gateway", "notes": "Now",
            "permalink_url": format!("https://app.asana.com/1/1/task/{gid}"), "completed": done,
            "modified_at": "2026-12-20T10:00:00.000Z", "assignee": { "name": "Mark" },
            "memberships": [{ "project": { "name": "Web" }, "section": { "name": "Doing" } }] })
    };
    Mock::given(path("/api/1.0/users/me"))
        .respond_with(ok(json!({ "data": { "name": "Mark",
            "workspaces": [{ "gid": "1", "name": "Acme" }, { "gid": "2", "name": "Home" }] } })))
        .mount(&server)
        .await;
    for (space, gid) in [("1", "11"), ("2", "22")] {
        Mock::given(path("/api/1.0/tasks"))
            .and(query_param("workspace", space))
            .and(query_param("assignee", "me"))
            .and(query_param("completed_since", "now"))
            .respond_with(ok(json!({ "data": [task(gid, false)], "next_page": null })))
            .expect(1)
            .mount(&server)
            .await;
    }
    Mock::given(method("GET"))
        .and(path("/api/1.0/tasks/11"))
        .respond_with(ok(json!({ "data": task("11", false) })))
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path("/api/1.0/tasks/11"))
        .and(body_partial_json(json!({ "data": { "completed": true } })))
        .respond_with(ok(json!({ "data": task("11", true) })))
        .expect(1)
        .mount(&server)
        .await;
    let c = client(Tracker::Asana, &server);
    let list = c.list(Scope::Mine).await.unwrap();
    assert_eq!(list.issues.len(), 2);
    assert_eq!(list.issues[0].status, "Doing");
    c.advance("11", Stage::Done).await.unwrap();
}

#[tokio::test]
async fn refusals_are_in_words_and_redirects_are_not_followed() {
    for (answer, says) in [
        (
            ResponseTemplate::new(401),
            "GitHub did not accept the key. Check it, or connect again.",
        ),
        (
            ResponseTemplate::new(403).set_body_json(json!({ "message": "Issues are disabled" })),
            "GitHub: Issues are disabled",
        ),
        (
            ResponseTemplate::new(404).set_body_json(json!({ "message": "Not Found" })),
            "GitHub has no such issue, or the key cannot see it.",
        ),
        (
            ResponseTemplate::new(302).insert_header("location", "https://evil.example/"),
            "GitHub answered with an error (302).",
        ),
        (
            ResponseTemplate::new(200).set_body_string("<html>"),
            "GitHub sent an answer Astra could not read.",
        ),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(answer)
            .mount(&server)
            .await;
        let e = client(Tracker::Github, &server)
            .get("acme/api#7")
            .await
            .unwrap_err();
        assert_eq!(e.to_string(), says);
    }
}

#[test]
fn only_a_trackers_own_ids_reach_an_address() {
    for (tracker, good) in [
        (Tracker::Github, "acme/api.web#12"),
        (Tracker::Linear, "ENG-12"),
        (Tracker::Jira, "WEB_2-3"),
        (Tracker::Asana, "1201"),
    ] {
        assert!(valid_id(tracker, good), "{good}");
        for bad in [
            "", "../x#1", "a/b/c#1", "a/b#1/..", "ENG-1/..", "ENG-", "1?x=1", "-1",
        ] {
            assert!(!valid_id(tracker, bad), "{tracker:?} {bad}");
        }
    }
}

#[test]
fn a_jira_token_only_goes_to_a_jira_cloud_site() {
    for typed in [
        "team",
        "Team.atlassian.net",
        "https://team.atlassian.net/jira/software",
    ] {
        assert_eq!(jira::site(typed).unwrap(), "team.atlassian.net");
    }
    for bad in [
        "",
        "evil.example",
        "team.atlassian.net.evil.example",
        "http://team.atlassian.net",
        "team.atlassian.net:8443",
        "me@evil",
    ] {
        assert!(jira::site(bad).is_err(), "{bad}");
    }
}

#[test]
fn a_credential_never_prints_its_token() {
    let shown = format!("{:?}", Credential::token("secret-token"));
    assert!(!shown.contains("secret-token"), "{shown}");
}
