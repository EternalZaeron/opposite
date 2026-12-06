//! The money paths of the arena, run in LiteSVM: entries, payouts, refunds, and the things that must be refused.
use {
    anchor_lang::{
        prelude::{Clock, Pubkey},
        solana_program::{instruction::Instruction, system_program},
        AccountDeserialize, InstructionData, ToAccountMetas,
    },
    anchor_spl::token::spl_token,
    arena::{Room, RoomArgs},
    litesvm::LiteSVM,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
};

const FEE: u64 = 10_000_000; // $10 with 6 decimals

struct T {
    svm: LiteSVM,
    sponsor: Keypair,
    resolver: Keypair,
    mint: Pubkey,
}

fn resolver_key() -> Keypair {
    let raw = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../server/.cache/resolver.json")).expect("server/.cache/resolver.json");
    let bytes: Vec<u8> = serde_json::from_str(&raw).unwrap();
    Keypair::try_from(bytes.as_slice()).unwrap()
}

impl T {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(arena::id(), include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/arena.so"))).unwrap();
        let sponsor = Keypair::new();
        svm.airdrop(&sponsor.pubkey(), 100_000_000_000).unwrap();
        let resolver = resolver_key();
        let mint = Keypair::new();
        let mut t = T { svm, sponsor, resolver, mint: mint.pubkey() };
        let rent = t.svm.minimum_balance_for_rent_exemption(82);
        let ixs = vec![
            anchor_lang::solana_program::system_instruction::create_account(&t.sponsor.pubkey(), &mint.pubkey(), rent, 82, &spl_token::ID),
            spl_token::instruction::initialize_mint2(&spl_token::ID, &mint.pubkey(), &t.sponsor.pubkey(), None, 6).unwrap(),
        ];
        let s = t.sponsor.insecure_clone();
        t.send(ixs, &[&s, &mint]).unwrap();
        t
    }
    fn now(&self) -> i64 { self.svm.get_sysvar::<Clock>().unix_timestamp }
    fn warp(&mut self, to: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.unix_timestamp = to;
        self.svm.set_sysvar::<Clock>(&c);
        self.svm.expire_blockhash();
    }
    fn send(&mut self, ixs: Vec<Instruction>, signers: &[&Keypair]) -> Result<(), String> {
        let bh = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(&ixs, Some(&self.sponsor.pubkey()), &bh);
        let mut all: Vec<&Keypair> = vec![&self.sponsor];
        for s in signers { if s.pubkey() != self.sponsor.pubkey() { all.push(s); } }
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &all).map_err(|e| e.to_string())?;
        self.svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?}", e.err))
    }
    /// a player with a funded token account
    fn player(&mut self, amount: u64) -> (Keypair, Pubkey) {
        let p = Keypair::new();
        let acct = Keypair::new();
        let rent = self.svm.minimum_balance_for_rent_exemption(165);
        let ixs = vec![
            anchor_lang::solana_program::system_instruction::create_account(&self.sponsor.pubkey(), &acct.pubkey(), rent, 165, &spl_token::ID),
            spl_token::instruction::initialize_account3(&spl_token::ID, &acct.pubkey(), &self.mint, &p.pubkey()).unwrap(),
            spl_token::instruction::mint_to(&spl_token::ID, &self.mint, &acct.pubkey(), &self.sponsor.pubkey(), &[], amount).unwrap(),
        ];
        let s = self.sponsor.insecure_clone();
        self.send(ixs, &[&s, &acct]).unwrap();
        (p, acct.pubkey())
    }
    fn balance(&self, acct: &Pubkey) -> u64 {
        let a = self.svm.get_account(acct).unwrap();
        u64::from_le_bytes(a.data[64..72].try_into().unwrap())
    }
    fn room_pda(creator: &Pubkey, id: u64) -> Pubkey { Pubkey::find_program_address(&[b"room", creator.as_ref(), &id.to_le_bytes()], &arena::id()).0 }
    fn vault_pda(room: &Pubkey) -> Pubkey { Pubkey::find_program_address(&[b"vault", room.as_ref()], &arena::id()).0 }
    fn entry_pda(room: &Pubkey, p: &Pubkey) -> Pubkey { Pubkey::find_program_address(&[b"entry", room.as_ref(), p.as_ref()], &arena::id()).0 }

    fn create(&mut self, creator: &Keypair, id: u64, private: bool, start_in: i64, len: i64) -> Result<Pubkey, String> { self.create_with(creator, id, private, start_in, len, vec![]) }
    fn create_with(&mut self, creator: &Keypair, id: u64, private: bool, start_in: i64, len: i64, payout_bps: Vec<u16>) -> Result<Pubkey, String> {
        let room = Self::room_pda(&creator.pubkey(), id);
        let now = self.now();
        let ix = Instruction::new_with_bytes(arena::id(),
            &arena::instruction::CreateRoom { args: RoomArgs { id, entry_fee: FEE, max_players: 4, mode: 0, private, start_ts: now + start_in, end_ts: now + start_in + len, grace_secs: 600, payout_bps } }.data(),
            arena::accounts::CreateRoom { payer: self.sponsor.pubkey(), creator: creator.pubkey(), mint: self.mint, room, vault: Self::vault_pda(&room), token_program: spl_token::ID, system_program: system_program::ID }.to_account_metas(None));
        self.send(vec![ix], &[creator]).map(|_| room)
    }
    fn join(&mut self, room: Pubkey, p: &Keypair, acct: Pubkey, with_resolver: bool) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(arena::id(), &arena::instruction::Join {}.data(),
            arena::accounts::Join { payer: self.sponsor.pubkey(), player: p.pubkey(), room, vault: Self::vault_pda(&room), player_token: acct, entry: Self::entry_pda(&room, &p.pubkey()),
                resolver: if with_resolver { Some(self.resolver.pubkey()) } else { None }, token_program: spl_token::ID, system_program: system_program::ID }.to_account_metas(None));
        let r = self.resolver.insecure_clone();
        if with_resolver { self.send(vec![ix], &[p, &r]) } else { self.send(vec![ix], &[p]) }
    }
    fn settle(&mut self, room: Pubkey, winners: &[Pubkey], signer: Option<&Keypair>) -> Result<(), String> {
        let who = signer.map(|k| k.insecure_clone()).unwrap_or_else(|| self.resolver.insecure_clone());
        let mut metas = arena::accounts::Settle { resolver: who.pubkey(), room, vault: Self::vault_pda(&room) }.to_account_metas(None);
        for w in winners { metas.push(anchor_lang::solana_program::instruction::AccountMeta::new_readonly(Self::entry_pda(&room, w), false)); }
        let ix = Instruction::new_with_bytes(arena::id(), &arena::instruction::Settle { winners: winners.to_vec(), results_hash: [7u8; 32] }.data(), metas);
        self.send(vec![ix], &[&who])
    }
    fn payout(&mut self, refund: bool, room: Pubkey, p: &Keypair, acct: Pubkey) -> Result<(), String> {
        let metas = arena::accounts::Claim { player: p.pubkey(), room, vault: Self::vault_pda(&room), player_token: acct, entry: Self::entry_pda(&room, &p.pubkey()), token_program: spl_token::ID }.to_account_metas(None);
        let data = if refund { arena::instruction::Refund {}.data() } else { arena::instruction::Claim {}.data() };
        self.send(vec![Instruction::new_with_bytes(arena::id(), &data, metas)], &[p])
    }
    fn room(&self, room: &Pubkey) -> Room { Room::try_deserialize(&mut &self.svm.get_account(room).unwrap().data[..]).unwrap() }
}

