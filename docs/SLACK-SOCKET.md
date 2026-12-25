# Slack socket mode

Socket mode needs no public URL: the worker opens a WebSocket through
`apps.connections.open` and acks every envelope inside Slack's 3 second budget
before the turn runs. Use it when the runtime lives behind NAT, on a laptop, or
on a host you do not want exposed.

## Credentials

```
SLACK_BOT_TOKEN=xoxb-...        # chat:write, app_mentions:read, im:history, im:read
SLACK_APP_TOKEN=xapp-...        # connections:write (app-level token)
SLACK_SIGNING_SECRET=...        # only needed when the Events API route is also on
```

## Check before you start

```
node packages/runtime/dist/src/main.js --check
```

Prints the team, bot user and bot id from `auth.test`, then proves
`apps.connections.open` grants a socket URL. Missing or rejected credentials exit
non-zero with the variable named, so a supervisor will not silently loop.

## Run it

```
npm run build && node packages/runtime/dist/src/main.js
```

If `SLACK_APP_TOKEN` is set the worker starts socket mode automatically; the HTTP
server still listens for `/healthz` and the `/v1` API. Replies go out through
`chat.postMessage` as the bot.

## Keep it alive

The bot going quiet is almost always the process dying, not the code. Pick one:

```
sudo cp deploy/blud.service /etc/systemd/system/
sudo systemctl enable --now blud
journalctl -u blud -f
```

```
pm2 start packages/runtime/dist/src/main.js --name blud --restart-delay 5000
```

```
docker build -t blud . && docker run -d --restart=always --env-file .env -p 8080:8080 blud
```

`Restart=always` plus `StartLimitIntervalSec=0` matters: the default start limit
gives up after five fast failures, which looks exactly like a bot that stopped
answering.
