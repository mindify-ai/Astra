//! Shared workspaces: invite links, joining with one, and switching between the workspaces a person belongs to.
//!
//! Everyone signs in to their own personal workspace (`ws-gh-<login>`, `ws-ck-<id>`). The workspace owner
//! makes an invite (`POST /v1/invites`): a signed code that names the workspace, and optionally a mission and the
//! access to give in it. Whoever signs in and accepts it (`POST /v1/invites/accept`) becomes a `member` of that
//! workspace and gets a session for it, so their client syncs with the same op log as everyone else in it, live.
//! `GET /v1/workspaces` lists the workspaces a person belongs to and `POST /v1/workspaces/switch` trades a
//! session for one in another of them.
//!
//! Invite codes are HS256 JWTs with their own audience, so they never pass for a session token or the reverse.
//! Only the nonce and scope are stored. Each link works once, until revoked or expired.

use astra_protocol::{Access, Entity, Membership, Op, OpBody, Person};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use jsonwebtoken::{Algorithm, Header, Validation};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::AppState;
use crate::auth::{Claims, Jwt, bearer_claims, initials, issue_session};

/// How long an invite link works.
pub const INVITE_DAYS: i64 = 7;
const INVITE_AUDIENCE: &str = "astra-invite";
/// The URL fragment parameter the web app reads an invite code from.
pub const INVITE_PARAM: &str = "astraInvite";

/// What an invite code carries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InviteClaims {
    pub aud: String,
    /// The workspace to join.
    pub ws: String,
    /// Who made the invite.
    pub by: String,
    /// The mission to add the new member to, if any, and with what access (`steer` or `watch`).
    pub mission: Option<String>,
    pub access: Option<String>,
    pub nonce: String,
    pub exp: i64,
}

impl Jwt {
    /// Signs an invite code.
    pub fn sign_invite(
        &self,
        claims: &InviteClaims,
    ) -> Result<String, jsonwebtoken::errors::Error> {
        jsonwebtoken::encode(&Header::new(Algorithm::HS256), claims, &self.enc)
    }

    /// Verifies an invite code: signature, expiry and audience.
    pub fn verify_invite(&self, code: &str) -> Result<InviteClaims, jsonwebtoken::errors::Error> {
        let mut v = Validation::new(Algorithm::HS256);
        v.leeway = 5;
        v.set_audience(&[INVITE_AUDIENCE]);
        v.set_required_spec_claims(&["exp", "aud"]);
        Ok(jsonwebtoken::decode::<InviteClaims>(code, &self.dec, &v)?.claims)
    }
}

fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({"error": code}))).into_response()
}

fn internal(e: impl std::fmt::Display) -> Response {
    tracing::error!(error = %e, "workspaces");
    error(StatusCode::INTERNAL_SERVER_ERROR, "internal")
}