#[test]
fn winners_split_the_pot_and_nobody_else_gets_paid() {
    let mut t = T::new();
    let creator = Keypair::new();
    let room = t.create(&creator, 1, false, 3600, 7200).unwrap();
    let (a, aa) = t.player(50 * 1_000_000);
    let (b, ba) = t.player(50 * 1_000_000);
    let (c, ca) = t.player(50 * 1_000_000);
    for (p, acct) in [(&a, aa), (&b, ba), (&c, ca)] { t.join(room, p, acct, false).unwrap(); }
    assert_eq!(t.balance(&T::vault_pda(&room)), 3 * FEE);
    assert!(t.join(room, &a, aa, false).is_err(), "joined twice");

    // too early to settle, and nobody but the resolver may settle
    assert!(t.settle(room, &[a.pubkey()], None).is_err(), "settled before the end");
    let start = t.room(&room).start_ts;
    let end = t.room(&room).end_ts;
    t.warp(start + 10);
    let (late, la) = t.player(50 * 1_000_000);
    assert!(t.join(room, &late, la, false).is_err(), "joined after the start");
    t.warp(end + 5);
    let imposter = Keypair::new();
    assert!(t.settle(room, &[c.pubkey()], Some(&imposter)).is_err(), "settled by someone else");
    assert!(t.settle(room, &[imposter.pubkey()], None).is_err(), "named a non-player");
    assert!(t.settle(room, &[a.pubkey(), a.pubkey()], None).is_err(), "named a winner twice");
    assert!(t.payout(true, room, &c, ca).is_err(), "refund before the deadline");

    t.settle(room, &[a.pubkey(), b.pubkey()], None).unwrap();
    assert!(t.settle(room, &[c.pubkey()], None).is_err(), "settled twice");
    t.payout(false, room, &a, aa).unwrap();
    assert!(t.payout(false, room, &a, aa).is_err(), "claimed twice");
    assert!(t.payout(false, room, &c, ca).is_err(), "loser claimed");
    t.payout(false, room, &b, ba).unwrap();
    assert_eq!(t.balance(&aa), 50 * 1_000_000 - FEE + 3 * FEE / 2);
    assert_eq!(t.balance(&ba), 50 * 1_000_000 - FEE + 3 * FEE / 2);
    assert_eq!(t.balance(&ca), 50 * 1_000_000 - FEE);
    assert_eq!(t.balance(&T::vault_pda(&room)), 0);
    // settled rooms never refund
    t.warp(end + 10_000);
    assert!(t.payout(true, room, &c, ca).is_err(), "refund after a settlement");
}

