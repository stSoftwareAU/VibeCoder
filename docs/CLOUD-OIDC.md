# ☁️ Cloud deployments with GitHub OIDC

How a fleet repository deploys to AWS, Google Cloud or Azure without storing a
cloud key, and the trust condition each provider needs so that only the default
branch of one repository can deploy (Issue #5862).

This page holds templates and recommendations. Creating a role, changing a trust
policy, switching a live deployment and deleting an old key are operator steps
tracked in #6004. **Leave a working login alone until the new role's trust and
the way back have both been verified.**

```mermaid
flowchart LR
    J["Deploy job<br/>id-token: write"] --> G["GitHub signs a token:<br/>repository, ref, environment"]
    G --> P{"Provider trust policy:<br/>all conditions match?"}
    P -- yes --> C["Short-lived credentials"]
    P -- no --> X["Refused"]
```

## The condition that is easy to miss

A job that names an `environment:` gets this subject:

```text
repo:OWNER/REPO:environment:production
```

**The branch is not in it.** A trust policy that checks only that subject relies
entirely on the Environment's deployment-branch rule: if somebody loosens the
rule, every branch can deploy. So pin the branch in the trust policy as well,
through the separate `ref` claim or a customised subject, as shown below.

Other points that apply to every provider:

- Match whole values. Never use `*` in a subject for a deployment role.
- GitHub gives repositories created, renamed or transferred after 15 July 2026
  an immutable subject, `repo:OWNER@OWNER_ID/REPO@REPO_ID:…`. Older repositories
  keep the short form unless they opt in. Check which form yours sends.
- Pin the numeric `repository_id` where the provider supports it. A name can be
  reused after a repository is deleted; the id cannot. Read it with
  `gh api repos/OWNER/REPO --jq .id`.
- GitHub documents `job_workflow_ref` for jobs that call a reusable workflow. Add
  it when the deployment runs through one. Do not rely on it otherwise.

The examples use `main`. Use `Develop` where that is the default branch.

## Workflow template

The job does nothing until the repository variable is set, so the file can be
merged before the role exists. It must be a **repository** variable: an
Environment variable is not available to a job-level `if:`.

<!-- cloud-oidc: workflow -->

```yaml
name: Deploy
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: deploy-production
  cancel-in-progress: false
jobs:
  deploy:
    if: github.ref == 'refs/heads/main' && vars.CLOUD_DEPLOY_ENABLED == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    environment: production
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      # Login step for your provider goes here (see below).
      # Then the deployment. Build and test in an earlier job: anything that
      # runs in this one can request the cloud credentials.
```

`id-token: write` belongs on the deploying job only, never at the top of the
file. Role names, project numbers and client ids are identifiers, not keys, so
keep them in `vars`.

The action SHAs below were read from the publishers' release tags on
22 December 2026. Take the current release when you copy one.

## AWS

<!-- cloud-oidc: aws-login -->

```yaml
- uses: aws-actions/configure-aws-credentials@dc15517bef6b1d2dbba9c6871a971c61ecfbc08e # v6.3.2
  with:
    role-to-assume: ${{ vars.AWS_DEPLOY_ROLE_ARN }}
    aws-region: ${{ vars.AWS_REGION }}
```

Trust policy of the role. IAM evaluates `ref` and `repository_id` as condition
keys of their own, so the branch is pinned even though the subject names the
Environment:

<!-- cloud-oidc: aws-trust -->

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:OWNER/REPO:environment:production",
          "token.actions.githubusercontent.com:ref": "refs/heads/main",
          "token.actions.githubusercontent.com:repository_id": "456789"
        }
      }
    }
  ]
}
```

GitHub's own AWS guide still says custom claims are unavailable in AWS. The
[IAM reference](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html)
lists them under "Available keys for AWS OIDC federation", GitHub tab, and is
the authority here. They can be tested only in the role's trust policy, not in
its permission policies.

## Google Cloud

<!-- cloud-oidc: gcp-login -->

```yaml
- uses: google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093 # v3.0.0
  with:
    workload_identity_provider: ${{ vars.GCP_WORKLOAD_IDENTITY_PROVIDER }}
    service_account: ${{ vars.GCP_DEPLOY_SERVICE_ACCOUNT }}
```

Attribute condition of the workload identity provider, with
`google.subject=assertion.sub` as the mapping:

<!-- cloud-oidc: gcp-condition -->

```text
assertion.repository_id == '456789' && assertion.ref == 'refs/heads/main' && assertion.environment == 'production'
```

Then let only that subject use the service account. Grant
`roles/iam.workloadIdentityUser` to the single principal, not to the whole pool:

```text
principal://iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/POOL/subject/repo:OWNER/REPO:environment:production
```

## Azure

<!-- cloud-oidc: azure-login -->

```yaml
- uses: azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906 # v3.1.0
  with:
    client-id: ${{ vars.AZURE_CLIENT_ID }}
    tenant-id: ${{ vars.AZURE_TENANT_ID }}
    subscription-id: ${{ vars.AZURE_SUBSCRIPTION_ID }}
```

A federated credential matches the issuer, audience and subject only. It cannot
test `ref` on its own, so put the branch in the subject. A repository admin sets
this with `PUT /repos/OWNER/REPO/actions/oidc/customization/sub`:

<!-- cloud-oidc: azure-subject -->

```json
{
  "use_default": false,
  "include_claim_keys": ["repo", "context", "ref"]
}
```

> [!WARNING]
> This changes the subject for **every** OIDC login in the repository. If it also
> logs in to another provider, update that trust in the same change window.

The federated credential then names both:

<!-- cloud-oidc: azure-trust -->

```json
{
  "name": "REPO-production",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "repo:OWNER/REPO:environment:production:ref:refs/heads/main",
  "audiences": ["api://AzureADTokenExchange"]
}
```

Flexible federated credentials, if you use them, must match `sub` and also
`repository_id` or `repository_owner_id`; they do not support `ref` either.

## Platforms without GitHub OIDC

Cloudflare's Wrangler and the `deno deploy` command authenticate from GitHub
Actions with an API token (their documentation, December 2026). Keep that token
in the default-branch-only `production` Environment, scoped to the one project.
The audit does not report these, because there is nothing to move to. Deno
Deploy Classic's `denoland/deployctl` action does use OIDC.

## Switching over

These steps are the operator's, one repository at a time (#6004):

1. Create the role and its trust policy beside the existing login.
2. Prove a default-branch run gets credentials, and that a job on another branch
   is refused, both with and without `environment: production`.
3. Set `CLOUD_DEPLOY_ENABLED` and deploy. Keep the old key until this has worked;
   it is the way back.
4. Delete the old key at the provider, then the GitHub secret.

## How the audit finds stored keys

[GitHub Actions audit](GITHUB-ACTIONS-AUDIT-SCAN.md) check 11 files one
`severity:medium` `BP-CLOUD-OIDC-<workflow-basename>` issue for each workflow
that hands a job a stored AWS, Google Cloud or Azure key.

## Sources

- [GitHub: OpenID Connect reference](https://docs.github.com/en/actions/reference/security/oidc)
- [AWS: role for a GitHub OIDC provider](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_create_for-idp_oidc.html)
- [Google Cloud: federation with deployment pipelines](https://cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)
- [Microsoft Entra: flexible federated identity credentials](https://learn.microsoft.com/en-us/entra/workload-id/workload-identities-flexible-federated-identity-credentials)
- [StepSecurity: HashiCorp CI compromise timeline](https://www.stepsecurity.io/blog/hashicorp-ci-bot-compromise-timeline)
