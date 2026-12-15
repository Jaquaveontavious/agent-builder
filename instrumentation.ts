// Next.js calls register() once per server start.
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  const { tracingEnabled, getSpanProcessor } = await import('./lib/trace')
  if (!tracingEnabled) return
  const { NodeSDK } = await import('@opentelemetry/sdk-node')
  new NodeSDK({ spanProcessors: [getSpanProcessor()] }).start()
}
