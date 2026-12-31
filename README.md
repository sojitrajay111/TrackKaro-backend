# 🛡️ TrackKaro Backend — NestJS, MongoDB & Gemini AI API

The official backend API service for **TrackKaro**, a personal finance, digital bahi khata, and group expense management ecosystem. Built with **NestJS**, **MongoDB (Mongoose)**, **TypeScript**, and **Google Gemini**.

---

## 🌟 Key Features

- **🔐 Robust JWT Authentication:** Access token + refresh token rotation with bcrypt password hashing, stolen-token-reuse detection, and token invalidation.
- **📧 Email OTP Password Reset:** `/auth/forgot-password` emails a time-limited 6-digit code via Gmail SMTP (nodemailer); `/auth/reset-password` verifies it, updates the password, and revokes every existing session.
- **📊 Real-Time Financial Transactions:** Complete CRUD for income and expenses with category aggregation, Indian Rupee (`₹`) minor-unit integer precision, and monthly filtering.
- **📖 Digital Bahi Khata Ledger:** Customer-centric debt and credit ledgers with settlement tracking and transaction history.
- **👥 Expense Groups & Debt Simplification:** Multi-member expense groups with equal, exact, percentage, and share-based splitting (stored splits always add up exactly), plus a built-in greedy pairwise debt simplification engine to minimize inter-member transactions.
- **🔏 Group Permissions:** Only the group owner or the person who added an expense can edit or delete it (`canEdit` in responses). Invite codes are 10 characters (`TK` + 8 random).
- **♻️ Idempotent Writes:** A write sent with an `Idempotency-Key` header runs once; a repeat gets the stored response, so offline retries can't create duplicates.
- **🗑️ Account Deletion:** `DELETE /account` (password required) removes the user, their data and every session; `DELETE /account/data` clears the data and keeps the login.
- **✅ Group Expense Confirmations:** `GET /groups/pending-confirmations` aggregates every unconfirmed split across all of a user's groups (owned or joined); `POST /groups/:id/expenses/:expenseId/confirm` turns a confirmed split into a real personal transaction, with a category suggested from the group's category. A self-healing lookup links a group's placeholder "you" member to the real account the first time it's queried, so older groups created before an invite flow existed still resolve correctly.
- **🎯 Category Spending Budgets:** Monthly budget limits per category with automatic 80% and 100% threshold alerting.
- **⏰ Smart Bill & EMI Reminders:** Scheduled reminder tracking with due dates and payment status.
- **📱 Recurring Subscriptions & Redundancy Audit:** Tracks recurring annual and monthly commitments, calculates amortized monthly costs, and flags duplicate services.
- **🛍️ Deals & Affiliate Engine:** A provider-abstracted, provider-neutral deal-discovery system — `GET /deals/search` tries real marketplace providers (Amazon India through RapidAPI, then Cuelinks) in the default `provider` engine mode, and never fabricates a product, price, or link. Real offers are deduplicated into a canonical `Product`/`MerchantOffer` catalog with an append-only `PriceHistory` (so "is this actually a low price?" is answerable from real data), a freshness/caching layer that avoids re-hitting a provider for an identical search, price alerts (`DealAlert`, re-checked once a day), and click tracking (`DealClick`). Buy links become Cuelinks affiliate links only when `CUELINKS_AFFILIATE_LINKS=on` and Cuelinks reports the store as approved. The pre-existing Gemini-generated deal finder is preserved as an explicit `legacy` engine mode for side-by-side comparison (`DEALS_ENGINE_MODE=legacy`, or per-request `?engine=legacy`), and never touches the new catalog tables — see `src/modules/deals/providers/` and `src/modules/deals/engine/`.
- **💰 Dynamic Savings Hub:** Computes genuine capital preserved from tracked deals, coupons, cashbacks, and eliminated subscriptions. Neither the app nor any website page currently uses it.
- **🤖 AI Service (Google Gemini; OpenAI optional for chat):**
  - **Financial Copilot (`POST /assistant/messages`):** Ingests live user financial summaries and answers queries with prompts tailored for India (INR ₹, UPI, EMIs).
  - **Receipt Vision OCR (`POST /assistant/scan-bill`):** Extracts merchant, amount, category, and date directly from receipt images.
  - **Voice (`POST /assistant/voice-intent`, `/transcribe`, `/smart-parse`, `/parse-task`):** Understands spoken or typed English, Hindi and Gujarati. `voice-intent` never saves anything.
  - **Graceful Local Fallback:** Automatically falls back to local rule-based analytics if `GEMINI_API_KEY` is not provided or offline.

