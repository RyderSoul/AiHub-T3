import type { AntigravityAuthMethod } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { AlertTriangleIcon, InfoIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";

export function AntigravityAccountSafetyNotice({
  authMethod,
  allowPersonalOAuthFanout = false,
  className,
}: {
  readonly authMethod: AntigravityAuthMethod;
  readonly allowPersonalOAuthFanout?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const isPersonalOAuth = authMethod === "oauth-personal";
  const isRestricted = isPersonalOAuth && !allowPersonalOAuthFanout;
  return (
    <Alert
      variant={isRestricted ? "warning" : "info"}
      controlAlignment="first-line"
      className={className}
    >
      {isRestricted ? <AlertTriangleIcon aria-hidden="true" /> : <InfoIcon aria-hidden="true" />}
      <AlertTitle>
        {isRestricted ? (
          <T>Personal Google account usage notice</T>
        ) : isPersonalOAuth ? (
          <T>Personal OAuth multi-agent fan-out enabled</T>
        ) : (
          <T>Multi-agent delegation ready</T>
        )}
      </AlertTitle>
      <AlertDescription className="block">
        {isRestricted ? (
          <T>
            Personal Google accounts (<code>oauth-personal</code>) are best reserved for
            single-session interactive chat or the native <code>agy</code> CLI in the built-in
            terminal. Automated multi-agent fan-out is blocked on personal OAuth to protect account
            safety; enable &quot;Allow personal OAuth multi-agent fan-out&quot; below to lift this
            restriction, or configure an instance with <code>GEMINI_API_KEY</code> (
            <code>gemini-api-key</code>), Vertex AI / Agent Platform (<code>agent-platform</code>),
            or Gemini Enterprise (<code>oauth-business</code>).
          </T>
        ) : isPersonalOAuth ? (
          <T>
            Concurrent multi-agent fan-out (<code>delegate_task</code> and cross-model{" "}
            <code>/swarm</code>) is enabled for this personal Google OAuth instance by your
            configuration. Turn off &quot;Allow personal OAuth multi-agent fan-out&quot; below
            anytime to restore the safety guard.
          </T>
        ) : (
          <T>
            This instance uses{" "}
            <code>
              <Var>{authMethod}</Var>
            </code>
            , which supports automated multi-agent fan-out (<code>delegate_task</code> and
            cross-model <code>/swarm</code>). Keep personal Google accounts (
            <code>oauth-personal</code>) reserved for single-session interactive chat or the native{" "}
            <code>agy</code> CLI in the built-in terminal unless unlocked.
          </T>
        )}
      </AlertDescription>
    </Alert>
  );
}
