import { render } from "../../../test/render";
import { describe, expect, it } from "vite-plus/test";
import { TelemetryExportSettings } from "./TelemetryExportSettings";

describe("TelemetryExportSettings", () => {
  it("renders a read-only disabled notice with no OTLP configuration inputs", async () => {
    await using screen = await render(<TelemetryExportSettings />);

    await expect.element(screen.getByText("OpenTelemetry export")).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Remote OTLP trace, metric, and log export is permanently disabled in this fork. Local diagnostics remain on disk only.",
        ),
      )
      .toBeVisible();
    expect(document.querySelectorAll("input, button")).toHaveLength(0);
  });
});
