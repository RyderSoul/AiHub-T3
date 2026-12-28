/** Telemetry tier synchronization is permanently disabled in AiHub-T3. */
export function startTelemetry(): () => void {
  return () => {};
}
