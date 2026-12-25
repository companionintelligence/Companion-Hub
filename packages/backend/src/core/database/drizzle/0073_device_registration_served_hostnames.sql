-- The public address Companion Portal last confirmed for each app, by URN. A person who signs in to an
-- app from outside is sent back there. It can differ from the address the app asks for: the Portal keeps
-- an app at its old one while it refuses the new one.
--
-- NULL until the Portal has answered a sync. Until then the Hub uses the address the app asks for, as
-- before this release.
ALTER TABLE "device_registration" ADD COLUMN IF NOT EXISTS "served_hostnames" jsonb;
