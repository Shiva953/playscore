<p align="center">
  <a href="https://playscore.fun"><img src=".github/assets/banner.jpg" alt="score: buy footballers early, get paid when they top the board" width="100%"></a>
</p>

<h1 align="center">Playscore</h1>

<p align="center"><strong>A market for real footballers, on Solana.</strong></p>

<p align="center">
  Buy players early, hold them through matchday, and share a USDC pot when they top the board.
</p>

<p align="center">
  <a href="https://playscore.fun"><strong>Open the app</strong></a>
  &nbsp;·&nbsp;
  <a href="#quick-start"><strong>Run it locally</strong></a>
  &nbsp;·&nbsp;
  <a href="docs/OVERVIEW.md"><strong>How it works</strong></a>
  &nbsp;·&nbsp;
  <a href="docs/BACKEND.md"><strong>Read the architecture</strong></a>
</p>

<p align="center">
  <img src=".github/assets/icons/launch.svg" alt="Launch" width="54" height="54">
  &nbsp;
  <img src=".github/assets/icons/trade.svg" alt="Trade" width="54" height="54">
  &nbsp;
  <img src=".github/assets/icons/matchday.svg" alt="Matchday" width="54" height="54">
  &nbsp;
  <img src=".github/assets/icons/payday.svg" alt="Payday" width="54" height="54">
</p>

<p align="center"><sub>launch · trade · matchday · payday</sub></p>

<p align="center">
  <a href="https://github.com/Shiva953/playscore/actions/workflows/tests.yml"><img src="https://github.com/Shiva953/playscore/actions/workflows/tests.yml/badge.svg" alt="Test status"></a>
</p>

---

score turns footballers into tokens you can trade. Trades fill on our engine in about 31 µs and cost no gas, while users' USDC stays in a Solana program that checks our books every 10–30 seconds.

It runs on **devnet with test USDC**. Sign in at [playscore.fun](https://playscore.fun) and you get 1,000 to try it with.

![The score trading screen: player list, price chart, order book and order form](.github/assets/screens/trade.webp)

<details>
<summary>See launches and a live matchday</summary>

![The launch screen: a player on the bonding curve, with the amount left to raise](.github/assets/screens/launch.webp)

![The matchday screen: the round pool, a match timeline and a live event feed](.github/assets/screens/matchday.webp)

</details>

## Why score

Fans often spot a player before everyone else does, but have no way to back that call. On score, buying early is cheaper, and holding a player who performs pays.

```mermaid
flowchart TB
  L["Launch<br/>on a bonding curve"] -->|"$25,000 raised"| T["Trade<br/>pool + order book"]
  T <-->|"every matchday"| M
  subgraph M["Matchday"]
    direction LR
    S["First kickoff<br/>snapshot of holders"] --> B["Full time<br/>top 5 per position,<br/>top 3 goalkeepers"] --> P["Payday<br/>USDC, or<br/>+10% in tokens"]
  end
```

Whoever holds a player at the first kickoff shares that player's winnings. Selling soon after buying costs up to 5% in tax, most of which goes to the pot for holders.

## What works today

| Capability | Status |
| --- | --- |
| Launches on a bonding curve | Live on devnet |
| Trading with a pool, limit orders and liquidity | Live on devnet |
| Deposits and withdrawals through the Solana program | Live on devnet |
| Matchdays scored and paid from real match data | Live on devnet |
| Forced withdrawals and exit mode | Built and tested |
| On-chain proof of every batch | Not yet |
| Mainnet | Not yet |

## Quick start

You need [bun](https://bun.sh) 1.2+ and Node 20.9+. No wallet or keys.

```bash
git clone https://github.com/Shiva953/playscore.git
cd playscore
bun install
bun run dev
```

Open `http://localhost:3000`. The app runs on simulated funds in your browser until you [connect it to devnet](docs/DEVELOPMENT.md#use-the-devnet-backend).

## How it works

Trading runs on our servers. Money moves only through the Solana program.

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

Orders never wait for Solana. Withdrawals are Solana transactions the user signs.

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

## Trust model

- Every order carries the user's signature, which is kept in the log.
- Only the Solana program can move users' USDC, and instant withdrawals are capped between batches.
- The program rejects a batch if it doesn't hold enough USDC to cover what users are owed.
- If our servers stop for good, users can claim their USDC, plus a share of the pool for each player they hold, straight from the program.

The program checks the money, not each trade: our operator signs every batch, and it isn't proven on-chain yet. The devnet program is [`3tP3…cXELo`](https://explorer.solana.com/address/3tP3HKuoPDYKvUuGUYeRXbNQZHQeHU5BabRCwZwcXELo?cluster=devnet).

## Repository

| Path | What it is | Language |
| --- | --- | --- |
| [`src`](src) | The app | TypeScript, Next.js |
| [`engine`](engine) | Trading engine: curve, pool, order book, rounds | Rust |
| [`backend`](backend) | `score-node`: API, relayer, chain watcher, batches | Rust |
| [`anchor`](anchor) | Solana program: custody, batches, exits | Rust, Anchor |
| [`services/oracle`](services/oracle) | Match data, scoring, rounds | TypeScript, Bun |
| [`packages/core`](packages/core) | Shared product rules and the in-browser simulation | TypeScript |

## Documentation

- [How it works, in plain words](docs/OVERVIEW.md)
- [Full architecture and the maths](docs/BACKEND.md)
- [Development and testing](docs/DEVELOPMENT.md)
