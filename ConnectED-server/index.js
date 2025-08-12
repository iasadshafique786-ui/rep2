/**
 * ConnectED — Express server for Stripe Checkout + Webhook + Firestore sync
 *
 * IMPORTANT:
 *  - Put real keys in .env (see .env.example)
 *  - For production, run behind HTTPS. Use secure env management on your host.
 *
 * Endpoints:
 *  POST /create-checkout-session   --> body: { priceId, uid }  (returns { sessionId })
 *  POST /webhook                   --> Stripe webhook endpoint (raw body required)
 *
 * Firestore layout (recommended):
 *  /users/{uid}:
 *     email: string
 *     stripeCustomerId: string
 *     subscription: {
 *       id: string,
 *       status: string,
 *       priceId: string,
 *       current_period_end: number (unix seconds)
 *     }
 */
require('dotenv').config();
const express = require('express');
const app = express();
const Stripe = require('stripe');
const stripe = Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_REPLACE');
const cors = require('cors');
const bodyParser = require('body-parser');
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');

// Initialize Firebase Admin
// You can either provide a path to a service account JSON file via FIREBASE_SERVICE_ACCOUNT_PATH
// or set GOOGLE_APPLICATION_CREDENTIALS in the environment per Google practice.
const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || './serviceAccountKey.json';
if (fs.existsSync(serviceAccountPath)) {
  admin.initializeApp({
    credential: admin.credential.cert(require(serviceAccountPath))
  });
} else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  admin.initializeApp();
} else {
  console.warn('Firebase service account not found. Webhook handling will fail until configured.');
}

const db = admin.firestore ? admin.firestore() : null;

// Middleware
app.use(cors());
// Use JSON parser for most routes
app.use(express.json());

// Create Checkout Session
app.post('/create-checkout-session', async (req, res) => {
  try {
    const { priceId, uid, successUrl, cancelUrl } = req.body;
    if (!priceId) return res.status(400).json({ error: 'Missing priceId' });

    // Optionally create or retrieve a Stripe Customer for the user
    let customerId = null;
    if (uid && db) {
      const userRef = db.collection('users').doc(uid);
      const userDoc = await userRef.get();
      if (userDoc.exists && userDoc.data().stripeCustomerId) {
        customerId = userDoc.data().stripeCustomerId;
      } else {
        // create a new customer
        const customer = await stripe.customers.create({
          metadata: { uid }
        });
        customerId = customer.id;
        await userRef.set({ stripeCustomerId: customerId }, { merge: true });
      }
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      customer: customerId || undefined,
      success_url: successUrl || (process.env.SUCCESS_URL || 'https://your-app.com/dashboard'),
      cancel_url: cancelUrl || (process.env.CANCEL_URL || 'https://your-app.com/checkout'),
    });

    res.json({ sessionId: session.id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Stripe webhook handler - must use raw body
// Configure webhook signing secret in .env as STRIPE_WEBHOOK_SECRET
app.post('/webhook', bodyParser.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_REPLACE';
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error('⚠️  Webhook signature verification failed.', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Handle the event
  try {
    switch (event.type) {
      case 'checkout.session.completed':
        {
          const session = event.data.object;
          // For subscription mode, get subscription info
          if (session.mode === 'subscription') {
            const subscriptionId = session.subscription;
            const customerId = session.customer;
            // fetch subscription from Stripe
            const subscription = await stripe.subscriptions.retrieve(subscriptionId);
            // update Firestore: find user by customer metadata uid if present
            if (db) {
              const uid = subscription.metadata?.uid || session.client_reference_id || null;
              // Best practice: store mapping in users collection during create-checkout-session
              if (uid) {
                const userRef = db.collection('users').doc(uid);
                await userRef.set({
                  subscription: {
                    id: subscription.id,
                    status: subscription.status,
                    priceId: subscription.items.data[0].price.id,
                    current_period_end: subscription.current_period_end
                  },
                  stripeCustomerId: customerId
                }, { merge: true });
              }
            }
          }
        }
        break;

      case 'invoice.payment_succeeded':
        {
          const invoice = event.data.object;
          const subscriptionId = invoice.subscription;
          // update subscription status in Firestore
          if (db && subscriptionId) {
            // find user by subscription id (you might store a mapping)
            const usersRef = db.collection('users');
            const q = await usersRef.where('subscription.id', '==', subscriptionId).limit(1).get();
            if (!q.empty) {
              const doc = q.docs[0];
              await doc.ref.set({
                subscription: {
                  id: subscriptionId,
                  status: 'active',
                  current_period_end: invoice.lines.data[0]?.period?.end || null
                }
              }, { merge: true });
            }
          }
        }
        break;

      case 'invoice.payment_failed':
        {
          const invoice = event.data.object;
          const subscriptionId = invoice.subscription;
          if (db && subscriptionId) {
            const usersRef = db.collection('users');
            const q = await usersRef.where('subscription.id', '==', subscriptionId).limit(1).get();
            if (!q.empty) {
              const doc = q.docs[0];
              await doc.ref.set({
                subscription: {
                  id: subscriptionId,
                  status: 'past_due'
                }
              }, { merge: true });
            }
          }
        }
        break;

      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        {
          const subscription = event.data.object;
          const subscriptionId = subscription.id;
          if (db && subscriptionId) {
            const usersRef = db.collection('users');
            const q = await usersRef.where('subscription.id', '==', subscriptionId).limit(1).get();
            if (!q.empty) {
              const doc = q.docs[0];
              await doc.ref.set({
                subscription: {
                  id: subscriptionId,
                  status: subscription.status,
                  current_period_end: subscription.current_period_end || null
                }
              }, { merge: true });
            }
          }
        }
        break;

      default:
        console.log(`Unhandled event type ${event.type}`);
    }
  } catch (e) {
    console.error('Error handling webhook event', e);
  }

  // Return a response to acknowledge receipt of the event
  res.json({ received: true });
});

const PORT = process.env.PORT || 4242;
app.listen(PORT, () => console.log(`ConnectED server listening on ${PORT}`));
