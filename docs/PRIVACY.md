# Privacy and Data Handling

**Last updated:** 2 January 2027

ExpenseTracker is designed to keep your financial records encrypted on your device while allowing you to synchronize and restore your account across devices.

## Financial records

- Transaction details are encrypted in your browser before they are uploaded for synchronization or monthly cloud archival.
- The encrypted records and encrypted archive objects are stored using Supabase services associated with your account.
- The server also stores limited metadata needed to synchronize and manage archives, including record identifiers, revision information, transaction month, archive status, counts, sizes, and integrity hashes. The month index reveals which calendar month a record belongs to, but does not contain its amount, note, category, or debt details.
- Your financial records remain available on a device when it is offline, provided the records have already been stored on that device.

## Account and device information

- Supabase Authentication manages your cloud account credentials, including your email address and cloud password.
- Your account name is synchronized as an account-level profile field.
- Your display name, local PIN, and biometric-unlock configuration are device-specific.
- Your local PIN is used to protect access to the app on that device; it is not your cloud account password.

## Encryption and account recovery

Financial records and monthly archive contents are encrypted in the browser using your account's data-encryption key. The account recovery service has a server-side capability to recover that key so that you can restore your account on a new device or recover access after forgetting your device PIN.

For that reason, ExpenseTracker should not be described as end-to-end encrypted against the account recovery service itself. The recovery service is part of the trust model.

## Synchronization and monthly archives

When connected to the internet, ExpenseTracker synchronizes encrypted records with your cloud account. Completed months are automatically archived in encrypted form. If you later edit or add a transaction in an archived month, the app restores that month before applying the change through the normal synchronization process.

Cloud synchronization and encrypted monthly archives are separate from manual file exports.

## Feedback

If you submit feedback through the app, the message and selected feedback category are stored with your account so that the feedback can be reviewed and answered. Do not include passwords, PINs, or sensitive financial details in a feedback message.

## Exports and imports

JSON and CSV exports contain readable financial information. Anyone who obtains an exported file may be able to read its contents. Keep exported files in a private, secure location and share them only when necessary.

Importing a JSON backup adds data through the app's import workflow. Review the source and contents of a backup before importing it.

## Sign-out, deletion, and offline devices

Signing out does not delete your encrypted local records or your cloud account.

Deleting all app data removes data from the current device; it does not delete your cloud account or its synchronized records.

Deleting your cloud account removes the cloud account and associated server-side records and archives, and clears local data on the device performing the deletion. Other devices can process the deletion and clear their local copies when they reconnect. A device that remains offline cannot receive a remote deletion instruction until it reconnects.

## Changes to this notice

This notice may be updated as ExpenseTracker's features and data handling change. The date at the top indicates the latest revision.
