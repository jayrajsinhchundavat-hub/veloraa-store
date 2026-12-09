# VELORAA — Real Full-Stack E-Commerce Starter

A production-ready custom online store for **VELORAA** featuring a Node.js/Express backend, **Supabase** (PostgreSQL database + Admin Auth), **Razorpay** (real UPI, card & netbanking payments with server-side signature verification), and a protected **Admin Dashboard** (`/admin.html`).

## 1. Prerequisites
- [Node.js](https://nodejs.org/) v18+
- A free [Supabase](https://supabase.com/) project
- A [Razorpay](https://razorpay.com/) account (start with Test Mode keys)

## 2. Set Up Supabase (Database & Admin Login)
1. Create a new project in Supabase.
2. Open **SQL Editor** in your Supabase dashboard and run the entire contents of `supabase/schema.sql`.
3. Go to **Authentication → Users → Add User** and create your admin account (e.g. `admin@veloraa.in` with a strong password).
4. Copy your **Project URL**, **anon public key**, and **service_role key** from **Project Settings → API**.

## 3. Configure Environment Variables
Copy `.env.example` to `.env` and fill in your keys:

```bash
cp .env.example .env
```

Required variables:
- `SUPABASE_URL`: Your Supabase project URL
- `SUPABASE_ANON_KEY`: Your Supabase anon public key
- `SUPABASE_SERVICE_ROLE_KEY`: Your Supabase service_role key (keep secret, server-only)
- `ADMIN_EMAIL`: The exact email you created in Supabase Auth
- `RAZORPAY_KEY_ID`: Your Razorpay Key ID (`rzp_test_...` for testing)
- `RAZORPAY_KEY_SECRET`: Your Razorpay Key Secret

## 4. Run Locally
```bash
npm install
npm start
```
- **Storefront:** `http://localhost:3000`
- **Admin Dashboard:** `http://localhost:3000/admin.html`

## 5. Deploy Live
You can deploy this repository directly to **Render**, **Railway**, or **Vercel** (set all `.env` variables in your host's dashboard and point your custom domain, e.g. `veloraa.in`).
