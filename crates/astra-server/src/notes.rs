//! Shared notes: one note of a workspace, opened by people who are not members of it.
//!
//! A member shares a note by putting a `noteShare` entity (an op like any other, so it also works offline). A
//! `public` or `invite` share is a link whose secret is the share's id; the link's code is
//! `<shareId>~<noteId>~<workspaceId>`. Someone who opens the link is a *guest*: they never join the workspace
//! or its sync socket. The relay shows them that one note (`GET /v1/shared/note`) and takes their edits and
//! comments (`POST /v1/shared/note/ops`) after checking each against their role:
//!
//! - `view`: read the note.
//! - `comment`: also read and write comments.
//! - `edit`: also change the note's title and blocks.
//!
//! A `public` link is read without signing in; commenting and editing always need an account, so every op has
//! an author. An `invite` link needs an account to open at all, and whoever opens it is recorded as a `person`
//! share, which members can re-role or remove.
//!
//! What a workspace's notes hold is reduced from its op log on demand and kept in process ([`SharedNotes`]),
//! like the hub's fan-out.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use astra_protocol::{
    Entity, EntityKind, NoteRole, NoteShare, NoteShareScope, Op, OpBody, Person, Reducer, State,
};
use axum::Json;
use axum::extract::{Query, State as AxumState};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;

use crate::AppState;
use crate::auth::{Claims, bearer_claims, initials};

/// The query parameter the web app reads a shared note's code from.
pub const NOTE_PARAM: &str = "astraNote";
/// The most ops one guest request may carry.
pub const MAX_OPS: usize = 200;
/// The longest block body a guest may write (the clients' own limit).
pub const MAX_BLOCK_CHARS: usize = 3_000_000;
/// The longest comment.
pub const MAX_COMMENT_CHARS: usize = 10_000;
/// The longest title.
pub const MAX_TITLE_CHARS: usize = 500;
/// The largest body of `POST /v1/shared/note/ops`.
pub const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
/// Workspaces whose notes are kept reduced at once; past it the cache starts over.
const MAX_WORKSPACES: usize = 64;
const PAGE: usize = 500;

/// The notes of one workspace, reduced from its op log up to `cursor`.
#[derive(Default)]
struct WorkspaceNotes {
    cursor: u64,
    reducer: Reducer,
    /// The log position of the last op that touched each note, its blocks, shares or comments.
    changed: HashMap<String, u64>,
}

/// The note an op is about, if it is about one.
fn note_of(state: &State, body: &OpBody) -> Option<String> {
    match body {
        OpBody::Put { entity } => match entity {
            Entity::Note(n) => Some(n.id.clone()),
            Entity::NoteBlock(b) => Some(b.note_id.clone()),
            Entity::NoteShare(s) => Some(s.note_id.clone()),
            Entity::NoteComment(c) => Some(c.note_id.clone()),
            _ => None,
        },
        OpBody::Patch {
            entity_kind, id, ..
        }
        | OpBody::Delete { entity_kind, id } => match entity_kind {
            EntityKind::Note => Some(id.clone()),
            EntityKind::NoteBlock => state.note_blocks.get(id).map(|b| b.note_id.clone()),
            EntityKind::NoteShare => state.note_shares.get(id).map(|s| s.note_id.clone()),
            EntityKind::NoteComment => state.note_comments.get(id).map(|c| c.note_id.clone()),
            _ => None,
        },
        _ => None,
    }
}

fn about_notes(body: &OpBody) -> bool {
    let kind = match body {
        OpBody::Put { entity } => entity.kind(),
        OpBody::Patch { entity_kind, .. } | OpBody::Delete { entity_kind, .. } => *entity_kind,
        _ => return false,
    };
    matches!(
        kind,
        EntityKind::Note | EntityKind::NoteBlock | EntityKind::NoteShare | EntityKind::NoteComment
    )
}

/// Every workspace's notes that a guest has asked for, kept up to date from the op log.
#[derive(Default)]
pub struct SharedNotes {
    workspaces: Mutex<HashMap<String, Arc<tokio::sync::Mutex<WorkspaceNotes>>>>,
}

impl SharedNotes {
    fn slot(&self, ws: &str) -> Arc<tokio::sync::Mutex<WorkspaceNotes>> {
        let mut all = self
            .workspaces
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if all.len() >= MAX_WORKSPACES && !all.contains_key(ws) {
            all.clear();
        }
        all.entry(ws.to_string()).or_default().clone()
    }
}

