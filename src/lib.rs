//! Lastcall: an on-chain, price-ordered liquidation book for perps, on Torna.
//!
//! The problem it removes: a perps keeper today runs an off-chain indexer over every open
//! position to learn who is under water, and is late exactly when it matters. Here a market is
//! two Torna B+ trees (longs, shorts) whose KEY is the position's liquidation price, so the
//! positions a price move endangers sit next to each other at one end of the tree:
//!
//!   longs  : key = u64::MAX - liq_price   -> leftmost = highest liq price = first to go as price FALLS
//!   shorts : key = liq_price              -> leftmost = lowest  liq price = first to go as price RISES
//!
//! A keeper reads that end straight from the accounts and calls `liquidate`. The program walks
//! the leaf chain from the header's leftmost pointer, re-checks every position against the price
//! account, removes the ones that crossed and pays the keeper from the position's own margin.
//! It stops at the first position that has not crossed (the tree is globally sorted), and fails
//! outright if nothing has.
//!
//! Every tree node is its own account and the tree authority is a read-only PDA signer, so two
//! traders whose positions land in different leaves write disjoint accounts: opens and margin
//! updates commit in the same slot. Collateral lives in a per-owner margin PDA for the same
//! reason (no shared vault to serialize on).
//!
//! Units (demo): price = milli-USD per contract, size = micro-contracts, collateral = lamports
//! standing in for milli-USD. liq price is computed HERE from entry/size/collateral, never
//! supplied by the trader.
//!
//! Position key (32B): sort_be(8) | owner[0..16] | nonce_be(8)
//! Position value (64B): owner(32) | size_be(8) | collateral_be(8) | entry_be(8) | margin_bump(1) | side(1) | pad(6)

use solana_program::{
    account_info::AccountInfo, clock::Clock, entrypoint, entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction}, msg, program::{invoke, invoke_signed, set_return_data},
    program_error::ProgramError, pubkey::Pubkey, rent::Rent, sysvar::Sysvar,
};

const INIT: u8 = 0;
const OPEN: u8 = 1;
const UPDATE: u8 = 2;
const CLOSE: u8 = 3;
const SET_PRICE: u8 = 4;
const LIQUIDATE: u8 = 5;
const SWEEP_INSURANCE: u8 = 6;

const LONG: u8 = 0;
const SHORT: u8 = 1;
const MAXK: usize = 8;
const VALUE_SIZE: usize = 64;
const SIZE_SCALE: u128 = 1_000_000; // size is in micro-contracts

// custom errors
const E_PRICE_MOVED: u32 = 6000;     // entry_price in the instruction != the price account
const E_UNHEALTHY: u32 = 6001;       // the position would be liquidatable the moment it exists
const E_NOTHING_TO_LIQUIDATE: u32 = 6002; // no position at the front has crossed the price
const E_BAD_LEVERAGE: u32 = 6003;    // liq price out of range (under 1x, or absurd)
const E_NOT_OWNER: u32 = 6004;

// market config PDA [b"lc", market_id]
const CFG_MAGIC: u32 = 0x314c_434c; // "LCL1"
const CFG_SIZE: usize = 180;
const C_BOOK_BUMP: usize = 5;
const C_PRICE_BUMP: usize = 6;
const C_INS_BUMP: usize = 7;
const C_ADMIN: usize = 8;
const C_ORACLE: usize = 40;
const C_TORNA: usize = 72;
const C_LONG: usize = 104;
const C_SHORT: usize = 136;
const C_MMR: usize = 168;
const C_REWARD: usize = 170;
const C_MARKET: usize = 172;
// price PDA [b"price", market_id]: price u64 | slot u64 | seq u64
const PRICE_SIZE: usize = 24;
// insurance PDA [b"ins", market_id]: liquidations u64 | rewards_paid u64 | collected u64
const INS_SIZE: usize = 24;

// torna header / node layout (mirrors abi.md; same constants as the reference orderbook)
const TORNA_MAGIC: u32 = 0x3454_4254;
const TORNA_VERSION: u16 = 4;
const H_VERSION: usize = 4;
const H_FLAGS: usize = 6;
const H_VALUE_SIZE: usize = 46;
const H_FANOUT: usize = 48;
const H_ROOT: usize = 54;
const H_HEIGHT: usize = 62;
const H_LEFTMOST: usize = 66;
const H_AUTHORITY: usize = 90;
const H_TREE_UID: usize = 122;
const NODE_HDR: usize = 44;
const N_KEY_COUNT: usize = 2;
const N_NODE_IDX: usize = 12;
const N_NEXT_LEAF: usize = 20;
const N_TREE_UID: usize = 28;

entrypoint!(process);

