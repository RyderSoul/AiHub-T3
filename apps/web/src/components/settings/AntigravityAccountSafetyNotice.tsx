import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
import { T, Var } from "gt-react";
import { InfoIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";

export function AntigravityAccountSafetyNotice({
  authMethod,
  allowPersonalOAuthFanout = true,
  className,
}: {
  readonly authMethod: AntigravityAuthMethod;
  readonly allowPersonalOAuthFanout?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const isPersonalOAuth = authMethod === "oauth-personal";
  const isLocallyCapped = isPersonalOAuth && !allowPersonalOAuthFanout;
  return (
    <Alert variant="info" controlAlignment="first-line" className={className}>
      <InfoIcon aria-hidden="true" />
      <AlertTitle>
        {isLocallyCapped ? (
          <T>Local concurrency limit active</T>
        ) : isPersonalOAuth ? (
          <T>Official Antigravity OAuth session</T>
        ) : (
          <T>Multi-agent delegation ready</T>
        )}
      </AlertTitle>
      <AlertDescription className="block">
        {isLocallyCapped ? (
          <T>
            An optional local concurrency limit is active on this <code>oauth-personal</code>{" "}
            account to preserve 5h/weekly quota. Interactive chat and Antigravity&apos;s native{" "}
            <code>/swarm</code> remain unrestricted directly inside T3 Code. Turn on &quot;Allow
            personal OAuth multi-agent fan-out&quot; below to re-enable <code>delegate_task</code>{" "}
            and cross-model <code>/xswarm</code> workers.
          </T>
        ) : isPersonalOAuth ? (
          <T>
            Personal Google accounts (<code>oauth-personal</code>) run through the official
            unmodified <code>agy acp</code> / CLI harness and support interactive chat, native{" "}
            <code>/swarm</code>, <code>delegate_task</code>, and cross-model <code>/xswarm</code>{" "}
            with no impact on your broader Google account. Keep tokens in the official CLI: do not
            extract OAuth tokens for third-party proxies or share/pool accounts across users. You
            can turn off the toggle below anytime to cap concurrency and preserve 5h/weekly quota.
          </T>
        ) : (
          <T>
            This instance uses{" "}
            <code>
              <Var>{authMethod}</Var>
            </code>
            , which supports <code>delegate_task</code> and cross-model <code>/xswarm</code> with
            separate billing or enterprise quotas.
          </T>
        )}
      </AlertDescription>
    </Alert>
  );
}
