# Opposite

**Survivor rooms for perps traders and prediction-market forecasters, settled on Solana.**

Live demo (Solana devnet): **https://opposite.pro**

Everyone in a room pays the same buy-in into an on-chain vault. The room plays in rounds. After each round the weaker
half is out: in a perps room, the traders with the worst return; in a picks room, everyone whose call was wrong.
Whoever is left at the end is paid by place from the vault, by a Solana program, and claims the prize from their own
wallet.

It is a game format, not a new market: the prices come from venues that already exist (Phoenix perps, live prediction
markets). What Opposite adds is the room, the clock, the elimination and the payout.

## Try it in five minutes (devnet, no real money)

1. Open https://opposite.pro and connect Phantom, Solflare or Backpack. Any network setting works: every transaction
   is a devnet transaction and the server pays the fee, so the wallet needs no SOL.
2. Click **Add $100** next to your balance for test dollars (a devnet token; once every 10 minutes).
3. In the lobby, join one of the house rooms: **Quick perps · 3 × 5 min** or **Crypto up or down · 3 × 5 min**. A new
   one is always about to start (winner takes all). If you are alone in it, a test player takes the other seat before
   the start, so you   can play the whole game by yourself.
4. Perps room: open a long or short at the live Phoenix price with virtual $10,000, add TP/SL or a limit order. Every
   order is a devnet transaction you sign. A round in which you don't trade counts as a loss.
5. Picks room: before each round, call Bitcoin, Ethereum, Solana or XRP up or down over exactly that 5-minute window,
   with a virtual stake at the live price. The call is recorded on devnet as a hash, so nobody can see your side before
   the window opens.
6. After the last round the winners are written on chain. Click **Collect** to move your prize to your wallet.

You can also create your own room: perps or picks, buy-in, 2–64 players, rounds of 15 minutes to 7 days, payout
winner-takes-all, top 3, top 5 or an even split, a password, and for picks a category (crypto, sports, live sports).

## What is on chain

Program `3uLnc4HfwJyFuFw5cWSfGUVedHieFv3gfb55kxCRwKNG` (Anchor, devnet).

| Instruction | What it does |
|---|---|
| `create_room` | Room account with buy-in, seats, start and end time, payout table (basis points, up to 10 places) and the resolver's deadline. |
| `join` / `leave` | The buy-in moves from the player's token account into the room's vault (a PDA). Leaving before the start gives it back. |
| `start_now` | The host starts early, once at least two players are in. |
| `settle` | Only the resolver, only after the end and before the deadline. It names the winners in order; the program checks each is a player in this room and splits the vault by the payout table. A SHA-256 of the full round results is stored with them. |
| `claim` | A winner takes their share, once. |
| `refund` / `cancel` | Every player takes the buy-in back if the room was cancelled, never got two players, or the resolver missed its deadline. Funds can't be stuck with the resolver. |

The program is tested with LiteSVM (`program/programs/arena/tests/arena.rs`).

Every in-room action is also a devnet transaction signed by the player: a perps order carries its order as a memo; a
pick carries a commitment `sha256(salt | market | side | price | stake)`. The server is the fee payer and checks that
the transaction it pays for is exactly the one it built.

## How a round is scored

- **Perps (demo):** each player starts with virtual $10,000. Orders fill at the live Phoenix mark with Phoenix's taker
  fee; leverage, margin, liquidation, TP/SL and limit orders follow Phoenix's rules. A round is scored on the return
  over exactly that round; the bottom half is out, and a player with no trade in the round is out.
- **Picks:** a call must be on a market that closes inside the round (for the up/down windows, the window must also
  open no earlier than the round). It is scored on the market's official resolution. A wrong call is out; a 50-50
  resolution keeps the player in.
- **Payout:** players are ranked by the round they went out in, then by that round's score, then by the whole game.
  Test players always rank below real players.

## Architecture

- `program/` — the Anchor program.
- `server/` — Node 24, TypeScript, SQLite. Builds every transaction, runs the round clock, scores rounds, settles,
  runs the faucet, chat and house rooms. Prices: Phoenix perps API and WebSocket; prediction-market prices and
  resolutions from the public Polymarket Gamma API (crypto up/down windows, crypto, sports and live games).
- `web/` — React + Vite. Lobby, room, perps desk with a live Phoenix chart, picks board, chat.

Real-money mode (buy-ins in USDC, real Phoenix perps from the player's own Phoenix account, real prediction bets
through Jupiter) is built behind a switch and turned off for the demo.

## Built during the hackathon

All of it: the program, server and site were written for the Solana Perps and Prediction Markets hackathon
(December 2026).