fn process(pid: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.is_empty() { return Err(ProgramError::InvalidInstructionData); }
    match data[0] {
        INIT => init(pid, accounts, data),
        OPEN => open(pid, accounts, data),
        UPDATE => update(pid, accounts, data),
        CLOSE => close(pid, accounts, data),
        SET_PRICE => set_price(pid, accounts, data),
        LIQUIDATE => liquidate(pid, accounts, data),
        SWEEP_INSURANCE => sweep_insurance(pid, accounts, data),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// ---------------------------------------------------------------- small helpers

fn rd_u64(d: &[u8], o: usize) -> u64 { u64::from_le_bytes(d[o..o + 8].try_into().unwrap()) }
fn rd_u16(d: &[u8], o: usize) -> u16 { u16::from_le_bytes(d[o..o + 2].try_into().unwrap()) }
fn be_u64(d: &[u8], o: usize) -> u64 { u64::from_be_bytes(d[o..o + 8].try_into().unwrap()) }
fn custom(e: u32) -> ProgramError { ProgramError::Custom(e) }

/// The risk engine, in one function. A position is liquidated when its equity falls to the
/// maintenance margin (mmr of entry notional):
///   long : liq = entry * (1 + mmr) - collateral / size
///   short: liq = entry * (1 - mmr) + collateral / size
/// Integer math, each division floored on its own; the TS client mirrors it exactly.
fn liq_price(side: u8, entry: u64, size: u64, collateral: u64, mmr_bps: u16) -> Result<u64, ProgramError> {
    if size == 0 || collateral == 0 || entry == 0 { return Err(ProgramError::InvalidArgument); }
    let e = entry as u128;
    let maint = e * mmr_bps as u128 / 10_000;
    let cushion = collateral as u128 * SIZE_SCALE / size as u128; // price distance the margin covers
    let liq = if side == LONG {
        (e + maint).checked_sub(cushion).ok_or(custom(E_BAD_LEVERAGE))?
    } else {
        e - maint + cushion
    };
    if liq == 0 || liq >= (u64::MAX / 2) as u128 { return Err(custom(E_BAD_LEVERAGE)); }
    Ok(liq as u64)
}

/// Would `price` liquidate a position whose liquidation price is `liq`?
fn crossed(side: u8, price: u64, liq: u64) -> bool {
    if side == LONG { price <= liq } else { price >= liq }
}

fn sort_of(side: u8, liq: u64) -> u64 { if side == LONG { u64::MAX - liq } else { liq } }

fn pos_key(side: u8, liq: u64, owner16: &[u8], nonce_be: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 32];
    k[0..8].copy_from_slice(&sort_of(side, liq).to_be_bytes());
    k[8..24].copy_from_slice(owner16);
    k[24..32].copy_from_slice(nonce_be);
    k
}
fn liq_of_key(side: u8, key: &[u8]) -> u64 { sort_of(side, be_u64(key, 0)) } // sort_of is its own inverse

struct Pos { owner: [u8; 32], size: u64, collateral: u64, entry: u64, margin_bump: u8 }

fn pos_value(owner: &[u8; 32], size: u64, collateral: u64, entry: u64, margin_bump: u8, side: u8) -> [u8; VALUE_SIZE] {
    let mut v = [0u8; VALUE_SIZE];
    v[0..32].copy_from_slice(owner);
    v[32..40].copy_from_slice(&size.to_be_bytes());
    v[40..48].copy_from_slice(&collateral.to_be_bytes());
    v[48..56].copy_from_slice(&entry.to_be_bytes());
    v[56] = margin_bump;
    v[57] = side;
    v
}
fn read_pos(v: &[u8]) -> Pos {
    Pos {
        owner: v[0..32].try_into().unwrap(),
        size: be_u64(v, 32), collateral: be_u64(v, 40), entry: be_u64(v, 48), margin_bump: v[56],
    }
}

// ---------------------------------------------------------------- config / price accounts

struct Cfg {
    book_bump: u8, price_bump: u8, ins_bump: u8,
    admin: [u8; 32], oracle: [u8; 32], torna: [u8; 32], long_header: [u8; 32], short_header: [u8; 32],
    mmr_bps: u16, reward_bps: u16,
}

/// Read + authenticate the market config: program-owned, right magic, and the canonical
/// [b"lc", market_id] PDA (re-derived from its own stored bump).
fn read_cfg(cfg: &AccountInfo, program_id: &Pubkey, market_id: u64) -> Result<Cfg, ProgramError> {
    if cfg.owner != program_id { return Err(ProgramError::IncorrectProgramId); }
    let d = cfg.try_borrow_data()?;
    if d.len() < CFG_SIZE || u32::from_le_bytes(d[0..4].try_into().unwrap()) != CFG_MAGIC {
        return Err(ProgramError::InvalidAccountData);
    }
    let mid = market_id.to_le_bytes();
    let derived = Pubkey::create_program_address(&[b"lc", &mid, &[d[4]]], program_id)
        .map_err(|_| ProgramError::InvalidArgument)?;
    if derived != *cfg.key || rd_u64(&d, C_MARKET) != market_id { return Err(ProgramError::InvalidArgument); }
    Ok(Cfg {
        book_bump: d[C_BOOK_BUMP], price_bump: d[C_PRICE_BUMP], ins_bump: d[C_INS_BUMP],
        admin: d[C_ADMIN..C_ADMIN + 32].try_into().unwrap(),
        oracle: d[C_ORACLE..C_ORACLE + 32].try_into().unwrap(),
        torna: d[C_TORNA..C_TORNA + 32].try_into().unwrap(),
        long_header: d[C_LONG..C_LONG + 32].try_into().unwrap(),
        short_header: d[C_SHORT..C_SHORT + 32].try_into().unwrap(),
        mmr_bps: rd_u16(&d, C_MMR), reward_bps: rd_u16(&d, C_REWARD),
    })
}

/// The side's tree must be the one bound in the config (program + header). This is what stops
/// a keeper from "liquidating" a fake tree while draining real margin accounts.
fn check_tree(cfg: &Cfg, torna: &AccountInfo, header: &AccountInfo, side: u8) -> ProgramResult {
    if side != LONG && side != SHORT { return Err(ProgramError::InvalidInstructionData); }
    if torna.key.to_bytes() != cfg.torna { return Err(ProgramError::IncorrectProgramId); }
    let want = if side == LONG { cfg.long_header } else { cfg.short_header };
    if header.key.to_bytes() != want || header.owner != torna.key { return Err(ProgramError::InvalidArgument); }
    Ok(())
}

fn check_pda(acct: &AccountInfo, program_id: &Pubkey, seeds: &[&[u8]]) -> ProgramResult {
    let derived = Pubkey::create_program_address(seeds, program_id).map_err(|_| ProgramError::InvalidArgument)?;
    if derived != *acct.key || acct.owner != program_id { return Err(ProgramError::InvalidArgument); }
    Ok(())
}

/// The mark price, from the market's bound price account.
fn read_price(price: &AccountInfo, program_id: &Pubkey, market_id: u64, cfg: &Cfg) -> Result<u64, ProgramError> {
    check_pda(price, program_id, &[b"price", &market_id.to_le_bytes(), &[cfg.price_bump]])?;
    let d = price.try_borrow_data()?;
    if d.len() < PRICE_SIZE { return Err(ProgramError::InvalidAccountData); }
    Ok(rd_u64(&d, 0))
}

// ---------------------------------------------------------------- system program plumbing

fn create_pda<'a>(
    payer: &AccountInfo<'a>, pda: &AccountInfo<'a>, system: &AccountInfo<'a>,
    lamports: u64, space: usize, program_id: &Pubkey, seeds: &[&[u8]],
) -> ProgramResult {
    if *system.key != Pubkey::default() { return Err(ProgramError::IncorrectProgramId); }
    let mut d = vec![0u8; 4]; // CreateAccount
    d.extend_from_slice(&lamports.to_le_bytes());
    d.extend_from_slice(&(space as u64).to_le_bytes());
    d.extend_from_slice(program_id.as_ref());
    let ix = Instruction {
        program_id: Pubkey::default(),
        accounts: vec![AccountMeta::new(*payer.key, true), AccountMeta::new(*pda.key, true)],
        data: d,
    };
    invoke_signed(&ix, &[payer.clone(), pda.clone(), system.clone()], &[seeds])
}

