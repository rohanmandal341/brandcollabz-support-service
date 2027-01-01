CREATE TABLE IF NOT EXISTS support_identity (
    email_hash text PRIMARY KEY,
    last_seen_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE support_identity ADD COLUMN IF NOT EXISTS onboarded_verified_at timestamptz;
ALTER TABLE support_identity ADD COLUMN IF NOT EXISTS notice_day date;
ALTER TABLE support_identity ADD COLUMN IF NOT EXISTS notice_count integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS support_event (
    event_id text PRIMARY KEY,
    event_type text NOT NULL,
    chat_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS support_notification (
    id text PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('telegram','email','call')),
    destination text NOT NULL,
    body text NOT NULL,
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED')),
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    lease_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_notification_due_idx
    ON support_notification(next_attempt_at) WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS support_event_time_idx ON support_event(created_at DESC);