#[test]
fn missed_deadline_refunds_everyone() {
    let mut t = T::new();
    let creator = Keypair::new();
    let room = t.create(&creator, 2, false, 3600, 3600).unwrap();
    let (a, aa) = t.player(20 * 1_000_000);
    let (b, ba) = t.player(20 * 1_000_000);
    t.join(room, &a, aa, false).unwrap();
    t.join(room, &b, ba, false).unwrap();
    let dl = t.room(&room).settle_deadline;
    t.warp(dl + 1);
    assert!(t.settle(room, &[a.pubkey()], None).is_err(), "settled after the deadline");
    t.payout(true, room, &a, aa).unwrap();
    t.payout(true, room, &b, ba).unwrap();
    assert!(t.payout(true, room, &a, aa).is_err(), "refunded twice");
    assert_eq!(t.balance(&aa), 20 * 1_000_000);
    assert_eq!(t.balance(&ba), 20 * 1_000_000);
}

#[test]
fn a_room_with_one_player_refunds_at_the_start() {
    let mut t = T::new();
    let creator = Keypair::new();
    let room = t.create(&creator, 3, false, 3600, 3600).unwrap();
    let (a, aa) = t.player(20 * 1_000_000);
    t.join(room, &a, aa, false).unwrap();
    assert!(t.payout(true, room, &a, aa).is_err(), "refund before the start");
    let start = t.room(&room).start_ts;
    t.warp(start + 1);
    t.payout(true, room, &a, aa).unwrap();
    assert_eq!(t.balance(&aa), 20 * 1_000_000);
}