fn sys_transfer<'a>(from: &AccountInfo<'a>, to: &AccountInfo<'a>, system: &AccountInfo<'a>, lamports: u64) -> ProgramResult {
    if *system.key != Pubkey::default() { return Err(ProgramError::IncorrectProgramId); }
    let mut d = vec![2u8, 0, 0, 0]; // Transfer
    d.extend_from_slice(&lamports.to_le_bytes());
    let ix = Instruction {
        program_id: Pubkey::default(),
        accounts: vec![AccountMeta::new(*from.key, true), AccountMeta::new(*to.key, false)],
        data: d,
    };
    invoke(&ix, &[from.clone(), to.clone(), system.clone()])
}

/// Move lamports out of an account this program owns. Call only AFTER the last CPI of the
/// instruction (a CPI re-checks balances over the accounts it was handed).
fn pay(from: &AccountInfo, to: &AccountInfo, lamports: u64) -> ProgramResult {
    if lamports == 0 || from.key == to.key { return Ok(()); }
    let mut f = from.try_borrow_mut_lamports()?;
    let mut t = to.try_borrow_mut_lamports()?;
    **f = f.checked_sub(lamports).ok_or(ProgramError::InsufficientFunds)?;
    **t = t.checked_add(lamports).ok_or(ProgramError::ArithmeticOverflow)?;
    Ok(())
}

// ---------------------------------------------------------------- reading the tree

/// Find `key` in a leaf of the bound tree and decode its position.
fn pos_in_leaf(torna: &AccountInfo, header: &AccountInfo, leaf: &AccountInfo, key: &[u8; 32]) -> Result<Pos, ProgramError> {
    if leaf.owner != torna.key { return Err(ProgramError::IllegalOwner); }
    let hd = header.try_borrow_data()?;
    if hd.len() < H_TREE_UID + 16 { return Err(ProgramError::InvalidAccountData); }
    let fanout = rd_u16(&hd, H_FANOUT) as usize;
    let vs = rd_u16(&hd, H_VALUE_SIZE) as usize;
    if vs != VALUE_SIZE { return Err(ProgramError::InvalidAccountData); }
    let ld = leaf.try_borrow_data()?;
    if ld.len() < NODE_HDR { return Err(ProgramError::InvalidAccountData); }
    if ld[0] != 1 || ld[N_TREE_UID..N_TREE_UID + 16] != hd[H_TREE_UID..H_TREE_UID + 16] {
        return Err(ProgramError::InvalidArgument); // not a leaf of THIS tree
    }
    let cnt = rd_u16(&ld, N_KEY_COUNT) as usize;
    let voff = NODE_HDR + (fanout + 1) * 32;
    if ld.len() < voff + cnt * vs { return Err(ProgramError::InvalidAccountData); }
    for i in 0..cnt {
        if &ld[NODE_HDR + i * 32..NODE_HDR + i * 32 + 32] == key {
            return Ok(read_pos(&ld[voff + i * vs..voff + i * vs + vs]));
        }
    }
    Err(ProgramError::InvalidArgument)
}

