// ======================================================
//  GRUBHUB GAMBLE — FULL BOT (RESCUE PRIVATE, GAMBLING PUBLIC)
//  - Selling system
//  - Bucks leaderboard
//  - ALL gambling public (commands + buttons)
//  - Rescue (memory match) is EPHEMERAL/private with buttons
// ======================================================

const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ChannelType,
  PermissionsBitField,
  MessageFlags
} = require("discord.js");

const crypto = require("crypto");
const { Pool } = require("pg");
const express = require("express");
const rateLimit = require("express-rate-limit");
require("dotenv").config();

// ================= CONFIG =================
const TOKEN = process.env.TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;
const PORT = process.env.PORT || 3000;
const DELIVERY_SECRET = process.env.DELIVERY_SECRET || "";
const HIGH_ROLLER_ROLE_ID = process.env.HIGH_ROLLER_ROLE_ID || "1518744888080990408";
const HIGH_ROLLER_CHANNEL_ID = process.env.HIGH_ROLLER_CHANNEL_ID || "1520568594738450484";
const HIGH_ROLLER_MIN_BET = 20000;
const HIGH_ROLLER_TOTAL_PAYOUT_NUMERATOR = 7;
const HIGH_ROLLER_TOTAL_PAYOUT_DENOMINATOR = 2;
const WEBSTORE_CHANNEL = process.env.WEBSTORE_CHANNEL || "1518812930412646520";
const WEBSTORE_URL = "https://grubhubdc.com/";

const CLIENT_ID = "1517718746142081125";
const GUILD_ID = "1506858638311030919";
const VERIFY_CHANNEL = "1517738084647571678";

const BOT_NAME = "GrubHub Gamble";

const STAFF_ROLE_IDS = ["1517710688913457264", "1517728719479898113"];
const TICKET_PANEL_CHANNEL_ID = "1518848376626614333";
const TICKET_CATEGORY_ID = "1518847580874866738";
const TICKET_LOG_CHANNEL_ID = "1519047712270581862";
const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || "1519126650254524546";
const WELCOME_CHANNEL_ID = process.env.WELCOME_CHANNEL_ID || "1518848125710631002";
const PRODUCT_AMOUNTS = {
  "1500000-bucks": 1500000,
  "high-roller-bundle": 500000
};
const DELIVERY_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const DELIVERY_RATE_LIMIT_MAX = 30;
const MAX_DELIVERY_QUANTITY = 1000;

// ================= POSTGRES =================
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      balance BIGINT DEFAULT 0,
      verified INT DEFAULT 0,
      lastClaim BIGINT DEFAULT 0
    );
  `);
  await pool.query(`ALTER TABLE users ALTER COLUMN balance TYPE BIGINT;`);

  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS lastDailyClaim BIGINT DEFAULT 0;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_cards (
      user_id TEXT NOT NULL,
      card_code TEXT NOT NULL,
      quantity INT DEFAULT 1,
      PRIMARY KEY (user_id, card_code)
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS deliveries (
      id SERIAL PRIMARY KEY,
      delivery_key TEXT UNIQUE NOT NULL,
      user_id TEXT NOT NULL,
      amount INT DEFAULT 0,
      product TEXT,
      role_assigned INT DEFAULT 0,
      delivered_at TIMESTAMP DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tickets (
      user_id TEXT UNIQUE NOT NULL,
      channel_id TEXT UNIQUE NOT NULL,
      ticket_type TEXT,
      timestamp BIGINT DEFAULT 0
    );
  `);

  // Migrate older schemas where the column was named owner_id instead of user_id
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = CURRENT_SCHEMA() AND table_name = 'tickets' AND column_name = 'owner_id'
      ) AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = CURRENT_SCHEMA() AND table_name = 'tickets' AND column_name = 'user_id'
      ) THEN
        ALTER TABLE tickets RENAME COLUMN owner_id TO user_id;
      END IF;
    END $$;
  `);

  // Ensure timestamp column exists for older schemas
  await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS timestamp BIGINT DEFAULT 0;`);

  // Add global ticket_number column for sequential numbering across all categories
  await pool.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ticket_number INT;`);

  // Create a sequence for globally unique, atomic ticket numbering, initialized to current max.
  // Use GREATEST(..., 1) with is_called=false so the sequence starts at 1 on an empty table
  // and resumes from MAX+1 on a non-empty table, never passing 0 to setval.
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS ticket_number_seq;`);
  await pool.query(`SELECT setval('ticket_number_seq', GREATEST(COALESCE((SELECT MAX(ticket_number) FROM tickets WHERE ticket_number IS NOT NULL), 0) + 1, 1), false);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS jackpot_events (
      id SERIAL PRIMARY KEY,
      started_by TEXT NOT NULL,
      start_channel_id TEXT,
      start_ts BIGINT NOT NULL,
      end_ts BIGINT NOT NULL,
      pool INT DEFAULT 0,
      active INT DEFAULT 1,
      winner_user_id TEXT,
      winner_gain INT,
      finalized_at BIGINT
    );
  `);
  // Backfill columns for older deployed schemas that predate this table definition.
  await pool.query(`ALTER TABLE jackpot_events ADD COLUMN IF NOT EXISTS start_channel_id TEXT;`);
  await pool.query(`ALTER TABLE jackpot_events ADD COLUMN IF NOT EXISTS winner_user_id TEXT;`);
  await pool.query(`ALTER TABLE jackpot_events ADD COLUMN IF NOT EXISTS winner_gain INT;`);
  await pool.query(`ALTER TABLE jackpot_events ADD COLUMN IF NOT EXISTS finalized_at BIGINT;`);
  await pool.query(`ALTER TABLE jackpot_events ADD COLUMN IF NOT EXISTS active INT DEFAULT 1;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS jackpot_entries (
      event_id INT NOT NULL,
      user_id TEXT NOT NULL,
      baseline_balance INT NOT NULL,
      created_at BIGINT DEFAULT 0,
      PRIMARY KEY (event_id, user_id)
    );
  `);
  // Backfill created_at for older deployed schemas that predate this table definition.
  await pool.query(`ALTER TABLE jackpot_entries ADD COLUMN IF NOT EXISTS created_at BIGINT DEFAULT 0;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chameleon_roles (
      role_id TEXT PRIMARY KEY NOT NULL,
      guild_id TEXT NOT NULL,
      created_by TEXT,
      created_at BIGINT DEFAULT 0
    );
  `);
}

// ================= CHAMELEON ROLE HELPERS =================
// Map<roleId, { intervalId, failureCount, lastSuccess }>
const chameleonRoles = new Map();

const CHAMELEON_FAILURE_THRESHOLD = 5;

function stopChameleonCycle(roleId) {
  const state = chameleonRoles.get(roleId);
  if (state) {
    clearInterval(state.intervalId);
    chameleonRoles.delete(roleId);
  }
}

function startChameleonCycle(role, { forceRestart = false } = {}) {
  if (!role?.id) return;

  if (chameleonRoles.has(role.id)) {
    if (!forceRestart) return; // already cycling and no restart requested
    stopChameleonCycle(role.id); // clear stale/dead interval before restarting
  }

  const state = { intervalId: null, failureCount: 0, lastSuccess: Date.now() };

  const tick = async () => {
    try {
      const randomColor = Math.floor(Math.random() * 0xFFFFFF);
      await role.setColor(randomColor);
      state.failureCount = 0;
      state.lastSuccess = Date.now();
    } catch (err) {
      state.failureCount += 1;
      console.error(
        `Chameleon role color update failed for ${role.id} (failure #${state.failureCount}):`,
        err
      );
      if (state.failureCount >= CHAMELEON_FAILURE_THRESHOLD) {
        console.warn(
          `Chameleon role ${role.id} exceeded failure threshold (${CHAMELEON_FAILURE_THRESHOLD}). Restarting cycle.`
        );
        stopChameleonCycle(role.id);
        startChameleonCycle(role); // restart fresh
      }
    }
  };

  const intervalMs = 5000 + Math.floor(Math.random() * 1000);
  state.intervalId = setInterval(tick, intervalMs);
  chameleonRoles.set(role.id, state);
}

async function loadChameleonRoles(guild) {
  const res = await pool.query(`SELECT role_id FROM chameleon_roles WHERE guild_id = $1`, [guild.id]);
  for (const row of res.rows) {
    const role = await guild.roles.fetch(row.role_id).catch(() => null);
    if (role) {
      // Force-restart to clear any stale/dead intervals from previous session
      startChameleonCycle(role, { forceRestart: true });
    } else {
      // Role no longer exists — clean it from persistence
      await pool.query(`DELETE FROM chameleon_roles WHERE role_id = $1`, [row.role_id]).catch(() => {});
    }
  }
}

// ================= USER HELPERS =================
async function getUser(id) {
  const res = await pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
  if (res.rows.length === 0) {
    await pool.query(`INSERT INTO users (id, balance) VALUES ($1, 0)`, [id]);
    const newRes = await pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
    return newRes.rows[0];
  }
  return res.rows[0];
}

async function updateBalance(id, delta) {
  await pool.query(`UPDATE users SET balance = balance + $1 WHERE id = $2`, [delta, id]);
  const res = await pool.query(`SELECT balance FROM users WHERE id = $1`, [id]);
  return res.rows[0].balance;
}

async function setLastClaim(id, ts) {
  await pool.query(`UPDATE users SET lastClaim = $1 WHERE id = $2`, [ts, id]);
}

async function setLastDailyClaim(id, ts) {
  await pool.query(`UPDATE users SET lastDailyClaim = $1 WHERE id = $2`, [ts, id]);
}

async function setVerified(id) {
  await pool.query(`UPDATE users SET verified = 1 WHERE id = $1`, [id]);
}

async function ensurePinnedLinkMessage(channel, content) {
  const recentMessages = await channel.messages.fetch({ limit: 50 });
  const existingMessage = recentMessages.find(
    message => message.author.id === client.user.id && message.content === content
  );

  if (existingMessage) {
    if (!existingMessage.pinned) {
      await existingMessage.pin().catch(error => {
        console.error("Failed to pin existing webstore message:", error);
      });
    }
    return existingMessage;
  }

  const sentMessage = await channel.send({ content });
  await sentMessage.pin().catch(error => {
    console.error("Failed to pin webstore message:", error);
  });
  return sentMessage;
}

function hasValidDeliverySecret(providedSecret) {
  if (!DELIVERY_SECRET) return true;
  if (typeof providedSecret !== "string") return false;

  const expected = Buffer.from(DELIVERY_SECRET);
  const received = Buffer.from(providedSecret);
  if (expected.length !== received.length) return false;

  return crypto.timingSafeEqual(expected, received);
}

// ================= BLACKJACK HELPERS =================
function drawCard() {
  const ranks = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
  const suits = ["♠", "♥", "♦", "♣"];
  return {
    rank: ranks[Math.floor(Math.random() * ranks.length)],
    suit: suits[Math.floor(Math.random() * suits.length)]
  };
}

function cardValue(rank) {
  if (rank === "A") return 11;
  if (["J", "Q", "K"].includes(rank)) return 10;
  return parseInt(rank);
}

function handValue(hand) {
  let total = 0;
  let aces = 0;
  for (const c of hand) {
    total += cardValue(c.rank);
    if (c.rank === "A") aces++;
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces--;
  }
  return total;
}

function formatHand(hand) {
  return hand.map(c => `${c.rank}${c.suit}`).join(" ");
}

const blackjackGames = {};
const rescueGames = {};
const pendingTrades = {};

// ================= MULTIPLAYER GAMBLING =================
const multiplayerLobbies = new Map();
const activeMultiplayerGames = new Map();
const LOBBY_TIMEOUT_MS = 5 * 60 * 1000;   // 5 minutes to fill lobby
const GAME_CHOICE_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes per-choice phase
const POKER_BUY_IN = 10000;
const POKER_ACTION_TIMEOUT_MS = GAME_CHOICE_TIMEOUT_MS;

function genLobbyId() {
  return crypto.randomBytes(4).toString("hex");
}

function buildLobbyEmbed(lobby) {
  const typeNames = { rps: "Rock Paper Scissors", poker: "Poker (5-Card Betting)", highlow: "High-Lo Guessing Duel" };
  const typeName = typeNames[lobby.type] || lobby.type;
  const playerList = lobby.players.map((p, i) => `${i + 1}. <@${p.id}>${i === 0 ? " 👑" : ""}`).join("\n");
  const slotsLeft = lobby.maxPlayers - lobby.players.length;
  return new EmbedBuilder()
    .setTitle(`🎮 ${typeName} Lobby`)
    .addFields(
      { name: lobby.type === "poker" ? "Buy-in" : "Bet", value: `**${lobby.bet.toLocaleString()}** Bucks per player${lobby.type === "poker" ? " (fixed)" : ""}`, inline: true },
      { name: "Players", value: `${lobby.players.length}/${lobby.maxPlayers}`, inline: true },
      { name: "Status", value: slotsLeft > 0 ? `Waiting for ${slotsLeft} more player(s)...` : "Ready to start!", inline: false },
      { name: "Roster", value: playerList || "None", inline: false }
    )
    .setColor(0x5865f2)
    .setFooter({ text: "Lobby expires in 5 minutes if not started." });
}

function buildLobbyComponents(lobby) {
  const canStart = lobby.players.length >= lobby.minPlayers;
  const isFull = lobby.players.length >= lobby.maxPlayers;
  const btns = [];
  if (!isFull) {
    btns.push(new ButtonBuilder().setCustomId(`mp_join_${lobby.id}`).setLabel("Join Game").setStyle(ButtonStyle.Success));
  }
  if (canStart && !isFull) {
    btns.push(new ButtonBuilder().setCustomId(`mp_start_${lobby.id}`).setLabel("Start Game (Host Only)").setStyle(ButtonStyle.Primary));
  }
  btns.push(new ButtonBuilder().setCustomId(`mp_cancel_${lobby.id}`).setLabel("Cancel (Host Only)").setStyle(ButtonStyle.Danger));
  return [new ActionRowBuilder().addComponents(...btns)];
}

async function expireLobby(lobbyId) {
  const lobby = multiplayerLobbies.get(lobbyId);
  if (!lobby) return;
  multiplayerLobbies.delete(lobbyId);
  try {
    const ch = await client.channels.fetch(lobby.channelId).catch(() => null);
    if (ch?.isTextBased()) {
      const msg = await ch.messages.fetch(lobby.messageId).catch(() => null);
      if (msg) {
        await msg.edit({
          embeds: [new EmbedBuilder().setTitle("🎮 Lobby Expired").setDescription("This lobby expired without enough players joining. No Bucks were charged.").setColor(0x888888)],
          components: []
        }).catch(() => {});
      }
    }
  } catch {}
}

async function launchMultiplayerGame(lobby) {
  // Validate all players still have sufficient balance
  for (const p of lobby.players) {
    const u = await getUser(p.id);
    if (u.balance < lobby.bet) {
      if (lobby.timeoutId) clearTimeout(lobby.timeoutId);
      multiplayerLobbies.delete(lobby.id);
      const errMsg = `❌ <@${p.id}> no longer has enough Bucks (need **${lobby.bet.toLocaleString()}**). Game cancelled — no one was charged.`;
      const ch = await client.channels.fetch(lobby.channelId).catch(() => null);
      if (ch?.isTextBased()) await ch.send(errMsg).catch(() => {});
      return;
    }
  }

  // Deduct bets atomically (all or nothing validated above)
  for (const p of lobby.players) await updateBalance(p.id, -lobby.bet);

  if (lobby.timeoutId) clearTimeout(lobby.timeoutId);
  multiplayerLobbies.delete(lobby.id);

  const pot = lobby.bet * lobby.players.length;
  if (lobby.type === "rps") await runRPSGame(lobby, pot);
  else if (lobby.type === "poker") await runPokerGame(lobby, pot);
  else if (lobby.type === "highlow") await runHighLowGame(lobby, pot);
}

// ---- POKER HELPERS ----
function pokerDeck() {
  const ranks = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
  const suits = ["♠", "♥", "♦", "♣"];
  const deck = [];
  for (const s of suits) for (const r of ranks) deck.push({ rank: r, suit: s });
  return deck;
}

