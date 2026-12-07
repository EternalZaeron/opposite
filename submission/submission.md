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

Opposite is a trading competition on Solana. Everyone in a room pays the same buy-in into an on-chain vault and trades with their own money: Phoenix perps from their own Phoenix account, or prediction-market bets through Jupiter, from 15-minute Bitcoin up/down windows to games being played right now. Every trade is a real trade on the venue, so every room sends volume to Phoenix and Jupiter. Every round the bottom half by return is out, and whoever is still standing at the end is paid by an Anchor program: the resolver can rank players, but it can't touch the money. A room can also be set to paper, where the pot is still real but everyone trades the same virtual balance. Phoenix and Jupiter are mainnet-only, so the demo runs paper rooms on devnet with test dollars: a whole game takes 20 minutes and costs nothing. Real-money rooms are built and go live on mainnet after the hackathon.

## Long description (if there is room)

Trading alone is quiet. Opposite turns perps and prediction markets into a room you play against other people.

Everyone in a room pays the same buy-in into an on-chain vault and trades with their own money on the real venues: Phoenix perps from their own Phoenix account, prediction-market bets through Jupiter, every order signed in their own wallet. The room plays in rounds of 5 minutes to 7 days. In each round players trade, and when it ends they are ranked by return over that round: the bottom half is out, and so is anyone who didn't trade. Whoever is left at the end is paid by place — winner takes all, top 3, top 5 or an even split — and collects the prize from their own wallet.

There are two kinds of room:
- **Perps:** long or short Phoenix markets at the live price, with Phoenix's fees, leverage, liquidation, TP/SL and limit orders.
- **Prediction markets:** buy and sell outcome shares at the live order book — Bitcoin, Ethereum, Solana or XRP up or down over 5-minute, 15-minute, hourly and 4-hour windows, other crypto markets, sports, and games being played right now. You can scalp in and out as often as you like; a market that closes pays $1 a share to the winning side.

It is not a new market: it is a reason to trade on the ones that exist, and every room is volume for Phoenix and Jupiter. The room creator picks the buy-in, seats (2–64), rounds and payout table, and can switch the room to paper: the pot stays real, but everyone trades the same virtual balance (any amount from $5 to $1M), for players who only want to play for the pot.

### What runs on Solana
- An Anchor program holds every buy-in in a per-room vault (PDA). It pays out only to players of that room, in the order the resolver names, split by the room's payout table, and only between the room's end and a deadline. If the resolver misses the deadline, or the room is cancelled or never gets two players, every player can take their buy-in back. The resolver can rank players; it cannot take the money.
- The resolver stores a SHA-256 of the full round results with the winners.
- Every action in a room is a transaction the player signs: joining, each perps or prediction order (as a memo), collecting the prize. The server pays the fee and checks it only pays for the transaction it built.

### Built for judges to try
The demo runs the paper setting on devnet (Phoenix and Jupiter are mainnet-only) with test dollars from a faucet, so nothing costs money and no wallet needs SOL. Choose "Play without a wallet" to get a browser wallet with $100 of test dollars, or click "Watch a demo game" to see a whole room played by test players. House rooms (perps and crypto up/down, 3 rounds of 5 minutes) are always about to start, so a whole game takes about 20 minutes. Longer rooms sit in the lobby too (15-minute crypto scalps, live sports, a 3-day sports league, BTC & SOL perps, a $1M high-roller room, a $25 micro room) to show the range a room can have. Real-money mode — USDC buy-ins, real Phoenix perps, real prediction bets through Jupiter — is built behind a switch and off for the demo.

### Tech
Anchor program tested with LiteSVM · Node 24 / TypeScript server with SQLite: transaction building, round clock, scoring, settlement, chat, faucet · React + Vite web app with a live Phoenix chart and a prediction desk on live order-book prices · Phoenix perps API · public prediction-market data for prices, price history and resolutions.

Program: `3uLnc4HfwJyFuFw5cWSfGUVedHieFv3gfb55kxCRwKNG` (devnet)

## Contact
@zaeron