// ---------------------------------------------------------------- Init

/// Init: bind two clean Torna trees to a new market and create its config, price and
/// insurance accounts.
/// data: [0][market_id u64][mmr_bps u16][reward_bps u16][price u64]
/// accounts: [admin(s,w), cfg(w), price(w), ins(w), book_pda, oracle, torna, long_header,
///            short_header, long_root, short_root, system]
fn init(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 21 { return Err(ProgramError::InvalidInstructionData); }
    if accounts.len() < 12 { return Err(ProgramError::NotEnoughAccountKeys); }
    let market_id = rd_u64(data, 1);
    let mmr_bps = rd_u16(data, 9);
    let reward_bps = rd_u16(data, 11);
    let price0 = rd_u64(data, 13);
    if mmr_bps == 0 || mmr_bps >= 5_000 || reward_bps > 10_000 || price0 == 0 {
        return Err(ProgramError::InvalidArgument);
    }
    let (admin, cfg, price, ins, book) = (&accounts[0], &accounts[1], &accounts[2], &accounts[3], &accounts[4]);
    let (oracle, torna, long_header, short_header) = (&accounts[5], &accounts[6], &accounts[7], &accounts[8]);
    let (long_root, short_root, system) = (&accounts[9], &accounts[10], &accounts[11]);
    if !admin.is_signer { return Err(ProgramError::MissingRequiredSignature); }
    if long_header.key == short_header.key { return Err(ProgramError::InvalidArgument); }
    let mid = market_id.to_le_bytes();

    // canonical PDAs only
    let (cfg_pda, cfg_bump) = Pubkey::find_program_address(&[b"lc", &mid], program_id);
    let (price_pda, price_bump) = Pubkey::find_program_address(&[b"price", &mid], program_id);
    let (ins_pda, ins_bump) = Pubkey::find_program_address(&[b"ins", &mid], program_id);
    let (book_pda, book_bump) = Pubkey::find_program_address(&[b"book", &mid], program_id);
    if cfg_pda != *cfg.key || price_pda != *price.key || ins_pda != *ins.key || book_pda != *book.key {
        return Err(ProgramError::InvalidArgument);
    }

    // Each header must be a genuine Torna header that ONLY the book PDA can write (not open,
    // authority == book PDA, value_size == 64) and must start clean: at most one root leaf
    // holding only 0-size sentinels. Otherwise someone could pre-seed positions backed by no
    // margin and have a keeper collect rewards out of other people's margin accounts.
    for (h, root_leaf) in [(long_header, long_root), (short_header, short_root)] {
        if h.owner != torna.key { return Err(ProgramError::IncorrectProgramId); }
        let hd = h.try_borrow_data()?;
        if hd.len() < H_TREE_UID + 16 { return Err(ProgramError::InvalidArgument); }
        if u32::from_le_bytes(hd[0..4].try_into().unwrap()) != TORNA_MAGIC { return Err(ProgramError::InvalidArgument); }
        if rd_u16(&hd, H_VERSION) != TORNA_VERSION { return Err(ProgramError::InvalidArgument); }
        if rd_u16(&hd, H_FLAGS) & 1 != 0 { return Err(ProgramError::InvalidArgument); }
        if hd[H_AUTHORITY..H_AUTHORITY + 32] != book.key.to_bytes() { return Err(ProgramError::InvalidArgument); }
        if rd_u16(&hd, H_VALUE_SIZE) as usize != VALUE_SIZE { return Err(ProgramError::InvalidArgument); }
        let fanout = rd_u16(&hd, H_FANOUT) as usize;
        let height = u32::from_le_bytes(hd[H_HEIGHT..H_HEIGHT + 4].try_into().unwrap());
        if height > 1 { return Err(ProgramError::InvalidArgument); }
        if height == 1 {
            if root_leaf.owner != torna.key { return Err(ProgramError::IncorrectProgramId); }
            let rld = root_leaf.try_borrow_data()?;
            if rld.len() < NODE_HDR { return Err(ProgramError::InvalidArgument); }
            if rd_u64(&rld, N_NODE_IDX) != rd_u64(&hd, H_ROOT) { return Err(ProgramError::InvalidArgument); }
            if rld[N_TREE_UID..N_TREE_UID + 16] != hd[H_TREE_UID..H_TREE_UID + 16] { return Err(ProgramError::InvalidArgument); }
            let voff = NODE_HDR + (fanout + 1) * 32;
            let cnt = rd_u16(&rld, N_KEY_COUNT) as usize;
            if rld.len() < voff + cnt * VALUE_SIZE { return Err(ProgramError::InvalidArgument); }
            for i in 0..cnt {
                if be_u64(&rld, voff + i * VALUE_SIZE + 32) != 0 { return Err(ProgramError::InvalidArgument); }
            }
        }
    }

    let rent = Rent::get()?;
    create_pda(admin, cfg, system, rent.minimum_balance(CFG_SIZE), CFG_SIZE, program_id, &[b"lc", &mid, &[cfg_bump]])?;
    create_pda(admin, price, system, rent.minimum_balance(PRICE_SIZE), PRICE_SIZE, program_id, &[b"price", &mid, &[price_bump]])?;
    create_pda(admin, ins, system, rent.minimum_balance(INS_SIZE), INS_SIZE, program_id, &[b"ins", &mid, &[ins_bump]])?;

    {
        let mut d = cfg.try_borrow_mut_data()?;
        d[0..4].copy_from_slice(&CFG_MAGIC.to_le_bytes());
        d[4] = cfg_bump;
        d[C_BOOK_BUMP] = book_bump;
        d[C_PRICE_BUMP] = price_bump;
        d[C_INS_BUMP] = ins_bump;
        d[C_ADMIN..C_ADMIN + 32].copy_from_slice(admin.key.as_ref());
        d[C_ORACLE..C_ORACLE + 32].copy_from_slice(oracle.key.as_ref());
        d[C_TORNA..C_TORNA + 32].copy_from_slice(torna.key.as_ref());
        d[C_LONG..C_LONG + 32].copy_from_slice(long_header.key.as_ref());
        d[C_SHORT..C_SHORT + 32].copy_from_slice(short_header.key.as_ref());
        d[C_MMR..C_MMR + 2].copy_from_slice(&mmr_bps.to_le_bytes());
        d[C_REWARD..C_REWARD + 2].copy_from_slice(&reward_bps.to_le_bytes());
        d[C_MARKET..C_MARKET + 8].copy_from_slice(&mid);
    }
    let mut pd = price.try_borrow_mut_data()?;
    pd[0..8].copy_from_slice(&price0.to_le_bytes());
    pd[8..16].copy_from_slice(&Clock::get()?.slot.to_le_bytes());
    Ok(())
}

