/**
 * Browser-to-server OTLP trace export is disabled in this telemetry-free fork.
 */
export function configureClientTracing(): Promise<void> {
  return Promise.resolve();
}
