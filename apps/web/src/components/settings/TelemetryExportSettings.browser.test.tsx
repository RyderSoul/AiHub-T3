import { render } from "../../../test/render";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { StatBlock } from "./DiagnosticsSettings";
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

  it("names diagnostics stat details buttons in the selected language", async () => {
    await using _screen = await render(
      <StatBlock label="Arbeitsspeicher" value="1 GB" tooltip="Gesamter Arbeitsspeicher" />,
      { locale: "de" },
    );

    await expect
      .element(page.getByRole("button", { name: /Arbeitsspeicher/ }))
      .toHaveAccessibleName("Details zu Arbeitsspeicher");
  });
});
