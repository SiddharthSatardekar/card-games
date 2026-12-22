# Card Table

Play cards online with friends, with voice and video chat.

## How the game works

1. The host deals cards. Players take turns in seat order; the round winner starts the next round.
2. On your turn you play **one card** to the table. Your turn ends when you play.
3. The first card of the round is the **opening card** (highlighted). Its suit must be followed.
4. If you hold that suit you must play it. If you don't, you may draw from the deck as many times as you like, then play any card.
5. When everyone has played, the **highest card of the opening suit** wins the round (A, K, Q, J, 10 … 2). Cards of other suits can't win, even an Ace.
6. The winner's win count goes up on their profile picture and the next round starts automatically.

## What it does

- **Rooms:** Create a table and share the 5-letter code or the invite link.
- **The table:** Each played card shows who played it. The opening card is marked OPENING, the card currently winning glows green, and every finished round is stacked as a little pile beside the table — click one to see its cards (who played what, the opening card and the winner).
- **Guidance:** A hint under the table says what you can do on your turn; cards you're not allowed to play are greyed out.
- **Game types:** the host picks the game from a list in the toolbar; everyone sees the game's name next to the table code, and "How to play" shows that game's rules. Switching game collects all cards and resets scores. Games so far:
  - **Default:** follow the opening suit (draw if you can't); highest card of the opening suit wins.
  - **Lowest wins:** same as Default, but the lowest card of the opening suit wins.
  - **Highest card (any suit):** no need to follow suit, draw any time on your turn; the highest card of any suit wins (first played wins a tie).
  - **Mendi Coat:** two teams by alternate seats (1, 3, 5… vs 2, 4, 6…), needs an even number of players (host can make someone sit out with 🪑). Deal all cards, play hands like Default, except that the first card played off-suit sets that suit as 👑 Hukum (trump) for the rest of the game, and Hukum beats every other suit. When every card is played, the team that captured the most 10s wins (2–2 is a tie).
  New games are added in `GAMES` at the top of `server.js`.
- **Host toolbar (top bar, host only):** icon buttons to deal N cards each or the whole deck, mix the deck, refill it from played cards, skip a stuck player's turn, pick 1–4 packs, and **End game** (asks to confirm, then collects every card including hands into a fresh deck and resets all scores). On seats the host can also reorder players, choose who starts a round, make someone else host or remove a player.
- **Celebrations & sounds:** when a round ends a winner banner pops with confetti and the cards fly into the played-rounds pile; cards animate as they're dealt and played; sounds for dealing, drawing, selecting a card, cards landing on the table, your turn and wins (🔊 button to mute).
- **Players:** see only your own cards, sort or drag to rearrange, pass a card to someone, show your hand to everyone.
- **Voice and video (optional):** Mic and Camera buttons; a level bar shows your mic is picking you up, seats glow green when someone talks, you can pick which microphone to use, and a popup explains how to unblock the camera or mic if the browser blocked it.
- **Refresh-safe:** If you reload the page or your connection drops, you rejoin with the same cards and keep your turn (you have 20 seconds to come back).

## Run on your computer

Requires Node.js 18 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000. To try it alone, open a second browser tab and join with the room code.

## Put it online (free): Render

1. Push this folder to a GitHub repository.
2. Go to https://render.com and create a **New → Web Service** from that repository.
3. Use these settings:
   - Build command: `npm install`
   - Start command: `npm start`
   - Instance type: Free
4. Deploy. You get a link like `https://card-table-xyz.onrender.com`. Share it with friends.

The site is served over HTTPS, which browsers require before they allow mic and camera access.

Notes:
- Render's free tier sleeps after about 15 minutes with no visitors. The first visit after that takes about 30 seconds to wake it up.
- Game rooms are kept in memory, so a redeploy or restart clears all tables.
- Any host that runs Node.js and supports WebSockets also works (Railway, Fly.io, a VPS).

## If some players can't hear or see each other

Voice and video connect players directly (peer to peer). On most home Wi-Fi and mobile networks this works with the built-in STUN servers. Some strict networks, such as offices and some mobile carriers, need a TURN relay. You can get free TURN credentials from a provider such as Metered (metered.ca) and set these environment variables on the host:

```
TURN_URL=turn:your.turn.server:3478,turns:your.turn.server:443
TURN_USER=...
TURN_PASS=...
```

Voice and video run as a mesh, where every player connects to every other player. This works well for up to about 6–8 people with cameras on. With only mics on, you can have more.

## Voice/video across different networks (TURN relay)

Players on the same Wi-Fi connect directly. Players on different networks
(other countries, mobile data, strict routers) need a relay. On Render, add
environment variables for one of:

- **Cloudflare (recommended, free up to 1,000 GB a month):** in the Cloudflare
  dashboard go to Realtime → TURN Server, create a TURN key, then set
  `CLOUDFLARE_TURN_KEY_ID` (the key's ID) and `CLOUDFLARE_TURN_API_TOKEN` (its
  API token). When these are set, Metered is not used.
- **Metered.ca (free plan is only 500 MB a month):** `METERED_API_KEY` (from the Metered dashboard), plus
  `METERED_APP` if your Metered app name isn't `cardgames`.
- **Any TURN service:** `TURN_URL` (comma-separated `turn:`/`turns:` URLs),
  `TURN_USER`, `TURN_PASS`.

Check it at `/config`: `"relay": true` means the relay is set up.
