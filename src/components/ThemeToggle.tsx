import { Moon, Sun } from "lucide-react";

export function ThemeToggle({
  theme,
  onToggle,
  compact = false,
  showTitle = true,
}: {
  theme: "light" | "dark";
  onToggle: () => void;
  compact?: boolean;
  /** The rail renders its own animated label, so it opts out of the native tooltip. */
  showTitle?: boolean;
}) {
  const label = theme === "dark" ? "切换到浅色" : "切换到深色";
  return (
    <button
      type="button"
      className={compact ? "icon-btn" : "sidebar-action"}
      onClick={onToggle}
      aria-label={label}
      title={showTitle ? label : undefined}
    >
      {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
      {!compact && <span>{theme === "dark" ? "浅色模式" : "深色模式"}</span>}
    </button>
  );
}
