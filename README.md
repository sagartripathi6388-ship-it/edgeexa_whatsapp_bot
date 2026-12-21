# EdgeExa WhatsApp Bot

WhatsApp candidate-sourcing bot with :
- **QR-based WhatsApp Web login** (`@whiskeysockets/baileys`) inside a secured Admin Dashboard
- **Employee / Candidate management** with direct **Cloudinary** CV image uploads (JPEG, PNG, WebP up to 5 MB)
- **MongoDB** persistence for candidates, leads/support queries, and conversation sessions (24h TTL)
- **Flowchart state machine** covering:
  1. Welcome & Main Menu (`Explore Profiles`, `Contact Us`, `Help & Support`)
  2. Requirement parsing (`Modules`, `Experience`, `Role`) and candidate matching
  3. Anonymized profile cards (configurable via `SHOW_NAME_IN_SUMMARY`)
  4. `Request CV` (sends uploaded Cloudinary CV image directly in WhatsApp + logs lead)
  5. `Need Assistance` & `Help & Support` callback lead capture

## Quick Start

1. **Install dependencies** (requires Node.js >= 20):
   ```bash
   npm install
   ```

2. **Create `.env` from `.env.example`** and fill in your credentials (never commit `.env`):
   ```bash
   cp .env.example .env
   ```
   Required values:
   - `MONGODB_URI` — MongoDB connection string
   - `CLOUDINARY_URL` — `cloudinary://<api_key>:<api_secret>@<cloud_name>`
   - `ADMIN_USERNAME` / `ADMIN_PASSWORD` — Admin dashboard login credentials
   - `SESSION_SECRET` — long random string (e.g., `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)

3. **Seed the 3 demo candidates** (and upload the 3 local JPEGs to Cloudinary):
   ```bash
   npm run seed:upload
   ```
   *(Or run `npm run seed` to upsert JSON records only without uploading images.)*

4. **Start the server**:
   ```bash
   npm start
   ```
   Open `http://localhost:3000`, sign in with `ADMIN_USERNAME` / `ADMIN_PASSWORD`, go to **WhatsApp Login (QR)**, and scan the QR from **WhatsApp → Linked Devices → Link a Device**.

5. **Run unit tests**:
   ```bash
   npm test
   ```

## Pushing to GitHub

If your remote repository `https://github.com/sagartripathi6388-ship-it/edgeexa_whatsapp_bot.git` is private or newly created:

```bash
git status
git push -u origin main
```

Make sure `.env` and `auth_info/` remain ignored (both are in `.gitignore`).

## Operational Notes

- **Unofficial WhatsApp Web risk:** QR-based multi-device bots (`@whiskeysockets/baileys`) are ideal for demos and low-volume use, but WhatsApp can restrict numbers that send spam or high-volume unsolicited broadcasts. For high-scale production, migrate the transport layer to the official Meta WhatsApp Cloud API (`src/bot/flow.js` is decoupled and stays unchanged).
- **Persistent auth:** Keep `auth_info/` on a persistent disk so restarts don't force re-scanning the QR. Never commit `auth_info/`.
- **Image constraints:** Cloudinary URLs are always `https://`, and uploads are strictly verified by magic bytes + 5 MB WhatsApp limit.
