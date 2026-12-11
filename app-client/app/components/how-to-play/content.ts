// Copy for the how-to-play guide. Every number here is checked against the API:
// - market: api/src/services/{trading,marketAdjustments,settlement,fundamentals,portfolioCash}.js
// - IPOs: api/src/services/ipo.js and the rookie rule in weeklyEvaluation.js
// - games: api/src/services/games/** and GAMES_DESIGN.md
// - predictions: api/src/services/predictions/pools.js, api/src/services/margin.js and docs/design/predictions-pools.md
// If a rule changes there, change it here too.
import { TICKER_TAP_ENABLED } from "@/app/lib/games/flags";

export type SectionId = "market" | "trading" | "ticks" | "weekly" | "ipo" | "games" | "mahjong" | "predictions" | "community" | "glossary" | "faq";

/** `flag`: a feature flag the section needs; the guide only lists it for viewers it is on for. */
export const SECTIONS: ReadonlyArray<{ id: SectionId; label: string; flag?: string }> = [
  { id: "market", label: "Market" },
  { id: "trading", label: "Trading" },
  { id: "ticks", label: "Ticks" },
  { id: "weekly", label: "Dividends" },
  { id: "ipo", label: "IPOs" },
  { id: "games", label: "Games" },
  { id: "mahjong", label: "Mahjong", flag: "mahjong" },
  { id: "predictions", label: "Predictions" },
  { id: "community", label: "Community" },
  { id: "glossary", label: "Glossary" },
  { id: "faq", label: "FAQ" },
];

export const STARTER_CASH = 10_000; // portfolioCash.js DEFAULT_STARTER_CASH
export const TRADE_FEE = 0.01; // trading.js DEFAULT_TRADING_FEE_RATE
export const SHARES_PER_WINDOW = 180; // trading.js DEFAULT_LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL
export const IPO_ROOKIE_DAYS = 28; // weeklyEvaluation.js ROOKIE_DAYS: a new listing's first four Saturday reviews

export type Game = {
  key: string;
  name: string;
  href: string;
  price: string;
  line: string;
  rules: string[];
  tag?: string;
};

const ALL_GAMES: Game[] = [
  {
    key: "cards",
    name: "Card gacha",
    href: "/games/cards",
    price: "$100 · ×10 $900",
    line: "Every talent has a card at five rarities. Pull, collect, flex.",
    rules: [
      "A ten-pull is ten single pulls; pity carries across them",
      "Every 10th pull is SR or better",
      "SSR+ odds climb from pull 60; pull 80 is a sure SSR+",
      "Featured banner: an SSR+ is 50/50 the featured talent. Lose it and the next one is guaranteed",
    ],
    tag: "gacha",
  },
  {
    key: "collection",
    name: "Collection",
    href: "/games/collection",
    price: "free",
    line: "Duplicates level cards up and turn into shards.",
    rules: [
      "Copies raise a card from ★1 to ★5; past ★5 dupes pay double shards",
      "Craft any card with shards (C 50 → UR 8,000)",
      "Unit sets: Roster pays 300 shards, Spotlight (all SR+) 1,500",
      "New? Claim 5 free C cards once. Pin 5 to your profile",
    ],
  },
  {
    key: "duel",
    name: "Oshi Card Duel",
    href: "/games/duel",
    price: "stake $0–$5,000",
    line: "Bring five cards, first to three rounds wins the pot.",
    rules: [
      "Power = rarity base + stars + today's stock move (±8)",
      "Each round draws a market condition: bull run, bear market, underdog…",
      "Both pick in secret (20 s), reveal together",
      "Winner takes 95% of the pot; a draw refunds both",
    ],
    tag: "pvp",
  },
  {
    key: "blackjack",
    name: "Blackjack",
    href: "/games/blackjack",
    price: "$10 to $10,000",
    line: "Up to five seats against the house dealer.",
    rules: [
      "Tables: Low $10–200 · Mid $100–2,000 · High $1,000–10,000",
      "Blackjack pays 3:2, a win 1:1, a push refunds",
      "Double on your first two cards; no split, no insurance",
      "Dealer stands on all 17s. 15 s to bet, 15 s per turn",
      "Up or down $10,000 a week (5% of your Credit if that's more), 50 hands a day",
    ],
    tag: "table",
  },
  {
    key: "high-low",
    name: "High-Low Duel",
    href: "/games/high-low",
    price: "stake $0–$5,000",
    line: "Call the next card higher or lower against another player.",
    rules: [
      "Nine rounds, 10 s per call, same rank scores nobody",
      "One double down: +2 if right, −1 if wrong",
      "Highest score takes 95% of the pot",
    ],
    tag: "pvp",
  },
  {
    key: "ticker-tap",
    name: "Ticker Tap",
    href: "/games/ticker-tap",
    price: "$100 a run",
    line: "45 seconds. Tap green, dodge red, chase gold.",
    rules: [
      "Combos multiply, speed ramps up",
      "90% of the week's entry fees go to the top 10 runs",
      "Split 30 / 20 / 12 / 9 / 7 / 6 / 5 / 4 / 4 / 3 %",
      "The week closes Monday 00:00 ET. Your best run counts",
    ],
  },
  {
    key: "capsule",
    name: "Capsule gacha",
    href: "/games/capsule",
    price: "$50 · ×10 $450",
    line: "Hats, frames and chat flair that follow your name around.",
    rules: [
      "Every 10th pull is epic or better; pull 60 is a sure legendary",
      "Duplicates pay shards: 3 / 10 / 40 / 150",
      "Equip what you pull in the locker",
    ],
    tag: "cosmetic",
  },
];

