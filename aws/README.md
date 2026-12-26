# Standalone AWS Updater Stack for `weather-21113`

Self-contained CloudFormation stack that runs this repository's own zero-dependency `scripts/fetch-weather.mjs` on AWS Lambda every 10 minutes via EventBridge Scheduler and commits `web/weather.json` via the GitHub Contents API, triggering GitHub Pages.

It shares **nothing** with any other weather stack or site.

## Resources created
- Private S3 artifact bucket (`ArtifactBucket`, AES256, all Block Public Access flags enabled, TLS-only policy) — skipped if you supply `LambdaCodeS3Bucket`.
- CloudWatch Log Group (`/aws/lambda/<stack-name>-updater`, 14-day retention).
- Scoped Lambda IAM role (`logs:CreateLogGroup`, `logs:CreateLogStream`, `logs:PutLogEvents` on its own log group only — no S3, CloudFront, or SSM access).
- Node.js 22 (`arm64`) Lambda function (`<stack-name>-updater`).
- Scoped Scheduler IAM role (`lambda:InvokeFunction` on that function only).
- EventBridge Scheduler schedule (`rate(10 minutes)` by default, `DISABLED` until both `LambdaCodeS3Key` and `GitHubToken` are set).

## 1. GitHub setup
1. Create a fine-grained PAT (`GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens`):
   - **Repository access:** *Only select repositories* → `sigfriedjk/weather-21113`
   - **Repository permissions:** **Contents → Read and write**
2. In `.github/workflows/deploy-pages.yml`, add `- "web/weather.json"` under `on.push.paths`.
3. In `.github/workflows/update-weather.yml`, remove the `schedule:` block (keep `workflow_dispatch:` as a manual fallback).

## 2. Deploy the CloudFormation stack
Requires an AWS identity allowed to create IAM roles (`CAPABILITY_IAM`).

If an empty bootstrap stack was created with `aws/bootstrap-empty.yaml` and Change Set `weather-21113-updater-init`, review and execute that Change Set first, then continue at **Step 2** below.

```bash
export AWS_REGION=us-east-1
export STACK_NAME=weather-21113-updater

# Step 1 (if not already bootstrapped): Create stack with placeholder Lambda; schedule starts DISABLED
aws cloudformation deploy \
  --region "$AWS_REGION" \
  --stack-name "$STACK_NAME" \
  --template-file aws/template.yaml \
  --capabilities CAPABILITY_IAM

# Step 2: Package zero-dependency Lambda zip and upload to the stack's artifact bucket
ARTIFACT_BUCKET=$(aws cloudformation describe-stacks \
  --region "$AWS_REGION" \
  --stack-name "$STACK_NAME" \
  --query "Stacks[0].Outputs[?OutputKey=='ArtifactBucketName'].OutputValue" \
  --output text)

mkdir -p /tmp/weather-21113-build
zip -r /tmp/weather-21113-build/updater.zip aws/lambda.mjs scripts/fetch-weather.mjs package.json
aws s3 cp /tmp/weather-21113-build/updater.zip "s3://${ARTIFACT_BUCKET}/lambda/updater.zip"

# Step 3: Point Lambda at the uploaded zip, provide your PAT, and enable the schedule
# (Run from your own shell or update via AWS Console so the PAT never enters chat.)
aws cloudformation deploy \
  --region "$AWS_REGION" \
  --stack-name "$STACK_NAME" \
  --template-file aws/template.yaml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    LambdaCodeS3Key="lambda/updater.zip" \
    GitHubToken="<your-fine-grained-pat>"
```

## Notes
- **Repo growth:** At `rate(10 minutes)` (~4,320 commits/month), `web/weather.json` averages ~13 KB packed on disk (~55–60 MB/month, more during rainy stretches). You can set `ScheduleExpression` to `rate(15 minutes)` or `rate(20 minutes)` to slow growth, or squash history periodically.
- **Token storage:** `GitHubToken` is `NoEcho: true` in CloudFormation and stored in Lambda env vars (encrypted at rest by AWS Lambda). Anyone with `lambda:GetFunction` / `lambda:GetFunctionConfiguration` on this function can read it. Keep the PAT scoped only to `sigfriedjk/weather-21113` with `Contents: Read and write`.
- **Pause syncing:** Update `GitHubToken` back to `""` to disable the schedule.
