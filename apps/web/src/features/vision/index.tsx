import { ArrowLeft, ArrowUpRight, Settings } from "lucide-react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { NAV_GROUPS } from "../../components/layout/nav";
import { PageHeader } from "../../components/ui/PageHeader";
import previews from "./previews.json";
import styles from "./preview.css?raw";

// Static snapshots of Antonio Devine's Northline concepts. No CRM records enter the frame.
const groups = [
  ...NAV_GROUPS,
  {
    label: "Workspace",
    items: [{ label: "Settings", to: "/app/settings", icon: Settings }],
  },
];
function hasPreview(id: string): id is keyof typeof previews {
  return Object.hasOwn(previews, id);
}
const screens = groups.flatMap((group) =>
  group.items.flatMap((item) => {
    const id = item.label.toLowerCase().replaceAll(" ", "-");
    return hasPreview(id) ? [{ ...item, group: group.label, id }] : [];
  }),
);
const base = "/app/vision";
const linkStyle =
  "inline-flex items-center gap-2 text-sm font-medium text-accent hover:underline";

export default function VisionGallery() {
  const { screen } = useParams();
  const navigate = useNavigate();
  const current = screens.find((s) => s.id === screen);
  if (screen && !current) return <Navigate replace to={base} />;
  if (current) {
    const preview = previews[current.id];
    const markup = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>${styles}</style></head><body><main><header class="page-head"><div><p class="kicker">${current.group} / Workspace</p><h1>${preview.title}</h1><p class="intro">${preview.intro}</p></div>${"action" in preview && preview.action ? '<span class="action">' + preview.action + "</span>" : ""}</header><div class="vision-body ${current.id}">${preview.body}</div></main></body></html>`;
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link to={base} className={linkStyle}>
            <ArrowLeft size={16} />
            All previews
          </Link>
          <Link to={current.to} className={linkStyle}>
            Open Meridian {current.label}
            <ArrowUpRight size={16} />
          </Link>
        </div>
        <h1 className="sr-only">{current.label} design preview</h1>
        <div className="flex flex-wrap gap-3 items-center justify-between">
          <span className="text-xs text-muted">
            Northline concept · Sample data only
          </span>
          <select
            aria-label="Preview section"
            value={current.id}
            className="rounded-input border border-border bg-surface px-3 py-2 text-sm"
            onChange={(event) => navigate(base + "/" + event.target.value)}
          >
            {screens.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
        <iframe
          key={current.id}
          title={current.label + " sample design"}
          sandbox=""
          srcDoc={markup}
          className="block h-[72dvh] w-full rounded-card border border-border"
        />
      </div>
    );
  }
  return (
    <div className="space-y-7">
      <PageHeader
        title="Vision gallery"
        description="Open a working Meridian section from each area of the CRM."
      />
      {groups.map((group) => (
        <section key={group.label} className="space-y-3">
          <h2 className="label-micro">{group.label}</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {screens
              .filter((s) => s.group === group.label)
              .map(({ id, icon: Icon, label, to }) => (
                <div
                  key={id}
                  className="group rounded-card border border-border bg-surface p-5 transition-colors hover:border-accent/50 hover:bg-surface-2"
                >
                  <Link
                    to={to}
                    aria-label={`Open Meridian ${label}`}
                    className="flex items-start gap-3 focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <Icon className="size-5 shrink-0 text-accent" />
                    <div className="flex-1">
                      <h3 className="text-sm font-semibold">{label}</h3>
                      <p className="mt-1.5 text-sm leading-relaxed text-muted">
                        {previews[id].caption}
                      </p>
                    </div>
                    <ArrowUpRight className="size-4 shrink-0 text-muted group-hover:text-accent" />
                  </Link>
                </div>
              ))}
          </div>
        </section>
      ))}
    </div>
  );
}