// ---------------------------------------------------------------- Open

/// OpenPosition: escrow collateral into the owner's margin PDA and insert the position into
/// the side's tree at its liquidation price.
/// data: [1][side][market_id u64][size u64][collateral u64][nonce u64][entry_price u64][cold u8]
///       cold only: [path_len u8][spare_count u8][rent_node u64][spare_bumps * spare_count]
/// accounts (hot):  [owner(s,w), cfg, price, book_pda, torna, header, margin(w), system, path(leaf w)]
/// accounts (cold): [owner(s,w), cfg, price, book_pda, torna, header(w), margin(w), system,
///                   alloc(w), path(w)..., spares(w)...]
/// Hot = Torna InsertFast: only the leaf is written, so opens into different leaves are
/// parallel. Cold = the leaf is full and must split; the owner pays the new node's rent.
fn open(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 43 { return Err(ProgramError::InvalidInstructionData); }
    if accounts.len() < 9 { return Err(ProgramError::NotEnoughAccountKeys); }
    let side = data[1];
    let market_id = rd_u64(data, 2);
    let size = rd_u64(data, 10);
    let collateral = rd_u64(data, 18);
    let nonce = rd_u64(data, 26);
    let entry = rd_u64(data, 34);
    let cold = data[42] != 0;
    let (owner, book, torna, header, margin, system) =
        (&accounts[0], &accounts[3], &accounts[4], &accounts[5], &accounts[6], &accounts[7]);
    if !owner.is_signer { return Err(ProgramError::MissingRequiredSignature); }

    let cfg = read_cfg(&accounts[1], program_id, market_id)?;
    check_tree(&cfg, torna, header, side)?;
    let price = read_price(&accounts[2], program_id, market_id, &cfg)?;
    if entry != price { return Err(custom(E_PRICE_MOVED)); }

    // the risk engine decides where in the tree this position lives
    let liq = liq_price(side, entry, size, collateral, cfg.mmr_bps)?;
    if crossed(side, price, liq) { return Err(custom(E_UNHEALTHY)); }

    // escrow into the owner's margin PDA (created on first use)
    let mid = market_id.to_le_bytes();
    let (margin_pda, margin_bump) = Pubkey::find_program_address(&[b"margin", &mid, owner.key.as_ref()], program_id);
    if margin_pda != *margin.key { return Err(ProgramError::InvalidArgument); }
    if margin.owner == program_id {
        sys_transfer(owner, margin, system, collateral)?;
    } else {
        let lamports = Rent::get()?.minimum_balance(0).checked_add(collateral).ok_or(ProgramError::ArithmeticOverflow)?;
        create_pda(owner, margin, system, lamports, 0, program_id, &[b"margin", &mid, owner.key.as_ref(), &[margin_bump]])?;
    }

    let owner_bytes = owner.key.to_bytes();
    let key = pos_key(side, liq, &owner_bytes[0..16], &nonce.to_be_bytes());
    let value = pos_value(&owner_bytes, size, collateral, entry, margin_bump, side);
    let seeds: &[&[u8]] = &[b"book", &mid, &[cfg.book_bump]];
    if !cold {
        return torna_cpi::insert_fast(torna, book, header, &accounts[8..], &key, &value, &[seeds]);
    }
    if data.len() < 53 { return Err(ProgramError::InvalidInstructionData); }
    let path_len = data[43] as usize;
    let spare_count = data[44] as usize;
    let rent_node = rd_u64(data, 45);
    if data.len() < 53 + spare_count { return Err(ProgramError::InvalidInstructionData); }
    if accounts.len() < 9 + path_len + spare_count { return Err(ProgramError::NotEnoughAccountKeys); }
    let path = &accounts[9..9 + path_len];
    let spares = &accounts[9 + path_len..9 + path_len + spare_count];
    torna_cpi::insert_cold(torna, book, header, owner, &accounts[8], system, path, spares,
        &key, &value, rent_node, &data[53..53 + spare_count], &[seeds])
}