function shuffleDeckArr(arr) {
  const d = [...arr];
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

function pokerRankVal(rank) {
  if (rank === "A") return 14;
  if (rank === "K") return 13;
  if (rank === "Q") return 12;
  if (rank === "J") return 11;
  return parseInt(rank);
}

function evalPokerHand(hand) {
  const vals = hand.map(c => pokerRankVal(c.rank)).sort((a, b) => b - a);
  const suits = hand.map(c => c.suit);
  const flush = suits.every(s => s === suits[0]);
  const straight = new Set(vals).size === 5 && vals[0] - vals[4] === 4;
  const aceLow = vals[0] === 14 && vals[1] === 5 && vals[2] === 4 && vals[3] === 3 && vals[4] === 2;
  const cnt = {};
  for (const v of vals) cnt[v] = (cnt[v] || 0) + 1;
  const freq = Object.values(cnt).sort((a, b) => b - a);
  const tb = Object.entries(cnt)
    .sort((a, b) => b[1] - a[1] || Number(b[0]) - Number(a[0]))
    .flatMap(([v, c]) => Array(c).fill(Number(v)));
  let rank = 0;
  if (flush && straight && vals[0] === 14) rank = 9;
  else if (flush && (straight || aceLow)) rank = 8;
  else if (freq[0] === 4) rank = 7;
  else if (freq[0] === 3 && freq[1] === 2) rank = 6;
  else if (flush) rank = 5;
  else if (straight || aceLow) rank = 4;
  else if (freq[0] === 3) rank = 3;
  else if (freq[0] === 2 && freq[1] === 2) rank = 2;
  else if (freq[0] === 2) rank = 1;
  return { rank, tb };
}

function pokerHandName(r) {
  return ["High Card", "One Pair", "Two Pair", "Three of a Kind", "Straight", "Flush", "Full House", "Four of a Kind", "Straight Flush", "Royal Flush"][r];
}

function comparePokerHands(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  for (let i = 0; i < Math.min(a.tb.length, b.tb.length); i++) {
    if (a.tb[i] !== b.tb[i]) return a.tb[i] - b.tb[i];
  }
  return 0;
}

// ---- RPS GAME ----
async function runRPSGame(lobby, pot) {
  const game = {
    type: "rps", bet: lobby.bet, pot,
    players: lobby.players, choices: {},
    channelId: lobby.channelId, timeoutId: null
  };
  activeMultiplayerGames.set(lobby.id, game);

  const ch = await client.channels.fetch(lobby.channelId).catch(() => null);
  if (ch?.isTextBased()) {
    const msg = await ch.messages.fetch(lobby.messageId).catch(() => null);
    if (msg) {
      await msg.edit({
        embeds: [new EmbedBuilder()
          .setTitle("🪨📄✂️ Rock Paper Scissors — Game On!")
          .setDescription(`${lobby.players.map(p => `<@${p.id}>`).join(" vs ")}\nPot: **${pot.toLocaleString()}** Bucks\n\nPrivate choice buttons sent via DM!`)
          .setColor(0x00cc99)],
        components: []
      }).catch(() => {});
    }
  }

  const rpsRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`rps_pick_${lobby.id}_rock`).setLabel("🪨 Rock").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`rps_pick_${lobby.id}_paper`).setLabel("📄 Paper").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`rps_pick_${lobby.id}_scissors`).setLabel("✂️ Scissors").setStyle(ButtonStyle.Secondary)
  );

  const dmFailed = [];
  for (const p of lobby.players) {
    try {
      const u = await client.users.fetch(p.id);
      const opp = lobby.players.find(x => x.id !== p.id);
      await u.send({
        embeds: [new EmbedBuilder()
          .setTitle("🪨📄✂️ Make Your Pick!")
          .setDescription(`vs **${opp?.username || "opponent"}** — Pot: **${pot.toLocaleString()}** Bucks\nYou have 3 minutes to choose.`)
          .setColor(0x00cc99)],
        components: [rpsRow]
      });
    } catch { dmFailed.push(p); }
  }

  if (dmFailed.length > 0) {
    activeMultiplayerGames.delete(lobby.id);
    for (const p of lobby.players) await updateBalance(p.id, lobby.bet);
    if (ch?.isTextBased()) {
      await ch.send(`⚠️ RPS cancelled — could not DM ${dmFailed.map(p => `<@${p.id}>`).join(", ")}. Please enable DMs and try again. Bets refunded.`).catch(() => {});
    }
    return;
  }

  game.timeoutId = setTimeout(async () => {
    const g = activeMultiplayerGames.get(lobby.id);
    if (!g) return;
    activeMultiplayerGames.delete(lobby.id);
    for (const p of lobby.players) await updateBalance(p.id, lobby.bet);
    const c2 = await client.channels.fetch(lobby.channelId).catch(() => null);
    if (c2?.isTextBased()) await c2.send("⏰ RPS game timed out — not all players chose in time. Bets refunded.").catch(() => {});
  }, GAME_CHOICE_TIMEOUT_MS);
}

async function resolveRPS(lobbyId) {
  const game = activeMultiplayerGames.get(lobbyId);
  if (!game) return;
  if (game.timeoutId) clearTimeout(game.timeoutId);
  activeMultiplayerGames.delete(lobbyId);

  const [p1, p2] = game.players;
  const c1 = game.choices[p1.id];
  const c2 = game.choices[p2.id];
  const emoji = { rock: "🪨", paper: "📄", scissors: "✂️" };

  let winnerPlayer = null;
  let resultText;
  if (c1 === c2) {
    for (const p of game.players) await updateBalance(p.id, game.bet);
    resultText = `🤝 **Tie! Both chose ${emoji[c1]}. Bets refunded.**`;
  } else if (
    (c1 === "rock" && c2 === "scissors") ||
    (c1 === "paper" && c2 === "rock") ||
    (c1 === "scissors" && c2 === "paper")
  ) {
    winnerPlayer = p1;
    await updateBalance(p1.id, game.pot);
    resultText = `🏆 **<@${p1.id}> wins ${game.pot.toLocaleString()} Bucks!**`;
  } else {
    winnerPlayer = p2;
    await updateBalance(p2.id, game.pot);
    resultText = `🏆 **<@${p2.id}> wins ${game.pot.toLocaleString()} Bucks!**`;
  }

  const ch = await client.channels.fetch(game.channelId).catch(() => null);
  if (ch?.isTextBased()) {
    await ch.send({
      embeds: [new EmbedBuilder()
        .setTitle("🪨📄✂️ Rock Paper Scissors — Result!")
        .setDescription(`<@${p1.id}>: ${emoji[c1]} **${c1}**\n<@${p2.id}>: ${emoji[c2]} **${c2}**\n\n${resultText}`)
        .setColor(winnerPlayer ? 0x00ff00 : 0xffd700)
      ]
    }).catch(() => {});
  }
}

function getPokerRemainingPlayers(game) {
  return game.players.filter(p => !game.folded.has(p.id));
}

function getPokerTurnEligiblePlayers(game) {
  return game.players.filter(p => !game.folded.has(p.id) && !game.allIn.has(p.id));
}

function buildPokerActionRow(lobbyId, canCheck) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`pkr_act_${lobbyId}_fold`).setLabel("Fold").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`pkr_act_${lobbyId}_${canCheck ? "check" : "call"}`).setLabel(canCheck ? "Check" : "Call").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`pkr_raise_${lobbyId}`).setLabel("Raise").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`pkr_act_${lobbyId}_allin`).setLabel("All-in").setStyle(ButtonStyle.Success)
  );
}

function getPokerNextTurnPlayerId(game, startAfterId = null) {
  const eligible = getPokerTurnEligiblePlayers(game);
  if (eligible.length === 0) return null;
  const total = game.players.length;
  let startIdx = game.turnIndex;
  if (startAfterId) {
    const idx = game.players.findIndex(p => p.id === startAfterId);
    startIdx = idx >= 0 ? idx : game.turnIndex;
  }
  for (let step = 1; step <= total; step++) {
    const idx = (startIdx + step) % total;
    const p = game.players[idx];
    if (!game.folded.has(p.id) && !game.allIn.has(p.id)) {
      game.turnIndex = idx;
      return p.id;
    }
  }
  return null;
}

function resetPokerPendingActionsAfterAggression(game, aggressorId) {
  const pending = new Set();
  for (const p of getPokerTurnEligiblePlayers(game)) {
    if (p.id !== aggressorId) pending.add(p.id);
  }
  game.pendingActions = pending;
}

function isPokerBettingRoundComplete(game) {
  const remaining = getPokerRemainingPlayers(game);
  if (remaining.length <= 1) return true;
  if (game.pendingActions.size > 0) return false;
  for (const p of getPokerTurnEligiblePlayers(game)) {
    if ((game.contributions[p.id] || 0) !== game.currentBet) return false;
  }
  return true;
}

async function clearPokerTimeout(game) {
  if (!game?.timeoutId) return;
  clearTimeout(game.timeoutId);
  game.timeoutId = null;
}

async function schedulePokerTurnTimeout(lobbyId) {
  const game = activeMultiplayerGames.get(lobbyId);
  if (!game || game.type !== "poker") return;
  await clearPokerTimeout(game);
  game.timeoutId = setTimeout(async () => {
    const latest = activeMultiplayerGames.get(lobbyId);
    if (!latest || latest.type !== "poker") return;
    const current = latest.players[latest.turnIndex];
    if (!current || latest.folded.has(current.id) || latest.allIn.has(current.id)) {
      await advancePokerTurn(lobbyId, `⏰ Turn timer expired. Skipping to the next eligible player.`);
      return;
    }
    await processPokerAction(lobbyId, current.id, "fold", null, true);
  }, POKER_ACTION_TIMEOUT_MS);
}

async function updatePokerTurnPrompt(lobbyId) {
  const game = activeMultiplayerGames.get(lobbyId);
  if (!game || game.type !== "poker") return;
  const ch = await client.channels.fetch(game.channelId).catch(() => null);
  if (!ch?.isTextBased()) return;
  const current = game.players[game.turnIndex];
  if (!current) return;
  const need = Math.max(0, game.currentBet - (game.contributions[current.id] || 0));
  const canCheck = need === 0;
  const remaining = getPokerRemainingPlayers(game).map(p => `<@${p.id}>`).join(", ");
  const desc =
    `Pot: **${game.pot.toLocaleString()}** Bucks\n` +
    `Current bet to match: **${game.currentBet.toLocaleString()}**\n` +
    `Players still in hand: ${remaining}\n\n` +
    `👉 It's <@${current.id}>'s turn.\n` +
    `${canCheck ? "They may check, raise, all-in, or fold." : `They must call **${need.toLocaleString()}**, raise, all-in, or fold.`}\n` +
    `⏱️ They have ${Math.floor(POKER_ACTION_TIMEOUT_MS / 60000)} minutes before auto-fold.`;

  const payload = {
    embeds: [new EmbedBuilder().setTitle("🃏 Poker — Betting Round").setDescription(desc).setColor(0x228b22)],
    components: [buildPokerActionRow(lobbyId, canCheck)]
  };
  if (!game.actionMessageId) {
    const sent = await ch.send(payload).catch(() => null);
    if (sent) game.actionMessageId = sent.id;
    return;
  }
  const msg = await ch.messages.fetch(game.actionMessageId).catch(() => null);
  if (msg) {
    await msg.edit(payload).catch(() => {});
  } else {
    const sent = await ch.send(payload).catch(() => null);
    if (sent) game.actionMessageId = sent.id;
  }
}

async function finalizePokerByFold(lobbyId, winnerId) {
  const game = activeMultiplayerGames.get(lobbyId);
  if (!game || game.type !== "poker") return;
  await clearPokerTimeout(game);
  activeMultiplayerGames.delete(lobbyId);
  await updateBalance(winnerId, game.pot);
  const ch = await client.channels.fetch(game.channelId).catch(() => null);
  if (ch?.isTextBased()) {
    if (game.actionMessageId) {
      const oldPrompt = await ch.messages.fetch(game.actionMessageId).catch(() => null);
      if (oldPrompt) await oldPrompt.edit({ components: [] }).catch(() => {});
    }
    await ch.send({
      embeds: [new EmbedBuilder()
        .setTitle("🃏 Poker — Hand Over")
        .setDescription(`Everyone else folded.\n🏆 **<@${winnerId}> wins ${game.pot.toLocaleString()} Bucks!**`)
        .setColor(0x00ff00)
      ]
    }).catch(() => {});
  }
}

async function finalizePokerShowdown(lobbyId) {
  const game = activeMultiplayerGames.get(lobbyId);
  if (!game || game.type !== "poker") return;
  await clearPokerTimeout(game);
  activeMultiplayerGames.delete(lobbyId);

  const remaining = getPokerRemainingPlayers(game);
  const evals = remaining.map(p => ({ player: p, hand: game.hands[p.id], ev: evalPokerHand(game.hands[p.id]) }));
  evals.sort((a, b) => comparePokerHands(b.ev, a.ev));
  const best = evals[0].ev;
  const winners = evals.filter(e => comparePokerHands(e.ev, best) === 0);
  winners.sort((a, b) => game.players.findIndex(p => p.id === a.player.id) - game.players.findIndex(p => p.id === b.player.id));
  const share = Math.floor(game.pot / winners.length);
  const rem = game.pot % winners.length;
  for (let i = 0; i < winners.length; i++) {
    await updateBalance(winners[i].player.id, share + (i === 0 ? rem : 0));
  }

  const lines = evals.map(e => {
    const hs = e.hand.map(c => `${c.rank}${c.suit}`).join(" ");
    const isW = winners.some(w => w.player.id === e.player.id);
    return `${isW ? "🏆 " : ""}<@${e.player.id}>: ${hs} — **${pokerHandName(e.ev.rank)}**`;
  });
  const winText = winners.length === 1
    ? `🏆 **<@${winners[0].player.id}> wins ${game.pot.toLocaleString()} Bucks!**`
    : `🤝 **Split pot! Each winner receives ${share.toLocaleString()} Bucks.**`;

  const ch = await client.channels.fetch(game.channelId).catch(() => null);
  if (ch?.isTextBased()) {
    if (game.actionMessageId) {
      const oldPrompt = await ch.messages.fetch(game.actionMessageId).catch(() => null);
      if (oldPrompt) await oldPrompt.edit({ components: [] }).catch(() => {});
    }
    await ch.send({
      embeds: [new EmbedBuilder()
        .setTitle("🃏 Poker — Showdown!")
        .setDescription(lines.join("\n") + "\n\n" + winText)
        .setColor(0x228b22)
      ]
    }).catch(() => {});
  }
}

async function advancePokerTurn(lobbyId, actionSummary = null) {
  const game = activeMultiplayerGames.get(lobbyId);
  if (!game || game.type !== "poker") return;

  const remaining = getPokerRemainingPlayers(game);
  if (remaining.length === 1) {
    await finalizePokerByFold(lobbyId, remaining[0].id);
    return;
  }

  if (isPokerBettingRoundComplete(game)) {
    await finalizePokerShowdown(lobbyId);
    return;
  }

  const previous = game.players[game.turnIndex];
  const nextPlayerId = getPokerNextTurnPlayerId(game, previous?.id || null);
  if (!nextPlayerId) {
    await finalizePokerShowdown(lobbyId);
    return;
  }

  await updatePokerTurnPrompt(lobbyId);
  await schedulePokerTurnTimeout(lobbyId);

  if (actionSummary) {
    const ch = await client.channels.fetch(game.channelId).catch(() => null);
    if (ch?.isTextBased()) await ch.send(actionSummary).catch(() => {});
  }
}

