import { UserPlus } from "lucide-react";
import { useRef, type KeyboardEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { atLeast } from "@meridian/contracts";
import { Button } from "../../components/ui/Button";
import { PageHeader } from "../../components/ui/PageHeader";
import { cn } from "../../lib/utils";
import { useAuth } from "../../lib/auth";
import { AuditSection } from "./AuditSection";
import { PipelineSection } from "./PipelineSection";
import { ProfileSection } from "./ProfileSection";
import { TeamSection } from "./TeamSection";
import { WorkspaceSection } from "./WorkspaceSection";

const TAB_ITEMS: readonly { value: string; label: string }[] = [
  { value: "profile", label: "Profile" },
  { value: "workspace", label: "Workspace" },
  { value: "team", label: "Team" },
  { value: "pipeline", label: "Pipeline" },
  { value: "audit", label: "Audit" },
];

/**
 * Chip-style section nav, matching the vision's toolbar chips. Keeps the
 * tablist semantics (roving tabindex + arrow keys) the previous Tabs shell
 * provided, so keyboard and screen-reader behaviour is unchanged.
 */
function ChipNav({
  active,
  onSelect,
}: {
  active: string;
  onSelect: (value: string) => void;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    const last = TAB_ITEMS.length - 1;
    let next = index;

    if (event.key === "ArrowRight") next = index === last ? 0 : index + 1;
    else if (event.key === "ArrowLeft") next = index === 0 ? last : index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    else return;

    event.preventDefault();
    const item = TAB_ITEMS[next];
    if (!item) return;
    onSelect(item.value);
    refs.current[next]?.focus();
  }

  return (
    <div
      role="tablist"
      aria-label="Settings sections"
      className="flex items-center gap-1.5 overflow-x-auto pb-1"
    >
      {TAB_ITEMS.map((item, index) => {
        const selected = item.value === active;
        return (
          <button
            key={item.value}
            ref={(element) => {
              refs.current[index] = element;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(item.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-input border px-3 py-1.5 text-xs font-medium transition-colors duration-150",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg",
              selected
                ? "border-accent/30 bg-accent/10 text-accent"
                : "border-border bg-surface-2 text-muted hover:border-white/15 hover:text-fg",
            )}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

export default function SettingsPage() {
  const { role } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const canManage = role ? atLeast(role, "ADMIN") : false;
  const hash = location.hash.replace(/^#/, "");
  const active = TAB_ITEMS.some((item) => item.value === hash)
    ? hash
    : "profile";

  function selectTab(value: string) {
    navigate({ hash: value }, { replace: true });
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Settings"
        title="Settings"
        description="Shape the workspace, manage access, and keep the pipeline honest."
        actions={
          <Button
            variant={canManage ? "primary" : "secondary"}
            onClick={() => selectTab("team")}
          >
            <UserPlus className="size-4" aria-hidden="true" />
            {canManage ? "Invite teammate" : "View team"}
          </Button>
        }
      />

      <ChipNav active={active} onSelect={selectTab} />

      <div className="min-w-0">
        {active === "profile" ? <ProfileSection /> : null}
        {active === "workspace" ? <WorkspaceSection /> : null}
        {active === "team" ? <TeamSection /> : null}
        {active === "pipeline" ? <PipelineSection /> : null}
        {active === "audit" ? <AuditSection /> : null}
      </div>
    </div>
  );
}
