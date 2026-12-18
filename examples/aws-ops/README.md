# Keyless AWS Ops Dashboard

A live team dashboard monitoring AWS service health, CloudWatch alarms, Lambda metrics, monthly Cost Explorer spend, EC2 instances, and S3 buckets — powered by Flamingo's keyless `aws_oidc` organization connection (zero static IAM access keys).

## Quickstart

```sh
npx @semistrict/flamingo sync examples/aws-ops --create --seed
```

Out of the box, the dashboard opens with a realistic sample snapshot so your team can explore the UI immediately. To connect your real AWS environment:

1. Open the live site and click **Connect Keyless AWS Role (OIDC)** to launch Flamingo's trusted Shell access modal (`site.apis.open("aws").requestAccess(...)`). Connect an **AWS (Keyless OIDC)** IAM Role named `aws`, approve this database's least-privilege bundles (`cloudwatch-metrics-read`, `cost-explorer-read`, `s3-read`, `lambda-read`, `ec2-read`) with automation enabled, and choose the allowed **AWS Region**.
2. Once connected, the granted region becomes the default sync region and appears as a badge in the header. You can also click **Scope S3 buckets** right in the header to restrict S3 reads to specific approved buckets (`kind: "s3_bucket"`, `multiple: true`).
3. Click **Sync from AWS** (or run `env.AWS_OPS.sync("us-east-1")` from an agent).
