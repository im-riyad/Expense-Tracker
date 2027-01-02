# Release Readiness Checklist

This checklist separates repository/static checks, production configuration checks, and browser-driven tests. A check is not considered passed merely because the related code exists.

## 1. Repository and static checks

- [x] JavaScript files pass `node --check` in the local working copy (2027-01-02).
- [x] JSON files parse successfully in the local working copy (2027-01-02).
- [x] Main and Developer Admin Panel HTML contain the basic document structure (doctype, html, head, body) (2027-01-02). This is not full HTML5 validation.
- [x] All paths listed in the local service-worker precache list exist (2027-01-02).
- [x] Service-worker precache paths and manifest icon paths were independently checked against GitHub `main`.
- [x] Production Developer Admin issue columns, constraints, and priority index were inspected read-only and match the intended nullable-column migration.
- [ ] Full HTML5 validation with an independent validator.
- [ ] Re-run local static checks after pulling the final documentation/cleanup commit.

## 2. Supabase migration history and production safety

- [x] Confirmed the production `developer_issues` columns, nullability, defaults, validation constraints, and priority index using read-only SQL.
- [x] Confirmed that `supabase_migrations.schema_migrations` is absent in the production project.
- [ ] Prepare and review a migration-baselining procedure before using `supabase db push`.
- [ ] Compare every production table, function, trigger, policy, bucket, and Edge Function deployment against the repository migrations and current source.
- [ ] Do not run `supabase db reset`, blind migration repair, or `supabase db push` against production before the baseline is reconciled.

## 3. Previously completed functional verification

The following tests were performed in earlier project work. They are recorded here as prior test results, not as tests repeated during the 2027-01-02 repository review.

- [x] Registration with verified email and device PIN.
- [x] Sign-out and sign-in while preserving local encrypted transaction records.
- [x] Cross-browser recovery and restoration of synchronized financial history.
- [x] Bidirectional cloud synchronization between browsers.
- [x] Offline transaction creation, edit, deletion, refresh, and reconnect synchronization.
- [x] Server-side revision/CAS conflict handling and sync protection.
- [x] Borrowed/lent principal and repayment/collection cash-flow accounting.
- [x] Archive creation, verification, commit/retirement, restore-before-edit, re-archive, and backdated addition to an archived month.
- [x] Automatic archival of a completed month while the current month remained active.
- [x] Developer Admin Panel navigation and CRUD workflows.
- [x] Feedback Manager workflows.
- [x] Sign-in, Settings, registration confirmation, and Forgot PIN cloud-password visibility controls.
- [x] Forgot PIN with cloud-password reauthentication and successful device PIN change.

## 4. Outstanding browser and integration tests

- [ ] Clean-device recovery followed by hydration of previously committed archive months.
- [ ] Interrupted archive object download and restore retry, including refresh/reopen behavior.
- [ ] Recovery-email request rate-limit boundary and cooldown behavior.
- [ ] Account deletion end-to-end using a disposable test account, including archive object cleanup and another device's deletion tombstone handling. Do not use the owner's only production account for this test.
- [ ] Browser smoke test of registration/sign-in, dashboard, transaction create/edit/delete, history, debt, settings, offline/reconnect, and Developer Admin Panel.
- [ ] Verify current deployed service-worker activation/update behavior in a real browser.
- [ ] Check browser console and network failures during the smoke test.

## 5. Release gates

- [ ] All outstanding release-critical tests are completed or explicitly accepted as deferred.
- [ ] Production migration baseline and deployment procedure are documented.
- [ ] Supabase Edge Function versions and required secrets are verified in the production project without exposing secret values.
- [ ] GitHub Pages deployment reflects the reviewed `main` commit.
- [ ] Final browser smoke test passes on the deployed URL.
- [ ] Confirm backup/recovery path before announcing public release.
- [ ] Tag the release and publish release notes only after the above gates are satisfied.

## 6. Known limitations to disclose

- An offline device cannot receive a remote account-deletion wipe until it reconnects.
- The recovery service has a server-side capability to recover the account DEK; do not claim protection against that recovery service as strict end-to-end encryption.
- The server-side transaction month index exposes the calendar month associated with each encrypted record, but not the financial transaction contents.
- The current production migration-history table is absent. Database CLI pushes must remain blocked until a safe baseline is prepared.