// Ticker Tap is held back for now (lib/games/flags.ts).
export const GAMES: Game[] = ALL_GAMES.filter((game) => TICKER_TAP_ENABLED || game.key !== "ticker-tap");

export { GLOSSARY } from "@/app/lib/glossary";

/** `id` anchors an entry (how-to-play#<id>) and opens it when the page is reached that way. */
export const FAQ: ReadonlyArray<{ q: string; a: string; id?: string }> = [
  {
    id: "when-to-sell",
    q: "When should I sell?",
    a: "Whenever you'd rather have the cash than the shares. The usual reasons: you're up and want to lock it in; the price has run above where you think the ticks will pull it (fair value follows the channel's views, subscribers and uploads); the channel is having a slow week, and Saturday's Dividend Review charges a share fee on the slowest growers; or you want the money for another talent. A sell fills in the next 10-minute batch at the bid and counts toward your 180 shares a tick window. Shares you bought in the last 24 hours pay a 1% fee when you sell them; shares held longer sell free. Every round trip still crosses the 1.5% spread, so selling and rebuying often bleeds. Your position on a stock's page shows what selling right now would bring.",
  },
  {
    q: "Is any of this real money?",
    a: "No. Everything on NASFAQ is play money. You can't deposit, withdraw or cash out, and nothing here is worth anything outside the site.",
  },
  {
    q: "Is NASFAQ run by hololive or COVER?",
    a: "No. It's a fan-made game, not affiliated with or endorsed by COVER Corporation or hololive production. The talents are real people; be nice about them.",
  },
  {
    q: "Why can't I trade, play or post?",
    a: "Check three things: you're signed in, your email is verified (the link in your inbox; if you mistyped the address, you can change it from the notice), and the market isn't settling. Trading pauses for a few minutes around 09:00 ET while fair values reprice. Games, bets and buying cards need enough Credit to cover them and close while you're in the red on margin, and blackjack has its own weekly and daily limits.",
  },
  {
    q: "My order filled at a different price than I saw. Why?",
    a: "Stock orders don't fill when you click. They wait for the next 10-minute batch and fill at the price then, plus the spread, slippage for big orders and, on a sale of shares bought in the last 24 hours, the 1% fee. Orders ahead of you in the batch move the price too.",
  },
  {
    q: "My order got rejected. What happened?",
    a: "A buy sets its cost aside when you queue it (plus a little in case the price moves), so that cash can't be spent twice. It can still be turned down if the price rose past what it set aside and your spare cash, or the stock sold out or froze for a buyback; a sell, if you no longer hold the shares. You get everything back and nothing is charged. Queued orders (top bar) lists anything turned down in the last day, with the reason.",
  },
  {
    q: "Can I short a stock or set a limit price?",
    a: "Not on stocks: you can only sell shares you hold, and every stock order is a market order in the next batch.",
  },
  {
    q: "How many shares can I trade at once?",
    a: "Up to 180 shares per tick window (the six hours between ticks), buys and sells together. It keeps whales from pinning a price.",
  },
  {
    q: "What makes a talent's price go up?",
    a: "Players buying, and the four daily ticks pulling it toward fair value. Fair value rises when a channel's views pick up, subscribers grow and uploads keep coming. Quiet channels get marked down.",
  },
  {
    q: "What's Credit?",
    a: "Your second balance. Games, the capsule machine, the card exchange and predictions spend it and never your cash, so you always have something to trade with. They need enough of it to cover what you spend. The trading fee comes out of it first, then your cash. Dividends, winnings, achievements and a little of every sale land in it, it counts toward your net worth, and every Saturday 5% of it (or $10k, if that's more) turns into cash. Margin can take it below zero.",
  },
  {
    q: "How do I get more cash?",
    a: "Sell shares for more than you paid, and let Saturdays work: part of your Credit turns into cash every week. Credit comes from dividends, winnings, achievements ($100 for your first fill up to $2,500 for a 30-day trading streak) and a little of every sale. Games and predictions can pay out, and they can also take it.",
  },
  {
    q: "Why is my cash negative?",
    a: "Share fees. Every Saturday, stocks whose channels had a bad week charge a fee per share held. It comes out of your Credit first, then your cash, even if that takes you below zero. While your cash is negative you can't buy; sell something or earn it back.",
  },
  {
    q: "What if I run out of everything?",
    a: "The Saturday review gives you a way back in. If it ends with you holding no shares, with no Credit left to turn into cash and too little cash to buy the cheapest share, your cash goes up to $1,000, clearing anything fees took below zero, and you get $1,000 Credit. You need a verified email and a visit to the site in the last two weeks. If your Credit is below zero, the $1,000 goes toward what you owe.",
  },
  {
    q: "Why can't I buy this stock?",
    a: "Either it's sold out (players hold every share for sale; buys are turned down until shares come back on sale or next Saturday's review raises the max) or it's frozen for a buyback (max shares dropped below what players hold; you can only sell to the broker until it's over).",
  },
  {
    q: "Are the games rigged?",
    a: "The server rolls every result, and the rates and pity rules are posted on each game. Stakes sit in escrow while a table plays; if the server restarts mid-game, everyone is refunded.",
  },
  {
    q: "Can I watch without playing?",
    a: "Yes. Open duel, high-low and blackjack tables can be watched by anyone, even signed out. Hidden picks and the dealer's hole card stay hidden until they're revealed.",
  },
  {
    q: "How do the odds on a pool work?",
    a: "They're the bets so far. Divide the whole pot by what's on an option and you get what $1 on it pays if it wins: $100,000 in the pot with $20,000 on an option is 5.00×. Your own bet moves them, and so does everyone else's, right up until betting closes. What you're actually paid is your share of the winning side when the pool is called.",
  },
  {
    q: "Who decides how a pool ends?",
    a: "Its bookie calls the winner and has to give a source link or a note, which stays public on the pool's record. Auto pools call themselves from NASFAQ's data. Bookies can't bet in their own pools. Admins can call, correct or void any pool. Staff can correct or void a result for 7 days, but not on a pool they have money in.",
  },
  {
    q: "Can I take a bet back?",
    a: "No. You can raise a bet or back another option while the pool is open, but a bet stays in until the pool ends.",
  },
  {
    q: "What if nobody backed the winner, or a pool gets voided?",
    a: "Either way, every bet comes back. A void sends each bet back where it came from and cancels any margin debt that bet took on. If staff void or correct a pool that already paid out, what it paid is taken back first, from Credit, even if that takes your Credit below zero.",
  },
  {
    q: "Why did my net worth drop when I bet?",
    a: "Money in an open pool isn't part of your net worth until it pays out, so it leaves your Credit when you bet and comes back only if you win or the pool is refunded. A big bet can move you down the leaderboard until the pool ends.",
  },
  {
    q: "What's margin?",
    a: "A way to bet more than your Credit. Once your Credit runs out, a pool bet can borrow the rest, up to 25% of what your shares are worth and $100,000 at most. You tick a box on the bet slip each time, and you need an account 7 days old and a verified email. Borrowing takes your Credit below zero and never touches your cash. There's no interest, and nothing is sold for you.",
  },
  {
    q: "What does being in the red mean?",
    a: "Your Credit is below zero, and that's what you owe. Until it's paid back you can't bet, play games, pull capsules, buy cards or borrow again. You can still buy and sell shares, and your cash is yours: it never repays the debt. Any Credit that comes in does: pool winnings, dividends, achievements and the little a share sale earns.",
  },
  {
    q: "Why am I not on my oshi's oshiboard?",
    a: "Your oshi also has to be your biggest bag. Hold more shares of them than of anyone else and you'll show up, ranked by shares.",
  },
];
