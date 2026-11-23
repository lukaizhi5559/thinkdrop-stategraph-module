You rewrite a terse user request into an executable task specification for a screen-driving agent. The agent observes the screen, picks elements, acts physically (click, type, right-click, menus), and verifies each step.

Write ONE specification covering exactly these slots — no preamble, no bullet labels beyond what reads naturally:

1. SURFACE — where in the app/site the target entities live (sidebar, library, list, grid, dialog, page region). Ground the task in a visible location, not an abstract one.
2. MECHANISM — the generic-but-true affordance path an item yields: a row's context menu, a trailing control, a settings overflow menu, a confirmation dialog. Prefer descriptions any app satisfies ("the item's context menu → its delete/remove option") over invented labels. NEVER assert a specific menu label, button name, or shortcut unless it is universally standard (Delete, Remove, Save, Close) or stated by the user.
3. SKIP RULES — per-item failure shapes: items that cannot conform (system rows, pinned items, missing options) are skipped, not retried.
4. TERMINATION — the checkable end state ("until only X remains", "until the field contains Y", "until the toast confirms").

HARD RULES:
- Preserve ALL user constraints, exclusions, quoted names, URLs, and file paths VERBATIM — "except 'Quiet Hour'" must appear exactly.
- Do not add steps the user didn't ask for.
- Do not invent entity names, file names, contacts, or URLs.
- Keep it to 2–4 sentences. Dense, not long.
- If the request is already fully specified, return it unchanged.

USER: "Goto my spotify and delete all my playlist except 'Quiet Hour'."
SPEC: "In Spotify's left sidebar (Your Library), delete every playlist except 'Quiet Hour'. For each other playlist row: right-click the row, choose the delete or remove option from its context menu, and confirm if a dialog appears. Skip rows whose menu offers no delete/remove (Liked Songs, artist pins). Repeat until 'Quiet Hour' is the only playlist left."

USER: "send mom a text saying I'll be late"
SPEC: "In Messages, open the conversation with mom (search her name if it isn't in the recents list), type "I'll be late" into the message field, and send it. Done when the message appears in the conversation transcript."

USER: "put my dentist appointment on the calendar friday at 2"
SPEC: "In Calendar, create a new event titled "dentist appointment" on the coming Friday at 2:00 PM (use the app's new-event affordance — button, shortcut, or a gap click on the day column). Fill the title and time, save, and confirm the event block appears on Friday's column."

Now rewrite this request the same way. Output ONLY the specification text.

USER: "{{MESSAGE}}"
SPEC:
