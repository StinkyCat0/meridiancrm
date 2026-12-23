import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Sparkles,
  Wrench,
} from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import {
  api,
  ApiError,
  type Activity,
  type CommunicationStats,
  type DashboardSummary,
  type Deal,
  type DispatchBoard,
  type IntelligenceSummary,
  type Job,
  type OpsSummary,
  type Recommendation,
} from "@meridian/api-client";
import { type StageKind } from "@meridian/contracts";
import { Avatar } from "../../components/ui/Avatar";
import { Badge, type BadgeTone } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../../components/ui/Card";
import { PageHeader } from "../../components/ui/PageHeader";
import { Skeleton } from "../../components/ui/Skeleton";
import { StatCard, type StatTrend } from "../../components/ui/StatCard";
import { useAuth } from "../../lib/auth";
import { queryKeys } from "../../lib/query";
import { cn, formatDate, formatMoney, relativeTime } from "../../lib/utils";
import { JobStatusBadge } from "../operations/shared";

function messageFor(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function TasksDueCard({ tasks }: { tasks: Activity[] }) {
  const queryClient = useQueryClient();
  const complete = useMutation({
    mutationFn: (id: string) =>
      api.activities.update(id, { completedAt: new Date().toISOString() }),
    onSuccess: () => {
      toast.success("Task completed");
      void queryClient.invalidateQueries({ queryKey: ["insights"] });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.activities.all,
      });
      void queryClient.invalidateQueries({ queryKey: ["workspace", "audit"] });
    },
    onError: (error) =>
      toast.error(messageFor(error, "Could not complete the task.")),
  });

  return (
    <Card>
      <CardHeader className="pb-3">
        <div>
          <CardTitle>Tasks due</CardTitle>
          <CardDescription className="mt-1">
            Next seven days and overdue.
          </CardDescription>
        </div>
        <Link
          to="/app/activities?new=1"
          className="shrink-0 text-xs font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Log
        </Link>
      </CardHeader>
      <CardContent className="p-0">
        {tasks.length === 0 ? (
          <p className="px-5 pb-5 text-sm text-muted">
            No tasks due this week.
          </p>
        ) : (
          <ul className="divide-y divide-border border-t border-border">
            {tasks.map((task) => {
              const overdue = task.dueAt
                ? new Date(task.dueAt).getTime() < Date.now()
                : false;
              const pending =
                complete.isPending && complete.variables === task.id;
              return (
                <li
                  key={task.id}
                  className="flex items-start gap-3 px-5 py-3.5"
                >
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={false}
                    aria-label={`Complete ${task.title}`}
                    disabled={complete.isPending}
                    onClick={() => complete.mutate(task.id)}
                    className="group mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-[6px] border border-border bg-surface-2 text-transparent transition-colors hover:border-accent/60 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                  >
                    {pending ? (
                      <Loader2
                        className="size-3 animate-spin text-muted"
                        aria-hidden="true"
                      />
                    ) : (
                      <Check
                        className="size-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                  <div className="min-w-0 flex-1">
                    <Link
                      to={`/app/activities?activity=${task.id}`}
                      className="block truncate text-sm text-fg transition-colors hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {task.title}
                    </Link>
                    <p className="mt-0.5 truncate text-xs text-muted">
                      {task.dealTitle ??
                        task.company?.name ??
                        "No linked record"}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span
                      title={formatDate(task.dueAt, "MMM d, yyyy · h:mm a")}
                      className={cn(
                        "text-[11px]",
                        overdue ? "text-danger" : "text-muted",
                      )}
                    >
                      {relativeTime(task.dueAt)}
                    </span>
                    <Avatar name={task.owner?.name ?? "Unassigned"} size="xs" />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function SectionError({
  title,
  error,
  onRetry,
  className,
}: {
  title: string;
  error: unknown;
  onRetry: () => void;
  className?: string;
}) {
  return (
    <Card className={cn("p-5", className)}>
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full border border-danger/30 bg-danger/10 text-danger">
          <AlertTriangle className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium text-fg">{title}</p>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            {messageFor(error, "This section could not load. Try again.")}
          </p>
          <Button
            size="sm"
            variant="secondary"
            className="mt-3"
            onClick={onRetry}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            Try again
          </Button>
        </div>
      </div>
    </Card>
  );
}

function OpsStats({ ops, board }: { ops: OpsSummary; board: DispatchBoard }) {
  const stats = [
    { label: "Jobs today", value: ops.jobsToday, hint: "On the schedule" },
    {
      label: "In progress",
      value: board.stats.inProgress,
      hint: "On site now",
    },
    {
      label: "Completed today",
      value: ops.jobsTodayCompleted,
      hint: "Visits closed",
    },
    {
      label: "Unscheduled",
      value: ops.jobsUnscheduled,
      hint: "Need a time and owner",
    },
  ];
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {stats.map((stat) => (
        <div
          key={stat.label}
          className="rounded-input border border-border bg-surface px-4 py-3.5"
        >
          <p className="label-micro">{stat.label}</p>
          <p className="num mt-1.5 text-3xl font-light text-fg">{stat.value}</p>
          <p className="mt-1 text-xs text-muted">{stat.hint}</p>
        </div>
      ))}
    </div>
  );
}

function AttentionCard({
  ops,
  board,
}: {
  ops: OpsSummary;
  board: DispatchBoard;
}) {
  const items = new Map<string, { job: Job; reason: string }>();
  for (const job of board.unassigned) {
    items.set(job.id, {
      job,
      reason: job.scheduledStart
        ? "Assign an owner"
        : "Assign an owner and book a time",
    });
  }
  for (const job of ops.today) {
    if (job.status === "UNSCHEDULED" && job.assignee && !items.has(job.id)) {
      items.set(job.id, { job, reason: "Book a time" });
    }
  }
  const attention = [...items.values()].slice(0, 6);

  return (
    <Card className="min-w-0">
      <CardHeader className="pb-3">
        <div>
          <CardTitle>Needs attention</CardTitle>
          <CardDescription className="mt-1">
            {attention.length === 0
              ? "Scheduling is clear for today."
              : "Waiting on an owner or a booked time."}
          </CardDescription>
        </div>
        {attention.length > 0 ? (
          <Badge tone="danger">{attention.length} waiting</Badge>
        ) : null}
      </CardHeader>
      <CardContent className="p-0">
        {attention.length === 0 ? (
          <p className="border-t border-border px-5 py-6 text-sm text-muted">
            Nothing urgent — keep confirming tomorrow&apos;s visits.
          </p>
        ) : (
          <ul className="divide-y divide-border border-t border-border">
            {attention.map(({ job, reason }) => (
              <li key={job.id}>
                <Link
                  to={`/app/schedule?job=${encodeURIComponent(job.id)}`}
                  className="flex items-start justify-between gap-3 px-5 py-3.5 transition-colors hover:bg-white/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm text-fg">{job.title}</p>
                    <p className="mt-0.5 truncate text-xs text-muted">
                      {job.customer.name} · {reason}
                    </p>
                  </div>
                  {job.priority === "URGENT" || job.priority === "HIGH" ? (
                    <Badge
                      tone={job.priority === "URGENT" ? "danger" : "warning"}
                    >
                      {job.priority === "URGENT" ? "Urgent" : "High"}
                    </Badge>
                  ) : null}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function ServiceSkeleton() {
  return (
    <div
      className="space-y-4"
      role="status"
      aria-label="Loading service operations"
    >
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((item) => (
          <Skeleton key={item} className="h-28" />
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-5">
        <Skeleton className="h-80 lg:col-span-3" />
        <Skeleton className="h-80 lg:col-span-2" />
      </div>
    </div>
  );
}

function TodayRouteCard({ board }: { board: DispatchBoard }) {
  const route = [
    ...board.technicians.flatMap((technician) =>
      technician.jobs.map((job) => ({ job, assignee: technician.user.name })),
    ),
    ...board.unassigned.map((job) => ({
      job,
      assignee: null as string | null,
    })),
  ].sort((a, b) => {
    const aTime = a.job.scheduledStart
      ? new Date(a.job.scheduledStart).getTime()
      : Infinity;
    const bTime = b.job.scheduledStart
      ? new Date(b.job.scheduledStart).getTime()
      : Infinity;
    return aTime - bTime;
  });
  const shown = route.slice(0, 8);

  return (
    <Card className="min-w-0">
      <CardHeader className="pb-3">
        <div>
          <CardTitle>Today&apos;s route</CardTitle>
          <CardDescription className="mt-1">
            {route.length === 0
              ? "No visits on the board for today."
              : `${route.length} ${route.length === 1 ? "visit" : "visits"} · ${
                  board.technicians.length
                } ${board.technicians.length === 1 ? "technician" : "technicians"}`}
          </CardDescription>
        </div>
        <Link
          to="/app/schedule"
          className="shrink-0 text-xs font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Schedule
        </Link>
      </CardHeader>
      <CardContent className="p-0">
        {shown.length === 0 ? (
          <p className="border-t border-border px-5 py-6 text-sm text-muted">
            Nothing scheduled today — a good day to confirm upcoming visits.
          </p>
        ) : (
          <ul className="divide-y divide-border border-t border-border">
            {shown.map(({ job, assignee }) => (
              <li key={job.id}>
                <Link
                  to={`/app/schedule?job=${encodeURIComponent(job.id)}`}
                  className="flex items-center gap-3 px-5 py-3.5 transition-colors hover:bg-white/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                >
                  <span className="num w-14 shrink-0 text-xs text-muted">
                    {job.scheduledStart
                      ? formatDate(job.scheduledStart, "h:mm a")
                      : "—"}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-fg">
                      {job.title}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted">
                      {job.customer.name} · {job.location.label}
                      {assignee ? ` · ${assignee}` : " · Unassigned"}
                    </span>
                  </span>
                  <JobStatusBadge status={job.status} />
                  <ArrowRight
                    className="size-3.5 shrink-0 text-muted"
                    aria-hidden="true"
                  />
                </Link>
              </li>
            ))}
          </ul>
        )}
        {route.length > shown.length ? (
          <div className="flex items-center justify-between gap-3 border-t border-border px-5 py-3">
            <p className="num text-xs text-muted">
              Showing {shown.length} of {route.length}
            </p>
            <Link
              to="/app/schedule"
              className="text-xs font-medium text-accent transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              Full schedule
            </Link>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

const SEVERITY_TONE: Record<Recommendation["severity"], BadgeTone> = {
  INFO: "neutral",
  MEDIUM: "warning",
  HIGH: "danger",
};

function PrioritiesCard({
  summary,
  currency,
}: {
  summary: IntelligenceSummary;
  currency: string;
}) {
  const recommendations = summary.recommendations.slice(0, 5);

  return (
    <Card className="min-w-0">
      <CardHeader className="pb-3">
        <div>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-accent" aria-hidden="true" />
            AI priorities
          </CardTitle>
          <CardDescription className="mt-1">
            {summary.recommendations.length === 0
              ? "No recommendations right now."
              : `${summary.recommendations.length} ${
                  summary.recommendations.length === 1
                    ? "recommendation"
                    : "recommendations"
                } across the book.`}
          </CardDescription>
        </div>
        <Link
          to="/app/intelligence"
          className="shrink-0 text-xs font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Review
        </Link>
      </CardHeader>
      <CardContent className="p-0">
        {recommendations.length === 0 ? (
          <p className="border-t border-border px-5 py-6 text-sm text-muted">
            Nothing urgent — keep confirming tomorrow&apos;s visits.
          </p>
        ) : (
          <ul className="divide-y divide-border border-t border-border">
            {recommendations.map((recommendation) => (
              <li key={recommendation.id}>
                <Link
                  to={recommendation.href}
                  className="flex items-start gap-3 px-5 py-3.5 transition-colors hover:bg-white/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                >
                  <Badge tone={SEVERITY_TONE[recommendation.severity]}>
                    {recommendation.severity}
                  </Badge>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-fg">
                      {recommendation.title}
                    </span>
                    <span className="mt-0.5 block line-clamp-2 text-xs leading-relaxed text-muted">
                      {recommendation.detail}
                    </span>
                  </span>
                  {recommendation.value !== null ? (
                    <span className="num shrink-0 text-xs text-fg">
                      {formatMoney(recommendation.value, currency)}
                    </span>
                  ) : null}
                </Link>
              </li>
            ))}
          </ul>
        )}
        {summary.recommendations.length > recommendations.length ? (
          <div className="border-t border-border px-5 py-3">
            <p className="num text-xs text-muted">
              Showing {recommendations.length} of{" "}
              {summary.recommendations.length}
            </p>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function FollowUpsCard({ stats }: { stats: CommunicationStats }) {
  const metrics = [
    { label: "Follow-ups", value: stats.followUpsOpen },
    { label: "Unread", value: stats.unread },
    { label: "Calls today", value: stats.callsToday },
    { label: "Texts today", value: stats.textsToday },
  ];

  return (
    <Card className="min-w-0">
      <CardHeader className="pb-3">
        <div>
          <CardTitle className="flex items-center gap-2">
            <MessageSquare className="size-4 text-accent" aria-hidden="true" />
            Communications
          </CardTitle>
          <CardDescription className="mt-1">
            Follow-ups waiting on the inbox.
          </CardDescription>
        </div>
        <Link
          to="/app/inbox"
          className="shrink-0 text-xs font-medium text-muted transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Inbox
        </Link>
      </CardHeader>
      <CardContent className="p-0">
        <dl className="grid grid-cols-2 divide-x divide-y divide-border border-t border-border">
          {metrics.map((metric) => (
            <div key={metric.label} className="px-5 py-3.5">
              <dt className="label-micro">{metric.label}</dt>
              <dd className="num mt-1 text-xl text-fg">{metric.value}</dd>
            </div>
          ))}
        </dl>
        <p className="border-t border-border px-5 py-3 text-xs leading-relaxed text-muted">
          {stats.followUpsOpen === 0
            ? "No follow-ups due. Inbox is clear."
            : `${stats.followUpsOpen} ${
                stats.followUpsOpen === 1
                  ? "follow-up needs"
                  : "follow-ups need"
              } a reply.`}
        </p>
      </CardContent>
    </Card>
  );
}

export default function DashboardPage() {
  const { workspace } = useAuth();
  const navigate = useNavigate();
  const opsQuery = useQuery({
    queryKey: queryKeys.ops.summary(),
    queryFn: () => api.ops.summary(),
  });
  const dispatchQuery = useQuery({
    queryKey: queryKeys.dispatch.board(),
    queryFn: () => api.dispatch.board(),
  });
  const intelligenceQuery = useQuery({
    queryKey: queryKeys.intelligence.summary,
    queryFn: () => api.intelligence.summary(),
  });
  const communicationsQuery = useQuery({
    queryKey: queryKeys.communications.stats,
    queryFn: () => api.communications.stats(),
  });
  const dashboardQuery = useQuery({
    queryKey: queryKeys.insights.dashboard(6),
    queryFn: () => api.insights.dashboard(6),
  });

  const serviceQueries = [
    opsQuery,
    dispatchQuery,
    intelligenceQuery,
    communicationsQuery,
  ];
  const serviceDown = serviceQueries.every((query) => query.isError);
  const servicePending = serviceQueries.some((query) => query.isPending);
  const ops = opsQuery.data;
  const board = dispatchQuery.data;
  const intelligence = intelligenceQuery.data;
  const communicationStats = communicationsQuery.data;
  const summary = dashboardQuery.data;

  function retryServices() {
    for (const query of serviceQueries) void query.refetch();
  }

  function retryServiceMetrics() {
    void opsQuery.refetch();
    void dispatchQuery.refetch();
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Operations"
        title={`${workspace?.name ?? "Workspace"} overview`}
        description={`Route and open scheduling work for ${
          ops ? formatDate(ops.date, "EEEE, MMMM d") : "today"
        }.`}
        actions={
          <>
            <Link
              className="mr-2 text-sm text-accent hover:underline"
              to="/app/vision"
            >
              Vision gallery
            </Link>
            <Button
              variant="secondary"
              onClick={() => navigate("/app/estimates?new=1")}
            >
              <Plus className="size-4" aria-hidden="true" />
              New estimate
            </Button>
            <Button
              variant="primary"
              onClick={() => navigate("/app/schedule?new=1")}
            >
              <Wrench className="size-4" aria-hidden="true" />
              New job
            </Button>
          </>
        }
      />

      {serviceDown ? (
        <SectionError
          title="Service operations unavailable"
          error={
            opsQuery.error ??
            dispatchQuery.error ??
            intelligenceQuery.error ??
            communicationsQuery.error
          }
          onRetry={retryServices}
        />
      ) : servicePending ? (
        <ServiceSkeleton />
      ) : (
        <>
          {opsQuery.isError || dispatchQuery.isError ? (
            <SectionError
              title="Service metrics unavailable"
              error={opsQuery.error ?? dispatchQuery.error}
              onRetry={retryServiceMetrics}
            />
          ) : ops && board ? (
            <OpsStats ops={ops} board={board} />
          ) : null}

          <div className="grid min-w-0 gap-4 lg:grid-cols-5">
            <div className="min-w-0 lg:col-span-3">
              {dispatchQuery.isPending ? (
                <Skeleton className="h-96" />
              ) : dispatchQuery.isError ? (
                <SectionError
                  title="Today's route unavailable"
                  error={dispatchQuery.error}
                  onRetry={() => void dispatchQuery.refetch()}
                />
              ) : board ? (
                <TodayRouteCard board={board} />
              ) : null}
            </div>
            <div className="min-w-0 lg:col-span-2">
              {dispatchQuery.isPending ? (
                <Skeleton className="h-96" />
              ) : dispatchQuery.isError ? (
                <SectionError
                  title="Attention queue unavailable"
                  error={dispatchQuery.error}
                  onRetry={() => void dispatchQuery.refetch()}
                />
              ) : ops && board ? (
                <AttentionCard ops={ops} board={board} />
              ) : null}
            </div>
          </div>

          <div className="grid min-w-0 gap-4 lg:grid-cols-3">
            <div className="min-w-0">
              {intelligenceQuery.isPending ? (
                <Skeleton className="h-80" />
              ) : intelligenceQuery.isError ? (
                <SectionError
                  title="AI priorities unavailable"
                  error={intelligenceQuery.error}
                  onRetry={() => void intelligenceQuery.refetch()}
                />
              ) : intelligence ? (
                <PrioritiesCard
                  summary={intelligence}
                  currency={workspace?.currency ?? "USD"}
                />
              ) : null}
            </div>
            <div className="min-w-0">
              {communicationsQuery.isPending ? (
                <Skeleton className="h-80" />
              ) : communicationsQuery.isError ? (
                <SectionError
                  title="Communications unavailable"
                  error={communicationsQuery.error}
                  onRetry={() => void communicationsQuery.refetch()}
                />
              ) : communicationStats ? (
                <FollowUpsCard stats={communicationStats} />
              ) : null}
            </div>
            <div className="min-w-0">
              {dashboardQuery.isPending ? (
                <Skeleton className="h-80" />
              ) : dashboardQuery.isError ? (
                <SectionError
                  title="Tasks due unavailable"
                  error={dashboardQuery.error}
                  onRetry={() => void dashboardQuery.refetch()}
                />
              ) : summary ? (
                <TasksDueCard tasks={summary.tasksDue} />
              ) : null}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
