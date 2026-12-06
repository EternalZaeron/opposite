//! Arena: survivor rooms and tournaments for traders and forecasters.
//!
//! Players pay an entry fee into a room's vault. Each round the weakest are knocked out (worst return on Phoenix
//! perps, or a wrong pick on a Polymarket outcome); the last ones standing are paid by place, on a payout table fixed
//! when the room is created (or split evenly). The game is scored off-chain
//! from public data (Phoenix's per-wallet PnL, Polymarket's results) by the arena's resolver key, which can only name
//! winners among the room's own players, only after the room ends and only before its deadline. Past the deadline,
//! or if the room is cancelled or never fills, every player takes their entry back. No one, the resolver included,
//! can move the pot anywhere else.
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

declare_id!("3uLnc4HfwJyFuFw5cWSfGUVedHieFv3gfb55kxCRwKNG");

/// The arena's resolver: scores the rounds, names the winners, and co-signs entries into private rooms after checking
/// the password off-chain (so the password never lands on-chain).
pub const RESOLVER: Pubkey = pubkey!("4yMvsugWs7Bhnqi6sCVhH9KvqLxFmhgFUyGG4VCHEvyo");
pub const MAX_WINNERS: usize = 16;
pub const MAX_PLAYERS: u16 = 64;
/// the shortest time the resolver gets to post a result before refunds open
pub const MIN_GRACE: i64 = 600;
/// most paid places in a payout table
pub const MAX_PLACES: usize = 10;

#[program]
pub mod arena {
    use super::*;

