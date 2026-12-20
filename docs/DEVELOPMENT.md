# Development

How to run score, point it at the devnet backend, and test each part. For how it works, read [OVERVIEW.md](OVERVIEW.md) (plain words) or [BACKEND.md](BACKEND.md) (full detail).

## Run the app

```bash
bun install
bun run dev   # http://localhost:3000
```

With no backend URLs set, everything runs in your browser on simulated funds and is saved in `localStorage` (`score:mock:v1`).

- **Sign in** with Google, email or Phantom (all simulated). You get 1,000 test USDC, plus a faucet in the account menu.
- **Demo clock:** a matchday takes 40 s before kickoff, 50 s live and 5 s to settle.
- **Demo settings** (in the account menu, or "Demo" when signed out): skip to the next phase, fill a launch curve to 96%, simulate errors or latency, fast-forward hold age, or reset.

A two-minute tour: sign in, buy a launching player, choose *Fill to 96%*, buy again to bond it, wait for kickoff, watch the live board, then take your dividend as USDC or +10% tokens.

## Use the devnet backend

Copy `.env.example` to `.env.local` and set:

```bash
NEXT_PUBLIC_SOLANA_RPC_DEVNET=   # a devnet RPC URL, e.g. from Helius
NEXT_PUBLIC_PRIVY_APP_ID=        # sign-in
NEXT_PUBLIC_SCORE_NODE=https://score-node-production.up.railway.app
NEXT_PUBLIC_SCORE_ORACLE=https://score-oracle-production.up.railway.app
```

> [!WARNING]
> Don't start a local `score-node` against devnet. It would use the same program accounts as the live backend. `bun run stack` and `bun run e2e:backend` refuse to run unless the RPC is a local validator.

To run the whole backend yourself, start a local validator and use `scripts/dev-stack.sh`.

## Tests

Every push that changes code runs these on GitHub: see the [Actions tab](https://github.com/Shiva953/playscore/actions/workflows/tests.yml). None of them needs a wallet, SOL or keys.

| Command | What it checks | Needs |
| --- | --- | --- |
| `bun run test` | Curve, pool, fees, scoring, boards and past bugs | bun |
| `bun run engine:test` | Exact rounding, pool, order book, routing, fuzzing | Rust |
| `bun run engine:fuzz` | 6,000 random trading runs, every rule re-checked after each action | Rust |
| `bun run engine:latency` | Time per order, and the cost of saving to disk | Rust |
| `bun run program:test` | The Solana program: custody, batches, forced withdrawals, exit mode | Rust, Solana CLI, Anchor |

For the Solana program, install:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)"
cargo install --git https://github.com/solana-foundation/anchor avm --force
avm install 1.2.2 && avm use 1.2.2
```

## Other commands

| Command | What it does |
| --- | --- |
| `bun run build` | Production build |
| `bun run lint` | ESLint |
| `bun run typecheck` | TypeScript checks for the app, `packages/core` and `services` |
| `bun run check` | Lint, typecheck, tests and build |
| `bun run import:players` | Rebuilds the player list from the founder's spreadsheet (kept locally, not in git) |

## Where things are

The UI talks to the backend only through `ProtocolClient` (`src/lib/protocol/types.ts`). It has two versions: the real backend (`src/lib/protocol/api`) and the in-browser simulation (`src/lib/protocol/mock`, built on `packages/core`).

Each part has its own README: [engine](../engine/README.md), [backend](../backend/README.md) and [Solana program](../anchor/README.md). The product spec is in [ARCHITECTURE.md](../ARCHITECTURE.md).
