CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  username VARCHAR(30) NOT NULL UNIQUE,
  email VARCHAR(320) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name VARCHAR(120) NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  profile_photo_url TEXT,
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS connection_requests (
  id BIGSERIAL PRIMARY KEY,
  sender_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receiver_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (sender_id <> receiver_id)
);

CREATE TABLE IF NOT EXISTS connections (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, friend_id),
  CHECK (user_id <> friend_id)
);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  dark_mode BOOLEAN NOT NULL DEFAULT FALSE,
  live_location BOOLEAN NOT NULL DEFAULT FALSE,
  friend_activity BOOLEAN NOT NULL DEFAULT TRUE,
  digest BOOLEAN NOT NULL DEFAULT FALSE,
  discoverable BOOLEAN NOT NULL DEFAULT TRUE,
  saved_places JSONB NOT NULL DEFAULT '[]'::jsonb,
  saved_events JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS users_username_search ON users (LOWER(username));
CREATE INDEX IF NOT EXISTS users_email_search ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS requests_receiver_status ON connection_requests (receiver_id, status);
ALTER TABLE connection_requests DROP CONSTRAINT IF EXISTS connection_requests_sender_id_receiver_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_request_per_pair ON connection_requests(sender_id, receiver_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  request_id BIGINT REFERENCES connection_requests(id) ON DELETE CASCADE,
  type VARCHAR(40) NOT NULL,
  title VARCHAR(160) NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS places (
  id VARCHAR(180) PRIMARY KEY,
  name VARCHAR(180) NOT NULL,
  address TEXT,
  latitude NUMERIC(10,7),
  longitude NUMERIC(10,7),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS place_ratings (
  id BIGSERIAL PRIMARY KEY,
  place_id VARCHAR(180) NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  review TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(place_id, user_id)
);

CREATE TABLE IF NOT EXISTS posts (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  place_id VARCHAR(180) REFERENCES places(id) ON DELETE SET NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS circles (
  id BIGSERIAL PRIMARY KEY,
  owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name VARCHAR(120) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS circle_members (
  circle_id BIGINT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role VARCHAR(20) NOT NULL DEFAULT 'member',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(circle_id, user_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id BIGSERIAL PRIMARY KEY,
  circle_id BIGINT REFERENCES circles(id) ON DELETE CASCADE,
  sender_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS direct_messages (
  id BIGSERIAL PRIMARY KEY,
  sender_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receiver_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (sender_id <> receiver_id)
);

CREATE INDEX IF NOT EXISTS direct_messages_pair_created ON direct_messages(sender_id, receiver_id, created_at);

-- Per-conversation read markers, so an unread badge survives a reload instead of
-- living only in browser memory. kind='dm' => peer_id is the friend's user id;
-- kind='circle' => peer_id is the circle id.
CREATE TABLE IF NOT EXISTS conversation_reads (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind VARCHAR(10) NOT NULL CHECK (kind IN ('dm','circle')),
  peer_id BIGINT NOT NULL,
  last_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, kind, peer_id)
);

CREATE TABLE IF NOT EXISTS group_calls (
  id BIGSERIAL PRIMARY KEY,
  circle_id BIGINT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  started_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider VARCHAR(40) NOT NULL DEFAULT 'webrtc',
  room_code VARCHAR(100) NOT NULL UNIQUE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS call_sessions (
  id BIGSERIAL PRIMARY KEY,
  caller_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  callee_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  call_type VARCHAR(10) NOT NULL CHECK (call_type IN ('audio','video')),
  status VARCHAR(12) NOT NULL DEFAULT 'ringing' CHECK (status IN ('ringing','active','declined','ended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  CHECK (caller_id <> callee_id)
);

CREATE INDEX IF NOT EXISTS call_sessions_callee_status ON call_sessions(callee_id, status);

CREATE TABLE IF NOT EXISTS invites (
  code VARCHAR(40) PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days')
);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS content_reactions (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type VARCHAR(20) NOT NULL CHECK (item_type IN ('place', 'news')),
  item_id VARCHAR(180) NOT NULL,
  reaction VARCHAR(10) NOT NULL CHECK (reaction IN ('like', 'dislike')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(user_id, item_type, item_id)
);

-- Live location sharing. One row per user; presence of a row means the user
-- has published coordinates at least once. Whether a friend may READ them is
-- gated by user_settings.live_location at query time, not by this table.
CREATE TABLE IF NOT EXISTS user_locations (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  latitude NUMERIC(10,7) NOT NULL,
  longitude NUMERIC(10,7) NOT NULL,
  accuracy NUMERIC(10,2),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_photo_url TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS request_id BIGINT REFERENCES connection_requests(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS notifications_user_created ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS posts_created ON posts(created_at DESC);

-- Call history as a persistent conversation entry. kind distinguishes a normal
-- text message from a system row; call_id ties a row to its call_sessions row and
-- the unique index below makes a retried event a no-op instead of a duplicate.
ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS kind VARCHAR(20) NOT NULL DEFAULT 'text';
ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS meta JSONB;
ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS call_id BIGINT REFERENCES call_sessions(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS direct_messages_one_row_per_call ON direct_messages(call_id) WHERE call_id IS NOT NULL;
-- When the callee answered, so a real connected duration can be computed.
ALTER TABLE call_sessions ADD COLUMN IF NOT EXISTS answered_at TIMESTAMPTZ;
-- ============================================================
-- DISTRICT-AWARE DISCOVERY, GENUINE CIRCLE REVIEWS, REAL EVENTS
-- Additive and idempotent. No table is dropped, no row is deleted,
-- no existing column changes type. Safe to re-apply on every boot.
-- ============================================================

-- A user's chosen district. Nullable: a user who has not chosen one simply
-- sees an "all districts" view rather than being forced into Delhi.
ALTER TABLE users ADD COLUMN IF NOT EXISTS district VARCHAR(80);

-- Places gain a district and a category so discovery can filter on real
-- attributes instead of a hardcoded frontend slug.
ALTER TABLE places ADD COLUMN IF NOT EXISTS district VARCHAR(80);
ALTER TABLE places ADD COLUMN IF NOT EXISTS category VARCHAR(60);

-- Genuine reviews already live in place_ratings(rating, review, user_id).
-- These indexes make the circle and per-place review queries cheap.
CREATE INDEX IF NOT EXISTS place_ratings_user_created ON place_ratings(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS place_ratings_place_created ON place_ratings(place_id, created_at DESC);
CREATE INDEX IF NOT EXISTS places_district ON places(district);

-- Real events, owned by the member who posted them. There is no verified
-- public per-district events API, so every row here has a genuine author and
-- a real date; nothing is synthesised and no date is ever shifted forward.
CREATE TABLE IF NOT EXISTS events (
  id BIGSERIAL PRIMARY KEY,
  created_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title VARCHAR(200) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category VARCHAR(60) NOT NULL DEFAULT 'Community',
  district VARCHAR(80),
  venue VARCHAR(200),
  latitude NUMERIC(10,7),
  longitude NUMERIC(10,7),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ,
  source VARCHAR(40) NOT NULL DEFAULT 'member',
  source_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Prevents the same event being posted twice for the same district and time.
CREATE UNIQUE INDEX IF NOT EXISTS events_no_duplicates
  ON events (lower(title), COALESCE(district,''), starts_at);
CREATE INDEX IF NOT EXISTS events_district_start ON events(district, starts_at);
CREATE INDEX IF NOT EXISTS events_start ON events(starts_at);

-- Who is actually interested. This is what makes "2 people in your circle are
-- going" a real count instead of a hardcoded sentence.
CREATE TABLE IF NOT EXISTS event_interest (
  event_id BIGINT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(12) NOT NULL DEFAULT 'interested' CHECK (status IN ('interested','going')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS event_interest_user ON event_interest(user_id);

-- Swipe dismissals persist in content_reactions, which previously allowed only
-- 'place' and 'news'. Widen it to cover events so a dismissed event card does
-- not come back on the next page load.
DO $$
BEGIN
  ALTER TABLE content_reactions DROP CONSTRAINT IF EXISTS content_reactions_item_type_check;
  ALTER TABLE content_reactions
    ADD CONSTRAINT content_reactions_item_type_check
    CHECK (item_type IN ('place', 'news', 'event'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE INDEX IF NOT EXISTS content_reactions_user_type ON content_reactions(user_id, item_type);

-- ============================================================
-- STAGE 3 — GROUP PLANNING
-- Outings, group polls, event attendance and shortlists.
-- Additive and idempotent: no table is dropped, no column changes
-- type, no row is deleted. Every visibility rule below is enforced
-- in SQL by the routes, not in the client.
-- ============================================================

-- A planned outing. Either attached to a circle (every member is invited) or
-- to an ad-hoc set of invited friends held in outing_participants.
CREATE TABLE IF NOT EXISTS outings (
  id BIGSERIAL PRIMARY KEY,
  created_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  circle_id BIGINT REFERENCES circles(id) ON DELETE SET NULL,
  title VARCHAR(200) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  proposed_date TIMESTAMPTZ,
  district VARCHAR(80),
  status VARCHAR(12) NOT NULL DEFAULT 'planning'
    CHECK (status IN ('planning','voting','confirmed','completed','cancelled')),
  decided_option_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS outings_creator ON outings(created_by, created_at DESC);
CREATE INDEX IF NOT EXISTS outings_circle ON outings(circle_id);

-- Who can see and act on an outing. A row here (or circle membership) is the
-- ONLY thing that grants access; there is no public outing.
CREATE TABLE IF NOT EXISTS outing_participants (
  outing_id BIGINT NOT NULL REFERENCES outings(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role VARCHAR(10) NOT NULL DEFAULT 'invitee' CHECK (role IN ('owner','invitee')),
  rsvp VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (rsvp IN ('pending','yes','no','maybe')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (outing_id, user_id)
);
CREATE INDEX IF NOT EXISTS outing_participants_user ON outing_participants(user_id);

-- Candidate places/events for an outing. References the real rows rather than
-- copying a listing, so an option can never drift from the place it names.
CREATE TABLE IF NOT EXISTS outing_options (
  id BIGSERIAL PRIMARY KEY,
  outing_id BIGINT NOT NULL REFERENCES outings(id) ON DELETE CASCADE,
  kind VARCHAR(8) NOT NULL CHECK (kind IN ('place','event')),
  place_id VARCHAR(180) REFERENCES places(id) ON DELETE CASCADE,
  event_id BIGINT REFERENCES events(id) ON DELETE CASCADE,
  note TEXT NOT NULL DEFAULT '',
  added_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((kind = 'place' AND place_id IS NOT NULL AND event_id IS NULL)
      OR (kind = 'event' AND event_id IS NOT NULL AND place_id IS NULL))
);
CREATE INDEX IF NOT EXISTS outing_options_outing ON outing_options(outing_id);
-- The same place or event cannot be added to one outing twice.
CREATE UNIQUE INDEX IF NOT EXISTS outing_options_no_dup_place
  ON outing_options(outing_id, place_id) WHERE place_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS outing_options_no_dup_event
  ON outing_options(outing_id, event_id) WHERE event_id IS NOT NULL;

-- "Where should we go?" polls. Scoped to a circle or to an outing; access is
-- derived from that parent, so a poll is never visible to an unrelated user.
CREATE TABLE IF NOT EXISTS polls (
  id BIGSERIAL PRIMARY KEY,
  created_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  circle_id BIGINT REFERENCES circles(id) ON DELETE CASCADE,
  outing_id BIGINT REFERENCES outings(id) ON DELETE CASCADE,
  question VARCHAR(300) NOT NULL,
  allow_multiple BOOLEAN NOT NULL DEFAULT FALSE,
  closes_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (circle_id IS NOT NULL OR outing_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS polls_circle ON polls(circle_id, created_at DESC);
CREATE INDEX IF NOT EXISTS polls_outing ON polls(outing_id, created_at DESC);

CREATE TABLE IF NOT EXISTS poll_options (
  id BIGSERIAL PRIMARY KEY,
  poll_id BIGINT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  label VARCHAR(200) NOT NULL,
  place_id VARCHAR(180) REFERENCES places(id) ON DELETE SET NULL,
  event_id BIGINT REFERENCES events(id) ON DELETE SET NULL,
  position SMALLINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS poll_options_poll ON poll_options(poll_id, position);

-- One row per (poll, user, option). For a single-choice poll the route replaces
-- any previous vote inside a transaction, so a member can never hold two votes;
-- for a multi-choice poll the primary key still prevents voting twice for the
-- same option.
CREATE TABLE IF NOT EXISTS poll_votes (
  poll_id BIGINT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  option_id BIGINT NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (poll_id, user_id, option_id)
);
CREATE INDEX IF NOT EXISTS poll_votes_option ON poll_votes(option_id);

-- Attendance: "Who's going?" needs a third state and a visibility switch.
-- Widening the CHECK only ever allows more, so no existing row can break.
DO $$
BEGIN
  ALTER TABLE event_interest DROP CONSTRAINT IF EXISTS event_interest_status_check;
  ALTER TABLE event_interest
    ADD CONSTRAINT event_interest_status_check
    CHECK (status IN ('interested','going','not_going'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
-- Attendance is NOT public by default: a user's status is shown to their circle
-- only while this is true, and counts shown to others respect it.
ALTER TABLE event_interest ADD COLUMN IF NOT EXISTS visible BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE event_interest ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- ============================================================
-- GROUP EXPENSE TRACKER
-- Additive and idempotent. Nothing is dropped, no column retyped.
--
-- MONEY IS STORED AS INTEGER MINOR UNITS (paise/cents) in BIGINT.
-- There is no floating-point money anywhere in this feature: a split
-- of 100 paise three ways is 34+33+33, computed and stored exactly,
-- so balances can never drift or disagree.
-- ============================================================

CREATE TABLE IF NOT EXISTS expenses (
  id BIGSERIAL PRIMARY KEY,
  circle_id BIGINT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  outing_id BIGINT REFERENCES outings(id) ON DELETE SET NULL,
  created_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Who actually put the money down. May differ from who recorded it.
  paid_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title VARCHAR(200) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category VARCHAR(20) NOT NULL DEFAULT 'Other'
    CHECK (category IN ('Food','Travel','Tickets','Accommodation','Shopping','Activities','Other')),
  -- Per-expense currency. The app has no single-currency assumption, so
  -- balances are computed per currency and never summed across them.
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  split_method VARCHAR(8) NOT NULL DEFAULT 'equal' CHECK (split_method IN ('equal','custom')),
  spent_on DATE NOT NULL DEFAULT CURRENT_DATE,
  receipt_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS expenses_circle_date ON expenses(circle_id, spent_on DESC, id DESC);
CREATE INDEX IF NOT EXISTS expenses_outing ON expenses(outing_id);
CREATE INDEX IF NOT EXISTS expenses_payer ON expenses(paid_by);

-- One row per participant. The sum of share_minor for an expense always
-- equals its amount_minor exactly; the routes enforce that in a transaction.
CREATE TABLE IF NOT EXISTS expense_shares (
  expense_id BIGINT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  share_minor BIGINT NOT NULL CHECK (share_minor >= 0),
  PRIMARY KEY (expense_id, user_id)
);
CREATE INDEX IF NOT EXISTS expense_shares_user ON expense_shares(user_id);

-- A recorded settlement. This is bookkeeping only: no money moves through
-- Social Circle, and nothing here claims a transfer took place.
CREATE TABLE IF NOT EXISTS settlements (
  id BIGSERIAL PRIMARY KEY,
  circle_id BIGINT NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  from_user BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  note TEXT NOT NULL DEFAULT '',
  recorded_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  settled_on DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (from_user <> to_user)
);
CREATE INDEX IF NOT EXISTS settlements_circle ON settlements(circle_id, settled_on DESC);

-- Audit trail. Deliberately has no FK to expenses, so the record of a
-- deletion survives the row it describes.
CREATE TABLE IF NOT EXISTS expense_audit (
  id BIGSERIAL PRIMARY KEY,
  expense_id BIGINT,
  circle_id BIGINT NOT NULL,
  actor_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action VARCHAR(8) NOT NULL CHECK (action IN ('created','updated','deleted')),
  snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS expense_audit_circle ON expense_audit(circle_id, created_at DESC);
CREATE INDEX IF NOT EXISTS expense_audit_expense ON expense_audit(expense_id);

/* ============================================================
   PARTNER VENUES  (admin-managed restaurant onboarding)

   Restaurants the operator has onboarded. Only an admin writes
   here - there is no self-service signup and no approval queue,
   so a row existing IS the approval.

   These are the only thing "Surprise me" suggests, which is why
   is_active matters: deactivating a partner removes it from
   suggestions immediately without deleting the record or its
   history.

   Kept separate from `places` on purpose. `places` is a factual
   catalogue with no commercial relationship attached; a partner
   is a business arrangement, and mixing the two would make it
   impossible to tell a neutral listing from a paid one.
   ============================================================ */
CREATE TABLE IF NOT EXISTS partner_venues (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(180) NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  district VARCHAR(80) NOT NULL DEFAULT '',
  cuisine VARCHAR(80) NOT NULL DEFAULT '',
  latitude NUMERIC(10,7),
  longitude NUMERIC(10,7),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS partner_venues_district_idx ON partner_venues(district) WHERE is_active;
CREATE INDEX IF NOT EXISTS partner_venues_active_idx ON partner_venues(is_active);

/* A partner is suggested once per member until they have seen the
   whole list, so "surprise me again" does not loop. Cleared when
   the member asks to start over. */
CREATE TABLE IF NOT EXISTS partner_seen (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  venue_id BIGINT NOT NULL REFERENCES partner_venues(id) ON DELETE CASCADE,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, venue_id)
);

/* Group expenses are now reached from the group conversation, so a
   group carries whether it tracks them. Existing circles default to
   TRUE: they may already have expenses recorded, and silently hiding
   those would look like data loss. */
ALTER TABLE circles ADD COLUMN IF NOT EXISTS expenses_enabled BOOLEAN NOT NULL DEFAULT TRUE;

/* ============================================================
   APP SETTINGS  (operator-controlled, global)

   One row per setting, edited only by an administrator, read by
   everyone. These are the levers that change how the app behaves
   for every member at once - the points tier, for instance.

   Deliberately global. The operator sets what the app does for
   the whole world; they do not look at what any individual member
   is doing. There is no per-member row here and no route that
   returns one.
   ============================================================ */
CREATE TABLE IF NOT EXISTS app_settings (
  key VARCHAR(60) PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO app_settings(key, value) VALUES ('points_tier', '1500')
  ON CONFLICT (key) DO NOTHING;
INSERT INTO app_settings(key, value) VALUES ('points_tier_label', 'Reward tier')
  ON CONFLICT (key) DO NOTHING;

/* Advertisement tier for a partner venue, and the recurring price the
   operator set. Nothing here records a payment: a payment is only ever
   recorded when a provider confirms one. */
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS tier VARCHAR(16) NOT NULL DEFAULT 'normal';
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS monthly_minor BIGINT NOT NULL DEFAULT 0;
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS currency CHAR(3) NOT NULL DEFAULT 'INR';
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS billing_status VARCHAR(16) NOT NULL DEFAULT 'none';
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS photo_ref TEXT;
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS area VARCHAR(160);
DO $$ BEGIN
  ALTER TABLE partner_venues ADD CONSTRAINT partner_tier_check CHECK (tier IN ('normal','advertisement'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE partner_venues ADD CONSTRAINT partner_billing_check
    CHECK (billing_status IN ('none','pending','active','cancelled'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

/* Places gain the two things a pin should show instead of raw numbers: the
   area it is in, and a reference to a real photograph of that place. Both are
   filled only from a real lookup - never guessed. */
ALTER TABLE places ADD COLUMN IF NOT EXISTS area VARCHAR(160);
ALTER TABLE places ADD COLUMN IF NOT EXISTS region VARCHAR(120);
ALTER TABLE places ADD COLUMN IF NOT EXISTS photo_ref TEXT;
ALTER TABLE places ADD COLUMN IF NOT EXISTS photo_attribution TEXT;
ALTER TABLE places ADD COLUMN IF NOT EXISTS lookup_at TIMESTAMPTZ;

/* The same restaurant must not be onboarded twice. Without this an operator
   could add "Kunzum" in South Delhi repeatedly, and a member would be shown
   what looks like the same suggestion again and again. Case-insensitive, and
   scoped to the district so a genuine second branch elsewhere is still fine. */
CREATE UNIQUE INDEX IF NOT EXISTS partner_venues_unique_name
  ON partner_venues (lower(btrim(name)), lower(btrim(district)));

/* A place's identity on Google.

   Reviews used to be able to land on a pin named "Pinned spot (28.5540,
   77.1946)" whenever reverse geocoding failed - which is where coordinates
   were showing up instead of a place name. A place that carries a Google
   place id is a real, registered establishment: it has a name, and it has a
   photograph. One that does not is a bare pin.

   Points are awarded only for a review on a registered place, so there is no
   value in pinning an empty field and reviewing it. */
ALTER TABLE places ADD COLUMN IF NOT EXISTS google_place_id VARCHAR(255);
CREATE INDEX IF NOT EXISTS places_google_id ON places(google_place_id) WHERE google_place_id IS NOT NULL;

/* ------------------------------------------------------------------
   MEDIA BLOBS
   Uploaded photographs live here rather than on the container's disk.
   Railway rebuilds the container image on every deploy, so anything
   written under the project directory was destroyed on the next
   publish — which is why members' photographs kept disappearing.
   Postgres survives a redeploy, so the bytes do too, with no volume
   to mount and no object-storage account to configure.
   ------------------------------------------------------------------ */
CREATE TABLE IF NOT EXISTS media_blobs (
  key          TEXT PRIMARY KEY,
  content_type TEXT NOT NULL,
  bytes        BYTEA NOT NULL,
  byte_size    INTEGER NOT NULL,
  owner_id     INTEGER,
  scope        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS media_blobs_owner ON media_blobs(owner_id);

/* ------------------------------------------------------------------
   PLACE PHOTOGRAPHS BY MEMBERS
   Google Places photographs need GOOGLE_PLACES_KEY. Without that key
   a place had no picture at all. A member who has been there can now
   attach their own photograph, which means the app shows real images
   of real places with nothing configured. These are genuine member
   uploads; nothing here is stock imagery.
   ------------------------------------------------------------------ */
CREATE TABLE IF NOT EXISTS place_photos (
  id          BIGSERIAL PRIMARY KEY,
  place_id    VARCHAR(180) NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_url   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS place_photos_place ON place_photos(place_id, created_at DESC);
CREATE INDEX IF NOT EXISTS place_photos_user ON place_photos(user_id);

/* ------------------------------------------------------------------
   ADVERTISING IN SURPRISE ME
   The operator decides which partner restaurants are being advertised,
   how strongly, and between which dates. Surprise Me weights its pick
   by this. Only aggregate impression counts are kept: there is no
   record of which member saw which advertisement, because the operator
   is not supposed to be able to see what any individual is doing.
   ------------------------------------------------------------------ */
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS ad_active BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS ad_weight SMALLINT NOT NULL DEFAULT 3;
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS ad_starts_on DATE;
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS ad_ends_on DATE;
ALTER TABLE partner_venues ADD COLUMN IF NOT EXISTS ad_impressions BIGINT NOT NULL DEFAULT 0;
DO $$ BEGIN
  ALTER TABLE partner_venues ADD CONSTRAINT partner_ad_weight_range CHECK (ad_weight BETWEEN 1 AND 10) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS partner_venues_running_ads ON partner_venues(district) WHERE ad_active;

/* ------------------------------------------------------------------
   AUTOMATIC PLACE PHOTOGRAPHS
   A place looks for its own photograph as soon as it is created, so a
   picture appears without anyone uploading one. photo_url holds an
   image fetched from a source other than Google (Wikimedia Commons),
   photo_source records where it came from so the credit can be shown,
   and photo_checked_at stops the app asking again and again for a
   place that genuinely has no picture.
   ------------------------------------------------------------------ */
ALTER TABLE places ADD COLUMN IF NOT EXISTS photo_url TEXT;
ALTER TABLE places ADD COLUMN IF NOT EXISTS photo_source VARCHAR(32);
ALTER TABLE places ADD COLUMN IF NOT EXISTS photo_checked_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS places_photo_pending ON places(photo_checked_at)
  WHERE photo_ref IS NULL AND photo_url IS NULL;

/* The loyalty tier moved from 15,000 points to 1,500, and the points earned
   per action were divided by ten to match, so the reward takes exactly the
   same effort. Existing installs are moved across only if they are still on
   the old default — an operator who has chosen their own figure keeps it. */
UPDATE app_settings SET value = '1500', updated_at = NOW()
 WHERE key = 'points_tier' AND value = '15000';
