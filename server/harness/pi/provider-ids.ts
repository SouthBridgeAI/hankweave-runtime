/** Registry id of the Amazon Bedrock provider (models.dev spelling). */
export const AMAZON_BEDROCK_PROVIDER_ID = "amazon-bedrock";

/**
 * The model string pi's runtime routes ("<provider>/<model>"): the model's
 * identity as written. Computed at dispatch time, never persisted.
 */
export function toPiTarget(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`;
}
