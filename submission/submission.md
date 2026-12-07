# Opposite — submission text (draft)

## Project name
Opposite

## One-line description
Elimination trading rooms for perps and prediction markets: same buy-in, same bankroll, the bottom half by return is out every round, and the last ones standing are paid by a Solana program.

## Links
- Live demo (devnet): https://opposite.pro
- Demo video: https://youtu.be/73v7mTpDeAU
- Code: https://github.com/EternalZaeron/opposite

## Short description (the form's "About")

Opposite is a trading competition on Solana. Everyone in a room pays the same buy-in into an on-chain vault and trades Phoenix perps or live prediction markets, from 15-minute Bitcoin up/down windows to games being played right now. Rooms run in two modes: real mode, where players trade their own money, and paper mode, where the pot is still real but everyone trades the same virtual balance, set by the room's creator from $5 to $1M. Every round the bottom half by PnL is out, and whoever is still standing at the end is paid by PnL by an Anchor program: the resolver can rank players, but it can't touch the money. The demo runs paper mode on devnet with test dollars, so a whole game takes 20 minutes and costs nothing.

## Long description (if there is room)

Trading alone is quiet. Opposite turns perps and prediction markets into a room you play against other people.

Everyone in a room pays the same buy-in into an on-chain vault and gets the same virtual bankroll: the pot is real money, the trading is paper, so nobody wins by having a bigger account. The room plays in rounds of 5 minutes to 7 days. In each round players trade, and when it ends they are ranked by return over that round: the bottom half is out, and so is anyone who didn't trade. Whoever is left at the end is paid by place — winner takes all, top 3, top 5 or an even split — and collects the prize from their own wallet.

There are two kinds of room:
- **Perps:** long or short Phoenix markets at the live price, with Phoenix's fees, leverage, liquidation, TP/SL and limit orders.
- **Prediction markets:** buy and sell outcome shares at the live order book — Bitcoin, Ethereum, Solana or XRP up or down over 5-minute, 15-minute, hourly and 4-hour windows, other crypto markets, sports, and games being played right now. You can scalp in and out as often as you like; a market that closes pays $1 a share to the winning side.

It is a game format on top of markets that already exist, not a new market. The room creator picks the buy-in, seats (2–64), rounds, virtual starting balance (any amount from $5 to $1M) and payout table.

### What runs on Solana
- An Anchor program holds every buy-in in a per-room vault (PDA). It pays out only to players of that room, in the order the resolver names, split by the room's payout table, and only between the room's end and a deadline. If the resolver misses the deadline, or the room is cancelled or never gets two players, every player can take their buy-in back. The resolver can rank players; it cannot take the money.
- The resolver stores a SHA-256 of the full round results with the winners.
- Every action in a room is a transaction the player signs: joining, each perps or prediction order (as a memo), collecting the prize. The server pays the fee and checks it only pays for the transaction it built.

### Built for judges to try
The demo runs on devnet with test dollars from a faucet and virtual trading balances, so nothing costs money and no wallet needs SOL. House rooms (perps and crypto up/down, 3 rounds of 5 minutes) are always about to start, so a whole game takes about 20 minutes. Longer rooms sit in the lobby too (15-minute crypto scalps, live sports, a 3-day sports league, BTC & SOL perps, a $1M high-roller room, a $25 micro room) to show the range a room can have. Real-money mode — USDC buy-ins, real Phoenix perps, real prediction bets through Jupiter — is built behind a switch and off for the demo.

### Tech
Anchor program tested with LiteSVM · Node 24 / TypeScript server with SQLite: transaction building, round clock, scoring, settlement, chat, faucet · React + Vite web app with a live Phoenix chart and a prediction desk on live order-book prices · Phoenix perps API · public prediction-market data for prices, price history and resolutions.

Program: `3uLnc4HfwJyFuFw5cWSfGUVedHieFv3gfb55kxCRwKNG` (devnet)

## Contact
@zaeron