async function processPokerAction(lobbyId, actorId, action, raiseInput = null, fromTimeout = false) {
  const game = activeMultiplayerGames.get(lobbyId);
  if (!game || game.type !== "poker") return { ok: false, msg: "❌ This poker game no longer exists." };
  if (game.locked) return { ok: false, msg: "⏳ Please wait, another action is still being processed." };
  game.locked = true;
  try {
    const current = game.players[game.turnIndex];
    if (!current || current.id !== actorId) return { ok: false, msg: "❌ It's not your turn." };
    if (game.folded.has(actorId)) return { ok: false, msg: "❌ You already folded." };
    if (game.allIn.has(actorId)) return { ok: false, msg: "❌ You are already all-in." };

    const live = await getUser(actorId);
    const balance = Math.max(0, Number(live.balance) || 0);
    if (balance <= 0) {
      game.allIn.add(actorId);
      game.pendingActions.delete(actorId);
      await advancePokerTurn(lobbyId, `ℹ️ <@${actorId}> has no Bucks left and is treated as all-in.`);
      return { ok: true, msg: "ℹ️ You had no Bucks remaining, so you were treated as all-in." };
    }

    const alreadyIn = game.contributions[actorId] || 0;
    const needToCall = Math.max(0, game.currentBet - alreadyIn);
    let summary = null;

    if (action === "fold") {
      game.folded.add(actorId);
      game.pendingActions.delete(actorId);
      summary = `${fromTimeout ? "⏰ " : ""}<@${actorId}> folds.`;
    } else if (action === "check" || action === "call") {
      if (needToCall === 0) {
        game.pendingActions.delete(actorId);
        summary = `<@${actorId}> checks.`;
      } else {
        const pay = Math.min(balance, needToCall);
        if (pay <= 0) return { ok: false, msg: "❌ You don't have enough Bucks to call." };
        await updateBalance(actorId, -pay);
        game.contributions[actorId] = alreadyIn + pay;
        game.pot += pay;
        game.pendingActions.delete(actorId);
        if (pay >= balance) game.allIn.add(actorId);
        if (pay < needToCall) {
          game.allIn.add(actorId);
          summary = `<@${actorId}> goes all-in for **${pay.toLocaleString()}** (short of full call).`;
        } else {
          summary = `<@${actorId}> calls **${pay.toLocaleString()}**.`;
        }
      }
    } else if (action === "raise") {
      const raiseAmount = Number(raiseInput);
      if (!Number.isInteger(raiseAmount) || raiseAmount <= 0) return { ok: false, msg: "❌ Raise amount must be a whole number greater than 0." };
      const totalNeeded = needToCall + raiseAmount;
      if (totalNeeded > balance) return { ok: false, msg: `❌ You need **${totalNeeded.toLocaleString()}** Bucks to make that raise, but you only have **${balance.toLocaleString()}**.` };
      await updateBalance(actorId, -totalNeeded);
      const newContribution = alreadyIn + totalNeeded;
      game.contributions[actorId] = newContribution;
      game.pot += totalNeeded;
      game.currentBet = newContribution;
      game.lastAggressor = actorId;
      resetPokerPendingActionsAfterAggression(game, actorId);
      summary = `<@${actorId}> raises by **${raiseAmount.toLocaleString()}** (total in hand: **${newContribution.toLocaleString()}**).`;
      if (totalNeeded >= balance) game.allIn.add(actorId);
    } else if (action === "allin") {
      const pay = balance;
      await updateBalance(actorId, -pay);
      const newContribution = alreadyIn + pay;
      game.contributions[actorId] = newContribution;
      game.pot += pay;
      game.allIn.add(actorId);
      game.pendingActions.delete(actorId);
      if (newContribution > game.currentBet) {
        game.currentBet = newContribution;
        game.lastAggressor = actorId;
        resetPokerPendingActionsAfterAggression(game, actorId);
      }
      summary = `<@${actorId}> goes all-in for **${pay.toLocaleString()}** (total in hand: **${newContribution.toLocaleString()}**).`;
    } else {
      return { ok: false, msg: "❌ Invalid poker action." };
    }

    await advancePokerTurn(lobbyId, summary);
    return { ok: true, msg: action === "fold" ? "✅ You folded." : "✅ Action accepted." };
  } finally {
    const latest = activeMultiplayerGames.get(lobbyId);
    if (latest && latest.type === "poker") latest.locked = false;
  }
}

// ---- POKER GAME ----
async function runPokerGame(lobby, pot) {
  const deck = shuffleDeckArr(pokerDeck());
  const hands = {};
  let idx = 0;
  for (const p of lobby.players) { hands[p.id] = deck.slice(idx, idx + 5); idx += 5; }

  const ch = await client.channels.fetch(lobby.channelId).catch(() => null);
  if (ch?.isTextBased()) {
    const msg = await ch.messages.fetch(lobby.messageId).catch(() => null);
    if (msg) {
      await msg.edit({
        embeds: [new EmbedBuilder()
          .setTitle("🃏 Poker — Dealing Cards…")
          .setDescription(`${lobby.players.map(p => `<@${p.id}>`).join(", ")}\nPot: **${pot.toLocaleString()}** Bucks\nBuy-in: **${POKER_BUY_IN.toLocaleString()}** per player\n\nSending private hands via DM…`)
          .setColor(0x228b22)],
        components: []
      }).catch(() => {});
    }
  }

  const dmFailed = [];
  for (const p of lobby.players) {
    const handStr = hands[p.id].map(c => `\`${c.rank}${c.suit}\``).join(" ");
    try {
      const u = await client.users.fetch(p.id);
      await u.send({
        embeds: [new EmbedBuilder()
          .setTitle("🃏 Your Poker Hand — PRIVATE 🔒")
          .setDescription(`**Do NOT share these cards with other players!**\n\nYour hand: ${handStr}\n\nWatch the channel for turn-by-turn betting actions.`)
          .setColor(0x228b22)
        ]
      });
    } catch { dmFailed.push(p); }
  }

  if (dmFailed.length > 0) {
    for (const p of lobby.players) await updateBalance(p.id, lobby.bet);
    if (ch?.isTextBased()) {
      await ch.send(`⚠️ Poker cancelled — could not DM ${dmFailed.map(p => `<@${p.id}>`).join(", ")}. Please enable DMs and try again. Bets refunded.`).catch(() => {});
    }
    return;
  }

  const contributions = {};
  for (const p of lobby.players) contributions[p.id] = lobby.bet;
  const game = {
    type: "poker",
    id: lobby.id,
    bet: lobby.bet,
    pot,
    players: lobby.players,
    hands,
    channelId: lobby.channelId,
    currentBet: lobby.bet,
    contributions,
    folded: new Set(),
    allIn: new Set(),
    turnIndex: 0,
    lastAggressor: null,
    pendingActions: new Set(lobby.players.map(p => p.id)),
    timeoutId: null,
    actionMessageId: null,
    locked: false
  };

  for (let i = 0; i < lobby.players.length; i++) {
    const p = lobby.players[i];
    const u = await getUser(p.id);
    if ((Number(u.balance) || 0) <= 0) {
      game.allIn.add(p.id);
      game.pendingActions.delete(p.id);
    }
  }
  activeMultiplayerGames.set(lobby.id, game);
  const first = getPokerNextTurnPlayerId(game, lobby.players[lobby.players.length - 1]?.id || null);
  if (!first) {
    await finalizePokerShowdown(lobby.id);
    return;
  }
  await updatePokerTurnPrompt(lobby.id);
  await schedulePokerTurnTimeout(lobby.id);
}

// ---- HIGH-LOW GAME ----
async function runHighLowGame(lobby, pot) {
  const targetNum = Math.floor(Math.random() * 100) + 1;
  const game = {
    type: "highlow", bet: lobby.bet, pot,
    players: lobby.players, targetNum, guesses: {},
    channelId: lobby.channelId, timeoutId: null
  };
  activeMultiplayerGames.set(lobby.id, game);

  const ch = await client.channels.fetch(lobby.channelId).catch(() => null);
  if (ch?.isTextBased()) {
    const msg = await ch.messages.fetch(lobby.messageId).catch(() => null);
    if (msg) {
      await msg.edit({
        embeds: [new EmbedBuilder()
          .setTitle("🔢 High-Lo — Guessing Phase!")
          .setDescription(`${lobby.players.map(p => `<@${p.id}>`).join(" vs ")}\nPot: **${pot.toLocaleString()}** Bucks\n\nPrivate guess buttons sent via DM!`)
          .setColor(0xff6600)],
        components: []
      }).catch(() => {});
    }
  }

  const guessRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`hl_guess_${lobby.id}`).setLabel("🔢 Submit My Guess (1–100)").setStyle(ButtonStyle.Primary)
  );

  const dmFailed = [];
  for (const p of lobby.players) {
    try {
      const u = await client.users.fetch(p.id);
      const opp = lobby.players.find(x => x.id !== p.id);
      await u.send({
        embeds: [new EmbedBuilder()
          .setTitle("🔢 High-Lo — Submit Your Guess!")
          .setDescription(`vs **${opp?.username || "opponent"}** — Pot: **${pot.toLocaleString()}** Bucks\nA secret number between **1–100** has been chosen.\nThe player whose guess is closest wins!\nYou have 3 minutes.`)
          .setColor(0xff6600)
        ],
        components: [guessRow]
      });
    } catch { dmFailed.push(p); }
  }

  if (dmFailed.length > 0) {
    activeMultiplayerGames.delete(lobby.id);
    for (const p of lobby.players) await updateBalance(p.id, lobby.bet);
    if (ch?.isTextBased()) {
      await ch.send(`⚠️ High-Lo cancelled — could not DM ${dmFailed.map(p => `<@${p.id}>`).join(", ")}. Please enable DMs and try again. Bets refunded.`).catch(() => {});
    }
    return;
  }

  game.timeoutId = setTimeout(async () => {
    const g = activeMultiplayerGames.get(lobby.id);
    if (!g) return;
    activeMultiplayerGames.delete(lobby.id);
    for (const p of lobby.players) await updateBalance(p.id, lobby.bet);
    const c2 = await client.channels.fetch(lobby.channelId).catch(() => null);
    if (c2?.isTextBased()) await c2.send("⏰ High-Lo timed out — not all players submitted guesses in time. Bets refunded.").catch(() => {});
  }, GAME_CHOICE_TIMEOUT_MS);
}

async function resolveHighLow(lobbyId) {
  const game = activeMultiplayerGames.get(lobbyId);
  if (!game) return;
  if (game.timeoutId) clearTimeout(game.timeoutId);
  activeMultiplayerGames.delete(lobbyId);

  const results = game.players.map(p => ({
    player: p,
    guess: game.guesses[p.id],
    diff: Math.abs(game.guesses[p.id] - game.targetNum)
  }));
  results.sort((a, b) => a.diff - b.diff);

  let winnerPlayer = null;
  let resultText;
  if (results[0].diff === results[1].diff) {
    for (const p of game.players) await updateBalance(p.id, game.bet);
    resultText = `🤝 **Tie! Both guessed equally close. Bets refunded.**`;
  } else {
    winnerPlayer = results[0].player;
    await updateBalance(winnerPlayer.id, game.pot);
    resultText = `🏆 **<@${winnerPlayer.id}> wins ${game.pot.toLocaleString()} Bucks!** (guessed ${results[0].guess}, only ${results[0].diff} away)`;
  }

  const guessLines = results.map(r => `<@${r.player.id}>: guessed **${r.guess}** (${r.diff} away from ${game.targetNum})`).join("\n");

  const ch = await client.channels.fetch(game.channelId).catch(() => null);
  if (ch?.isTextBased()) {
    await ch.send({
      embeds: [new EmbedBuilder()
        .setTitle("🔢 High-Lo — Result!")
        .setDescription(`The secret number was: **${game.targetNum}**\n\n${guessLines}\n\n${resultText}`)
        .setColor(winnerPlayer ? 0x00ff00 : 0xffd700)
      ]
    }).catch(() => {});
  }
}

// ================= RARITIES + CARDS =================
const RARITIES = [
  { name: "common",    weight: 60, color: 0x9e9e9e },
  { name: "rare",      weight: 25, color: 0x2196f3 },
  { name: "epic",      weight: 10, color: 0x9c27b0 },
  { name: "legendary", weight: 4,  color: 0xff9800 },
  { name: "mythic",    weight: 1,  color: 0xff0000 }
];

const REFUND_BY_RARITY = {
  common: 250,
  rare: 500,
  epic: 1000,
  legendary: 2500,
  mythic: 5000
};

function getRefundForRarity(rarity) {
  return REFUND_BY_RARITY[rarity] || 0;
}

const CARDS = [
  // THE SIMPSONS
  {
    code: "HOMER_COMMON",
    name: "Homer Simpson",
    show: "The Simpsons",
    rarity: "common",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518084046813532220/Homer_Simpson_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "BART_RARE",
    name: "Bart Simpson",
    show: "The Simpsons",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518084046478114938/Bart_Simpson_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "LISA_EPIC",
    name: "Lisa Simpson",
    show: "The Simpsons",
    rarity: "epic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083965276262430/LIsa_Simpson_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "MARGE_LEGENDARY",
    name: "Marge Simpson",
    show: "The Simpsons",
    rarity: "legendary",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083964915679294/Marge_Simpson_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "MOE_RARE",
    name: "Moe Szyslak",
    show: "The Simpsons",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083964554707004/Moe_Szyslak_Card.png?format=webp&quality=lossless&width=331&height=467"
  },

  // FAMILY GUY
  {
    code: "PETER_LEGENDARY",
    name: "Peter Griffin",
    show: "Family Guy",
    rarity: "legendary",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083964169093352/Peter_Griffin_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "LOIS_EPIC",
    name: "Lois Griffin",
    show: "Family Guy",
    rarity: "epic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083962356891679/Lois_Griffin_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "LOIS_EPIC_ALT",
    name: "Lois Griffin",
    show: "Family Guy",
    rarity: "epic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083381190066277/Lois_Griffin_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "QUAGMIRE_RARE",
    name: "Glenn Quagmire",
    show: "Family Guy",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083379881316464/Glenn_Quagmire_Card.png?format=webp&quality=lossless&width=331&height=467"
  },

  // THE CLEVELAND SHOW
  {
    code: "CLEVELAND_EPIC",
    name: "Cleveland Brown",
    show: "The Cleveland Show",
    rarity: "epic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083962713669662/Cleveland_Brown_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "CLEVELAND_EPIC_ALT",
    name: "Cleveland Brown",
    show: "The Cleveland Show",
    rarity: "epic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083381487865916/Cleveland_Brown_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "CLEVELAND_JR_RARE",
    name: "Cleveland Brown Jr.",
    show: "The Cleveland Show",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083147290513438/Cleveland_Brown_Jr._Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "ROBERTA_RARE",
    name: "Roberta Tubbs",
    show: "The Cleveland Show",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083147785437244/Roberta_Tubbs_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "RALLO_EPIC",
    name: "Rallo Tubbs",
    show: "The Cleveland Show",
    rarity: "epic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083148250874026/Rallo_Tubbs_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "DONNA_RARE",
    name: "Donna Tubbs",
    show: "The Cleveland Show",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083148624171068/Donna_Tubbs_Card.png?format=webp&quality=lossless&width=331&height=467"
  },

  // AMERICAN DAD
  {
    code: "STAN_LEGENDARY",
    name: "Stan Smith",
    show: "American Dad",
    rarity: "legendary",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083963061669938/Stan_Smith_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "STAN_LEGENDARY_ALT",
    name: "Stan Smith",
    show: "American Dad",
    rarity: "legendary",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083381814890687/Stan_Smith_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "FRANCINE_RARE",
    name: "Francine Smith",
    show: "American Dad",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083150163742720/Francine_Smith_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "HAYLEY_RARE",
    name: "Hayley Smith",
    show: "American Dad",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083149035475094/Hayley_Smith_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "STEVE_COMMON",
    name: "Steve Smith",
    show: "American Dad",
    rarity: "common",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083149471547552/Steve_Smith_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "ROGER_MYTHIC",
    name: "Roger",
    show: "American Dad",
    rarity: "mythic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083380334297198/Roger_Card.png?format=webp&quality=lossless&width=331&height=467"
  },

  // SOUTH PARK
  {
    code: "ERIC_LEGENDARY",
    name: "Eric Cartman",
    show: "South Park",
    rarity: "legendary",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083963393015898/Eric_Cartman_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "STAN_RARE",
    name: "Stan Marsh",
    show: "South Park",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083380623839312/Stan_Marsh_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "KYLE_RARE",
    name: "Kyle Broflovski",
    show: "South Park",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083151857975426/Kyle_Broflovski_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "KENNY_EPIC",
    name: "Kenny McCormick",
    show: "South Park",
    rarity: "epic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083151270903939/Kenny_McCormick_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "RANDY_RARE",
    name: "Randy Marsh",
    show: "South Park",
    rarity: "rare",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083150654214284/Randy_Marsh_Card.png?format=webp&quality=lossless&width=331&height=467"
  },

  // RICK AND MORTY
  {
    code: "RICK_MYTHIC",
    name: "Rick Sanchez",
    show: "Rick and Morty",
    rarity: "mythic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083963770638487/Rick_Sanchez_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "MORTY_EPIC",
    name: "Morty Smith",
    show: "Rick and Morty",
    rarity: "epic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083961946112151/Morty_Smith_Card.png?format=webp&quality=lossless&width=331&height=467"
  },
  {
    code: "MORTY_EPIC_ALT",
    name: "Morty Smith",
    show: "Rick and Morty",
    rarity: "epic",
    image: "https://media.discordapp.net/attachments/1518053564956803102/1518083380900532244/Morty_Smith_Card.png?format=webp&quality=lossless&width=331&height=467"
  }
];