---

## 🛠️ Technology Stack

| Layer | Technology | Purpose |
|---|---|---|
| **Runtime & Framework** | Node.js (v18+) · NestJS 10 · TypeScript | Modular, enterprise-grade architecture |
| **Database & ODM** | MongoDB Atlas · Mongoose 8 | Multi-model persistence (transactions, groups, budgets, deals) |
| **Authentication** | Passport · JWT (Access + Refresh) · bcrypt | Secure, stateless authentication with session control |
| **AI & Automation** | Google Gemini (`gemini-3.5-flash-lite`, `gemini-2.5-flash`; `gemini-3.6-flash` for bill photos and speech) over HTTPS; OpenAI `gpt-4o-mini` for chat if a key is set | Conversational copilot, document OCR, natural language parser |
| **Deals** | RapidAPI Real-Time Amazon Data | Live Amazon India search |
| **Push** | Firebase Cloud Messaging (`firebase-admin`) | Budget and group activity alerts |
| **Affiliate & Monetization** | Cuelinks API / Linksredirect | Universal Indian merchant affiliate link resolution |
| **Security & Utilities** | Helmet · Throttler · class-validator | Rate limiting, HTTP header hardening, strict DTO validation |
| **Mailing** | Nodemailer · Gmail SMTP | Secure 6-digit OTP delivery for password reset |

---

## 🚀 Getting Started

### 1. Environment Configuration

Copy the example environment file and populate your credentials:

```bash
cp .env.example .env
```

Key environment variables:

```env
PORT=4000
MONGO_URI=mongodb+srv://<username>:<password>@cluster0.example.mongodb.net/?appName=Cluster0
JWT_ACCESS_SECRET=your-access-secret-32-chars-minimum
JWT_REFRESH_SECRET=your-refresh-secret-32-chars-minimum
CORS_ORIGINS=http://localhost:8081,https://your-domain.com

# Google Gemini AI API Key (Optional — enables bill scanning, voice transcription, AI task parsing and chat)
GEMINI_API_KEY=your_gemini_key_here

# OpenAI key (Optional — if set, the chat tries OpenAI first, then Gemini)
OPENAI_API_KEY=

# Gmail account used to send "forgot password" OTP emails (Optional — enables password reset)
EMAIL_USER=youraccount@gmail.com
EMAIL_PASSCODE=your-16-char-gmail-app-password

# Deals engine mode — "provider" (default) is the production target: real marketplace providers
# only (Amazon India, Cuelinks), no AI-generated deals. "legacy" restores the old
# Gemini deal finder for comparison. Can also be overridden per-request: GET /deals/search?engine=legacy
DEALS_ENGINE_MODE=provider

# RapidAPI key for live Amazon India search (Optional — without it, search falls through to Cuelinks)
RAPIDAPI_KEY=

# Cuelinks Publisher / Affiliate API credentials (Optional — sign up at cuelinks.com)
CUELINKS_API_KEY=
CUELINKS_CHANNEL_ID=
# "on" = send affiliate links for approved stores. Leave unset until your Cuelinks links work.
CUELINKS_AFFILIATE_LINKS=

# Secret for the daily deal check (Vercel Cron sends it automatically). Empty = the check is refused.
CRON_SECRET=

# Push notifications via Firebase Cloud Messaging (Optional). Firebase console → Project settings →
# Service accounts → Generate new private key; copy these three fields. Keep the key on one line
# with literal \n for line breaks, wrapped in quotes.
FIREBASE_PROJECT_ID=
FIREBASE_CLIENT_EMAIL=
FIREBASE_PRIVATE_KEY=
```