/// Reads what the log gained since the last look.
async fn catch_up(state: &AppState, ws: &str, notes: &mut WorkspaceNotes) -> anyhow::Result<()> {
    loop {
        let page = state.hub.log().since(ws, notes.cursor, PAGE).await?;
        let n = page.len();
        for (seq, op) in page {
            notes.cursor = seq;
            if !about_notes(&op.body) {
                continue;
            }
            let before = note_of(&notes.reducer.state, &op.body);
            notes.reducer.apply(&op);
            if let Some(note) = before.or_else(|| note_of(&notes.reducer.state, &op.body)) {
                notes.changed.insert(note, seq);
            }
        }
        if n < PAGE {
            return Ok(());
        }
    }
}

fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({"error": code}))).into_response()
}

fn internal(e: impl std::fmt::Display) -> Response {
    tracing::error!(error = %e, "shared notes");
    error(StatusCode::INTERNAL_SERVER_ERROR, "internal")
}

fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "notFound")
}

fn rank(role: NoteRole) -> u8 {
    match role {
        NoteRole::View => 0,
        NoteRole::Comment => 1,
        NoteRole::Edit => 2,
    }
}

fn stronger(a: NoteRole, b: NoteRole) -> NoteRole {
    if rank(b) > rank(a) { b } else { a }
}

/// A link's code, taken apart: `<shareId>~<noteId>~<workspaceId>`.
struct Code<'a> {
    share: &'a str,
    note: &'a str,
    ws: &'a str,
}

fn parse_code(code: &str) -> Option<Code<'_>> {
    let mut parts = code.trim().splitn(3, '~');
    let (share, note, ws) = (parts.next()?, parts.next()?, parts.next()?);
    let plain = |s: &str| !s.is_empty() && s.len() <= 200;
    (plain(share) && plain(note) && plain(ws)).then_some(Code { share, note, ws })
}

/// The id of the share that records one person's access to a note.
pub fn person_share_id(note: &str, person: &str) -> String {
    format!("ns-{note}-{person}")
}

/// What a request may do with a note.
struct Access {
    role: NoteRole,
    /// Signed in: who.
    person: Option<Person>,
    /// Not signed in, and signing in would give more than `role`: the role it would give.
    sign_in_for: Option<NoteRole>,
}

async fn person_of(state: &AppState, id: &str) -> Person {
    state.directory.get(id).await.unwrap_or_else(|| Person {
        id: id.to_string(),
        name: id.to_string(),
        initials: initials("", id),
    })
}