function getRarityMeta(rarityName) {
  return RARITIES.find(r => r.name === rarityName) || RARITIES[0];
}

function rollRarity() {
  const totalWeight = RARITIES.reduce((sum, r) => sum + r.weight, 0);
  let roll = Math.random() * totalWeight;
  for (const r of RARITIES) {
    if (roll < r.weight) return r.name;
    roll -= r.weight;
  }
  return "common";
}

function getRandomCardByRarity(rarity) {
  const pool = CARDS.filter(c => c.rarity === rarity);
  if (pool.length === 0) {
    return CARDS[Math.floor(Math.random() * CARDS.length)];
  }
  return pool[Math.floor(Math.random() * pool.length)];
}

async function addCardToUser(userId, cardCode) {
  const existing = await pool.query(
    `SELECT quantity FROM user_cards WHERE user_id = $1 AND card_code = $2`,
    [userId, cardCode]
  );
  if (existing.rows.length === 0) {
    await pool.query(
      `INSERT INTO user_cards (user_id, card_code, quantity) VALUES ($1, $2, 1)`,
      [userId, cardCode]
    );
  } else {
    await pool.query(
      `UPDATE user_cards SET quantity = quantity + 1 WHERE user_id = $1 AND card_code = $2`,
      [userId, cardCode]
    );
  }
}

async function getUserCards(userId) {
  const res = await pool.query(
    `SELECT card_code, quantity FROM user_cards WHERE user_id = $1 ORDER BY card_code`,
    [userId]
  );
  return res.rows;
}

function getCardByCode(code) {
  return CARDS.find(c => c.code === code);
}

const PACK_PRICE = 3000;
const BUNDLE_PRICE = 11000;

function faceDownCard() {
  return "🟦";
}

function rarityColor(rarity) {
  const r = getRarityMeta(rarity);
  return r.color || 0xffffff;
}

async function animatePack(interaction, pulledCards, price, newBal, refund = 0) {
  await interaction.editReply({
    content: "🎴 Opening pack...",
    embeds: [
      new EmbedBuilder()
        .setTitle("🎁 Pack Opening")
        .setDescription(`${faceDownCard()} ${faceDownCard()} ${faceDownCard()}`)
        .setColor(0x444444)
    ]
  });

  for (let i = 0; i < pulledCards.length; i++) {
    await new Promise(res => setTimeout(res, 700));

    const reveal = pulledCards
      .map((c, idx) => (idx <= i ? c.name : faceDownCard()))
      .join(" | ");

    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle("🎁 Pack Opening")
          .setDescription(reveal)
          .setColor(0x888888)
      ]
    });
  }

  await new Promise(res => setTimeout(res, 800));

  const highest = pulledCards.slice().sort((a, b) =>
    RARITIES.findIndex(r => r.name === b.rarity) -
    RARITIES.findIndex(r => r.name === a.rarity)
  )[0];

  let desc =
    `Cost: **${price}** Bucks\n` +
    `💰 New Balance: **${newBal}**`;
  if (refund > 0) {
    desc += `\n♻️ Duplicate refund: **${refund}** Bucks`;
  }

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setTitle("🎉 Pack Results")
        .setDescription(desc)
        .setColor(rarityColor(highest.rarity))
        .addFields(
          ...pulledCards.map((card, i) => ({
            name: `Card ${i + 1}: ${card.name}`,
            value: `Show: **${card.show}**\nRarity: **${card.rarity.toUpperCase()}**`
          }))
        )
        .setImage(pulledCards[0].image)
    ]
  });

  for (let i = 1; i < pulledCards.length; i++) {
    await interaction.followUp({
      embeds: [
        new EmbedBuilder()
          .setTitle(pulledCards[i].name)
          .setImage(pulledCards[i].image)
          .setColor(rarityColor(pulledCards[i].rarity))
      ]
    });
  }
}

async function animateMythic(interaction, mythicCard, price, newBal, refund = 0) {
  await interaction.editReply({
    content: "🔥 **MYTHIC DETECTED…**",
    embeds: [
      new EmbedBuilder()
        .setTitle("❗ MYTHIC FOUND ❗")
        .setDescription("A mythic card is emerging...")
        .setColor(0xff0000)
    ]
  });

  for (let i = 0; i < 4; i++) {
    await new Promise(res => setTimeout(res, 300));
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle(i % 2 === 0 ? "❗ MYTHIC FOUND ❗" : "🔥🔥🔥")
          .setDescription("Power levels rising...")
          .setColor(i % 2 === 0 ? 0xff0000 : 0xffffff)
      ]
    });
  }

  await new Promise(res => setTimeout(res, 600));

  let desc =
    `You pulled a **MYTHIC** card!\n\n` +
    `**${mythicCard.name}**\n` +
    `Show: **${mythicCard.show}**\n` +
    `Rarity: **MYTHIC**\n\n` +
    `Cost: **${price}** Bucks\n` +
    `💰 New Balance: **${newBal}**`;
  if (refund > 0) {
    desc += `\n♻️ Duplicate refund: **${refund}** Bucks`;
  }

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setTitle("🌟 MYTHIC CARD PULLED! 🌟")
        .setDescription(desc)
        .setImage(mythicCard.image)
        .setColor(0xff0000)
    ]
  });
}

// ================= BOT + STATE =================
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
});
const deliveryLimiter = rateLimit({
  windowMs: DELIVERY_RATE_LIMIT_WINDOW_MS,
  max: DELIVERY_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many delivery requests." }
});

const app = express();
app.use(express.json());

app.get("/", (_req, res) => {
  res.status(200).send("GrubHub Gamble bot is running.");
});

app.post("/deliver", deliveryLimiter, async (req, res) => {
  try {
    const providedSecret = req.headers["x-delivery-secret"];
    if (!hasValidDeliverySecret(providedSecret)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { userId, discordId, amount, product, products, sessionId } = req.body;
    const targetUserId = userId || discordId;

    if (!targetUserId) {
      return res.status(400).json({ error: "Missing userId/discordId." });
    }

    const deliveryKey = sessionId || `manual-${crypto.randomUUID()}`;
    const existingDelivery = await pool.query(
      `SELECT id FROM deliveries WHERE delivery_key = $1`,
      [deliveryKey]
    );

    if (existingDelivery.rows.length > 0) {
      const existingUser = await getUser(targetUserId);
      return res.status(200).json({
        success: true,
        duplicate: true,
        userId: targetUserId,
        creditedAmount: 0,
        newBalance: existingUser.balance,
        highRollerPurchased: false,
        roleAssigned: false,
        roleAssignmentError: null,
        sessionId: deliveryKey
      });
    }

    const user = await getUser(targetUserId);

    let creditedAmount = 0;
    let highRollerPurchased = false;

    if (Array.isArray(products) && products.length > 0) {
      for (const item of products) {
        const quantity = Number.isInteger(item?.quantity) && item.quantity > 0 && item.quantity <= MAX_DELIVERY_QUANTITY ? item.quantity : 1;
        creditedAmount += (PRODUCT_AMOUNTS[item?.id] || 0) * quantity;
        if (item?.id === "high-roller-bundle" || item?.name === "high-roller-bundle") {
          highRollerPurchased = true;
        }
      }
    } else {
      if (Number.isInteger(amount) && amount > 0) creditedAmount += amount;
      if (product && PRODUCT_AMOUNTS[product]) creditedAmount += PRODUCT_AMOUNTS[product];
      if (product === "high-roller-bundle") highRollerPurchased = true;
    }

    let newBalance = user.balance;
    if (creditedAmount > 0) {
      newBalance = await updateBalance(targetUserId, creditedAmount);
    }

    let roleAssigned = false;
    let roleAssignmentError = null;

    if (highRollerPurchased && HIGH_ROLLER_ROLE_ID) {
      try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const member = await guild.members.fetch(targetUserId);
        await member.roles.add(HIGH_ROLLER_ROLE_ID);
        roleAssigned = true;
      } catch (error) {
        roleAssignmentError = error.message || "Failed to assign role";
        console.error("High Roller role assignment error:", error);
      }
    }

    let deliveredProduct = product || null;
    if (!deliveredProduct && Array.isArray(products)) {
      deliveredProduct = products.map(item => item?.id || item?.name).filter(Boolean).join(",") || null;
    }
    await pool.query(
      `INSERT INTO deliveries (delivery_key, user_id, amount, product, role_assigned)
       VALUES ($1, $2, $3, $4, $5)`,
      [deliveryKey, targetUserId, creditedAmount, deliveredProduct, roleAssigned ? 1 : 0]
    );

    return res.status(200).json({
      success: true,
      userId: targetUserId,
      creditedAmount,
      newBalance,
      highRollerPurchased,
      roleAssigned,
      roleAssignmentError,
      sessionId: deliveryKey
    });
  } catch (error) {
    console.error("Deliver route error:", error);
    return res.status(500).json({ error: "Internal server error." });
  }
});

app.listen(PORT, () => {
  console.log(`HTTP server listening on port ${PORT}`);
});

// ================= COMMANDS =================
const commands = [
  new SlashCommandBuilder().setName("balance").setDescription("Check your Bucks balance"),
  new SlashCommandBuilder().setName("addbucks").setDescription("Add Bucks to a user (staff only)").addUserOption(opt => opt.setName("user").setDescription("User to give Bucks to").setRequired(true)).addIntegerOption(opt => opt.setName("amount").setDescription("Amount of Bucks").setRequired(true)),
  new SlashCommandBuilder().setName("transfer").setDescription("Transfer Bucks to another member").addUserOption(opt => opt.setName("user").setDescription("Recipient").setRequired(true)).addIntegerOption(opt => opt.setName("amount").setDescription("Amount to transfer").setRequired(true)),
  new SlashCommandBuilder().setName("coinflip").setDescription("Flip a coin to gamble your Bucks").addIntegerOption(opt => opt.setName("amount").setDescription("Amount to bet").setRequired(true)),
  new SlashCommandBuilder().setName("roulette").setDescription("Play roulette").addStringOption(opt => opt.setName("bet").setDescription("Bet type").setRequired(true).addChoices({ name: "Red", value: "red" }, { name: "Black", value: "black" }, { name: "Green (0)", value: "green" })).addIntegerOption(opt => opt.setName("amount").setDescription("Amount to bet").setRequired(true)),
  new SlashCommandBuilder().setName("blackjack").setDescription("Play blackjack with Hit/Stand buttons").addIntegerOption(opt => opt.setName("amount").setDescription("Amount to bet").setRequired(true)),
  new SlashCommandBuilder().setName("slots").setDescription("Spin the slots").addIntegerOption(opt => opt.setName("amount").setDescription("Amount to bet").setRequired(true)),
  new SlashCommandBuilder().setName("rescue").setDescription("Try to win 2,000 Bucks with a memory match when broke"),
  new SlashCommandBuilder().setName("buy_pack").setDescription("Buy and open a single 3-card pack"),
  new SlashCommandBuilder().setName("buy_packs").setDescription("Buy and open FIVE packs (15 cards total)"),
  new SlashCommandBuilder().setName("my_cards").setDescription("View your card collection").addIntegerOption(opt => opt.setName("page").setDescription("Page number").setRequired(false)),
  new SlashCommandBuilder().setName("trade_request").setDescription("Request a card trade with another player").addUserOption(opt => opt.setName("user").setDescription("User to trade with").setRequired(true)).addStringOption(opt => opt.setName("your_card").setDescription("Card code you offer").setRequired(true)).addStringOption(opt => opt.setName("their_card").setDescription("Card code you want").setRequired(true)),
  new SlashCommandBuilder().setName("trade_accept").setDescription("Accept the pending trade"),
  new SlashCommandBuilder().setName("trade_decline").setDescription("Decline the pending trade"),
  new SlashCommandBuilder().setName("inventory").setDescription("View your card inventory or another member's inventory").addUserOption(opt => opt.setName("user").setDescription("User to view").setRequired(false)).addIntegerOption(opt => opt.setName("page").setDescription("Page number").setRequired(false)),
  new SlashCommandBuilder().setName("sell_card").setDescription("Sell a card back to the bot for Bucks").addStringOption(opt => opt.setName("card_code").setDescription("The card code you want to sell").setRequired(true)),
  new SlashCommandBuilder().setName("leaderboard").setDescription("View the top 10 richest players"),
  new SlashCommandBuilder().setName("ban").setDescription("Ban a member from the server (staff only)").addUserOption(opt => opt.setName("user").setDescription("Member to ban").setRequired(true)).addStringOption(opt => opt.setName("reason").setDescription("Reason for the ban").setRequired(false)),
  new SlashCommandBuilder().setName("unban").setDescription("Unban a user from the server (staff only)").addStringOption(opt => opt.setName("user_id").setDescription("User ID to unban").setRequired(true)).addStringOption(opt => opt.setName("reason").setDescription("Reason for the unban").setRequired(false)),
  new SlashCommandBuilder().setName("jackpot_start").setDescription("Start a 24-hour jackpot event (staff only)"),
  new SlashCommandBuilder().setName("jackpot_status").setDescription("View current jackpot event status and leaderboard"),
  new SlashCommandBuilder().setName("create_role").setDescription("Create a chameleon color-cycling role (staff only)").addStringOption(opt => opt.setName("name").setDescription("Name for the new role").setRequired(true)),
  new SlashCommandBuilder().setName("removebucks").setDescription("Remove Bucks from a user (staff only)").addUserOption(opt => opt.setName("user").setDescription("User to remove Bucks from").setRequired(true)).addIntegerOption(opt => opt.setName("amount").setDescription("Amount of Bucks to remove").setRequired(true)),
  new SlashCommandBuilder().setName("rps").setDescription("Start a Rock Paper Scissors duel (2 players)").addIntegerOption(opt => opt.setName("bet").setDescription("Amount to bet").setRequired(true)),
  new SlashCommandBuilder().setName("poker").setDescription(`Start a 5-card poker game (2–6 players, fixed ${POKER_BUY_IN.toLocaleString()} buy-in)`),
  new SlashCommandBuilder().setName("highlow").setDescription("Start a High-Lo guessing duel — closest guess wins (2 players)").addIntegerOption(opt => opt.setName("bet").setDescription("Amount to bet").setRequired(true))
];

client.once("clientReady", async (c) => {
  console.log(`${BOT_NAME} online as ${c.user.tag}`);
  try {
    await initDB();
  } catch (err) {
    console.error("Fatal: initDB failed on startup — bot may not function correctly:", err);
    return;
  }

  const rest = new REST({ version: "10" }).setToken(TOKEN);
  await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands.map(c => c.toJSON()) });

  const ch = await client.channels.fetch(VERIFY_CHANNEL);
  const messages = await ch.messages.fetch({ limit: 50 });
  messages.forEach(m => { if (m.author.id === client.user.id) m.delete().catch(() => {}); });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("verify").setLabel("Verify +10,000").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId("claim_daily").setLabel("Claim +250 (6h)").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("claim_24h").setLabel("Claim +20,000 (24h)").setStyle(ButtonStyle.Secondary)
  );

  const msg = await ch.send({
    embeds: [
      new EmbedBuilder().setTitle(BOT_NAME).setDescription("Press **Verify** once to get 10,000 Bucks.\nPress **Claim +250** every 6 hours.\nUse slash commands to gamble your Bucks.").setColor(0x00ff00)
    ],
    components: [row]
  });
  await msg.pin().catch(() => {});

  const packRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("pack_single").setLabel("Buy 1 Pack (3,000)").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId("pack_bundle").setLabel("Buy 5 Packs (11,000)").setStyle(ButtonStyle.Primary)
  );

  const packMessage = await ch.send({
    embeds: [
      new EmbedBuilder().setTitle("🎴 Card Pack Shop").setDescription("Buy packs to collect characters from:\n• The Simpsons\n• Family Guy\n• American Dad\n• South Park\n• Rick and Morty\n• The Cleveland Show\n\n**Choose a pack below:**").setImage("https://i.imgur.com/8bX8Q0B.png").setColor(0xffd700)
    ],
    components: [packRow]
  });
  await packMessage.pin().catch(() => {});

  const webstoreChannel = await client.channels.fetch(WEBSTORE_CHANNEL).catch(() => null);
  if (webstoreChannel?.isTextBased()) {
    await ensurePinnedLinkMessage(webstoreChannel, `🛒 **Webstore:** ${WEBSTORE_URL}`);
  }

  const ticketPanelCh = await client.channels.fetch(TICKET_PANEL_CHANNEL_ID).catch(err => {
    console.error("Failed to fetch ticket panel channel:", err);
    return null;
  });
  if (ticketPanelCh?.isTextBased()) {
    const recentMsgs = await ticketPanelCh.messages.fetch({ limit: 50 });
    const existingPanel = recentMsgs.find(m =>
      m.author.id === client.user.id &&
      m.components.some(row => row.components.some(c => c.customId === "ticket_type_select"))
    );
    if (existingPanel) {
      if (!existingPanel.pinned) {
        await existingPanel.pin().catch(err => console.error("Failed to pin existing ticket panel:", err));
      }
    } else {
      const ticketSelectRow = new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId("ticket_type_select")
          .setPlaceholder("Select a ticket type...")
          .addOptions(
            new StringSelectMenuOptionBuilder().setLabel("General").setValue("general").setDescription("General support"),
            new StringSelectMenuOptionBuilder().setLabel("Billing").setValue("billing").setDescription("Billing support"),
            new StringSelectMenuOptionBuilder().setLabel("Report").setValue("report").setDescription("Report a user or issue"),
            new StringSelectMenuOptionBuilder().setLabel("Other").setValue("other").setDescription("Other inquiries")
          )
      );
      const ticketPanelMsg = await ticketPanelCh.send({
        embeds: [
          new EmbedBuilder()
            .setTitle("🎫 Support Tickets")
            .setDescription("Select a category below to open a support ticket.\nA staff member will assist you shortly.")
            .setColor(0x5865f2)
        ],
        components: [ticketSelectRow]
      });
      await ticketPanelMsg.pin().catch(err => console.error("Failed to pin ticket panel:", err));
    }
  }

  const guild = await client.guilds.fetch(GUILD_ID).catch(() => null);
  if (guild) {
    await loadChameleonRoles(guild).catch(err => console.error("Failed to load chameleon roles on startup:", err));
  }
});

