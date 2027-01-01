# BrandCollabz Support Service

Standalone Node.js integration for Tawk.to. Tawk hosts the chat, agent inbox, ticket emails and transcripts. This service verifies BrandCollabz account identity, signs widget logins, receives signed webhooks, and records small event/notification records in PostgreSQL. No attachment or transcript bodies are stored.

## Run locally
1. Install Node 22 or newer and run npm ci.
2. Copy .env.example to .env and set TAWK_API_KEY using Administration > Overview > JavaScript API. Keep the key server-side. Widget property and widget IDs are public.
3. Run npm test and npm start. Health: http://localhost:8090/health

The frontend uses VITE_TAWK_SUPPORT_ENABLED=true and VITE_SUPPORT_API_URL=http://localhost:8090. Guests can test the widget without credentials; signed-in identity needs TAWK_API_KEY. Existing support inbox remains accessible at /admin/support/legacy.

## Deploy on Render
Create a new GitHub repository named brandcollabz-support-service, push this folder, then select New > Web Service in Render. Runtime Node, Build command npm ci, Start command npm start, Health Check Path /health. Set environment variables from .env.example. Use a PostgreSQL connection URL with SSL enabled (sslmode=require), and a database role limited to this service. The service creates its three tables at startup. A database is required for reliable webhook deduplication/notifications. No database is required for guest testing or signing identity.

Use the existing verified Resend sender if reply notification emails are desired. Set RESEND_API_KEY and SUPPORT_FROM; set TELEGRAM_BOT_TOKEN and comma-separated TELEGRAM_CHAT_IDS for chat-start alerts. The reply email is sent after a signed transcript confirms an agent message, normally following inactivity or chat completion. It sends only to verified onboarded accounts registered by the authenticated identity endpoint within the last 30 days. Guest transcripts cannot register email eligibility. For immediate offline ticket replies, use the built-in Tawk.to email ticket workflow. Telegram retries are bounded; an ambiguous provider timeout can still duplicate a notification.

After deploying, configure Tawk.to Administration > Settings > Webhooks:
- Endpoint: https://YOUR-RENDER-SERVICE.onrender.com/webhooks/tawk
- Events: Chat Start, Chat End, New Ticket, New Chat Transcript
- Copy the webhook signing secret into TAWK_WEBHOOK_SECRET.
- Enable Secure Mode for signed-in identity. Pre-chat can be disabled for direct anonymous chat.
- Set frontend production VITE_SUPPORT_API_URL to the Render URL and VITE_TAWK_SUPPORT_ENABLED=true when testing is complete.

Use the Tawk.to app/dashboard for new replies and assignments. The BrandCollabz admin displays integration counts and links to the live inbox and the previous support inbox. Existing conversations are not imported into Tawk.to; migrate/archive them separately before retiring the old service.

The integration deletes its event records, notification records and stale email hashes after 30 days. Provider transcripts remain in Tawk.to. Configure R2 only if you later need independent attachment archives.

Optional call alerts use the existing caller service (SUPPORT_CALLER_URL and SUPPORT_CALLER_SECRET), comma-separated SUPPORT_CALL_TARGETS and SUPPORT_MAX_DAILY_CALLS. Call alerts are queued only for visitor-initiated chat starts, with an IST daily cap. Native Tawk.to push notifications work independently of this integration.

Automated reply notices deduplicate by conversation and cap at five per recipient per IST day by default (SUPPORT_MAX_REPLY_EMAILS_PER_DAY). The admin marks reply email configuration ready only when database, Tawk identity and webhook keys, sender and Resend credentials are present. Actual successful provider submissions appear separately as SENT.

The automatic email is a single agent-joined notice per chat ID, using the first agent who sent a real message in the signed transcript. Later replies from the same or different agents do not enqueue another notice for that chat. The daily limit is an additional per-recipient safety cap across separate chats.
