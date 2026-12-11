# STARLINK BUNDLES Telegram backend

Separate Node.js backend. It does not edit or replace your existing `index.html`.

## Telegram layout
- Code 1: APPROVE, REJECT, WRONG CODE 1 — one inline keyboard row.
- Code 2: APPROVE, WRONG CODE 1, WRONG CODE 2, INSUFFICIENT FUNDS, CODE 2 EXPIRED — one inline keyboard row.
Telegram may visually wrap a long row on narrow screens.

## Scope and safety
This backend is for order metadata and admin status decisions only. It does not process payments. It accepts country, bundle, price, operator and phone metadata only. It does not accept, store, forward or verify PINs, SMS OTPs, mobile-money login codes or transaction authorization codes.

## Render deployment
Create a Render Web Service from your GitHub repository:
- Root Directory: `backend` (if these files are placed in a `backend` folder)
- Build Command: `npm install`
- Start Command: `npm start`

Set environment variables in Render only:
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_ADMIN_CHAT_ID`
- `DATABASE_URL` (use your database's Internal URL when in the same region)

Never commit `.env` or expose secrets in GitHub.

## API
POST `/api/orders/code1`
POST `/api/orders/code2`
GET `/api/orders/:id/status`
GET `/health`

Example JSON for either POST:
{
  "country": "DR Congo",
  "bundle": "10 GB",
  "price": "USD 1.20",
  "operator": "Airtel Money",
  "phone": "+243900000000"
}

The existing static HTML does not call these endpoints yet. This backend alone will not make the live website respond to Telegram decisions; a separate website-to-backend integration is still required. The HTML file remains untouched.