// Resume chameleon color cycling after a reconnect/shard resume
client.on("shardResume", async () => {
  const guild = await client.guilds.fetch(GUILD_ID).catch(() => null);
  if (guild) {
    await loadChameleonRoles(guild).catch(err => console.error("Failed to reload chameleon roles on resume:", err));
  }
});

function hasStaffRole(member) {
  return STAFF_ROLE_IDS.some(id => member.roles.cache.has(id));
}

function memberHasRole(member, roleId) {
  if (!member || !roleId) return false;
  if (member.roles?.cache) return member.roles.cache.has(roleId);
  if (Array.isArray(member.roles)) return member.roles.includes(roleId);
  return false;
}

function getHighRollerConfig(interaction) {
  const highRoller = interaction.channelId === HIGH_ROLLER_CHANNEL_ID && memberHasRole(interaction.member, HIGH_ROLLER_ROLE_ID);
  return {
    highRoller,
    minBet: highRoller ? HIGH_ROLLER_MIN_BET : 1
  };
}

function isValidHighRollerBetAmount(amount) {
  return (amount * HIGH_ROLLER_TOTAL_PAYOUT_NUMERATOR) % HIGH_ROLLER_TOTAL_PAYOUT_DENOMINATOR === 0;
}

function getHighRollerTotalPayout(amount) {
  return (amount * HIGH_ROLLER_TOTAL_PAYOUT_NUMERATOR) / HIGH_ROLLER_TOTAL_PAYOUT_DENOMINATOR;
}

function getHighRollerWinDelta(amount) {
  return getHighRollerTotalPayout(amount) - amount;
}

async function sendToLogChannel(payload) {
  const logChannel = await client.channels.fetch(LOG_CHANNEL_ID).catch(err => {
    console.error("Failed to fetch log channel:", err);
    return null;
  });
  if (!logChannel?.isTextBased()) return;
  await logChannel.send(payload).catch(err => {
    console.error("Failed to send log message:", err);
  });
}

async function getActiveJackpot() {
  const res = await pool.query(`SELECT id, started_by, start_channel_id, start_ts, end_ts, pool, active, winner_user_id, winner_gain, finalized_at FROM jackpot_events WHERE active = 1 ORDER BY id DESC LIMIT 1`);
  return res.rows[0] || null;
}

async function ensureJackpotEntry(eventId, userId, currentBalance) {
  await pool.query(
    `INSERT INTO jackpot_entries (event_id, user_id, baseline_balance, created_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_id, user_id) DO NOTHING`,
    [eventId, userId, currentBalance, Date.now()]
  );
}

async function buildJackpotLeaderboard(eventId, limit = 10) {
  const res = await pool.query(
    `SELECT e.user_id, (u.balance - e.baseline_balance) AS gain
     FROM jackpot_entries e
     JOIN users u ON u.id = e.user_id
     WHERE e.event_id = $1
     ORDER BY gain DESC, e.created_at ASC
     LIMIT $2`,
    [eventId, limit]
  );
  return res.rows;
}

async function finalizeExpiredJackpot(fallbackChannel = null) {
  const active = await getActiveJackpot();
  if (!active) return null;

  const now = Date.now();
  if (now < Number(active.end_ts)) return null;

  const leaderboard = await buildJackpotLeaderboard(active.id, 1);
  const winner = leaderboard[0] || null;
  const winnerUserId = winner ? winner.user_id : null;
  const winnerGain = winner ? Number(winner.gain) : 0;

  const finalizeRes = await pool.query(
    `UPDATE jackpot_events
     SET active = 0, winner_user_id = $2, winner_gain = $3, finalized_at = $4
     WHERE id = $1 AND active = 1
     RETURNING *`,
    [active.id, winnerUserId, winnerGain, now]
  );
  if (finalizeRes.rows.length === 0) return null;

  const poolAmount = Number(active.pool) || 0;
  if (winnerUserId && poolAmount > 0) {
    await getUser(winnerUserId);
    await updateBalance(winnerUserId, poolAmount);
  }

  let announceChannel = null;
  if (active.start_channel_id) {
    announceChannel = await client.channels.fetch(active.start_channel_id).catch(() => null);
  }
  if (!announceChannel && fallbackChannel?.isTextBased?.()) {
    announceChannel = fallbackChannel;
  }
  if (announceChannel?.isTextBased()) {
    const winnerText = winnerUserId ? `<@${winnerUserId}>` : "No winner";
    const gainText = winnerUserId ? ` with **${winnerGain}** Bucks gained` : "";
    const payoutText = winnerUserId && poolAmount > 0 ? ` and won **${poolAmount}** Bucks` : "";
    await announceChannel.send(`🏁 **Jackpot Event Ended!** Winner: ${winnerText}${gainText}${payoutText}.`).catch(() => {});
  }

  return { ...active, winnerUserId, winnerGain, poolAmount };
}

async function registerJackpotParticipant(userId, currentBalance, fallbackChannel = null) {
  await finalizeExpiredJackpot(fallbackChannel);
  const active = await getActiveJackpot();
  if (!active) return null;
  await ensureJackpotEntry(active.id, userId, currentBalance);
  return active;
}

async function updateJackpotPoolOnLoss(amountLost, fallbackChannel = null) {
  if (amountLost <= 0) return;
  await finalizeExpiredJackpot(fallbackChannel);
  const active = await getActiveJackpot();
  if (!active) return;
  await pool.query(`UPDATE jackpot_events SET pool = pool + $1 WHERE id = $2 AND active = 1`, [amountLost, active.id]);
}

function rouletteSpin() {
  const num = Math.floor(Math.random() * 37);
  let color = "green";
  if (num !== 0) {
    const reds = [1,3,5,7,9,12,14,16,18,19,21,23,25,27,30,32,34,36];
    color = reds.includes(num) ? "red" : "black";
  }
  return { num, color };
}

const slotSymbols = ["🍒", "🍋", "🍇", "⭐", "💎"];
function spinSlots() {
  const reels = [
    slotSymbols[Math.floor(Math.random() * slotSymbols.length)],
    slotSymbols[Math.floor(Math.random() * slotSymbols.length)],
    slotSymbols[Math.floor(Math.random() * slotSymbols.length)]
  ];
  let payoutMult = 0;
  if (reels[0] === reels[1] && reels[1] === reels[2]) payoutMult = reels[0] === "💎" ? 10 : 5;
  else if (reels[0] === reels[1] || reels[1] === reels[2] || reels[0] === reels[2]) payoutMult = 2;
  return { reels, payoutMult };
}

function createRescueBoard() {
  const icons = ["🍎", "🍌", "🍇", "🍒"];
  const pairs = [...icons, ...icons];
  for (let i = pairs.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pairs[i], pairs[j]] = [pairs[j], pairs[i]];
  }
  return pairs;
}

function renderRescueBoard(game) {
  return game.board
    .map((icon, idx) => {
      if (game.matched.includes(idx)) return `||${icon}||`;
      if (game.flipped.includes(idx)) return icon;
      return `\`${idx + 1}\``;
    })
    .join(" ");
}

function rescueButtons() {
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("rescue_1").setLabel("1").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("rescue_2").setLabel("2").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("rescue_3").setLabel("3").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("rescue_4").setLabel("4").setStyle(ButtonStyle.Primary)
  );
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("rescue_5").setLabel("5").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("rescue_6").setLabel("6").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("rescue_7").setLabel("7").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("rescue_8").setLabel("8").setStyle(ButtonStyle.Primary)
  );
  return [row1, row2];
}

// ================= TICKET HELPERS =================
function formatTicketLabel(ticketType) {
  return ticketType.charAt(0).toUpperCase() + ticketType.slice(1);
}

async function getNextTicketNumber() {
  const res = await pool.query(`SELECT nextval('ticket_number_seq') AS next`);
  return parseInt(res.rows[0].next, 10);
}

client.on("guildMemberAdd", async member => {
  const welcomeChannel = await client.channels.fetch(WELCOME_CHANNEL_ID).catch(err => {
    console.error("Failed to fetch welcome channel:", err);
    return null;
  });
  if (welcomeChannel?.isTextBased()) {
    await welcomeChannel.send(`👋 Welcome <@${member.id}> to the server!`).catch(err => {
      console.error("Failed to send welcome message:", err);
    });
  }
  await sendToLogChannel({
    embeds: [
      new EmbedBuilder()
        .setTitle("👋 Member Joined")
        .addFields(
          { name: "Member", value: `<@${member.id}>`, inline: true },
          { name: "User ID", value: member.id, inline: true },
          { name: "Joined At", value: (member.joinedAt || new Date()).toUTCString(), inline: false }
        )
        .setColor(0x57f287)
        .setTimestamp()
    ]
  });
});

