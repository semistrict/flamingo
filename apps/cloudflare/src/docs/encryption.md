# Encryption

Every Flamingo database is encrypted with its own key. Each database has a random 256-bit **data key** that encrypts its documents, its index, its logs and its files, and the data key itself is stored only **wrapped** (encrypted) by your organization's **key provider**:

| Provider | Who holds the key that wraps the data keys | Set up |
| :--- | :--- | :--- |
| `platform` (default) | Flamingo: a key derived per organization from the deployment's master secret | Nothing to do |
| `aws-kms` | You: a symmetric key in your own AWS KMS | [Set up below](#set-up-your-own-aws-kms-key) |

By default Flamingo holds the key that wraps your databases' data keys. With your own KMS key, you do: Flamingo cannot unwrap a database's data key without asking your key, every time it loads it. Disable the key or take away Flamingo's access and your databases' data becomes unreadable within minutes ([revocation](#revoking-access)). Every use shows up in your CloudTrail with the organization, database and key id as encryption context.

Choosing a provider decides only who can unwrap the data keys. It never decides whether data is encrypted: it always is. Moving between providers rewraps each database's small data key; nothing is re-encrypted.

## What the data key protects

Each value is sealed with AES-256-GCM under the data key, bound to where it is stored (a value copied to another document or column fails to open), and records the id of the data key that sealed it:

| What | Encrypted |
| :--- | :--- |
| Documents | the whole body (`data`), and the `createdBy` / `updatedBy` stamps |
| Equality indexes (`indexedFields`) | values are replaced by keyed hashes (HMAC-SHA-256 of the field, the value's type and the value): no value is stored, and lookups hash the queried value the same way |
| Vector indexes (`vectorFields`) | every stored vector |
| Full-text index (`fullTextFields`) | not encrypted: it holds only fields your rules explicitly allowlist with `unencrypted: true`, as plaintext ([full-text search](#full-text-search-only-allowlisted-fields)) |
| Change history (LiveQuery and `records_watch` replay) | each change's document before and after |
| Idempotency | the hash of each request (a SHA-256 of the request, its document data included, so it is sealed rather than stored as is) and the stored response replayed for a retried request |
| Checkpoints | the snapshot, and the checkpoint label |
| Database logs | message, route, actor and details (level, source, code and time stay readable) |
| Audit log of the database | resource name, actor (name, details) and details |
| AgentSessions | `metadata` |
| LiveQuery | each subscription's filter, and each connection's caller |
| Files | the file name, and the file's contents (see [Files](#files) below) |
| Secret requests | the label shown to the person entering the secret |
| `$secret` values, OAuth tokens | write-only fields such as API keys and OAuth client secrets ([outside APIs](/docs/page-apis)), and the tokens Flamingo stores for outside APIs |
| Identity keys | the database's `$identity` seal key and signing key, and each AgentSession's signing key |

### Files

Every object the database keeps in object storage is stored under a key of its own, derived from the data key (HMAC-SHA-256 of the object's name under the data key's file subkey) and handed to object storage with each request (customer-supplied key encryption). Object storage keeps only a hash of that key and cannot return the object's contents without it; no key is ever put in a URL or a token. This covers:

- files (`$asset` values) in every state: uploaded and awaiting commit, referenced by records, unreferenced and awaiting cleanup;
- hosted page files (`flamingo:pages` documents backed by a file);
- the console's screenshot of the database's hosted site.

Uploads and downloads of files go through Flamingo, never straight to object storage (a storage URL would have to carry the file's key), so a file larger than 32 MiB is uploaded [in parts](/docs/assets#uploading-in-parts) (one request is limited by the hosting platform, to 100 MB on some plans); files can be up to **5 GiB**. Each download asks the database for the file's key, so revoking your key stops downloads as it stops everything else. Browsers keep no copy past that: files, hosted pages and the site screenshot are sent with `Cache-Control: private, no-cache` (or `no-store` where a page asks for it), so each use is checked with the database again (cheaply, by `ETag`). Copying a database or a template reads each file with the source's key and stores it under the copy's own.

What stays visible in object storage: each object's name (which contains the organization, database and file ids, and the data key id), its size, content type and upload time. The database itself keeps a SHA-256 hash for each file whose bytes passed through Flamingo in one request ([below](#what-someone-who-can-read-the-storage-still-learns)). Extension bundles are code shared by every installation of an extension, not your database's content, and are not stored under its key.

### What stays readable

What stays readable, so the database can route, order and account for your data without decrypting it: **document ids and paths, collection names, field names declared in `indexedFields`, `vectorFields` or `fullTextFields`, the text of fields your rules allowlist for full-text search ([below](#full-text-search-only-allowlisted-fields)), versions, timestamps, owner and session ids, `$ref` edges between documents, sizes and counters**, database roles, the rules bundle (Security Rules source and field settings), installed extensions, member and agent ids and names, file types, sizes and content hashes, and the database's name. Choose ids and collection names accordingly: never put personal or secret data in them.

### What someone who can read the storage still learns

Encryption hides values, not the shape of the data. Someone able to read a database's storage, in any database, can still learn:

- **Equality and frequency of indexed values.** An equality index stores a keyed hash of each value: equal values in the same field have equal hashes, so which documents share a value, and how common each value is, shows (the value itself does not). Fields not declared in `indexedFields` leak nothing of this kind.
- **The full text of fields allowlisted for search** (`fullTextFields` entries marked `unencrypted: true`), with the path of each document holding it: [below](#full-text-search-only-allowlisted-fields).
- **Field paths** where they are part of the structure: `$ref` edges record the referencing field (`_refs`), and `$secret` values and secret requests record the document path and field they belong to.
- **What open LiveQuery subscriptions touch**: while a subscription is open, the database records the paths of the documents it delivered to it and of the documents its Security Rules read (`get()` / `exists()`) to decide, so it can send `enter` / `leave` when those change.
- **Sizes and timing**: each sealed value is a little longer than its plaintext, so approximate document and value sizes show, as do when documents, logs and changes were written.
- **Plaintext from before a database was encrypted, for a while.** A database created before every database was encrypted re-encrypts what it held ([below](#databases-created-before-every-database-was-encrypted)), but the hosting platform keeps point-in-time history of every database for **30 days**: its earlier plaintext stays in that history until it expires (Flamingo refuses to [roll back](#rollbacks) to it, but the platform keeps it). Storage pages freed by the re-encryption may also keep old plaintext bytes until they are reused. Objects in object storage are copied and their plaintext originals deleted.
- What the organization's records hold about the database ([below](#copies-templates-and-your-organizations-records)).
- **Whose key protects it**: with the platform key, Flamingo itself, which holds the deployment's master secret, can unwrap every data key. Your own KMS key is what keeps Flamingo out.

Digests of content are not stored, with one exception: each file's SHA-256 hash, returned with the file. Flamingo computes it for the files whose bytes pass through it in one request (single-step uploads, single-request uploads through an upload URL, edits, copies); a file uploaded in parts has none. Idempotency request hashes are sealed like other content.

### Queries work the same

Encryption happens inside each database: a query decodes each candidate document, filters, checks Security Rules and sorts, with the [scan limits](/docs/data-model) of 5,000 documents and 16 MiB measured on the documents as stored. Equality filters on `indexedFields` are served from the hashed index. **Vector search works on encrypted data**: vectors are decrypted and scored inside the database. Full-text search is the one feature that needs plaintext, below.

### Full-text search: only allowlisted fields

A full-text index has to store the words of the fields it indexes in plaintext. So a database indexes a field for search only when its rules explicitly allowlist it, as a deliberate exception to encryption: every `fullTextFields` entry must be marked **`unencrypted: true`**.

```json
{
  "fullTextFields": [
    { "match": "articles/{articleId}", "fields": ["title", "summary"], "unencrypted": true }
  ]
}
```

**What is stored unencrypted.** For each document the entry's `match` covers, the full-text index keeps each allowlisted field's text as written (a string, or the strings of an array joined by spaces), with the document's path, its collection and the field's name. Someone able to read the database's storage can read that text in full: matching needs every word and its position anyway (for phrase searches), which spell the text out, so keeping only the words would hide no more than case and punctuation. Nothing else reaches the index: not the document's other fields, not values that are neither strings nor arrays of strings, and nothing of documents the entry does not cover. The text is stored for as long as the document has it: an update replaces it and a delete removes it, though the index's internal segments may keep the words of replaced text until SQLite merges them, and freed storage pages may keep old bytes until they are reused. Every other field stays encrypted.

**Seeing the exception.** `rules_inspect(get|plan)` and `rules_manage(apply)` return `fullTextEncryption`: `unencrypted` lists the allowlisted entries (index, `match`, fields), and `notice` says the same in a sentence. The console's Security Rules view shows it above the rules.

**Entries without the marker** are refused: `rules_inspect(plan)` reports each as invalid, and `rules_manage(apply)` refuses the bundle (`INVALID_RULES`, a diagnostic per entry saying exactly what to add: `"unencrypted": true`). Add the marker to store the entry's fields unencrypted for search, or remove the entry. The CLI checks the `fullTextFields` of your project files (`flamingo.jsonc`, a `flamingo.indexes.json` given to `rules push`) the same way before anything reaches the database, naming the file and the entry; it never rewrites your files.

**Text never outlives its permission.** Any rules change that changes `fullTextFields` (or `indexedFields` or `vectorFields`) deletes the whole full-text index in its transaction, whatever its size; the index is then rebuilt in the background with exactly what the rules now in force allowlist. So the moment such a change takes effect, no text remains of a field that is no longer allowlisted for its document (an entry removed, narrowed or moved to another path), not even if the rebuild cannot run, for example while your key is unavailable. Until the rebuild completes, searches fail with the retryable `INDEX_REBUILDING`. The same holds after a rollback to a checkpoint.

**Searching.** `search` is served from the allowlisted fields. It fails with `INVALID_QUERY` and a hint, rather than return partial results, when it names in `search.fields` a field no entry covering the queried collection (or collection group, or subtree) declares, or when no entry covers the queried documents at all. The scan cap, Security Rules (rules are not filters), result shape and ranking work as for any query.

### Databases created before every database was encrypted

Databases created before Flamingo encrypted every database (and whose organization used the platform key) stored their data in plaintext. Such a database starts encrypting the first time it is woken (by any request to it, or its own scheduled work), with no action from you and without needing its key for that step:

- From that moment every value it writes is encrypted, and it re-encrypts what it already held, in small batches in the background, and carries on by itself until it is done. Everything keeps working meanwhile: encrypted and not-yet-encrypted rows and files are read side by side.
- Its whole index (plain values, vectors and full-text entries) is deleted at that moment. Until it has been rebuilt (as keyed hashes, sealed vectors and allowlisted text, as soon as every row is encrypted), equality queries scan their collection, vector queries score the documents themselves (within the scan limits) and full-text searches fail with the retryable `INDEX_REBUILDING`.
- **Its full-text entries become explicit.** It indexed every `fullTextFields` entry's text in plaintext all along, so in the same step Flamingo adds `unencrypted: true` to every entry without it: search keeps working with exactly the exposure it had. You see it in the rules: `rules_inspect(get)` returns the marked entries, with a higher rules version, and `fullTextEncryption.marked` lists them (the notice and the console's rules view say so) until you next apply rules. Remove an entry, or its fields, to stop storing that text unencrypted. (A database that already encrypted its data under your organization's own key indexed only marked entries and ignored the others: those are removed from its rules instead, which changes nothing it stores or searches, and `fullTextEncryption.removed` lists them.) Rules copied into a new database from a template or clone of such a database get the same marker.
- Files are re-encrypted after the rows: each is copied to a new object under its own key, the database switches to it, and the old object is deleted shortly after. Download and upload links name the file rather than its object, so links issued before the switch keep working and reach the encrypted object (an upload link only while the file still awaits its upload); an upload in one request to a file not re-encrypted yet re-encrypts it first, so its bytes are stored under the file's key. A multipart upload in progress at the switch is discarded with `VERSION_CONFLICT` (`details.reason: "upload_target_moved"`): create a new upload intent and upload again. An interrupted batch is retried; nothing is lost. The site's screenshot is deleted and taken again, encrypted, the next time it is shown.
- A file whose stored object is missing (although it is not awaiting its upload) is left as it is and named in `lastError`; re-encryption retries until the object is back or the file is gone (delete the records referencing it; unreferenced files are collected). A missing object holds no plaintext: once only such files are left, the database counts as encrypted for [rollbacks](#rollbacks).
- `org_inspect({ section: "encryption" })` shows `status: "encrypting"` and `dataEncryption.pending`: each database still re-encrypting, with `remainingRows` (rows still to re-encrypt, each file counting as one) and the `lastError` of its last attempt (for example when your key refused). When every database is done, `status` is `"active"`. A database nobody has used since keeps its plaintext until it is next woken.
- `$secret` values, OAuth tokens and identity keys sealed before data keys existed (with a key derived from the deployment's master secret) are moved under the database's data key in the background too; until then they open only while your key grants access, like every other value.

### Rollbacks

A rollback (`database_manage({ action: "rollback" })`) restores the whole database as it was at the checkpoint, but not object storage. So a checkpoint taken before a database's data was fully encrypted would bring its data back unencrypted, and one taken while it was still re-encrypting would bring back plaintext rows and rows naming plaintext files that re-encryption has deleted since (those files would be lost). Such checkpoints cannot be restored: the rollback is refused before anything is restored (`INVALID_QUERY`, `details: { checkpointId, reason }` with `reason` `"checkpoint_before_encryption"` or `"checkpoint_during_reencryption"`). **For a database created before every database was encrypted, this means none of its checkpoints from before its re-encryption finished can be restored** (checkpoints taken before checkpoints recorded their encryption count as before). Roll back to a checkpoint taken since, or write the documents you need back by hand. A database created since never stored plaintext: every checkpoint it takes can be restored, under the data key of the time ([checkpoints and old keys](#rotation)).

### Copies, templates and your organization's records

- **Every copy is encrypted under its own key.** A clone of a database, or a copy made from a template, has its own data key, wrapped by its organization's provider.
- **Templates are an explicit choice to share content.** Every copy receives the template's documents and files decrypted, and stores them under its own key. When your organization's own KMS key wraps the database's data key, `database_manage({ action: "update", template })` returns a `notice`, and the console shows it before you share: if the template is made public, copies in other organizations are encrypted under those organizations' keys, out of your key's control and out of reach of revoking it.
- **What the organization's records hold about a database** (outside the database's key): its id, name, folder, owner and creation time; template settings (title, description) if it is shared; for its hosted site, whether it has one, a revision fingerprint (of page ids, versions and update times) and when it changed, and its entry route only when that is `/` (otherwise none: the console opens the site at `/`, and the site preview asks the database for its route without storing it); re-encryption progress (`remainingRows`, and `lastError`, which carries Flamingo's own error messages and only the code of any other error, since its message could quote stored content); the name of the stored site screenshot (the screenshot itself is stored under the database's key); usage counts by principal and session; the database's place in the rewrap queue; and organization audit log entries about it (created, renamed, moved, cloned, shared as a template, deleted: ids, names and actors).

## Set up your own AWS KMS key

Flamingo holds **no AWS credentials** of yours. It is an OpenID Connect identity provider: for each call it signs a token for your organization (valid 5 minutes) and exchanges it with AWS STS (`AssumeRoleWithWebIdentity`) for temporary credentials of a role you create. That role may only use your key.

### 1. Get the values for your trust policy

Call `org_inspect({ section: "encryption" })` (any member with `org:read`):

```json
{ "tool": "org_inspect", "arguments": { "section": "encryption" } }
```

```json
{
  "provider": "platform",
  "trust": {
    "issuer": "https://flamingo.semistrict.com",
    "subject": "org:org_01J...",
    "audience": "sts.amazonaws.com"
  }
}
```

Use `trust.issuer`, `trust.subject` and `trust.audience` below. Flamingo publishes the issuer's discovery document at `<issuer>/.well-known/openid-configuration` and its signing keys at `<issuer>/.well-known/jwks.json`.

### 2. Add Flamingo as an identity provider in IAM

In the IAM console: **Identity providers → Add provider → OpenID Connect**, provider URL = `trust.issuer`, audience = `trust.audience`. Or with the AWS CLI:

```bash
aws iam create-open-id-connect-provider \
  --url https://flamingo.semistrict.com \
  --client-id-list sts.amazonaws.com
```

One provider per AWS account serves every Flamingo organization you trust; each role below trusts one organization.

### 3. Create the KMS key

A **symmetric** key with key usage **Encrypt and decrypt**, in any region. Use its **key ARN** (`arn:aws:kms:<region>:<account>:key/<key-id>`), not an alias: an alias can be pointed at another key, which would strand the data keys it wrapped.

### 4. Create the role Flamingo assumes

Trust policy (replace the account, issuer host and organization id):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Federated": "arn:aws:iam::111122223333:oidc-provider/flamingo.semistrict.com" },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "flamingo.semistrict.com:sub": "org:org_01J...",
          "flamingo.semistrict.com:aud": "sts.amazonaws.com"
        }
      }
    }
  ]
}
```

Give the role no other permissions: the key policy below grants what it needs. Its maximum session duration can stay at the default (1 hour); Flamingo asks for 15-minute sessions.

### 5. Let the role use the key

Add this statement to the key's **key policy**. The condition limits the role to wrapping and unwrapping data keys of your organization:

```json
{
  "Sid": "AllowFlamingoDataKeys",
  "Effect": "Allow",
  "Principal": { "AWS": "arn:aws:iam::111122223333:role/flamingo" },
  "Action": ["kms:Encrypt", "kms:Decrypt"],
  "Resource": "*",
  "Condition": {
    "StringEquals": { "kms:EncryptionContext:flamingo:org": "org_01J..." }
  }
}
```

Flamingo sends this encryption context with every call: `flamingo:org` (organization id), `flamingo:database` (database id) and `flamingo:key` (data key id). Keep the condition on `flamingo:org` only: new databases get new ids, and `org_manage({ action: "set_encryption" })` checks the key with a throwaway data key under database id `_verify`.

### 6. Turn it on

An organization **admin** (`org:manage`) calls:

```json
{
  "tool": "org_manage",
  "arguments": {
    "action": "set_encryption",
    "provider": "aws-kms",
    "keyArn": "arn:aws:kms:eu-west-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab",
    "roleArn": "arn:aws:iam::111122223333:role/flamingo"
  }
}
```

Pass `audience` if your identity provider uses another client ID than `sts.amazonaws.com`. Flamingo first proves the setup works: it assumes the role, then encrypts and decrypts a throwaway value with your key. If any step fails nothing is saved, and the error (`ENCRYPTION_KEY_ACCESS_DENIED` or `ENCRYPTION_KEY_UNAVAILABLE`) says what AWS answered.

Once saved, new databases get data keys wrapped by your key, and Flamingo **rewraps** every existing database's data key in the background: it unwraps the data key with the previous provider and wraps it with yours. Nothing is re-encrypted: the data was encrypted under that data key already. `org_inspect({ section: "encryption" })` shows `status: "rewrapping"` with `rewrap.pending` (and each database's `lastError`) until every database has moved, then `"active"`. A database in use moves within 5 minutes even before the background rewrap reaches it.

Every change is recorded in the organization audit log (`org.encryption.set`, `org.encryption.remove`), without key material.

## Revoking access

Any of these cuts Flamingo off from your key:

- disable the key, or schedule its deletion;
- remove the statement from the key policy;
- change the role's trust policy, or delete the role.

Each database keeps an unwrapped data key in memory for at most **5 minutes** before unwrapping it again through your key (only when a request or its own scheduled work needs it: an idle database is not woken for this). So within 5 minutes of disabling the key, or of changing the key policy (allow for KMS's own propagation delay), every database stops serving its data: reads, queries, writes, `$secret` values and OAuth tokens, `$identity` values, LiveQuery subscriptions (an `error` frame), `records_watch`, file downloads and uploads and hosted pages all fail with `ENCRYPTION_KEY_ACCESS_DENIED` (or `ENCRYPTION_KEY_UNAVAILABLE` while AWS cannot be reached) and return no data. Its background work that needs the key (index rebuilds, re-encryption of data stored before every database was encrypted) waits and is retried with backoff (at most every 15 minutes) until the key is usable again, and the organization shows the error as the database's `lastError`; work that reads no data (sending usage counts, deleting expired uploads, unreferenced files and replaced objects) carries on. A database never stores plaintext: not while the key is revoked, not when your organization moves back to the platform key, not by a rollback and not by a copy. Nothing is written while the key is unusable (failed calls are not logged either, since the log is encrypted too). Deleting a database and moving keys between providers keep working. A trust policy change only stops *new* sessions: temporary credentials Flamingo already holds stay valid for up to 15 minutes, so allow up to 20 minutes for that route.

Restoring access (re-enabling the key, restoring the policy) restores service within the same window; nothing is lost. **Deleting** the key after its waiting period makes everything sealed under it permanently unreadable, Flamingo included.

## Rotation

- **Your KMS key**: turn on automatic rotation in KMS whenever you like. KMS keeps the earlier key material for decryption and the key ARN stays the same, so Flamingo needs no change.
- **Another KMS key**: call `org_manage({ action: "set_encryption", ... })` with the new key ARN. Databases are rewrapped as above. Keep the old key enabled, with its policy in place, until `org_inspect({ section: "encryption" })` shows `status: "active"`, and do not delete it while checkpoints from before the change exist (see below).
- **Back to the platform key**: `org_manage({ action: "remove_encryption" })`. The same rewrap runs in reverse (data stays encrypted, under the same data keys, now wrapped by the platform key), and the old key must stay usable until it completes, and while checkpoints from before the change exist.
- **Checkpoints and old keys**: rolling a database back to a checkpoint restores its data key as it was then, wrapped by whichever key wrapped it at the time. The database is then rewrapped under your current key (`org_inspect({ section: "encryption" })` shows `status: "rewrapping"` until it is), which needs the earlier key once more. So keep a key you moved away from usable for as long as checkpoints from before the move exist: point-in-time restores reach back 30 days. If that key is deleted, rolling back to such a checkpoint leaves the database's data unreadable.
- **Data keys**: each value records the id of the data key that sealed it, so data keys can be rotated without rewriting existing values (a database reads values sealed under any of its keys). This release does not offer a data key rotation command yet.

## Errors

| Code | HTTP | Retryable | Meaning | What to do |
| :--- | :---: | :---: | :--- | :--- |
| `ENCRYPTION_KEY_ACCESS_DENIED` | 403 | No | Your key or role refused Flamingo: access denied, key disabled or pending deletion, key not found, or the role does not trust Flamingo's token | Check the key's state and key policy and the role's trust policy against `org_inspect({ section: "encryption" })`; `details.keyRef` is the key, and the message quotes AWS's answer |
| `ENCRYPTION_KEY_UNAVAILABLE` | 503 | Yes | AWS could not be reached, timed out, or throttled the request | Retry with backoff; check AWS service health for the key's region if it persists |

Both carry `details: { provider, keyRef }`.
