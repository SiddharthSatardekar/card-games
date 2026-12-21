# Card Table

Play cards online with friends, with voice and video chat.

## What it does

- **Rooms:** Create a table and share the 5-letter code or the invite link.
- **Host controls:**
  - Collect all cards and shuffle a fresh deck (1–4 decks, jokers optional).
  - Deal N cards to each player, or deal the whole deck.
  - Shuffle the draw pile, or shuffle the table pile back into it.
  - Turn on "take turns" so only one player at a time can draw or play.
  - Reorder seats, hand the turn to someone, make someone else host, or remove a player.
- **Players:**
  - See only your own cards.
  - Draw from the deck, play cards to the table, or pick up the top card from the table.
  - Pass cards to another player or put them at the bottom of the deck.
  - Sort your hand, or drag cards to rearrange them.
  - Show your hand to everyone, and end your turn.
- **Voice and video (optional):** Anyone can join without a camera or mic. Use the Mic and Camera buttons to turn them on or off at any time; video appears on your seat. If the browser has blocked them, a popup explains how to unblock them on that device. An activity log shows every move. There is no text chat.
- **Rounds & scores:** When every player has drawn a card, the host gets a "Who won?" panel and picks the winner (or "Nobody / tie") — you decide by your own game's rules. Wins are kept on a scoreboard with round history. The host can also end a round early or reset scores.
- **Voice helpers:** A level bar on the Mic button shows your mic is picking you up, seats glow green when someone talks, you can pick which microphone to use (e.g. a Bluetooth headset), and a seat shows "no voice link" if the network blocked the connection.
- **Refresh-safe:** If you reload the page or your connection drops, you rejoin with the same cards.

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
