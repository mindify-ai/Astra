-- Only outstanding links. Keep the signed bearer code out of the database.
CREATE TABLE workspace_invites (
    nonce TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    inviter TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    FOREIGN KEY (workspace_id, inviter) REFERENCES memberships(workspace_id, person_id) ON DELETE CASCADE
);
CREATE INDEX workspace_invites_workspace ON workspace_invites (workspace_id);
CREATE INDEX workspace_invites_expiry ON workspace_invites (expires_at);
