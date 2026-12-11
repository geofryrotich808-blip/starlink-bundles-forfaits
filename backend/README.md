# STARLINK BUNDLES Telegram backend

This is a separate Node.js backend. It does not modify or replace the website's `index.html`.

## Files
- `server.js` — Express API and Telegram bot.
- `package.json` — Node.js dependencies and start command.
- `.env.example` — names of required environment variables; never put real secrets here.
- `.gitignore` — excludes local dependencies and `.env`.

## Render configuration
- Runtime: Node
- Root Directory: `backend`
- Build Command: `npm install`
- Start Command: `npm start`

Set these environment variables in Render:
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_ADMIN_CHAT_ID`
- `DATABASE_URL`

## Routes
- `GET /health`
- `POST /api/orders/code1`
- `POST /api/orders/code2`
- `GET /api/orders/:id/status`

Order request JSON fields: `country`, `bundle`, `price`, `operator`, `phone`.

The backend sends order metadata only. It must not receive or store mobile-money PINs, SMS OTPs, passwords, or account authentication credentials.

## Important
The existing static website is not automatically connected to these API routes. A separate, explicitly approved integration step is required before website actions can create backend requests or react to admin decisions.