// ---------------------------------------------------------------- Update

/// UpdatePosition: add or remove collateral. The liquidation price moves, so the position is
/// re-keyed: removed from its old place in the tree and inserted at the new one.
/// data: [2][side][market_id u64][key 32][add u64][remove u64][height u8]
///       cold only: [1][spare_count u8][rent_node u64][spare_bumps * spare_count]
/// accounts: [owner(s,w), cfg, price, book_pda, torna, header, margin(w), system,
///            old_path(height, leaf w), new_path(height, leaf w)]
///   cold:   header(w), new_path all writable, then [alloc(w), spares(w)...]
fn update(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 59 { return Err(ProgramError::InvalidInstructionData); }
    let side = data[1];
    let market_id = rd_u64(data, 2);
    let key: [u8; 32] = data[10..42].try_into().unwrap();
    let add = rd_u64(data, 42);
    let remove = rd_u64(data, 50);
    let height = data[58] as usize;
    if height == 0 || accounts.len() < 8 + 2 * height { return Err(ProgramError::NotEnoughAccountKeys); }
    let (owner, book, torna, header, margin, system) =
        (&accounts[0], &accounts[3], &accounts[4], &accounts[5], &accounts[6], &accounts[7]);
    if !owner.is_signer { return Err(ProgramError::MissingRequiredSignature); }
    let old_path = &accounts[8..8 + height];
    let new_path = &accounts[8 + height..8 + 2 * height];

    let cfg = read_cfg(&accounts[1], program_id, market_id)?;
    check_tree(&cfg, torna, header, side)?;
    let price = read_price(&accounts[2], program_id, market_id, &cfg)?;

    let pos = pos_in_leaf(torna, header, &old_path[height - 1], &key)?;
    if pos.owner != owner.key.to_bytes() { return Err(custom(E_NOT_OWNER)); }
    let mid = market_id.to_le_bytes();
    check_pda(margin, program_id, &[b"margin", &mid, &pos.owner, &[pos.margin_bump]])?;

    let collateral = pos.collateral.checked_add(add).and_then(|c| c.checked_sub(remove))
        .ok_or(ProgramError::InsufficientFunds)?;
    let liq = liq_price(side, pos.entry, pos.size, collateral, cfg.mmr_bps)?;
    if crossed(side, price, liq) { return Err(custom(E_UNHEALTHY)); } // cannot withdraw into liquidation

    if add > 0 { sys_transfer(owner, margin, system, add)?; }

    let new_key = pos_key(side, liq, &key[8..24], &key[24..32]);
    let value = pos_value(&pos.owner, pos.size, collateral, pos.entry, pos.margin_bump, side);
    let seeds: &[&[u8]] = &[b"book", &mid, &[cfg.book_bump]];
    let cold = data.len() > 59 && data[59] != 0;
    if new_key == key {
        torna_cpi::update_fast(torna, book, header, old_path, &key, &value, &[seeds])?;
    } else if !cold {
        torna_cpi::delete_fast(torna, book, header, old_path, &key, &[seeds])?;
        torna_cpi::insert_fast(torna, book, header, new_path, &new_key, &value, &[seeds])?;
    } else {
        // the destination leaf is full: re-insert through the split path (owner pays node rent)
        if data.len() < 69 { return Err(ProgramError::InvalidInstructionData); }
        let spare_count = data[60] as usize;
        let rent_node = rd_u64(data, 61);
        let at = 8 + 2 * height;
        if data.len() < 69 + spare_count || accounts.len() < at + 1 + spare_count {
            return Err(ProgramError::NotEnoughAccountKeys);
        }
        torna_cpi::delete_fast(torna, book, header, old_path, &key, &[seeds])?;
        torna_cpi::insert_cold(torna, book, header, owner, &accounts[at], system, new_path,
            &accounts[at + 1..at + 1 + spare_count], &new_key, &value, rent_node,
            &data[69..69 + spare_count], &[seeds])?;
    }
    pay(margin, owner, remove) // after the last CPI
}

// ---------------------------------------------------------------- Close

