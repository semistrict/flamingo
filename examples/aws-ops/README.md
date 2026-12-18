# Keyless AWS Ops Dashboard

A live team dashboard monitoring AWS service health, CloudWatch alarms, Lambda metrics, monthly Cost Explorer spend, EC2 instances, and S3 buckets — powered by Flamingo's keyless `aws_oidc` organization connection (zero static IAM access keys).

## Quickstart

```sh
npx @semistrict/flamingo sync examples/aws-ops --create --seed
```

Out of the box, the dashboard opens with a realistic sample snapshot so your team can explore the UI immediately. To connect your real AWS environment:

1. Open the live site and click **Connect Keyless AWS Role (OIDC)** to launch Flamingo's access modal (`site.apis.open("aws").requestAccess({ reason: "..." })`). Connect an **AWS (Keyless OIDC)** IAM Role named `aws` and approve this database's grant with automation enabled for the `AWS_OPS` server binding.
2. Choose a region and click **Sync from AWS** (or run `env.AWS_OPS.sync("us-east-1")` from an agent).