client.on("interactionCreate", async interaction => {
  try {
    if (interaction.isButton() && interaction.customId.startsWith("inv_")) {
      const parts = interaction.customId.split("_");
      const targetId = parts[1];
      const page = parseInt(parts[2], 10) || 1;
      const target = await client.users.fetch(targetId).catch(() => null);
      if (!target) return interaction.update({ content: "User not found.", embeds: [], components: [] }).catch(() => {});
      const perPage = 10;
      const allCards = await getUserCards(targetId);
      if (allCards.length === 0) return interaction.update({ content: targetId === interaction.user.id ? "📭 You don't own any cards yet." : `📭 **${target.username}** doesn't own any cards.`, embeds: [], components: [] }).catch(() => {});
      const totalPages = Math.max(1, Math.ceil(allCards.length / perPage));
      const clampedPage = Math.min(Math.max(page, 1), totalPages);
      const start = (clampedPage - 1) * perPage;
      const slice = allCards.slice(start, start + perPage);
      const lines = slice.map(row => { const card = getCardByCode(row.card_code); if (!card) return `\`${row.card_code}\` x${row.quantity}`; return `**${card.name}** (${card.show}) — *${card.rarity.toUpperCase()}* x${row.quantity}`; });
      const embed = new EmbedBuilder().setTitle(targetId === interaction.user.id ? `📚 Your Inventory (Page ${clampedPage}/${totalPages})` : `📚 ${target.username}'s Inventory (Page ${clampedPage}/${totalPages})`).setDescription(lines.join("\n")).setColor(0x00bcd4).setThumbnail(target.displayAvatarURL());
      const components = [];
      if (totalPages > 1) {
        const row = new ActionRowBuilder();
        if (clampedPage > 1) row.addComponents(new ButtonBuilder().setCustomId(`inv_${targetId}_${clampedPage - 1}`).setLabel("Previous").setStyle(ButtonStyle.Secondary));
        if (clampedPage < totalPages) row.addComponents(new ButtonBuilder().setCustomId(`inv_${targetId}_${clampedPage + 1}`).setLabel("Next").setStyle(ButtonStyle.Secondary));
        components.push(row);
      }
      return interaction.update({ embeds: [embed], components }).catch(() => {});
    }

    // pkr_raise_ must open a modal — handle BEFORE the general defer block
    if (interaction.isButton() && interaction.customId.startsWith("pkr_raise_")) {
      const lobbyId = interaction.customId.slice("pkr_raise_".length);
      const game = activeMultiplayerGames.get(lobbyId);
      if (!game || game.type !== "poker") {
        return interaction.reply({ content: "❌ This poker game no longer exists.", flags: MessageFlags.Ephemeral }).catch(() => {});
      }
      const uid = interaction.user.id;
      const current = game.players[game.turnIndex];
      if (!current || current.id !== uid) {
        return interaction.reply({ content: "❌ It's not your turn.", flags: MessageFlags.Ephemeral }).catch(() => {});
      }
      const modal = new ModalBuilder().setCustomId(`pkr_raise_modal_${lobbyId}`).setTitle("Poker: Raise Amount");
      const input = new TextInputBuilder()
        .setCustomId("pkr_raise_amount")
        .setLabel("How much do you want to raise by?")
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(12);
      modal.addComponents(new ActionRowBuilder().addComponents(input));
      return interaction.showModal(modal).catch(() => {});
    }

    // hl_guess_ must open a modal — handle BEFORE the general defer block
    if (interaction.isButton() && interaction.customId.startsWith("hl_guess_")) {
      const lobbyId = interaction.customId.slice("hl_guess_".length);
      const game = activeMultiplayerGames.get(lobbyId);
      if (!game || game.type !== "highlow") {
        return interaction.reply({ content: "❌ This game no longer exists.", flags: MessageFlags.Ephemeral }).catch(() => {});
      }
      const uid = interaction.user.id;
      if (!game.players.some(p => p.id === uid)) {
        return interaction.reply({ content: "❌ You are not a participant in this game.", flags: MessageFlags.Ephemeral }).catch(() => {});
      }
      if (game.guesses[uid] !== undefined) {
        return interaction.reply({ content: "✅ You already submitted your guess!", flags: MessageFlags.Ephemeral }).catch(() => {});
      }
      const modal = new ModalBuilder().setCustomId(`hl_modal_${lobbyId}`).setTitle("High-Lo: Submit Your Guess");
      const input = new TextInputBuilder()
        .setCustomId("hl_input")
        .setLabel("Enter a number between 1 and 100")
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(3);
      modal.addComponents(new ActionRowBuilder().addComponents(input));
      return interaction.showModal(modal).catch(() => {});
    }

    if (interaction.isButton()) {
      const id = interaction.customId;
      const userId = interaction.user.id;
      if (id === "pack_single" || id === "pack_bundle" || id.startsWith("bj_")) await interaction.deferReply();
      else if (id.startsWith("rescue_")) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      else await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const user = await getUser(userId);
      if (id === "verify") { if (user.verified === 1) return interaction.editReply("❌ You already claimed your verify bonus."); await updateBalance(userId, 10000); await setVerified(userId); const newBal = (await getUser(userId)).balance; return interaction.editReply(`✅ Verified! You received **10,000** Bucks.\n💰 Balance: **${newBal}**`); }
      if (id === "claim_daily") { const now = Date.now(); const cooldown = 6 * 60 * 60 * 1000; const lastTs = user.lastClaim || user.lastclaim || 0; if (now - lastTs < cooldown) { const left = cooldown - (now - lastTs); const h = Math.floor(left / 3600000); const m = Math.floor((left % 3600000) / 60000); return interaction.editReply(`⏳ You can claim again in **${h}h ${m}m**.`); } await updateBalance(userId, 250); await setLastClaim(userId, now); const newBal = (await getUser(userId)).balance; return interaction.editReply(`💰 You claimed **250** Bucks!\n💰 Balance: **${newBal}**`); }
      if (id === "claim_24h") { const now = Date.now(); const cooldown = 24 * 60 * 60 * 1000; const lastTs = user.lastdailyclaim || 0; if (now - lastTs < cooldown) { const left = cooldown - (now - lastTs); const h = Math.floor(left / 3600000); const m = Math.floor((left % 3600000) / 60000); return interaction.editReply(`⏳ You can claim your daily bonus again in **${h}h ${m}m**.`); } await updateBalance(userId, 20000); await setLastDailyClaim(userId, now); const newBal = (await getUser(userId)).balance; return interaction.editReply(`💰 You claimed your daily **20,000** Bucks!\n💰 Balance: **${newBal}**`); }
      if (id === "ticket_close") { const ticketRecord = await pool.query(`SELECT user_id, ticket_type FROM tickets WHERE channel_id = $1`, [interaction.channelId]); if (ticketRecord.rows.length === 0) return interaction.editReply("❌ This is not a tracked ticket channel."); const { user_id: openerId, ticket_type: ticketType } = ticketRecord.rows[0]; if (userId !== openerId && !hasStaffRole(interaction.member)) return interaction.editReply("❌ Only the ticket opener or staff can close this ticket."); const logChannel = await client.channels.fetch(TICKET_LOG_CHANNEL_ID).catch(err => { console.error("Failed to fetch ticket log channel:", err); return null; }); if (logChannel?.isTextBased()) { await logChannel.send({ embeds: [new EmbedBuilder().setTitle("🎫 Ticket Closed").addFields({ name: "Opener", value: `<@${openerId}>`, inline: true }, { name: "Type", value: ticketType || "unknown", inline: true }, { name: "Channel", value: interaction.channel.name, inline: true }, { name: "Closed By", value: `<@${userId}>`, inline: true }, { name: "Closed At", value: new Date().toUTCString(), inline: false }).setColor(0xff0000).setTimestamp()] }).catch(err => console.error("Failed to send ticket log:", err)); } await sendToLogChannel({ embeds: [new EmbedBuilder().setTitle("🎫 Ticket Closed").addFields({ name: "Actor", value: `<@${userId}>`, inline: true }, { name: "Opener", value: `<@${openerId}>`, inline: true }, { name: "Type", value: ticketType || "unknown", inline: true }, { name: "Channel", value: interaction.channel?.name || interaction.channelId, inline: true }, { name: "Closed At", value: new Date().toUTCString(), inline: false }).setColor(0xff0000).setTimestamp()] }); await pool.query(`DELETE FROM tickets WHERE channel_id = $1`, [interaction.channelId]); await interaction.editReply("🔒 Closing ticket...").catch(() => {}); await interaction.channel.delete().catch(err => console.error("Failed to delete ticket channel:", err)); return; }
      if (id.startsWith("bj_")) {
        await finalizeExpiredJackpot(interaction.channel);
        const game = blackjackGames[userId];
        if (!game) return interaction.editReply("❌ You have no active blackjack game.");
        await registerJackpotParticipant(userId, user.balance, interaction.channel);
        if (id === "bj_hit") {
          game.playerHand.push(drawCard());
          const playerVal = handValue(game.playerHand);
          if (playerVal > 21) {
            delete blackjackGames[userId];
            const newBal = await updateBalance(userId, -game.bet);
            await updateJackpotPoolOnLoss(game.bet, interaction.channel);
            return interaction.editReply(`💥 **Bust!**\nYour hand: ${formatHand(game.playerHand)} (${playerVal})\n❌ You lose **${game.bet}** Bucks.\n💰 Balance: **${newBal}**`);
          }
          return interaction.editReply({ content: `🃏 **Blackjack**\nYour hand: ${formatHand(game.playerHand)} (${playerVal})\nDealer shows: ${game.dealerHand[0].rank}${game.dealerHand[0].suit}`, components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("bj_hit").setLabel("Hit").setStyle(ButtonStyle.Primary), new ButtonBuilder().setCustomId("bj_stand").setLabel("Stand").setStyle(ButtonStyle.Success))] });
        }
        if (id === "bj_stand") {
          let dealerVal = handValue(game.dealerHand);
          while (dealerVal < 17) {
            game.dealerHand.push(drawCard());
            dealerVal = handValue(game.dealerHand);
          }
          const playerVal = handValue(game.playerHand);
          let result;
          if (dealerVal > 21) result = "win";
          else if (playerVal > dealerVal) result = "win";
          else if (playerVal < dealerVal) result = "lose";
          else result = "push";
          let delta = 0;
          if (result === "win") delta = game.winDelta ?? game.bet;
          if (result === "lose") delta = -game.bet;
          delete blackjackGames[userId];
          const newBal = await updateBalance(userId, delta);
          if (result === "lose") await updateJackpotPoolOnLoss(game.bet, interaction.channel);
          return interaction.editReply(`🎴 **Blackjack Results**\nYour hand: ${formatHand(game.playerHand)} (${playerVal})\nDealer hand: ${formatHand(game.dealerHand)} (${dealerVal})\n\n${result === "win" ? `✅ You win **${game.winDisplayAmount ?? game.bet}** Bucks!` : result === "lose" ? `❌ You lose **${game.bet}** Bucks.` : `🤝 Push — your bet is returned.`}\n💰 Balance: **${newBal}**`);
        }
      }
      if (id.startsWith("rescue_")) { const game = rescueGames[userId]; if (!game) return interaction.editReply({ content: "❌ You have no active rescue game.", components: [] }); const index = parseInt(id.split("_")[1], 10) - 1; if (Number.isNaN(index) || index < 0 || index >= game.board.length) return interaction.editReply({ content: "Invalid tile.", components: rescueButtons() }); if (game.matched.includes(index) || game.flipped.includes(index)) return interaction.editReply({ content: "Choose a different tile.", components: rescueButtons() }); game.flipped.push(index); if (game.flipped.length === 2) { const [a, b] = game.flipped; if (game.board[a] === game.board[b]) { game.matched.push(a, b); game.flipped = []; if (game.matched.length === game.board.length) { delete rescueGames[userId]; const newBal = await updateBalance(userId, 2000); return interaction.editReply({ content: `🎉 You matched all pairs and won **2,000** Bucks!\n💰 Balance: **${newBal}**`, components: [] }); } } else { const view = renderRescueBoard(game); await interaction.editReply({ content: `Not a match.\n${view}`, components: rescueButtons() }); await new Promise(res => setTimeout(res, 1000)); game.flipped = []; } } const view = renderRescueBoard(game); return interaction.editReply({ content: view, components: rescueButtons() }); }
      if (id.startsWith("sell_accept_")) { const parts = id.split("_"); const offer = parseInt(parts.pop(), 10); const cardCode = parts.slice(2).join("_"); const userCards = await getUserCards(userId); const owned = userCards.find(c => c.card_code === cardCode && c.quantity > 0); if (!owned) return interaction.editReply("❌ You no longer own that card."); await pool.query(`UPDATE user_cards SET quantity = quantity - 1 WHERE user_id = $1 AND card_code = $2`, [userId, cardCode]); const newBal = await updateBalance(userId, offer); return interaction.editReply(`✅ Sold **${cardCode}** for **${offer} Bucks**!\n💰 New Balance: **${newBal}**`); }
      if (id === "sell_decline") return interaction.editReply("❌ Sale cancelled.");
      if (id === "pack_single" || id === "pack_bundle") { const packs = id === "pack_single" ? 1 : 5; const price = id === "pack_single" ? PACK_PRICE : BUNDLE_PRICE; const current = await getUser(userId); if (current.balance < price) return interaction.editReply("❌ You don't have enough Bucks for that."); await updateBalance(userId, -price); let newBal = (await getUser(userId)).balance; const pulledCards = []; let totalRefund = 0; for (let i = 0; i < packs * 3; i++) { const rarity = rollRarity(); const card = getRandomCardByRarity(rarity); pulledCards.push(card); const existing = await pool.query(`SELECT quantity FROM user_cards WHERE user_id = $1 AND card_code = $2`, [userId, card.code]); if (existing.rows.length > 0) { const refund = getRefundForRarity(card.rarity); totalRefund += refund; await updateBalance(userId, refund); } else { await addCardToUser(userId, card.code); } } newBal = (await getUser(userId)).balance; const mythic = pulledCards.find(c => c.rarity === "mythic"); if (mythic) await animateMythic(interaction, mythic, price, newBal, totalRefund); else await animatePack(interaction, pulledCards, price, newBal, totalRefund); return; }

      // ---- MULTIPLAYER LOBBY BUTTONS ----
      if (id.startsWith("mp_join_")) {
        const lobbyId = id.slice("mp_join_".length);
        const lobby = multiplayerLobbies.get(lobbyId);
        if (!lobby) return interaction.editReply("❌ This lobby no longer exists.");
        if (lobby.players.some(p => p.id === userId)) return interaction.editReply("❌ You are already in this lobby.");
        if (lobby.players.length >= lobby.maxPlayers) return interaction.editReply("❌ This lobby is already full.");
        const joinerData = await getUser(userId);
        if (joinerData.balance < lobby.bet) return interaction.editReply(`❌ You need at least **${lobby.bet.toLocaleString()}** Bucks to join. Your balance: **${joinerData.balance.toLocaleString()}**.`);
        lobby.players.push({ id: userId, username: interaction.user.username });
        const isFull = lobby.players.length >= lobby.maxPlayers;
        if (isFull) {
          await interaction.editReply(`✅ You joined! Starting game now…`);
          const ch2 = await client.channels.fetch(lobby.channelId).catch(() => null);
          const msg2 = ch2?.isTextBased() ? await ch2.messages.fetch(lobby.messageId).catch(() => null) : null;
          if (msg2) await msg2.edit({ embeds: [buildLobbyEmbed(lobby)], components: [] }).catch(() => {});
          await launchMultiplayerGame(lobby);
        } else {
          const ch2 = await client.channels.fetch(lobby.channelId).catch(() => null);
          const msg2 = ch2?.isTextBased() ? await ch2.messages.fetch(lobby.messageId).catch(() => null) : null;
          if (msg2) await msg2.edit({ embeds: [buildLobbyEmbed(lobby)], components: buildLobbyComponents(lobby) }).catch(() => {});
          return interaction.editReply(`✅ You joined the lobby! (${lobby.players.length}/${lobby.maxPlayers} players)`);
        }
        return;
      }
      if (id.startsWith("mp_cancel_")) {
        const lobbyId = id.slice("mp_cancel_".length);
        const lobby = multiplayerLobbies.get(lobbyId);
        if (!lobby) return interaction.editReply("❌ This lobby no longer exists.");
        if (lobby.hostId !== userId) return interaction.editReply("❌ Only the host can cancel this lobby.");
        if (lobby.timeoutId) clearTimeout(lobby.timeoutId);
        multiplayerLobbies.delete(lobbyId);
        const ch2 = await client.channels.fetch(lobby.channelId).catch(() => null);
        const msg2 = ch2?.isTextBased() ? await ch2.messages.fetch(lobby.messageId).catch(() => null) : null;
        if (msg2) {
          await msg2.edit({
            embeds: [new EmbedBuilder().setTitle("🎮 Lobby Cancelled").setDescription("The host cancelled this lobby. No Bucks were charged.").setColor(0xed4245)],
            components: []
          }).catch(() => {});
        }
        return interaction.editReply("✅ Lobby cancelled. No Bucks were charged.");
      }
      if (id.startsWith("mp_start_")) {
        const lobbyId = id.slice("mp_start_".length);
        const lobby = multiplayerLobbies.get(lobbyId);
        if (!lobby) return interaction.editReply("❌ This lobby no longer exists.");
        if (lobby.hostId !== userId) return interaction.editReply("❌ Only the host can start the game.");
        if (lobby.players.length < lobby.minPlayers) return interaction.editReply(`❌ Need at least ${lobby.minPlayers} players to start.`);
        await interaction.editReply("🎮 Starting game…");
        await launchMultiplayerGame(lobby);
        return;
      }
      if (id.startsWith("rps_pick_")) {
        const parts = id.split("_");
        const choice = parts[parts.length - 1];
        const lobbyId = parts.slice(2, parts.length - 1).join("_");
        const game = activeMultiplayerGames.get(lobbyId);
        if (!game || game.type !== "rps") return interaction.editReply("❌ This game no longer exists.");
        if (!game.players.some(p => p.id === userId)) return interaction.editReply("❌ You are not a participant in this game.");
        if (game.choices[userId]) return interaction.editReply("✅ You already made your choice! Waiting for your opponent…");
        if (!["rock", "paper", "scissors"].includes(choice)) return interaction.editReply("❌ Invalid choice.");
        game.choices[userId] = choice;
        const emoji = { rock: "🪨", paper: "📄", scissors: "✂️" };
        await interaction.editReply(`✅ You chose **${emoji[choice]} ${choice}**! Waiting for your opponent…`);
        if (Object.keys(game.choices).length === game.players.length) {
          await resolveRPS(lobbyId);
        }
        return;
      }
      if (id.startsWith("pkr_act_")) {
        const parts = id.split("_");
        const action = parts[parts.length - 1];
        const lobbyId = parts.slice(2, parts.length - 1).join("_");
        const game = activeMultiplayerGames.get(lobbyId);
        if (!game || game.type !== "poker") return interaction.editReply("❌ This poker game no longer exists.");
        if (!game.players.some(p => p.id === userId)) return interaction.editReply("❌ You are not a participant in this poker game.");
        const normalized = action === "check" ? "check" : action === "call" ? "call" : action === "fold" ? "fold" : action === "allin" ? "allin" : null;
        if (!normalized) return interaction.editReply("❌ Invalid poker action.");
        const result = await processPokerAction(lobbyId, userId, normalized);
        return interaction.editReply(result.msg);
      }

      return;
    }

    // ---- POKER MODAL SUBMIT ----
    if (interaction.isModalSubmit() && interaction.customId.startsWith("pkr_raise_modal_")) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const lobbyId = interaction.customId.slice("pkr_raise_modal_".length);
      const game = activeMultiplayerGames.get(lobbyId);
      if (!game || game.type !== "poker") return interaction.editReply("❌ This poker game no longer exists.");
      const uid = interaction.user.id;
      if (!game.players.some(p => p.id === uid)) return interaction.editReply("❌ You are not a participant in this poker game.");
      const rawVal = interaction.fields.getTextInputValue("pkr_raise_amount").trim();
      const raiseAmount = parseInt(rawVal, 10);
      if (isNaN(raiseAmount) || raiseAmount <= 0) return interaction.editReply("❌ Enter a valid whole-number raise amount greater than 0.");
      const result = await processPokerAction(lobbyId, uid, "raise", raiseAmount);
      return interaction.editReply(result.msg);
    }

    // ---- HIGH-LOW MODAL SUBMIT ----
    if (interaction.isModalSubmit() && interaction.customId.startsWith("hl_modal_")) {
      await interaction.deferReply();
      const lobbyId = interaction.customId.slice("hl_modal_".length);
      const game = activeMultiplayerGames.get(lobbyId);
      if (!game || game.type !== "highlow") return interaction.editReply("❌ This game no longer exists.");
      const uid = interaction.user.id;
      if (!game.players.some(p => p.id === uid)) return interaction.editReply("❌ You are not a participant in this game.");
      if (game.guesses[uid] !== undefined) return interaction.editReply("✅ You already submitted your guess!");
      const rawVal = interaction.fields.getTextInputValue("hl_input").trim();
      const guess = parseInt(rawVal, 10);
      if (isNaN(guess) || guess < 1 || guess > 100) return interaction.editReply("❌ Please enter a valid whole number between 1 and 100.");
      game.guesses[uid] = guess;
      await interaction.editReply(`✅ Your guess of **${guess}** has been recorded! Waiting for opponent…`);
      if (Object.keys(game.guesses).length === game.players.length) {
        await resolveHighLow(lobbyId);
      }
      return;
    }

    if (interaction.isStringSelectMenu() && interaction.customId === "ticket_type_select") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const userId = interaction.user.id;
      const ticketType = interaction.values[0];
      const guild = interaction.guild;
      if (!guild) return interaction.editReply("❌ Guild unavailable. Please try again.");
      const existing = await pool.query(`SELECT channel_id FROM tickets WHERE user_id = $1`, [userId]);
      if (existing.rows.length > 0) {
        const existingChannelId = existing.rows[0].channel_id;
        const existingChannel = await guild.channels.fetch(existingChannelId).catch(() => null);
        if (existingChannel) {
          return interaction.editReply(`❌ You already have an open ticket: <#${existingChannelId}>`);
        }
        // Channel no longer exists — delete the stale DB row and continue
        await pool.query(`DELETE FROM tickets WHERE user_id = $1`, [userId]).catch(err => console.error("Failed to delete stale ticket record for user:", userId, err));
      }
      const category = await guild.channels.fetch(TICKET_CATEGORY_ID).catch(() => null);
      if (!category || category.type !== ChannelType.GuildCategory) {
        console.error("Ticket category is invalid or not found:", TICKET_CATEGORY_ID, category?.type);
        return interaction.editReply("❌ Ticket category is misconfigured. Please contact staff.");
      }
      const me = await guild.members.fetchMe();
      const perms = category.permissionsFor(me);
      if (!perms?.has(PermissionsBitField.Flags.ViewChannel) || !perms?.has(PermissionsBitField.Flags.ManageChannels)) {
        console.error("Bot is missing ViewChannel or ManageChannels in ticket category:", TICKET_CATEGORY_ID, { view: perms?.has(PermissionsBitField.Flags.ViewChannel), manageChannels: perms?.has(PermissionsBitField.Flags.ManageChannels) });
        return interaction.editReply("❌ I'm missing permissions to create tickets in that category. Please contact staff.");
      }
      const ticketNumber = await getNextTicketNumber();
      // Zero-pad to at least 3 digits; numbers above 999 will naturally exceed 3 digits (e.g. billing-1000)
      const channelName = `${ticketType}-${String(ticketNumber).padStart(3, "0")}`;
      const permissionOverwrites = [
        { id: guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel] },
        { id: me.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.ReadMessageHistory, PermissionsBitField.Flags.EmbedLinks] },
        { id: userId, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.ReadMessageHistory] },
        ...STAFF_ROLE_IDS.map(roleId => ({ id: roleId, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.ReadMessageHistory] }))
      ];
      const ticketChannel = await guild.channels.create({ name: channelName, type: ChannelType.GuildText, parent: TICKET_CATEGORY_ID, permissionOverwrites }).catch(err => { console.error("Failed to create ticket channel:", err); return null; });
      if (!ticketChannel) return interaction.editReply("❌ Failed to create ticket channel. Please contact staff.");
      try {
        await pool.query(`INSERT INTO tickets (user_id, channel_id, ticket_type, timestamp, ticket_number) VALUES ($1, $2, $3, $4, $5)`, [userId, ticketChannel.id, ticketType, Date.now(), ticketNumber]);
      } catch (dbErr) {
        console.error("Failed to save ticket record, cleaning up channel:", dbErr);
        await ticketChannel.delete().catch(err => console.error("Failed to delete orphaned ticket channel:", err));
        return interaction.editReply("❌ Failed to create ticket. Please try again.");
      }
      const closeRow = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("ticket_close").setLabel("Close Ticket").setStyle(ButtonStyle.Danger));
      await ticketChannel.send({ content: `<@${userId}>`, embeds: [new EmbedBuilder().setTitle(`🎫 Ticket — ${formatTicketLabel(ticketType)}`).setDescription(`Welcome <@${userId}>!\n\nA staff member will be with you shortly.\nPlease describe your issue in detail.`).setColor(0x5865f2).setTimestamp()], components: [closeRow] }).catch(err => console.error("Failed to send ticket intro:", err));
      await sendToLogChannel({ embeds: [new EmbedBuilder().setTitle("🎫 Ticket Created").addFields({ name: "User", value: `<@${userId}>`, inline: true }, { name: "Type", value: ticketType || "unknown", inline: true }, { name: "Channel", value: `<#${ticketChannel.id}>`, inline: true }, { name: "Created At", value: new Date().toUTCString(), inline: false }).setColor(0x5865f2).setTimestamp()] });
      return interaction.editReply(`✅ Your ticket has been created: <#${ticketChannel.id}>`);
    }

    if (!interaction.isChatInputCommand()) return;
    const { commandName } = interaction;
    const userId = interaction.user.id;
    const member = interaction.member;

    if (commandName === "balance") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const user = await getUser(userId); return interaction.editReply(`💰 Your balance: **${user.balance}** Bucks.`); }
    if (commandName === "addbucks") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); if (!hasStaffRole(member)) return interaction.editReply("❌ You don't have permission to use this command."); const target = interaction.options.getUser("user", true); const amount = interaction.options.getInteger("amount", true); await getUser(target.id); const newBal = await updateBalance(target.id, amount); return interaction.editReply(`✅ Added **${amount}** Bucks to **${target.username}**.\nNew balance: **${newBal}**`); }
    if (commandName === "removebucks") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); if (!hasStaffRole(member)) return interaction.editReply("❌ You don't have permission to use this command."); const target = interaction.options.getUser("user", true); const amount = interaction.options.getInteger("amount", true); if (amount <= 0) return interaction.editReply("❌ Amount must be a positive number."); await getUser(target.id); const newBal = await updateBalance(target.id, -amount); return interaction.editReply(`✅ Removed **${amount}** Bucks from **${target.username}**.\nNew balance: **${newBal}**`); }
    if (commandName === "create_role") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (!hasStaffRole(member)) return interaction.editReply("❌ You don't have permission to use this command.");
      const roleName = interaction.options.getString("name", true).trim();
      if (!roleName) return interaction.editReply("❌ Role name cannot be empty.");
      const guild = interaction.guild;
      if (!guild) return interaction.editReply("❌ Guild unavailable. Please try again.");
      try {
        const newRole = await guild.roles.create({ name: roleName, reason: `Chameleon role created by ${interaction.user.tag}` });
        await pool.query(
          `INSERT INTO chameleon_roles (role_id, guild_id, created_by, created_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (role_id) DO NOTHING`,
          [newRole.id, guild.id, interaction.user.id, Date.now()]
        );
        startChameleonCycle(newRole);
        return interaction.editReply(`✅ Created chameleon role **${newRole.name}**! Its color will cycle randomly every 5–6 seconds.`);
      } catch (roleErr) {
        console.error("create_role error:", roleErr);
        return interaction.editReply("❌ Failed to create the role. Please check my permissions and try again.");
      }
    }
    if (commandName === "ban") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (!hasStaffRole(member)) return interaction.editReply("❌ You don't have permission to use this command.");
      const targetUser = interaction.options.getUser("user", true);
      const reasonInput = interaction.options.getString("reason");
      const reason = reasonInput?.trim() || "No reason provided.";
      const guild = interaction.guild;
      if (!guild) return interaction.editReply("❌ Guild unavailable. Please try again.");
      const targetMember = await guild.members.fetch(targetUser.id).catch(() => null);
      if (!targetMember) return interaction.editReply("❌ That user is not currently a member of this server.");
      if (targetUser.id === userId) return interaction.editReply("❌ You can't ban yourself.");
      if (targetUser.id === client.user.id) return interaction.editReply("❌ I can't ban myself.");
      if (targetUser.id === guild.ownerId) return interaction.editReply("❌ You can't ban the server owner.");
      if (hasStaffRole(targetMember)) return interaction.editReply("❌ You can't ban another staff member.");
      if (!targetMember.bannable) return interaction.editReply("❌ I can't ban that member due to role hierarchy or permissions.");
      try {
        await targetMember.ban({ reason: `${interaction.user.tag}: ${reason}` });
        await sendToLogChannel({
          embeds: [
            new EmbedBuilder()
              .setTitle("🔨 Member Banned")
              .addFields(
                { name: "Actor", value: `<@${userId}>`, inline: true },
                { name: "Target", value: `<@${targetUser.id}>`, inline: true },
                { name: "Reason", value: reason, inline: false },
                { name: "Banned At", value: new Date().toUTCString(), inline: false }
              )
              .setColor(0xed4245)
              .setTimestamp()
          ]
        });
        return interaction.editReply(`✅ Banned <@${targetUser.id}>.`);
      } catch (banErr) {
        console.error("Ban command failed:", banErr);
        return interaction.editReply("❌ Failed to ban that member. Please check my permissions and try again.");
      }
    }
    if (commandName === "unban") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (!hasStaffRole(member)) return interaction.editReply("❌ You don't have permission to use this command.");
      const targetUserId = interaction.options.getString("user_id", true).trim();
      const reasonInput = interaction.options.getString("reason");
      const reason = reasonInput?.trim() || "No reason provided.";
      if (!/^\d{17,20}$/.test(targetUserId)) return interaction.editReply("❌ Please provide a valid Discord user ID.");
      const guild = interaction.guild;
      if (!guild) return interaction.editReply("❌ Guild unavailable. Please try again.");
      const banEntry = await guild.bans.fetch(targetUserId).catch(() => null);
      if (!banEntry) return interaction.editReply("❌ That user is not currently banned.");
      try {
        await guild.members.unban(targetUserId, `${interaction.user.tag}: ${reason}`);
        const unbannedUser = banEntry.user || await client.users.fetch(targetUserId).catch(() => null);
        const targetDisplay = unbannedUser ? `<@${unbannedUser.id}>` : `\`${targetUserId}\``;
        await sendToLogChannel({
          embeds: [
            new EmbedBuilder()
              .setTitle("🔓 Member Unbanned")
              .addFields(
                { name: "Actor", value: `<@${userId}>`, inline: true },
                { name: "Target", value: targetDisplay, inline: true },
                { name: "Reason", value: reason, inline: false },
                { name: "Unbanned At", value: new Date().toUTCString(), inline: false }
              )
              .setColor(0x57f287)
              .setTimestamp()
          ]
        });
        return interaction.editReply(`✅ Unbanned ${targetDisplay}.`);
      } catch (unbanErr) {
        console.error("Unban command failed:", unbanErr);
        return interaction.editReply("❌ Failed to unban that user. Please check my permissions and try again.");
      }
    }
    if (commandName === "jackpot_start") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (!hasStaffRole(member)) return interaction.editReply("❌ You don't have permission to use this command.");
      await finalizeExpiredJackpot(interaction.channel);
      const existing = await getActiveJackpot();
      if (existing) {
        const endsAtUnix = Math.floor(Number(existing.end_ts) / 1000);
        return interaction.editReply(`❌ A jackpot event is already active and ends <t:${endsAtUnix}:R>.`);
      }
      const now = Date.now();
      const endTs = now + (24 * 60 * 60 * 1000);
      await pool.query(
        `INSERT INTO jackpot_events (started_by, start_channel_id, start_ts, end_ts, pool, active)
         VALUES ($1, $2, $3, $4, 0, 1)
         RETURNING id`,
        [userId, interaction.channelId || null, now, endTs]
      );
      if (interaction.channel?.isTextBased()) {
        await interaction.channel.send(`🎉 **Jackpot Event Started!**\nYou have **24 hours** to gain as many Bucks as possible.\nUse \`/jackpot_status\` to track standings.`).catch(() => {});
      }
      const endUnix = Math.floor(endTs / 1000);
      return interaction.editReply(`✅ Jackpot event started. It ends <t:${endUnix}:R>.`);
    }
    if (commandName === "jackpot_status") {
      await interaction.deferReply();
      await finalizeExpiredJackpot(interaction.channel);
      const active = await getActiveJackpot();
      if (!active) return interaction.editReply("🎰 There is no active jackpot event right now.");
      const top = await buildJackpotLeaderboard(active.id, 10);
      let leaderboardDescription = top.length === 0 ? "No participants yet." : "";
      const users = await Promise.all(top.map(row => client.users.fetch(row.user_id).catch(() => null)));
      for (let i = 0; i < top.length; i++) {
        const row = top[i];
        const u = users[i];
        const name = u ? u.username : "Unknown User";
        const gain = Number(row.gain);
        leaderboardDescription += `**${i + 1}. ${name}** — ${gain >= 0 ? "+" : ""}${gain} Bucks\n`;
      }
      const endsAtUnix = Math.floor(Number(active.end_ts) / 1000);
      return interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setTitle("🎰 Jackpot Status")
            .setDescription(leaderboardDescription)
            .addFields(
              { name: "Pool", value: `💰 ${active.pool} Bucks`, inline: true },
              { name: "Ends", value: `<t:${endsAtUnix}:R>`, inline: true }
            )
            .setColor(0xffd700)
        ]
      });
    }
    if (commandName === "transfer") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const target = interaction.options.getUser("user", true); const amount = interaction.options.getInteger("amount", true); if (target.id === userId) return interaction.editReply("❌ You can't transfer to yourself."); if (amount <= 0) return interaction.editReply("❌ Amount must be positive."); const user = await getUser(userId); if (user.balance < amount) return interaction.editReply("❌ You don't have enough Bucks."); await updateBalance(userId, -amount); await getUser(target.id); await updateBalance(target.id, amount); const newBal = (await getUser(userId)).balance; return interaction.editReply(`✅ Transferred **${amount}** Bucks to **${target.username}**.\n💰 Your new balance: **${newBal}**`); }
    if (commandName === "coinflip") {
      await interaction.deferReply();
      await finalizeExpiredJackpot(interaction.channel);
      const amount = interaction.options.getInteger("amount", true);
      const highRoller = getHighRollerConfig(interaction);
      if (amount <= 0) return interaction.editReply("❌ Bet must be positive.");
      if (highRoller.highRoller && amount < highRoller.minBet) return interaction.editReply(`❌ High roller bets must be at least **${highRoller.minBet.toLocaleString()}** Bucks.`);
      if (highRoller.highRoller && !isValidHighRollerBetAmount(amount)) return interaction.editReply("❌ High roller bets must be an even number to keep 3.5x payouts whole.");
      const user = await getUser(userId);
      if (user.balance < amount) return interaction.editReply("❌ You don't have enough Bucks.");
      await registerJackpotParticipant(userId, user.balance, interaction.channel);
      const result = Math.random() < 0.5 ? "heads" : "tails";
      const win = Math.random() < 0.5;
      const displayAmount = highRoller.highRoller ? getHighRollerTotalPayout(amount) : amount;
      const delta = win ? (highRoller.highRoller ? getHighRollerWinDelta(amount) : amount) : -amount;
      const newBal = await updateBalance(userId, delta);
      if (!win) await updateJackpotPoolOnLoss(amount, interaction.channel);
      return interaction.editReply(`🪙 <@${userId}> flipped a coin.\nResult: **${result}**.\n${win ? `✅ They won **${displayAmount}** Bucks!` : `❌ They lost **${amount}** Bucks.`}\n💰 New Balance: **${newBal}**`);
    }
    if (commandName === "roulette") {
      await interaction.deferReply();
      await finalizeExpiredJackpot(interaction.channel);
      const betType = interaction.options.getString("bet", true);
      const amount = interaction.options.getInteger("amount", true);
      const highRoller = getHighRollerConfig(interaction);
      if (amount <= 0) return interaction.editReply("❌ Bet must be positive.");
      if (highRoller.highRoller && amount < highRoller.minBet) return interaction.editReply(`❌ High roller bets must be at least **${highRoller.minBet.toLocaleString()}** Bucks.`);
      if (highRoller.highRoller && !isValidHighRollerBetAmount(amount)) return interaction.editReply("❌ High roller bets must be an even number to keep 3.5x payouts whole.");
      const user = await getUser(userId);
      if (user.balance < amount) return interaction.editReply("❌ You don't have enough Bucks.");
      await registerJackpotParticipant(userId, user.balance, interaction.channel);
      const spin = rouletteSpin();
      let win = false;
      if (betType === "green" && spin.num === 0) win = true;
      if (betType === "red" && spin.color === "red") win = true;
      if (betType === "black" && spin.color === "black") win = true;
      const displayAmount = highRoller.highRoller ? getHighRollerTotalPayout(amount) : amount;
      const delta = win ? (highRoller.highRoller ? getHighRollerWinDelta(amount) : amount) : -amount;
      const newBal = await updateBalance(userId, delta);
      if (!win) await updateJackpotPoolOnLoss(amount, interaction.channel);
      return interaction.editReply(`🎡 <@${userId}> played roulette.\nResult: **${spin.num} (${spin.color.toUpperCase()})**\n${win ? `✅ They won **${displayAmount}** Bucks!` : `❌ They lost **${amount}** Bucks.`}\n💰 New Balance: **${newBal}**`);
    }
    if (commandName === "blackjack") {
      await interaction.deferReply();
      await finalizeExpiredJackpot(interaction.channel);
      const amount = interaction.options.getInteger("amount", true);
      const highRoller = getHighRollerConfig(interaction);
      if (amount <= 0) return interaction.editReply("❌ Bet must be positive.");
      if (highRoller.highRoller && amount < highRoller.minBet) return interaction.editReply(`❌ High roller bets must be at least **${highRoller.minBet.toLocaleString()}** Bucks.`);
      if (highRoller.highRoller && !isValidHighRollerBetAmount(amount)) return interaction.editReply("❌ High roller bets must be an even number to keep 3.5x payouts whole.");
      const user = await getUser(userId);
      if (user.balance < amount) return interaction.editReply("❌ You don't have enough Bucks.");
      await registerJackpotParticipant(userId, user.balance, interaction.channel);
      const playerHand = [drawCard(), drawCard()];
      const dealerHand = [drawCard(), drawCard()];
      blackjackGames[userId] = {
        bet: amount,
        playerHand,
        dealerHand,
        highRoller: highRoller.highRoller,
        winDelta: highRoller.highRoller ? getHighRollerWinDelta(amount) : amount,
        winDisplayAmount: highRoller.highRoller ? getHighRollerTotalPayout(amount) : amount
      };
      const playerVal = handValue(playerHand);
      return interaction.editReply({ content: `🃏 **Blackjack** — <@${userId}>\nYour hand: ${formatHand(playerHand)} (${playerVal})\nDealer shows: ${dealerHand[0].rank}${dealerHand[0].suit}`, components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId("bj_hit").setLabel("Hit").setStyle(ButtonStyle.Primary), new ButtonBuilder().setCustomId("bj_stand").setLabel("Stand").setStyle(ButtonStyle.Success))] });
    }
    if (commandName === "slots") {
      await interaction.deferReply();
      await finalizeExpiredJackpot(interaction.channel);
      const amount = interaction.options.getInteger("amount", true);
      const highRoller = getHighRollerConfig(interaction);
      if (amount <= 0) return interaction.editReply("❌ Bet must be positive.");
      if (highRoller.highRoller && amount < highRoller.minBet) return interaction.editReply(`❌ High roller bets must be at least **${highRoller.minBet.toLocaleString()}** Bucks.`);
      if (highRoller.highRoller && !isValidHighRollerBetAmount(amount)) return interaction.editReply("❌ High roller bets must be an even number to keep 3.5x payouts whole.");
      const user = await getUser(userId);
      if (user.balance < amount) return interaction.editReply("❌ You don't have enough Bucks.");
      await registerJackpotParticipant(userId, user.balance, interaction.channel);
      const { reels, payoutMult } = spinSlots();
      const displayAmount = highRoller.highRoller ? getHighRollerTotalPayout(amount) : amount * payoutMult;
      const delta = payoutMult === 0 ? -amount : (highRoller.highRoller ? getHighRollerWinDelta(amount) : amount * (payoutMult - 1));
      const newBal = await updateBalance(userId, delta);
      if (payoutMult === 0) await updateJackpotPoolOnLoss(amount, interaction.channel);
      return interaction.editReply(`🎰 <@${userId}> spun the slots: ${reels.join(" ")}\n${payoutMult === 0 ? `❌ They lost **${amount}** Bucks.` : `✅ They won **${displayAmount}** Bucks!`}\n💰 New Balance: **${newBal}**`);
    }
    if (commandName === "rescue") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const user = await getUser(userId); if (user.balance > 0) return interaction.editReply("❌ Rescue is only for players with 0 Bucks."); const board = createRescueBoard(); rescueGames[userId] = { board, matched: [], flipped: [] }; const view = renderRescueBoard(rescueGames[userId]); return interaction.editReply({ content: `🧠 **Rescue Game** — <@${userId}>\nMatch all pairs to win **2,000** Bucks!\n${view}`, components: rescueButtons() }); }
    if (commandName === "buy_pack") { await interaction.deferReply(); const user = await getUser(userId); if (user.balance < PACK_PRICE) return interaction.editReply("❌ You don't have enough Bucks for a pack."); await updateBalance(userId, -PACK_PRICE); let newBal = (await getUser(userId)).balance; const pulledCards = []; let totalRefund = 0; for (let i = 0; i < 3; i++) { const rarity = rollRarity(); const card = getRandomCardByRarity(rarity); pulledCards.push(card); const existing = await pool.query(`SELECT quantity FROM user_cards WHERE user_id = $1 AND card_code = $2`, [userId, card.code]); if (existing.rows.length > 0) { const refund = getRefundForRarity(card.rarity); totalRefund += refund; await updateBalance(userId, refund); } else { await addCardToUser(userId, card.code); } } newBal = (await getUser(userId)).balance; const mythic = pulledCards.find(c => c.rarity === "mythic"); if (mythic) await animateMythic(interaction, mythic, PACK_PRICE, newBal, totalRefund); else await animatePack(interaction, pulledCards, PACK_PRICE, newBal, totalRefund); return; }
    if (commandName === "buy_packs") { await interaction.deferReply(); const user = await getUser(userId); if (user.balance < BUNDLE_PRICE) return interaction.editReply("❌ You don't have enough Bucks for 5 packs."); await updateBalance(userId, -BUNDLE_PRICE); let newBal = (await getUser(userId)).balance; const pulledCards = []; let totalRefund = 0; for (let i = 0; i < 15; i++) { const rarity = rollRarity(); const card = getRandomCardByRarity(rarity); pulledCards.push(card); const existing = await pool.query(`SELECT quantity FROM user_cards WHERE user_id = $1 AND card_code = $2`, [userId, card.code]); if (existing.rows.length > 0) { const refund = getRefundForRarity(card.rarity); totalRefund += refund; await updateBalance(userId, refund); } else { await addCardToUser(userId, card.code); } } newBal = (await getUser(userId)).balance; const mythic = pulledCards.find(c => c.rarity === "mythic"); if (mythic) await animateMythic(interaction, mythic, BUNDLE_PRICE, newBal, totalRefund); else await animatePack(interaction, pulledCards, BUNDLE_PRICE, newBal, totalRefund); return; }
    if (commandName === "my_cards") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const page = interaction.options.getInteger("page") || 1; const perPage = 10; const allCards = await getUserCards(userId); if (allCards.length === 0) return interaction.editReply("📭 You don't own any cards yet."); const totalPages = Math.max(1, Math.ceil(allCards.length / perPage)); const clampedPage = Math.min(Math.max(page, 1), totalPages); const start = (clampedPage - 1) * perPage; const slice = allCards.slice(start, start + perPage); const lines = slice.map(row => { const card = getCardByCode(row.card_code); if (!card) return `\`${row.card_code}\` x${row.quantity}`; return `**${card.name}** (${card.show}) — *${card.rarity.toUpperCase()}* x${row.quantity}`; }); const embed = new EmbedBuilder().setTitle(`📚 Your Cards (Page ${clampedPage}/${totalPages})`).setDescription(lines.join("\n")).setColor(0x00bcd4); const components = []; if (totalPages > 1) { const row = new ActionRowBuilder(); if (clampedPage > 1) row.addComponents(new ButtonBuilder().setCustomId(`inv_${userId}_${clampedPage - 1}`).setLabel("Previous").setStyle(ButtonStyle.Secondary)); if (clampedPage < totalPages) row.addComponents(new ButtonBuilder().setCustomId(`inv_${userId}_${clampedPage + 1}`).setLabel("Next").setStyle(ButtonStyle.Secondary)); components.push(row); } return interaction.editReply({ embeds: [embed], components }); }
    if (commandName === "inventory") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const target = interaction.options.getUser("user") || interaction.user; const page = interaction.options.getInteger("page") || 1; const perPage = 10; const allCards = await getUserCards(target.id); if (allCards.length === 0) return interaction.editReply(target.id === interaction.user.id ? "📭 You don't own any cards yet." : `📭 **${target.username}** doesn't own any cards.`); const totalPages = Math.max(1, Math.ceil(allCards.length / perPage)); const clampedPage = Math.min(Math.max(page, 1), totalPages); const start = (clampedPage - 1) * perPage; const slice = allCards.slice(start, start + perPage); const lines = slice.map(row => { const card = getCardByCode(row.card_code); if (!card) return `\`${row.card_code}\` x${row.quantity}`; return `**${card.name}** (${card.show}) — *${card.rarity.toUpperCase()}* x${row.quantity}`; }); const embed = new EmbedBuilder().setTitle(target.id === interaction.user.id ? `📚 Your Inventory (Page ${clampedPage}/${totalPages})` : `📚 ${target.username}'s Inventory (Page ${clampedPage}/${totalPages})`).setDescription(lines.join("\n")).setColor(0x00bcd4).setThumbnail(target.displayAvatarURL()); const components = []; if (totalPages > 1) { const row = new ActionRowBuilder(); if (clampedPage > 1) row.addComponents(new ButtonBuilder().setCustomId(`inv_${target.id}_${clampedPage - 1}`).setLabel("Previous").setStyle(ButtonStyle.Secondary)); if (clampedPage < totalPages) row.addComponents(new ButtonBuilder().setCustomId(`inv_${target.id}_${clampedPage + 1}`).setLabel("Next").setStyle(ButtonStyle.Secondary)); components.push(row); } return interaction.editReply({ embeds: [embed], components }); }
    if (commandName === "trade_request") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const target = interaction.options.getUser("user", true); const yourCardCode = interaction.options.getString("your_card", true); const theirCardCode = interaction.options.getString("their_card", true); const yourCards = await getUserCards(userId); const theirCards = await getUserCards(target.id); const youHave = yourCards.find(c => c.card_code === yourCardCode && c.quantity > 0); const theyHave = theirCards.find(c => c.card_code === theirCardCode && c.quantity > 0); if (!youHave) return interaction.editReply("❌ You don't own that card."); if (!theyHave) return interaction.editReply(`❌ ${target.username} doesn't own the card you want.`); pendingTrades[target.id] = { from: userId, to: target.id, yourCardCode, theirCardCode }; await interaction.editReply(`📨 Trade request sent to **${target.username}**.\nYou offer: \`${yourCardCode}\`\nYou want: \`${theirCardCode}\``); await target.send(`📨 You have a trade request from **${interaction.user.username}** in GrubHub Gamble.\nThey offer: \`${yourCardCode}\`\nThey want: \`${theirCardCode}\`\nUse **/trade_accept** or **/trade_decline** in the server.`).catch(() => {}); return; }
    if (commandName === "trade_accept") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const trade = pendingTrades[userId]; if (!trade) return interaction.editReply("❌ You have no pending trade."); const fromCards = await getUserCards(trade.from); const toCards = await getUserCards(trade.to); const fromHas = fromCards.find(c => c.card_code === trade.yourCardCode && c.quantity > 0); const toHas = toCards.find(c => c.card_code === trade.theirCardCode && c.quantity > 0); if (!fromHas || !toHas) { delete pendingTrades[userId]; return interaction.editReply("❌ One of the players no longer has the required card."); } await pool.query(`UPDATE user_cards SET quantity = quantity - 1 WHERE user_id = $1 AND card_code = $2`, [trade.from, trade.yourCardCode]); await pool.query(`UPDATE user_cards SET quantity = quantity - 1 WHERE user_id = $1 AND card_code = $2`, [trade.to, trade.theirCardCode]); await addCardToUser(trade.from, trade.theirCardCode); await addCardToUser(trade.to, trade.yourCardCode); delete pendingTrades[userId]; return interaction.editReply("✅ Trade completed successfully."); }
    if (commandName === "trade_decline") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const trade = pendingTrades[userId]; if (!trade) return interaction.editReply("❌ You have no pending trade."); delete pendingTrades[userId]; return interaction.editReply("❌ Trade declined."); }
    if (commandName === "sell_card") { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); const cardCode = interaction.options.getString("card_code", true); const userCards = await getUserCards(userId); const owned = userCards.find(c => c.card_code === cardCode && c.quantity > 0); if (!owned) return interaction.editReply("❌ You don't own that card."); const card = getCardByCode(cardCode); if (!card) return interaction.editReply("❌ Invalid card code."); const offer = Math.floor(Math.random() * 2251) + 250; const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`sell_accept_${cardCode}_${offer}`).setLabel(`Accept ${offer} Bucks`).setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId("sell_decline").setLabel("Decline").setStyle(ButtonStyle.Danger)); return interaction.editReply({ embeds: [new EmbedBuilder().setTitle("💵 Sell Card").setDescription(`Card: **${card.name}**\nRarity: **${card.rarity.toUpperCase()}**\n\nThe bot offers you **${offer} Bucks** for this card.`).setThumbnail(card.image).setColor(0x00ff99)], components: [row] }); }
    if (commandName === "leaderboard") { await interaction.deferReply(); const res = await pool.query(`SELECT id, balance FROM users ORDER BY balance DESC LIMIT 10`); if (res.rows.length === 0) return interaction.editReply("No users found."); let desc = ""; for (let i = 0; i < res.rows.length; i++) { const row = res.rows[i]; const user = await client.users.fetch(row.id).catch(() => null); const name = user ? user.username : "Unknown User"; desc += `**${i + 1}. ${name}** — 💰 ${row.balance} Bucks\n`; } return interaction.editReply({ embeds: [new EmbedBuilder().setTitle("🏆 Bucks Leaderboard").setDescription(desc).setColor(0xffd700)] }); }

    // ---- MULTIPLAYER GAMBLING COMMANDS ----
    if (commandName === "rps") {
      await interaction.deferReply();
      const bet = interaction.options.getInteger("bet", true);
      if (bet <= 0) return interaction.editReply("❌ Bet must be a positive number.");
      const betUser = await getUser(userId);
      if (betUser.balance < bet) return interaction.editReply("❌ You don't have enough Bucks.");
      const lobbyId = genLobbyId();
      const lobby = {
        id: lobbyId, type: "rps", hostId: userId, bet,
        players: [{ id: userId, username: interaction.user.username }],
        minPlayers: 2, maxPlayers: 2,
        channelId: interaction.channelId, guildId: interaction.guildId,
        messageId: null, timeoutId: null
      };
      const reply = await interaction.editReply({ embeds: [buildLobbyEmbed(lobby)], components: buildLobbyComponents(lobby) });
      lobby.messageId = reply.id;
      multiplayerLobbies.set(lobbyId, lobby);
      lobby.timeoutId = setTimeout(() => expireLobby(lobbyId), LOBBY_TIMEOUT_MS);
      return;
    }
    if (commandName === "poker") {
      await interaction.deferReply();
      const bet = POKER_BUY_IN;
      const betUser = await getUser(userId);
      if (betUser.balance < bet) return interaction.editReply(`❌ You need at least **${bet.toLocaleString()}** Bucks to join poker.`);
      const lobbyId = genLobbyId();
      const lobby = {
        id: lobbyId, type: "poker", hostId: userId, bet,
        players: [{ id: userId, username: interaction.user.username }],
        minPlayers: 2, maxPlayers: 6,
        channelId: interaction.channelId, guildId: interaction.guildId,
        messageId: null, timeoutId: null
      };
      const reply = await interaction.editReply({ embeds: [buildLobbyEmbed(lobby)], components: buildLobbyComponents(lobby) });
      lobby.messageId = reply.id;
      multiplayerLobbies.set(lobbyId, lobby);
      lobby.timeoutId = setTimeout(() => expireLobby(lobbyId), LOBBY_TIMEOUT_MS);
      return;
    }
    if (commandName === "highlow") {
      await interaction.deferReply();
      const bet = interaction.options.getInteger("bet", true);
      if (bet <= 0) return interaction.editReply("❌ Bet must be a positive number.");
      const betUser = await getUser(userId);
      if (betUser.balance < bet) return interaction.editReply("❌ You don't have enough Bucks.");
      const lobbyId = genLobbyId();
      const lobby = {
        id: lobbyId, type: "highlow", hostId: userId, bet,
        players: [{ id: userId, username: interaction.user.username }],
        minPlayers: 2, maxPlayers: 2,
        channelId: interaction.channelId, guildId: interaction.guildId,
        messageId: null, timeoutId: null
      };
      const reply = await interaction.editReply({ embeds: [buildLobbyEmbed(lobby)], components: buildLobbyComponents(lobby) });
      lobby.messageId = reply.id;
      multiplayerLobbies.set(lobbyId, lobby);
      lobby.timeoutId = setTimeout(() => expireLobby(lobbyId), LOBBY_TIMEOUT_MS);
      return;
    }
  } catch (err) { console.error("Interaction error:", err); if (interaction.deferred || interaction.replied) { try { await interaction.editReply("❌ An error occurred while processing that command."); } catch {} } else { try { await interaction.reply({ content: "❌ An error occurred.", flags: MessageFlags.Ephemeral }); } catch {} } }
});

client.login(TOKEN);