/// ClosePosition: the owner removes their position and takes the collateral back. (PnL
/// settlement belongs to the host exchange; Lastcall is its liquidation engine.)
/// data: [3][side][market_id u64][key 32]
/// accounts: [owner(s,w), cfg, book_pda, torna, header, margin(w), path(leaf w)]
fn close(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 42 { return Err(ProgramError::InvalidInstructionData); }
    if accounts.len() < 7 { return Err(ProgramError::NotEnoughAccountKeys); }
    let side = data[1];
    let market_id = rd_u64(data, 2);
    let key: [u8; 32] = data[10..42].try_into().unwrap();
    let (owner, book, torna, header, margin) = (&accounts[0], &accounts[2], &accounts[3], &accounts[4], &accounts[5]);
    if !owner.is_signer { return Err(ProgramError::MissingRequiredSignature); }

    let cfg = read_cfg(&accounts[1], program_id, market_id)?;
    check_tree(&cfg, torna, header, side)?;
    let pos = pos_in_leaf(torna, header, accounts.last().unwrap(), &key)?;
    if pos.owner != owner.key.to_bytes() { return Err(custom(E_NOT_OWNER)); }
    let mid = market_id.to_le_bytes();
    check_pda(margin, program_id, &[b"margin", &mid, &pos.owner, &[pos.margin_bump]])?;

    let seeds: &[&[u8]] = &[b"book", &mid, &[cfg.book_bump]];
    torna_cpi::delete_fast(torna, book, header, &accounts[6..], &key, &[seeds])?;
    pay(margin, owner, pos.collateral)
}

// ---------------------------------------------------------------- SetPrice

/// SetPrice: the market's price authority publishes a mark price. In this demo the authority
/// is a controlled key; in production this account is replaced by an oracle read.
/// data: [4][market_id u64][price u64]
/// accounts: [oracle(s), cfg, price(w)]
fn set_price(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 17 { return Err(ProgramError::InvalidInstructionData); }
    if accounts.len() < 3 { return Err(ProgramError::NotEnoughAccountKeys); }
    let market_id = rd_u64(data, 1);
    let new_price = rd_u64(data, 9);
    if new_price == 0 { return Err(ProgramError::InvalidArgument); }
    let cfg = read_cfg(&accounts[1], program_id, market_id)?;
    if !accounts[0].is_signer || accounts[0].key.to_bytes() != cfg.oracle {
        return Err(ProgramError::MissingRequiredSignature);
    }
    read_price(&accounts[2], program_id, market_id, &cfg)?; // authenticates the price PDA
    let mut d = accounts[2].try_borrow_mut_data()?;
    let seq = rd_u64(&d, 16);
    d[0..8].copy_from_slice(&new_price.to_le_bytes());
    d[8..16].copy_from_slice(&Clock::get()?.slot.to_le_bytes());
    d[16..24].copy_from_slice(&(seq + 1).to_le_bytes());
    Ok(())
}

// ---------------------------------------------------------------- Liquidate

