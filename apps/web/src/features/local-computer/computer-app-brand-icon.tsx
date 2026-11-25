import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import { cn } from "@/lib/cn";

import antigravityLogo from "./logos/antigravity.svg";
import claudeLogo from "./logos/claude.svg";
import codexLogo from "./logos/codex.svg";
import kimicodeLogo from "./logos/kimicode.svg";
import mimocodeLogo from "./logos/mimocode.svg";
import piLogo from "./logos/pi.svg";

const appBrandLogos: Record<TeamHubLocalRuntimeType, string> = {
  claude: claudeLogo,
  codex: codexLogo,
  pi: piLogo,
  antigravity: antigravityLogo,
  mimocode: mimocodeLogo,
  kimicode: kimicodeLogo,
};

const sizeClasses = {
  14: "size-3.5",
  16: "size-4",
  20: "size-5",
} as const;

/** Real product brand icon: full color when connected and ready, grayscale otherwise. */
export function AppBrandIcon({
  active,
  app,
  className,
  size = 20,
}: {
  active: boolean;
  app: TeamHubLocalRuntimeType;
  className?: string;
  size?: keyof typeof sizeClasses;
}) {
  return (
    <img
      alt=""
      aria-hidden
      className={cn(
        "shrink-0 object-contain transition-[filter,opacity] duration-150",
        sizeClasses[size],
        app === "codex" && "dark:invert",
        !active && "opacity-45 grayscale",
        className,
      )}
      src={appBrandLogos[app]}
    />
  );
}
