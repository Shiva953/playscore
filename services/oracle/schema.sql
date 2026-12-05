-- Neon (Postgres) for score: who the users are, and every settled round. Nothing else.
-- Balances, positions and the ledger live in the engine and its archived log (R2), keyed by the
-- same 32-byte wallet pubkey as users.pubkey. Written only by the oracle, through its outbox;
-- no request waits on this database. Idempotent: the oracle runs it before its first write.

create table if not exists users (
  id             bigint generated always as identity primary key,
  privy_did      text not null unique,                      -- Privy user id (addr:<pubkey> in open-faucet mode)
  pubkey         bytea unique check (octet_length(pubkey) = 32), -- Solana wallet, only from Privy-verified linked accounts
  status         smallint not null default 0,               -- 0 registered · 1 gated (terms accepted, country given) · 2 blocked
  country        char(2),
  terms_version  smallint,
  terms_at       timestamptz,
  created_at     timestamptz not null default now(),
  last_login_at  timestamptz
);

create table if not exists rounds (
  round          integer primary key,
  kind           smallint not null,                         -- 0 league · 1 ucl
  window_label   text not null,
  settled_at     timestamptz not null,
  pool           bigint not null,                           -- micro-USDC paid out this round
  bps            integer not null,
  result_seq     bigint,                                    -- the engine log record of RoundResult
  boards         jsonb not null                             -- boards with winners, payouts and per-player scores
);
