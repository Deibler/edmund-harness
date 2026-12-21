import {
  Bell,
  BookOpen,
  Bot,
  BriefcaseBusiness,
  Clock3,
  ContactRound,
  Cpu,
  Database,
  Gift,
  Images,
  LayoutDashboard,
  type LucideIcon,
  MessageCircle,
  MessagesSquare,
  Network,
  Radio,
  Receipt,
  ScrollText,
  Send,
  ShieldCheck,
  UsersRound,
} from "lucide-react";

type Item = { to: string; label: string; icon?: LucideIcon };
type Section = { title: string; items: Item[] };

export const sections: Section[] = [
  {
    title: "Activity",
    items: [
      { to: "/", label: "Overview", icon: LayoutDashboard },
      { to: "/sessions", label: "Sessions", icon: MessagesSquare },
      { to: "/texts", label: "Texts", icon: MessageCircle },
      { to: "/brownnose", label: "Brown nose", icon: Send },
      { to: "/wrapped", label: "Wrapped", icon: Gift },
    ],
  },
  {
    title: "Workspace",
    items: [
      { to: "/people", label: "People", icon: UsersRound },
      { to: "/contacts", label: "Contacts", icon: ContactRound },
      { to: "/media", label: "Media", icon: Images },
      { to: "/recall", label: "Recall", icon: Database },
      { to: "/skills", label: "Skills", icon: BookOpen },
      { to: "/models", label: "Model picker", icon: Cpu },
    ],
  },
  {
    title: "Operations",
    items: [
      { to: "/cron", label: "Cron schedules", icon: Clock3 },
      { to: "/agents", label: "Agents", icon: Bot },
      { to: "/bgjobs", label: "Background jobs", icon: BriefcaseBusiness },
      { to: "/orchestrator", label: "Orchestrator", icon: Network },
      { to: "/credits", label: "Credits", icon: Receipt },
      { to: "/alerts", label: "Alerts", icon: Bell },
      { to: "/logs", label: "Logs", icon: ScrollText },
      { to: "/recovery", label: "Recovery", icon: ShieldCheck },
      { to: "/daemon", label: "Daemon", icon: Radio },
    ],
  },
];

export const settings: Section[] = [
  {
    title: "Conversation",
    items: [
      { to: "/settings/behavior", label: "Behavior" },
      { to: "/settings/identity", label: "Identity" },
      { to: "/settings/self", label: "Self handles" },
      { to: "/settings/allowlist", label: "Allowlist" },
    ],
  },
  {
    title: "iMessage",
    items: [
      { to: "/settings/imessage_watcher", label: "Watcher" },
      { to: "/settings/imessage_send", label: "Send" },
      { to: "/settings/imessage_actions", label: "Actions" },
      { to: "/settings/outbound", label: "Outbound mode" },
    ],
  },
  {
    title: "Models",
    items: [
      { to: "/settings/claude", label: "Claude" },
      { to: "/settings/claude_pool", label: "Claude pool" },
      { to: "/settings/claude_auto_compact", label: "Auto-compact" },
      { to: "/settings/openrouter", label: "OpenRouter" },
      { to: "/settings/tools", label: "Tools" },
    ],
  },
  {
    title: "Proactive",
    items: [
      { to: "/settings/brown_nose", label: "Brown-nose" },
      { to: "/settings/people_maintainer", label: "People maintainer" },
    ],
  },
  {
    title: "Memory",
    items: [
      { to: "/settings/memory_recall", label: "Recall (index)" },
      { to: "/settings/memory_recall_auto", label: "Recall (auto-recall)" },
    ],
  },
  {
    title: "Integrations",
    items: [
      { to: "/settings/skills_marketplace", label: "Skills marketplace" },
      { to: "/settings/cloudflare", label: "Cloudflare" },
      { to: "/settings/keys", label: "API keys" },
    ],
  },
  {
    title: "System",
    items: [
      { to: "/settings/recovery", label: "Recovery sweeper" },
      { to: "/settings/alerts", label: "Operator alerts" },
      { to: "/settings/dashboard", label: "Dashboard" },
      { to: "/settings/paths", label: "Paths" },
    ],
  },
];

export const pages = [...sections, ...settings].flatMap(({ title, items }) =>
  items.map((item) => ({
    ...item,
    section: item.to.startsWith("/settings/") ? `Settings · ${title}` : title,
  })),
);
