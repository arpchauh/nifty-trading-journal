# Universal Trading Journal V2

## What's changed
- Unlimited trades: each trade is an independent record; no Trade 1 / Trade 2 restriction.
- Unlimited dates and sessions: trades are organized by their actual trading date.
- Firestore stores one document per trade at `users/{uid}/trades/{tradeId}`.
- Google sign-in and manual/automatic cloud sync.
- Existing monthly local records and the earlier Firestore monthly-record format are migrated into individual trade documents on first sign-in.
- Existing screenshot records are looked up using their legacy IndexedDB keys; new screenshots remain in local IndexedDB and are included in JSON backups.
- CSV export, JSON backup/restore, monthly calendar, and Black + Gold design retained.

## Publish on GitHub Pages
Upload every file in this folder to the root of your GitHub Pages repository, including `firebase-config.js`, both icons, `firebase-sync.js`, and `sw.js`.

## Firebase setup
Enable **Authentication → Google** in Firebase Authentication.
Enable **Cloud Firestore** and publish rules that restrict each user's data to their own authenticated UID. Example rules:

```text
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{userId}/{document=**} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
  }
}
```

The Firebase web config is included because browser apps need it. It is not a secret. Firestore Security Rules and Authentication protect the data; do not rely on hiding the API key.

## Data model
Each trade is saved independently:
`users/{uid}/trades/{tradeId}`

The document contains the trade fields, `updatedAtMs`, `deleted`, and a schema version. Deleted trades are represented by tombstones so a later sync does not accidentally restore them.

## Important notes
- The app itself imposes no fixed trade/session count. Firebase quotas, document limits, storage quotas, and browser storage limits still apply.
- Screenshots are local to the browser in this version; trade details sync through Firestore. Back up regularly if screenshots matter.
- Initial cloud migration reads the previous `users/{uid}/months` records and the earlier `users/{uid}/journal/main` document when the new per-trade collection is empty.
- Take a JSON backup before publishing or switching versions. Test first with one sample trade and confirm it appears in Firestore.
