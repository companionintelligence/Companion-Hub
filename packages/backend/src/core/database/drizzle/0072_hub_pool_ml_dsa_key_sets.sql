-- Hub Pool identities become key sets: one Ed25519 key and one ML-DSA-65 key, and every peer
-- request carries both signatures (docs/adr/005-post-quantum-identity-keys.md).
--
-- This node's ML-DSA-65 key is added on the first load after this release, not here: its seed is
-- stored through EncryptionService, which SQL cannot reach. Until then the columns are NULL.
ALTER TABLE "hub_pool_identity" ADD COLUMN IF NOT EXISTS "ml_dsa_public_key" text;--> statement-breakpoint
ALTER TABLE "hub_pool_identity" ADD COLUMN IF NOT EXISTS "ml_dsa_seed_encrypted" text;--> statement-breakpoint
ALTER TABLE "hub_pool_identity" ALTER COLUMN "algorithm" SET DEFAULT 'ed25519+ml-dsa-65';--> statement-breakpoint
-- A peer's key set. A row whose peer_public_key is set and peer_ml_dsa_public_key is NULL pins an
-- Ed25519 key alone. Nothing it signs is accepted any more, and the pool settings show it as needing
-- to be paired again. It is kept rather than deleted so the operator can see which Hubs those were.
ALTER TABLE "hub_pool_peer" ADD COLUMN IF NOT EXISTS "peer_ml_dsa_public_key" text;--> statement-breakpoint
ALTER TABLE "hub_pool_peer" ADD COLUMN IF NOT EXISTS "peer_key_algorithm" varchar;
