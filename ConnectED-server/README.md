# ConnectED — Server (Express + Stripe + Firestore)

## Overview
This server provides:
- `POST /create-checkout-session` — create a Stripe Checkout session for subscriptions
- `POST /webhook` — receive Stripe webhook events and sync subscription status to Firestore

## Deployment
1. Copy `.env.example` to `.env` and fill your Stripe keys and Firebase service account path.
2. Place your Firebase service account JSON at the path set in `FIREBASE_SERVICE_ACCOUNT_PATH`.
3. Install dependencies: `npm install`
4. Start the server: `npm start`

For production, host on Render, Heroku, Railway, or any Node-friendly host. Ensure:
- The `/webhook` endpoint is reachable via HTTPS (required by Stripe).
- The raw request body is passed to the webhook handler (we use bodyParser.raw).

## Firestore structure recommendation
Collection: `users`
Document id: Firebase `uid` (Auth uid)
Example:
{
  email: "student@example.com",
  stripeCustomerId: "cus_...",
  subscription: {
    id: "sub_...",
    status: "active",
    priceId: "price_...",
    current_period_end: 1712345678
  }
}

## Notes
- Use Stripe test cards in testing: 4242 4242 4242 4242 (any future expiry, CVC 123)
- Do not commit `.env` or service account JSON to source control.
