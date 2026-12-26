# AWS Ops Dashboard

A live team dashboard monitoring AWS service health, CloudWatch alarms, Lambda metrics, monthly Cost Explorer spend, EC2 instances, and S3 buckets — through one AWS connection of your organization: an IAM role that trusts Flamingo, with no stored key (recommended), or an IAM access key. Neither the page nor its code ever sees a credential.

## Quickstart

```sh
npx @semistrict/flamingo init my-aws-ops --template aws-ops
cd my-aws-ops
git add -A && git commit -m 'First version'
npx @semistrict/flamingo deploy --create --seed
```

`npx @semistrict/flamingo dev --seed` shows the page locally with its sample snapshot. Syncing needs the deployed site: the local emulator does not run stored bindings.

Out of the box, the dashboard opens with a realistic sample snapshot so your team can explore the UI immediately. To connect your real AWS environment:

1. Open the live site and click **Connect AWS** to open Flamingo's access modal (`site.apis.open("aws").requestAccess({ reason: "..." })`). Set up the connection right there, with a role or an access key, then approve this site's access with automation on, which the `AWS_OPS` binding needs.
2. Choose a region and click **Sync from AWS** (or run `env.AWS_OPS.sync("us-east-1")` from an agent).
