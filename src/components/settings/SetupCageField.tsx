// "Setup scripts in the cage" (spec/caged-task-spawn, T11, mock 5): whether a
// project's setup runs inside the new task's sandbox. Personal only, never
// `.termic.yaml`: a security grant belongs to one machine. Always shown, since
// Always matters even when no agent can create tasks here.

import { useTranslation } from "react-i18next";
import type { SetupCage } from "@/lib/types";

const OPTIONS: SetupCage[] = ["agent_created", "always", "never"];

export function SetupCageField({ value, onChange }: { value: SetupCage | undefined; onChange: (v: SetupCage) => void }) {
  const { t } = useTranslation("settings");
  const current = value ?? "agent_created";
  return (
    <div data-testid="setup-cage">
      <div className="text-[14px] font-medium">{t("repo.setupCageLabel")}</div>
      <p className="mt-0.5 text-[12.5px] leading-relaxed text-[var(--color-fg-dim)]">{t("repo.setupCageHint")}</p>
      <div role="radiogroup" aria-label={t("repo.setupCageLabel")} className="mt-2 flex flex-col gap-2">
        {OPTIONS.map(v => (
          <label key={v} className="flex cursor-pointer items-start gap-3 select-none">
            <input
              type="radio"
              name="setup-cage"
              data-testid={`setup-cage-${v}`}
              checked={current === v}
              onChange={() => onChange(v)}
              className="mt-1 accent-[var(--color-accent)]"
            />
            <div>
              <span className="text-[13.5px] font-medium text-[var(--color-fg)]">{t(`repo.setupCage_${v}`)}</span>
              <p className="mt-0.5 text-[12.5px] leading-relaxed text-[var(--color-fg-dim)]">{t(`repo.setupCage_${v}Hint`)}</p>
            </div>
          </label>
        ))}
      </div>
      <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--color-fg-faint)]">{t("repo.setupCageExpect")}</p>
    </div>
  );
}
