# Ultra Premium Discord Music Bot — Lavalink

The Discord bot uses a **separate Lavalink v4 audio node** for voice playback. It no longer downloads
audio with yt-dlp or needs FFmpeg. The bot process and Lavalink node must both stay online, and the
bot host must be able to reach the node's TCP port.

## Deploy the Lavalink node

1. Deploy a Lavalink v4 server on a service that supports a persistent Java process and exposes a
   reachable TCP port. Keep the node running; it is separate from the Discord bot.
2. Copy [`application.yml.example`](./application.yml.example) to `application.yml` on the Lavalink
   host. Set `LAVALINK_PASSWORD` as a private environment variable on that host.
3. Confirm the YouTube plugin loads and the node listens on port `2333` (or the port assigned by
   your host). Do not use the sample password from any tutorial.

The YouTube plugin can still be blocked or rate-limited by YouTube based on the Lavalink host's IP.
Lavalink changes where audio is fetched; it does not guarantee YouTube access.

## Deploy the Discord bot

Use Node.js **22.12 or newer**. Set the start command to `npm start` (or `node index.js`) and install
packages with `npm ci`. Configure these environment variables on the bot host:

| Variable | Required | Description |
| --- | --- | --- |
| `DISCORD_TOKEN` | Yes | Private bot token from the Discord Developer Portal. |
| `LAVALINK_HOST` | Yes | Lavalink host name or IP, without `http://` or `https://`. |
| `LAVALINK_PORT` | No | Lavalink TCP port; defaults to `2333`. |
| `LAVALINK_PASSWORD` | Yes | Must match the Lavalink node's password. |
| `LAVALINK_SECURE` | No | `true` only when the node endpoint uses TLS; otherwise `false`. |
| `LAVALINK_NODE_ID` | No | Friendly node name; defaults to `main`. |
| `PREFIX` | No | Default prefix for text commands; defaults to `!`. |
| `AUTO_LINK` | No | Play pasted supported music links; defaults to `true`. |

Never put a bot token or Lavalink password in source control or share them in chat. Do not set
`LAVALINK_HOST` to `localhost` unless the Lavalink node runs in the same network namespace.

## Keeping playback instant

Two things sleep on a free plan, and both make the first `/play` slow:

- **The Lavalink node.** The bot pings the node's `/version` endpoint every 10 minutes
  (`src/keepalive.js`), which keeps the Render service awake. A play that still hits a waking node
  is retried twice before the error is shown (`src/media.js`).
- **The bot itself.** Nothing inside the bot can keep its own Render service awake. Point a free
  uptime monitor (UptimeRobot, Uptime Kuma, cron-job.org) at `https://<your-bot-host>/health`
  with a 10-minute interval so the bot never spins down.

Do not reduce the ping interval below the node's 15-minute spin-down threshold.

### Render Web Service

Create a Web Service from the `main` branch, leave Root Directory blank, and set:

- Build Command: `npm ci`
- Start Command: `npm start`
- Health Check Path: `/health`

Set all required environment variables above in Render. The health endpoint keeps the service
reachable for HTTP checks, but it does not keep a free Render Web Service awake. A sleeping bot
cannot stay connected to Discord voice; use an always-on worker or another persistent host.

## Discord setup

Invite with the `bot` and `applications.commands` scopes. The bot needs View Channel, Send Messages,
Embed Links, Connect and Speak permissions. The Lavalink host must be reachable from the bot host.
Global slash commands register on startup and can take time to appear.

For text-prefix commands and playing links pasted in chat, enable **Message Content Intent** in the
Developer Portal. The bot also supports slash commands without that intent.

## Features

- Per-server queues, volume, single-track loop, pause/resume/skip/stop and player controls.
- Autoplay, enabled by default; it tries SoundCloud before YouTube Music and YouTube, then stops when nobody else is listening. Failed YouTube playback also retries through SoundCloud. `/autoplay` toggles it.
- `/247` rejoins a voice channel after a restart or disconnect; `/leave` turns it off.
- SoundCloud-first search with YouTube Music and YouTube fallbacks, plus YouTube, SoundCloud and Spotify links, subject to source/provider availability.
- Per-server bot images and player GIFs.

Settings commands need **Manage Server**. Also give the bot **Attach Files** and **Read Message
History** for player controls and uploads. Type `/help` for the command list.

## Troubleshooting

| Message | Check |
| --- | --- |
| `Set LAVALINK_HOST and LAVALINK_PASSWORD` | Add node connection details to the bot host's environment. |
| `No audio node is available` | Verify host, port, password, TLS setting, and that Lavalink is running. |
| `Lavalink search timed out` / `Lavalink node is disconnected` | Check the Lavalink Render service logs and wait for it to reconnect. Free services can sleep or restart; the bot retries a waking node twice before failing. |
| `Could not connect to the voice channel` / no audio | Check Discord Connect/Speak permissions, Lavalink logs, and bot-to-node network access. |
| `This video requires login.` / `Sign in to confirm you're not a bot` | The node has no signed-in YouTube account. Complete the `google.com/device` flow described in the lavalink repository's README, then redeploy. |
| Lavalink reports YouTube 403/429 | The provider may be blocking or rate-limiting the Lavalink host's IP. Cookies do not guarantee a fix. |

Keep your `.env` and `data/` folder when updating. Never share `.env`, the bot token, or the Lavalink
password.
