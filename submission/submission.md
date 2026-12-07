# Opposite — submission text (draft)

## Project name
Opposite

## One-line description
Survivor rooms for perps traders and prediction-market forecasters: same buy-in, the weaker half is out every round, the last ones standing are paid by a Solana program.

## Links
- Live demo (devnet): https://opposite.pro
- Demo video: <upload and paste link>
- Code: <repository link, if published>

## Description

Trading alone is quiet. Opposite turns perps and prediction markets into a room you play with other people.

Everyone in a room pays the same buy-in into an on-chain vault. The room plays in rounds of 5 minutes to 7 days. After each round the weaker half is out: in a perps room, the traders with the worst return over that round (and anyone who didn't trade); in a picks room, everyone whose call was wrong. Whoever is left at the end is paid by place — winner takes all, top 3, top 5 or an even split — and collects the prize from their own wallet.

It is a game format on top of markets that already exist, not a new market. Perps fill at the live Phoenix price with Phoenix's fees, leverage and liquidation rules. Picks are calls on live prediction markets — Bitcoin, Ethereum, Solana or XRP up or down over a 5-minute, 15-minute, hourly or 4-hour window, other crypto markets, sports and games in play — at the live price, scored on the official resolution.

### What runs on Solana
- An Anchor program holds every buy-in in a per-room vault (PDA). It pays out only to players of that room, in the order the resolver names, split by the room's payout table, and only between the room's end and a deadline. If the resolver misses the deadline, the room is cancelled or never gets two players, every player can take their buy-in back. The resolver can rank players; it cannot take the money.
- The resolver stores a SHA-256 of the full round results with the winners.
- Every action in a room is a transaction the player signs: joining, each perps order (as a memo), each pick (as a commitment hash of salt, market, side, price and stake, so nobody sees your side before the window opens), collecting the prize. The server pays the fee and checks it only pays for the transaction it built.

### Built for judges to try
The demo runs on devnet with test dollars from a faucet and virtual trading balances, so nothing costs money and no wallet needs SOL. House rooms (perps and crypto up/down, 3 rounds of 5 minutes) are always about to start; if you are alone, a test player takes the other seat, so one person can play a whole game in about 20 minutes (house rooms are winner takes all; once only one player is left, the room is decided and the program pays out when its time is up). Real-money mode — USDC buy-ins, real Phoenix perps, real prediction bets through Jupiter — is built behind a switch and off for the demo.

### Tech
Anchor program tested with LiteSVM · Node 24 / TypeScript server with SQLite: transaction building, round clock, scoring, settlement, chat, faucet · React + Vite web app with a live Phoenix chart over WebSocket · Phoenix perps API · public prediction-market data for prices and resolutions.

Program: `3uLnc4HfwJyFuFw5cWSfGUVedHieFv3gfb55kxCRwKNG` (devnet)

## Contact
@zaeron
