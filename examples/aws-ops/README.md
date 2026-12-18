# Keyless AWS Ops Dashboard

A live team dashboard monitoring AWS service health, CloudWatch alarms, Lambda metrics, monthly Cost Explorer spend, EC2 instances, and S3 buckets — powered by Flamingo's keyless `aws_oidc` organization connection (zero static IAM access keys).

## Quickstart

```sh
npx @semistrict/flamingo sync examples/aws-ops --create --seed
```

Out of the box, the dashboard opens with a realistic sample snapshot so your team can explore the UI immediately. To connect your real AWS environment:

1. Open **Settings → Connections** in Flamingo and add an **AWS (Keyless OIDC)** connection named `aws` pointing to a read-only IAM Role.
2. Approve this database's least-privilege AWS request (`cloudwatch-metrics-read`, `cost-explorer-read`, `s3-read`, `lambda-read`, `ec2-read`) with automation enabled for server bindings.
3. Click **Sync from AWS** (or run `env.AWS_OPS.sync("us-east-1")` from an agent).