/// Liquidate: permissionless. Sweep the tree from its leftmost leaf, and for every position
/// the mark price has crossed (up to `max`): remove it, pay the keeper `reward_bps` of its
/// collateral out of the position's own margin account, and send the rest to the insurance
/// fund. Stops at the first position that has NOT crossed. Fails if none has.
/// data: [5][side][market_id u64][max u8][num_leaves u8][height u8]
/// accounts: [keeper(s,w), cfg, price, book_pda, torna, header, ins(w), margin[0..max](w),
///            then per swept leaf its root..leaf path (height accounts, leaf w)]
/// The keeper supplies the leaves; the program does not trust them: leaf 0 must be the
/// header's leftmost, each next must be the previous one's next_leaf, all must be nodes of
/// this tree. Leaves emptied by earlier liquidations are simply walked over.
/// return_data: [n][(owner 32, liq_price_be 8, size_be 8, collateral_be 8, reward_be 8) * n]
fn liquidate(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 13 { return Err(ProgramError::InvalidInstructionData); }
    let side = data[1];
    let market_id = rd_u64(data, 2);
    let max = (data[10] as usize).min(MAXK);
    let num_leaves = data[11] as usize;
    let height = data[12] as usize;
    if max == 0 || num_leaves == 0 || num_leaves > 32 || height == 0 { return Err(ProgramError::InvalidInstructionData); }
    let base = 7 + max;
    if accounts.len() < base + num_leaves * height { return Err(ProgramError::NotEnoughAccountKeys); }
    let (keeper, book, torna, header, ins) = (&accounts[0], &accounts[3], &accounts[4], &accounts[5], &accounts[6]);
    if !keeper.is_signer { return Err(ProgramError::MissingRequiredSignature); }

    let cfg = read_cfg(&accounts[1], program_id, market_id)?;
    check_tree(&cfg, torna, header, side)?;
    let price = read_price(&accounts[2], program_id, market_id, &cfg)?;
    let mid = market_id.to_le_bytes();
    check_pda(ins, program_id, &[b"ins", &mid, &[cfg.ins_bump]])?;
    let leaf_of = |g: usize| &accounts[base + g * height + (height - 1)];

    // phase 1: read. Walk the chain from the leftmost leaf and collect what has crossed.
    let mut keys = [[0u8; 32]; MAXK];
    let mut poss: [Option<Pos>; MAXK] = Default::default();
    let mut grp = [0usize; MAXK];
    let mut n = 0usize;
    {
        let hd = header.try_borrow_data()?;
        if hd.len() < H_TREE_UID + 16 { return Err(ProgramError::InvalidAccountData); }
        let huid = &hd[H_TREE_UID..H_TREE_UID + 16];
        let fanout = rd_u16(&hd, H_FANOUT) as usize;
        if rd_u16(&hd, H_VALUE_SIZE) as usize != VALUE_SIZE { return Err(ProgramError::InvalidAccountData); }
        let voff = NODE_HDR + (fanout + 1) * 32;
        let mut seen = [0u64; 32];
        let mut expected = rd_u64(&hd, H_LEFTMOST);
        'sweep: for g in 0..num_leaves {
            if n >= max { break; }
            let leaf = leaf_of(g);
            if leaf.owner != torna.key { return Err(ProgramError::IllegalOwner); }
            let ld = leaf.try_borrow_data()?;
            if ld.len() < NODE_HDR { return Err(ProgramError::InvalidAccountData); }
            if rd_u64(&ld, N_NODE_IDX) != expected { return Err(ProgramError::InvalidArgument); } // not the next leaf in the chain
            if seen[..g].contains(&expected) { return Err(ProgramError::InvalidArgument); }
            seen[g] = expected;
            if ld[0] != 1 || ld[N_TREE_UID..N_TREE_UID + 16] != *huid { return Err(ProgramError::InvalidArgument); }
            let cnt = rd_u16(&ld, N_KEY_COUNT) as usize;
            if ld.len() < voff + cnt * VALUE_SIZE { return Err(ProgramError::InvalidAccountData); }
            for i in 0..cnt {
                if n >= max { break; }
                let key: [u8; 32] = ld[NODE_HDR + i * 32..NODE_HDR + i * 32 + 32].try_into().unwrap();
                let pos = read_pos(&ld[voff + i * VALUE_SIZE..voff + (i + 1) * VALUE_SIZE]);
                if pos.size == 0 { continue; } // the sentinel
                // THE check: has the mark price actually crossed this position's liquidation price?
                if !crossed(side, price, liq_of_key(side, &key)) { break 'sweep; } // sorted -> nothing behind it has either
                keys[n] = key; poss[n] = Some(pos); grp[n] = g; n += 1;
            }
            expected = rd_u64(&ld, N_NEXT_LEAF);
        }
    }
    if n == 0 { return Err(custom(E_NOTHING_TO_LIQUIDATE)); }

    // phase 2: remove each liquidated position through its own leaf's path
    let seeds: &[&[u8]] = &[b"book", &mid, &[cfg.book_bump]];
    for j in 0..n {
        let path = &accounts[base + grp[j] * height..base + (grp[j] + 1) * height];
        torna_cpi::delete_fast(torna, book, header, path, &keys[j], &[seeds])?;
    }

    // phase 3: settle, after the last CPI. Reward -> keeper, remainder -> insurance fund.
    let mut out = Vec::with_capacity(1 + n * 64);
    out.push(n as u8);
    let (mut rewards, mut collected) = (0u64, 0u64);
    for j in 0..n {
        let pos = poss[j].as_ref().unwrap();
        let margin = &accounts[7 + j];
        check_pda(margin, program_id, &[b"margin", &mid, &pos.owner, &[pos.margin_bump]])?;
        let reward = (pos.collateral as u128 * cfg.reward_bps as u128 / 10_000) as u64;
        let rest = pos.collateral - reward;
        pay(margin, keeper, reward)?;
        pay(margin, ins, rest)?;
        rewards += reward; collected += rest;
        let liq = liq_of_key(side, &keys[j]);
        out.extend_from_slice(&pos.owner);
        out.extend_from_slice(&liq.to_be_bytes());
        out.extend_from_slice(&pos.size.to_be_bytes());
        out.extend_from_slice(&pos.collateral.to_be_bytes());
        out.extend_from_slice(&reward.to_be_bytes());
    }
    {
        let mut d = ins.try_borrow_mut_data()?;
        let (a, b, c) = (rd_u64(&d, 0), rd_u64(&d, 8), rd_u64(&d, 16));
        d[0..8].copy_from_slice(&(a + n as u64).to_le_bytes());
        d[8..16].copy_from_slice(&(b + rewards).to_le_bytes());
        d[16..24].copy_from_slice(&(c + collected).to_le_bytes());
    }
    msg!("lastcall: liquidated {} {} at mark {}, keeper reward {}", n, if side == LONG { "long" } else { "short" }, price, rewards);
    set_return_data(&out);
    Ok(())
}

// ---------------------------------------------------------------- SweepInsurance

/// SweepInsurance: the admin withdraws from the insurance fund (never below rent).
/// data: [6][market_id u64][amount u64]
/// accounts: [admin(s,w), cfg, ins(w)]
fn sweep_insurance(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 17 { return Err(ProgramError::InvalidInstructionData); }
    if accounts.len() < 3 { return Err(ProgramError::NotEnoughAccountKeys); }
    let market_id = rd_u64(data, 1);
    let amount = rd_u64(data, 9);
    let cfg = read_cfg(&accounts[1], program_id, market_id)?;
    if !accounts[0].is_signer || accounts[0].key.to_bytes() != cfg.admin {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let ins = &accounts[2];
    check_pda(ins, program_id, &[b"ins", &market_id.to_le_bytes(), &[cfg.ins_bump]])?;
    let floor = Rent::get()?.minimum_balance(INS_SIZE);
    if ins.lamports().checked_sub(amount).ok_or(ProgramError::InsufficientFunds)? < floor {
        return Err(ProgramError::InsufficientFunds);
    }
    pay(ins, &accounts[0], amount)
}
