# ExpenseTracker

A local-first personal expense, income, and debt tracker built with HTML, CSS, TypeScript and vanilla JavaScript ES modules. It is delivered as a Progressive Web App (PWA) and uses Supabase for authenticated cloud synchronization, encrypted backup, recovery, feedback, and operational services.

**Live app:** https://im-riyad.github.io/ExpenseTracker/  
**Developer Admin Panel:** https://im-riyad.github.io/ExpenseTracker/developer/

## Features

- Expense and income tracking with categories, payment methods, history, filters, summaries, and reports.
- Debt tracking for money borrowed and lent, including partial repayments and collections.
- Local-first operation with IndexedDB persistence and offline transaction entry.
- Cloud synchronization with server-side revision/compare-and-swap handling and conflict protection.
- Account recovery and device-specific PIN protection.
- Encrypted cloud archives for completed months, automatic archival, and restore-before-mutation.
- Feedback submission and a separately authorized Developer Admin Panel.
- PWA installation and service-worker caching.

## Technology

- **Frontend:** HTML5, CSS3, and vanilla JavaScript ES modules.
- **Backend:** Supabase Auth, PostgreSQL, Row Level Security, Storage, and **TypeScript-based Supabase Edge Functions**.
- **Browser APIs:** IndexedDB and Web Crypto API.
- **Hosting:** GitHub Pages (static hosting).

The frontend is not built with TypeScript or a frontend framework. TypeScript is used for the server-side Supabase Edge Functions in `supabase/functions/`.

There is no Node build pipeline or `package.json` in this repository. The application is served as static files. Node.js is useful for JavaScript syntax checks, but `npm run` is not a project command.

## Local development

1. Clone the repository:
   ```powershell
   git clone https://github.com/im-riyad/ExpenseTracker.git
   cd ExpenseTracker
   ```
2. Serve the project root through a local HTTP server. Do not open `index.html` directly as a `file://` URL; ES modules, service workers, and browser storage require an HTTP(S) origin. For example, if you have VS Code Live Server installed, open `index.html` with Live Server.
3. Use the local development URL configured in the Supabase Auth redirect allowlist when testing authentication flows.

The Supabase browser configuration is in `js/supabase.js`. Only the Supabase publishable/anon key belongs in browser code. Never put a service-role key, recovery private key, or other server secret in this repository.

## Supabase deployment notes

The backend includes SQL migrations and Edge Functions under `supabase/`. Production has historically been provisioned by applying SQL migrations manually in the Supabase SQL Editor and deploying Edge Functions with the Supabase CLI.

**Important:** release preparation found that the production project does not currently have the `supabase_migrations.schema_migrations` history table, while the production schema already contains the application tables and policies. Do not run `supabase db push`, `supabase db reset`, or migration repair against production until a deliberate baseline/reconciliation procedure has been prepared and reviewed. Do not blindly reapply migrations to production.

Edge Functions are deployed individually using the Supabase CLI and the intended project reference. Configure required secrets in Supabase project settings; never commit secret values.

## Repository layout

- `index.html`, `app.js`, `styles.css`, `theme.css`: main PWA.
- `js/`: authentication, encryption, UI, transaction, synchronization, and storage modules.
- `js/storage/cloud-archive.js`: archive lifecycle client.
- `developer/`: Developer Admin Panel.
- `supabase/migrations/`: database schema and RPC migrations.
- `supabase/functions/`: TypeScript Supabase Edge Functions.
- `docs/`: architecture and release documentation.
- `sw.js`: service worker and offline asset cache.
- `manifest.json`: PWA manifest.

## Security and data handling

Financial transaction content is encrypted in the browser before it is synchronized or archived. The application uses the account DEK for transaction and archive encryption. The account recovery service has a server-side recovery capability for the DEK; therefore, the system should not be described as end-to-end encrypted against the recovery service itself.

Local PIN and biometric settings are device-specific. Account identity and synchronized financial history are cloud-account scoped. Offline devices cannot be remotely wiped until they reconnect.

## Documentation

- [Cloud Archival Manager architecture and current implementation status](docs/CLOUD_ARCHIVAL_ARCHITECTURE.md)
- [Privacy and data-handling notice](docs/PRIVACY.md)
- [Release readiness checklist](docs/RELEASE_CHECKLIST.md)

## License

No license file is currently included. All rights remain with the repository owner unless a license is added.

<img width="1080" height="2400" alt="Screenshot_20270101_013251" src="https://github.com/user-attachments/assets/6f7cb1d7-8808-42a0-abe2-49ce6ec541e2" />
<img width="1080" height="3118" alt="Screenshot_2027_0101_013307" src="https://github.com/user-attachments/assets/5b6ba54c-df32-4580-a3f3-2e428cfbb8ed" />
<img width="1052" height="2464" alt="IMG_20270102_145657" src="https://github.com/user-attachments/assets/8506b047-62e3-41fe-bc54-95213e7711b1" />