    pub fn create_room(ctx: Context<CreateRoom>, args: RoomArgs) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(args.entry_fee > 0, ArenaError::BadArgs);
        require!(args.max_players >= 2 && args.max_players <= MAX_PLAYERS, ArenaError::BadArgs);
        require!(args.mode <= 1, ArenaError::BadArgs);
        require!(args.start_ts > now && args.end_ts > args.start_ts, ArenaError::BadTimes);
        require!(args.grace_secs >= MIN_GRACE, ArenaError::BadTimes);
        // payout table in basis points by place: non-increasing and adding up to 100%; empty = split evenly
        require!(args.payout_bps.len() <= MAX_PLACES, ArenaError::BadPayout);
        if !args.payout_bps.is_empty() {
            require!(args.payout_bps.iter().all(|b| *b > 0) && args.payout_bps.windows(2).all(|w| w[0] >= w[1]), ArenaError::BadPayout);
            require!(args.payout_bps.iter().map(|b| *b as u32).sum::<u32>() == 10_000, ArenaError::BadPayout);
        }
        let r = &mut ctx.accounts.room;
        r.creator = ctx.accounts.creator.key();
        r.mint = ctx.accounts.mint.key();
        r.id = args.id;
        r.entry_fee = args.entry_fee;
        r.max_players = args.max_players;
        r.players = 0;
        r.mode = args.mode;
        r.private = args.private;
        r.start_ts = args.start_ts;
        r.end_ts = args.end_ts;
        r.settle_deadline = args.end_ts.checked_add(args.grace_secs).ok_or(ArenaError::BadTimes)?;
        r.settled = false;
        r.cancelled = false;
        r.payout_bps = args.payout_bps;
        r.winners = Vec::new();
        r.amounts = Vec::new();
        r.results_hash = [0u8; 32];
        r.bump = ctx.bumps.room;
        r.vault_bump = ctx.bumps.vault;
        Ok(())
    }

    /// The host starts the room now instead of waiting for its scheduled time. Needs at least two players;
    /// the rounds keep their length and the time to post a result moves with them.
    pub fn start_now(ctx: Context<StartNow>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let r = &mut ctx.accounts.room;
        require!(!r.cancelled, ArenaError::Cancelled);
        require!(!r.settled && now < r.start_ts, ArenaError::AlreadyStarted);
        require!(r.players >= 2, ArenaError::NotEnoughPlayers);
        let length = r.end_ts - r.start_ts;
        let grace = r.settle_deadline - r.end_ts;
        r.start_ts = now;
        r.end_ts = now.checked_add(length).ok_or(ArenaError::BadTimes)?;
        r.settle_deadline = r.end_ts.checked_add(grace).ok_or(ArenaError::BadTimes)?;
        Ok(())
    }

    /// Pay the entry fee. Private rooms need the resolver's signature on the same transaction.
    pub fn join(ctx: Context<Join>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let r = &mut ctx.accounts.room;
        require!(!r.cancelled, ArenaError::Cancelled);
        require!(now < r.start_ts, ArenaError::AlreadyStarted);
        require!(r.players < r.max_players, ArenaError::Full);
        if r.private {
            let ok = ctx.accounts.resolver.as_ref().map(|s| s.key() == RESOLVER).unwrap_or(false);
            require!(ok, ArenaError::NeedsInvite);
        }
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer { from: ctx.accounts.player_token.to_account_info(), to: ctx.accounts.vault.to_account_info(), authority: ctx.accounts.player.to_account_info() },
            ),
            r.entry_fee,
        )?;
        r.players += 1;
        let e = &mut ctx.accounts.entry;
        e.room = r.key();
        e.player = ctx.accounts.player.key();
        e.claimed = false;
        e.payer = ctx.accounts.payer.key();
        e.bump = ctx.bumps.entry;
        Ok(())
    }

    /// Leave before the start: the entry comes back.
    pub fn leave(ctx: Context<Leave>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(now < ctx.accounts.room.start_ts || ctx.accounts.room.cancelled, ArenaError::AlreadyStarted);
        // an entry already refunded (cancelled room) can't be paid out a second time by leaving
        require!(!ctx.accounts.entry.claimed, ArenaError::AlreadyClaimed);
        let fee = ctx.accounts.room.entry_fee;
        pay(&ctx.accounts.room, &ctx.accounts.vault, &ctx.accounts.player_token, &ctx.accounts.token_program, fee)?;
        ctx.accounts.room.players -= 1;
        Ok(())
    }

    /// The resolver names the winners once the room has ended, best place first. With a payout table it must name
    /// exactly as many as there are paid places (or players, if fewer); the amounts follow from the table, so the
    /// resolver chooses the order only. Each winner's entry account is passed in the remaining accounts, in the same
    /// order, so only real players of this room can be named.
    pub fn settle<'info>(ctx: Context<'info, Settle<'info>>, winners: Vec<Pubkey>, results_hash: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let room_key = ctx.accounts.room.key();
        let r = &mut ctx.accounts.room;
        require!(!r.settled && !r.cancelled, ArenaError::AlreadySettled);
        require!(now >= r.end_ts, ArenaError::NotEnded);
        require!(now < r.settle_deadline, ArenaError::PastDeadline);
        require!(r.players >= 2, ArenaError::NotEnoughPlayers);
        require!(!winners.is_empty() && winners.len() <= MAX_WINNERS, ArenaError::BadArgs);
        require!(ctx.remaining_accounts.len() == winners.len(), ArenaError::BadArgs);
        for (i, w) in winners.iter().enumerate() {
            require!(!winners[..i].contains(w), ArenaError::BadArgs);
            let acc = &ctx.remaining_accounts[i];
            let (pda, _) = Pubkey::find_program_address(&[b"entry", room_key.as_ref(), w.as_ref()], &crate::ID);
            require_keys_eq!(acc.key(), pda, ArenaError::NotAPlayer);
            require_keys_eq!(*acc.owner, crate::ID, ArenaError::NotAPlayer);
            let e = Entry::try_deserialize(&mut &acc.data.borrow()[..])?;
            require_keys_eq!(e.player, *w, ArenaError::NotAPlayer);
        }
        let pot = ctx.accounts.vault.amount as u128;
        let n = winners.len();
        let mut amounts: Vec<u64> = if r.payout_bps.is_empty() {
            vec![(pot / n as u128) as u64; n]
        } else {
            let places = r.payout_bps.len().min(r.players as usize);
            require!(n == places, ArenaError::BadArgs);
            // fewer players than places: the table is cut and scaled back up to 100%
            let total: u128 = r.payout_bps[..n].iter().map(|b| *b as u128).sum();
            r.payout_bps[..n].iter().map(|b| (pot * *b as u128 / total) as u64).collect()
        };
        // rounding dust goes to first place
        let paid: u128 = amounts.iter().map(|a| *a as u128).sum();
        amounts[0] += (pot - paid) as u64;
        r.amounts = amounts;
        r.winners = winners;
        r.results_hash = results_hash;
        r.settled = true;
        Ok(())
    }

    /// The resolver calls the room off (for example a market it depended on was voided): refunds open.
    pub fn cancel(ctx: Context<Cancel>) -> Result<()> {
        let r = &mut ctx.accounts.room;
        require!(!r.settled, ArenaError::AlreadySettled);
        r.cancelled = true;
        Ok(())
    }

    /// A winner takes their share.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let r = &ctx.accounts.room;
        require!(r.settled, ArenaError::NotSettled);
        let place = r.winners.iter().position(|w| *w == ctx.accounts.player.key()).ok_or(ArenaError::NotAWinner)?;
        require!(!ctx.accounts.entry.claimed, ArenaError::AlreadyClaimed);
        let share = r.amounts[place];
        pay(&ctx.accounts.room, &ctx.accounts.vault, &ctx.accounts.player_token, &ctx.accounts.token_program, share)?;
        ctx.accounts.entry.claimed = true;
        Ok(())
    }

    /// Every player takes their entry back when the room was cancelled, never got two players, or the resolver missed
    /// its deadline.
    pub fn refund(ctx: Context<Claim>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let r = &ctx.accounts.room;
        let open = r.cancelled || (!r.settled && now >= r.settle_deadline) || (!r.settled && now >= r.start_ts && r.players < 2);
        require!(open, ArenaError::NoRefund);
        require!(!ctx.accounts.entry.claimed, ArenaError::AlreadyClaimed);
        let fee = r.entry_fee;
        pay(&ctx.accounts.room, &ctx.accounts.vault, &ctx.accounts.player_token, &ctx.accounts.token_program, fee)?;
        ctx.accounts.entry.claimed = true;
        Ok(())
    }
}

