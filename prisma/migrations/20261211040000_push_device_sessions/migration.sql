-- A push device remembers the browser session that turned it on. Ending that
-- session (signing out, "Sign out other devices", a new access key) ends the
-- device's notifications too: a signed-out phone stops showing new mail.
ALTER TABLE "push_devices" ADD COLUMN "session_id" UUID;

ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "idx_push_devices_session" ON "push_devices"("session_id");
