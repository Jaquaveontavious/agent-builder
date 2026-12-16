// Next.js calls register() once per server start. The NEXT_RUNTIME check must wrap the import
// so the bundler drops the Node-only module from the edge build.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') await import('./instrumentation-node')
}
