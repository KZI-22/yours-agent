# Yours browser examples

These are `browser` tool arguments, not shell commands. Use one call at a time.

- Open: `{"action":"open","url":"https://example.com/"}`
- Inspect: `{"action":"snapshot"}`
- For a textbox with `[ref=e2]`: `{"action":"fill","ref":"@e2","value":"example"}`
- For a button with `[ref=e3]`: `{"action":"click","ref":"@e3"}`
- Scroll: `{"action":"scroll","value":"down"}`
- List tabs: `{"action":"tabs"}`
- Select a tab: `{"action":"tab","ref":"t2"}`

Recheck the current snapshot before acting on an element. Do not assume old
refs survive navigation, a new turn, user takeover or an idle restart.
