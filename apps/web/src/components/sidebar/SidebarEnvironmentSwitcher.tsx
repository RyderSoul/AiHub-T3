import {
  ActivityIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  ServerIcon,
  Settings2Icon,
} from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { memo, useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { useEnvironmentTransportLabel } from "../settings/EnvironmentRow";
import { cn } from "../../lib/utils";
import {
  type EnvironmentPresentation,
  probeAllEnvironmentHealthStates,
  setActiveEnvironmentId,
  useActiveEnvironment,
  useActiveEnvironmentId,
  useConnectedEnvironmentIds,
  useEnvironmentHealthProbe,
  useEnvironments,
} from "../../state/environments";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Badge } from "../ui/badge";

function EnvironmentSwitcherMenuItem({
  environment,
  isActive,
  onSelect,
}: {
  readonly environment: EnvironmentPresentation;
  readonly isActive: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const probe = useEnvironmentHealthProbe(environment.environmentId);
  const transportLabel = useEnvironmentTransportLabel(environment);
  const isEnabled = environment.entry.enabled;

  return (
    <MenuItem disabled={!isEnabled} onClick={onSelect}>
      <span className="flex w-full min-w-0 items-center gap-2">
        <span
          aria-hidden
          className={cn(
            "size-2 shrink-0 rounded-full",
            isEnabled
              ? connectionPhaseDotClassName(environment.connection.phase)
              : "bg-muted-foreground/40",
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate font-medium">{environment.label}</span>
            {probe?.status === "ready" ? (
              <span
                className={cn(
                  "shrink-0 text-2xs tabular-nums",
                  probe.reachable ? "text-success" : "text-destructive",
                )}
              >
                {probe.reachable ? gt("{ms} ms", { ms: probe.rttMs }) : gt("Unreachable")}
              </span>
            ) : null}
          </span>
          <span className="block truncate text-2xs text-muted-foreground">{transportLabel}</span>
        </span>
        {isActive ? <CheckIcon className="size-3.5 shrink-0 text-foreground" /> : null}
      </span>
    </MenuItem>
  );
}

/**
 * Compact sidebar mothership switcher showing the active host, online count,
 * and instant switching / latency checks across all configured environments.
 */
export const SidebarEnvironmentSwitcher = memo(function SidebarEnvironmentSwitcher() {
  const gt = useGT();
  useMessages();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const activeEnvironmentId = useActiveEnvironmentId();
  const activeEnvironment = useActiveEnvironment();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const activeProbe = useEnvironmentHealthProbe(activeEnvironmentId);
  const [isProbingAll, setIsProbingAll] = useState(false);

  if (environments.length === 0) {
    return null;
  }

  const connectedCount = connectedEnvironmentIds.filter((id) =>
    environments.some((environment) => environment.environmentId === id),
  ).length;
  const activePhase = activeEnvironment?.connection.phase ?? "available";
  const activeEnabled = activeEnvironment?.entry.enabled ?? false;

  const handleCheckAll = async () => {
    if (isProbingAll) return;
    setIsProbingAll(true);
    try {
      await probeAllEnvironmentHealthStates(environments);
    } finally {
      setIsProbingAll(false);
    }
  };

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <Menu>
          <MenuTrigger
            render={<SidebarMenuButton size="sm" aria-label={gt("Switch active host")} />}
          >
            <span className="flex w-full min-w-0 items-center justify-between gap-2 text-xs">
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    activeEnabled
                      ? connectionPhaseDotClassName(activePhase)
                      : "bg-muted-foreground/40",
                  )}
                />
                <ServerIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate font-medium text-foreground">
                  {activeEnvironment?.label ?? gt("No active host")}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                {activeProbe?.status === "ready" && activeProbe.reachable ? (
                  <span className="text-2xs text-muted-foreground tabular-nums">
                    {gt("{ms} ms", { ms: activeProbe.rttMs })}
                  </span>
                ) : null}
                <Badge size="sm" variant="secondary">
                  <span className="font-normal tabular-nums">
                    {gt("{connected}/{total}", {
                      connected: connectedCount,
                      total: environments.length,
                    })}
                  </span>
                </Badge>
                <ChevronsUpDownIcon className="size-3 text-muted-foreground" aria-hidden />
              </span>
            </span>
          </MenuTrigger>
          <MenuPopup align="start" side="top" className="w-64">
            <MenuGroup>
              <MenuGroupLabel>
                {gt("Hosts ({connected}/{total} online)", {
                  connected: connectedCount,
                  total: environments.length,
                })}
              </MenuGroupLabel>
              <div className="max-h-64 overflow-y-auto">
                {environments.map((environment) => (
                  <EnvironmentSwitcherMenuItem
                    key={environment.environmentId}
                    environment={environment}
                    isActive={environment.environmentId === activeEnvironmentId}
                    onSelect={() => setActiveEnvironmentId(environment.environmentId)}
                  />
                ))}
              </div>
            </MenuGroup>
            <MenuSeparator />
            <MenuItem disabled={isProbingAll} onClick={() => void handleCheckAll()}>
              <ActivityIcon className={isProbingAll ? "animate-pulse" : undefined} />
              {isProbingAll ? gt("Checking latencies…") : gt("Check all latencies")}
            </MenuItem>
            <MenuItem onClick={() => void navigate({ to: "/settings/connections" })}>
              <Settings2Icon />
              <T>Manage hosts…</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
});
