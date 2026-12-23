// Back and Forward in the top bar (lib/placeNav.ts). Always there, dimmed with
// nowhere to go, so the bar does not shift as the trail grows.

import { useTranslation } from "react-i18next";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { Tip } from "@/components/ui/Tooltip";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store/app";
import { usePlaceHistory } from "@/store/placeHistory";
import { usePrefs } from "@/store/prefs";
import { bindingText } from "@/lib/shortcuts";
import { appRegionStyle } from "@/lib/platform";
import { goPlace, placeTarget, type PlaceDir } from "@/lib/placeNav";

function PlaceNavButton({ dir }: { dir: PlaceDir }) {
  const { t } = useTranslation("chrome");
  const stack = usePlaceHistory(s => s.stack);
  const index = usePlaceHistory(s => s.index);
  // A boolean, so the bar re-renders when it flips and not on every write.
  const can = useApp(s => placeTarget(s, stack, index, dir) >= 0);
  const binding = usePrefs(s => s.shortcuts[dir === -1 ? "place-back" : "place-forward"]);
  const name = t(dir === -1 ? "placeNav.back" : "placeNav.forward");
  const label = binding ? `${name} (${bindingText(binding)})` : name;
  const Icon = dir === -1 ? ArrowLeft : ArrowRight;
  return (
    <Tip content={label} side="bottom">
      <Button
        size="icon"
        variant="icon"
        data-no-drag
        style={appRegionStyle("no-drag")}
        data-testid={dir === -1 ? "place-back" : "place-forward"}
        aria-label={label}
        // Not `disabled`, which would take the tooltip with it.
        aria-disabled={!can}
        className={can ? undefined : "opacity-35"}
        onMouseDown={e => e.preventDefault()}
        onClick={() => goPlace(dir)}
      >
        <Icon className="h-4 w-4" />
      </Button>
    </Tip>
  );
}

export function PlaceNavButtons() {
  return (
    <div className="flex shrink-0 items-center">
      <PlaceNavButton dir={-1} />
      <PlaceNavButton dir={1} />
    </div>
  );
}
