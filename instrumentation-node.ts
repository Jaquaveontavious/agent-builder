// Node-only tracing setup, imported by instrumentation.ts only in the nodejs runtime
// (the OpenTelemetry Node SDK pulls in gRPC, which the edge bundle can't resolve).
import { NodeSDK } from '@opentelemetry/sdk-node'
import { getSpanProcessor, tracingEnabled } from './lib/trace'

if (tracingEnabled) new NodeSDK({ spanProcessors: [getSpanProcessor()] }).start()
