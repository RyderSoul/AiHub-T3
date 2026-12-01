import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { AntigravityAccountSafetyNotice } from "./AntigravityAccountSafetyNotice";

initializeGT({ defaultLocale: "en", locales: ["en"] });

function renderNotice(
  authMethod: Parameters<typeof AntigravityAccountSafetyNotice>[0]["authMethod"],
  allowPersonalOAuthFanout = false,
) {
  return renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      <AntigravityAccountSafetyNotice
        authMethod={authMethod}
        allowPersonalOAuthFanout={allowPersonalOAuthFanout}
      />
    </GTProvider>,
  );
}

describe("AntigravityAccountSafetyNotice", () => {
  it("highlights personal OAuth account safety guidance when authMethod is oauth-personal", () => {
    const html = renderNotice("oauth-personal");

    expect(html).toContain('data-variant="warning"');
    expect(html).toContain("Personal Google account usage notice");
    expect(html).toContain("oauth-personal");
    expect(html).toContain("<code>/swarm</code>");
    expect(html).toContain("<code>/xswarm</code>");
    expect(html).toContain("T3 Code");
    expect(html).toContain("Allow personal OAuth multi-agent fan-out");
    expect(html).toContain("GEMINI_API_KEY");
    expect(html).toContain("gemini-api-key");
    expect(html).toContain("agent-platform");
    expect(html).toContain("oauth-business");
    expect(html).not.toContain("agy");
  });

  it("renders a calm unlocked notice when allowPersonalOAuthFanout is enabled", () => {
    const html = renderNotice("oauth-personal", true);

    expect(html).toContain('data-variant="info"');
    expect(html).toContain("Personal OAuth multi-agent fan-out enabled");
    expect(html).toContain("<code>/xswarm</code>");
    expect(html).toContain("Allow personal OAuth multi-agent fan-out");
  });

  it.each(["gemini-api-key", "agent-platform", "oauth-business"] as const)(
    "renders a calm multi-agent ready notice for %s",
    (authMethod) => {
      const html = renderNotice(authMethod);

      expect(html).toContain('data-variant="info"');
      expect(html).toContain("Multi-agent delegation ready");
      expect(html).toContain(authMethod);
      expect(html).toContain("oauth-personal");
      expect(html).toContain("<code>/xswarm</code>");
      expect(html).toContain("<code>/swarm</code>");
      expect(html).not.toContain("agy");
    },
  );
});
