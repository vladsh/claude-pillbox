# Pillbox

A Claude Code mod that adds one line above the prompt.

```
dataviz  3 skills ▾              1 of 3 done ▓▓▓▓▓░░░░░░░ ~8 min left  Details ▾
```

Left: the latest skill used since your last message. With none, it says `3 earlier skills ▾`. Right: one progress bar, for the first of these that applies:

1. Running helpers (subagents), all in one bar. One that has finished counts as full.
2. Claude's own steps, while it works through a task list: `Step 2 of 5`. Desktop app only.
3. What has finished: `✓ All 3 helpers done` with a full bar, or `2 of 3 done` and `1 failed`.

- Finished helpers and steps stay until you write again or new ones start. A message sent while Claude is working clears nothing.
- `3 skills ▾` and `Details ▾` unfold the rest: all the skills, and a bar for each helper (the first six). Either one opens and closes both lists.
- "Used" is not "in use": the app says when a skill loads, not when it is done.
- The bar moves every 30 seconds, or every 5 for a helper expected to take under 5 minutes, without a model call.
- A helper's bar fills towards the high end of the estimate and stops at 95% until it finishes. With no estimate there is no bar, only the time so far.
- Claude is asked to end each helper's description with a guess, such as `[10-20m]`. The tag is removed from the row.
- Guesses are corrected by how long similar helpers really took, once three have finished. With no guess, the row uses past runs alone.
- Past its estimate the bar changes color and the row says "longer than expected". A resumed helper starts a new clock with no estimate.
- Kept on this computer across sessions, for the last 200 runs: helper type, model, guess and real minutes. No names, prompts or answers.
- Not shown: other app sessions, workflow agents and teammates.

"Check in on long helpers" is off by default. When on, a small model reads the last few actions of any helper running over 30 minutes, at most every 15 minutes, and revises its range.

## Install

At the prompt of a terminal session (Claude Code 2.1.275 or later):

```
/plugin install pillbox --marketplace vladsh/claude-plugins
```

From a shell:

```
claude plugin install pillbox --marketplace vladsh/claude-plugins
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `vladsh/claude-plugins`, then Add plugin.
