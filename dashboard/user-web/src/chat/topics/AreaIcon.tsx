import type { TopicArea } from "@api/chat/types";
import {
  BriefcaseIcon,
  GamepadIcon,
  HammerIcon,
  HeartPulseIcon,
  HouseIcon,
  type LucideIcon,
  MapIcon,
  MessageCircleIcon,
  UsersIcon,
  UtensilsIcon,
  WalletIcon,
} from "lucide-react";

const ICONS: Record<TopicArea, LucideIcon> = {
  home: HouseIcon,
  work: BriefcaseIcon,
  projects: HammerIcon,
  food: UtensilsIcon,
  health: HeartPulseIcon,
  money: WalletIcon,
  travel: MapIcon,
  people: UsersIcon,
  fun: GamepadIcon,
  other: MessageCircleIcon,
};

export function AreaIcon({ area }: { area: TopicArea }) {
  const Icon = ICONS[area];
  return <Icon aria-hidden="true" />;
}
