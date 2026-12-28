import { useGT } from "gt-react";

import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function TelemetrySettings() {
  const gt = useGT();
  const setting = useSearchableSetting();

  return (
    <SettingsRow
      {...setting("telemetry")}
      description={gt`Product telemetry, crash reporting, and analytics collection are permanently disabled in AiHub-T3. Diagnostics stay local on disk only.`}
      control={<span className="text-xs font-medium text-muted-foreground">{gt`Disabled`}</span>}
    />
  );
}
