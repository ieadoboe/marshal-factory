#!/bin/bash
# Claude Code status line. Saves the plan's rate limits (percent used and reset time, nothing
# else) to ~/.config/marshal-factory/usage.json for the panel, then prints them.
input=$(cat)
limits=$(jq -c '{at: now, five_hour: .rate_limits.five_hour, seven_day: .rate_limits.seven_day} | select(.five_hour or .seven_day)' <<<"$input" 2>/dev/null)
if [ -n "$limits" ]; then
  dir="$HOME/.config/marshal-factory"
  tmp=$(mktemp "$dir/.usage.XXXXXX") && printf '%s\n' "$limits" >"$tmp" && mv "$tmp" "$dir/usage.json"
fi
jq -r '[(.rate_limits.five_hour.used_percentage | select(. != null) | "5h \(round)%"), (.rate_limits.seven_day.used_percentage | select(. != null) | "week \(round)%")] | join(" · ")' <<<"$input" 2>/dev/null