/// Why a request is refused: the status and the `error` code.
type Refusal = (StatusCode, &'static str);
const NOT_FOUND: Refusal = (StatusCode::NOT_FOUND, "notFound");
const SIGN_IN: Refusal = (StatusCode::UNAUTHORIZED, "signInRequired");

fn failed(e: impl std::fmt::Display) -> Refusal {
    tracing::error!(error = %e, "shared notes");
    (StatusCode::INTERNAL_SERVER_ERROR, "internal")
}

/// Works out what the caller may do. Opening an `invite` link signed in records the person, once.
async fn resolve(
    state: &AppState,
    code: &Code<'_>,
    claims: Option<&Claims>,
    notes: &mut WorkspaceNotes,
) -> Result<Access, Refusal> {
    catch_up(state, code.ws, notes).await.map_err(failed)?;
    let st = &notes.reducer.state;
    if !st.notes.contains_key(code.note) {
        return Err(NOT_FOUND);
    }
    let link = st
        .note_shares
        .get(code.share)
        .filter(|s| s.note_id == code.note && s.scope != NoteShareScope::Person)
        .cloned();
    let Some(claims) = claims else {
        return match link {
            Some(l) if l.scope == NoteShareScope::Public => Ok(Access {
                role: NoteRole::View,
                person: None,
                sign_in_for: (l.role != NoteRole::View).then_some(l.role),
            }),
            Some(_) => Err(SIGN_IN),
            // Someone a link once let in may still have their own share: they have to say who they are.
            None if st
                .note_shares
                .values()
                .any(|s| s.note_id == code.note && s.scope == NoteShareScope::Person) =>
            {
                Err(SIGN_IN)
            }
            None => Err(NOT_FOUND),
        };
    };
    let person = person_of(state, &claims.sub).await;
    let member = state
        .directory
        .role(code.ws, &person.id)
        .await
        .map_err(failed)?
        .is_some();
    if member {
        return Ok(Access {
            role: NoteRole::Edit,
            person: Some(person),
            sign_in_for: None,
        });
    }
    let own = st
        .note_shares
        .get(&person_share_id(code.note, &person.id))
        .filter(|s| {
            s.note_id == code.note
                && s.scope == NoteShareScope::Person
                && s.person_id.as_deref() == Some(person.id.as_str())
        })
        .map(|s| s.role);
    let role = match (own, &link) {
        (Some(own), Some(l)) if l.scope == NoteShareScope::Public => stronger(own, l.role),
        (Some(own), _) => own,
        (None, Some(l)) if l.scope == NoteShareScope::Public => l.role,
        (None, Some(l)) => {
            if state.config.disable_invites {
                return Err((StatusCode::FORBIDDEN, "invitesDisabled"));
            }
            let share = NoteShare {
                id: person_share_id(code.note, &person.id),
                note_id: code.note.to_string(),
                role: l.role,
                scope: NoteShareScope::Person,
                person_id: Some(person.id.clone()),
                person_name: Some(person.name.clone()),
                created_by: l.created_by.clone(),
                created_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            };
            let op = {
                let mut clock = state.clock.lock().map_err(failed)?;
                Op::new(
                    clock.tick(),
                    "server",
                    OpBody::put(Entity::NoteShare(share)),
                )
            };
            state
                .hub
                .append_server_ops(code.ws, &[op])
                .await
                .map_err(failed)?;
            catch_up(state, code.ws, notes).await.map_err(failed)?;
            tracing::info!(workspace = %code.ws, note = %code.note, person = %person.id, "opened a shared note");
            l.role
        }
        (None, None) => return Err(NOT_FOUND),
    };
    Ok(Access {
        role,
        person: Some(person),
        sign_in_for: None,
    })
}

#[derive(Deserialize)]
pub struct ReadQuery {
    pub code: String,
    /// The `cursor` of the answer the caller already has: when nothing changed since, the note is left out.
    pub after: Option<u64>,
}

/// `GET /v1/shared/note?code=&after=` (bearer optional): the note a link shares, as the caller may see it.
///
/// `{role, signInFor, me, cursor, unchanged, note, blocks, comments}`. `comments` is empty for a viewer.
/// `401 signInRequired` when the link needs an account; `404 notFound` for a link that is wrong or turned off.
pub async fn read(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Query(q): Query<ReadQuery>,
) -> Response {
    let Some(code) = parse_code(&q.code) else {
        return not_found();
    };
    let claims = bearer_claims(&state, &headers);
    let slot = state.shared_notes.slot(code.ws);
    let mut notes = slot.lock().await;
    let access = match resolve(&state, &code, claims.as_ref(), &mut notes).await {
        Ok(a) => a,
        Err((status, code)) => return error(status, code),
    };
    let cursor = notes.changed.get(code.note).copied().unwrap_or(0);
    let me = access
        .person
        .as_ref()
        .map(|p| json!({"id": p.id, "name": p.name, "initials": p.initials}));
    let head = json!({
        "role": access.role,
        "signInFor": access.sign_in_for,
        "me": me,
        "cursor": cursor,
    });
    let mut out = head.as_object().cloned().unwrap_or_default();
    if q.after == Some(cursor) {
        out.insert("unchanged".into(), json!(true));
        return Json(out).into_response();
    }
    let st = &notes.reducer.state;
    let mut blocks: Vec<_> = st
        .note_blocks
        .values()
        .filter(|b| b.note_id == code.note)
        .collect();
    blocks.sort_by(|a, b| a.pos.cmp(&b.pos).then_with(|| a.id.cmp(&b.id)));
    let comments: Vec<_> = if rank(access.role) >= rank(NoteRole::Comment) {
        st.note_comments
            .values()
            .filter(|c| c.note_id == code.note)
            .collect()
    } else {
        Vec::new()
    };
    out.insert("unchanged".into(), json!(false));
    out.insert("note".into(), json!(st.notes.get(code.note)));
    out.insert("blocks".into(), json!(blocks));
    out.insert("comments".into(), json!(comments));
    Json(out).into_response()
}

/// Why a guest's op is refused, or nothing when their role allows it.
fn refuse(
    state: &State,
    note: &str,
    role: NoteRole,
    person: &str,
    body: &OpBody,
) -> Option<&'static str> {
    let edit = role == NoteRole::Edit;
    let only = |fields: &std::collections::BTreeMap<String, serde_json::Value>,
                allowed: &[&str]| {
        fields.keys().all(|k| allowed.contains(&k.as_str()))
    };
    let text_fits = |v: Option<&serde_json::Value>, max: usize| match v {
        None => true,
        Some(serde_json::Value::String(s)) => s.len() <= max,
        Some(_) => false,
    };
    let block_here = |id: &str| state.note_blocks.get(id).is_some_and(|b| b.note_id == note);
    let ok = match body {
        OpBody::Put {
            entity: Entity::NoteBlock(b),
        } => {
            edit && b.note_id == note
                && b.body.len() <= MAX_BLOCK_CHARS
                && b.pos.len() <= 200
                && state.note_blocks.get(&b.id).is_none_or(|old| old.note_id == note)
        }
        OpBody::Patch {
            entity_kind: EntityKind::NoteBlock,
            id,
            fields,
        } => {
            edit && block_here(id)
                && only(fields, &["pos", "body"])
                && text_fits(fields.get("body"), MAX_BLOCK_CHARS)
                && text_fits(fields.get("pos"), 200)
        }
        OpBody::Delete {
            entity_kind: EntityKind::NoteBlock,
            id,
        } => edit && block_here(id),
        OpBody::Patch {
            entity_kind: EntityKind::Note,
            id,
            fields,
        } => {
            edit && id == note
                && only(fields, &["title", "updatedAt"])
                && text_fits(fields.get("title"), MAX_TITLE_CHARS)
                && text_fits(fields.get("updatedAt"), 40)
        }
        OpBody::Put {
            entity: Entity::NoteComment(c),
        } => {
            rank(role) >= rank(NoteRole::Comment)
                && c.note_id == note
                && c.author_id == person
                && !c.body.trim().is_empty()
                && c.body.len() <= MAX_COMMENT_CHARS
                && c.author_name.len() <= 200
                && !state.note_comments.contains_key(&c.id)
        }
        OpBody::Patch {
            entity_kind: EntityKind::NoteComment,
            id,
            fields,
        } => state.note_comments.get(id).is_some_and(|c| {
            let mine = c.author_id == person;
            c.note_id == note
                && rank(role) >= rank(NoteRole::Comment)
                && text_fits(fields.get("body"), MAX_COMMENT_CHARS)
                && fields.get("resolved").is_none_or(serde_json::Value::is_boolean)
                // Anyone who edits the note may settle a comment; only its author rewrites it.
                && if mine { only(fields, &["body", "resolved"]) } else { edit && only(fields, &["resolved"]) }
        }),
        OpBody::Delete {
            entity_kind: EntityKind::NoteComment,
            id,
        } => state.note_comments.get(id).is_some_and(|c| {
            c.note_id == note && rank(role) >= rank(NoteRole::Comment) && (c.author_id == person || edit)
        }),
        _ => false,
    };
    (!ok).then_some("forbidden")
}