#[test]
fn private_rooms_need_the_resolver() {
    let mut t = T::new();
    let creator = Keypair::new();
    let room = t.create(&creator, 4, true, 3600, 3600).unwrap();
    let (a, aa) = t.player(20 * 1_000_000);
    assert!(t.join(room, &a, aa, false).is_err(), "joined a private room without the resolver");
    t.join(room, &a, aa, true).unwrap();
}

#[test]
fn leaving_before_the_start_returns_the_entry() {
    let mut t = T::new();
    let creator = Keypair::new();
    let room = t.create(&creator, 5, false, 3600, 3600).unwrap();
    let (a, aa) = t.player(20 * 1_000_000);
    t.join(room, &a, aa, false).unwrap();
    let entry = T::entry_pda(&room, &a.pubkey());
    let ix = Instruction::new_with_bytes(arena::id(), &arena::instruction::Leave {}.data(),
        arena::accounts::Leave { player: a.pubkey(), payer: t.sponsor.pubkey(), room, vault: T::vault_pda(&room), player_token: aa, entry, token_program: spl_token::ID }.to_account_metas(None));
    t.send(vec![ix], &[&a]).unwrap();
    assert_eq!(t.balance(&aa), 20 * 1_000_000);
    assert_eq!(t.room(&room).players, 0);
    assert!(t.svm.get_account(&entry).map(|x| x.lamports == 0).unwrap_or(true), "entry not closed");
}

#[test]
fn a_payout_table_pays_by_place() {
    let mut t = T::new();
    let creator = Keypair::new();
    // a table that goes up, or does not add up to 100%, is refused
    assert!(t.create_with(&creator, 10, false, 3600, 3600, vec![3000, 5000, 2000]).is_err(), "rising table");
    assert!(t.create_with(&creator, 11, false, 3600, 3600, vec![5000, 3000]).is_err(), "table under 100%");
    let room = t.create_with(&creator, 12, false, 3600, 3600, vec![5000, 3000, 2000]).unwrap();
    let mut ps = vec![];
    for _ in 0..4 { let (p, acct) = t.player(50 * 1_000_000); t.join(room, &p, acct, false).unwrap(); ps.push((p, acct)); }
    let end = t.room(&room).end_ts;
    t.warp(end + 1);
    // the resolver must name exactly the paid places
    assert!(t.settle(room, &[ps[0].0.pubkey(), ps[1].0.pubkey()], None).is_err(), "named fewer places than paid");
    t.settle(room, &[ps[2].0.pubkey(), ps[0].0.pubkey(), ps[1].0.pubkey()], None).unwrap();
    for i in [2, 0, 1] { let (p, a) = (ps[i].0.insecure_clone(), ps[i].1); t.payout(false, room, &p, a).unwrap(); }
    let base = 50 * 1_000_000 - FEE;
    assert_eq!(t.balance(&ps[2].1), base + 4 * FEE / 2);       // 1st: 50%
    assert_eq!(t.balance(&ps[0].1), base + 4 * FEE * 3 / 10);  // 2nd: 30%
    assert_eq!(t.balance(&ps[1].1), base + 4 * FEE / 5);       // 3rd: 20%
    assert_eq!(t.balance(&ps[3].1), base);
    assert_eq!(t.balance(&T::vault_pda(&room)), 0);
}