/// move `amount` from the room's vault, signed by the room
fn pay<'info>(room: &Account<'info, Room>, vault: &Account<'info, TokenAccount>, to: &Account<'info, TokenAccount>, tp: &Program<'info, Token>, amount: u64) -> Result<()> {
    let id = room.id.to_le_bytes();
    let seeds: &[&[u8]] = &[b"room", room.creator.as_ref(), &id, &[room.bump]];
    token::transfer(
        CpiContext::new_with_signer(tp.key(), Transfer { from: vault.to_account_info(), to: to.to_account_info(), authority: room.to_account_info() }, &[seeds]),
        amount,
    )
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct RoomArgs {
    pub id: u64,
    pub entry_fee: u64,
    pub max_players: u16,
    /// 0 = trading (Phoenix perps), 1 = picks (Polymarket outcomes)
    pub mode: u8,
    pub private: bool,
    pub start_ts: i64,
    pub end_ts: i64,
    pub grace_secs: i64,
    /// share of the pot by place in basis points (5000, 3000, 2000 = 50/30/20); empty = split evenly among the winners
    pub payout_bps: Vec<u16>,
}

#[account]
#[derive(InitSpace)]
pub struct Room {
    pub creator: Pubkey,
    pub mint: Pubkey,
    pub id: u64,
    pub entry_fee: u64,
    pub max_players: u16,
    pub players: u16,
    pub mode: u8,
    pub private: bool,
    pub start_ts: i64,
    pub end_ts: i64,
    pub settle_deadline: i64,
    pub settled: bool,
    pub cancelled: bool,
    #[max_len(10)]
    pub payout_bps: Vec<u16>,
    /// best place first
    #[max_len(16)]
    pub winners: Vec<Pubkey>,
    /// what each winner takes, same order
    #[max_len(16)]
    pub amounts: Vec<u64>,
    pub results_hash: [u8; 32],
    pub bump: u8,
    pub vault_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Entry {
    pub room: Pubkey,
    pub player: Pubkey,
    pub claimed: bool,
    /// who paid this account's rent: gets it back when the player leaves
    pub payer: Pubkey,
    pub bump: u8,
}

#[derive(Accounts)]
#[instruction(args: RoomArgs)]
pub struct CreateRoom<'info> {
    /// pays rent and fees (the arena sponsors it, so players need no SOL)
    #[account(mut)]
    pub payer: Signer<'info>,
    pub creator: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(init, payer = payer, space = 8 + Room::INIT_SPACE, seeds = [b"room", creator.key().as_ref(), &args.id.to_le_bytes()], bump)]
    pub room: Account<'info, Room>,
    #[account(init, payer = payer, seeds = [b"vault", room.key().as_ref()], bump, token::mint = mint, token::authority = room)]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct StartNow<'info> {
    pub creator: Signer<'info>,
    #[account(mut, has_one = creator)]
    pub room: Account<'info, Room>,
}

