# Future Roadmap (Deferred Features)

This file tracks features intentionally deferred so they can be picked up later without losing agreed decisions or codebase findings.

## 1. WhatsApp Intake Group — Auto CV Upload

- **Status:** Implemented (dedicated single `HR / CV Intake` group per account, member upload ON/OFF toggles, `@bot` 2-option HR menu, PDF/DOCX validation, universal 2-layer duplicate blocking, post-upload snapshot lookup by Name/ID/`list`, zero spokesperson, zero leads).
- **Agreed Behavior:**
  - Dedicated WhatsApp group (e.g., *Employee Details*) where dropping a CV (PDF or DOCX, with or without caption) automatically extracts candidate details and creates a new employee record.
  - **Snapshot rule (applies everywhere):** If a manual Profile Snapshot (`cvImageUrl`) is uploaded, send that uploaded image; otherwise auto-generate the EdgeExa-branded Profile Snapshot PNG in code (`@resvg/resvg-js`).
- **Codebase Notes for When We Build It:**
  - Add `mode: 'client' | 'intake'` (default `'client'`) to `src/models/GroupConfig.js` so intake groups never trigger client menus, chatter warnings, or session expiry messages.
  - Update `src/bot/whatsapp.js` to import `downloadMediaMessage`, allow captionless document messages in intake groups, and add a controlled `fromMe` exception (with `markSeen` / reply-loop guard) if the bot-linked number itself uploads CVs.
  - Add optional uploader allowlist (`intakeAllowedPhones` / `intakeAllowFromMe`).
  - Use a shared ingestion service (`cvExtractor` + `snapshotImage` + atomic `EMP-XXX` MongoDB `Counter` + SHA-256 dedupe hash) already created for the Admin Panel.
  - Recommend creating ingested employees as Draft (`active: false`, `reviewStatus: 'PENDING_REVIEW'`) with WhatsApp `APPROVE EMP-XXX` / Admin Panel approval before going live.
  - Support both **PDF** and **DOCX** (5 of 6 sample CVs in `Cvs/` are `.docx`).
  - Never include `salaryRange` in generated snapshots or WhatsApp messages; never log raw CV text.
