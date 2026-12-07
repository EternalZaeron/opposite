# Opposite

**Elimination trading rooms for perps and prediction markets, settled on Solana.**

**[Live demo (Solana devnet)](https://opposite.pro)** · **[Demo video](https://youtu.be/73v7mTpDeAU)** · Program
[`3uLnc4Hf…KNG`](https://explorer.solana.com/address/3uLnc4HfwJyFuFw5cWSfGUVedHieFv3gfb55kxCRwKNG?cluster=devnet)

![Prediction room: Bitcoin up or down over 15 minutes, traded at the live order book](docs/prediction-desk.png)

Everyone in a room pays the same buy-in into an on-chain vault, then trades with their own money: Phoenix perps from
their own Phoenix account, or prediction-market bets through Jupiter, every order signed in their own wallet. The room
plays in rounds; in each round players are ranked by return, the bottom half is out, and so is anyone who didn't trade.
Whoever is left at the end is paid by place from the vault, by a Solana program, and claims the prize from their own
wallet.

Every trade in a room is a real trade on the venue, so each room sends volume to Phoenix and Jupiter: Opposite is not a
new market, it is a reason to trade on the ones that exist. A room can also be set to **paper**: the pot is still real,
but everyone trades the same virtual balance at live prices, for players who only want to play for the pot.

**The demo is devnet.** Phoenix and Jupiter run on mainnet only, so the version judges can click runs paper rooms on
devnet with test dollars, and nothing costs money. Real-money rooms are built and switched off for the demo; they go
live on mainnet after the hackathon.

## Try it in five minutes

The demo runs on Solana devnet with test dollars, so judges can play without spending anything. On mainnet the
buy-in and the pot are USDC.

1. Open https://opposite.pro, click **Connect wallet** and choose **Play without a wallet**: a devnet wallet is made in
   your browser and gets $100 of test dollars. Nothing to install. Or connect Phantom, Solflare or Backpack: any network
   setting works, every transaction is a devnet transaction and the server pays the fee, so the wallet needs no SOL.
2. Click **Add $100** next to your balance for more test dollars (a devnet token; once every 10 minutes).
3. In the lobby, join one of the house rooms: **Quick perps · 3 × 5 min** or **Crypto up or down · 3 × 5 min**. A new
   one is always about to start (winner takes all). If nobody else joins, a test player takes the other seat just
   before the start and trades at random, so you can play a whole game alone and it can still beat you.
   The lobby also lists longer rooms to show what else a room can
   be: 15-minute crypto scalps, live sports, a 3-day sports league, BTC & SOL perps, a $1M high-roller room and a $25
   micro room.
4. Perps room: open a long or short at the live Phoenix price with virtual $10,000, add TP/SL or a limit order. Every
   order is a devnet transaction you sign.
5. Prediction room: pick Bitcoin, Ethereum, Solana or XRP and a 5-minute, 15-minute, 1-hour or 4-hour window, and buy
   Up or Down shares at the live order book. Sell any time, as often as you like; a market that closes pays $1 a
   share to the winning side. Sports rooms work the same way on games being played right now. Every order is a devnet
   transaction you sign.
6. After the last round the winners are written on chain. Click **Collect** to move your prize to your wallet.

You can also create your own room: perps or prediction markets, buy-in, 2–64 players, rounds of 15 minutes to 7 days,
any virtual starting balance from $5 to $1,000,000, payout winner-takes-all, top 3, top 5 or an even split, a password, and
for prediction rooms a category (crypto, sports, live sports).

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

Every in-room action is also a devnet transaction signed by the player: each perps or prediction order carries the
order as a memo. The server is the fee payer and checks that the transaction it pays for is exactly the one it built.

## Check it yourself

One finished house room, [`94uhw4Hx…mqa`](https://explorer.solana.com/address/94uhw4HxM27UbsR11yemBFkcPaGfys6AtyFeqR4wmvqa?cluster=devnet)
(**Quick perps · 3 × 5 min**, Dec 7, 2026), step by step on Solana devnet:

| Step | Transaction |
|---|---|
| The room is created: buy-in, seats, times, payout table | [`CreateRoom`](https://explorer.solana.com/tx/jx4vciZNW6dsBLB342qExdqHytdrGYksbwbLJ8aYMQfk5VyzXfxN3vSdKU5vr3LqNJzFmDSjXk5Lc2NFwd7zSvz?cluster=devnet) |
| A player pays the $10 buy-in into the vault | [`Join`](https://explorer.solana.com/tx/4P9o91fEduC8hHPYrDJNCjN1jX4TDJumBYaY5rfVcfRGsGnqaQpLu8vHWg3YLB5m89E7qDn1M3yBgQfucY77NuPL?cluster=devnet) |
| A test player takes the second seat | [`Join`](https://explorer.solana.com/tx/cYnyhkQ1aBJgjBW4b4XXPTCb2dmSKUEVwgx7rgzQheEXKUZ5mQAGnZRiT76pKzo9Y4oTmTA1T8z9ThYmDhbuQen?cluster=devnet) |
| A trade, signed by the player, the order in the memo | [Memo: "Long SOL $2000 at 5x"](https://explorer.solana.com/tx/5uCQ5EmSpdbmwYHugWBh9qvCVKwpVJRa4Je2ycRKYTp2USez4abur2Mh3qXqAexbXFkhyDd4vRysrBtEBYYp8cTA?cluster=devnet) |
| The resolver names the winner and stores the SHA-256 of the scores | [`Settle`](https://explorer.solana.com/tx/4csdfDxu7d1qqEpTZ7ZwrJtgYrUDkSMh219yu5ZmmaJBrfQgfbdRNw6GCSHp4MZoVXhkfbZXwJFm8UQcUf6EN5FT?cluster=devnet) |
| The winner takes the pot from the vault | [`Claim`](https://explorer.solana.com/tx/45UPuh5kRqFw4f2pGoAdo59SHzJiDKLnCJNYUU1f5iNBD7bwQiJWCrE5jhxKEzos4Kxq3qAD2yDYxTqzHErMTCdZ?cluster=devnet) |

The scores behind that settle are public, and their hash is the one written on chain:

```sh
curl -s https://opposite.pro/api/arena/results/94uhw4HxM27UbsR11yemBFkcPaGfys6AtyFeqR4wmvqa | shasum -a 256
# b1bbcfd0ac2c81573082fe70272d112cd71f805933d1cfb74c7bc5890de8c2f8
```

To watch a whole game without joining, click **Watch a demo game** in the lobby: four test players trade at random at
live Phoenix prices, and the room goes through its rounds, the cut and the payout on chain like any other.

## How a round is scored

Both room types use the same rule: a round is scored on the change in each player's equity over exactly that round.
The bottom half is out, and a player with no trade in the round is out.

- **Perps (demo):** orders fill at the live Phoenix mark with Phoenix's taker fee; leverage, margin, liquidation, TP/SL
  and limit orders follow Phoenix's rules. Open positions are valued at the Phoenix mark.
- **Prediction markets (demo):** buys fill at the best ask and sells at the best bid of the market's live order book;
  an order is refused if the price moved more than 5¢ between building it and signing it. Open shares are valued at
  the book's mid price. When a market resolves, its shares pay $1 to the winning side (50¢ each on a 50-50 result).
- **Payout:** players are ranked by the round they went out in, then by that round's score, then by the whole game.
  Test players always rank below real players.

## Architecture

- `program/` — the Anchor program.
- `server/` — Node 24, TypeScript, SQLite. Builds every transaction, runs the round clock, scores rounds, settles,
  runs the faucet, chat and house rooms. Prices: Phoenix perps API and WebSocket; prediction-market markets,
  resolutions and price to beat from the public Polymarket Gamma API, and live bid/ask and price history from its
  public CLOB API (crypto up/down windows, crypto, sports and live games).
- `web/` — React + Vite. Lobby, room, perps desk with a live Phoenix chart, prediction desk with the outcome's chance
  chart, chat.

Real-money rooms (buy-ins in USDC, real Phoenix perps from the player's own Phoenix account, real prediction bets
through Jupiter) are the product; they are built behind a switch (`REAL_MODE=1`) and turned off for the devnet demo.
In them only orders built by Opposite and signed by the player count, matched to Phoenix fills by signature.

![Perps room: Phoenix markets at live prices with a virtual bankroll](docs/perps-desk.png)

## Run it locally

- **Web:** `cd web && npm install && npm run dev` serves http://localhost:5180 and proxies `/api` to the server on
  port 8790.
- **Server:** `cd server && npm install && npm start` (Node 24, port 8790). It signs as the arena's resolver with
  `server/.cache/resolver.json`, a funded devnet keypair, and creates the test-dollar mint on first use. The program
  only accepts its own resolver key (`RESOLVER` in `program/programs/arena/src/lib.rs`), so for a full local stack,
  set your key there and deploy your own copy of the program.
- **Program:** Anchor; the LiteSVM tests are in `program/programs/arena/tests/arena.rs`.

## Built during the hackathon

All of it: the program, server and site were written for the Solana Perps and Prediction Markets hackathon
(December 2026).
