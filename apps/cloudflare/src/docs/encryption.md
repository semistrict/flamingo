# Encryption Keys (Customer-Managed)

Every Flamingo database has its own random 256-bit **data key**. The data key seals the database's most sensitive values, and it is itself stored only **wrapped** (encrypted) by your organization's **key provider**:

| Provider | Who holds the wrapping key | Set up |
| :--- | :--- | :--- |
| `platform` (default) | Flamingo: a key derived per organization from the deployment's master secret | Nothing to do |
| `aws-kms` | You: a symmetric key in your own AWS KMS | [Set up below](#set-up-your-own-aws-kms-key) |

With your own key, Flamingo cannot unwrap a database's data key without asking your KMS key, every time it loads it. Disable the key or take away Flamingo's access and your databases' protected values become unreadable within minutes ([revocation](#revoking-access)). Every use shows up in your CloudTrail with the organization, database and key id as encryption context.

## What the data key protects

- **`$secret` values**: write-only fields such as API keys and OAuth client secrets ([outside APIs](/docs/page-apis)).
- **OAuth tokens** Flamingo stores for outside APIs (each viewer's or the installer's connection).
- **Identity keys**: the database's `$identity` seal key and signing key, and each AgentSession's signing key. Without them Flamingo can neither mint nor verify `$identity` values.

Not yet covered by your key: document bodies, index values, the change log, database logs, and files (`$asset` objects in object storage). They are encrypted at rest by the hosting platform, but not with your key. This page will list them as they are added.

## Set up your own AWS KMS key

Flamingo holds **no AWS credentials** of yours. It is an OpenID Connect identity provider: for each call it signs a token for your organization (valid 5 minutes) and exchanges it with AWS STS (`AssumeRoleWithWebIdentity`) for temporary credentials of a role you create. That role may only use your key.

### 1. Get the values for your trust policy

Call `org_encryption_get` (any member with `org:read`):

```json
{ "tool": "org_encryption_get", "arguments": {} }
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

Flamingo sends this encryption context with every call: `flamingo:org` (organization id), `flamingo:database` (database id) and `flamingo:key` (data key id). Keep the condition on `flamingo:org` only: new databases get new ids, and `org_encryption_set` checks the key with a throwaway data key under database id `_verify`.

### 6. Turn it on

An organization **admin** (`org:manage`) calls:

```json
{
  "tool": "org_encryption_set",
  "arguments": {
    "provider": "aws-kms",
    "keyArn": "arn:aws:kms:eu-west-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab",
    "roleArn": "arn:aws:iam::111122223333:role/flamingo"
  }
}
```

Pass `audience` if your identity provider uses another client ID than `sts.amazonaws.com`. Flamingo first proves the setup works: it assumes the role, then encrypts and decrypts a throwaway value with your key. If any step fails nothing is saved, and the error (`ENCRYPTION_KEY_ACCESS_DENIED` or `ENCRYPTION_KEY_UNAVAILABLE`) says what AWS answered.

Once saved, new databases get data keys wrapped by your key, and Flamingo **rewraps** every existing database's data key in the background: it unwraps the data key with the previous provider and wraps it with yours. Your data is never re-encrypted, only the small data key. `org_encryption_get` shows `status: "rewrapping"` with `rewrap.pending` (and each database's `lastError`) until every database has moved, then `status: "active"`. A database in use moves within 5 minutes even before the background rewrap reaches it.

Every change is recorded in the organization audit log (`org.encryption.set`, `org.encryption.remove`), without key material.

## Revoking access

Any of these cuts Flamingo off from your key:

- disable the key, or schedule its deletion;
- remove the statement from the key policy;
- change the role's trust policy, or delete the role.

Each database keeps an unwrapped data key in memory for at most **5 minutes** before unwrapping it again through your key. So within 5 minutes of disabling the key, or of changing the key policy (allow for KMS's own propagation delay), every database stops being able to read `$secret` values and OAuth tokens and to mint or verify `$identity` values. Those calls fail with `ENCRYPTION_KEY_ACCESS_DENIED`. A trust policy change only stops *new* sessions: temporary credentials Flamingo already holds stay valid for up to 15 minutes, so allow up to 20 minutes for that route. Other data (documents, files) is not protected by your key yet ([see above](#what-the-data-key-protects)).

Restoring access (re-enabling the key, restoring the policy) restores service within the same window; nothing is lost. **Deleting** the key after its waiting period makes everything sealed under it permanently unreadable, Flamingo included.

## Rotation

- **Your KMS key**: turn on automatic rotation in KMS whenever you like. KMS keeps the earlier key material for decryption and the key ARN stays the same, so Flamingo needs no change.
- **Another KMS key**: call `org_encryption_set` with the new key ARN. Databases are rewrapped as above. Keep the old key enabled, with its policy in place, until `org_encryption_get` shows `status: "active"`.
- **Back to the platform key**: `org_encryption_remove`. The same rewrap runs in reverse, and the old key must stay usable until it completes.
- **Data keys**: each value records the id of the data key that sealed it, so data keys can be rotated without rewriting existing values. This release does not offer a data key rotation command yet.

## Errors

| Code | HTTP | Retryable | Meaning | What to do |
| :--- | :---: | :---: | :--- | :--- |
| `ENCRYPTION_KEY_ACCESS_DENIED` | 403 | No | Your key or role refused Flamingo: access denied, key disabled or pending deletion, key not found, or the role does not trust Flamingo's token | Check the key's state and key policy and the role's trust policy against `org_encryption_get`; `details.keyRef` is the key, and the message quotes AWS's answer |
| `ENCRYPTION_KEY_UNAVAILABLE` | 503 | Yes | AWS could not be reached, timed out, or throttled the request | Retry with backoff; check AWS service health for the key's region if it persists |

Both carry `details: { provider, keyRef }`.
