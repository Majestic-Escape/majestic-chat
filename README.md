# MajesticEscape Chat System

Real-time chat system for property rentals built with Socket.io and React.

## Architecture

This is a monorepo containing 3 packages:

- **@majestic/chat-shared**: Shared types, schemas, and utilities
- **@majestic/chat-server**: Socket.io server for real-time messaging
- **@majestic/chat-client**: React SDK for frontend integration

## Getting Started

```bash
# Install dependencies
npm install

# Build all packages
npm run build

# Build specific package
npm run build:shared
npm run build:server
npm run build:client

# Start development server
npm run dev:server
```

## Integration

This chat system integrates with:

- **server.me**: Express backend (JWT authentication)
- **user.website**: Next.js frontend (chat UI)

## Environment Variables

Copy `.env.example` to `.env` and configure:

```env
MONGODB_URI=mongodb+srv://.../majestic-chat-localdev?...
REDIS_URL=redis://...
JWT_SECRET=same_as_server_me
PORT=3002
CORS_ORIGIN=https://www.majesticescape.in
```

> **Cluster and database name encode the environment.** The cluster and DB segment of `MONGODB_URI` keep live chat apart from dev, staging and local. Pick the right one:
>
> - `majestic-chat` on live's cluster → production only
> - `majestic-chat` on its own Atlas cluster → dev (`chat.majestic-escape-dev.duckdns.org`) and staging (`chat.majestic-escape-staging.duckdns.org`), one cluster each
> - `majestic-chat-localdev` → local development
>
> See `DEPLOYMENT_GUIDE.md` for the full rationale and per-deployment values.

## Deploy

Production runs on two Oracle Cloud servers in Mumbai (me-a and me-b) behind a free Oracle network load balancer, with Caddy handling HTTPS. The chat server runs as a systemd service: live on me-a, with a standby on me-b. Every commit pushed to `production` is built and released automatically within a few minutes by `me-autodeploy`. Settings and secrets live on the servers in `/etc/majestic/chat.env`, not in this repo.

Changes reach `production` through PRs: first into `development` (the default branch, deployed to dev at https://chat.majestic-escape-dev.duckdns.org), then `staging` (deployed to https://chat.majestic-escape-staging.duckdns.org), then `production`. Never push to `production` directly.

See `DEPLOYMENT_GUIDE.md`, and the private ops repo [majestic-escape-ops, `oracle/`](https://github.com/Majestic-Escape/majestic-escape-ops/tree/main/oracle) for server setup, rollback and auto-deploy.

## Documentation

See `monorepo-prompt-roadmap.md` for complete implementation guide.
