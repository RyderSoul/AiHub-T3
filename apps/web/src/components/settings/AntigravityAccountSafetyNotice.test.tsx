import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { AntigravityAccountSafetyNotice } from "./AntigravityAccountSafetyNotice";

initializeGT({ defaultLocale: "en", locales: ["en"] });

function renderNotice(
  authMethod: Parameters<typeof AntigravityAccountSafetyNotice>[0]["authMethod"],
  allowPersonalOAuthFanout?: boolean,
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
  it("renders a calm official-CLI info notice by default for oauth-personal", () => {
    const html = renderNotice("oauth-personal");

    expect(html).toContain('data-variant="info"');
    expect(html).not.toContain('data-variant="warning"');
    expect(html).toContain("Official Antigravity OAuth session");
    expect(html).toContain("oauth-personal");
    expect(html).toContain("<code>agy acp</code>");
    expect(html).toContain("<code>/swarm</code>");
    expect(html).toContain("<code>delegate_task</code>");
    expect(html).toContain("<code>/xswarm</code>");
    expect(html).toContain("third-party proxies");
    expect(html).toContain("share/pool accounts");
    expect(html).toContain("5h/weekly quota");
  });

  it("renders a calm local concurrency limit notice when allowPersonalOAuthFanout is turned off", () => {
    const html = renderNotice("oauth-personal", false);

    expect(html).toContain('data-variant="info"');
    expect(html).toContain("Local concurrency limit active");
    expect(html).toContain("oauth-personal");
    expect(html).toContain("5h/weekly quota");
    expect(html).toContain("<code>/swarm</code>");
    expect(html).toContain("Allow personal OAuth multi-agent fan-out");
    expect(html).toContain("<code>delegate_task</code>");
    expect(html).toContain("<code>/xswarm</code>");
  });

  it.each(["gemini-api-key", "agent-platform", "oauth-business"] as const)(
    "renders a calm multi-agent ready notice for %s",
    (authMethod) => {
      const html = renderNotice(authMethod);

      expect(html).toContain('data-variant="info"');
      expect(html).toContain("Multi-agent delegation ready");
      expect(html).toContain(authMethod);
      expect(html).toContain("<code>delegate_task</code>");
      expect(html).toContain("<code>/xswarm</code>");
    },
  );
});
