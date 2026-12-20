<p align="center">
  <a href="https://playscore.fun"><img src=".github/assets/banner.jpg" alt="score: buy footballers early, get paid when they top the board" width="100%"></a>
</p>

<p align="center">
  <b>A market for real footballers, on Solana.</b><br>
  Buy players early, hold them through matchday, and share a USDC pot when they top the board.
</p>

<p align="center">
  <a href="https://playscore.fun">App</a> ·
  <a href="docs/OVERVIEW.md">How it works</a> ·
  <a href="docs/BACKEND.md">Architecture</a> ·
  <a href="docs/DEVELOPMENT.md">Development</a>
</p>

<p align="center">
  <a href="https://github.com/Shiva953/playscore/actions/workflows/tests.yml"><img src="https://github.com/Shiva953/playscore/actions/workflows/tests.yml/badge.svg" alt="Test status"></a>
</p>

## Why score

- **Fast:** the engine fills an order in about 31 µs, and trades cost no gas.
- **Money stays on Solana:** users' USDC sits in an account only the score program can move.
- **Checked on-chain:** every 10–30 seconds the program checks that it still holds enough USDC to cover what users are owed.
- **A way out:** if our servers stop for good, users can claim their USDC, plus a share of the pool for each player they hold, straight from the program.

## Quickstart

You need [bun](https://bun.sh) 1.2+ and Node 20.9+. No wallet or keys: without backend URLs, the app runs on simulated funds in your browser.

```bash
git clone https://github.com/Shiva953/playscore.git
cd playscore
bun install
bun run dev   # http://localhost:3000
```

To use the devnet backend or run the tests, see [Development](docs/DEVELOPMENT.md).

## How it works

**A player's life.** Each footballer launches on a bonding curve, then trades in a permanent pool.

```mermaid
flowchart LR
  A["Launch<br/>on a bonding curve"] -->|"$25,000 raised"| B["Trade<br/>pool + order book"]
  B -->|"first kickoff"| C["Snapshot<br/>who holds what"]
  C -->|"full time"| D["Boards<br/>top 5 per position,<br/>top 3 goalkeepers"]
  D --> E["Payday<br/>USDC, or +10% in tokens"]
  E -->|"next matchday"| B
```

**The system.** Trading runs on our servers. Money moves only through the Solana program.

```mermaid
flowchart TB
  subgraph U["User"]
    direction LR
    APP["score app"] --- WAL[("Wallet")]
  end
  subgraph S["Off-chain servers"]
    direction LR
    ORA["Oracle<br/>match data, scores"] -->|"results"| NODE["score-node<br/>API, relayer, batches"]
    NODE --> ENG["Engine<br/>balances, markets"] --> LOG[("Log")]
  end
  subgraph C["Solana program"]
    direction LR
    ST["Committed state"] -.->|"covered by"| CUS[("USDC custody")]
  end
  U <-->|"signed orders, live prices"| S
  S -->|"batch every 10–30 s"| C
  U <==>|"deposit, withdraw"| C
```

**An order and a withdrawal.** Orders never wait for Solana. Withdrawals are Solana transactions the user signs.

```mermaid
%%{init: {"sequence": {"mirrorActors": false}}}%%
sequenceDiagram
  actor U as User
  participant N as score-node
  participant P as Solana program
  U->>N: Signed order
  N-->>U: Filled and saved to the log
  U->>N: Withdrawal request
  N-->>U: Permit, with the amount on hold
  U->>P: Signed transaction with the permit (we pay the fee)
  P-->>U: USDC, after checking the permit and the limit
```

Our operator signs each batch; it isn't proven on-chain yet. [Architecture](docs/BACKEND.md) covers what the program can and can't check.

## Repository

| Path | What it is | Language |
| --- | --- | --- |
| [`src`](src) | The app | TypeScript, Next.js |
| [`engine`](engine) | Trading engine: curve, pool, order book, rounds | Rust |
| [`backend`](backend) | `score-node`: API, relayer, chain watcher, batches | Rust |
| [`anchor`](anchor) | Solana program: custody, batches, exits | Rust, Anchor |
| [`services/oracle`](services/oracle) | Match data, scoring, rounds | TypeScript, Bun |
| [`packages/core`](packages/core) | Shared product rules and the in-browser simulation | TypeScript |

## Status

score runs on **devnet with test USDC** and isn't ready for mainnet. The program is [`3tP3…cXELo`](https://explorer.solana.com/address/3tP3HKuoPDYKvUuGUYeRXbNQZHQeHU5BabRCwZwcXELo?cluster=devnet).
