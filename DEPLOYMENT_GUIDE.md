# Majestic Chat - Deployment Guide

Production runs on two Oracle Cloud servers in Mumbai (me-a and me-b) behind a free Oracle network load balancer. Caddy on each server handles HTTPS and sends `chat.majesticescape.in` to this server, which runs as the systemd service `me-chat`. It is live on me-a. me-b keeps a built standby copy that starts by itself after about a minute of me-a failures (both share one Redis).

Server setup, the release script, rollback and auto-deploy are documented in the private ops repo: [majestic-escape-ops, `oracle/`](https://github.com/Majestic-Escape/majestic-escape-ops/tree/main/oracle). This guide covers what is specific to the chat server.

## Architecture Overview

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│  user.website   │────▶│  Chat Server     │────▶│   MongoDB       │
│  (Oracle)       │     │  (Oracle)        │     │   (Atlas)       │
└─────────────────┘     └──────────────────┘     └─────────────────┘
                               │
┌─────────────────┐            │                 ┌─────────────────┐
│  admin.site     │────────────┘                 │   Redis         │
│  (Oracle)       │                              │   (Upstash)     │
└─────────────────┘                              └─────────────────┘
```

## How a change goes live

Every commit pushed to `master` is built (`npm ci && npm run build:shared && npm run build:server`) and released automatically within a few minutes by `me-autodeploy`, a timer on me-a. A release goes live only if `/health` answers; otherwise the previous release stays. The owner gets an email for every deploy.

To undo a change, revert it on `master`. The revert deploys like any other commit. The ops README explains how to switch back to an older release by hand.

Check after a deploy:

```bash
curl https://chat.majesticescape.in/health
# {"status":"ok","timestamp":"..."}
```

## Environment Variables

Settings and secrets live on the servers in `/etc/majestic/chat.env`, not in this repo. Keep the file the same on me-a and me-b. After a change, restart the server on me-a: `sudo systemctl restart me-chat`.

> **⚠️ Data isolation: read before pasting any URI**
>
> The chat server uses **the database-name segment of `MONGODB_URI` to separate environments**. Each deployment must use a different DB name, or dev/staging will read and write production conversations.
>
> | Deployment | Domain | Database name |
> |---|---|---|
> | Production | `majesticescape.in` | `majestic-chat` |
> | Staging / Dev (not running now) | `user.me.coderelix.in` | `majestic-chat-dev` |
> | Local development | `localhost` | `majestic-chat-localdev` |
>
> Atlas creates the database lazily on first write, so no manual setup is needed.

### Chat server (`chat.env`)

| Variable       | Required | Description                                                  |
| -------------- | -------- | ------------------------------------------------------------ |
| `MONGODB_URI`  | Yes      | MongoDB connection string for the chat database              |
| `REDIS_URL`    | Yes      | Redis connection for real-time pub/sub                       |
| `JWT_SECRET`   | Yes      | JWT secret (must match server.me)                            |
| `PORT`         | Yes      | Server port (3002 locally and on the servers)                |
| `NODE_ENV`     | Yes      | `production` or `development`                                |
| `CORS_ORIGIN`  | Yes      | Comma-separated list of allowed origins (the site and admin) |
| `MAIN_API_URL` | Yes      | Backend API URL: `https://server.majesticescape.in/api/v1`   |

### Frontend (`user.website`, `/etc/majestic/site.env`)

| Variable               | Required | Description                                     |
| ---------------------- | -------- | ----------------------------------------------- |
| `NEXT_PUBLIC_CHAT_URL` | Yes      | Chat server URL: `https://chat.majesticescape.in` |

Include the `https://` prefix and no trailing slash. The site reads this at build time, so a change takes effect with its next release.

Production uses Upstash Redis. `.github/workflows/redis-keepalive.yml` keeps the free database from being archived for inactivity.

---

## Troubleshooting

### Build Fails

**Error**: `Cannot find module '@majestic/chat-shared'`

**Solution**: `shared` must be built before the server: `npm run build:shared && npm run build:server` (the release script does this).

### CORS Errors

**Error**: `Access-Control-Allow-Origin` errors in browser

**Solution**:

1. Check `CORS_ORIGIN` includes your frontend domain
2. Ensure no trailing slashes in the domain
3. Restart the chat server after changing it

### Connection Refused

**Error**: `Failed to connect to chat server`

**Solution**:

1. Check `https://chat.majesticescape.in/health`
2. Check `NEXT_PUBLIC_CHAT_URL` on the site has the correct domain and the `https://` prefix

### JWT Verification Failed

**Error**: Authentication errors in chat

**Solution**:

1. Ensure `JWT_SECRET` in `chat.env` matches `JWT_SECRET` in server.me
2. Check the token is being passed correctly from the frontend

### Redis Connection Failed

**Error**: Redis client errors in the chat server logs

**Solution**:

1. Verify `REDIS_URL` is correct
2. Check the Redis instance is running

### URL Appending Instead of Replacing

**Error**: Request URL shows `your-domain.com/chat-url/api/...`

**Solution**:

1. Ensure `NEXT_PUBLIC_CHAT_URL` starts with `https://`
2. No trailing slash at the end
3. Make a new site release after fixing it

---

## Useful Commands

### Local Development

```bash
# Start chat server locally
cd majestic-chat
npm install
npm run dev:server
```

### Build Locally

```bash
# Build all packages
npm run build

# Build specific packages
npm run build:shared
npm run build:server
```

### Logs in Production

```bash
# On me-a (or on me-b if its standby copy took over)
journalctl -u me-chat
```

---

## URLs Reference

### Production

- **Frontend**: https://majesticescape.in
- **Admin**: https://admin.majesticescape.in
- **Backend API**: https://server.majesticescape.in/api/v1
- **Chat Server**: https://chat.majesticescape.in

The old development environment (`user.me.coderelix.in` and its chat server) ran on Vercel and Railway and is not running now.

Last updated: December 5, 2026