#[test]
fn fewer_players_than_places_scales_the_table() {
    let mut t = T::new();
    let creator = Keypair::new();
    let room = t.create_with(&creator, 13, false, 3600, 3600, vec![5000, 3000, 2000]).unwrap();
    let (a, aa) = t.player(50 * 1_000_000);
    let (b, ba) = t.player(50 * 1_000_000);
    t.join(room, &a, aa, false).unwrap();
    t.join(room, &b, ba, false).unwrap();
    let end = t.room(&room).end_ts;
    t.warp(end + 1);
    t.settle(room, &[b.pubkey(), a.pubkey()], None).unwrap();
    t.payout(false, room, &b, ba).unwrap();
    t.payout(false, room, &a, aa).unwrap();
    // 50/30 of a two-player pot becomes 62.5/37.5
    assert_eq!(t.balance(&ba), 50 * 1_000_000 - FEE + 2 * FEE * 5 / 8);
    assert_eq!(t.balance(&aa), 50 * 1_000_000 - FEE + 2 * FEE * 3 / 8);
}

#[test]
fn the_host_starts_the_room_early() {
    let mut t = T::new();
    let creator = Keypair::new();
    let room = t.create(&creator, 20, false, 86_400, 3600).unwrap();
    let start = |t: &mut T, who: &Keypair| {
        let ix = Instruction::new_with_bytes(arena::id(), &arena::instruction::StartNow {}.data(),
            arena::accounts::StartNow { creator: who.pubkey(), room }.to_account_metas(None));
        t.send(vec![ix], &[who])
    };
    let (a, aa) = t.player(20 * 1_000_000);
    t.join(room, &a, aa, false).unwrap();
    assert!(start(&mut t, &creator).is_err(), "started with one player");
    let (b, ba) = t.player(20 * 1_000_000);
    t.join(room, &b, ba, false).unwrap();
    assert!(start(&mut t, &b).is_err(), "a player who is not the host started it");
    t.warp(t.now() + 120);
    start(&mut t, &creator).unwrap();
    let r = t.room(&room);
    assert_eq!(r.start_ts, t.now());
    assert_eq!(r.end_ts, t.now() + 3600);
    assert_eq!(r.settle_deadline, r.end_ts + 600);
    // started: nobody can join or start it again, and it settles after the new end
    let (c, ca) = t.player(20 * 1_000_000);
    assert!(t.join(room, &c, ca, false).is_err(), "joined after the start");
    t.warp(t.now() + 1);
    assert!(start(&mut t, &creator).is_err(), "started twice");
    t.warp(r.end_ts + 1);
    t.settle(room, &[a.pubkey()], None).unwrap();
    t.payout(false, room, &a, aa).unwrap();
    assert_eq!(t.balance(&aa), 20 * 1_000_000 + FEE);
}

#[test]
fn a_cancelled_room_refunds_each_entry_once() {
    let mut t = T::new();
    let creator = Keypair::new();
    let room = t.create(&creator, 30, false, 3600, 3600).unwrap();
    let (a, aa) = t.player(20 * 1_000_000);
    let (b, ba) = t.player(20 * 1_000_000);
    t.join(room, &a, aa, false).unwrap();
    t.join(room, &b, ba, false).unwrap();
    let r = t.resolver.insecure_clone();
    let ix = Instruction::new_with_bytes(arena::id(), &arena::instruction::Cancel {}.data(), arena::accounts::Cancel { resolver: r.pubkey(), room }.to_account_metas(None));
    t.send(vec![ix], &[&r]).unwrap();
    t.payout(true, room, &a, aa).unwrap();
    assert_eq!(t.balance(&aa), 20 * 1_000_000);
    // leaving after the refund must not pay the entry again
    let leave = Instruction::new_with_bytes(arena::id(), &arena::instruction::Leave {}.data(),
        arena::accounts::Leave { player: a.pubkey(), payer: t.sponsor.pubkey(), room, vault: T::vault_pda(&room), player_token: aa, entry: T::entry_pda(&room, &a.pubkey()), token_program: spl_token::ID }.to_account_metas(None));
    t.warp(t.now() + 1);
    assert!(t.send(vec![leave], &[&a]).is_err(), "refunded twice");
    assert_eq!(t.balance(&aa), 20 * 1_000_000);
    assert_eq!(t.balance(&T::vault_pda(&room)), FEE);
}