/// The signed-in person's claims, checked against the directory: they must still own the token's workspace.
async fn owner(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Claims, (StatusCode, &'static str)> {
    let claims = bearer_claims(state, headers).ok_or((StatusCode::UNAUTHORIZED, "unauthorized"))?;
    match state.directory.role(&claims.ws, &claims.sub).await {
        Ok(Some(role)) if role == "owner" => Ok(claims),
        Ok(Some(_)) => Err((StatusCode::FORBIDDEN, "ownerRequired")),
        Ok(None) => Err((StatusCode::FORBIDDEN, "notMember")),
        Err(e) => {
            tracing::error!(error = %e, "workspaces");
            Err((StatusCode::INTERNAL_SERVER_ERROR, "internal"))
        }
    }
}

async fn person_of(state: &AppState, id: &str) -> Person {
    state.directory.get(id).await.unwrap_or_else(|| Person {
        id: id.to_string(),
        name: id.to_string(),
        initials: initials("", id),
    })
}

/// `GET /v1/workspaces` (bearer): `{workspaces: [{id, name, role}], current}`.
pub async fn list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let Some(claims) = bearer_claims(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    match state.directory.memberships(&claims.sub).await {
        Ok(list) => Json(json!({"workspaces": list, "current": claims.ws})).into_response(),
        Err(e) => internal(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchRequest {
    pub workspace_id: String,
}

/// `POST /v1/workspaces/switch` (bearer) `{workspaceId}`: `{session}` for another workspace the person belongs to.
pub async fn switch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SwitchRequest>,
) -> Response {
    let Some(claims) = bearer_claims(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    match state.directory.role(&req.workspace_id, &claims.sub).await {
        Ok(Some(_)) => {}
        Ok(None) => return error(StatusCode::FORBIDDEN, "notMember"),
        Err(e) => return internal(e),
    }
    let person = person_of(&state, &claims.sub).await;
    match issue_session(&state, &person, &req.workspace_id) {
        Ok(session) => Json(json!({"session": session})).into_response(),
        Err(e) => internal(e),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct InviteRequest {
    pub mission_id: Option<String>,
    pub access: Option<String>,
}

/// `POST /v1/invites` (bearer) `{missionId, access}`: an invite to the token's workspace,
/// `{code, url, workspaceId, expiresAt}`. `url` is the web app's join link (null when the relay doesn't know the
/// web app's address).
pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<InviteRequest>,
) -> Response {
    if state.config.disable_invites {
        return error(StatusCode::FORBIDDEN, "invitesDisabled");
    }
    let claims = match owner(&state, &headers).await {
        Ok(c) => c,
        Err((status, code)) => return error(status, code),
    };
    let mission = req.mission_id.filter(|m| !m.trim().is_empty());
    let access = match (&mission, req.access.as_deref()) {
        (None, _) => None,
        (Some(_), None | Some("steer")) => Some("steer".to_string()),
        (Some(_), Some("watch")) => Some("watch".to_string()),
        (Some(_), Some(_)) => return error(StatusCode::BAD_REQUEST, "badAccess"),
    };
    let exp = chrono::Utc::now().timestamp() + INVITE_DAYS * 24 * 3600;
    let invite = InviteClaims {
        aud: INVITE_AUDIENCE.into(),
        ws: claims.ws.clone(),
        by: claims.sub,
        mission,
        access,
        nonce: crate::auth::random_token(12),
        exp,
    };
    let code = match state.jwt.sign_invite(&invite) {
        Ok(c) => c,
        Err(e) => return internal(e),
    };
    if let Err(e) = state.directory.register_invite(&invite).await {
        return internal(e);
    }
    let url = crate::clerk::web_url(&state.config).and_then(|web| {
        let mut u = url::Url::parse(&format!("{web}/")).ok()?;
        u.set_fragment(Some(&format!("{INVITE_PARAM}={code}")));
        Some(String::from(u))
    });
    let expires_at = chrono::DateTime::from_timestamp(exp, 0)
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_default();
    Json(json!({"code": code, "url": url, "workspaceId": claims.ws, "expiresAt": expires_at}))
        .into_response()
}

#[derive(Deserialize)]
pub struct AcceptRequest {
    pub code: String,
}

/// Invalidate outstanding links without touching existing members, even while invites are disabled.
pub async fn revoke(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let claims = match owner(&state, &headers).await {
        Ok(c) => c,
        Err((status, code)) => return error(status, code),
    };
    match state.directory.revoke_invites(&claims.ws).await {
        Ok(()) => Json(json!({"revoked": true})).into_response(),
        Err(e) => internal(e),
    }
}

/// Show the signed destination before the browser asks for consent.
pub async fn preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<AcceptRequest>,
) -> Response {
    if state.config.disable_invites {
        return error(StatusCode::FORBIDDEN, "invitesDisabled");
    }
    if bearer_claims(&state, &headers).is_none() {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let Ok(invite) = state.jwt.verify_invite(req.code.trim()) else {
        return error(StatusCode::BAD_REQUEST, "invalidInvite");
    };
    match state.directory.pending_invite(&invite).await {
        Ok(true) => Json(json!({"workspaceId": invite.ws, "inviterId": invite.by})).into_response(),
        Ok(false) => error(StatusCode::BAD_REQUEST, "invalidInvite"),
        Err(e) => internal(e),
    }
}

/// `POST /v1/invites/accept` (bearer) `{code}`: joins the invite's workspace and returns `{session}` for it.
///
/// The first time, the relay puts the new member's `person` into the workspace (and their plan, if they have
/// one), plus their mission `membership` when the invite names a mission, as the server, like it does at
/// sign-in. An existing member gets a session without changing their role. Either way the link is spent.
pub async fn accept(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<AcceptRequest>,
) -> Response {
    if state.config.disable_invites {
        return error(StatusCode::FORBIDDEN, "invitesDisabled");
    }
    let Some(claims) = bearer_claims(&state, &headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let Ok(invite) = state.jwt.verify_invite(req.code.trim()) else {
        return error(StatusCode::BAD_REQUEST, "invalidInvite");
    };
    let person = person_of(&state, &claims.sub).await;
    let joined = match state.directory.redeem_invite(&invite, &person.id).await {
        Ok(Some(j)) => j,
        Ok(None) => return error(StatusCode::BAD_REQUEST, "invalidInvite"),
        Err(e) => return internal(e),
    };
    if joined {
        let mut bodies = vec![OpBody::put(Entity::Person(person.clone()))];
        if let (Some(mission), Some(access)) = (&invite.mission, &invite.access) {
            let access = if access == "watch" {
                Access::Watch
            } else {
                Access::Steer
            };
            bodies.push(OpBody::put(Entity::Membership(Membership {
                id: Membership::id_for(mission, &person.id),
                mission_id: mission.clone(),
                person_id: person.id.clone(),
                access,
            })));
        }
        let ops: Vec<Op> = {
            let Ok(mut clock) = state.clock.lock() else {
                return internal("clock poisoned");
            };
            bodies
                .into_iter()
                .map(|b| Op::new(clock.tick(), "server", b))
                .collect()
        };
        if let Err(e) = state.hub.append_server_ops(&invite.ws, &ops).await {
            return internal(e);
        }
        match state.billing.get(&person.id).await {
            Ok(Some(sub)) => {
                if let Err(e) = crate::billing::publish_plan(&state, &sub, Some(&invite.ws)).await {
                    tracing::warn!(error = %e, "could not publish the plan on joining");
                }
            }
            Ok(None) => {}
            Err(e) => tracing::warn!(error = %e, "billing lookup failed on joining"),
        }
        tracing::info!(workspace = %invite.ws, person = %person.id, "joined a workspace");
    }
    match issue_session(&state, &person, &invite.ws) {
        Ok(session) => Json(json!({"session": session, "joined": joined})).into_response(),
        Err(e) => internal(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invites_and_sessions_never_pass_for_each_other() {
        let jwt = Jwt::new(b"secret").expect("jwt");
        let invite = InviteClaims {
            aud: INVITE_AUDIENCE.into(),
            ws: "ws-a".into(),
            by: "p-a".into(),
            mission: None,
            access: None,
            nonce: "n".into(),
            exp: chrono::Utc::now().timestamp() + 60,
        };
        let code = jwt.sign_invite(&invite).expect("sign");
        assert_eq!(jwt.verify_invite(&code).expect("verify"), invite);
        assert!(jwt.verify(&code).is_err(), "an invite is not a session");
        let (session, _) = jwt.issue("p-a", "ws-a").expect("issue");
        assert!(
            jwt.verify_invite(&session).is_err(),
            "a session is not an invite"
        );
        let other = Jwt::new(b"other").expect("jwt");
        assert!(
            other.verify_invite(&code).is_err(),
            "signed by another relay"
        );
        let expired = InviteClaims {
            exp: chrono::Utc::now().timestamp() - 600,
            ..invite
        };
        let code = jwt.sign_invite(&expired).expect("sign");
        assert!(jwt.verify_invite(&code).is_err(), "expired");
    }
}