#[derive(Accounts)]
pub struct Join<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub player: Signer<'info>,
    #[account(mut)]
    pub room: Account<'info, Room>,
    #[account(mut, seeds = [b"vault", room.key().as_ref()], bump = room.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = room.mint, token::authority = player)]
    pub player_token: Account<'info, TokenAccount>,
    #[account(init, payer = payer, space = 8 + Entry::INIT_SPACE, seeds = [b"entry", room.key().as_ref(), player.key().as_ref()], bump)]
    pub entry: Account<'info, Entry>,
    /// present (and signing) only for private rooms
    pub resolver: Option<Signer<'info>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Leave<'info> {
    pub player: Signer<'info>,
    /// CHECK: receives the entry's rent; must be whoever paid it
    #[account(mut, address = entry.payer)]
    pub payer: UncheckedAccount<'info>,
    #[account(mut)]
    pub room: Account<'info, Room>,
    #[account(mut, seeds = [b"vault", room.key().as_ref()], bump = room.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = room.mint)]
    pub player_token: Account<'info, TokenAccount>,
    #[account(mut, close = payer, seeds = [b"entry", room.key().as_ref(), player.key().as_ref()], bump = entry.bump, has_one = player)]
    pub entry: Account<'info, Entry>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(address = RESOLVER @ ArenaError::NotResolver)]
    pub resolver: Signer<'info>,
    #[account(mut)]
    pub room: Account<'info, Room>,
    #[account(seeds = [b"vault", room.key().as_ref()], bump = room.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
}

#[derive(Accounts)]
pub struct Cancel<'info> {
    #[account(address = RESOLVER @ ArenaError::NotResolver)]
    pub resolver: Signer<'info>,
    #[account(mut)]
    pub room: Account<'info, Room>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    pub player: Signer<'info>,
    pub room: Account<'info, Room>,
    #[account(mut, seeds = [b"vault", room.key().as_ref()], bump = room.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = room.mint, token::authority = player)]
    pub player_token: Account<'info, TokenAccount>,
    #[account(mut, seeds = [b"entry", room.key().as_ref(), player.key().as_ref()], bump = entry.bump, has_one = player)]
    pub entry: Account<'info, Entry>,
    pub token_program: Program<'info, Token>,
}

#[error_code]
pub enum ArenaError {
    #[msg("Invalid room settings")]
    BadArgs,
    #[msg("The room must start in the future and end after it starts, with at least 10 minutes to post a result")]
    BadTimes,
    #[msg("This room has already started")]
    AlreadyStarted,
    #[msg("This room is full")]
    Full,
    #[msg("This room is private: join with its password")]
    NeedsInvite,
    #[msg("This room was cancelled")]
    Cancelled,
    #[msg("Only the arena's resolver can do this")]
    NotResolver,
    #[msg("The room has not ended yet")]
    NotEnded,
    #[msg("The deadline to post a result has passed: players can take their entry back")]
    PastDeadline,
    #[msg("The room has already been settled")]
    AlreadySettled,
    #[msg("The room has not been settled yet")]
    NotSettled,
    #[msg("A room needs at least two players")]
    NotEnoughPlayers,
    #[msg("That wallet is not a player in this room")]
    NotAPlayer,
    #[msg("This wallet is not among the winners")]
    NotAWinner,
    #[msg("Already paid out")]
    AlreadyClaimed,
    #[msg("Refunds are not open for this room")]
    NoRefund,
    #[msg("The payout table must go down by place and add up to 100%, with at most 10 places")]
    BadPayout,
}