#[derive(Deserialize)]
pub struct WriteRequest {
    pub code: String,
    pub ops: Vec<Op>,
}

/// `POST /v1/shared/note/ops` (bearer) `{code, ops}`: a guest's edits and comments.
///
/// Every op is checked against the caller's role and the note the link is for; one that isn't allowed refuses
/// the whole request (`403 forbidden`) and nothing is written. Accepted ops are stamped by the relay (its
/// clock, the caller as `actor`) and join the workspace's log, so members see them live. `{cursor}`.
pub async fn write(
    AxumState(state): AxumState<AppState>,
    headers: HeaderMap,
    Json(req): Json<WriteRequest>,
) -> Response {
    let Some(code) = parse_code(&req.code) else {
        return not_found();
    };
    let Some(claims) = bearer_claims(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "signInRequired");
    };
    if req.ops.len() > MAX_OPS {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "tooManyOps");
    }
    let slot = state.shared_notes.slot(code.ws);
    let mut notes = slot.lock().await;
    let access = match resolve(&state, &code, Some(&claims), &mut notes).await {
        Ok(a) => a,
        Err((status, code)) => return error(status, code),
    };
    let Some(person) = access.person else {
        return error(StatusCode::UNAUTHORIZED, "signInRequired");
    };
    // Checked in order against the note as each earlier op leaves it, so a new block can be patched at once.
    let mut preview = notes.reducer.clone();
    let mut stamped = Vec::with_capacity(req.ops.len());
    {
        let Ok(mut clock) = state.clock.lock() else {
            return internal("clock poisoned");
        };
        for op in req.ops {
            let plain_id = op.id.len() <= 64 && op.id.chars().all(|c| c.is_ascii_alphanumeric());
            if !plain_id
                || refuse(&preview.state, code.note, access.role, &person.id, &op.body).is_some()
            {
                return error(StatusCode::FORBIDDEN, "forbidden");
            }
            let op = Op {
                id: op.id,
                hlc: clock.tick(),
                actor: person.id.clone(),
                body: op.body,
            };
            preview.apply(&op);
            stamped.push(op);
        }
    }
    if let Err(e) = state.hub.append_server_ops(code.ws, &stamped).await {
        return internal(e);
    }
    if let Err(e) = catch_up(&state, code.ws, &mut notes).await {
        return internal(e);
    }
    let cursor = notes.changed.get(code.note).copied().unwrap_or(0);
    Json(json!({"cursor": cursor})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_split_into_share_note_and_workspace() {
        let c = parse_code("ns-abc~nt-1~ws-gh-ana").expect("code");
        assert_eq!((c.share, c.note, c.ws), ("ns-abc", "nt-1", "ws-gh-ana"));
        assert!(parse_code("ns-abc~nt-1").is_none());
        assert!(parse_code("~nt-1~ws").is_none());
        assert!(parse_code("").is_none());
    }
}
