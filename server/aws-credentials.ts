/** Fallback when AWS_REGION is unset — matches pi's own default. */
export const BEDROCK_DEFAULT_REGION = "us-east-1";

/**
 * The subset of AWS credential sources expressible as plain env values:
 * bearer token or an explicit key pair. This is what the sentinel provider
 * registry checks — its Bedrock factory deliberately avoids
 * @aws-sdk/credential-providers (a ~6MB transitive tree) and signs with the
 * AI SDK's built-in aws4fetch path, which can only consume these two forms.
 * Profile/SSO, container, and IRSA sources are codon-only (pi resolves those
 * chains itself; IMDS is not consulted on the pi route).
 */
export function describeExplicitAwsEnvCredentialSource(): string | null {
  const env = process.env;
  if (env.AWS_BEARER_TOKEN_BEDROCK) return "AWS_BEARER_TOKEN_BEDROCK";
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return "AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY";
  }
  return null;
}
