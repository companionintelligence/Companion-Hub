-- Free-text per-client attribution for UNMANAGED API keys: which LLM client a credential was
-- issued for ("opencode@liambook", "hermes:container", "cursor-desktop"). Orthogonal to
-- owner_app_urn (a managed app binding that deletes with the app) and created_by_user_id (the
-- person whose grants an unmanaged key acts with): a label identifies a client, not an authority,
-- so it never cascades and never grants. Minted via `cihub api-key create --owner <label>`;
-- existing keys stay NULL — attribution is opt-in, and an older Hub without the column simply
-- stores nothing (the CLI warns rather than refusing to mint a valid key).
ALTER TABLE "api_key" ADD COLUMN IF NOT EXISTS "owner_label" varchar;