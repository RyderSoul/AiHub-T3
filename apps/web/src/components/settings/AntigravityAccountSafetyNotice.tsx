import type { AntigravityAuthMethod } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { AlertTriangleIcon, InfoIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";

export function AntigravityAccountSafetyNotice({
  authMethod,
  className,
}: {
  readonly authMethod: AntigravityAuthMethod;
  readonly className?: string | undefined;
}) {
  const isPersonalOAuth = authMethod === "oauth-personal";
  return (
    <Alert
      variant={isPersonalOAuth ? "warning" : "info"}
      controlAlignment="first-line"
      className={className}
    >
      {isPersonalOAuth ? <AlertTriangleIcon aria-hidden="true" /> : <InfoIcon aria-hidden="true" />}
      <AlertTitle>
        {isPersonalOAuth ? (
          <T>Personal Google account usage notice</T>
        ) : (
          <T>Multi-agent delegation ready</T>
        )}
      </AlertTitle>
      <AlertDescription className="block">
        {isPersonalOAuth ? (
          <T>
            Personal Google accounts (<code>oauth-personal</code>) are best reserved for
            single-session interactive chat or the native <code>agy</code> CLI in the built-in
            terminal. Automated multi-agent fan-out is blocked on personal OAuth to protect account
            safety; configure a dedicated instance with <code>GEMINI_API_KEY</code> (
            <code>gemini-api-key</code>), Vertex AI / Agent Platform (<code>agent-platform</code>),
            or Gemini Enterprise (<code>oauth-business</code>) for multi-agent{" "}
            <code>delegate_task</code> or cross-model <code>/swarm</code> workflows.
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
            <code>agy</code> CLI in the built-in terminal.
          </T>
        )}
      </AlertDescription>
    </Alert>
  );
}
