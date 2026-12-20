# AI Executive Briefing

Runs on your Mac. Every 2 hours (7am–11pm ET), it pulls news from about 25 free sources (Bluesky, RSS and public Telegram channels), removes duplicates, sends them to Gemini, and delivers a concise intelligence brief to Telegram.

No cloud required. No subscriptions. Costs about $0.48/month in API calls.

## What it monitors

The service tracks 40 accounts across 5 batches, all fetched in parallel:

| Batch | Accounts |
|-------|----------|
| News & Analysis | nexta_tv, zerohedge, lookner, ariehkovler, RonFilipkowski, maggieNYT, TreyYingst |
| Intel & OSINT | Osint613, sentdefender, IntelCrab, bellingcat, ELINTNews, AuroraIntel, IntelPointAlert, JakeTapper |
| Military & Aviation | IntelDoge, IntelSky, AircraftSpots, air_intel, Global_MIL_Info, Osinttechnical, WarSpotting, MT_Anderson |
| Middle East | EretzIsrael, gaza_report, Israel_Alma_org, IsraelRadar_com, rawsalerts, DanWilliams, Tendar, FinancialJuice, AvivaKlompas, BBCBreaking |
| Major Outlets | CNNBrk, Reuters, AP, WSJbreakingnews, AJEnglish |

### Changing the sources

Edit `newsFeeds.sources` in `src/config.js`. Each entry has a `type` (`bluesky`, `rss` or `telegram`), an `author` label and a `source` (Bluesky handle, feed URL or channel name).

### Adding Twitter

Twitter is off by default. Set `TWITTER_ENABLED=true` and `TWITTER_API_KEY` in `.env`, then restart; tweets are added to the news feeds. The accounts are in `src/config.js`: the `batches` array holds 5 sub-arrays — one per parallel request. Each account is a Twitter username string (no `@`).

```js
batches: [
  ['nexta_tv', 'zerohedge', 'lookner', ...],  // batch 1
  ['Osint613', 'sentdefender', ...],           // batch 2
  // ...
],
```

Keep batches balanced — the service waits for all 5 to finish before generating the brief. If one batch has 20 accounts and another has 2, you're bottlenecked on the big one.

## Tech

- **News sources**: free Bluesky, RSS and Telegram feeds; no API keys (`src/newsFeeds.js`)
- **Twitter data** (optional, off by default): [TwitterAPIs](https://www.twitterapis.com) — a third-party Twitter API provider, not the official Twitter API. Cheaper and less restrictive for read-only use.
- **AI summarization**: Gemini 2.5 Flash, up to 3 calls per brief: score, write, review (Flash-Lite writes runs of 10 items or fewer)
- **Delivery**: Telegram Bot API
- **Scheduler**: `node-cron` running on the local machine
- **Dedup**: Last 3 briefs + last 3 tweet sets stored in `data/state.json` — prevents re-reporting stories and re-processing identical tweets across runs

## Setup

### 1. Prerequisites

- Node.js 18+ on your Mac
- Optional: a TwitterAPIs (twitterapis.com) account and API key
- A Gemini API key (Google AI Studio — free tier works)
- A Telegram bot token and your chat ID

### 2. Install

```bash
npm install
```

### 3. Configure

```bash
cp .env.example .env
```

Fill in `.env`:

```
TWITTER_API_KEY=       # from twitterapis.com dashboard
GEMINI_API_KEY=        # from aistudio.google.com
TELEGRAM_BOT_TOKEN=    # from @BotFather on Telegram
TELEGRAM_CHAT_ID=      # from @userinfobot on Telegram
```

### 4. Test

```bash
npm run run-once
```

Runs one cycle immediately, bypassing the schedule window. Check Telegram for the brief.

### 5. Run as a background daemon (Mac)

Copy the example plist, fill in your actual paths, and load it:

```bash
# 1. Copy the example
cp exec-briefing.plist.example exec-briefing.plist

# 2. Edit exec-briefing.plist — update these two values:
#    /path/to/node         → output of: which node
#    /path/to/executive-news  → full path to this folder

# 3. Find your Node path
which node

# 4. Create the logs directory
mkdir -p ~/Library/Logs/exec-briefing

# 5. Install the daemon
cp exec-briefing.plist ~/Library/LaunchAgents/com.exec-briefing.plist
launchctl load ~/Library/LaunchAgents/com.exec-briefing.plist

# 6. Verify
launchctl list | grep exec-briefing

# 7. Watch logs
tail -f ~/Library/Logs/exec-briefing/stdout.log
```

To stop it:
```bash
launchctl unload ~/Library/LaunchAgents/com.exec-briefing.plist
```

## Changing the schedule

Edit `src/config.js`:

```js
schedule: {
  timezone: 'America/New_York',
  // Every day: runs every 2 hours between these times
  daily: { start: 7, end: 23, intervalHours: 2, openingHour: 7 },
},
```

`start` and `end` are hours in 24h format. The `openingHour` brief covers everything from midnight to the first run. Change `timezone` to any [IANA timezone string](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones) — e.g., `'Europe/London'` or `'Asia/Dubai'`.

After editing, restart the daemon:
```bash
launchctl unload ~/Library/LaunchAgents/com.exec-briefing.plist
launchctl load ~/Library/LaunchAgents/com.exec-briefing.plist
```

## Architecture

```
node-cron (schedule check)
  → fetch all news feeds in parallel (plus Twitter, if enabled)
  → load data/state.json (last 3 briefs + tweet sets, for dedup)
  → filter: timestamp filter → tweet-text dedup against last 3 runs
  → write the brief (story exclusion list: last 8 briefs)
  → Gemini 2.5 Flash scores every item, flags outcomes and higher tolls of stories already sent, then writes from the best 60
  → Gemini 2.5 Flash review: drops repeats (in this brief or recent ones), extra lines on a running story, and soft news
  → ZeroHedge-only stories are credited and moved out of Urgent
  → Telegram sendMessage
  → save to data/state.json (rolling history, max 3 entries each)
```

**Cost**: ~$0.48/month at current Gemini pricing vs ~$53/month for equivalent cloud automation.

## Running in the cloud (optional)

The service is designed for local use, but it runs fine on any Linux server or VPS if you want 24/7 uptime independent of your Mac.

### Option A: Linux VPS (DigitalOcean, Hetzner, etc.)

```bash
# On the server
git clone https://github.com/isdscuba/ai-executive-briefing.git
cd ai-executive-briefing
npm install
cp .env.example .env
# fill in .env with your keys

# Run with pm2 (keeps it alive on restart)
npm install -g pm2
pm2 start src/index.js --name exec-briefing
pm2 save
pm2 startup  # follow the output instructions to survive reboots
```

### Option B: Railway / Render (free tiers available)

Both platforms support Node.js deployments directly from GitHub. Connect the repo, add your env vars in the dashboard, and set the start command to `node src/index.js`. Railway's free tier ($5 credit/month) covers this service's usage comfortably.

### Option C: Docker

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --production
COPY . .
CMD ["node", "src/index.js"]
```

```bash
docker build -t exec-briefing .
docker run -d --restart always --env-file .env exec-briefing
```

## Development

```bash
npm test               # all tests
npm run test:unit      # unit tests only
npm run test:coverage  # with coverage report
npm run test:watch     # watch mode
```

## License

MIT
