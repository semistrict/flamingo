# Privacy Policy

This Privacy Policy explains what data Flamingo collects, how it is stored, and what access the service operator (superadmin) has.

## 1. Identity & Authentication

Flamingo delegates human sign-in to [Bouncer](https://bouncer.semistrict.com) (passwordless email magic-link OIDC).

- **No email addresses stored by Flamingo:** Bouncer issues Flamingo an app-isolated pairwise subject identifier (`sub`), your organization membership (`org_id`, `org_name`, roles), and any display name or username you choose to share. Flamingo does not receive or store your email address or email domain.
- **Work-domain organizations:** When you sign in with a work email address, Bouncer automatically groups coworkers from the same work email domain into a shared organization without revealing the domain to Flamingo. Consumer email addresses remain in personal workspaces unless invited to an organization.

## 2. Data You Store in Flamingo

When you or your agents use Flamingo, we store the content you explicitly create or upload:

- Database documents, schemas, indexes, Security Rules, audit logs, and database console/request logs (stored in Cloudflare SQLite Durable Objects).
- Binary and text assets, hosted `flamingo:pages` files, and installed site extensions (stored in Cloudflare R2).
- Encrypted `$secret` credentials and outside-API OAuth tokens configured in `flamingo:apis` (sealed with authenticated encryption).

Everything a database holds is encrypted at rest under a key of the database's own (documents, indexes, logs, change history, checkpoints and files alike; only full-text fields your Security Rules mark `unencrypted: true` are stored as plaintext). Installed extensions are shared code, not database content, and are stored as published. By default Flamingo holds the key that wraps each database's key; an organization can use its own AWS KMS key instead, and Flamingo then cannot read its databases without that key. While Flamingo can use the key, the service can decrypt the data to serve it, so encryption does not limit the operator access described below. See [Encryption](/docs/encryption).

## 3. Operator (Superadmin) Access & Impersonation

Flamingo is operated by its service superadmin (the Bouncer superadmin). **Please read this carefully before storing sensitive or regulated data:**

- **Cross-organization access:** The superadmin can list organizations and databases across Flamingo, inspect database contents and logs, configure organization auto-join domains, publish or unpublish public templates, and run maintenance queries.
- **User impersonation in any organization:** The superadmin can **enter any organization and impersonate any user in any organization (or personal workspace)** to reproduce bugs, verify Security Rules and permissions, provide support, investigate abuse, or perform maintenance.
- **Strict scope, confirmation & audit trail:** Impersonation is managed directly by Bouncer (`impersonation_supported: true`) and restricted exclusively to Bouncer's superadmin—never to other users, organization admins, or agents. Starting an impersonation requires fresh email authentication and explicit confirmation at Bouncer, lasts at most 60 minutes (re-checked every minute), carries an RFC 8693 `act` actor claim for audit attribution, and is logged in Bouncer's audit trail and visible on your Bouncer home page.

## 4. Sandboxed Hosted Sites & Third-Party APIs

- Hosted pages under `flamingo:pages` run in an opaque-origin, network-less sandbox and access your database strictly as the signed-in viewer.
- If an organization installs an outside API (`flamingo:apis`), requests you trigger are proxied by Flamingo to that third-party service according to the API's configuration.

## 5. Retention & Deletion

Your databases, documents, and assets are retained until deleted by an authorized owner, developer, or organization admin—or removed upon request to the operator. A file no document references any longer is kept for 30 days (so rolling back to a checkpoint can bring back a document that names it), then deleted. Point-in-time history keeps earlier versions of a database for 30 days, and a checkpoint keeps the documents it captured until its database is deleted. Deleting a database deletes its documents, checkpoints and files at once.

## 6. Updates

We may update this Privacy Policy as Flamingo evolves. The latest version is always published at `/privacy` and `/docs/privacy`.
