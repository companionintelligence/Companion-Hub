-- "Skip this version" recorded the catalog counter only, and a release that also raised the image
-- version (CI Memory's do) stayed an update after the skip. The skipped image version is kept beside
-- the counter now. Existing skips keep the counter alone, which behaves as before.
ALTER TABLE "app" ADD COLUMN "ignored_docker_version" text;
