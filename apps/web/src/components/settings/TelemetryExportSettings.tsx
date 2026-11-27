import { useGT } from "gt-react";

import { SettingsSection } from "./settingsLayout";

export function TelemetryExportSettings() {
  const gt = useGT();
  return (
    <SettingsSection title={gt("OpenTelemetry export")} id="telemetry-export">
      <p className="text-xs text-muted-foreground">
        {gt(
          "Remote OTLP trace, metric, and log export is permanently disabled in this fork. Local diagnostics remain on disk only.",
        )}
      </p>
    </SettingsSection>
  );
}