> **Note:** If `GEMINI_API_KEY` is not provided, the server will start normally and seamlessly use rule-based fallback responses for the assistant and receipt scanner.
>
> **Note:** Without the three `FIREBASE_*` values, notifications are still saved and listed in the app, but no push is sent. Server push currently covers **budget alerts** (80% / 100%), **group activity** and **price drops** (from the daily `GET /deals/check-tracked` cron, which re-checks up to 50 watched Amazon offers per run). Bill and task reminders are scheduled on the phone, not sent by the server.
>
> **Note:** `EMAIL_PASSCODE` must be a [Gmail App Password](https://myaccount.google.com/apppasswords) (not your regular Gmail password — Google rejects plain-password SMTP auth). If `EMAIL_USER`/`EMAIL_PASSCODE` are not set, `/auth/forgot-password` will fail with a clear "Email service is not configured" error instead of the app crashing at boot.

---

## 📡 API Reference

A summarized listing of available endpoints. All routes require a valid Bearer JWT, except `/`, `/health`, `/auth/*` (other than `logout-all`), `/deals/search` (it uses a token if one is sent) and `/deals/check-tracked` (needs `CRON_SECRET`):

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/auth/register` | Register new user account |
| `POST` | `/auth/login` | Authenticate user & issue token pair |
| `POST` | `/auth/refresh` | Rotate refresh token & issue new access token |
| `POST` | `/auth/forgot-password` | Request 6-digit password reset OTP via email |
| `POST` | `/auth/reset-password` | Reset password using verified OTP |
| `POST` | `/auth/logout` | Revoke current refresh token |
| `POST` | `/auth/logout-all` | Revoke all active sessions for current user |
| `GET` | `/transactions` | List user transactions with category, date & type filters |
| `POST` | `/transactions` | Create income/expense transaction |
| `PATCH` / `DELETE` | `/transactions/:id` | Edit or delete a transaction |
| `GET` | `/khata` | List consolidated ledger accounts by contact |
| `POST` | `/khata` | Record credit ("You Gave") or debit ("You Got") ledger entry |
| `PATCH` / `DELETE` | `/khata/:id` | Edit or delete an entry |
| `PATCH` | `/khata/:id/toggle` | Settle or reopen an entry |
| `POST` | `/khata/settle-all` | Settle everything with one person |
| `POST` | `/khata/split` | Split a bill with friends, without a group |
| `GET` | `/groups` | List expense groups user is a member of |
| `POST` | `/groups` | Create an expense group with category |
| `GET` | `/groups/pending-confirmations` | Walk all user groups and fetch unconfirmed personal expense splits |
| `PATCH` / `DELETE` | `/groups/:id` | Edit or delete a group |
| `GET` | `/groups/invite/:code` | Preview a group from its invite code |
| `POST` | `/groups/join` | Join a group with a code |
| `POST` | `/groups/:id/expenses` | Add a group expense |
| `PATCH` / `DELETE` | `/groups/:id/expenses/:expenseId` | Edit or delete an expense (owner or creator only) |
| `GET` | `/groups/:id/deleted-expenses` | Expenses deleted in the last 30 days |
| `POST` | `/groups/:id/expenses/:expenseId/restore` | Restore a deleted expense |
| `GET` | `/groups/:id/expenses/:expenseId/history` | Who changed an expense, and when |
| `POST` | `/groups/:id/leave`, `/groups/:id/archive` | Leave a group, or hide it from your own list |
| `POST` | `/groups/:id/settlements` | Record a repayment |
| `GET` | `/groups/:id/balances` | Balances and suggested payments |
| `POST` | `/groups/:id/expenses/:expenseId/confirm` | Confirm a shared split into a real personal transaction |
| `GET` | `/budgets` | Fetch monthly category budgets with live spend tracking |
| `PUT` | `/budgets/:category` | Upsert budget limit for a category |
| `GET` | `/reminders` | Fetch pending and paid bill reminders |
| `GET` | `/reminders/stats` | Fetch live on-time payment rate percentage |
| `POST` / `PATCH` / `DELETE` | `/reminders`, `/reminders/:id` | Add, edit, mark paid or delete a bill |
| `POST` | `/reminders/:id/undo-payment` | Undo the last payment |
| `GET` | `/subscriptions` | List recurring subscriptions and redundant services |
| `GET` | `/subscriptions/stats` | Calculate amortized monthly subscription costs and MoM change % |
| `POST` / `PATCH` / `DELETE` | `/subscriptions`, `/subscriptions/:id` | Add, edit or delete a subscription |
| `GET` | `/tasks` | List tasks (`from` / `to` dates) |
| `POST` / `PATCH` / `DELETE` | `/tasks`, `/tasks/:id` | Add, edit, complete or delete a task |
| `GET` | `/deals` | Retrieve promotional deals and price targets (legacy `Deal` collection) |
| `GET` | `/deals/search?q=:query&page=&engine=` | **Deal discovery** (pages 1–10): tries real providers (Amazon India, then Cuelinks) by default, returning `{status, engine, deals}`; `engine=legacy` opts into the old Gemini-generated search for comparison |
| `GET` | `/deals/alerts` | List the user's saved price alerts |
| `GET` | `/deals/check-tracked` | Daily cron job, protected by `CRON_SECRET` |
| `PATCH` | `/deals/offers/:offerId/alert` | Create/update/disable a price-drop alert on a provider-mode merchant offer |
| `POST` | `/deals/offers/:offerId/click` | Record a click-through and resolve where to redirect (Cuelinks link for approved stores when switched on, else the plain store URL) |
| `GET` | `/savings/metrics` | Real aggregate savings metrics plus 5-month historical trend, MoM growth %, and computed saver tier |
| `POST` | `/assistant/messages` | **Gemini AI Copilot:** Ask financial advice |
| `POST` | `/assistant/scan-bill` | **Gemini Vision OCR:** Extract structured data from receipt image |
| `POST` | `/assistant/voice-intent` | Understand one spoken or typed sentence (saves nothing) |
| `POST` | `/assistant/transcribe` | Turn recorded audio into text |
| `POST` | `/assistant/smart-parse`, `/assistant/parse-task` | Turn a sentence into a record or a task |
| `GET` | `/notifications` | Newest 200 notifications |
| `PATCH` | `/notifications/read-all`, `/notifications/:id/read` | Mark as read |
| `DELETE` | `/notifications`, `/notifications/:id` | Clear all or one |
| `POST` | `/notifications/token`, `/notifications/token/remove` | Register or remove a phone for push |
| `PATCH` | `/users/me` | Update the profile |
| `DELETE` | `/account/data` | Clear all of the user's data |
| `DELETE` | `/account` | Delete the account (password required) |
| `GET` | `/health` | API and database status (503 when the database is down) |

---

## 🔒 Security & Quality Practices

- **Zero Client-Side Secret Exposure:** All database URIs, JWT signing secrets, and Gemini API keys are kept strictly on the backend.
- **Input Sanitization & DTO Validation:** All payloads are validated at the controller boundary using `class-validator` with whitelist stripping enabled.
- **Financial Bounds Validation:** All transaction, budget, reminder, subscription, and group split amounts are bounded with `@Min(0)` and `@Max(100_000_000)` (100 million rupees / 10 crore) to prevent integer overflow and unrealistic inputs.
- **Budget Threshold Deduplication:** Category budget threshold notifications are evaluated against current calendar month transactions only (`date: { $regex: ^YYYY-MM }`), with persistent `lastAlertedMonth` and `lastAlertedLevel` state on the budget document to prevent duplicate alert spam on subsequent transactions.
- **Session Revocation:** Authenticated users can revoke all active refresh tokens with `POST /auth/logout-all`, and password resets automatically terminate all existing sessions.
- **Throttling & Rate Limiting:** Protected with `@nestjs/throttler` (default 100 req/min, with strict 10 req/min for auth, 5 req/min for OTP endpoints, 10 req/min for invites, 20 req/min for deal search, 30 req/min for AI and 10 req/min for bill scans and transcription). Counts are kept per server instance.
- **Request IDs:** Every response carries `X-Request-Id`, which also appears in errors and in one JSON log line per request (never bodies).
- **Security Headers:** Enforced via `helmet` across all API responses.

---

## 📄 License

TrackKaro API. All Rights Reserved.
